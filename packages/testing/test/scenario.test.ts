// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { durableGenerate } from "../../ai/src/index.ts";
import { premier } from "../../core/src/index.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime, runScenario, verifyCrashSafety, type TestRuntime } from "../src/index.ts";

const decision = {
  "~standard": {
    version: 1 as const, vendor: "test",
    validate: (v: unknown) => typeof v === "boolean" ? { value: v } : { issues: ["boolean expected"] },
  },
};

test("a retry, cold start, two alarm crashes and a validated event share one virtual clock", async () => {
  const calls: number[] = [];
  const { Charge } = await load(`
    export const Charge = premier.durable({ name: "scenario-charge" }, async (ctx) => {
      const receipt = await ctx.step("charge", {
        retry: { maxAttempts: 2, backoffMs: 1000 }, run: ({ attempt }) => pay(attempt)
      });
      await ctx.sleep("cool", "1d");
      const approval = await ctx.waitEvent("review", "approved", {timeout: "3d"});
      return { receipt, approval };
    });
  `, { pay: (n: number) => { calls.push(n); return 75n; } });
  const startTime = "2026-07-15T09:00:00Z";
  const observed: string[] = [];
  const scenario = () => runScenario({
    workflow: Charge,
    input: null,
    runtime: { startTime, onLifecycleEvent: event => observed.push(event.type) },
    events: { approved: decision },
    arrange({ faults }) {
      faults.failStepOnce("charge", new Error("offline"));
      faults.crashOnce("after-wake:charge");
      faults.crashOnce("after-wake:cool");
    },
    async act(run) {
      run.expectWaiting("Retry", "charge");
      assert.equal(run.waits()[0].wakeAtMs, Date.parse(startTime) + 1_000);
      await run.evict();
      await run.advance("2d");
      assert.equal(run.rt.clock.now(), Date.parse(startTime) + 172_800_000);
      run.expectWaiting("WaitEvent", "review");
      // @ts-expect-error the supplied schema infers a boolean
      await assert.rejects(run.send("approved", "yes"), { code: "PREMIER_E_VALIDATION" });
      // @ts-expect-error only declared event names are accepted
      await assert.rejects(run.send("typo", true), /No schema/);
      await run.send("approved", true);
    },
    expect: { result: { receipt: 75n, approval: true }, steps: ["charge", "charge"], compensations: [] },
  });
  const report = await scenario();
  assert.deepEqual(calls, [2]);
  assert.deepEqual(observed, [], "collecting the trace preserves failures-only observer semantics");
  assert.deepEqual(report.crashes.map(c => c.point), ["after-wake:charge", "after-wake:cool"]);
  assert.equal(report.trace.filter(e => e.type === "step_retry").length, 1);
  assert.deepEqual(report.trace, (await scenario()).trace);
});

test("strict sends reject unmatched events before queuing, including inside a join", async () => {
  const { Join } = await load(`
    export const Join = premier.durable({ name: "joined" }, async (ctx) => {
      return await ctx.all([ctx.waitEvent("one", "first"), ctx.waitEvent("two", "second")]);
    });
  `);
  await runScenario({
    workflow: Join, input: {},
    async act(run) {
      run.expectWaiting("Join");
      run.expectWaiting("WaitEvent", "two");
      await assert.rejects(run.send("wrong", true), /no active wait/);
      assert.equal(run.rt.storage.get("SELECT COUNT(*) AS n FROM _premier_events")?.n, 0);
      await run.send("second", 2);
      await run.evict();
      await run.send("first", 1);
    },
    expect: { result: [1, 2] },
  });
});

test("an event schema may accept a string and deliver a number", async () => {
  const { Price } = await load(`
    export const Price = premier.durable({ name: "price" }, async (ctx) => await ctx.waitEvent("get-price", "price"));
  `);
  const price = {
    "~standard": {
      version: 1 as const, vendor: "test",
      types: undefined as { input: string; output: number } | undefined,
      validate: (value: unknown) => typeof value === "string" ? { value: Number(value) } : { issues: ["string required"] },
    },
  };
  await runScenario({
    workflow: Price, input: {}, events: { price },
    async act(run) {
      // @ts-expect-error send takes the input type of a transforming schema
      await assert.rejects(run.send("price", 2), { code: "PREMIER_E_VALIDATION" });
      await run.send("price", "2");
    },
    expect: { result: 2 },
  });
});

test("timeout and cancellation roll back in reverse order, even when a compensation crashes", async () => {
  const { Undo } = await load(`
    export const Undo = premier.durable({ name: "scenario-undo" }, async (ctx) => {
      await ctx.step("hold", {run: () => 1, compensate: () => {}});
      await ctx.step("book", {run: () => 2, compensate: () => {}});
      await ctx.waitEvent("approval", "approved", {timeout: "30d"});
    });
  `);
  for (const cancel of [false, true]) {
    const compensations = ["compensate:book", "compensate:hold"];
    await runScenario({
      workflow: Undo, input: {},
      arrange({ faults }) { faults.crashOnce("after-comp:compensate:book"); },
      async act(run) { if (cancel) await run.cancel(); else await run.nextAlarm(); },
      expect: cancel ? { cancelled: true, compensations } : { failure: { code: "PREMIER_E_WAIT_TIMEOUT" }, compensations },
    });
  }
});

test("faults target live attempts by execution and queue across eviction", async t => {
  const { Order } = await load(`
    export const Order = premier.durable({ name: "scenario-faults" }, async (ctx) =>
      await ctx.step("pay", {retry:{maxAttempts: 2}, run: () => 42}));
  `);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  rt.faults.failStepOnce("pay", new Error("one"), "bad");
  rt.faults.failStepOnce("pay", new Error("two"), "bad");
  assert.equal(await (await rt.start(Order, {})).result(), 42);
  await rt.simulateEviction();
  const failed = await rt.start(Order, {}, { executionId: "bad" });
  await assert.rejects(failed.result(), /two/);
  rt.faults.assertConsumed();
  assert.throws(() => rt.faults.crashOnce("after-step:pay", 0), /positive integer/);
  await assert.rejects(rt.clock.next(), /No alarm/);
  await assert.rejects(createTestRuntime({ startTime: "2026-01-01T00:00:00" }), /explicit time zone/);
  await assert.rejects(createTestRuntime({ startTime: "2026-01-01T00:00:00Z", clockStartMs: 5 }), /clockStartMs/);
});

test("a never-reached fault, a wrong expectation or an exception fails the test and releases SQLite", async () => {
  const { Value } = await load(`
    export const Value = premier.durable({ name: "scenario-negative" }, async (ctx) => await ctx.step("one", () => 1));
  `);
  const options = { workflow: Value, input: null, expect: { result: 1 } };
  await assert.rejects(runScenario({ ...options, arrange(rt) { rt.faults.crashOnce("after-step:one", 2); } }), /Unused.*one #2/);
  await assert.rejects(runScenario({ ...options, arrange(rt) { rt.faults.failStepOnce("typo", Error()); } }), /Unused.*typo/);
  await assert.rejects(runScenario({ ...options, expect: { result: 2 } }), { code: "ERR_ASSERTION" });
  await assert.rejects(runScenario({ ...options, expect: { result: 1, steps: [] } }), { code: "ERR_ASSERTION" });
  let runtime!: TestRuntime;
  await assert.rejects(runScenario({ ...options, act(run) { runtime = run.rt; throw new Error("stop"); } }), /stop/);
  assert.equal(runtime.storage.db.isOpen, false);
});

test("baseline visits include repeated checkpoints and wakeups, and a divergent provider ledger fails the sweep", async () => {
  const ledger: string[] = [];
  const { Batch } = await load(`
    export const Batch = premier.durable({ name: "batch" }, async (ctx) => {
      for (let i = 0; i < 2; i++) {
        await ctx.sleep("nap", "1d");
        await ctx.step("charge", ({ idempotencyKey }) => charge(idempotencyKey));
      }
      return "done";
    });
  `, { charge: (key: string) => { ledger.push(key); } });
  const options = { workflow: Batch, input: {}, autoAdvanceTimers: true, onResetSideEffects: () => { ledger.length = 0; } };
  const report = await verifyCrashSafety({ ...options, crashPhases: ["after-run", "after-wake"], observe: () => new Set(ledger) });
  assert.deepEqual(report.schedules, [
    { point: "after-wake:nap", occurrence: 1 }, { point: "after-run:charge", occurrence: 1 },
    { point: "after-wake:nap", occurrence: 2 }, { point: "after-run:charge", occurrence: 2 },
  ]);
  assert.equal(report.schedulesTested, 4);
  await assert.rejects(verifyCrashSafety({ ...options, observe: () => ledger }), /observation diverged at after-run:charge #1/);
  await assert.rejects(verifyCrashSafety({ ...options, maxSchedules: 1 }), /maxSchedules/);
  await assert.rejects(verifyCrashSafety({ ...options, crashPhases: ["after-run"], stepLabels: ["typo"] }), /typo.*never reached/);
});

test("a committed model output survives a crash without charging twice", async () => {
  let calls = 0;
  const { Draft } = await load(`
    export const Draft = premier.durable({ name: "draft" }, async (ctx) =>
      await durableGenerate(ctx, "compose", { provider: model, maxCostNanos: 100n }));
  `, { durableGenerate, model: () => ({ output: "ok", costNanos: BigInt(++calls) }) });
  const report = await verifyCrashSafety({
    workflow: Draft, input: {}, crashPhases: ["after-generate"],
    onResetSideEffects: () => { calls = 0; },
    observe: rt => rt.storage.all("SELECT status, settled_nanos FROM _premier_ai_ledger"),
  });
  assert.equal(report.goldenResult, "ok");
  assert.deepEqual(report.schedules, [{ point: "after-generate:compose", occurrence: 1 }]);
  assert.equal(calls, 1);
});

test("testUpgrade verifies a cold frame transition and refuses a missing lens or identical build", async t => {
  const old = (await load(`
    export const Order = premier.durable({ name: "upgrade" }, async (ctx) => {
      const amount = await ctx.step("hold", () => 2);
      await ctx.sleep("wait", "1d");
      return amount;
    });
  `)).Order;
  const next = (await load(`
    export const Order = premier.durable({ name: "upgrade" }, async (ctx) => {
      const cents = await ctx.step("hold", () => 999);
      await ctx.step("added", () => 1);
      await ctx.sleep("wait", "1d");
      return cents + 1;
    });
  `)).Order;
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start(old, {});
  await assert.rejects(rt.testUpgrade(h, old), /different replay plan/);
  const lens = premier.upgrade({ workflow: old.name, from: old.replayPlanHash!, to: next.replayPlanHash! },
    slots => ({ cents: Number(slots.amount) * 100 }));
  const before = rt.runtime;
  assert.equal((await rt.testUpgrade(h, next, lens)).waitKind, "Sleep");
  assert.notEqual(rt.runtime, before);
  await rt.clock.next();
  assert.equal(await h.result(), 201);
  await assert.rejects(rt.testUpgrade(h, next), /parked execution/);
  const without = await createTestRuntime();
  t.after(() => without.close());
  const parked = await without.start(old, {});
  await assert.rejects(without.testUpgrade(parked, next), /PREMIER_E_VERSION_MISMATCH/);
  assert.equal(parked.status()?.status, "BLOCKED");
});
