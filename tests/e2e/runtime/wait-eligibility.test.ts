// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { source } from "../../../benchmarks/host-workflow.ts";
import { createTestRuntime, type TestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const { Chain } = await load(source);

// Exercise each exclusion independently. Use zero prior steps so that any receipt
// created during admission must belong to the terminal step.
const exclusions: Record<string, (rt: TestRuntime, id: string) => void> = {
  "queued event": (rt, id) => {
    assert.equal(rt.runtime.deliverEvent(id, "later", {}), false);
  },
  "child fiber": ({ storage }, id) => {
    storage.run(`INSERT INTO _premier_fibers (execution_id, fiber_id, parent_id, status, slots_cde)
      SELECT execution_id, 'child', 'root', 'WAITING', slots_cde FROM _premier_fibers
      WHERE execution_id=? AND fiber_id='root'`, [id]);
  },
  "detached compensation": ({ storage }, id) => {
    storage.run(`INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
      SELECT execution_id, 'child', 'undo', 'undo', slots_cde, 'LOSER' FROM _premier_fibers
      WHERE execution_id=? AND fiber_id='root'`, [id]);
  },
  "buffered schedule": ({ storage }, id) => {
    storage.run(`INSERT INTO _premier_schedules
      (schedule_id, tenant_id, name, kind, spec, target_name, updated_ms, active_run_id, buffered_fire_ms)
      VALUES ('timer', 'tenant', 'repeat', 0, '1000', ?, 0, ?, 0)`, [Chain.name, id]);
  },
};

for (const [name, seed] of Object.entries(exclusions)) {
  test(`a ${name} prevents terminal admission only for its own execution`, async t => {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const blocked = await rt.start(Chain, { steps: 0 });
    const isolated = await rt.start(Chain, { steps: 0 });
    await rt.simulateEviction();
    const id = blocked.executionId;
    seed(rt, id);
    const fast = rt.runtime.dispatchEvent(isolated.executionId, "go", { bonus: 42 });
    assert.equal(fast.completed?.status, "COMPLETED");
    assert.deepEqual(await isolated.result(), { steps: 0, total: 42 });

    const events = () => rt.storage.all(
      "SELECT event_key, consumed FROM _premier_events WHERE execution_id=? ORDER BY event_seq", [id],
    ).map(row => [row.event_key, row.consumed]);
    const before = events();
    const alarm = rt.storage.alarmAtMs;
    // A host can abort its enclosing claim after dispatch has returned.
    assert.throws(() => rt.storage.transactionSync(() => {
      const admission = rt.runtime.dispatchEvent(id, "go", { bonus: 7 });
      assert.equal(admission.woke, true);
      assert.equal(admission.completed, undefined);
      assert.deepEqual(events(), [...before, ["go", 0]]);
      throw new Error("claim aborted");
    }), /claim aborted/);
    assert.deepEqual(events(), before);
    assert.equal(rt.storage.alarmAtMs, alarm);
    assert.equal(blocked.status()?.waitKind, "WaitEvent");

    const retry = rt.runtime.dispatchEvent(id, "go", { bonus: 9 });
    assert.equal(retry.woke, true);
    assert.equal(retry.completed, undefined);
    assert.deepEqual(events(), [...before, ["go", 0]]);
    assert.equal(rt.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=?", [id]), undefined);
  });
}
