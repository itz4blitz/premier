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

// What ends while a function that was stopped still has to run its `finally`: a race around it, its group, the run.
const hold = `
  const hold = premier.durable.fn("hold", async (ctx) => {
    try { await ctx.step("hold", () => note("hold")); await ctx.sleep("pause", "5s"); }
    finally {
      await ctx.race([ctx.sleep("cooldown", "10s"), ctx.sleep("longer", "1h")]);
      await ctx.step("release", () => note("release"));
    }
  });
  const late = premier.durable.fn("late", async (ctx) => { await ctx.sleep("deadline", "1s"); throw new Error("too late"); });`;
const stopped: Record<string, string> = {
  "a race": `ctx.race([hold(ctx), ctx.sleep("winner", "1s")])`,
  "an any": `ctx.any([hold(ctx), ctx.sleep("winner", "1s")])`,
  "a race inside a race that ends meanwhile": `ctx.race([ctx.race([hold(ctx), ctx.sleep("winner", "1s")]), ctx.sleep("outer", "4s")])`,
  "an any inside an all": `ctx.all([ctx.any([hold(ctx), ctx.sleep("winner", "1s")]), ctx.sleep("other", "4s")])`,
  "a failed any inside a race": `ctx.race([ctx.any([ctx.all([hold(ctx), late(ctx)]), late(ctx)]), ctx.sleep("outer", "1h")])`,
  "a failed all": `ctx.all([hold(ctx), late(ctx)])`,
  "a failed map": `ctx.map([0, 1], (i) => i ? late(ctx) : hold(ctx))`,
};

for (const gated of [false, true, "landed"] as const) {
  for (const [name, group] of Object.entries(stopped)) {
    for (const cancel of [false, true]) {
      test(`a function stopped by ${name} finishes its cleanup${cancel ? " when the run is cancelled meanwhile" : ""} (gated: ${gated})`, async t => {
        const log: string[] = [];
        const { Flow } = await load(`${hold}
          export const Flow = premier.durable({ name: "flow" }, async ctx => {
            try { await ${group}; } catch {}
            await ctx.step("after", () => note("after"));
          });`, { note: (value: string) => log.push(value) });
        const rt = await createTestRuntime({ gated });
        t.after(() => rt.close());
        // A cleanup that waits for longer than the sleep it interrupted must not keep the turn busy.
        const get = rt.storage.get.bind(rt.storage);
        let reads = 0;
        rt.storage.get = (sql, params) => {
          if (++reads > 20_000) throw new Error("the turn spins");
          return get(sql, params);
        };
        const handle = await rt.start(Flow, null);
        await rt.clock.advance("2s");
        if (cancel) await rt.cancel(handle);
        await rt.simulateEviction(handle);
        assert.deepEqual(log, ["hold"]);
        await rt.clock.advance("1m");
        assert.equal(handle.status()?.status, cancel ? "CANCELLED" : "COMPLETED");
        assert.deepEqual(log, cancel ? ["hold", "release"] : ["hold", "release", "after"]);
      });
    }
  }

  for (const kind of ["all", "allSettled", "race", "any", "map", "retry"]) {
    test(`a cancel that stops a call in ctx.${kind} leaves the caller and a parked sibling their cleanup (gated: ${gated})`, async t => {
      const log: string[] = [];
      const started = Promise.withResolvers<void>();
      const branches = kind === "map" ? "[0, 1], (i) => i ? hold(ctx) : busy(ctx)" : "[busy(ctx), hold(ctx)]";
      const { Flow } = await load(`${hold}
        const busy = premier.durable.fn("busy", async (ctx) => {
          try { await ctx.step("slow", ({ signal }) => slow(signal)); }
          finally { await ctx.step("free", () => note("free")); }
        });
        export const Flow = premier.durable({ name: "flow" }, async ctx => {
          await ${kind === "retry" ? `ctx.retry({ maxAttempts: 2 }, () => ctx.allSettled([busy(ctx)]))` : `ctx.${kind}(${branches})`};
        });`, {
        note: (value: string) => log.push(value),
        slow: (signal: AbortSignal) => {
          started.resolve();
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        },
      });
      const rt = await createTestRuntime({ gated });
      t.after(() => rt.close());
      const turn = rt.start(Flow, null, { executionId: "job" });
      await started.promise;
      for (let i = 0; i < 5; i++) await new Promise(setImmediate);
      await rt.cancel({ executionId: "job" });
      const handle = await turn;
      await rt.clock.advance("1m");
      assert.equal(handle.status()?.status, "CANCELLED");
      assert.deepEqual(log.sort(), kind === "retry" ? ["free"] : ["free", "hold", "release"]);
    });
  }
}

test("a cancel that finds a function waiting in the first operation of its finally runs all of that finally", async t => {
  const FINALLY = {
    sleep: `await ctx.sleep("cool", "10s"); await ctx.step("release", () => note("release"));`,
    backoff: `await ctx.step("release", { run: ({ attempt }) => { if (attempt === 1) throw new Error("busy"); note("release"); }, retry: { maxAttempts: 3, backoffMs: 1000 } });`,
  };
  for (const [name, body] of Object.entries(FINALLY)) {
    const log: string[] = [];
    const { Job } = await load(`
      const hold = premier.durable.fn("hold", async (ctx) => {
        try { await ctx.step("hold", () => note("hold")); } finally { ${body} }
      });
      export const fns = [hold];
      export const Job = premier.durable({ name: "job" }, async (ctx) => { await ctx.all([hold(ctx), ctx.sleep("long", "1h")]); });`,
      { note: (value: string) => log.push(value) });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    await rt.start(Job, {}, { executionId: "job" });
    await rt.cancel({ executionId: "job" });
    await rt.clock.advance("1m");
    assert.equal(rt.runtime.getExecutionState("job")?.status, "CANCELLED", name);
    assert.deepEqual(log, ["hold", "release"], name);
  }
});

for (const [how, group] of [["cancel", "all"], ["race", "race"]] as const) {
  test(`a cleanup may call a function that waits, and does not hold up the cleanup of a sibling (${how})`, { timeout: 20_000 }, async t => {
    const log: string[] = [];
    const { Job } = await load(`
      const tidy = premier.durable.fn("tidy", async (ctx, name, ms) => {
        await ctx.step("begin", () => note("begin " + name));
        await ctx.sleep("cool", ms);
        await ctx.step("release", () => note("release " + name));
      });
      const hold = premier.durable.fn("hold", async (ctx, name, ms) => {
        try { await ctx.sleep("inside", "1h"); } finally { await tidy(ctx, name, ms); }
      });
      export const fns = [tidy, hold];
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        await ctx.${group}([hold(ctx, "a", 20000), hold(ctx, "b", 5000), ctx.sleep("first", 10)]);
      });`, { note: (value: string) => log.push(value) });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    await rt.start(Job, {}, { executionId: "job" });
    if (how === "cancel") await rt.cancel({ executionId: "job" });
    else await rt.clock.advance(10);
    await rt.clock.advance("6s");
    assert.deepEqual(log, ["begin a", "begin b", "release b"]);
    await rt.clock.advance("20s");
    assert.deepEqual(log.slice(3), ["release a"]);
    assert.equal(rt.runtime.getExecutionState("job")?.status, how === "cancel" ? "CANCELLED" : "COMPLETED");
  });
}

test("a cancel runs the finally of the block the workflow stands in, also when its checkpoint is in an earlier one", async t => {
  for (const first of ["catch {}", `finally { note("first finally"); }`]) {
    const { rt, handle, values } = await run(t, `
      export const Flow = premier.durable({ name: "two-blocks" }, async ctx => {
        try { await ctx.step("first", () => note("first")); } ${first}
        try { await ctx.all([ctx.sleep("a", "1h"), ctx.sleep("b", "2h")]); }
        finally { await ctx.step("release", () => note("release")); }
      });`);
    await rt.cancel(handle);
    assert.equal(handle.status()?.status, "CANCELLED");
    assert.equal(values().at(-1), "release");
  }
});
