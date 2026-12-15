// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createTransitionWorker, createSqliteTransitionStore, openTransitionExecution, type TransitionCommit } from "../src/transition-driver.ts";

test("a compact event claims once, chains durable receipts and deduplicates a replayed provider request", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const writes: TransitionCommit[] = [];
  const seen = new Map<string, number>();
  const attempts: number[] = [];
  const { Order } = await load(`
    export const Order = premier.durable({name:"order"}, async (ctx, input) => {
      const e = await ctx.waitEvent("gate","go");
      const paid = await ctx.step("charge", s => charge(s.idempotencyKey, s.attempt, input + e));
      return await ctx.step("notify", s => notify(s.idempotencyKey, paid));
    });
  `, {
    charge(key: string, attempt: number, n: number) {
      assert.equal(rt.storage.txDepth, 0);
      assert.equal(writes.at(-1)?.intent ?? writes.find(c => c.intent)?.intent, key);
      attempts.push(attempt);
      if (!seen.has(key)) seen.set(key, n);
      return seen.get(key);
    },
    notify(key: string, n: number) {
      assert.equal(rt.storage.txDepth, 0);
      assert.equal(writes.at(-1)?.intent, key);
      assert.equal(writes.at(-1)?.receipt?.key, [...seen.keys()][0]);
      return n + 1;
    },
  });
  let now = 1;
  let fail = true;
  const opts = {
    store: { ...store, async commit(c: TransitionCommit) {
      if (c.receipt && fail) {
        fail = false;
        throw new Error("lost process after provider acceptance");
      }
      const res = await store.commit(c);
      writes.push(c);
      return res;
    } },
    workflow: Order, id: "order", recoveryMs: 10, now: () => now,
  };
  const first = await openTransitionExecution(opts);
  assert.equal((await first.start(40)).phase, "waiting");
  await assert.rejects(first.deliverEvent("e", "go", 1), /lost process/);
  assert.equal(writes.length, 2);
  assert.ok(await store.event("order", "e"));
  const key = writes[1].intent!;
  assert.equal((await store.step("order", key))?.result, null);
  const cold = await openTransitionExecution(opts);
  assert.deepEqual(await store.due(now), []);
  now = 11;
  const [wake] = await store.due(now);
  await assert.rejects(first.alarm(wake.token), { code: "stale" });
  const final = await cold.alarm(wake.token);
  assert.equal(final.phase, "completed");
  assert.equal(final.result, 42);
  assert.equal(final.count, 3);
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(seen.size, 1);
  assert.ok((await store.step("order", key))?.result);
  assert.deepEqual(await store.due(now), []);
  await assert.rejects(cold.alarm(wake.token), { code: "stale-alarm" });
  const done = await openTransitionExecution(opts);
  assert.equal(done.snapshot()?.result, 42);
  await assert.rejects(done.start(0), /already exists/);
  await assert.rejects(openTransitionExecution({ ...opts, workflow: { ...Order, replayPlanHash: "different" } }), /Incompatible/);
  await assert.rejects(openTransitionExecution({ ...opts, workflow: { ...Order, bundleHash: "changed" } }), /Incompatible/);
});

test("a bad continuation deadline leaves the successful provider receipt durable", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const keys: string[] = [];
  const { Delay } = await load(`
    export const Delay = premier.durable({ name: "delay" }, async ctx => {
      const n = await ctx.step("charge", s => charge(s.idempotencyKey));
      await ctx.sleep("delay", "1h");
      return n;
    });
  `, { charge(key: string) { keys.push(key); return 42; } });
  const boot = () => createTransitionWorker({ workflows: [Delay], store, now: () => Number.MAX_SAFE_INTEGER - 30001 });
  const state = await boot().start("x", "delay", {});
  assert.equal(state.phase, "failed");
  assert.equal(state.failure, "continuation");
  assert.equal(state.count, 1);
  assert.equal(state.alarmAtMs, null);
  assert.deepEqual(await boot().inspect("x"), state);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
  assert.equal(keys.length, 1);
  assert.ok((await store.step("x", keys[0]))?.result);
});

test("a rejected sleep continuation clears its deadline so a one-item poll can progress", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Sleep } = await load(`
    export const Sleep = premier.durable({ name: "sleep" }, async (ctx, fail) => {
      await ctx.sleep("pause", 1);
      if (fail) throw new Error("bad");
      return 42;
    });
  `);
  let now = 1;
  const worker = createTransitionWorker({ workflows: [Sleep], store, now: () => now });
  await worker.start("bad", "sleep", true);
  now++;
  await worker.start("ok", "sleep", false);
  now++;
  assert.equal((await worker.poll(1))[0].outcome.status, "fulfilled");
  assert.equal((await worker.inspect("bad")).failure, "continuation");
  assert.equal((await worker.poll(1))[0].outcome.status, "fulfilled");
  assert.equal((await worker.inspect("ok")).result, 42);
  assert.deepEqual(await worker.poll(), []);
});

test("single-argument event waits work on either side of a provider", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Gate } = await load(`
    export const Gate = premier.durable({ name: "gate" }, async ctx => {
      const n = await ctx.waitEvent("go");
      const result = await ctx.step("plus", () => n + 1);
      const m = await ctx.waitEvent("finish");
      return result + m;
    });
  `);
  const worker = createTransitionWorker({ workflows: [Gate], store });
  assert.equal((await worker.start("x", "gate", {})).event, "go");
  assert.equal((await worker.deliverEvent("x", "a", "go", 40)).event, "finish");
  assert.equal((await worker.deliverEvent("x", "b", "finish", 1)).result, 42);
});

test("pure final dispatch stores event, result and receipt in one transition", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Add } = await load(`
    export const Add = premier.durable({name:"add"}, async ctx => {
      const e = await ctx.waitEvent("gate","go");
      return await ctx.step("final", () => e.n + 2);
    });
  `);
  const exec = await openTransitionExecution({ store, id: "add", workflow: Add });
  const wait = await exec.start({});
  const end = await exec.deliverEvent("evt", "go", { n: 40 });
  assert.equal(end.result, 42);
  assert.equal(end.version, wait.version + 1);
  assert.equal(rt.storage.get("SELECT COUNT(*) n FROM _premier_transition_steps WHERE result IS NOT NULL")?.n, 1);
});

test("sleep deadlines persist through takeover and duplicate event IDs roll back", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Timer } = await load(`
    export const Timer = premier.durable({name:"timer"}, async ctx => {
      const n = await ctx.waitEvent("gate","go");
      await ctx.sleep("pause","1s");
      const m = await ctx.waitEvent("gate2","go");
      return n + m;
    });
  `);
  let now = 10;
  const opts = { store, id: "timer", workflow: Timer, now: () => now };
  const exec = await openTransitionExecution(opts);
  await exec.start({});
  const state = await exec.deliverEvent("evt", "go", 39);
  assert.equal(state.alarmAtMs, 1010);
  const cold = await openTransitionExecution(opts);
  await assert.rejects(cold.alarm(state.version), { code: "stale-alarm" });
  now = 1010;
  assert.equal((await cold.alarm(state.version)).phase, "waiting");
  await assert.rejects(cold.deliverEvent("evt", "go", 99), { code: "duplicate-event" });
  assert.equal((await cold.deliverEvent("evt2", "go", 3)).result, 42);
});

test("independent workers race on a single durable version and repair a missed alarm", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const keys: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async ctx => {
      const event = await ctx.waitEvent("gate", "go");
      const n = await ctx.step("provider", s => record(s.idempotencyKey, event));
      await ctx.sleep("deadline", "10s");
      return n;
    });
  `, { record(key: string, n: number) { keys.push(key); return n; } });
  let now = 500;
  const boot = () => createTransitionWorker({ workflows: [Job], store, now: () => now });
  const a = boot(), b = boot();
  await a.start("x", "job", {});
  const results = await Promise.allSettled([
    a.deliverEvent("x", "event1", "go", 42),
    b.deliverEvent("x", "event2", "go", 42),
  ]);
  assert.equal(results.filter(o => o.status === "fulfilled").length, 1);
  assert.equal(keys.length, 1);
  assert.equal((await b.inspect("x")).alarmAtMs, 10500);
  assert.deepEqual(await a.poll(), []);
  now = 10500;
  const old = (await store.due(now))[0];
  const outcomes = (await Promise.all([a.poll(), b.poll()])).flat();
  assert.equal(outcomes.filter(r => r.outcome.status === "fulfilled").length, 1);
  await assert.rejects(boot().alarm(old), { code: "stale-alarm" });
  assert.equal((await boot().inspect("x")).result, 42);
  assert.equal((await store.read("x"))?.epoch, 1);
  assert.equal(keys.length, 1);
});

test("static dispatch keeps aliased captures and a direct return detached from the durable result", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Job } = await load(`
    export const Job = premier.durable({ name: "alias" }, async ctx => {
      const e = await ctx.waitEvent("gate","go");
      return await ctx.step("lookup", () => check(e.a, e.b));
    });
  `, { check(a: object, b: object) { return { same: a === b, original: a }; } });
  assert.ok(Job.dispatchSteps);
  const worker = createTransitionWorker({ store, workflows: [Job] });
  await worker.start("x", "alias", {});
  const entry = { amount: 42 };
  const { result } = await worker.deliverEvent("x", "event", "go", { a: entry, b: entry });
  assert.deepEqual(result, { same: true, original: { amount: 42 } });
  entry.amount = 45;
  (result as { original: { amount: number } }).original.amount = 0;
  assert.deepEqual((await worker.inspect("x")).result, { same: true, original: { amount: 42 } });
});

test("failed providers stop the chain and discard their error details", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Fail } = await load(`
    export const Fail = premier.durable({ name: "fail" }, async ctx => {
      return await ctx.step("broken", () => broken());
    });
  `, { broken() { throw new Error("private provider response"); } });
  const worker = createTransitionWorker({ workflows: [Fail], store });
  const end = await worker.start("f", "fail", {});
  assert.equal(end.phase, "failed");
  assert.equal(end.failure, "step");
  assert.equal(end.alarmAtMs, null);
  assert.equal(JSON.stringify(end).includes("private"), false);
  assert.equal(rt.storage.get("SELECT COUNT(*) n FROM _premier_transition_steps WHERE result IS NULL")?.n, 0);
});

test("an unavailable workflow cannot starve another deadline, even after a poller restart", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async ctx => {
      await ctx.sleep("pause", 1);
      return 42;
    });
  `);
  let now = 0;
  const boot = () => createTransitionWorker({ store, workflows: [Job], now: () => now });
  const old = createTransitionWorker({ store, workflows: [{ ...Job, bundleHash: "older" }], now: () => now });
  await old.start("a", "job", {});
  await old.start("b", "job", {});
  await boot().start("c", "job", {});
  now = 1;
  const first = await boot().pollPage(2);
  assert.deepEqual(first.outcomes.map(o => o.outcome.status), ["rejected", "rejected"]);
  assert.ok(first.next);
  const next = await boot().pollPage(2, JSON.parse(JSON.stringify(first.next)));
  assert.equal(next.outcomes[0].outcome.status, "fulfilled");
  assert.equal((await boot().inspect("c")).result, 42);
  await boot().start("d", "job", {});
  now = 2;
  const live = boot();
  assert.equal((await live.poll(2))[0].outcome.status, "rejected");
  assert.equal((await live.poll(2))[0].outcome.status, "fulfilled");
  assert.equal((await live.inspect("d")).result, 42);
  assert.equal((await live.poll(2))[0].wake.id, "a");
  assert.equal((await old.poll(2)).filter(o => o.outcome.status === "fulfilled").length, 2);
});

test("a zero-delay sleep cannot keep winning the same deadline", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Two } = await load(`
    export const Two = premier.durable({ name: "two" }, async ctx => {
      await ctx.sleep("first", 0);
      await ctx.sleep("second", 0);
      return 42;
    });
  `);
  const worker = createTransitionWorker({ store, workflows: [Two], now: () => 10 });
  await worker.start("a", "two", {});
  await worker.start("b", "two", {});
  assert.equal((await worker.poll(1))[0].wake.id, "a");
  assert.equal((await worker.poll(1))[0].wake.id, "b");
});

test("concurrent atomic starts dispatch one provider and preserve two-phase reservations", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const keys: string[] = [];
  const { Charge } = await load(`
    export const Charge = premier.durable({ name: "charge" }, async ctx => {
      return await ctx.step("pay", s => pay(s.idempotencyKey));
    });
  `, { pay(key: string) {
    const intent = rt.storage.get("SELECT result FROM _premier_transition_steps WHERE step_key=?", [key]);
    assert.equal(intent?.result, null);
    assert.equal(rt.storage.txDepth, 0);
    keys.push(key);
    return 42;
  } });
  const boot = () => createTransitionWorker({ store, workflows: [Charge] });
  const race = await Promise.allSettled([boot().start("x", "charge", {}), boot().start("x", "charge", {})]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await boot().inspect("x")).result, 42);
  assert.equal(keys.length, 1);
  await store.initialize("reserved");
  await store.claim("reserved");
  assert.equal((await boot().start("reserved", "charge", {})).result, 42);
  assert.equal((await store.read("reserved"))?.epoch, 2);
  const compat = createTransitionWorker({ store: { ...store, supportsAtomicStart: undefined },
    workflows: [{ ...Charge, bundleHash: "other-build" }] });
  await assert.rejects(compat.start("x", "charge", {}), /already exists/);
  assert.equal((await compat.start("classic", "charge", {})).result, 42);
  assert.equal(keys.length, 3);
});
