// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

async function run(t: test.TestContext, source: string) {
  const records: { value: string; key: string }[] = [];
  const { Flow } = await load(source, {
    note(value: string, key: string) { records.push({ value, key }); return value; },
  });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const handle = await rt.start(Flow, null);
  const values = () => records.map(r => r.value);
  async function restart(ms = 0) {
    await rt.simulateEviction(handle);
    if (ms) await rt.clock.advance(ms);
  }
  return { rt, handle, values, records, restart };
}

const child = `
  const child = premier.durable.fn("child", async (ctx, n) => {
    try {
      await ctx.step("start", ({ idempotencyKey }) => note("start-" + n, idempotencyKey));
      await ctx.sleep("pause", "30s");
      await ctx.step("late", ({ idempotencyKey }) => note("late-" + n, idempotencyKey));
    } catch {
      await ctx.step("caught", ({ idempotencyKey }) => note("caught-" + n, idempotencyKey));
    } finally {
      await ctx.step("finish", ({ idempotencyKey }) => note("finish-" + n, idempotencyKey));
    }
  });
`;

test("cancelling the parent handle unwinds every parked child exactly once before the parent", async t => {
  const { rt, handle, values, records, restart } = await run(t, child + `
    export const Flow = premier.durable({ name: "cancel-branches" }, async ctx => {
      try { return await ctx.all([child(ctx, 1), child(ctx, 2)]); }
      finally { await ctx.step("finish", ({ idempotencyKey }) => note("parent", idempotencyKey)); }
    });`);
  assert.deepEqual(values().sort(), ["start-1", "start-2"]);
  await restart();
  await rt.cancel(handle);
  await restart(31_000);
  assert.equal(handle.status()?.status, "CANCELLED");
  assert.deepEqual(values().slice(2, -1).sort(), ["finish-1", "finish-2"]);
  assert.equal(values().at(-1), "parent");
  assert.equal(new Set(records.map(r => r.key)).size, 5, "shared labels have distinct effect keys");
});

test("a cancelled branch can receive its final cleanup event after eviction", async t => {
  const { rt, handle, values, restart } = await run(t, `
    const child = premier.durable.fn("child", async (ctx) => {
      try { await ctx.waitEvent("block", "go"); }
      finally {
        const message = await ctx.waitEvent("finish", "cleanup");
        await ctx.step("record", ({ idempotencyKey }) => note(message, idempotencyKey));
      }
    });
    export const Flow = premier.durable({ name: "cancel-event" }, async ctx => {
      await ctx.all([child(ctx)]);
    });`);
  await rt.cancel(handle);
  assert.equal(handle.status()?.status, "RUNNING");
  await restart();
  await rt.deliverEvent(handle, "cleanup", "finished");
  assert.equal(handle.status()?.status, "CANCELLED");
  assert.deepEqual(values(), ["finished"]);
});

test("a race winner releases the parked loser without reviving it on the old alarm", async t => {
  const { handle, values, restart } = await run(t, child + `
    export const Flow = premier.durable({ name: "race-cleanup" }, async ctx => {
      await ctx.race([child(ctx, 1), ctx.sleep("winner", "1s")]);
      return "won";
    });`);
  assert.deepEqual(values(), ["start-1"]);
  await restart(1000);
  await restart(30_000);
  assert.equal(await handle.result(), "won");
  assert.deepEqual(values(), ["start-1", "finish-1"]);
});

test("a rejected all branch keeps its original error and unwinds the unfinished sibling", async t => {
  const { handle, values, restart } = await run(t, `
    const child = premier.durable.fn("child", async (ctx, n) => {
      try {
        await ctx.step("start", ({ idempotencyKey }) => note("start-" + n, idempotencyKey));
        await ctx.sleep("pause", n === 1 ? "1s" : "4s");
        if (n === 1) throw new Error("rejected-" + n);
        return n;
      } finally {
        await ctx.step("finish", ({ idempotencyKey }) => note("finish-" + n, idempotencyKey));
      }
    });
    export const Flow = premier.durable({ name: "rejected-branches" }, async ctx => {
      try { return await ctx.all([child(ctx, 1), child(ctx, 2)]); }
      catch (error) { return error.message; }
      finally { await ctx.step("finish", ({ idempotencyKey }) => note("parent", idempotencyKey)); }
    });`);
  assert.deepEqual(values().sort(), ["start-1", "start-2"]);
  await restart(1000);
  await restart(4000);
  assert.equal(await handle.result(), "rejected-1");
  assert.deepEqual(values().slice(2, -1).sort(), ["finish-1", "finish-2"]);
  assert.equal(values().at(-1), "parent");
});

test("a first-operation wait and a second wait inside nested cleanup both survive eviction", async t => {
  const { rt, handle, values, restart } = await run(t, `
    const leaf = premier.durable.fn("leaf", async (ctx, id) => {
      try { await ctx.sleep("blocked", "30s"); }
      finally {
        await ctx.sleep("cleanup", "1s");
        await ctx.step("finish", ({ idempotencyKey }) => note("leaf-" + id, idempotencyKey));
      }
    });
    const wrap = premier.durable.fn("wrap", async (ctx, id) => {
      try { return await leaf(ctx, id); }
      finally { await ctx.step("finish", ({ idempotencyKey }) => note("wrap-" + id, idempotencyKey)); }
    });
    export const Flow = premier.durable({ name: "nested-cleanup" }, async ctx => {
      try { await ctx.all([wrap(ctx, 1), wrap(ctx, 2)]); }
      finally { await ctx.step("finish", ({ idempotencyKey }) => note("parent", idempotencyKey)); }
    });`);
  await restart();
  await rt.cancel(handle);
  assert.deepEqual(values(), [], "parent waits for suspending finalizers");
  await restart(1000);
  await restart(1000);
  await restart(30_000);
  assert.equal(handle.status()?.status, "CANCELLED");
  const log = values();
  assert.deepEqual(log.slice(0, -1).sort(), ["leaf-1", "leaf-2", "wrap-1", "wrap-2"]);
  assert.equal(log.at(-1), "parent");
  for (const n of [1, 2]) assert.ok(log.indexOf("leaf-" + n) < log.indexOf("wrap-" + n));
});
