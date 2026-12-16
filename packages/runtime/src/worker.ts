// SPDX-License-Identifier: MIT OR Apache-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { decode, encode } from "@premierdev/cde";
import { buildTemplate, compress, decompress, openImage, restore } from "./cell-image.ts";
import type { CellRow, CellStore, ClaimFilter, StoredCell } from "./cell-store.ts";
import { buildOf, Cell, fencedError, isEnded, type CellOwner, type Message } from "./cell.ts";
import { assertValidExecutionId, IsolateMemoryLeaseTable, PremierCellRuntime, type CompiledWorkflow } from "./index.ts";
import { SCHEMA_VERSION } from "./schema.ts";

/** A workflow as your code imports it: typed by its source, compiled by the time it runs. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WorkerWorkflow = CompiledWorkflow | { readonly $kind: "premier.durable"; readonly handler: (ctx: any, input: any) => Promise<unknown> };

type IO<W> = W extends { readonly $io: infer T } ? NonNullable<T> : unknown;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WorkflowInput<W> = W extends { readonly handler: (ctx: any, input: infer I) => unknown } ? I : IO<W> extends { readonly input: infer I } ? I : unknown;

export interface WorkerOptions {
  store: CellStore;
  /** The current build of each workflow. New executions start on these. */
  workflows: readonly WorkerWorkflow[];
  /** Earlier builds that unfinished executions still need. */
  retainedWorkflows?: readonly WorkerWorkflow[];
  secrets?: Record<string, string>;
  /** Executions this process runs at once (default 64). Waiting executions do not count. */
  concurrency?: number;
  /** How long a dead worker keeps its executions (default 30,000). Steps may run longer: live workers renew. */
  leaseMs?: number;
  /** How often to look for due work and for requests from other processes (default 1,000). */
  pollMs?: number;
  /** Time for workflows and wake times. Leases always use the store's clock. */
  clock?: { now(): number };
  /** Failures nobody is waiting for. Defaults to console.error. */
  onError?: (error: unknown, executionId?: string) => void;
}

export interface WorkflowRun {
  id: string;
  workflow: string;
  /** RUNNING (also while waiting), COMPLETED, FAILED, CANCELLED or BLOCKED. */
  status: string;
  error?: { code: string; message: string };
  createdAt: number;
  updatedAt: number;
  wakeAt: number | null;
}

/** Idle images kept so the next event skips the load, and the largest one worth keeping. */
const IDLE_CELLS = 64, IDLE_BYTES = 1024 * 1024;
const CLAIM_BATCH = 32;
const STRANDED_MS = 60_000;
const MAX_NAME = 256;
const HAND_BACK_MS = 5000;

const coded = (code: string, message: string, extra?: object): Error => Object.assign(new Error(`${code}: ${message}`), { code }, extra);
const notFound = (id: string) => coded("PREMIER_E_EXECUTION_NOT_FOUND", `there is no execution "${id}"`);

function checkText(value: unknown, what: string, code = "PREMIER_E_INVALID_EVENT"): asserts value is string {
  if (typeof value !== "string" || !value || value.length > MAX_NAME || value.includes("\0") || !value.isWellFormed()) {
    throw coded(code, `${what} must be a non-empty string of at most ${MAX_NAME} characters`);
  }
}

function positive(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what} must be a positive integer`);
  return value;
}

// These reach for state that belongs to a cell shared by many executions. Here each execution has a private one.
const SHARED_CELL = new Set(["Mutate", "MutateBatch", "Query", "QueryLive"]);
const BRANCH_OP = /^(mutate|mutateBatch|query|queryLive)\(/;

/** Refuse at registration what could only fail, or quietly mean something else, once executions are running. */
function checkWorkflow(wf: WorkerWorkflow): CompiledWorkflow {
  const kind = (wf as { $kind?: string } | null)?.$kind;
  const name = (wf as { name?: string })?.name ?? (wf as { config?: { name?: string } })?.config?.name ?? "(unnamed)";
  if (kind === "premier.durable") {
    throw coded("PREMIER_E_NOT_COMPILED", `workflow "${name}" is not compiled. Run "premier compile" or add the Premier plugin to your bundler, then register the compiled export`);
  }
  if (kind !== "premier.compiled") {
    throw coded("PREMIER_E_UNSUPPORTED_WORKFLOW", `createWorker takes compiled workflows, and received ${kind ? `"${kind}"` : String(wf)}. Schedules, limiters, channels and streams need a cell host`);
  }
  const compiled = wf as CompiledWorkflow;
  const refuse = (what: string) => {
    throw coded("PREMIER_E_UNSUPPORTED_WORKFLOW", `workflow "${name}" uses ${what}, which needs a database shared between executions. createWorker gives each execution its own. Run it on a cell host, or call your own database from ctx.step`);
  };
  const jurisdiction = compiled.config?.jurisdiction;
  if (jurisdiction !== undefined && jurisdiction !== "global") {
    throw coded("PREMIER_E_UNSUPPORTED_WORKFLOW", `workflow "${name}" requires jurisdiction "${jurisdiction}". createWorker cannot tell where its store keeps data`);
  }
  // Metadata lists every function of the module. Only those this workflow can reach matter. A set grows while it is walked.
  const reached = new Set<CompiledWorkflow>([compiled]), functions = compiled.functions ?? [];
  for (const fn of reached) {
    const checkpoints = (fn.meta as { checkpoints?: { kind: string; label?: string; branch_ops?: string[] }[] } | undefined)?.checkpoints ?? [];
    for (const point of checkpoints) {
      if (SHARED_CELL.has(point.kind)) refuse(`ctx.${point.kind[0].toLowerCase()}${point.kind.slice(1)}("${point.label ?? ""}")`);
      const branch = point.branch_ops?.find(op => BRANCH_OP.test(op));
      if (branch) refuse(`ctx.${branch}`);
      const callee = point.kind === "Call" ? functions.filter(f => point.label?.startsWith(`call:${f.name}:`)) : [];
      // A call inside a combinator does not say which function it is.
      if (point.kind === "Call" && !callee.length || point.branch_ops?.some(op => op.startsWith("call("))) callee.push(...functions);
      for (const f of callee) reached.add(f);
    }
    // These two leave no checkpoint of their own. The emitted function takes the context as its second parameter.
    const source = String(fn.step), ctx = /\(\s*[\w$]+\s*,\s*([\w$]+)/.exec(source)?.[1].replaceAll("$", "\\$");
    if (ctx && new RegExp(`(?<![\\w$.])${ctx}\\.search\\(`).test(source)) refuse("ctx.search");
    const undo = ctx && new RegExp(`(?<![\\w$.])${ctx}\\.onRollback\\(\\s*([^(),]+?)\\s*\\)`).exec(source);
    if (undo) throw coded("PREMIER_E_UNSUPPORTED_WORKFLOW", `workflow "${name}" calls ctx.onRollback(${undo[1]}) without a function. Pass the undo as the second argument`);
  }
  return compiled;
}

const toRun = (r: CellRow): WorkflowRun => ({
  id: r.id, workflow: r.workflow, status: r.status,
  ...(r.errorCode === null ? {} : { error: { code: r.errorCode, message: r.errorMessage ?? "" } }),
  createdAt: r.createdAt, updatedAt: r.updatedAt, wakeAt: r.wakeAt,
});

let template: ReturnType<typeof buildTemplate> | undefined;

export class PremierWorker {
  readonly #store: CellStore;
  readonly #owner: CellOwner;
  readonly #take: Omit<ClaimFilter, "owner">;
  readonly #current = new Map<string, CompiledWorkflow>();
  readonly #concurrency: number;
  readonly #pollMs: number;
  readonly #clock: { now(): number };
  readonly #report: (error: unknown, id?: string) => void;
  /** Executions that hold a slot: running, or waiting for something too close to be worth handing back. */
  readonly #active = new Map<string, Cell>();
  /** Parked images without a lease, oldest first. */
  readonly #idle = new Map<string, Cell>();
  /** Loads in flight. Others asking for the same execution wait for them. */
  readonly #loading = new Map<string, Promise<unknown>>();
  readonly #waiters = new Map<string, Set<() => void>>();
  readonly #templates = new Map<string, Promise<Buffer>>();
  readonly #renewal: ReturnType<typeof setInterval>;
  #running = false;
  #closing?: Promise<void>;
  #closed = false;
  #drained?: () => void;
  #timer?: ReturnType<typeof setTimeout>;
  #timerAt = Infinity;
  #polling?: Promise<void>;
  #more = false;
  #pollFailures = 0;
  #renewing = false;
  #strandedAt = 0;

  constructor(options: WorkerOptions) {
    if (typeof DatabaseSync.prototype.deserialize !== "function") {
      throw new Error("createWorker needs a Node.js release whose node:sqlite can serialize a database: 24.22 or later in 24.x, or 26.1 or later");
    }
    const current = options.workflows.map(checkWorkflow), retained = (options.retainedWorkflows ?? []).map(checkWorkflow);
    for (const wf of current) {
      if (this.#current.has(wf.name)) throw coded("PREMIER_E_DUPLICATE_WORKFLOW", `two workflows are named "${wf.name}". Pass the older build in retainedWorkflows`);
      this.#current.set(wf.name, wf);
    }
    const leaseMs = positive(options.leaseMs ?? 30_000, "leaseMs");
    this.#concurrency = positive(options.concurrency ?? 64, "concurrency");
    this.#pollMs = positive(options.pollMs ?? 1000, "pollMs");
    this.#clock = options.clock ?? Date;
    this.#store = options.store;
    const workflows = [...retained, ...current];
    this.#take = { leaseMs, builds: [...new Set(workflows.map(buildOf))], engine: SCHEMA_VERSION };
    this.#report = (error, id) => {
      try {
        if (options.onError) options.onError(error, id);
        else console.error(id === undefined ? "Premier worker:" : `Premier worker: execution "${id}":`, error);
      } catch { /* a reporting failure must not stop the worker */ }
    };
    const worker = this, prefix = randomUUID();
    let claims = 0;
    this.#owner = {
      store: this.#store, clock: this.#clock, leaseMs, pollMs: this.#pollMs, secrets: options.secrets, workflows,
      memory: new IsolateMemoryLeaseTable({ maxIsolateBytes: this.#concurrency * 8 * 1024 * 1024 }),
      get closing() { return worker.#closing !== undefined; },
      token: () => `${prefix}/${++claims}`,
      activate: cell => {
        if (this.#idle.get(cell.id) === cell) this.#idle.delete(cell.id);
        if (!this.#active.has(cell.id)) this.#active.set(cell.id, cell);
        this.#pollIn(this.#pollMs);
      },
      settled: (cell, ended, wakeAt) => this.#settled(cell, ended, wakeAt),
      dropped: cell => {
        if (this.#idle.get(cell.id) === cell) this.#idle.delete(cell.id);
        if (this.#active.get(cell.id) === cell) this.#active.delete(cell.id);
        this.#freed();
      },
      ended: id => { for (const wake of this.#waiters.get(id) ?? []) wake(); },
      fetchMail: cell => void this.#fetchMail([cell]),
      report: this.#report,
    };
    this.#renewal = setInterval(() => void this.#renew(), Math.max(1, Math.floor(leaseMs / 3)));
    this.#renewal.unref();
  }

  /** Resolves once the execution is durable. Starting the same workflow again under one ID returns the first execution. */
  async start<W extends WorkerWorkflow>(workflow: W, input: WorkflowInput<W>, options: { id?: string } = {}): Promise<{ id: string; created: boolean }> {
    this.#assertOpen();
    const wf = this.#current.get((workflow as unknown as CompiledWorkflow).name);
    if (!wf || wf !== (workflow as unknown)) {
      checkWorkflow(workflow);
      throw coded("PREMIER_E_WORKFLOW_NOT_REGISTERED", `workflow "${(workflow as unknown as CompiledWorkflow).name}" is not in this worker's workflows`);
    }
    const id = options.id ?? randomUUID();
    assertValidExecutionId(id);
    checkText(id, "id", "PREMIER_E_INVALID_EXECUTION_ID");
    const base = await this.#template();
    for (;;) {
      while (this.#loading.has(id)) await this.#loading.get(id);
      this.#assertOpen();
      const local = this.#active.get(id) ?? this.#idle.get(id);
      if (local) {
        await local.flush()?.catch(() => {}); // the first start decides, so wait until it has
        if (local.lost) continue;
        break;
      }
      const cell = new Cell(this.#owner, id, base, base.image,
        { epoch: 0, seq: 0, baseSeq: 1, baseBytes: 0, logBytes: 0, mail: 0, mailDone: 0, owner: "", held: false });
      cell.deferred = this.#room() <= 0;
      if (!cell.deferred) this.#active.set(id, cell);
      try {
        await cell.start(wf, input);
        return { id, created: true };
      } catch (error) {
        const taken = (cell.lost as { code?: string } | undefined)?.code === "PREMIER_E_CELL_FENCED";
        if (!cell.lost) void cell.lose(error as Error, false);
        if (!taken) throw error;
        break;
      }
    }
    const row = await this.#store.get(id);
    if (!row) throw notFound(id);
    if (row.workflow !== wf.name) throw coded("PREMIER_E_EXECUTION_EXISTS", `execution "${id}" already exists and runs "${row.workflow}"`);
    return { id, created: false };
  }

  /**
   * Resolves once the event is durable. Events are deduplicated by `eventId` and kept if the workflow is not waiting
   * for them yet. False when the execution has already ended.
   */
  async deliverEvent(id: string, name: string, payload?: unknown, options: { eventId?: string } = {}): Promise<boolean> {
    checkText(name, "The event name");
    const eventId = options.eventId ?? randomUUID();
    checkText(eventId, "eventId");
    return this.#send(id, { eventId, name, payload });
  }

  /** Abort the running step and unwind: finally blocks and compensations still run. False when the execution has already ended. */
  async cancel(id: string): Promise<boolean> {
    return this.#send(id, { eventId: randomUUID(), name: null });
  }

  async get(id: string): Promise<WorkflowRun | null> {
    const row = await this.#store.get(id);
    return row ? toRun(row) : null;
  }

  /** The run plus every stored row the engine keeps for it, for debugging. Values stay encoded. */
  async inspect(id: string): Promise<(WorkflowRun & { detail: NonNullable<ReturnType<PremierCellRuntime["inspectExecution"]>> }) | null> {
    const run = await this.get(id);
    const detail = run && await this.#view(id, runtime => runtime.inspectExecution(id));
    return run && detail ? { ...run, detail } : null;
  }

  /** Wait for the execution to end, whichever process runs it. Rejects if it failed or was cancelled. */
  async result(id: string, options: { timeoutMs?: number } = {}): Promise<unknown> {
    const until = options.timeoutMs === undefined ? Infinity : performance.now() + options.timeoutMs;
    for (let delay = 20; ; delay = Math.min(delay * 2, this.#pollMs)) {
      const row = await this.#store.get(id);
      if (!row) throw notFound(id);
      if (isEnded(row.status)) break;
      const left = until - performance.now();
      if (left <= 0) throw coded("PREMIER_E_RESULT_TIMEOUT", `execution "${id}" is still ${row.status} after ${options.timeoutMs} ms`);
      await this.#ended(id, Math.min(delay, left));
    }
    const state = await this.#view(id, runtime => runtime.getExecutionState(id));
    if (!state) throw notFound(id);
    if (state.status === "COMPLETED") return state.result;
    if (state.status === "CANCELLED") throw coded("PREMIER_E_EXECUTION_CANCELLED", `execution "${id}" was cancelled`);
    const { name = "Error", message = "", code, cause } = state.error ?? {};
    throw Object.assign(new Error(message, { cause }), { name, code: code ?? "PREMIER_E_EXECUTION_FAILED" });
  }

  /** Runs across the whole deployment, newest first. Pass `cursor` back to get the next page. */
  async list(options: { status?: string; workflow?: string; limit?: number; cursor?: string } = {}): Promise<{ runs: WorkflowRun[]; cursor?: string }> {
    const limit = positive(options.limit ?? 50, "limit");
    if (limit > 1000) throw new RangeError("limit must be at most 1000");
    const rows = await this.#store.list({
      status: options.status, workflow: options.workflow, limit: limit + 1, before: options.cursor === undefined ? undefined : readCursor(options.cursor),
    });
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      runs: rows.slice(0, limit).map(toRun),
      ...(last && { cursor: Buffer.from(JSON.stringify([last.createdAt, last.id])).toString("base64url") }),
    };
  }

  /**
   * Begin claiming due work from the whole deployment. Without it the worker only runs what it starts or is sent, and
   * anything beyond `concurrency` waits for a worker that did call it.
   */
  run(): void {
    this.#assertOpen();
    this.#running = true;
    this.#pollIn(0);
  }

  /**
   * Stop claiming and wait for active executions to reach a wait or their end. After `drainMs` (default 30,000) the
   * rest are handed back at once. A provider call cut off there runs again elsewhere under the same idempotency key.
   * The store and its pool stay open.
   */
  close(options: { drainMs?: number } = {}): Promise<void> {
    return this.#closing ??= this.#close(options.drainMs ?? 30_000);
  }

  async #close(drainMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, drainMs); });
    clearTimeout(this.#timer);
    this.#timerAt = Infinity;
    await Promise.race([this.#polling, late]); // what it claimed is drained too. `#closing` is set from here on.
    for (const cell of this.#active.values()) cell.schedule(); // one held only for a nearby alarm lets go
    if (this.#active.size || this.#loading.size) {
      this.#pollIn(this.#pollMs); // a cancellation from another process can still end the drain early
      await Promise.race([new Promise<void>(resolve => { this.#drained = resolve; }), late]);
    }
    clearTimeout(timer);
    this.#closed = true;
    clearTimeout(this.#timer);
    clearInterval(this.#renewal);
    const closed = coded("PREMIER_E_WORKER_CLOSED", "the worker closed before this turn ended");
    const handedBack = Promise.all([...this.#active.values()].map(cell => cell.lose(closed, true, false)));
    // An unreachable store cannot be told. Its leases run out by themselves.
    await Promise.race([handedBack, new Promise<void>(resolve => { timer = setTimeout(resolve, HAND_BACK_MS); })]);
    clearTimeout(timer);
    for (const cell of this.#idle.values()) cell.close();
    this.#idle.clear();
  }

  #assertOpen(): void {
    if (this.#closing) throw coded("PREMIER_E_WORKER_CLOSED", "this worker is closed");
  }

  #room(): number {
    return this.#concurrency - this.#active.size - this.#loading.size;
  }

  /** The newest template, stored before any cell can refer to it. */
  async #template(): Promise<{ hash: string; image: Buffer }> {
    const newest = template ??= buildTemplate();
    if (!this.#templates.has(newest.hash)) {
      const stored = this.#store.putTemplate(newest.hash, compress(newest.image)).then(() => newest.image);
      this.#templates.set(newest.hash, stored);
      stored.catch(() => this.#templates.delete(newest.hash));
    }
    await this.#templates.get(newest.hash);
    return newest;
  }

  async #image(cell: StoredCell): Promise<{ cell: StoredCell; template: { hash: string; image: Buffer }; image: Buffer }> {
    const hash = cell.template;
    let loading = this.#templates.get(hash);
    if (!loading) {
      loading = this.#store.getTemplate(hash).then(bytes => {
        if (!bytes) throw coded("PREMIER_E_IMAGE_CORRUPT", `the template of execution "${cell.id}" is missing from the store`);
        return decompress(bytes);
      });
      this.#templates.set(hash, loading);
      loading.catch(() => this.#templates.delete(hash));
    }
    const base = { hash, image: await loading };
    const image = restore(base.image, cell);
    if (image) return { cell, template: base, image };
    // The claim waited for the previous owner's last append but read the log as it was before. It is complete now.
    const again = await this.#store.load(cell.id);
    const complete = again && restore(base.image, again);
    if (!complete) throw coded("PREMIER_E_IMAGE_CORRUPT", `the change log of execution "${cell.id}" is incomplete`);
    return { cell: { ...again, epoch: cell.epoch }, template: base, image: complete };
  }

  async #view<T>(id: string, read: (runtime: PremierCellRuntime) => T): Promise<T | null> {
    const stored = await this.#store.load(id);
    if (!stored) return null;
    const storage = openImage((await this.#image(stored)).image);
    try {
      return read(new PremierCellRuntime({ storage, clock: this.#clock, doId: id, memoryLeaseTable: this.#owner.memory }));
    } finally {
      storage.close();
    }
  }

  async #open(claimed: StoredCell, owner: string, sent: number): Promise<Cell> {
    try {
      const { cell: c, template: base, image } = await this.#image(claimed);
      const cell = new Cell(this.#owner, c.id, base, image, {
        epoch: c.epoch, seq: c.seq, baseSeq: c.baseSeq, baseBytes: c.base.length, logBytes: c.log.length,
        mail: c.mail, mailDone: c.mailDone, owner, held: true,
      });
      // Whatever this process still had for the execution is older than the claim.
      const old = this.#active.get(c.id) ?? this.#idle.get(c.id);
      if (old?.held) this.#report(fencedError(c.id), c.id);
      void old?.lose(fencedError(c.id), false);
      this.#active.set(c.id, cell);
      cell.leased(sent);
      if (c.mail > c.mailDone) await this.#fetchMail([cell]);
      cell.resume();
      return cell;
    } catch (error) {
      this.#report(error, claimed.id);
      await this.#store.abandon(claimed.id, owner, this.#clock.now(), true).catch(() => {});
      throw error;
    }
  }

  async #send(id: string, message: Message): Promise<boolean> {
    assertValidExecutionId(id);
    checkText(id, "id", "PREMIER_E_INVALID_EXECUTION_ID");
    const payload = message.name === null ? null : encode(message.payload, "STORAGE_LOCAL");
    let failures = 0;
    // The event never left a lost image, or left it under the same event ID, so it is safe to send again. Losing to
    // another owner can repeat. A store that refuses writes cannot.
    const again = (cell: Cell) => (cell.lost as { code?: string } | undefined)?.code === "PREMIER_E_CELL_FENCED" || cell.lost && failures++ === 0;
    for (;;) {
      while (this.#loading.has(id)) await this.#loading.get(id);
      this.#assertOpen();
      let cell = this.#active.get(id);
      const idle = this.#idle.get(id);
      if (!cell && idle && this.#room() > 0) {
        this.#idle.delete(id);
        this.#active.set(id, cell = idle);
      }
      if (cell) {
        try { return await cell.apply(message); } catch (error) {
          if (!again(cell)) throw error;
          continue;
        }
      }
      const owner = this.#owner.token(), sent = performance.now(), take = this.#room() > 0 ? { ...this.#take, owner } : null;
      const loading = (async () => {
        const reply = await this.#store.send(id, { eventId: message.eventId, name: message.name, payload }, take, this.#clock.now());
        return reply && typeof reply === "object" ? this.#open(reply, owner, sent) : reply;
      })();
      const done = loading.catch(() => {}).finally(() => { this.#loading.delete(id); this.#freed(); });
      this.#loading.set(id, done);
      const reply = await loading;
      if (reply === null) throw notFound(id);
      if (reply === "ended") return false;
      if (reply === "stored") return true;
      try { return await reply.apply(message); } catch (error) {
        if (!again(reply)) throw error;
      }
    }
  }

  async #fetchMail(cells: readonly Cell[]): Promise<void> {
    try {
      for (const m of await this.#store.mail(cells.map(c => c.id))) {
        const cell = this.#active.get(m.id);
        if (!cell || cell.lost || m.seq <= cell.position.mailDone) continue;
        // The commit that contains the event also deletes its row.
        cell.position.mailDone = m.seq;
        cell.apply({ eventId: m.eventId, name: m.name, payload: m.payload && decode(m.payload, "STORAGE_LOCAL") })
          .catch(error => { if (!cell.lost) this.#report(error, m.id); });
      }
      for (const cell of cells) cell.schedule();
    } catch (error) {
      this.#report(error); // the rows stay, and the next poll asks again
    }
  }

  #settled(cell: Cell, ended: boolean, wakeAt: number | null): void {
    if (this.#active.get(cell.id) === cell) this.#active.delete(cell.id);
    if (wakeAt !== null && this.#running) this.#pollIn(Math.max(0, wakeAt - this.#clock.now()) + 2); // Node timers can fire a little early
    if (ended || cell.deferred || cell.bytes > IDLE_BYTES || this.#closing) cell.close();
    else if (!this.#idle.has(cell.id)) {
      this.#idle.set(cell.id, cell);
      if (this.#idle.size > IDLE_CELLS) {
        const [oldest] = this.#idle.values();
        this.#idle.delete(oldest.id);
        oldest.close();
      }
    }
    this.#freed();
  }

  #freed(): void {
    if (this.#more) this.#pollIn(0);
    if (!this.#active.size && !this.#loading.size) this.#drained?.();
  }

  #ended(id: string, ms: number): Promise<void> {
    return new Promise(resolve => {
      const waiting = this.#waiters.get(id) ?? new Set();
      const wake = () => {
        clearTimeout(timer);
        waiting.delete(wake);
        if (!waiting.size) this.#waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#waiters.set(id, waiting.add(wake));
    });
  }

  async #renew(): Promise<void> {
    const held = [...this.#active.values()].filter(c => c.held).map(cell => ({ cell, id: cell.id, epoch: cell.position.epoch }));
    if (!held.length || this.#renewing) return; // a hung renewal runs into each cell's own deadline
    this.#renewing = true;
    const sent = performance.now();
    try {
      const kept = new Set(await this.#store.renew(held.map(({ id, epoch }) => ({ id, epoch })), this.#owner.leaseMs));
      for (const { cell, id, epoch } of held) {
        if (cell.lost || !cell.held || cell.position.epoch !== epoch) continue;
        if (kept.has(id)) cell.leased(sent);
        // With a write in flight the row may just have been released. That write's own answer decides.
        else if (!cell.writing) {
          this.#report(fencedError(id), id);
          void cell.lose(fencedError(id), false);
        }
      }
    } catch (error) {
      this.#report(error);
    } finally {
      this.#renewing = false;
    }
  }

  #pollIn(ms: number): void {
    const at = performance.now() + ms;
    if (this.#closed || this.#timerAt <= at) return;
    clearTimeout(this.#timer);
    this.#timerAt = at;
    this.#timer = setTimeout(() => {
      this.#timerAt = Infinity;
      if (this.#polling) return this.#pollIn(1);
      this.#polling = this.#poll().finally(() => {
        this.#polling = undefined;
        if (this.#running && !this.#closing || this.#active.size) {
          this.#pollIn(this.#more && this.#room() > 0 && !this.#pollFailures ? 0 : Math.min(30_000, this.#pollMs * 2 ** Math.min(this.#pollFailures, 10)));
        }
      });
    }, Math.min(ms, 0x7fff_ffff));
  }

  async #poll(): Promise<void> {
    try {
      const held = [...this.#active.values()].filter(c => c.held);
      const limit = this.#running && !this.#closing ? Math.min(this.#room(), CLAIM_BATCH) : 0;
      this.#more = this.#running && !this.#closing && limit <= 0;
      const mail = held.length ? this.#fetchMail(held) : undefined;
      if (limit > 0) {
        const owner = this.#owner.token(), sent = performance.now();
        const cells = await this.#store.claimDue({ ...this.#take, owner }, this.#clock.now(), limit);
        this.#more = cells.length === limit;
        if (this.#closed) return void await Promise.all(cells.map(c => this.#store.abandon(c.id, owner, this.#clock.now(), false)));
        for (const c of cells) {
          this.#loading.set(c.id, this.#open(c, owner, sent).catch(() => {}).finally(() => { this.#loading.delete(c.id); this.#freed(); }));
        }
        await this.#reportStranded();
      }
      await mail;
      this.#pollFailures = 0;
    } catch (error) {
      this.#pollFailures++;
      this.#report(error);
    }
  }

  async #reportStranded(): Promise<void> {
    const now = performance.now();
    if (now < this.#strandedAt) return;
    this.#strandedAt = now + STRANDED_MS;
    for (const { build, count } of await this.#store.stranded(this.#take.builds, SCHEMA_VERSION, this.#clock.now() - STRANDED_MS)) {
      this.#report(coded("PREMIER_E_BUILD_MISSING", `${count} due execution(s) need the build "${build}", which this worker does not have or which a newer Premier wrote. Pass that build in retainedWorkflows`));
    }
  }
}

function readCursor(cursor: string): { createdAt: number; id: string } {
  try {
    const [createdAt, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [unknown, unknown];
    if (Number.isSafeInteger(createdAt) && typeof id === "string") return { createdAt: createdAt as number, id };
  } catch { /* reported below */ }
  throw coded("PREMIER_E_INVALID_CURSOR", "cursor must come from an earlier list() result");
}

/**
 * Run workflows in this process and keep them in `store`. Start as many workers on one store as you like: each
 * execution runs in one of them at a time, and any of them can finish what another began.
 */
export function createWorker(options: WorkerOptions): PremierWorker {
  return new PremierWorker(options);
}
