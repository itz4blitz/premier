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

test("runtime R7: verifyCrashSafety refuses to report a schedule in which no crash was injected or the workflow never ended", async () => {
  let runs = 0;
  const mod = await load(
    `export const Parks = premier.durable({ name: "harness-parks" }, async (ctx) => {
      await ctx.sleep("nap", "1h");
      return await ctx.step("charge", () => hit());
    });
    export const One = premier.durable({ name: "harness-one" }, async (ctx) => await ctx.step("charge", () => hit()));
    export const Fails = premier.durable({ name: "harness-fails" }, async (ctx) => {
      await ctx.step("ok", () => hit());
      await ctx.step("declined", () => { hit(); throw new Error("card declined"); });
    });`,
    { hit: () => ++runs },
  );
  // The workflow parks before its step: comparing RUNNING with RUNNING would prove nothing.
  await assert.rejects(verifyCrashSafety({ workflow: mod.Parks, input: {}, stepLabels: ["charge"] }), /did not run to an end.*RUNNING/s);
  assert.equal(runs, 0);
  // A label no step has: no crash would ever be injected.
  await assert.rejects(verifyCrashSafety({ workflow: mod.One, input: {}, stepLabels: ["chrage"] }), /before-step:chrage.*never reached/s);
  // A step that throws has no after-run point: that schedule is not counted, the other five are.
  const failing = await verifyCrashSafety({ workflow: mod.Fails, input: {}, stepLabels: ["ok", "declined"], onResetSideEffects: () => (runs = 0) });
  assert.equal(failing.schedulesTested, 5);
  assert.equal((failing.goldenResult as { message: string }).message, "card declined");
});

test("runtime R8: after a simulated eviction nothing of the old runtime writes to storage", async () => {
  let runs = 0;
  const mod = await load(
    `export const Fan = premier.durable({ name: "harness-zombie" }, async (ctx) => {
      return await ctx.all([
        ctx.step("slow", { run: async () => { const n = began(); await pause(n === 1 ? 60 : 1); return "s" + n; }, compensate: () => {} }),
        ctx.step("fast", () => "f"),
      ]);
    });`,
    { began: () => ++runs, pause: (ms: number) => new Promise((r) => setTimeout(r, ms)) },
  );
  const rt = await createTestRuntime();
  rt.setCrashHook("after-step:fast", crash);
  const h = await rt.start(mod.Fan, {});
  await rt.simulateEviction(h); // the new isolate runs the cut-off branch again and finishes while the old one's is still out
  assert.deepEqual(await h.result(), ["s2", "f"]);
  assert.equal(runs, 2);
  const rows = () => [rt.storage.all(`SELECT * FROM _premier_steps ORDER BY step_key`), rt.storage.all(`SELECT * FROM _premier_compensations ORDER BY 1, 2`)];
  const settled = rows();
  await new Promise((r) => setTimeout(r, 120)); // the dead isolate's slow branch has returned by now
  assert.deepEqual(rows(), settled, "the dead isolate committed nothing");
  rt.close();
});
