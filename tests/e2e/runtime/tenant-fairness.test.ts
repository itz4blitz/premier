// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

for (const duringTurn of [false, true]) {
  test(`wake after parking schedules an alarm (duringTurn=${duringTurn})`, async t => {
    const { wait } = await load(`
      export const wait = premier.durable({ name: "wait" }, async ctx => {
        await ctx.waitEvent("ready", "go");
        return true;
      });
    `);
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    let woke = false;
    const cell = new PremierCellRuntime({
      storage: rt.storage, clock: rt.clock, lifecycleEvents: "all",
      onLifecycleEvent(event) {
        if (duringTurn && !woke && event.type === "turn_end") woke = cell.deliverEvent("one", "go", {});
      },
    });
    cell.startExecution("one", wait, {});
    await cell.driveTurn("one");
    if (!duringTurn) woke = cell.deliverEvent("one", "go", {});
    assert.ok(woke);
    assert.ok(rt.storage.alarmAtMs !== null && rt.storage.alarmAtMs <= rt.clock.now());
    await cell.alarm();
    assert.equal(cell.getExecutionState("one")?.result, true);
  });
}

test("a rolled-back rate flush keeps every tenant dirty for retry", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const limiter = rt.runtime.limiters;
  for (const key of ["one", "two"]) {
    assert.ok(limiter.checkRateLimit({ key, tenantId: key, emissionMs: 1000, durability: "soft" }).allowed);
  }
  const run = rt.storage.run.bind(rt.storage);
  rt.storage.run = (sql, params) => {
    if (params?.[0] === "two") throw Error("disk full");
    return run(sql, params);
  };
  assert.throws(() => limiter.flushSoftRateLimits(), /disk full/);
  rt.storage.run = run;
  assert.equal(limiter.flushSoftRateLimits(), 2);
  assert.equal(limiter.flushSoftRateLimits(), 0);
  await rt.simulateEviction();
  for (const key of ["one", "two"]) {
    assert.equal(rt.runtime.limiters.checkRateLimit({ key, tenantId: key, emissionMs: 1000 }).allowed, false);
  }
});

test("a tenant cannot consume all shared wait slots, including after eviction", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const key = "shared";
  const queue = { maxDepth: 4, maxDepthPerTenant: 3, waitTimeout: "10s" };
  const acquire = (tenantId: string) => rt.runtime.limiters.acquirePermit({
    key, tenantId, maxConcurrent: 1, leaseTtl: "1m", queue,
  });
  const holder = acquire("busy");
  assert.ok(holder.granted);
  for (let i = 0; i < 3; i++) assert.ok(acquire("busy").queued);
  await rt.simulateEviction();
  assert.equal(acquire("busy").reason, "queue_full");
  const quiet = acquire("quiet");
  assert.ok(quiet.queued);
  assert.equal(acquire("third").reason, "queue_full");
  const first = rt.runtime.limiters.releasePermit(key, holder.leaseId!).promoted!;
  const second = rt.runtime.limiters.releasePermit(key, first.leaseId).promoted!;
  assert.equal(first.tenantId, "busy");
  assert.equal(second.leaseId, quiet.leaseId);
  assert.ok(acquire("busy").queued);
  assert.equal(acquire("busy").reason, "queue_full");
  await rt.clock.advance("10s");
  assert.ok(acquire("busy").queued, "expired waiters no longer occupy a slot");
});

test("invalid weights and costs cannot poison the pool clock", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const opts = { key: "pool", tenantId: "busy", maxConcurrent: 1, leaseTtl: "1m",
    queue: { maxDepth: 8, waitTimeout: "1m" } };
  const lim = rt.runtime.limiters;
  assert.ok(lim.acquirePermit(opts).granted);
  for (const bad of [{ weight: Infinity }, { cost: Infinity }, { weight: NaN }, { cost: NaN },
    { queue: { ...opts.queue, maxDepthPerTenant: 0 } }]) {
    assert.throws(() => lim.acquirePermit({ ...opts, ...bad }), { code: "PREMIER_E_LIMITER_INVALID" });
  }
  assert.equal(lim.acquirePermit(opts).vtime, 1);
  assert.equal(lim.acquirePermit(opts).vtime, 2);
  assert.throws(() => lim.acquirePermit({ ...opts, weight: Number.MAX_SAFE_INTEGER }),
    { code: "PREMIER_E_LIMITER_INVALID" }, "rounding cannot erase the next increment");
});

test("a continuously refilled pool preserves weighted shares across cold starts", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const key = "refill";
  const acquire = (tenantId: string) => rt.runtime.limiters.acquirePermit({
    key, tenantId, maxConcurrent: 1, leaseTtl: "30s", weight: tenantId === "fast" ? 3 : 1,
    queue: { maxDepth: 32, maxDepthPerTenant: 16, waitTimeout: "1m" },
  });
  let lease = acquire("holder").leaseId!;
  for (const tenant of ["fast", "regular"]) {
    for (let i = 0; i < 16; i++) assert.ok(acquire(tenant).queued);
  }
  let regular = 0;
  for (let turn = 1; turn <= 400; turn++) {
    if (turn % 37 === 0) await rt.simulateEviction();
    const next = rt.runtime.limiters.releasePermit(key, lease).promoted!;
    if (next.tenantId === "regular") regular++;
    assert.ok(Math.abs(regular - turn / 4) <= 1, `turn ${turn}, regular ${regular}`);
    assert.ok(acquire(next.tenantId).queued);
    lease = next.leaseId;
  }
  assert.equal(regular, 100);
});

test("multiple timers from a deferred execution cannot hide another due execution", async t => {
  const { busy, quiet } = await load(`
    export const busy = premier.durable({ name: "busy" }, async ctx => {
      return await ctx.map([1, 2, 3], (n, i) => ctx.sleep("s-" + i, "1s"), { concurrency: 3 });
    });
    export const quiet = premier.durable({ name: "quiet" }, async ctx => {
      await ctx.sleep("nap", "2s");
      return true;
    });
  `);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  let now = rt.clock.now();
  const cell = new PremierCellRuntime({ storage: rt.storage, clock: { now: () => now }, maxConcurrentAlarmTurns: 1 });
  cell.startExecution("busy", busy, {});
  cell.startExecution("quiet", quiet, {});
  await cell.driveTurn("busy");
  await cell.driveTurn("quiet");
  now += 2000;
  const drive = cell.driveTurn.bind(cell);
  cell.driveTurn = async id => {
    if (id === "busy") throw Object.assign(new Error("contended"), { code: "PREMIER_E_MEMORY_BUDGET_EXCEEDED" });
    return drive(id);
  };
  assert.equal(await cell.alarm(), 2);
  assert.equal(cell.getExecutionState("quiet")?.result, true);
  cell.driveTurn = drive;
  assert.equal(await cell.alarm(), 1);
  assert.equal(cell.getExecutionState("busy")?.status, "COMPLETED");
});

test("repeated failures before retry bookkeeping cannot monopolize an alarm", async t => {
  const { ready } = await load(`export const ready = premier.durable({ name: "ready" }, async ctx => true);`);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const cell = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock, maxConcurrentAlarmTurns: 1 });
  cell.startExecution("a", ready, {});
  cell.startExecution("b", ready, {});
  const drive = cell.driveTurn.bind(cell);
  let failures = 0;
  cell.driveTurn = async id => {
    if (id === "a" && failures < 3) {
      failures++;
      throw new Error("transient read failure");
    }
    return drive(id);
  };
  const errors = t.mock.method(console, "error", () => {});
  assert.equal(await cell.alarm(), 3);
  assert.equal(errors.mock.callCount(), 2);
  assert.equal(cell.getExecutionState("b")?.result, true);
  assert.equal(cell.getExecutionState("a")?.status, "RUNNING");
  assert.equal(rt.storage.alarmAtMs, rt.clock.now());
  cell.driveTurn = drive;
  assert.equal(await cell.alarm(), 1);
  assert.equal(cell.getExecutionState("a")?.result, true);
});
