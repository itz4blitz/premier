// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/testing - Sub-20ms in-memory `node:sqlite` Virtual Clock & Crash/Eviction Harness (ADR-0016)

import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { setImmediate, setTimeout } from "node:timers/promises";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  PremierCellRuntime,
  SqliteStatements,
  parseDurationMs,
  type CompiledWorkflow,
  type DoStorageAdapter,
  type ExecutionSnapshot,
  type PremierCellRuntimeOptions,
} from "@premierdev/runtime";
import { validateStandardSchema, type StandardSchemaV1 } from "@premierdev/client";
import { createFaults, isCrash, type CrashPhase, type CrashPoint, type CrashSchedule } from "./faults.ts";

export type { CrashPhase, CrashPoint, CrashSchedule } from "./faults.ts";
export { runScenario, type ScenarioDriver, type ScenarioEvent, type ScenarioExpectation, type ScenarioOptions, type ScenarioReport, type WorkflowWait } from "./scenario.ts";

class InMemoryDoStorage extends SqliteStatements implements DoStorageAdapter {
  readonly transactionalAlarms = true as const;
  readonly nestedSavepoints = true as const;
  #kvMap = new Map<string, unknown>();
  #kvBaseline?: Map<string, unknown>;
  #kvExposed = false;
  readonly sqlLog: string[] = [];
  alarmAtMs: number | null = null;
  txDepth = 0;
  /** Only in the `gated` mode: commits are not durable until it settles. Replace it to make a flush fail. */
  flush?: () => Promise<void> | undefined;
  constructor() {
    super(new DatabaseSync(":memory:"), sql => this.sqlLog.push(sql));
  }

  // SQL-only turns need no copy of the entire KV store. Each nested savepoint
  // shares its initial map until the first write at that level.
  #writableKv(): Map<string, unknown> {
    if (this.#kvMap === this.#kvBaseline) this.#kvMap = new Map(this.#kvMap);
    return this.#kvMap;
  }

  // Tests can retain and mutate the raw map. Once it escapes, eagerly snapshot
  // future savepoints because those writes no longer go through the KV methods.
  get kvMap(): Map<string, unknown> {
    this.#kvExposed = true;
    return this.#writableKv();
  }
  set kvMap(map: Map<string, unknown>) {
    this.#kvExposed = true;
    this.#kvMap = map;
  }

  // Values are copied in and out, as real storage serializes them: a caller that mutates what it put or got changes nothing stored.
  readonly kv = {
    get: (k: string) => {
      const v = this.#kvMap.get(k);
      return typeof v === "object" && v !== null ? structuredClone(v) : v;
    },
    put: (k: string, v: unknown) => {
      this.#writableKv().set(k, typeof v === "object" && v !== null ? structuredClone(v) : v);
    },
    delete: (k: string) => { this.#writableKv().delete(k); },
    snapshot: () => structuredClone(Object.fromEntries(this.#kvMap.entries())),
  };

  // One slot, as on a Durable Object: the last call wins.
  setAlarm(tsMs: number): void {
    this.alarmAtMs = tsMs;
  }

  deleteAlarm(): void {
    this.alarmAtMs = null;
  }

  // A savepoint per level, as on a Durable Object: a nested transaction that throws loses only its own writes.
  transactionSync<T>(fn: () => T): T {
    const depth = this.txDepth;
    // Releasing our outermost savepoint must commit. Inside a host-owned
    // transaction a later rollback could erase an acknowledged intent.
    if (!depth && this.db.isTransaction) throw new Error("SQLite transaction already open outside transactionSync");
    const outer = this.#kvBaseline;
    const kvBackup = this.#kvExposed ? new Map(this.#kvMap) : this.#kvMap;
    const alarm = this.alarmAtMs;
    this.savepoint("SAVEPOINT", depth);
    this.txDepth++;
    this.#kvBaseline = kvBackup;
    try {
      const res = fn();
      this.savepoint("RELEASE", depth);
      return res;
    } catch (err) {
      this.#kvMap = kvBackup;
      this.alarmAtMs = alarm;
      this.rollback(depth, err);
      throw err;
    } finally {
      this.#kvBaseline = outer;
      this.txDepth--;
    }
  }
}

const isolateGone = () => Object.assign(new Error("injected crash: this isolate is gone"), { code: "INJECTED_CRASH" });

/**
 * The storage as one runtime (one isolate) sees it. After `simulateEviction` every read and write through the old
 * runtime's view throws the injected-crash error: a branch it still has in flight sees and commits nothing, as when a
 * real process is gone.
 * Between a crash hook firing and `simulateEviction` the runtime is still the live one and its branches still commit.
 */
function isolateView(storage: InMemoryDoStorage) {
  let dead = false;
  const alive = (): void => {
    if (dead) throw isolateGone();
  };
  // Each call goes to `storage` by name at call time, so a test that replaces a method on it still sees every call.
  const view: DoStorageAdapter & { deleteAlarm(): void } = {
    reportsChanges: storage.reportsChanges,
    transactionalAlarms: storage.transactionalAlarms,
    nestedSavepoints: storage.nestedSavepoints,
    get inTransaction() { alive(); return storage.inTransaction; },
    kv: {
      get: (k) => (alive(), storage.kv.get(k)),
      put: (k, v) => (alive(), storage.kv.put(k, v)),
      delete: (k) => (alive(), storage.kv.delete(k)),
    },
    exec: (sql) => (alive(), storage.exec(sql)),
    prepare: (sql) => (alive(), storage.prepare(sql)),
    run: (sql, params) => (alive(), storage.run(sql, params)),
    get: (sql, params) => (alive(), storage.get(sql, params)),
    all: (sql, params) => (alive(), storage.all(sql, params)),
    readAlarmSync: () => (alive(), storage.alarmAtMs),
    setAlarm: (t) => (alive(), storage.setAlarm(t)),
    deleteAlarm: () => (alive(), storage.deleteAlarm()),
    transactionSync: (fn) => (alive(), storage.transactionSync(fn)),
    ...(storage.flush && { flush: () => (alive(), storage.flush!()) }),
  };
  return {
    view,
    /** An injected crash ended it. */
    crashed: false,
    kill: (): void => {
      dead = true;
    },
  };
}

/**
 * The `gated` mode: commits are durable only once `storage.flush` settles, as on a cell whose database is an image in
 * memory with its durable copy in PostgreSQL (ADR-0031). A crash goes back to the last image that was flushed. Writes a
 * test makes on `rt.storage` itself are its own setup and do not count.
 */
function createCommitGate(storage: InMemoryDoStorage, landed: boolean) {
  const capture = () => ({ db: storage.db.serialize(), kv: storage.kv.snapshot(), alarmAtMs: storage.alarmAtMs });
  const countChanges = () => storage.db.prepare("SELECT total_changes() AS n");
  let changes = countChanges();
  let image = capture();
  let committed = 0;
  let durable = 0;
  let epoch = 0;
  let touched = false;
  let refused = false;
  let next: Promise<void> | undefined;
  let flushing = 0;
  /**
   * The last flush of the running code. `fresh` from when it settles until that code commits again, and no longer than
   * the current event loop turn: a call right behind its flush has seen no commit of a sibling branch since, any later
   * one may have (a parent whose branches have ended).
   */
  const flushed = new AsyncLocalStorage<{ fresh: boolean }>();

  storage.flush = () => {
    if (committed === durable) return undefined;
    const owner = epoch;
    // Branches launched together commit together, as they would in one round trip to the database.
    if (next) return next;
    flushing++;
    return next = Promise.resolve().then(async () => {
      next = undefined;
      const upTo = committed;
      const copy = owner === epoch ? capture() : image;
      await setImmediate();
      if (owner !== epoch) throw isolateGone();
      durable = upTo;
      image = copy;
    }).finally(() => void flushing--);
  };

  /** The host writes a commit soon after it, whether or not anything waits: a fast branch is not lost while a slow one runs. */
  let soon: Promise<void> | undefined;
  function writeSoon(owner = epoch): void {
    soon ??= setImmediate().then(() => {
      soon = undefined;
      return storage.flush!();
    }).catch(() => void (refused ||= owner === epoch));
  }

  function track<T>(call: () => T): T {
    if (storage.txDepth) return call();
    const before = changes.get()!.n;
    const { alarmAtMs } = storage;
    touched = false;
    try {
      return call();
    } finally {
      if (touched || storage.alarmAtMs !== alarmAtMs || changes.get()!.n !== before) {
        committed++;
        const last = flushed.getStore();
        if (last) last.fresh = false;
        writeSoon();
      }
    }
  }

  return {
    flushing: () => flushing > 0,
    /** Count what the runtime commits through its view. */
    watchWrites(view: DoStorageAdapter): void {
      const owner = epoch;
      const v = view as unknown as Record<string, (...args: unknown[]) => unknown>;
      for (const name of ["exec", "run", "get", "all", "setAlarm", "deleteAlarm", "transactionSync"]) {
        const call = v[name];
        v[name] = (...args) => owner !== epoch ? call(...args) : track(() => {
          // Schema changes are not in SQLite's change counter.
          if (name === "exec") touched = true;
          return call(...args);
        });
      }
      const flush = view.flush!;
      view.flush = () => {
        const last = { fresh: false };
        const before = committed;
        flushed.enterWith(last);
        const done = (): undefined => {
          last.fresh = durable >= before;
          void setImmediate().then(() => (last.fresh = false));
        };
        const wait = flush();
        return wait ? wait.then(done, (err) => { refused ||= owner === epoch; throw err; }) : done();
      };
      const { put, delete: remove } = view.kv;
      view.kv.put = (k, value) => track(() => (put(k, value), void (touched = true)));
      view.kv.delete = (k) => track(() => (remove(k), void (touched = true)));
    },
    /** Uncaught on purpose: the runtime must not be able to journal this as the failure of a step. */
    assertDurable(what: string): void {
      if (committed === durable || flushed.getStore()?.fresh) return;
      const err = new Error(`${what} ran before the writes it depends on were durable`);
      queueMicrotask(() => { throw err; });
      throw err;
    },
    /** `kept`: what was committed reached the database, as when a host closes. A host whose flush was refused has lost the cell. */
    crash(kept: boolean): void {
      epoch++;
      if (landed || kept && !refused) image = capture();
      else if (committed !== durable) {
        storage.db.deserialize(image.db);
        storage.exec("SELECT 1"); // drops the statements prepared against the database it replaced
        changes = countChanges();
        storage.kvMap = new Map(Object.entries(image.kv));
        storage.alarmAtMs = image.alarmAtMs;
      }
      durable = committed;
      refused = false;
      next = undefined;
    },
  };
}

/** `target`, with `before` called ahead of each of its functions, or of the one named. */
function intercept<T extends object>(target: T, before: (name: string) => void, only?: string): T {
  return new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (!only || key === only) before(String(key));
        return Reflect.apply(value, t, args) as unknown;
      };
    },
  });
}

export interface WorkflowHandle {
  readonly executionId: string;
  result<T = unknown>(): Promise<T>;
  status(): ExecutionSnapshot | null;
}

/** Runtime options a test passes through unchanged, so the harness runs with the same spillover and lifecycle settings as production. */
type PassThroughOptions = Pick<
  PremierCellRuntimeOptions,
  | "strictPurity"
  | "blobStore"
  | "spilloverThresholdBytes"
  | "maxSpilloverBytes"
  | "spilloverEncryption"
  | "compressCheckpoints"
  | "pitrSafeMode"
  | "doId"
  | "jurisdiction"
  | "memoryLeaseTable"
  | "maxExecutionSteps"
  | "maxStepsPerTurn"
  | "maxCompensationAttempts"
  | "maxPendingEvents"
  | "maxConsecutiveSameLabel"
  | "maxSpilledBytesPerExecution"
  | "maxExecutionDurationMs"
  | "alarmSpinLimit"
  | "onLifecycleEvent"
  | "lifecycleEvents"
  | "compensationBackoffMs"
  | "outboxDispatcher"
  | "upgradeLenses"
  | "tenantId"
  | "migrations"
  | "repositories"
  | "workflowSearch"
  | "retentionMs"
  | "drizzleDb"
  | "replayKeyRing"
  | "replayRecorder"
  | "capabilityInterceptor"
  | "channelHub"
  | "maxContinuationsPerMinute"
  | "maxConsecutiveZeroStepContinuations"
  | "maxGenBudgetNanos"
>;

export interface TestRuntimeOptions extends PassThroughOptions {
  secrets?: Record<string, string>;
  mockAi?: Record<string, unknown>;
  handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  clockStartMs?: number;
  /** ISO timestamp with an explicit time zone. Mutually exclusive with clockStartMs. */
  startTime?: string;
  maxBudgetNanos?: bigint;
  /** Every visit to an injectable checkpoint, including repeated and computed labels. */
  onCheckpoint?: (point: CrashPoint) => void;
  /**
   * Commits become durable when the runtime flushes, or soon after by themselves. After an injected crash
   * `simulateEviction` goes back to the last flush, sends an event again that was never acknowledged and rings the
   * alarm. Without one it is a graceful close, which flushes. A provider, compensation, message or blob delete that
   * starts ahead of the writes it depends on crashes the test.
   * `"landed"`: every commit reached the database before the crash and only its acknowledgement was lost.
   * Default: `PREMIER_TEST_GATED` (`1` or `landed`).
   */
  gated?: boolean | "landed";
}

class TestCellRuntime extends PremierCellRuntime {
  private readonly injections: ReturnType<typeof createFaults>;
  private readonly checkpoint?: (point: CrashPoint) => void;

  constructor(options: PremierCellRuntimeOptions, injections: ReturnType<typeof createFaults>, checkpoint?: (point: CrashPoint) => void) {
    super(options);
    this.injections = injections;
    this.checkpoint = checkpoint;
    this.stepFailureHook = injections.onStep;
  }

  protected override hasStepHooks(): boolean {
    return !!this.checkpoint || this.injections.hasPending() || this.stepFailureHook !== this.injections.onStep || this.crashHooks.size > 0;
  }

  override maybeCrash(point: CrashPoint): void {
    this.checkpoint?.(point);
    this.injections.onPoint(point);
    super.maybeCrash(point);
  }
}

export async function createTestRuntime({
  secrets,
  mockAi,
  handlers,
  clockStartMs,
  startTime,
  onCheckpoint,
  gated = process.env.PREMIER_TEST_GATED === "landed" ? "landed" : process.env.PREMIER_TEST_GATED === "1",
  maxBudgetNanos = 5_000_000_000n,
  ...passThrough
}: TestRuntimeOptions = {}) {
  if (startTime !== undefined && (clockStartMs !== undefined || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d\d:\d\d)$/.test(startTime))) {
    throw new TypeError("Use clockStartMs or an ISO startTime with an explicit time zone");
  }
  let currentNowMs = startTime === undefined ? clockStartMs ?? Date.UTC(2026, 11, 9, 12) : Date.parse(startTime);
  if (!Number.isFinite(new Date(currentNowMs).getTime())) throw new RangeError("Invalid virtual clock start time");
  const storage = new InMemoryDoStorage();
  let execCounter = 0;
  let intermediateAlarmPolls = 0;
  const injections = createFaults();
  const { faults, onStep } = injections;
  const gate = gated ? createCommitGate(storage, gated === "landed") : undefined;
  if (gate) {
    injections.onStep = (label, executionId) => (gate.assertDurable(`step "${label}"`), onStep(label, executionId));
    const { outboxDispatcher: send, blobStore } = passThrough;
    if (mockAi) mockAi = intercept(mockAi, (name) => gate.assertDurable(`model call "${name}"`));
    if (handlers) handlers = intercept(handlers, (name) => gate.assertDurable(`compensation "${name}"`));
    if (send) passThrough.outboxDispatcher = (item, signal) => (gate.assertDurable(`message "${item.idempotencyKey}"`), send(item, signal));
    if (blobStore) passThrough.blobStore = intercept(blobStore, () => gate.assertDurable("blob delete"), "delete");
  }

  /** Deadlines of branches parked inside a turn that is still open: no alarm rings for those. */
  const waits = new Set<{ atMs: number; wake: () => void }>();
  const nextWait = () => [...waits].reduce<{ atMs: number; wake: () => void } | undefined>((a, b) => (a && a.atMs <= b.atMs ? a : b), undefined);
  async function fireWait(wait: { atMs: number; wake: () => void }): Promise<void> {
    currentNowMs = Math.max(currentNowMs, wait.atMs);
    waits.delete(wait);
    wait.wake();
    await settle();
  }

  /** For what the current isolate is asked to do: it may end long after the next one has started. */
  const died = (from = isolate) => (err: unknown): void => {
    if (!isCrash(err)) throw err;
    from.crashed = true;
  };
  /** Events whose sender never got an answer. */
  const unanswered: [executionId: string, eventName: string, payload: unknown][] = [];

  /** Let an open turn get as far as its providers and timers. */
  async function settle(): Promise<void> {
    do await setImmediate();
    while (gate?.flushing());
  }

  /** An alarm stays open while a turn it drives does, and that turn can need the clock to go on before it ends. */
  async function ringUntil(targetMs: number): Promise<void> {
    let open = true;
    const alarm = nextAlarm().finally(() => (open = false));
    while (open) {
      // shortcut: a provider gets 50 ms of real time before virtual time passes it by, raise it if a slower mock loses.
      const patience = new AbortController();
      await Promise.race([alarm, setTimeout(50, undefined, { signal: patience.signal }).catch(() => {})]).finally(() => patience.abort());
      const wait = nextWait();
      if (open && wait && wait.atMs <= targetMs) await fireWait(wait);
    }
    await alarm;
  }

  // The platform clears its single alarm slot before invoking alarm(). Redeliver a failed alarm.
  async function nextAlarm(): Promise<number> {
    const firedAtMs = storage.alarmAtMs;
    if (firedAtMs === null) throw new Error("No alarm is scheduled");
    currentNowMs = Math.max(currentNowMs, firedAtMs);
    storage.alarmAtMs = null;
    const from = isolate;
    try {
      if ((await cellRuntime.alarm()) === 0) intermediateAlarmPolls++;
    } catch (err) {
      storage.alarmAtMs ??= firedAtMs;
      from.crashed ||= isCrash(err);
      throw err;
    }
    return currentNowMs;
  }

  const clock = {
    now: () => currentNowMs,
    schedule(atMs: number, wake: () => void): () => void {
      const wait = { atMs, wake };
      waits.add(wait);
      if (atMs <= currentNowMs) void setImmediate().then(() => { if (waits.delete(wait)) wake(); });
      return () => void waits.delete(wait);
    },
    /** Go to the next deadline: an alarm, or a timer raced against a call that is still running. */
    async next(): Promise<number> {
      const wait = nextWait();
      if (wait && wait.atMs < (storage.alarmAtMs ?? Infinity)) await fireWait(wait);
      else await ringUntil(Infinity);
      return currentNowMs;
    },
    async advance(durationOrIso: string | number): Promise<void> {
      let targetMs: number;
      if (typeof durationOrIso === "string" && /^\d{4}-\d{2}-\d{2}T/.test(durationOrIso.trim())) {
        const parsed = Date.parse(durationOrIso.trim());
        if (!Number.isFinite(parsed)) throw new Error(`Invalid ISO timestamp: "${durationOrIso}"`);
        if (parsed < currentNowMs) throw new Error(`Cannot advance virtual clock backward from ${new Date(currentNowMs).toISOString()} to ${durationOrIso}`);
        targetMs = parsed;
      } else {
        targetMs = currentNowMs + parseDurationMs(durationOrIso);
      }
      await settle(); // a turn the test started and did not await
      while (true) {
        const alarmAt = storage.alarmAtMs ?? Infinity;
        const wait = nextWait();
        if (wait && wait.atMs <= targetMs && wait.atMs < alarmAt) await fireWait(wait);
        else if (alarmAt <= targetMs) await ringUntil(targetMs);
        else break;
      }
      currentNowMs = Math.max(currentNowMs, targetMs);
    },
  };

  function openIsolate() {
    const opened = isolateView(storage);
    gate?.watchWrites(opened.view);
    return opened;
  }
  let isolate = openIsolate();
  function boot(): PremierCellRuntime {
    return new TestCellRuntime({ ...passThrough, storage: isolate.view, clock, secrets, handlers: handlers ? { ...handlers } : undefined, mockAi, maxBudgetNanos }, injections, onCheckpoint);
  }
  let cellRuntime: PremierCellRuntime;
  try {
    cellRuntime = boot();
  } catch (err) {
    storage.close();
    throw err;
  }

  function makeHandle(executionId: string): WorkflowHandle {
    return {
      executionId,
      async result<T = unknown>(): Promise<T> {
        const st = await cellRuntime.getExecutionStateAsync(executionId);
        if (!st) throw new Error(`Execution not found: ${executionId}`);
        if (st.status === "FAILED" || st.status === "CANCELLED") {
          const err = Object.assign(new Error(st.error?.message ?? `Execution ${st.status}`), {
            code: st.error?.code,
            cause: st.error?.cause,
          });
          throw err;
        }
        if (st.status !== "COMPLETED") throw new Error(`Execution ${executionId} is still ${st.status}: there is no result yet`);
        return st.result as T;
      },
      status() {
        return cellRuntime.getExecutionState(executionId);
      },
    };
  }

  return {
    storage,
    clock,
    faults,
    get runtime() {
      return cellRuntime;
    },
    setCrashHook(point: string, fn: () => void) {
      cellRuntime.setCrashHook(point, fn);
    },
    async start(compiledWorkflow: CompiledWorkflow, input: unknown, { executionId }: { executionId?: string } = {}): Promise<WorkflowHandle> {
      const id = executionId ?? `exec_${++execCounter}`;
      cellRuntime.startExecution(id, compiledWorkflow, input);
      // What a host does before it tells the caller that the execution exists.
      if (gate) await cellRuntime.flushAlarms();
      await cellRuntime.driveTurn(id).catch(died());
      return makeHandle(id);
    },
    /** Drops the runtime and resumes, from storage, every execution that had work left, not only the one passed. */
    async simulateEviction(_handle?: Pick<WorkflowHandle, "executionId">): Promise<void> {
      // A cold start has the compiled modules and what was passed at construction, nothing the old runtime held in memory.
      const savedWorkflows = cellRuntime.registeredVersions();
      const savedLenses = cellRuntime.upgradeLenses.length ? [...cellRuntime.upgradeLenses] : undefined;
      const armed = cellRuntime.crashHooks;
      const restart = gate && isolate.crashed;
      isolate.kill();
      gate?.crash(!isolate.crashed);
      isolate = openIsolate();
      cellRuntime = boot();
      for (const wf of savedWorkflows) cellRuntime.registerVersion(wf);
      // Restore lenses that were registered imperatively (skip those already supplied via passThrough.upgradeLenses).
      if (savedLenses) {
        const initialCount = passThrough.upgradeLenses?.length ?? 0;
        for (let i = initialCount; i < savedLenses.length; i++) {
          cellRuntime.registerUpgradeLens(savedLenses[i]);
        }
      }
      // A crash point the test armed and that has not fired yet belongs to the test, so the next process can die there too.
      if (armed.size) for (const [point, fn] of armed) cellRuntime.setCrashHook(point, fn);

      if (restart) {
        for (const [id, name, payload] of unanswered.splice(0)) {
          const stored = storage.get("SELECT 1 FROM _premier_events WHERE execution_id = ? AND event_key = ?", [id, name]);
          if (!stored) await this.deliverEvent({ executionId: id }, name, payload);
        }
        await cellRuntime.alarm().catch(died());
      }
      const runnable = storage.all(
        `SELECT DISTINCT f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
          WHERE e.status = 'RUNNING' AND f.status IN ('READY', 'CANCELLING', 'COMPENSATING') ORDER BY id`,
      );
      for (const { id } of runnable) {
        if (isolate.crashed) return; // the new process died too: the next eviction picks up the rest
        await cellRuntime.driveTurn(String(id)).catch(died());
      }
    },
    /** Replace the active build of a parked workflow, then verify the real, persisted frame transition on a cold host. */
    async testUpgrade(
      handle: Pick<WorkflowHandle, "executionId">,
      next: CompiledWorkflow,
      lens?: Parameters<PremierCellRuntime["registerUpgradeLens"]>[0],
    ): Promise<ExecutionSnapshot> {
      const { executionId } = handle;
      const current = cellRuntime.getExecutionState(executionId);
      if (current?.status !== "RUNNING" || !current.waitKind) throw new Error(`testUpgrade requires a parked execution: ${executionId}`);
      if (current.durableName !== next.name) throw new Error(`Cannot upgrade ${current.durableName} to a different workflow ${next.name}`);
      const storedHash = () => storage.get("SELECT replay_plan_hash FROM _premier_executions WHERE execution_id = ?", [executionId])?.replay_plan_hash;
      const target = next.replayPlanHash ?? next.bundleHash;
      if (storedHash() === target) throw new Error("testUpgrade requires a different replay plan");
      if (lens) cellRuntime.registerUpgradeLens(lens);
      cellRuntime.register(next);
      await this.simulateEviction(handle);
      const state = await cellRuntime.driveTurn(executionId);
      if (!state || state.status === "BLOCKED" || storedHash() !== target) {
        throw new Error(`Upgrade of ${executionId} failed: ${state?.error?.code ?? state?.status} ${state?.error?.message ?? ""}`);
      }
      return state;
    },
    async deliverEvent(handle: Pick<WorkflowHandle, "executionId">, eventName: string, payload: unknown, schema: StandardSchemaV1 | null = null): Promise<boolean> {
      const valid = schema ? await validateStandardSchema(schema, payload) : payload;
      const from = isolate;
      try {
        return (await cellRuntime.dispatchAndDrive(handle.executionId, eventName, valid)).woke;
      } catch (err) {
        died(from)(err);
        unanswered.push([handle.executionId, eventName, valid]);
        return true;
      }
    },
    async cancel(handle: Pick<WorkflowHandle, "executionId">): Promise<void> {
      cellRuntime.requestCancel(handle.executionId);
      if (gate) await cellRuntime.flushAlarms();
      await cellRuntime.driveTurn(handle.executionId).catch(died());
    },
    metrics(handle: WorkflowHandle) {
      const st = cellRuntime.getExecutionState(handle.executionId);
      return {
        wakeCount: st?.wakeCount ?? 0,
        /** Alarms that fired in this cell and found no execution due. */
        intermediateAlarmPolls,
        sqlQueries: [...storage.sqlLog],
        kv: storage.kv.snapshot(),
      };
    },
    async [Symbol.asyncDispose]() {
      storage.close();
    },
    close() {
      storage.close();
    },
  };
}

/**
 * Strict Cloudflare Durable Object contract simulator for unit/E2E testing:
 * - Single-slot `setAlarm` (a later call overwrites the slot, as on Cloudflare) and an `id` with the cell's name
 * - Hibernatable WebSocket `acceptWebSocket` / `getWebSockets` / `serializeAttachment` (no size check here: the cell
 *   class enforces `MAX_WS_ATTACHMENT_BYTES`)
 * - `setWebSocketAutoResponse` tracking `wakeCount === 0` for auto-responded `"ping"` frames
 */
export function createMockCloudflareDoState(name = "default") {
  const storage = new InMemoryDoStorage();
  const sockets: Array<{
    ws: {
      sent: string[];
      closed: boolean;
      attachment: unknown;
      send(data: string | ArrayBuffer | Uint8Array): void;
      close(): void;
      serializeAttachment(a: unknown): void;
      deserializeAttachment(): unknown;
    };
    tags: string[];
  }> = [];
  let autoResponse: { request: string; response: string } | null = null;
  let wakeCount = 0;
  let gate: Promise<unknown> = Promise.resolve();

  return {
    storage,
    id: { name, toString: () => `mock-do-id:${name}` },
    get wakeCount() {
      return wakeCount;
    },
    // One callback at a time, in call order. shortcut: a call made from inside a callback waits for itself; track the
    // async context if a cell ever nests them.
    blockConcurrencyWhile<T>(fn: () => Promise<T> | T): Promise<T> {
      const result = gate.then(fn);
      gate = result.catch(() => {});
      return result;
    },
    acceptWebSocket(ws: { send(d: unknown): void; close(): void; serializeAttachment(a: unknown): void; deserializeAttachment(): unknown }, tags: string[] = []): void {
      sockets.push({ ws: ws as (typeof sockets)[number]["ws"], tags });
    },
    getWebSockets(tag?: string) {
      return sockets.filter((s) => !s.ws.closed && (!tag || s.tags.includes(tag))).map((s) => s.ws);
    },
    setWebSocketAutoResponse(pair: { request: string; response: string }): void {
      autoResponse = pair;
    },
    createMockSocket() {
      const sent: string[] = [];
      let attachment: unknown = null;
      return {
        sent,
        closed: false,
        get attachment() {
          return structuredClone(attachment);
        },
        send(data: string | ArrayBuffer | Uint8Array) {
          sent.push(typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array));
        },
        close() {
          this.closed = true;
        },
        serializeAttachment(a: unknown) {
          attachment = structuredClone(a);
        },
        deserializeAttachment() {
          return structuredClone(attachment);
        },
      };
    },
    deliverIncomingSocketMessage(ws: { send(d: string): void }, message: string): boolean {
      if (autoResponse && message === autoResponse.request) {
        // Auto-responded at edge proxy - ZERO isolate wakeups!
        ws.send(autoResponse.response);
        return false;
      }
      wakeCount++;
      return true;
    },
    close(): void {
      storage.close();
    },
  };
}

export type TestRuntime = Awaited<ReturnType<typeof createTestRuntime>>;
const STEP_PHASES: readonly CrashPhase[] = ["before-step", "after-run", "after-step"];

export interface CrashSafetyOptions extends Pick<TestRuntimeOptions, "secrets" | "mockAi" | "handlers"> {
  workflow: CompiledWorkflow;
  input: unknown;
  stepLabels?: readonly string[];
  runtime?: TestRuntimeOptions;
  onResetSideEffects?: () => void;
  onParked?: (rt: TestRuntime, executionId: string) => Promise<void> | void;
  autoAdvanceTimers?: boolean;
  /** Default `["before-step", "after-run", "after-step"]`. */
  crashPhases?: readonly CrashPhase[];
  /** Additional outcome, such as a provider ledger, to compare with the baseline. Return structured-cloneable data. */
  observe?: (rt: TestRuntime, handle: WorkflowHandle) => unknown;
  /** Refuse to start an unexpectedly large sweep. Defaults to 1,000. */
  maxSchedules?: number;
}

/**
 * Replay each selected checkpoint visit from a fresh database. A crash after a provider call can run
 * the body twice. Use `observe` to check the resulting ledger as well as the workflow's completion.
 */
export async function verifyCrashSafety(opts: CrashSafetyOptions) {
  const phases = opts.crashPhases ?? STEP_PHASES;
  const max = opts.maxSchedules ?? 1_000;
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("maxSchedules must be a positive integer");
  const schedules: CrashSchedule[] = [];
  const visits = new Map<CrashPoint, number>();
  const record = (point: CrashPoint) => {
    const occurrence = (visits.get(point) ?? 0) + 1;
    visits.set(point, occurrence);
    const phase = point.slice(0, point.indexOf(":")) as CrashPhase;
    if (!phases.includes(phase)) return;
    if (STEP_PHASES.includes(phase) && opts.stepLabels && !opts.stepLabels.includes(point.slice(phase.length + 1))) return;
    if (schedules.length <= max) schedules.push({ point, occurrence });
  };

  async function run(schedule?: CrashSchedule) {
    await opts.onResetSideEffects?.();
    const rt = await createTestRuntime({
      ...opts.runtime,
      secrets: opts.secrets ?? opts.runtime?.secrets,
      mockAi: opts.mockAi ?? opts.runtime?.mockAi,
      handlers: opts.handlers ?? opts.runtime?.handlers,
      onCheckpoint(point) {
        if (!schedule) record(point);
        opts.runtime?.onCheckpoint?.(point);
      },
    });
    try {
      if (schedule) rt.faults.crashOnce(schedule.point, schedule.occurrence);
      const handle = await rt.start(opts.workflow, opts.input);
      let recovered = false;
      async function recover() {
        if (!recovered && rt.faults.crashes.length) {
          recovered = true;
          await rt.simulateEviction(handle);
        }
      }
      await recover();
      for (let turn = 0; turn < 1_000 && handle.status()?.status === "RUNNING"; turn++) {
        const before = handle.status()!.wakeCount;
        try {
          await opts.onParked?.(rt, handle.executionId);
          if (handle.status()?.wakeCount === before) {
            if (!opts.autoAdvanceTimers || rt.storage.alarmAtMs === null) break;
            await rt.clock.next();
          }
        } catch (err) {
          if (!isCrash(err) || recovered || !rt.faults.crashes.length) throw err;
        }
        await recover();
      }
      rt.faults.assertConsumed();
      const snapshot = handle.status();
      const status = snapshot?.status;
      const result = status === "COMPLETED" ? await handle.result() : snapshot?.error;
      const observed = opts.observe ? structuredClone(await opts.observe(rt, handle)) : undefined;
      return { status, result, observed, waitKind: snapshot?.waitKind };
    } finally {
      rt.close();
    }
  }

  const golden = await run();
  if (golden.status !== "COMPLETED" && golden.status !== "FAILED" && golden.status !== "CANCELLED") {
    throw new Error(
      `verifyCrashSafety: the workflow did not run to an end (it is ${golden.status}, waiting on ${golden.waitKind ?? "nothing"}), so there is no final result to compare. Pass onParked to deliver what it waits for, or autoAdvanceTimers for its timers.`,
    );
  }
  if (opts.stepLabels && phases.some(p => STEP_PHASES.includes(p))) {
    for (const label of opts.stepLabels) {
      if (!visits.has(`before-step:${label}`)) {
        throw new Error(`verifyCrashSafety: crash point before-step:${label} was never reached. Check stepLabels.`);
      }
    }
  }
  if (!schedules.length) throw new Error("verifyCrashSafety: no crash was injected. Check crashPhases and stepLabels.");
  if (schedules.length > max) throw new Error(`verifyCrashSafety: more than ${max} schedules. Narrow the selection or increase maxSchedules.`);
  for (const schedule of schedules) {
    const at = `${schedule.point} #${schedule.occurrence}`;
    const actual = await run(schedule);
    if (actual.status !== golden.status) {
      throw new Error(`Crash-safety violation at ${at}: expected status ${golden.status}, got ${actual.status}`);
    }
    if (!isDeepStrictEqual(actual.result, golden.result)) {
      throw new Error(`Crash-safety output divergence at ${at}: expected ${inspect(golden.result, { depth: 8 })}, got ${inspect(actual.result, { depth: 8 })}`);
    }
    if (!isDeepStrictEqual(actual.observed, golden.observed)) {
      throw new Error(`Crash-safety observation diverged at ${at}`);
    }
  }
  return { schedulesTested: schedules.length, schedules, goldenResult: golden.result };
}
