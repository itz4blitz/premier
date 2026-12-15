// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createTransitionWorker, createSqliteTransitionStore } from "../src/transition-driver.ts";

// `failures` is how many charge attempts throw before one succeeds.
async function retrying(t: test.TestContext, failures: number) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const clock = { now: 100 };
  const reserves: string[] = [];
  const calls: Array<[string, number]> = [];
  const { Order } = await load(`
    export const Order = premier.durable({ name: "order" }, async ctx => {
      const n = await ctx.step("reserve", s => reserve(s.idempotencyKey));
      const paid = await ctx.step("charge", {
        run: s => charge(s.idempotencyKey, s.attempt),
        retry: { maxAttempts: 2, backoffMs: 10 },
      });
      return n + paid;
    });
  `, {
    reserve(key: string) { reserves.push(key); return 2; },
    charge(key: string, attempt: number) {
      assert.equal(rt.storage.txDepth, 0);
      calls.push([key, attempt]);
      // The attempt takes time: backoff counts from the failure, not the dispatch.
      clock.now += 5;
      if (calls.length <= failures) throw new Error("private provider response");
      return 40;
    },
  });
  const boot = () => createTransitionWorker({ workflows: [Order], store, recoveryMs: 1000, now: () => clock.now });
  return { store, clock, reserves, calls, boot };
}

test("a failed attempt parks its intent and a fresh worker retries it after the backoff", async t => {
  const { store, clock, reserves, calls, boot } = await retrying(t, 1);
  const first = await boot().start("x", "order", {});
  assert.equal(first.phase, "running");
  assert.equal(first.failure, undefined);
  assert.equal(first.alarmAtMs, 115);
  assert.equal(first.count, 2);
  assert.deepEqual(calls.map(c => c[1]), [1]);
  const key = calls[0][0];
  assert.equal((await store.step("x", key))?.result, null);

  clock.now = 114;
  assert.deepEqual(await boot().poll(), []);
  await assert.rejects(boot().alarm({ id: "x", atMs: 115, token: first.version }), { code: "stale-alarm" });
  assert.equal(calls.length, 1);

  clock.now = 115;
  const end = await boot().alarm({ id: "x", atMs: 115, token: first.version });
  assert.equal(end.phase, "completed");
  assert.equal(end.result, 42);
  assert.equal(end.count, first.count);
  assert.equal(end.alarmAtMs, null);
  assert.deepEqual(calls, [[key, 1], [key, 2]]);
  assert.equal(reserves.length, 1);
  assert.ok((await store.step("x", key))?.result);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
});

test("exhausted attempts fail the execution and leave nothing due", async t => {
  const { store, clock, reserves, calls, boot } = await retrying(t, 2);
  const first = await boot().start("x", "order", {});
  assert.equal(first.phase, "running");
  clock.now = first.alarmAtMs!;
  const end = await boot().alarm({ id: "x", atMs: clock.now, token: first.version });
  assert.equal(end.phase, "failed");
  assert.equal(end.failure, "step");
  assert.equal(end.count, first.count);
  assert.equal(end.alarmAtMs, null);
  assert.equal(JSON.stringify(end).includes("private"), false);
  assert.deepEqual(calls.map(c => c[1]), [1, 2]);
  assert.equal(calls[0][0], calls[1][0]);
  assert.equal(reserves.length, 1);
  assert.ok((await store.step("x", calls[0][0]))?.result);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
});

test("invalid or unknown step options are rejected before the provider runs", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  let calls = 0;
  const bindings = { charge() { return ++calls; } };
  const { Policy } = await load(`
    export const Policy = premier.durable({ name: "policy" }, async (ctx, retry) => {
      return await ctx.step("charge", { run: () => charge(), retry });
    });
  `, bindings);
  const { Unknown } = await load(`
    export const Unknown = premier.durable({ name: "unknown" }, async ctx => {
      return await ctx.step("charge", { run: () => charge(), timeout: 5 });
    });
  `, bindings);
  const worker = createTransitionWorker({ workflows: [Policy, Unknown], store });
  // Positive control: without it, a driver that refuses every options object would pass.
  assert.equal((await worker.start("ok", "policy", { maxAttempts: 2, backoffMs: 10 })).result, 1);
  const invalid = [
    2,
    new Date(0),
    new Map(),
    { maxAttempts: 0 },
    { maxAttempts: 1.5 },
    { maxAttempts: Infinity },
    { maxAttempts: "2" },
    { maxAttempts: 2, backoffMs: -1 },
    { maxAttempts: 2, backoffMs: NaN },
    { maxAttempts: 2, jitter: 1 },
  ];
  for (const [i, retry] of invalid.entries()) {
    await assert.rejects(worker.start("bad" + i, "policy", retry), `retry case ${i}`);
    assert.equal(await store.read("bad" + i), undefined, `retry case ${i}`);
  }
  await assert.rejects(worker.start("unknown", "unknown", {}));
  assert.equal(await store.read("unknown"), undefined);
  assert.equal(calls, 1);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
});

test("zero backoff retries in the same call and preserves the intent across a crash", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const db = createSqliteTransitionStore(rt.storage);
  const keys: string[] = [];
  const { Pay } = await load(`
    export const Pay = premier.durable({ name: "pay" }, async ctx => {
      return await ctx.step("payment", { run: s => pay(s.idempotencyKey, s.attempt), retry: { maxAttempts: 2 } });
    });
  `, { pay(key: string, n: number) {
    keys.push(key);
    if (n === 1) throw new Error("transient");
    return n;
  } });
  let now = 0;
  const opts = { workflows: [Pay], now: () => now, recoveryMs: 10 };
  const ordinary = createTransitionWorker({ ...opts, store: db });
  const direct = await ordinary.start("direct", "pay", {});
  assert.equal(direct.result, 2);
  assert.equal(direct.count, 1);
  assert.equal(direct.alarmAtMs, null);
  assert.equal(keys[0], keys[1]);
  const interrupted = createTransitionWorker({ ...opts, store: {
    ...db, async commit(change) {
      if (change.receipt) throw Error("lost receipt");
      return db.commit(change);
    },
  } });
  await assert.rejects(interrupted.start("interrupted", "pay", {}), /lost receipt/);
  now = 10;
  await ordinary.poll();
  assert.equal((await ordinary.inspect("interrupted")).result, 3);
  assert.deepEqual(keys.slice(2), [keys[2], keys[2], keys[2]]);
  assert.deepEqual(await db.due(100), []);
});
