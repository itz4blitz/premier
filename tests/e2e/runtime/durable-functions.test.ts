// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./helpers.ts";
import { compileSource } from "../compiler/harness.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { premier, type DurableContext, type DurablePromise } from "../../../packages/core/src/index.ts";

const increment = premier.durable.fn("increment", async (_ctx, n: number) => n + 1);
function typed(ctx: DurableContext): DurablePromise<number> { return increment(ctx, 4); }
void typed;

test("the public build registry lists roots and keeps helpers private", async () => {
  const { envelope } = await compileSource(`
    export const helper = premier.durable.fn("helper", async (ctx, n) => n + 2);
    export const Flow = premier.durable({name:"root"}, async (ctx, n) => await helper(ctx, n));`);
  assert.equal(envelope.ok, true);
  const { functions } = envelope.data as { functions: { durable_name: string }[] };
  assert.deepEqual(functions.map(fn => fn.durable_name), ["root"]);
});

test("nested durable calls restore locals, arguments and distinct provider keys after restart", async t => {
  const keys: string[] = [];
  const { Flow } = await load(`
    const leaf = premier.durable.fn("leaf", async (ctx, a, b) => {
      const n = await ctx.step("effect", ({ idempotencyKey }) => effect(idempotencyKey, a));
      await ctx.sleep("delay", "1s");
      return n + b;
    });
    const middle = premier.durable.fn("middle", async (ctx, x) => {
      const sum = await leaf(ctx, x, 3);
      return sum + x;
    });
    export const Flow = premier.durable({ name: "nested" }, async (ctx, input) => {
      let total = input;
      for (let i = 0; i < 2; i++) total += await middle(ctx, i + 1);
      return total;
    });`, {effect(key: string, v: number) { keys.push(key); return v; }});
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const run = await rt.start(Flow, 10);
  for (let i = 0; i < 2; i++) {
    await rt.simulateEviction(run);
    await rt.clock.advance("1s");
  }
  assert.equal(await run.result(), 22);
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, 2);
});

test("an exception crosses resumed calls and both suspending finally blocks", async t => {
  const { Flow } = await load(`
    const leaf = premier.durable.fn("leaf", async ctx => {
      const msg = await ctx.waitEvent("reject");
      throw new Error(msg);
    });
    const middle = premier.durable.fn("middle", async ctx => {
      try { return await leaf(ctx); } finally { await ctx.sleep("cleanup", "1s"); }
    });
    export const Flow = premier.durable({ name: "caught" }, async (ctx, value) => {
      try { return await middle(ctx); } catch (err) { return value + err.message; }
      finally { await ctx.sleep("finish", "1s"); }
    });`);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const run = await rt.start(Flow, "caught ");
  await rt.simulateEviction(run);
  await rt.deliverEvent(run, "reject", "declined");
  for (let i = 0; i < 2; i++) {
    await rt.simulateEviction(run);
    await rt.clock.advance("1s");
  }
  assert.equal(await run.result(), "caught declined");
});

test("recursive calls hit the 64-frame bound and unwind into the caller", async t => {
  const { Flow } = await load(`
    const deep = premier.durable.fn("deep", async (ctx, n) => {
      if (n === 0) return 1;
      return await deep(ctx, n - 1);
    });
    export const Flow = premier.durable({ name: "depth" }, async (ctx, n) => {
      try { return await deep(ctx, n); } catch (e) { return e.code; }
    });`);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  assert.equal(await (await rt.start(Flow, 62)).result(), 1);
  assert.equal(await (await rt.start(Flow, 63)).result(), "PREMIER_E_STACK_DEPTH");
});

test("cancellation runs nested cleanup before parent cleanup and rolls back identical labels in LIFO order", async t => {
  const log: string[] = [];
  const { Flow } = await load(`
    const child = premier.durable.fn("child", async (ctx, id) => {
      try {
        await ctx.step("reserve", { run: () => id, compensate: r => note("release child " + r) });
        await ctx.waitEvent("blocked");
      } finally {
        await ctx.sleep("cleanup", "1s");
        await ctx.step("clean", () => note("child"));
      }
    });
    export const Flow = premier.durable({ name: "cancel-stack" }, async (ctx, id) => {
      try {
        await ctx.step("reserve", { run: () => id, compensate: r => note("release parent " + r) });
        await child(ctx, id + 1);
      } catch { await ctx.step("caught", () => note("wrong")); }
      finally { await ctx.step("clean", () => note("parent")); }
    });`, { note: (s: string) => log.push(s) });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const run = await rt.start(Flow, 7);
  await rt.simulateEviction(run);
  await rt.cancel(run);
  await rt.simulateEviction(run);
  await rt.clock.advance("1s");
  assert.equal(run.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["child", "parent", "release child 8", "release parent 7"]);
});

test("pinned helper revisions, aliases and default parameters survive eviction", async t => {
  const source = (wait: string) => `
    export const Flow = premier.durable({ name: "affinity" }, async (ctx, state) => {
      const next = await advance(ctx, state);
      return [next === state, state.n];
    });
    const advance = premier.durable.fn("advance", async (ctx, state, n = 2) => {
      await ctx.waitEvent("${wait}");
      state.n += n;
      return state;
    });`;
  const a = await load(source("old"));
  const b = await load(source("new"));
  assert.notEqual(a.Flow.replayPlanHash, b.Flow.replayPlanHash);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const old = await rt.start(a.Flow, {n: 1});
  const current = await rt.start(b.Flow, {n: 2});
  await rt.simulateEviction(old);
  await rt.deliverEvent(old, "old", true);
  await rt.deliverEvent(current, "new", true);
  assert.deepEqual(await old.result(), [true, 3]);
  assert.deepEqual(await current.result(), [true, 4]);
});

test("parallel durable calls independently resume their own checkpoint and exception handlers", async t => {
  const events: string[] = [];
  const { Flow } = await load(`
    const doWork = premier.durable.fn("work", async (ctx, n) => {
      const v = await ctx.step("begin", () => record(n));
      await ctx.sleep("backoff", n * 1000);
      if (n === 2) throw new Error("branch");
      return v;
    });
    const wrap = premier.durable.fn("wrap", async (ctx, n) => {
      try { return await doWork(ctx, n); }
      catch (e) { return e.message; }
      finally { await ctx.step("done", () => record(-n)); }
    });
    export const Flow = premier.durable({name:"parallel-stack"}, async ctx => {
      return await ctx.all([wrap(ctx, 1), wrap(ctx, 2)]);
    });`, { record: (n: number) => { events.push(String(n)); return n; } });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const run = await rt.start(Flow, null);
  for (let i = 0; i < 2; i++) {
    await rt.simulateEviction(run);
    await rt.clock.advance("1s");
  }
  assert.deepEqual(await run.result(), [1, "branch"]);
  assert.deepEqual(events.sort(), ["-1","-2","1","2"]);
});

test("a branch resume charges each operation once and stops before a step over the execution limit", async t => {
  const seen: number[] = [];
  const { Flow } = await load(`
    const child = premier.durable.fn("child", async ctx => {
      await ctx.sleep("pause", "1s");
      await ctx.step("allowed", () => effect(1));
      await ctx.step("over", () => effect(2));
    });
    export const Flow = premier.durable({name:"bound"}, async ctx => {
      try { await ctx.all([child(ctx)]); } catch (e) { return e.code; }
    });`, { effect: (n: number) => seen.push(n) });
  const rt = await createTestRuntime({maxExecutionSteps: 3});
  t.after(() => rt.close());
  const run = await rt.start(Flow, null);
  await rt.simulateEviction(run);
  await rt.clock.advance("1s");
  assert.equal(await run.result(), "PREMIER_E_CIRCUIT_BREAKER_MAX_STEPS");
  assert.deepEqual(seen, [1]);
});

test("a pending return from a parallel helper passes through both enclosing finally blocks", async t => {
  const seen: string[] = [];
  const { Flow } = await load(`
    const child = premier.durable.fn("child", async ctx => {
      try {
        try { await ctx.sleep("pause", "1s"); return 3; }
        finally { await ctx.step("inside", () => note("inside")); }
      } finally { await ctx.step("outside", () => note("outside")); }
    });
    export const Flow = premier.durable({name:"nested-finally"}, async ctx => await ctx.all([child(ctx)]));`,
    { note: (s: string) => seen.push(s) });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const run = await rt.start(Flow, null);
  await rt.simulateEviction(run);
  await rt.clock.advance("1s");
  assert.deepEqual(await run.result(), [3]);
  assert.deepEqual(seen, ["inside", "outside"]);
});
