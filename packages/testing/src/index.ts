// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/testing — Sub-20ms in-memory `node:sqlite` Virtual Clock & Crash/Eviction Harness (ADR-0016)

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

  setAlarm(tsMs: number): void {
    if (this.alarmAtMs === null || tsMs < this.alarmAtMs) {
      this.alarmAtMs = tsMs;
    }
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
  const activeHandles = new Map<string, { wf: CompiledWorkflow; intermediateAlarmPolls: number }>();

  const clock = {
    now: () => currentNowMs,
    async advance(duration: string | number): Promise<void> {
      const targetMs = currentNowMs + parseDurationMs(duration);
      while (storage.alarmAtMs !== null && storage.alarmAtMs <= targetMs) {
        currentNowMs = storage.alarmAtMs;
        storage.alarmAtMs = null;
        for (const [execId] of activeHandles) {
          const st = cellRuntime.getExecutionState(execId);
          if (st && st.status === "RUNNING" && st.wakeAtMs !== null && st.wakeAtMs <= currentNowMs) {
            await cellRuntime.driveTurn(execId);
          }
        }
      }
      currentNowMs = targetMs;
    },
  };

  let cellRuntime = new PremierCellRuntime({ storage, clock, secrets, handlers, mockAi, maxBudgetNanos });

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
      activeHandles.set(id, { wf: compiledWorkflow, intermediateAlarmPolls: 0 });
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
      const savedWorkflows = new Map(cellRuntime.workflows);
      const savedHandlers = { ...cellRuntime.handlers };
      cellRuntime = new PremierCellRuntime({
        storage,
        clock,
        secrets,
        handlers: savedHandlers,
        mockAi,
        maxBudgetNanos,
      });
      for (const wf of savedWorkflows.values()) cellRuntime.register(wf);

      const st = cellRuntime.getExecutionState(handle.executionId);
      if (st && st.status === "RUNNING") {
        const fib = storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [
          handle.executionId,
        ]);
        if (fib && (fib.status === "READY" || fib.status === "CANCELLING")) {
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
      const info = activeHandles.get(handle.executionId);
      return {
        wakeCount: st?.wakeCount ?? 0,
        intermediateAlarmPolls: info?.intermediateAlarmPolls ?? 0,
        idleBilledMs: 0,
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
