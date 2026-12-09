// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/testing — Sub-20ms in-memory `node:sqlite` Virtual Clock & Crash/Eviction Harness (ADR-0016)

import { DatabaseSync } from "node:sqlite";
import { PremierCellRuntime, parseDurationMs } from "../../runtime/src/index.mjs";
import { validateStandardSchema } from "../../client/src/index.mjs";

/**
 * In-memory DO SQLite + Synchronous KV storage shim backed by Node 24's built-in `node:sqlite`.
 * Audits EVERY SQL query so tests can assert zero unsupported SQLite user-version pragmas (VS-09)!
 */
class InMemoryDoStorage {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.kvMap = new Map();
    this.sqlLog = [];
    this.alarmAtMs = null;
    this.txDepth = 0;
    this.kv = {
      get: (k) => this.kvMap.get(k),
      put: (k, v) => this.kvMap.set(k, v),
      delete: (k) => this.kvMap.delete(k),
      snapshot: () => Object.fromEntries(this.kvMap.entries()),
    };
  }

  exec(sql) {
    this.sqlLog.push(sql);
    return this.db.exec(sql);
  }

  run(sql, params = []) {
    this.sqlLog.push(sql);
    return this.db.prepare(sql).run(...params);
  }

  get(sql, params = []) {
    this.sqlLog.push(sql);
    return this.db.prepare(sql).get(...params);
  }

  all(sql, params = []) {
    this.sqlLog.push(sql);
    return this.db.prepare(sql).all(...params);
  }

  setAlarm(tsMs) {
    if (this.alarmAtMs === null || tsMs < this.alarmAtMs) {
      this.alarmAtMs = tsMs;
    }
  }

  transactionSync(fn) {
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
      this.kvMap = kvBackup; // atomic KV + SQLite rollback matching Cloudflare DO semantics!
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  close() {
    this.db.close();
  }
}

export async function createTestRuntime({
  secrets = {},
  mockAi = {},
  handlers = {},
  clockStartMs = Date.UTC(2026, 11, 9, 12, 0, 0),
  maxBudgetNanos = 5_000_000_000n,
} = {}) {
  const storage = new InMemoryDoStorage();
  let currentNowMs = clockStartMs;
  let execCounter = 0;
  const activeHandles = new Map(); // executionId -> { wf, intermediateAlarmPolls }

  const clock = {
    now: () => currentNowMs,
    async advance(duration) {
      const targetMs = currentNowMs + parseDurationMs(duration);
      // Jump straight to exact alarm timestamps (0 intermediate polls, 0 idle billed ms!)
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

  function makeHandle(executionId) {
    return {
      executionId,
      async result() {
        const st = cellRuntime.getExecutionState(executionId);
        if (!st) throw new Error(`Execution not found: ${executionId}`);
        if (st.status === "FAILED" || st.status === "CANCELLED") {
          const err = new Error(st.error?.message ?? `Execution ${st.status}`);
          err.code = st.error?.code;
          err.cause = st.error?.cause;
          throw err;
        }
        return st.result;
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
    setCrashHook(point, fn) {
      cellRuntime.setCrashHook(point, fn);
    },
    async start(compiledWorkflow, input, { executionId } = {}) {
      const id = executionId ?? `exec_${++execCounter}`;
      activeHandles.set(id, { wf: compiledWorkflow, intermediateAlarmPolls: 0 });
      cellRuntime.startExecution(id, compiledWorkflow, input);
      try {
        await cellRuntime.driveTurn(id);
      } catch (err) {
        if (err && err.code === "INJECTED_CRASH") {
          // Simulated hard isolate crash — state remains safely persisted in SQLite!
          return makeHandle(id);
        }
        throw err;
      }
      return makeHandle(id);
    },
    /**
     * Destroy the entire JS isolate (`PremierCellRuntime`) and boot a brand-new isolate
     * strictly from persisted SQLite + Premier-CDE state (zero JS heap preserved!).
     */
    async simulateEviction(handle) {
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
        // Resume only if fiber is READY or CANCELLING (not parked waiting for future alarm/event!)
        const fib = storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [
          handle.executionId,
        ]);
        if (fib && (fib.status === "READY" || fib.status === "CANCELLING")) {
          try {
            await cellRuntime.driveTurn(handle.executionId);
          } catch (err) {
            if (!err || err.code !== "INJECTED_CRASH") throw err;
          }
        }
      }
    },
    async deliverEvent(handle, eventName, payload, schema = null) {
      // Edge-layer Standard Schema v1.1 validation BEFORE waking DO (VS-03!)
      const valid = schema ? await validateStandardSchema(schema, payload) : payload;
      const woke = cellRuntime.deliverEvent(handle.executionId, eventName, valid);
      if (woke) {
        try {
          await cellRuntime.driveTurn(handle.executionId);
        } catch (err) {
          if (!err || err.code !== "INJECTED_CRASH") throw err;
        }
      }
      return woke;
    },
    async cancel(handle) {
      cellRuntime.requestCancel(handle.executionId);
      try {
        await cellRuntime.driveTurn(handle.executionId);
      } catch (err) {
        if (!err || err.code !== "INJECTED_CRASH") throw err;
      }
    },
    metrics(handle) {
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
