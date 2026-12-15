// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { decode } from "../../../packages/cde/src/index.ts";
import { PremierCellRuntime, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";

type Input = { amount: number; note: string };
type Job = { id: string; runId: string; key: string; amount: number };

function open(path: string, workflow: CompiledWorkflow) {
  const storage = openNodeSqliteStorage(path);
  try {
    assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
    assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
    assert.equal(storage.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
    // Check the persisted alarm before a boot-time reconciliation could clear it.
    assert.equal(storage.getAlarm(), null);
    const runtime = new PremierCellRuntime({ storage, clock: { now: Date.now } });
    runtime.register(workflow);
    runtime.syncAlarm();
    assert.equal(storage.getAlarm(), null);
    return { storage, runtime };
  } catch (error) {
    storage.close();
    throw error;
  }
}

export function openCellBurst(path: string, workflow: CompiledWorkflow) {
  const { storage, runtime } = open(path, workflow);
  return {
    async park(ids: string[]) {
      const waits = await Promise.all(ids.map(id => {
        runtime.startExecution(id, workflow, 0);
        return runtime.driveTurn(id);
      }));
      for (const wait of waits) {
        assert.ok(wait);
        assert.equal(wait.status, "RUNNING");
        assert.equal(wait.waitKind, "WaitEvent");
        assert.equal(storage.get("SELECT wait_event FROM _premier_fibers WHERE execution_id=? AND fiber_id='root'",
          [wait.executionId])?.wait_event, "approval");
      }
      return ids;
    },
    async deliver(id: string, _runId: string, event: Input) {
      return (await runtime.dispatchAndDrive(id, "approval", event)).state?.result;
    },
    async close() { storage.close(); },
  };
}

export async function verifyCellBurst(path: string, workflow: CompiledWorkflow, jobs: Job[], input: (amount: number) => Input) {
  const { storage, runtime } = open(path, workflow);
  try {
    for (const table of ["executions", "fibers", "events", "steps"]) {
      assert.equal(storage.get("SELECT count(*) n FROM _premier_" + table)?.n, jobs.length, table);
    }
    assert.equal(new Set(jobs.map(job => job.id)).size, jobs.length);
    assert.equal(new Set(jobs.map(job => job.key)).size, jobs.length);
    for (const { id, runId, key, amount } of jobs) {
      assert.equal(runId, id);
      const state = await runtime.getExecutionStateAsync(id);
      assert.equal(state?.status, "COMPLETED");
      assert.equal(state?.result, amount + 1);
      assert.equal(state?.wakeCount, 2);
      assert.equal(state?.wakeAtMs, null);
      const row = storage.get(`SELECT e.total_steps, e.bill_steps_delta, e.bill_turns_delta, f.status AS root_status,
          v.event_key, v.consumed, v.payload_cde, s.idempotency_key, s.status, s.runs, s.attempts, s.result_cde
        FROM _premier_executions e JOIN _premier_fibers f USING(execution_id)
        JOIN _premier_events v USING(execution_id) JOIN _premier_steps s USING(execution_id, fiber_id)
        WHERE e.execution_id=? AND f.fiber_id='root'`, [id]);
      assert.ok(row);
      assert.deepEqual([row.total_steps, row.bill_steps_delta, row.bill_turns_delta], [2, 2, 2]);
      assert.deepEqual([row.root_status, row.event_key, row.consumed], ["COMPLETED", "approval", 1]);
      assert.deepEqual(decode(row.payload_cde as Uint8Array, "STORAGE_LOCAL"), input(amount));
      assert.deepEqual([row.idempotency_key, row.status, row.runs, row.attempts], [key, "COMPLETED", 1, 1]);
      assert.equal(decode(row.result_cde as Uint8Array, "STORAGE_LOCAL"), amount + 1);
    }
    assert.equal(storage.getAlarm(), null);
  } finally { storage.close(); }
}
