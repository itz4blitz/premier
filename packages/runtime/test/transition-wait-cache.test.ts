// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { decode } from "../../cde/src/index.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createSqliteTransitionStore, TransitionConflict } from "../src/transition-driver.ts";
import { createVersionedWorker } from "../src/transition-waits.ts";

const budget = 65_536;
const stale = (e: unknown) => e instanceof TransitionConflict && e.code === "stale";

async function fixture(t: TestContext) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const db = createSqliteTransitionStore(rt.storage);
  const reads: string[] = [], calls: string[] = [];
  const store = { ...db, read(id: string) { reads.push(id); return db.read(id); } };
  const { Job, Twice } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx, input) => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", s => effect(s.idempotencyKey, input.n + event.amount));
    });
    export const Twice = premier.durable({ name: "twice" }, async ctx => {
      const first = await ctx.waitEvent("first", "go");
      const second = await ctx.waitEvent("second", "go");
      return await ctx.step("finish", s => effect(s.idempotencyKey, first + second));
    });
  `, {
    effect(key: string, value: number) {
      calls.push(key);
      assert.equal(rt.storage.txDepth, 0);
      const intent = rt.storage.get(`SELECT s.result, h.due FROM _premier_transition_steps s
        JOIN _premier_transition_state h USING(id) JOIN _premier_transition_events e USING(id)
        WHERE s.step_key=? AND e.event_id='evt'`, [key]);
      assert.equal(intent?.result, null);
      assert.equal(intent?.due, 110);
      return value;
    },
  });
  const options = { store, workflows: [Job, Twice], now: () => 100, recoveryMs: 10 };
  const boot = () => createVersionedWorker({ ...options, waitCacheBytes: budget });
  return { db, reads, calls, options, boot, Job, Twice };
}

test("only a budgeted, compiler-certified direct return skips the versioned wait read", async t => {
  const { db, reads, calls, options, Job } = await fixture(t);
  assert.ok(Job.ordinaryTailV1);
  const wrapped: typeof Job = { ...Job, step: (...args) => Job.step(...args) };
  for (const [id, workflow, cache] of [
    ["default", Job, {}], ["tiny", Job, { waitCacheBytes: 1 }],
    ["hit", Job, { waitCacheBytes: budget }], ["legacy", Job, { waitCacheBytes: budget }],
    ["wrapped", wrapped, { waitCacheBytes: budget }],
    ["uncertified", { ...Job, ordinaryTailV1: undefined }, { waitCacheBytes: budget }],
  ] as const) {
    const worker = createVersionedWorker({ ...options, workflows: [workflow], ...cache });
    const input = { n: 40 };
    const wait = await worker.start(id, Job.name, input);
    assert.equal(wait.event, "go");
    input.n = 99;
    const before = calls.length;
    reads.length = 0;
    const result = id === "legacy" ? await worker.deliverEvent(id, "evt", "go", { amount: 2 })
      : await worker.deliverEventAt(id, wait.version, "evt", "go", { amount: 2 });
    assert.deepEqual(reads, id === "hit" ? [] : [id], id);
    assert.equal(calls.length, before + 1);
    assert.deepEqual([result.phase, result.result, result.version, result.alarmAtMs], ["completed", 42, wait.version + 2, null]);
    assert.equal(decode((await db.step(id, calls[before]))!.result!, "STORAGE_LOCAL"), 42);
  }
});

test("a takeover fences a cached wait even when the version did not change", async t => {
  const { db, reads, calls, boot, Job } = await fixture(t);
  const owner = boot();
  const wait = await owner.start("job", Job.name, { n: 40 });
  const claimed = await db.claim("job");
  assert.equal(claimed.version, wait.version);
  reads.length = 0;
  await assert.rejects(owner.deliverEventAt("job", wait.version, "late", "go", { amount: 9 }), stale);
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
  assert.equal(await db.event("job", "late"), undefined);
  assert.deepEqual(await db.read("job"), claimed);
  assert.equal((await boot().deliverEventAt("job", wait.version, "evt", "go", { amount: 2 })).result, 42);
  assert.deepEqual(reads, ["job"]);
});

test("a new wait for the same event rejects the old version even on a fresh worker", async t => {
  const { db, reads, calls, boot, Twice } = await fixture(t);
  const original = boot();
  const first = await original.start("job", Twice.name, {});
  const second = await boot().deliverEventAt("job", first.version, "first", "go", 40);
  assert.equal(second.event, first.event);
  assert.ok(second.version > first.version);
  for (const worker of [original, boot()]) {
    reads.length = 0;
    await assert.rejects(worker.deliverEventAt("job", first.version, "late", "go", 99), stale);
    assert.deepEqual(reads, ["job"]);
  }
  assert.equal(await db.event("job", "late"), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await boot().inspect("job"), second);
  assert.equal((await original.deliverEvent("job", "evt", "go", 2)).result, 42);
  assert.equal(calls.length, 1);
});

test("a competing delivery invalidates the cached version before another provider call", async t => {
  const { db, calls, boot, Job } = await fixture(t);
  const owner = boot();
  const wait = await owner.start("job", Job.name, { n: 40 });
  const winner = await boot().deliverEventAt("job", wait.version, "evt", "go", { amount: 2 });
  assert.equal(winner.result, 42);
  await assert.rejects(owner.deliverEventAt("job", wait.version, "late", "go", { amount: 9 }), stale);
  assert.equal(calls.length, 1);
  assert.equal(await db.event("job", "late"), undefined);
  assert.deepEqual(await boot().inspect("job"), winner);
});

test("reusing an options object cannot redirect a cached approval to another store", async t => {
  const a = await fixture(t), b = await fixture(t);
  const options = { ...a.options, waitCacheBytes: budget };
  const owner = createVersionedWorker(options);
  const other = b.boot();
  const wait = await owner.start("same", a.Job.name, { n: 40 });
  const second = await other.start("same", b.Job.name, { n: 99 });
  assert.equal(second.version, wait.version);
  options.store = b.options.store;
  const done = await owner.deliverEventAt("same", wait.version, "evt", "go", { amount: 2 });
  assert.equal(done.result, 42);
  assert.deepEqual(await a.boot().inspect("same"), done);
  assert.deepEqual(await other.inspect("same"), second);
  assert.equal(await b.db.event("same", "evt"), undefined);
});

test("never reduce a stale proxy, mutable switch or replacement terminal evaluator", async t => {
  const { options, boot, Job, reads, calls } = await fixture(t);
  let reductions = 0;
  const proxy = new Proxy({ ...Job }, {
    get(target, key) {
      if (key !== "step") return Reflect.get(target, key);
      return (...args: Parameters<typeof Job.step>) => { reductions++; return Job.step(...args); };
    },
  });
  const terminal = Object.freeze({ ...Job, terminalSteps: new Proxy({}, {
    get() { reductions++; return undefined; },
  }) });
  for (const [i, wf] of [proxy, { ...Job }, terminal].entries()) {
    const id = "wrapped-" + i;
    const owner = createVersionedWorker({ ...options, workflows: [wf], waitCacheBytes: budget });
    const wait = await owner.start(id, Job.name, { n: 40 });
    await boot().deliverEvent(id, "evt", "go", { amount: 2 });
    reductions = 0;
    reads.length = 0;
    await assert.rejects(owner.deliverEventAt(id, wait.version, "late", "go", { amount: 9 }), stale);
    assert.deepEqual(reads, [id]);
    assert.equal(reductions, 0);
    assert.equal(calls.length, i + 1);
  }
});

test("the byte budget evicts the oldest parked row and a failed delivery spends its copy", async t => {
  const { options, Job, db, reads } = await fixture(t);
  await createVersionedWorker(options).start("size", Job.name, { n: 40 });
  const bytes = (await db.read("size"))!.state!.byteLength;
  const worker = createVersionedWorker({ ...options, waitCacheBytes: bytes + 2 * "cold".length });
  for (const id of ["cold", "warm"]) await worker.start(id, Job.name, { n: 40 });
  reads.length = 0;
  await worker.deliverEventAt("cold", 1, "evt", "go", { amount: 2 });
  assert.deepEqual(reads, ["cold"]);
  await assert.rejects(worker.deliverEventAt("warm", 1, "bad", "go", () => null));
  assert.deepEqual(reads, ["cold"]);
  await worker.deliverEventAt("warm", 1, "evt", "go", { amount: 2 });
  assert.deepEqual(reads, ["cold", "warm"]);
});

test("the numeric dispatch guard requires both the original switch and finite operands", async t => {
  const { options, reads } = await fixture(t);
  const { Update } = await load(`
    export const Update = premier.durable({ name: "update" }, async ctx => {
      let n = 40;
      const event = await ctx.waitEvent("approval");
      n = n + event.amount;
      return await ctx.step("send", s => send(n, s.attempt));
    });
  `, { send: (value: unknown, attempt: number) => [value, attempt] });
  const [pc, guard] = Object.entries(Update.guardedDispatchSteps!)[0];
  const legacy = Object.freeze({ ...Update,
    guardedDispatchSteps: { [pc]: { ...guard, isOriginalStep: undefined } } });
  const wrapped: typeof Update = Object.freeze({ ...Update, step: (...args: Parameters<typeof Update.step>) => Update.step(...args) });
  for (const [id, workflow, amount] of [
    ["hit", Update, 2], ["text", Update, "2"], ["old", legacy, 2], ["wrapped", wrapped, 2],
  ] as const) {
    const worker = createVersionedWorker({ ...options, workflows: [workflow], waitCacheBytes: budget });
    const wait = await worker.start(id, workflow.name, {});
    reads.length = 0;
    const done = await worker.deliverEventAt(id, wait.version, "a", "approval", { amount });
    assert.deepEqual(reads, id === "hit" ? [] : [id]);
    assert.deepEqual(done.result, [id === "text" ? "402" : 42, 1]);
  }
});
