// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const tasks = await load(`
  export const Wait = premier.durable({ name: "wait" }, async (ctx) => {
    return await ctx.waitEvent("park", "ready");
  });
`);

for (const paused of [false, true]) {
  test(paused ? "a paused schedule holds its buffered work until resume" :
    "eviction after the previous run commits cannot strand a buffered schedule", async (t) => {
    let restarting: Promise<void> | undefined;
    const rt = await createTestRuntime({
      lifecycleEvents: "all",
      onLifecycleEvent(event) {
        if (!paused && event.type === "execution_completed" && !restarting) restarting = rt.simulateEviction();
      },
    });
    t.after(() => rt.close());
    rt.runtime.register(tasks.Wait);
    rt.runtime.schedules.upsert({
      scheduleId: "tick", name: "tick", tenantId: "shop", every: "1m",
      targetName: "wait", overlapPolicy: "bufferOne", payload: {},
    });
    await rt.clock.advance("2m");
    const previous = rt.runtime.schedules.inspect("tick")!;
    assert.ok(previous.bufferedFireMs);
    if (paused) rt.runtime.schedules.pause("tick");
    await rt.deliverEvent({ executionId: previous.activeRunId! }, "ready", true);
    if (paused) {
      assert.equal(rt.runtime.schedules.inspect("tick")!.activeRunId, previous.activeRunId);
      rt.runtime.schedules.resume("tick");
    } else {
      assert.ok(restarting);
      await restarting;
      rt.runtime.syncAlarm();
    }
    assert.equal(rt.storage.alarmAtMs, rt.clock.now());
    await rt.clock.advance(1);
    const next = rt.runtime.schedules.inspect("tick")!;
    assert.notEqual(next.activeRunId, previous.activeRunId);
    assert.equal(next.bufferedFireMs, null);
    await rt.simulateEviction();
    await rt.runtime.alarm();
    assert.equal(rt.storage.get("SELECT COUNT(*) AS n FROM _premier_executions")?.n, 2);
  });
}

for (const path of ["release", "timeout", "acquire"] as const) {
  test(`permit ${path} rolls back with a failed event insert and notifies exactly once on retry`, async (t) => {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const waiter = await rt.start(tasks.Wait, {});
    const options = { key: "pool", tenantId: "shop", maxConcurrent: 1, leaseTtl: "1m" };
    const holder = rt.runtime.limiters.acquirePermit(options);
    const queued = rt.runtime.limiters.acquirePermit({ ...options, queue: {
      maxDepth: 3, waitTimeout: "5s", callbackExecutionId: waiter.executionId, callbackEventName: "ready",
    } });
    assert.ok(queued.queued);
    if (path !== "release") {
      rt.storage.deleteAlarm();
      await rt.clock.advance("6s");
    }
    const advance = () => {
      if (path === "release") rt.runtime.limiters.releasePermit(options.key, holder.leaseId!);
      else if (path === "timeout") rt.runtime.limiters.reapExpiredLeases();
      else rt.runtime.limiters.acquirePermit(options);
    };
    rt.storage.exec("CREATE TRIGGER fail_event BEFORE INSERT ON _premier_events BEGIN SELECT RAISE(ABORT, 'event insert failed'); END");
    assert.throws(advance, /event insert failed/);
    assert.equal(rt.storage.get("SELECT kind FROM _premier_leases WHERE lease_id = ?", [queued.leaseId])?.kind, 1);
    assert.equal(rt.storage.get("SELECT kind FROM _premier_leases WHERE lease_id = ?", [holder.leaseId])?.kind, 0);
    rt.storage.exec("DROP TRIGGER fail_event");
    await rt.simulateEviction();
    advance();
    advance();
    assert.equal(rt.storage.get("SELECT COUNT(*) AS n FROM _premier_events")?.n, 1);
    await rt.simulateEviction();
    const result = await waiter.result<{ granted: boolean; leaseId: string }>();
    assert.equal(result.leaseId, queued.leaseId);
    assert.equal(result.granted, path === "release");
  });
}
