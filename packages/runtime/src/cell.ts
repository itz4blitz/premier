// SPDX-License-Identifier: MIT OR Apache-2.0
import { setTimeout as delay } from "node:timers/promises";
import { decode, PROFILES } from "@premierdev/cde";
import { startCellAlarms } from "./alarm-driver.ts";
import { checksum, diff, frame, lendImage, type CellImage, type ImagePool } from "./cell-image.ts";
import { ENDED, type CellStore, type CellWrite, type CellWritten } from "./cell-store.ts";
import { IsolateMemoryLeaseTable, PremierCellRuntime, type CompiledWorkflow } from "./index.ts";
import { SCHEMA_VERSION } from "./schema.ts";

/** Rewrite the whole change set while it is this small, and append to the log above it. */
const SMALL_IMAGE = 8 * 1024;
/** Stop using a lease this early, before anybody else can have the cell. */
const LEASE_SHARE = 0.9;
const RETRY_MS = 25, MAX_RETRY_MS = 1000;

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
  /** Something waits for a slot, so none is kept for a timer that is only close. */
  readonly crowded: boolean;
  readonly images: ImagePool;
  token(): string;
  /** The cell has writes of its own to make, so it needs a slot again. */
  activate(cell: Cell): void;
  /** The lease is back and nothing is running or unwritten. */
  settled(cell: Cell, ended: boolean): void;
  dropped(cell: Cell): void;
  /** The execution reached a terminal state and the store has it. */
  ended(cell: Cell): void;
  /** Apply what other processes left for this cell. Rejects when the store cannot be read. */
  fetchMail(cell: Cell): Promise<void>;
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

const UNDO_FAILED = "PREMIER_E_COMPENSATION_FAILED";
const STATE = `SELECT e.status, e.durable_name, e.replay_plan_hash, e.error_cde IS NOT NULL AS failed, e.created_at_ms, e.updated_at_ms,
  f.status AS fiber,
  EXISTS (SELECT 1 FROM _premier_compensations c WHERE c.execution_id = e.execution_id AND c.status = 'LOSER') AS loser,
  (SELECT count(*) FROM _premier_compensations c WHERE c.execution_id = e.execution_id AND c.status = 'FAILED') AS gave_up,
  EXISTS (SELECT 1 FROM _premier_steps s WHERE s.execution_id = e.execution_id AND s.status = 'RUNNING'
    AND (s.runs <> s.attempts OR s.runs = 0)) AS running
  FROM _premier_executions e LEFT JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root'`;

export const isEnded = (status: unknown): boolean => (ENDED as readonly unknown[]).includes(status);
export const buildOf = (wf: CompiledWorkflow): string => `${wf.name}@${wf.replayPlanHash ?? wf.bundleHash}`;
// PostgreSQL text cannot hold NUL, and a message it refuses would fail every later write of this cell.
const rowText = (s: unknown): string => String(s).replaceAll("\0", "").slice(0, 2000);

/** The codec only says how large a value was. */
export function sized(code: unknown, message: string): string {
  return code !== "PREMIER_E_CDE_MAX_BYTES_EXCEEDED" ? message
    : `${message} bytes. One input, event, step result or set of live variables can have at most ${PROFILES.STORAGE_LOCAL.maxBytes} bytes. Keep larger data in a store of your own and pass a reference`;
}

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
  /** The execution has reached a terminal state and the store has it. */
  done = false;
  /** When the next timer was due at the last write. */
  wakeAt: number | null = null;
  /** Parked, and holding the lease only because its next timer is close. */
  napping = false;
  readonly #owner: CellOwner;
  readonly #image: CellImage;
  readonly #template: { hash: string; image: Buffer };
  readonly #alarms: ReturnType<typeof startCellAlarms>;
  #durable: Buffer;
  #dirty = false;
  #scheduled = false;
  #writing?: PromiseWithResolvers<void>;
  #next?: PromiseWithResolvers<void>;
  #deadline?: ReturnType<typeof setTimeout>;
  #calls = 0;
  /** The undo of a late race loser runs, or has just been recorded. */
  #undoing = false;
  /** How many undos had given up at the last write. */
  #gaveUp = 0;
  /** It gave its slot to an execution that waits for one. */
  #yielded = false;
  /** Settles when no write is on its way any more. */
  #sent?: Promise<void>;
  #inbox: Promise<unknown> = Promise.resolve();

  constructor(owner: CellOwner, id: string, template: { hash: string; image: Buffer }, image: Buffer, position: CellPosition) {
    this.id = id;
    this.position = position;
    this.#owner = owner;
    this.#template = template;
    this.#durable = image;
    const onQuery = (sql: string) => {
      if (/^\s*SELECT\b/i.test(sql)) return;
      this.#dirty = true;
      this.schedule();
    };
    // The engine waits here before every provider call and before it returns a result.
    const flush = () => this.flush();
    this.#image = image === template.image ? owner.images.open(onQuery, flush) : lendImage(image, onQuery, flush);
    this.runtime = new PremierCellRuntime({
      storage: this.#image.storage, clock: owner.clock, doId: id, secrets: owner.secrets, memoryLeaseTable: owner.memory,
      // An event another process was told is stored must never be refused afterwards.
      maxPendingEvents: Number.MAX_SAFE_INTEGER,
    });
    for (const wf of owner.workflows) this.runtime.registerVersion(wf);
    if (image !== template.image) this.#gaveUp = Number(this.#image.storage.get(STATE)?.gave_up ?? 0);
    this.#alarms = startCellAlarms({
      getAlarm: () => {
        const at = this.position.held && !this.lost ? this.#image.storage.getAlarm() : null;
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

  /**
   * Apply one request of this process. While the cell is held, another process may already have been told that its event
   * is stored, and that one goes first. An idle cell needs no look: its claim is refused while mail is waiting.
   */
  async apply(message: Message): Promise<boolean> {
    if (this.held || this.#writing) await (this.#inbox = this.#inbox.catch(() => {}).then(() => this.#owner.fetchMail(this)));
    return this.deliver(message);
  }

  /** Apply one request and wait until it is durable, not until the turn it starts ends. False when the execution has ended. */
  async deliver(message: Message): Promise<boolean> {
    const { runtime, id } = this;
    if (this.lost) throw this.lost;
    const { storage } = this.#image;
    if (isEnded(storage.get(STATE)?.status)) {
      await this.flush(); // the end is not a fact until the store has it
      return false;
    }
    if (message.name === null) {
      runtime.requestCancel(id);
      void this.#track(runtime.driveTurn(id)).catch(() => {});
    } else {
      const key = "event:" + message.eventId;
      if (!storage.get("SELECT 1 FROM _premier_inbox WHERE idempotency_key = ?", [key])) {
        let admitted = false;
        const turn = runtime.dispatchAndDrive(id, message.name, message.payload, admit => {
          storage.transactionSync(() => {
            storage.run("INSERT INTO _premier_inbox (idempotency_key, received_at_ms, expires_at_ms) VALUES (?, ?, ?)",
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

  /** Run the undos that gave up again and wait until that is durable. Says how many there are. */
  async retryCompensations(): Promise<number> {
    if (this.lost) throw this.lost;
    const { runtime, id } = this, failed = runtime.retryFailedCompensations(id);
    if (failed) this.done = false;
    if (failed && !this.deferred) void this.#track(runtime.driveTurn(id)).catch(() => {});
    this.schedule(); // with nothing to run, this lets the cell go
    await this.flush();
    return failed;
  }

  /** The lease is good until `leaseMs` after `sent`. */
  leased(sent: number): void {
    clearTimeout(this.#deadline);
    this.#deadline = setTimeout(() => {
      const error = Object.assign(new Error(`PREMIER_E_LEASE_LOST: the lease on execution "${this.id}" could not be renewed in time`),
        { code: "PREMIER_E_LEASE_LOST" });
      this.#owner.report(error, this.id);
      void this.lose(error, true);
    }, sent + this.#owner.leaseMs * LEASE_SHARE - performance.now());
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
    if (abandon) return Promise.all([this.#abandon(this.position.owner, failed), this.#sent]).then(() => {});
  }

  #abandon(token: string, failed: boolean): Promise<void> {
    return this.#owner.store.abandon(this.id, token, this.#owner.clock.now(), failed).catch(() => {});
  }

  /** Only for a settled cell. A lost one may still have a provider call in flight, so its database is left to the collector. */
  close(): void {
    this.lost = fencedError(this.id);
    this.runtime.abandon(this.lost); // a losing branch that ignored its signal must not write to a closed database
    this.#release();
    this.#image.release();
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
    const owner = this.#owner, at = this.position, waiting = this.#next, { storage } = this.#image;
    let image: Buffer | undefined;
    if (this.#dirty) {
      this.#dirty = false;
      image = this.#image.capture();
      if (image.equals(this.#durable)) image = undefined;
    }
    // Its timer was over before the release was stored, and the engine went on. The row is due, so it waits its turn.
    if (image && this.#yielded) return void this.lose(fencedError(this.id), false);
    const s = storage.get(STATE)!;
    this.#alarms.refresh();
    const alarm = storage.getAlarm();
    // A losing branch can still be inside its provider call after the turn has gone, and then runs the undo that call owes.
    this.#undoing = this.runtime.isDriving(this.id) && (this.#undoing || !!s.loser);
    const losing = this.#undoing || this.runtime.undoable();
    const ended = isEnded(s.status) && !s.loser && !losing;
    // `ended` and WAITING do not ask for #calls: the turn itself is still waiting for this very write, so it is not zero yet.
    const parked = ended || (!losing && (this.#calls === 0 || (s.fiber === "WAITING" && !s.running)));
    const left = alarm === null || ended || owner.closing ? Infinity : alarm - owner.clock.now();
    this.napping = parked && left > 0 && left <= owner.pollMs;
    const release = this.deferred || (parked && left > 0 && !(this.napping && !owner.crowded));
    const wakeAt = this.wakeAt = ended ? null : this.deferred ? owner.clock.now() : alarm;

    if (!image && !(at.held && release)) {
      this.#next = undefined;
      waiting?.resolve();
      if (!at.held && !this.#calls) {
        this.#yielded = false;
        owner.settled(this, ended);
      }
      return;
    }
    const gate = this.#writing = waiting ?? Promise.withResolvers<void>();
    gate.promise.catch(() => {});
    this.#next = undefined;
    const token = owner.token(), claim = !at.held;
    if (claim) {
      at.owner = token;
      if (!this.deferred) owner.activate(this);
    }
    const write: CellWrite = {
      id: this.id, token, epoch: at.epoch, seq: at.seq, claim, leaseMs: owner.leaseMs, release, wakeAt, mailDone: at.mailDone,
      meta: {
        workflow: String(s.durable_name), build: `${s.durable_name}@${s.replay_plan_hash}`, engine: SCHEMA_VERSION, status: String(s.status),
        ...this.#error(s), createdAt: Number(s.created_at_ms), updatedAt: Number(s.updated_at_ms),
      },
    };
    if (image) {
      let base = at.baseBytes <= SMALL_IMAGE ? diff(this.#template.image, image) : undefined, delta: Buffer | undefined;
      if (at.seq && !(base && base.length <= SMALL_IMAGE)) {
        delta = frame(diff(this.#durable, image)!);
        if (at.logBytes + delta.length > at.baseBytes) {
          delta = undefined;
          base ??= diff(this.#template.image, image);
        }
      }
      write.image = { template: this.#template.hash, checksum: checksum(image), ...(delta ? { delta } : { base }) };
    }
    // An undo that gave up in a rollback is part of the error the run ends with. Nobody would hear of any other.
    const gaveUp = Number(s.gave_up), unheard = gaveUp > this.#gaveUp && (parked || isEnded(s.status)) && s.fiber !== "COMPENSATING"
      && !(s.status === "FAILED" && write.meta.errorCode === UNDO_FAILED) ? this.#undoError() : undefined;
    const sent = performance.now();
    this.#sent = this.#store(write, sent + owner.leaseMs * LEASE_SHARE).then(result => {
      if (this.lost) {
        // The claim was still on its way when the cell was given up, so giving it up found nothing to release.
        return claim && result && !result.released ? this.#abandon(token, false) : undefined;
      }
      if (!result) {
        const error = fencedError(this.id);
        if (at.held) owner.report(error, this.id);
        return void this.lose(error, false);
      }
      this.#writing = undefined;
      if (claim) at.epoch++;
      at.held = !result.released;
      this.#yielded = result.released && this.napping;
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
      if (at.held && at.mail > at.mailDone) owner.fetchMail(this).catch(error => owner.report(error, this.id)); // the next poll asks again
      this.#alarms.refresh();
      gate.resolve();
      if (unheard || gaveUp < this.#gaveUp) this.#gaveUp = gaveUp;
      if (unheard) owner.report(Object.assign(new Error(unheard.errorMessage), { code: unheard.errorCode }), this.id);
      // A retried undo can have reopened the run while this write was on its way.
      if (isEnded(s.status) && isEnded(storage.get(STATE)?.status)) {
        this.done = true;
        owner.ended(this);
      }
      this.schedule();
    }, error => {
      if (this.lost) return;
      owner.report(error, this.id);
      void this.lose(error as Error, true);
    });
  }

  /**
   * One lost connection must not throw away a finished provider call, so the same write goes out until the store answers
   * or a lease taken with the first attempt would be over. Its token makes a repeat harmless: the store applies it at
   * most once, says what an earlier attempt did, and refuses it when another worker has the cell.
   */
  async #store(write: CellWrite, until: number): Promise<CellWritten | null> {
    const { store } = this.#owner;
    for (let wait = RETRY_MS; ; wait = Math.min(wait * 2, MAX_RETRY_MS)) {
      try {
        return await (write.seq ? store.write(write) : store.insert(write));
      } catch (error) {
        if (this.lost || performance.now() + wait > until) throw error;
        if (wait === RETRY_MS) this.#owner.report(error, this.id);
        await delay(wait);
        if (this.lost) throw error;
      }
    }
  }

  /** The undos that gave up, as the engine words them for a rollback. */
  #undoError(): { errorCode: string; errorMessage: string } {
    const failed = this.#image.storage.all("SELECT label, error_cde FROM _premier_compensations WHERE status = 'FAILED' ORDER BY comp_seq DESC")
      .map(c => `${c.label} (${(decode(c.error_cde as Uint8Array, "STORAGE_LOCAL") as Error).message})`);
    return { errorCode: UNDO_FAILED, errorMessage: rowText(`${UNDO_FAILED}: ${failed.length} compensation(s) did not run: ${failed.join("; ")}`) };
  }

  #error(s: Record<string, unknown>): { errorCode: string | null; errorMessage: string | null } {
    if (s.gave_up && (s.status === "COMPLETED" || s.status === "CANCELLED")) return this.#undoError();
    const error = s.failed ? this.runtime.getExecutionState(this.id)?.error : undefined;
    return {
      errorCode: error ? rowText(error.code ?? error.name ?? "Error") : null,
      errorMessage: error ? rowText(sized(error.code, error.message ?? "")) : null,
    };
  }
}
