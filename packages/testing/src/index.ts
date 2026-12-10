// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/testing - Sub-20ms in-memory `node:sqlite` Virtual Clock & Crash/Eviction Harness (ADR-0016)

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  PremierCellRuntime,
  parseDurationMs,
  type CompiledWorkflow,
  type DoStorageAdapter,
  type ExecutionSnapshot,
} from "../../runtime/src/index.ts";
import { validateStandardSchema, type StandardSchemaV1 } from "../../client/src/index.ts";

class InMemoryDoStorage implements DoStorageAdapter {
  readonly db = new DatabaseSync(":memory:");
  kvMap = new Map<string, unknown>();
  readonly sqlLog: string[] = [];
  alarmAtMs: number | null = null;
  txDepth = 0;

  readonly kv = {
    get: (k: string) => this.kvMap.get(k),
    put: (k: string, v: unknown) => { this.kvMap.set(k, v); },
    delete: (k: string) => { this.kvMap.delete(k); },
    snapshot: () => Object.fromEntries(this.kvMap.entries()),
  };

  exec(sql: string): void {
    this.sqlLog.push(sql);
    this.db.exec(sql);
  }

  run(sql: string, params: unknown[] = []): unknown {
    this.sqlLog.push(sql);
    return this.db.prepare(sql).run(...(params as SQLInputValue[]));
  }

  get(sql: string, params: unknown[] = []): Record<string, unknown> | undefined {
    this.sqlLog.push(sql);
    return this.db.prepare(sql).get(...(params as SQLInputValue[])) as Record<string, unknown> | undefined;
  }

  all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    this.sqlLog.push(sql);
    return this.db.prepare(sql).all(...(params as SQLInputValue[])) as Record<string, unknown>[];
  }

  // One slot, as on a Durable Object: the last call wins.
  setAlarm(tsMs: number): void {
    this.alarmAtMs = tsMs;
  }

  deleteAlarm(): void {
    this.alarmAtMs = null;
  }

  transactionSync<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth++;
    const kvBackup = new Map(this.kvMap);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK");
      this.kvMap = kvBackup;
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  close(): void {
    this.db.close();
  }
}

export interface WorkflowHandle {
  readonly executionId: string;
  result<T = unknown>(): Promise<T>;
  status(): ExecutionSnapshot | null;
}

export async function createTestRuntime({
  secrets = {},
  mockAi = {},
  handlers = {},
  clockStartMs = Date.UTC(2026, 11, 9, 12, 0, 0),
  maxBudgetNanos = 5_000_000_000n,
}: {
  secrets?: Record<string, string>;
  mockAi?: Record<string, unknown>;
  handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  clockStartMs?: number;
  maxBudgetNanos?: bigint;
} = {}) {
  const storage = new InMemoryDoStorage();
  let currentNowMs = clockStartMs;
  let execCounter = 0;
  let intermediateAlarmPolls = 0;

  const clock = {
    now: () => currentNowMs,
    async advance(duration: string | number): Promise<void> {
      const targetMs = currentNowMs + parseDurationMs(duration);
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

  let cellRuntime = new PremierCellRuntime({ storage, clock, secrets, handlers: { ...handlers }, mockAi, maxBudgetNanos });

  function makeHandle(executionId: string): WorkflowHandle {
    return {
      executionId,
      async result<T = unknown>(): Promise<T> {
        const st = cellRuntime.getExecutionState(executionId);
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
        if (err && typeof err === "object" && (err as { code?: string }).code === "INJECTED_CRASH") {
          return makeHandle(id);
        }
        throw err;
      }
      return makeHandle(id);
    },
    async simulateEviction(handle: WorkflowHandle): Promise<void> {
      // A cold start has the compiled modules and what was passed at construction, nothing the old runtime held in memory.
      const savedWorkflows = new Map(cellRuntime.workflows);
      const armed = cellRuntime.crashHooks;
      cellRuntime = new PremierCellRuntime({ storage, clock, secrets, handlers: { ...handlers }, mockAi, maxBudgetNanos });
      for (const wf of savedWorkflows.values()) cellRuntime.register(wf);
      // A crash point the test armed and that has not fired yet belongs to the test, so the next process can die there too.
      for (const [point, fn] of armed) cellRuntime.setCrashHook(point, fn);

      const st = cellRuntime.getExecutionState(handle.executionId);
      if (st && st.status === "RUNNING") {
        const fib = storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [
          handle.executionId,
        ]);
        if (fib && (fib.status === "READY" || fib.status === "CANCELLING" || fib.status === "COMPENSATING")) {
          try {
            await cellRuntime.driveTurn(handle.executionId);
          } catch (err) {
            if (!err || typeof err !== "object" || (err as { code?: string }).code !== "INJECTED_CRASH") throw err;
          }
        }
      }
    },
    async deliverEvent(handle: WorkflowHandle, eventName: string, payload: unknown, schema: StandardSchemaV1 | null = null): Promise<boolean> {
      const valid = schema ? await validateStandardSchema(schema, payload) : payload;
      const woke = cellRuntime.deliverEvent(handle.executionId, eventName, valid);
      if (woke) {
        try {
          await cellRuntime.driveTurn(handle.executionId);
        } catch (err) {
          if (!err || typeof err !== "object" || (err as { code?: string }).code !== "INJECTED_CRASH") throw err;
        }
      }
      return woke;
    },
    async cancel(handle: WorkflowHandle): Promise<void> {
      cellRuntime.requestCancel(handle.executionId);
      try {
        await cellRuntime.driveTurn(handle.executionId);
      } catch (err) {
        if (!err || typeof err !== "object" || (err as { code?: string }).code !== "INJECTED_CRASH") throw err;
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
 * - Hibernatable WebSocket `acceptWebSocket` / `getWebSockets` / `serializeAttachment` (2,048 B limit)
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

  return {
    storage,
    id: { name, toString: () => `mock-do-id:${name}` },
    get wakeCount() {
      return wakeCount;
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T> | T): Promise<T> {
      return await fn();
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
          return attachment;
        },
        send(data: string | ArrayBuffer | Uint8Array) {
          sent.push(typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array));
        },
        close() {
          this.closed = true;
        },
        serializeAttachment(a: unknown) {
          attachment = a;
        },
        deserializeAttachment() {
          return attachment;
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
 */
export async function verifyCrashSafety(opts: {
  workflow: CompiledWorkflow;
  input: unknown;
  stepLabels: readonly string[];
  secrets?: Record<string, string>;
  mockAi?: Record<string, unknown>;
  handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  onResetSideEffects?: () => void;
}): Promise<{ schedulesTested: number; goldenResult: unknown }> {
  opts.onResetSideEffects?.();
  const baseRt = await createTestRuntime({
    secrets: opts.secrets,
    mockAi: opts.mockAi,
    handlers: opts.handlers,
  });
  const baseHandle = await baseRt.start(opts.workflow, opts.input);
  const goldenStatus = baseHandle.status();
  const goldenResult = goldenStatus?.status === "COMPLETED" ? await baseHandle.result() : goldenStatus?.error;
  baseRt.close();

  let schedulesTested = 0;
  for (const label of opts.stepLabels) {
    for (const phase of ["before-step", "after-run", "after-step"] as const) {
      opts.onResetSideEffects?.();
      const rt = await createTestRuntime({
        secrets: opts.secrets,
        mockAi: opts.mockAi,
        handlers: opts.handlers,
      });
      rt.setCrashHook(`${phase}:${label}`, () => {
        throw Object.assign(new Error(`Injected crash at ${phase}:${label}`), { code: "INJECTED_CRASH" });
      });
      const handle = await rt.start(opts.workflow, opts.input);
      await rt.simulateEviction(handle);
      const finalSt = handle.status();
      if (finalSt?.status !== goldenStatus?.status) {
        rt.close();
        throw new Error(
          `Crash-safety violation at ${phase}:${label}: expected status ${goldenStatus?.status}, got ${finalSt?.status}`,
        );
      }
      const actualResult = finalSt?.status === "COMPLETED" ? await handle.result() : finalSt?.error;
      if (JSON.stringify(actualResult) !== JSON.stringify(goldenResult)) {
        rt.close();
        throw new Error(
          `Crash-safety output divergence at ${phase}:${label}: expected ${JSON.stringify(goldenResult)}, got ${JSON.stringify(actualResult)}`,
        );
      }
      rt.close();
      schedulesTested++;
    }
  }
  return { schedulesTested, goldenResult };
}
