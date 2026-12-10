// SPDX-License-Identifier: MIT OR Apache-2.0
// The test harness reports what the runtime did: counted alarm wakes, crash points at every step boundary, and no answer it does not have.

import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime, verifyCrashSafety } from "../../../packages/testing/src/index.ts";
import { crash, load } from "../runtime/helpers.ts";

test("F15: intermediateAlarmPolls counts alarms that woke the cell for nothing, and there is no made-up billing number", async () => {
  const mod = await load(
    `export const Approval = premier.durable({ name: "harness-approval" }, async (ctx) => {
      const d = await ctx.waitEvent("await-mgr", "manager-approval", { timeout: "7d" });
      await ctx.sleep("cooling-off", "1h");
      return d.approved;
    });`,
  );
  const rt = await createTestRuntime();
  const t0 = rt.clock.now();
  const h = await rt.start(mod.Approval, {});
  assert.equal(rt.storage.alarmAtMs, t0 + 7 * 86_400_000);

  await rt.clock.advance("1d");
  await rt.deliverEvent(h, "manager-approval", { approved: true });
  assert.equal(rt.storage.alarmAtMs, rt.clock.now() + 3_600_000, "the timeout is no longer pending; the sleep is");
  await rt.clock.advance("1h");
  assert.equal(h.status()?.status, "COMPLETED");
  assert.equal(rt.storage.alarmAtMs, null, "a finished cell keeps no alarm");
  await rt.clock.advance("30d");
  const m = rt.metrics(h);
  assert.equal(m.intermediateAlarmPolls, 0, "every alarm that fired had something to wake");
  assert.equal(m.wakeCount, 3, "start, event, alarm");
  assert.equal("idleBilledMs" in m, false);

  // The count is a measurement: an alarm that finds nothing due is counted.
  rt.storage.setAlarm(rt.clock.now() + 1000);
  await rt.clock.advance("2s");
  assert.equal(rt.metrics(h).intermediateAlarmPolls, 1);
  rt.close();
});

test("F15: handle.result() of an execution that has not finished throws instead of resolving to undefined", async () => {
  const mod = await load(
    `export const Sleeper = premier.durable({ name: "harness-sleeper" }, async (ctx) => { await ctx.sleep("nap", "1h"); return "done"; });`,
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Sleeper, {});
  await assert.rejects(() => h.result(), /still RUNNING/);
  await rt.clock.advance("1h");
  assert.equal(await h.result(), "done");
  rt.close();
});

test("F15: a crash point exists before a step, between its effect and its commit, and after its commit", async () => {
  const calls: Array<[label: string, key: string]> = [];
  const api = { run: (label: string, key: string) => (calls.push([label, key]), label.length) };
  const mod = await load(
    `export const Order = premier.durable({ name: "harness-order" }, async (ctx) => {
      const a = await ctx.step("charge", ({ idempotencyKey }) => api.run("charge", idempotencyKey));
      const b = await ctx.step("ship", ({ idempotencyKey }) => api.run("ship", idempotencyKey));
      return a + b;
    });`,
    { api },
  );

  // How often the charge runs when the process dies at each point: the middle window is the at-least-once one.
  const expectedChargeRuns = { "before-step": 1, "after-run": 2, "after-step": 1 };
  for (const [point, runs] of Object.entries(expectedChargeRuns)) {
    calls.length = 0;
    const rt = await createTestRuntime();
    rt.setCrashHook(`${point}:charge`, crash);
    const h = await rt.start(mod.Order, {});
    assert.equal(h.status()?.status, "RUNNING", point);
    await rt.simulateEviction(h);
    assert.equal(await h.result(), 10, point);
    const charges = calls.filter(([label]) => label === "charge");
    assert.equal(charges.length, runs, `charge ran ${charges.length} time(s) with a crash at ${point}`);
    assert.equal(new Set(charges.map(([, key]) => key)).size, 1, "every run of one step gets the same idempotency key");
    assert.equal(calls.filter(([label]) => label === "ship").length, 1);
    rt.close();
  }

  // verifyCrashSafety walks all three windows of every step.
  const { schedulesTested, goldenResult } = await verifyCrashSafety({ workflow: mod.Order, input: {}, stepLabels: ["charge", "ship"] });
  assert.equal(goldenResult, 10);
  assert.equal(schedulesTested, 6);
});
