// SPDX-License-Identifier: MIT OR Apache-2.0
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { decode, encode } from "@premierdev/cde";
import { buildTemplate, compress, decompress, ImagePool, openImage, restore } from "./cell-image.ts";
import type { CellRow, CellStore, CellWrite, CellWritten, ClaimFilter, StoredCell } from "./cell-store.ts";
import { buildOf, Cell, fencedError, isEnded, sized, type CellOwner, type Message } from "./cell.ts";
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
  /**
   * How long a dead worker keeps its executions (default 30,000). Steps may run longer: live workers renew. A store call
   * that takes more than a quarter of this counts as failed and is tried again, so keep it well above four slow statements.
   */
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
  /** The compiled build it runs on, as `name@hash`. A build in `retainedWorkflows` can go once no RUNNING or BLOCKED run has it. */
  build: string;
  /** RUNNING (also while waiting), COMPLETED, FAILED, CANCELLED or BLOCKED. */
  status: string;
  /** Why it failed. On a COMPLETED or CANCELLED run: the undo of a losing branch gave up (PREMIER_E_COMPENSATION_FAILED). */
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
/** Together less than the 30 seconds Kubernetes gives a process between SIGTERM and SIGKILL. */
const DRAIN_MS = 20_000, HAND_BACK_MS = 5000;

const coded = (code: string, message: string, extra?: object): Error => Object.assign(new Error(`${code}: ${message}`), { code }, extra);
const codeOf = (error: unknown) => (error as { code?: unknown } | undefined)?.code;
/** A value over the size limit is the caller's to fix, so say what the limit is. */
const refused = (error: unknown) => codeOf(error) === "PREMIER_E_CDE_MAX_BYTES_EXCEEDED"
  ? Object.assign(new Error(sized(codeOf(error), (error as Error).message), { cause: error }), { code: codeOf(error) }) : error;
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

type Late = (method: string, args: unknown[], value: unknown, sent: number) => void;

/**
 * A connection can die without a word, so no call may wait for its answer longer than `ms`. An answer that comes after
 * that goes to `late`, because it may have taken a lease that nobody here knows of.
 */
function bounded(store: CellStore, ms: number, late: Late): CellStore {
  return new Proxy(store, {
    get: (target, method) => (...args: unknown[]) => new Promise((resolve, reject) => {
      const sent = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        timer = undefined;
        reject(coded("PREMIER_E_STORE_TIMEOUT", `the store did not answer "${String(method)}" within ${ms} ms`));
      }, ms);
      (target as unknown as Record<PropertyKey, (...args: unknown[]) => Promise<unknown>>)[method](...args).then(value => {
        if (!timer) return late(String(method), args, value, sent);
        clearTimeout(timer);
        resolve(value);
      }, error => {
        clearTimeout(timer);
        reject(error as Error);
      });
    }),
  });
}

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
    const meta = fn.meta as {
      checkpoints?: { kind: string; label?: string; branch_ops?: string[] }[];
      usesSearch?: boolean;
      bareOnRollback?: readonly string[];
    } | undefined;
    const checkpoints = meta?.checkpoints ?? [];
    for (const point of checkpoints) {
      if (SHARED_CELL.has(point.kind)) refuse(`ctx.${point.kind[0].toLowerCase()}${point.kind.slice(1)}("${point.label ?? ""}")`);
      const branch = point.branch_ops?.find(op => BRANCH_OP.test(op));
      if (branch) refuse(`ctx.${branch}`);
      const callee = point.kind === "Call" ? functions.filter(f => point.label?.startsWith(`call:${f.name}:`)) : [];
      // A call inside a combinator does not say which function it is.
      if (point.kind === "Call" && !callee.length || point.branch_ops?.some(op => op.startsWith("call("))) callee.push(...functions);
      for (const f of callee) reached.add(f);
    }
    // Compiler metadata reports ctx.search and bare ctx.onRollback directly. Fall back to the legacy
    // step-source scan only for bundles compiled by <= 0.1.9 that do not emit these fields.
    const hasSearchMeta = typeof meta?.usesSearch === "boolean";
    const hasRollbackMeta = Array.isArray(meta?.bareOnRollback);
    if (meta?.usesSearch) refuse("ctx.search");
    if (hasRollbackMeta && meta.bareOnRollback!.length > 0) {
      throw coded("PREMIER_E_UNSUPPORTED_WORKFLOW", `workflow "${name}" calls ctx.onRollback(${meta.bareOnRollback![0]}) without a function. Pass the undo as the second argument`);
    }
    if (!hasSearchMeta || !hasRollbackMeta) {
      // Legacy fallback: the emitted function takes the context as its second parameter.
      const source = String(fn.step), ctx = /\(\s*[\w$]+\s*,\s*([\w$]+)/.exec(source)?.[1].replaceAll("$", "\\$");
      if (!hasSearchMeta && ctx && new RegExp(`(?<![\\w$.])${ctx}\\.search\\(`).test(source)) refuse("ctx.search");
      if (!hasRollbackMeta) {
        const undo = ctx && new RegExp(`(?<![\\w$.])${ctx}\\.onRollback\\(\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^(),]+?)\\s*\\)`).exec(source);
        if (undo) throw coded("PREMIER_E_UNSUPPORTED_WORKFLOW", `workflow "${name}" calls ctx.onRollback(${undo[1]}) without a function. Pass the undo as the second argument`);
      }
    }
  }
  return compiled;
}

const toRun = (r: CellRow): WorkflowRun => ({
  id: r.id, workflow: r.workflow, build: r.build, status: r.status,
  ...(r.errorCode === null ? {} : { error: { code: r.errorCode, message: r.errorMessage ?? "" } }),
  createdAt: r.createdAt, updatedAt: r.updatedAt, wakeAt: r.wakeAt,
});

let template: ReturnType<typeof buildTemplate> | undefined;

export class PremierWorker {
  readonly #store: CellStore;
  readonly #owner: CellOwner;
  readonly #claim: Omit<ClaimFilter, "owner">;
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
  /** Callers of result(). Told the outcome when this process reaches it, and nothing when it lets the execution go. */
  readonly #waiters = new Map<string, Set<(cell?: Cell) => void>>();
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
  /** Timers due by then have been looked for. */
  #polledAt = 0;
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
    this.#store = bounded(options.store, leaseMs / 4, (...answer) => this.#late(...answer));
    const workflows = [...retained, ...current];
    this.#claim = { leaseMs, builds: [...new Set(workflows.map(buildOf))], engine: SCHEMA_VERSION };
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
      images: new ImagePool(Math.min(this.#concurrency, IDLE_CELLS)),
      get closing() { return worker.#closing !== undefined; },
      get crowded() { return worker.#more; },
      token: () => `${prefix}/${++claims}`,
      activate: cell => {
        if (this.#idle.get(cell.id) === cell) this.#idle.delete(cell.id);
        if (!this.#active.has(cell.id)) this.#active.set(cell.id, cell);
        this.#pollIn(this.#pollMs);
      },
      settled: (cell, ended) => this.#settled(cell, ended),
      dropped: cell => {
        if (this.#idle.get(cell.id) === cell) this.#idle.delete(cell.id);
        if (this.#active.get(cell.id) === cell) this.#active.delete(cell.id);
        this.#tell(cell.id);
        if (cell.napping && this.#running) this.#pollIn(0); // its timer is due
        this.#freed();
      },
      ended: cell => {
        // Free its slot first: whoever hears of the result may start the next execution at once.
        if (!cell.held && !this.#closing && this.#active.get(cell.id) === cell) this.#active.delete(cell.id);
        this.#tell(cell.id, cell);
      },
      fetchMail: cell => this.#fetchMail([cell]),
      report: this.#report,
    };
    this.#renewal = setInterval(() => void this.#renew(), Math.max(1, Math.floor(leaseMs / 3)));
    this.#renewal.unref();
  }

  /**
   * Resolves once the execution is durable. Starting the same workflow again under one ID returns the first execution.
   * PREMIER_E_START_UNCONFIRMED means the store never said whether it has the execution. The error carries the `id`:
   * start it again under that one, because a new ID could run the work twice.
   */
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
    let failure: Error | undefined;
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
        { epoch: Date.now(), seq: 0, baseSeq: 1, baseBytes: 0, logBytes: 0, mail: 0, mailDone: 0, owner: "", held: false });
      cell.deferred = this.#room() <= 0;
      if (!cell.deferred) this.#active.set(id, cell);
      try {
        await cell.start(wf, input);
        if (cell.deferred) this.#crowd();
        return { id, created: true };
      } catch (error) {
        if (!cell.lost) { // the engine refused it, so nothing was written
          void cell.lose(error as Error, false);
          throw refused(error);
        }
        if (codeOf(cell.lost) !== "PREMIER_E_CELL_FENCED") failure = cell.lost;
        break;
      }
    }
    const row = await this.#store.get(id).catch((error: Error) => { failure ??= error; });
    if (row && row.workflow !== wf.name) throw coded("PREMIER_E_EXECUTION_EXISTS", `execution "${id}" already exists and runs "${row.workflow}"`);
    if (row) return { id, created: options.id === undefined }; // nobody else can know an ID made here
    if (!failure) {
      const stale = this.#idle.get(id);
      if (!stale) throw notFound(id);
      void stale.lose(notFound(id), false); // its row was deleted, so the ID is free again
      return this.start(workflow, input, options);
    }
    throw coded("PREMIER_E_START_UNCONFIRMED", `the store did not confirm execution "${id}", which may exist. Start it again under the same id. ${failure.message}`, { id, cause: failure });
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

  /**
   * Run the compensations of a failed execution again after they gave up, once you have fixed what stopped them.
   * Resolves as soon as that is durable, with how many there are: 0 when none failed or the execution has not ended.
   * Rejects with PREMIER_E_CELL_FENCED while another worker still finishes a losing branch of the ended execution.
   */
  async retryCompensations(id: string): Promise<number> {
    assertValidExecutionId(id);
    checkText(id, "id", "PREMIER_E_INVALID_EXECUTION_ID");
    for (let tries = 1; ; tries++) {
      while (this.#loading.has(id)) await this.#loading.get(id);
      this.#assertOpen();
      const cell = this.#active.get(id) ?? await this.#reopen(id);
      if (!cell) return 0;
      try {
        const failed = await cell.retryCompensations();
        if (failed && cell.deferred) this.#crowd();
        return failed;
      } catch (error) {
        // Someone was faster, most likely with the same request. The row says what is left to do.
        if (codeOf(error) !== "PREMIER_E_CELL_FENCED" || tries === 3) throw error;
      }
    }
  }

  /** An ended execution without its lease, or nothing while it runs. */
  #reopen(id: string): Promise<Cell | null> {
    const loading = (async () => {
      const row = await this.#store.get(id);
      if (!row) throw notFound(id);
      if (!isEnded(row.status)) return null;
      if (!this.#claim.builds.includes(row.build)) throw coded("PREMIER_E_BUILD_MISSING", `execution "${id}" needs the build "${row.build}". Pass that build in retainedWorkflows`);
      const stored = await this.#store.load(id);
      if (!stored) throw notFound(id);
      const { cell: c, template: base, image } = await this.#image(stored);
      this.#assertRunning();
      // Nobody owns an ended execution, so its first write takes the lease, or fails if someone was faster.
      const cell = new Cell(this.#owner, id, base, image, {
        epoch: c.epoch, seq: c.seq, baseSeq: c.baseSeq, baseBytes: c.base.length, logBytes: c.log.length,
        mail: c.mail, mailDone: c.mailDone, owner: "", held: false,
      });
      cell.deferred = this.#room() < 0; // this load holds a slot already
      if (!cell.deferred) this.#active.set(id, cell);
      return cell;
    })();
    this.#loading.set(id, loading.catch(() => {}).finally(() => { this.#loading.delete(id); this.#freed(); }));
    return loading;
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
    let state = null as ReturnType<PremierCellRuntime["getExecutionState"]>, wake = () => {};
    // A run that had ended can be running its undos again by the time it is read.
    const read = (runtime: PremierCellRuntime) => {
      const now = runtime.getExecutionState(id);
      if (isEnded(now?.status)) state = now;
      return now?.status;
    };
    const told = (cell?: Cell) => {
      if (cell) read(cell.runtime);
      wake();
    };
    const waiting = this.#waiters.get(id) ?? new Set();
    this.#waiters.set(id, waiting.add(told));
    try {
      for (let pause = 20; !state; pause = Math.min(pause * 2, this.#pollMs)) {
        const left = until - performance.now(), here = left > 0 ? this.#active.get(id) : undefined;
        if (here?.done) told(here); // a losing branch can keep a finished execution here
        if (state) break;
        if (!here) { // an execution that runs here needs no question: this process hears first
          let status: string | null | undefined = (await this.#store.get(id))?.status;
          if (isEnded(status) && !state) status = await this.#view(id, read);
          if (!status && !state) throw notFound(id);
          if (!state && left <= 0) throw coded("PREMIER_E_RESULT_TIMEOUT", `execution "${id}" is still ${status} after ${options.timeoutMs} ms`);
        }
        if (state) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>(resolve => { timer = setTimeout(wake = resolve, Math.min(here ? this.#pollMs : pause, left)); });
        clearTimeout(timer);
      }
    } finally {
      waiting.delete(told);
      if (!waiting.size && this.#waiters.get(id) === waiting) this.#waiters.delete(id);
    }
    if (state.status === "COMPLETED") return state.result;
    if (state.status === "CANCELLED") throw coded("PREMIER_E_EXECUTION_CANCELLED", `execution "${id}" was cancelled`);
    const { name = "Error", message = "", code, cause } = state.error ?? {};
    throw Object.assign(new Error(sized(code, message), { cause }), { name, code: code ?? "PREMIER_E_EXECUTION_FAILED" });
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
   * Stop claiming and wait for active executions to reach a wait or their end. After `drainMs` (default 20,000) the
   * rest are handed back at once. A provider call cut off there runs again elsewhere under the same idempotency key.
   * The store and its pool stay open.
   *
   * Handing back takes up to 5 seconds more if the store is slow, so the default fits the 30 seconds Kubernetes waits
   * before it kills a process. If your platform waits less, pass its limit minus those 5 seconds and a little room.
   */
  close(options: { drainMs?: number } = {}): Promise<void> {
    return this.#closing ??= this.#close(options.drainMs ?? DRAIN_MS);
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
    const handedBack = (async () => {
      await Promise.all([...this.#active.values()].map(cell => cell.lose(closed, true, false)));
      await this.#polling; // a claim still on its way comes back through #loading
      while (this.#loading.size) await Promise.all(this.#loading.values());
    })();
    // An unreachable store cannot be told. Its leases run out by themselves.
    await Promise.race([handedBack, new Promise<void>(resolve => { timer = setTimeout(resolve, HAND_BACK_MS); })]);
    clearTimeout(timer);
    for (const cell of this.#idle.values()) cell.close();
    this.#idle.clear();
    this.#owner.images.close();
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

  /** Nothing may begin once `close()` hands back what is left. */
  #assertRunning(): void {
    if (this.#closed) throw coded("PREMIER_E_WORKER_CLOSED", "the worker closed before this turn started");
  }

  /** Run what a claim returned, or give it back if this worker closed in the meantime. */
  async #open(claimed: StoredCell, owner: string, sent: number): Promise<Cell> {
    try {
      this.#assertRunning();
      const { cell: c, template: base, image } = await this.#image(claimed);
      this.#assertRunning();
      const cell = new Cell(this.#owner, c.id, base, image, {
        epoch: c.epoch, seq: c.seq, baseSeq: c.baseSeq, baseBytes: c.base.length, logBytes: c.log.length,
        mail: c.mail, mailDone: c.mailDone, owner, held: true,
      });
      const old = this.#active.get(c.id) ?? this.#idle.get(c.id);
      if (old && old.position.epoch > c.epoch) throw fencedError(c.id); // an answer so late that another claim came first
      // Otherwise whatever this process still had for the execution is older than the claim.
      if (old?.held && !old.writing) this.#report(fencedError(c.id), c.id); // an unanswered write may be the release
      void old?.lose(fencedError(c.id), false);
      this.#active.set(c.id, cell);
      cell.leased(sent);
      if (c.mail > c.mailDone) await this.#fetchMail([cell]);
      cell.resume();
      return cell;
    } catch (error) {
      const closed = codeOf(error) === "PREMIER_E_WORKER_CLOSED";
      if (!closed) this.#report(error, claimed.id);
      await this.#store.abandon(claimed.id, owner, this.#clock.now(), !closed).catch(() => {});
      throw error;
    }
  }

  async #send(id: string, message: Message): Promise<boolean> {
    assertValidExecutionId(id);
    checkText(id, "id", "PREMIER_E_INVALID_EXECUTION_ID");
    let payload: Uint8Array | null = null, failures = 0;
    try {
      if (message.name !== null) payload = encode(message.payload, "STORAGE_LOCAL");
    } catch (error) { throw refused(error); }
    // The event never left a lost image, or left it under the same event ID, so it is safe to send again. Losing to
    // another owner can repeat. A store that refuses writes cannot.
    const again = (cell: Cell) => codeOf(cell.lost) === "PREMIER_E_CELL_FENCED" || cell.lost && failures++ === 0;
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
      const owner = this.#owner.token(), sent = performance.now(), take = this.#room() > 0 ? { ...this.#claim, owner } : null;
      const loading = (async () => {
        const reply = await this.#store.send(id, { eventId: message.eventId, name: message.name, payload }, take, this.#clock.now());
        return reply && typeof reply === "object" ? this.#open(reply, owner, sent) : reply;
      })();
      const done = loading.catch(() => {}).finally(() => { this.#loading.delete(id); this.#freed(); });
      this.#loading.set(id, done);
      const reply = await loading;
      if (reply === null) throw notFound(id);
      if (reply === "ended") return false;
      if (reply === "stored") {
        if (!take) this.#crowd();
        return true;
      }
      // Not apply(): whatever was acknowledged before this call came along with the claim.
      try { return await reply.deliver(message); } catch (error) {
        if (!again(reply)) throw error;
      }
    }
  }

  async #fetchMail(cells: readonly Cell[]): Promise<void> {
    for (const m of await this.#store.mail(cells.map(c => c.id))) {
      const cell = this.#active.get(m.id);
      if (!cell || cell.lost || m.seq <= cell.position.mailDone) continue;
      // The commit that contains the event also deletes its row.
      cell.position.mailDone = m.seq;
      cell.deliver({ eventId: m.eventId, name: m.name, payload: m.payload && decode(m.payload, "STORAGE_LOCAL") })
        .catch(error => { if (!cell.lost) this.#report(error, m.id); });
    }
    for (const cell of cells) cell.schedule();
  }

  #take(claimed: StoredCell, owner: string, sent: number): void {
    this.#loading.set(claimed.id, this.#open(claimed, owner, sent).catch(() => {}).finally(() => { this.#loading.delete(claimed.id); this.#freed(); }));
  }

  /** The caller has given up on this answer. If it took a lease, use the lease or return it. */
  #late(method: string, args: unknown[], value: unknown, sent: number): void {
    if (method === "claimDue") {
      for (const cell of value as StoredCell[]) this.#take(cell, (args[0] as ClaimFilter).owner, sent);
    } else if (method === "send" && value && typeof value === "object") {
      this.#take(value as StoredCell, (args[2] as ClaimFilter).owner, sent);
    } else if (method === "insert" || method === "write") {
      const { id, token, claim } = args[0] as CellWrite;
      // While the cell lives it is sending this write again, and that answer counts.
      if (!claim || !value || (value as CellWritten).released || this.#active.get(id)?.position.owner === token) return;
      void this.#store.abandon(id, token, this.#clock.now(), false).catch(() => {});
    }
  }

  #settled(cell: Cell, ended: boolean): void {
    if (this.#active.get(cell.id) === cell) this.#active.delete(cell.id);
    if (!ended) this.#tell(cell.id);
    if (cell.wakeAt !== null && this.#running) this.#pollIn(Math.max(0, cell.wakeAt - this.#clock.now()) + 2); // Node timers can fire a little early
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

  /** Something waits for a slot. Executions that hold one only for a timer that is close give it up. */
  #crowd(): void {
    if (!this.#running) return; // nobody here would pick them up again
    this.#more = true;
    for (const cell of this.#active.values()) if (cell.napping) cell.schedule();
  }

  #tell(id: string, cell?: Cell): void {
    for (const told of this.#waiters.get(id) ?? []) told(cell);
  }

  async #renew(): Promise<void> {
    if (this.#renewing) return;
    this.#renewing = true;
    // Try again at once, on another connection if the last one hung. Each cell stops at its own deadline, which ends this.
    for (let failed = false; !this.#closed; failed = true) {
      const held = [...this.#active.values()].filter(c => c.held).map(cell => ({ cell, id: cell.id, epoch: cell.position.epoch }));
      if (!held.length) break;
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
        break;
      } catch (error) {
        if (!failed) this.#report(error);
        await delay(this.#owner.leaseMs / 50);
      }
    }
    this.#renewing = false;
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
          let next = Math.min(30_000, this.#pollMs * 2 ** Math.min(this.#pollFailures, 10));
          if (!this.#pollFailures && this.#running) {
            if (this.#more && this.#room() > 0) next = 0;
            // One poll can stand in front of several timers, so look at all that are known here.
            // A worker without a free slot cannot claim them, and looks again as soon as it has one.
            if (this.#room() > 0) for (const { wakeAt } of this.#idle.values()) if (wakeAt !== null && wakeAt > this.#polledAt) next = Math.min(next, Math.max(0, wakeAt - this.#clock.now()) + 2);
          }
          this.#pollIn(next);
        }
      });
    }, Math.min(ms, 0x7fff_ffff));
  }

  async #poll(): Promise<void> {
    try {
      const held = [...this.#active.values()].filter(c => c.held);
      const claiming = this.#running && !this.#closing, limit = claiming ? Math.min(this.#room(), CLAIM_BATCH) : 0;
      const mail = held.length ? this.#fetchMail(held).catch(this.#report) : undefined; // the rows stay, and the next poll asks again
      this.#more = false;
      if (claiming && limit <= 0) this.#crowd();
      if (limit > 0) {
        const owner = this.#owner.token(), sent = performance.now(), now = this.#clock.now();
        const cells = await this.#store.claimDue({ ...this.#claim, owner }, now, limit);
        this.#polledAt = now;
        this.#more = cells.length === limit;
        for (const c of cells) this.#take(c, owner, sent);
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
    for (const { build, count } of await this.#store.stranded(this.#claim.builds, SCHEMA_VERSION, this.#clock.now() - STRANDED_MS)) {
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
