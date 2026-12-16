// SPDX-License-Identifier: MIT OR Apache-2.0
import type { StatementSync } from "node:sqlite";
import { startCellAlarms } from "./alarm-driver.ts";
import { captureImage, checksum, diff, frame, openImage } from "./cell-image.ts";
import { ENDED, type CellStore, type CellWrite } from "./cell-store.ts";
import { IsolateMemoryLeaseTable, PremierCellRuntime, type CompiledWorkflow } from "./index.ts";
import type { FileStorage } from "./node-sqlite.ts";
import { SCHEMA_VERSION } from "./schema.ts";

/** Rewrite the whole change set while it is this small, and append to the log above it. */
const SMALL_IMAGE = 8 * 1024;

export interface CellOwner {
  readonly store: CellStore;
  readonly clock: { now(): number };
  readonly leaseMs: number;
  readonly pollMs: number;
  readonly secrets?: Record<string, string>;
  readonly memory: IsolateMemoryLeaseTable;
  /** Retained builds first, so the current build of a name is registered last and takes new generations. */
  readonly workflows: readonly CompiledWorkflow[];
  readonly closing: boolean;
  token(): string;
  /** The cell has writes of its own to make, so it needs a slot again. */
  activate(cell: Cell): void;
  /** The lease is back and nothing is running or unwritten. */
  settled(cell: Cell, ended: boolean, wakeAt: number | null): void;
  dropped(cell: Cell): void;
  /** The execution reached a terminal state and the store has it. */
  ended(id: string): void;
  fetchMail(cell: Cell): void;
  report(error: unknown, id: string): void;
}

export interface CellPosition {
  epoch: number;
  seq: number;
  baseSeq: number;
  baseBytes: number;
  logBytes: number;
  mail: number;
  mailDone: number;
  owner: string;
  held: boolean;
}

export interface Message {
  eventId: string;
  /** Null cancels. */
  name: string | null;
  payload?: unknown;
}

const STATE = `SELECT e.status, e.durable_name, e.replay_plan_hash, e.error_cde IS NOT NULL AS failed, e.created_at_ms, e.updated_at_ms,
  f.status AS fiber,
  EXISTS (SELECT 1 FROM _premier_compensations c WHERE c.execution_id = e.execution_id AND c.status = 'LOSER') AS loser,
  EXISTS (SELECT 1 FROM _premier_steps s WHERE s.execution_id = e.execution_id AND s.status = 'RUNNING'
    AND (s.runs <> s.attempts OR s.runs = 0)) AS running
  FROM _premier_executions e LEFT JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root'`;

export const isEnded = (status: unknown): boolean => (ENDED as readonly unknown[]).includes(status);
export const buildOf = (wf: CompiledWorkflow): string => `${wf.name}@${wf.replayPlanHash ?? wf.bundleHash}`;
// PostgreSQL text cannot hold NUL, and a message it refuses would fail every later write of this cell.
const rowText = (s: unknown): string => String(s).replaceAll("\0", "").slice(0, 2000);

export function fencedError(id: string): Error {
  return Object.assign(new Error(`PREMIER_E_CELL_FENCED: another worker owns execution "${id}"`), { code: "PREMIER_E_CELL_FENCED" });
}

/** One execution running against its in-memory image. Only `#write` talks to the store about it. */
export class Cell {
  readonly id: string;
  readonly runtime: PremierCellRuntime;
  readonly position: CellPosition;
  /** Set once this image may no longer be the latest. It is never written again. */
  lost?: Error;
  /** Create the row without a lease, for another worker or a later slot to run. */
  deferred = false;
  readonly #owner: CellOwner;
  readonly #storage: FileStorage;
  readonly #template: { hash: string; image: Buffer };
  readonly #alarms: ReturnType<typeof startCellAlarms>;
  readonly #state: StatementSync;
  #durable: Buffer;
  #dirty = false;
  #scheduled = false;
  #writing?: PromiseWithResolvers<void>;
  #next?: PromiseWithResolvers<void>;
  #deadline?: ReturnType<typeof setTimeout>;
  #calls = 0;

  constructor(owner: CellOwner, id: string, template: { hash: string; image: Buffer }, image: Buffer, position: CellPosition) {
    this.id = id;
    this.position = position;
    this.#owner = owner;
    this.#template = template;
    this.#durable = image;
    this.#storage = openImage(image, sql => {
      if (/^\s*SELECT\b/i.test(sql)) return;
      this.#dirty = true;
      this.schedule();
    });
    // The engine waits here before every provider call and before it returns a result.
    const storage = Object.assign(this.#storage, { flush: () => this.flush() });
    this.runtime = new PremierCellRuntime({
      storage, clock: owner.clock, doId: id, secrets: owner.secrets, memoryLeaseTable: owner.memory,
      // An event another process was told is stored must never be refused afterwards.
      maxPendingEvents: Number.MAX_SAFE_INTEGER,
    });
    for (const wf of owner.workflows) this.runtime.registerVersion(wf);
    this.#state = this.#storage.db.prepare(STATE);
    this.#alarms = startCellAlarms({
      getAlarm: () => {
        const at = this.position.held && !this.lost ? this.#storage.getAlarm() : null;
        return at === null ? null : at - owner.clock.now() + Date.now();
      },
      deliver: () => this.#track(this.runtime.alarm()),
      onError: () => {}, // #track reports it
    });
  }

  get held(): boolean { return this.position.held; }
  get bytes(): number { return this.#durable.length; }
  get writing(): boolean { return this.#writing !== undefined; }

  /** Resolves when every commit made before this call is in the store. */
  flush(): Promise<void> | undefined {
    if (this.lost) return Promise.reject(this.lost);
    if (!this.#dirty) return this.#writing?.promise;
    if (!this.#next) {
      this.#next = Promise.withResolvers();
      this.#next.promise.catch(() => {}); // a commit without a gate has nobody to tell
    }
    this.schedule();
    return this.#next.promise;
  }

  /** Commits of one tick, from any number of branches, share one write. Never runs inside a transaction: those are synchronous. */
  schedule(): void {
    if (this.#scheduled || this.lost) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      if (this.lost || this.#writing) return;
      try { this.#write(); } catch (error) {
        this.#owner.report(error, this.id);
        void this.lose(error as Error, true);
      }
    });
  }

  /** Pick up whatever a crash or an earlier owner left due. */
  resume(): void {
    this.runtime.syncAlarm();
    this.#alarms.refresh();
  }

  async start(wf: CompiledWorkflow, input: unknown): Promise<void> {
    if (this.deferred) this.runtime.startExecution(this.id, wf, input);
    else {
      let admitted = false;
      const turn = this.runtime.startAndDrive(this.id, wf, input, {}, () => { admitted = true; });
      if (!admitted) await turn; // rejects: nothing was created
      void this.#track(turn).catch(() => {});
    }
    await this.flush();
  }

  /** Apply one request and wait until it is durable, not until the turn it starts ends. False when the execution has ended. */
  async apply(message: Message): Promise<boolean> {
    const { runtime, id } = this;
    if (this.lost) throw this.lost;
    if (isEnded(this.#state.get()?.status)) return false;
    if (message.name === null) {
      runtime.requestCancel(id);
      void this.#track(runtime.driveTurn(id)).catch(() => {});
    } else {
      const key = "event:" + message.eventId;
      if (!this.#storage.get("SELECT 1 FROM _premier_inbox WHERE idempotency_key = ?", [key])) {
        let admitted = false;
        const turn = runtime.dispatchAndDrive(id, message.name, message.payload, admit => {
          this.#storage.transactionSync(() => {
            this.#storage.run("INSERT INTO _premier_inbox (idempotency_key, received_at_ms, expires_at_ms) VALUES (?, ?, ?)",
              [key, this.#owner.clock.now(), Number.MAX_SAFE_INTEGER]);
            admit();
          });
          admitted = true;
        });
        if (!admitted) await turn; // rejects: the event was refused and nothing was recorded
        void this.#track(turn).catch(() => {});
      }
    }
    await this.flush();
    return true;
  }

  /** The lease is good until `leaseMs` after `sent`. Stop a tenth early, before anybody else can have the cell. */
  leased(sent: number): void {
    clearTimeout(this.#deadline);
    this.#deadline = setTimeout(() => {
      const error = Object.assign(new Error(`PREMIER_E_LEASE_LOST: the lease on execution "${this.id}" could not be renewed in time`),
        { code: "PREMIER_E_LEASE_LOST" });
      this.#owner.report(error, this.id);
      void this.lose(error, true);
    }, sent + this.#owner.leaseMs * 0.9 - performance.now());
  }

  /** Discard the image: abort running steps, fail every waiting gate and ignore whatever still arrives. */
  lose(error: Error, abandon: boolean, failed = true): Promise<void> | undefined {
    if (this.lost) return;
    this.lost = error;
    this.runtime.abandon(error);
    this.#writing?.reject(error);
    this.#next?.reject(error);
    this.#release();
    this.#owner.dropped(this);
    // Best effort: without it the cell waits for its lease to run out.
    if (abandon) return this.#owner.store.abandon(this.id, this.position.owner, this.#owner.clock.now(), failed).catch(() => {});
  }

  /** Only for a settled cell. A lost one may still have a provider call in flight, so its database is left to the collector. */
  close(): void {
    this.lost = fencedError(this.id);
    this.runtime.abandon(this.lost); // a losing branch that ignored its signal must not write to a closed database
    this.#release();
    this.#storage.close();
  }

  #release(): void {
    clearTimeout(this.#deadline);
    void this.#alarms.stop();
  }

  #track<T>(turn: Promise<T>): Promise<T> {
    this.#calls++;
    return turn.catch(error => {
      if (!this.lost) this.#owner.report(error, this.id);
      throw error;
    }).finally(() => {
      this.#calls--;
      this.#alarms.refresh();
      this.schedule();
    });
  }

  #write(): void {
    const owner = this.#owner, at = this.position, waiting = this.#next;
    let image: Buffer | undefined, delta: Buffer | undefined;
    if (this.#dirty) {
      this.#dirty = false;
      image = captureImage(this.#storage);
      delta = diff(this.#durable, image);
    }
    const s = this.#state.get()!;
    this.#alarms.refresh();
    const alarm = this.#storage.getAlarm(), loser = !!s.loser;
    const ended = isEnded(s.status) && !loser;
    // `ended` and WAITING come first: the turn itself is still waiting for this very write, so #calls is not zero yet.
    // A losing branch with an undo may still be inside its provider call after the turn has gone.
    const parked = ended || (this.#calls === 0 && !(loser && s.running)) || (s.fiber === "WAITING" && !s.running);
    const soon = alarm !== null && !ended && !owner.closing && alarm <= owner.clock.now() + owner.pollMs;
    const release = this.deferred || (parked && !soon);
    const wakeAt = ended ? null : this.deferred ? owner.clock.now() : alarm;

    if (!delta && !(at.held && release)) {
      this.#next = undefined;
      waiting?.resolve();
      if (!at.held && !this.#calls) owner.settled(this, ended, wakeAt);
      return;
    }
    const gate = this.#writing = waiting ?? Promise.withResolvers<void>();
    gate.promise.catch(() => {});
    this.#next = undefined;
    const claim = at.held ? undefined : owner.token();
    if (claim) {
      at.owner = claim;
      if (!this.deferred) owner.activate(this);
    }
    const write: CellWrite = {
      id: this.id, epoch: at.epoch, seq: at.seq, claim, leaseMs: owner.leaseMs, release, wakeAt, mailDone: at.mailDone,
      meta: {
        workflow: String(s.durable_name), build: `${s.durable_name}@${s.replay_plan_hash}`, engine: SCHEMA_VERSION, status: String(s.status),
        ...this.#error(!!s.failed), createdAt: Number(s.created_at_ms), updatedAt: Number(s.updated_at_ms),
      },
    };
    if (delta) {
      const entry = frame(delta);
      const fold = at.baseBytes + delta.length <= SMALL_IMAGE || at.logBytes + entry.length > at.baseBytes;
      write.image = {
        template: this.#template.hash, checksum: checksum(image!),
        ...(fold ? { base: diff(this.#template.image, image!)! } : { delta: entry }),
      };
    }
    const sent = performance.now();
    const stored = at.seq === 0
      ? owner.store.insert(write).then(created => created ? { released: release, mail: 0 } : null)
      : owner.store.write(write);
    stored.then(result => {
      if (this.lost) return;
      if (!result) {
        const error = fencedError(this.id);
        if (at.held) owner.report(error, this.id);
        return void this.lose(error, false);
      }
      this.#writing = undefined;
      if (claim) at.epoch++;
      at.held = !result.released;
      at.mail = result.mail;
      if (claim && at.held) this.leased(sent);
      if (!at.held) clearTimeout(this.#deadline);
      if (write.image) {
        at.seq++;
        this.#durable = image!;
        if (write.image.base) {
          at.baseSeq = at.seq;
          at.baseBytes = write.image.base.length;
          at.logBytes = 0;
        } else at.logBytes += write.image.delta!.length;
      }
      if (at.held && at.mail > at.mailDone) owner.fetchMail(this);
      this.#alarms.refresh();
      gate.resolve();
      if (isEnded(s.status)) owner.ended(this.id);
      this.schedule();
    }, error => {
      if (this.lost) return;
      owner.report(error, this.id);
      void this.lose(error as Error, true);
    });
  }

  #error(failed: boolean): { errorCode: string | null; errorMessage: string | null } {
    const error = failed ? this.runtime.getExecutionState(this.id)?.error : undefined;
    return {
      errorCode: error ? rowText(error.code ?? error.name ?? "Error") : null,
      errorMessage: error ? rowText(error.message ?? "") : null,
    };
  }
}
