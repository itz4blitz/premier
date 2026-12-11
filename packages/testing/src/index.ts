// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/testing - Sub-20ms in-memory `node:sqlite` Virtual Clock & Crash/Eviction Harness (ADR-0016)

import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  PremierCellRuntime,
  parseDurationMs,
  type CompiledWorkflow,
  type DoStorageAdapter,
  type ExecutionSnapshot,
  type PremierCellRuntimeOptions,
} from "@premierdev/runtime";
import { validateStandardSchema, type StandardSchemaV1 } from "@premierdev/client";

const testReflectApply = Reflect.apply;

class InMemoryDoStorage implements DoStorageAdapter {
  readonly db = new DatabaseSync(":memory:");
  kvMap = new Map<string, unknown>();
  readonly sqlLog: string[] = [];
  alarmAtMs: number | null = null;
  txDepth = 0;
  #stmts = new Map<string, StatementSync>();

  #prepare(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql);
    if (!stmt) {
      if (this.#stmts.size >= 256) this.#stmts.clear();
      stmt = this.db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  // Values are copied in and out, as real storage serializes them: a caller that mutates what it put or got changes nothing stored.
  readonly kv = {
    get: (k: string) => {
      const v = this.kvMap.get(k);
      return typeof v === "object" && v !== null ? structuredClone(v) : v;
    },
    put: (k: string, v: unknown) => {
      this.kvMap.set(k, typeof v === "object" && v !== null ? structuredClone(v) : v);
    },
    delete: (k: string) => { this.kvMap.delete(k); },
    snapshot: () => structuredClone(Object.fromEntries(this.kvMap.entries())),
  };

  exec(sql: string): void {
    this.sqlLog.push(sql);
    this.#stmts.clear();
    this.db.exec(sql);
  }

  run(sql: string, params: unknown[] = []): unknown {
    this.sqlLog.push(sql);
    const stmt = this.#prepare(sql);
    return testReflectApply(stmt.run, stmt, params as SQLInputValue[]);
  }

  get(sql: string, params: unknown[] = []): Record<string, unknown> | undefined {
    this.sqlLog.push(sql);
    const stmt = this.#prepare(sql);
    return testReflectApply(stmt.get, stmt, params as SQLInputValue[]) as Record<string, unknown> | undefined;
  }

  all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    this.sqlLog.push(sql);
    const stmt = this.#prepare(sql);
    return testReflectApply(stmt.all, stmt, params as SQLInputValue[]) as Record<string, unknown>[];
  }

  // One slot, as on a Durable Object: the last call wins.
  setAlarm(tsMs: number): void {
    this.alarmAtMs = tsMs;
  }

  deleteAlarm(): void {
    this.alarmAtMs = null;
  }

  // A savepoint per level, as on a Durable Object: a nested transaction that throws loses only its own writes.
  transactionSync<T>(fn: () => T): T {
    const savepoint = `premier_tx_${this.txDepth++}`;
    const kvBackup = new Map(this.kvMap);
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const res = fn();
      this.db.exec(`RELEASE ${savepoint}`);
      return res;
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${savepoint}`);
      this.db.exec(`RELEASE ${savepoint}`);
      this.kvMap = kvBackup;
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  close(): void {
    this.#stmts.clear();
    this.db.close();
  }
}

const isCrash = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "INJECTED_CRASH";

/**
 * The storage as one runtime (one isolate) sees it. After `simulateEviction` every read and write through the old
 * runtime's view throws the injected-crash error: a branch it still has in flight sees and commits nothing, as when a
 * real process is gone.
 * Between a crash hook firing and `simulateEviction` the runtime is still the live one and its branches still commit.
 */
function isolateView(storage: InMemoryDoStorage) {
  let dead = false;
  const alive = (): void => {
    if (dead) throw Object.assign(new Error("injected crash: this isolate is gone"), { code: "INJECTED_CRASH" });
  };
  // Each call goes to `storage` by name at call time, so a test that replaces a method on it still sees every call.
  const view: DoStorageAdapter & { deleteAlarm(): void } = {
    kv: {
      get: (k) => (alive(), storage.kv.get(k)),
      put: (k, v) => (alive(), storage.kv.put(k, v)),
      delete: (k) => (alive(), storage.kv.delete(k)),
    },
    exec: (sql) => (alive(), storage.exec(sql)),
    run: (sql, params) => (alive(), storage.run(sql, params)),
    get: (sql, params) => (alive(), storage.get(sql, params)),
    all: (sql, params) => (alive(), storage.all(sql, params)),
    setAlarm: (t) => (alive(), storage.setAlarm(t)),
    deleteAlarm: () => (alive(), storage.deleteAlarm()),
    transactionSync: (fn) => (alive(), storage.transactionSync(fn)),
  };
  return {
    view,
    kill: (): void => {
      dead = true;
    },
  };
}

export interface WorkflowHandle {
  readonly executionId: string;
  result<T = unknown>(): Promise<T>;
  status(): ExecutionSnapshot | null;
}

/** Runtime options a test passes through unchanged, so the harness runs with the same spillover and lifecycle settings as production. */
type PassThroughOptions = Pick<
  PremierCellRuntimeOptions,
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
  | "drizzleDb"
  | "replayKeyRing"
  | "replayRecorder"
  | "capabilityInterceptor"
  | "channelHub"
  | "maxContinuationsPerMinute"
  | "maxConsecutiveZeroStepContinuations"
  | "maxGenBudgetNanos"
>;

export async function createTestRuntime({
  secrets = {},
  mockAi = {},
  handlers = {},
  clockStartMs = Date.UTC(2026, 11, 9, 12, 0, 0),
  maxBudgetNanos = 5_000_000_000n,
  ...passThrough
}: {
  secrets?: Record<string, string>;
  mockAi?: Record<string, unknown>;
  handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  clockStartMs?: number;
  maxBudgetNanos?: bigint;
} & PassThroughOptions = {}) {
  const storage = new InMemoryDoStorage();
  let currentNowMs = clockStartMs;
  let execCounter = 0;
  let intermediateAlarmPolls = 0;

  const clock = {
    now: () => currentNowMs,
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
      // The alarm is delivered as the platform delivers it: the slot empties, and the runtime's own alarm() runs.
      while (storage.alarmAtMs !== null && storage.alarmAtMs <= targetMs) {
        const firedAtMs = storage.alarmAtMs;
        currentNowMs = Math.max(currentNowMs, firedAtMs);
        storage.alarmAtMs = null;
        try {
          if ((await cellRuntime.alarm()) === 0) intermediateAlarmPolls++;
        } catch (err) {
          storage.alarmAtMs ??= firedAtMs; // an alarm whose handler died is delivered again
          throw err;
        }
      }
      currentNowMs = targetMs;
    },
  };

  let isolate = isolateView(storage);
  let cellRuntime = new PremierCellRuntime({ ...passThrough, storage: isolate.view, clock, secrets, handlers: { ...handlers }, mockAi, maxBudgetNanos });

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
    get runtime() {
      return cellRuntime;
    },
    setCrashHook(point: string, fn: () => void) {
      cellRuntime.setCrashHook(point, fn);
    },
    async start(compiledWorkflow: CompiledWorkflow, input: unknown, { executionId }: { executionId?: string } = {}): Promise<WorkflowHandle> {
      const id = executionId ?? `exec_${++execCounter}`;
      cellRuntime.startExecution(id, compiledWorkflow, input);
      try {
        await cellRuntime.driveTurn(id);
      } catch (err) {
        if (!isCrash(err)) throw err;
      }
      return makeHandle(id);
    },
    /** Drops the runtime and resumes, from storage, every execution that had work left, not only the one passed. */
    async simulateEviction(_handle?: Pick<WorkflowHandle, "executionId">): Promise<void> {
      // A cold start has the compiled modules and what was passed at construction, nothing the old runtime held in memory.
      const savedWorkflows = new Map(cellRuntime.workflows);
      const savedLenses = [...cellRuntime.upgradeLenses];
      const armed = cellRuntime.crashHooks;
      isolate.kill();
      isolate = isolateView(storage);
      cellRuntime = new PremierCellRuntime({ ...passThrough, storage: isolate.view, clock, secrets, handlers: { ...handlers }, mockAi, maxBudgetNanos });
      for (const wf of savedWorkflows.values()) cellRuntime.register(wf);
      // Restore lenses that were registered imperatively (skip those already supplied via passThrough.upgradeLenses).
      const initialCount = passThrough.upgradeLenses?.length ?? 0;
      for (let i = initialCount; i < savedLenses.length; i++) {
        cellRuntime.registerUpgradeLens(savedLenses[i]);
      }
      // A crash point the test armed and that has not fired yet belongs to the test, so the next process can die there too.
      for (const [point, fn] of armed) cellRuntime.setCrashHook(point, fn);

      const runnable = storage.all(
        `SELECT DISTINCT f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
          WHERE e.status = 'RUNNING' AND f.status IN ('READY', 'CANCELLING', 'COMPENSATING') ORDER BY id`,
      );
      for (const { id } of runnable) {
        try {
          await cellRuntime.driveTurn(String(id));
        } catch (err) {
          if (!isCrash(err)) throw err;
          break; // the new process died too: the next eviction picks up the rest
        }
      }
    },
    async deliverEvent(handle: Pick<WorkflowHandle, "executionId">, eventName: string, payload: unknown, schema: StandardSchemaV1 | null = null): Promise<boolean> {
      const valid = schema ? await validateStandardSchema(schema, payload) : payload;
      const woke = cellRuntime.deliverEvent(handle.executionId, eventName, valid);
      if (woke) {
        try {
          await cellRuntime.driveTurn(handle.executionId);
        } catch (err) {
          if (!isCrash(err)) throw err;
        }
      }
      return woke;
    },
    async cancel(handle: Pick<WorkflowHandle, "executionId">): Promise<void> {
      cellRuntime.requestCancel(handle.executionId);
      try {
        await cellRuntime.driveTurn(handle.executionId);
      } catch (err) {
        if (!isCrash(err)) throw err;
      }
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

/**
 * FoundationDB-style deterministic eviction-boundary fuzzer:
 * Runs a golden baseline of `workflow`, then injects an eviction crash at EVERY named
 * `before-step:<label>`, `after-run:<label>` (effect done, nothing committed) and `after-step:<label>`
 * boundary, verifying the same final status & output across every crash schedule. It does not count side
 * effects: a crash at `after-run` runs that step's body a second time, with the same idempotency key.
 *
 * A workflow that waits needs `onParked` (deliver its event there) and/or `autoAdvanceTimers` (move the clock to the
 * next alarm, after `onParked`); one still parked after both is refused. Without `stepLabels` the labels come from the
 * compiled workflow, and one that no run reaches (an untaken branch) is passed over. A label you list yourself that
 * is never reached is refused. `schedulesTested` counts the schedules whose crash was really injected (a step that
 * throws has no `after-run` point, for one).
 *
 * `crashPhases` adds `after-mutate` (a `ctx.mutate` committed) and `after-comp` (a compensation or `onRollback`
 * handler ran and its outcome committed): each such point the golden run reaches gets one schedule. The runtime has no
 * point before a compensation runs; an `after-step` crash on the step that fails covers that window.
 */
export async function verifyCrashSafety(opts: {
  workflow: CompiledWorkflow;
  input: unknown;
  stepLabels?: readonly string[];
  secrets?: Record<string, string>;
  mockAi?: Record<string, unknown>;
  handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  onResetSideEffects?: () => void;
  onParked?: (rt: TestRuntime, executionId: string) => Promise<void> | void;
  autoAdvanceTimers?: boolean;
  /** Default `["before-step", "after-run", "after-step"]`. */
  crashPhases?: readonly CrashPhase[];
}): Promise<{ schedulesTested: number; goldenResult: unknown }> {
  const stepLabels = opts.stepLabels ?? discoverStepLabels(opts.workflow);
  const phases = opts.crashPhases ?? STEP_PHASES;
  const newRuntime = () => {
    opts.onResetSideEffects?.();
    return createTestRuntime({ secrets: opts.secrets, mockAi: opts.mockAi, handlers: opts.handlers });
  };

  /** Moves a parked execution on until it ends or nothing changes it. `recover` runs after anything that may crash. */
  const settle = async (rt: TestRuntime, handle: WorkflowHandle, recover: () => Promise<void>): Promise<void> => {
    const position = () => {
      const st = handle.status();
      return `${st?.status}:${st?.pc}:${st?.waitKind}:${st?.wakeAtMs}:${st?.wakeCount}:${st?.activeGeneration}`;
    };
    for (let turn = 0; turn < 1000 && handle.status()?.status === "RUNNING"; turn++) {
      const before = position();
      await opts.onParked?.(rt, handle.executionId);
      await recover();
      if (opts.autoAdvanceTimers && position() === before && rt.storage.alarmAtMs !== null) {
        const dueAtMs = rt.storage.alarmAtMs;
        try {
          await rt.clock.advance(Math.max(0, dueAtMs - rt.clock.now()));
        } catch (err) {
          if (!isCrash(err)) throw err;
        }
        await recover();
        if (rt.storage.alarmAtMs !== dueAtMs) continue; // an alarm fired: look again, even if this execution did not move
      }
      if (position() === before) return;
    }
  };

  const baseRt = await newRuntime();
  // Every crash point the golden run passes, in order: the runtime asks its hook map once per point.
  const reached = new Set<string>();
  const hooks = baseRt.runtime.crashHooks;
  hooks.get = (point) => (reached.add(point), Map.prototype.get.call(hooks, point));
  const baseHandle = await baseRt.start(opts.workflow, opts.input);
  await settle(baseRt, baseHandle, async () => {});
  const goldenStatus = baseHandle.status();
  const goldenResult = goldenStatus?.status === "COMPLETED" ? await baseHandle.result() : goldenStatus?.error;
  baseRt.close();
  if (goldenStatus?.status !== "COMPLETED" && goldenStatus?.status !== "FAILED") {
    throw new Error(
      `verifyCrashSafety: the workflow did not run to an end (it is ${goldenStatus?.status}, waiting on ${goldenStatus?.waitKind ?? "nothing"}), so there is no final result to compare. Pass onParked to deliver what it waits for, or autoAdvanceTimers for its timers.`,
    );
  }

  const points = [
    ...stepLabels.flatMap((label) => STEP_PHASES.filter((p) => phases.includes(p)).map((phase) => ({ phase, label }))),
    ...[...reached].flatMap((point) => {
      const phase = point.slice(0, point.indexOf(":")) as CrashPhase;
      return !STEP_PHASES.includes(phase) && phases.includes(phase) ? [{ phase, label: point.slice(phase.length + 1) }] : [];
    }),
  ];
  let schedulesTested = 0;
  for (const { phase, label } of points) {
    const rt = await newRuntime();
    let injected = false;
    rt.setCrashHook(`${phase}:${label}`, () => {
      injected = true;
      throw Object.assign(new Error(`Injected crash at ${phase}:${label}`), { code: "INJECTED_CRASH" });
    });
    const handle = await rt.start(opts.workflow, opts.input);
    let recovered = injected;
    const recover = async () => {
      if (injected && !recovered) {
        recovered = true;
        await rt.simulateEviction(handle);
      }
    };
    await rt.simulateEviction(handle);
    await recover();
    await settle(rt, handle, recover);
    const finalSt = handle.status();
    if (!injected) {
      rt.close();
      // A step always passes its before-step point, so this label names no step the workflow ran.
      if (phase === "before-step" && opts.stepLabels) throw new Error(`verifyCrashSafety: crash point before-step:${label} was never reached: no step labelled "${label}" ran. Check stepLabels.`);
      continue; // this point does not exist for this step (it threw, so it has no after-run)
    }
    if (finalSt?.status !== goldenStatus.status) {
      rt.close();
      throw new Error(
        `Crash-safety violation at ${phase}:${label}: expected status ${goldenStatus.status}, got ${finalSt?.status}`,
      );
    }
    const actualResult = finalSt.status === "COMPLETED" ? await handle.result() : finalSt.error;
    rt.close();
    // Structural, so BigInt, Map, Set and Date results compare by value.
    if (!isDeepStrictEqual(actualResult, goldenResult)) {
      throw new Error(
        `Crash-safety output divergence at ${phase}:${label}: expected ${inspect(goldenResult, { depth: 8 })}, got ${inspect(actualResult, { depth: 8 })}`,
      );
    }
    schedulesTested++;
  }
  // Discovered labels are never refused one by one, so a run that injected nothing must not read as a pass.
  if (!opts.stepLabels && schedulesTested === 0) {
    throw new Error("verifyCrashSafety: no crash was injected: no step found in the compiled workflow ran. Pass stepLabels.");
  }
  return { schedulesTested, goldenResult };
}

type TestRuntime = Awaited<ReturnType<typeof createTestRuntime>>;
type CrashPhase = "before-step" | "after-run" | "after-step" | "after-mutate" | "after-comp";
const STEP_PHASES: readonly CrashPhase[] = ["before-step", "after-run", "after-step"];

/** The `ctx.step` labels in a compiled workflow's checkpoints, including the steps inside `ctx.all`, `race` and `map`. */
function discoverStepLabels(workflow: CompiledWorkflow): string[] {
  const meta = workflow.meta as { checkpoints?: Array<{ kind: string; label: string; branch_ops?: string[] }> } | undefined;
  return [
    ...new Set(
      (meta?.checkpoints ?? []).flatMap((c) => [
        ...(c.kind === "Step" ? [c.label] : []),
        // Written as `step("label")`; a computed label is not known here.
        ...(c.branch_ops ?? []).flatMap((op) => /^step\((["'`])([^$]*)\1\)$/.exec(op)?.[2] ?? []),
      ]),
    ),
  ];
}
