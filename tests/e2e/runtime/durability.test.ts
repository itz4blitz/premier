// SPDX-License-Identifier: MIT OR Apache-2.0
// What a workflow resumes with is durable: a crash or eviction at any transaction boundary leaves it able
// to continue with the same event payload, mutate result, step error and deterministic ids.

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { premier } from "../../../packages/core/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load, STORED } from "./helpers.ts";

test("F1: an event payload survives a crash anywhere between the waitEvent resume and the next checkpoint", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Refund = premier.durable({ name: "rt-f1" }, async (ctx) => {
      const hold = await ctx.step("hold", () => { log.push("HOLD"); return { id: "h1" }; });
      const d = await ctx.waitEvent("await-mgr", "approval", { timeout: "7d" });
      const c = await ctx.step("capture", { run: () => { log.push("CAPTURE"); return { ok: d.approved }; }, compensate: () => { log.push("RELEASE-HOLD"); } });
      return { approved: d.approved, captured: c.ok, hold: hold.id };
    });`,
    { log },
  );
  for (const point of ["after-wake:await-mgr", "before-step:capture", "after-step:capture"]) {
    log.length = 0;
    const rt = await createTestRuntime({ gated: STORED }); // the last crash point is about a stored receipt
    const h = await rt.start(mod.Refund, {});
    rt.setCrashHook(point, crash);
    await rt.deliverEvent(h, "approval", { approved: true });
    assert.equal(h.status()?.status, "RUNNING", `${point}: the crash hook fired`);
    await rt.simulateEviction(h);
    assert.deepEqual(h.status()?.error, undefined, point);
    assert.deepEqual(h.status()?.result, { approved: true, captured: true, hold: "h1" }, point);
    assert.deepEqual(log, ["HOLD", "CAPTURE"], point);
    assert.deepEqual(rt.storage.all(`SELECT consumed FROM _premier_events`).map((r) => r.consumed), [1], point);
    rt.close();
  }
});

test("F1: an event that was already buffered when the wait started is consumed together with the checkpoint", async () => {
  const mod = await load(
    `export const Early = premier.durable({ name: "rt-f1-early" }, async (ctx) => {
      await ctx.sleep("nap", "1h");
      const d = await ctx.waitEvent("w", "go");
      const x = await ctx.step("x", () => d.n + 1);
      return x;
    });`,
  );
  // Crash right after the sleep ended, and right after the event was taken.
  for (const point of ["after-wake:nap", "after-wake:w"]) {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.Early, {});
    assert.equal(await rt.deliverEvent(h, "go", { n: 41 }), false, "nobody waits for it yet");
    rt.setCrashHook(point, crash);
    await assert.rejects(() => rt.clock.advance("1h"), isCrash);
    await rt.simulateEviction(h);
    assert.equal(h.status()?.status, "COMPLETED", point);
    assert.equal(h.status()?.result, 42, point);
    rt.close();
  }
});

test("F1: a caught waitEvent timeout survives eviction and does not swallow a later event of the same name", async () => {
  const hooks: { deliver?: () => void } = {};
  const mod = await load(
    `export const Twice = premier.durable({ name: "rt-timeout" }, async (ctx) => {
      let first = "none";
      try {
        const a = await ctx.waitEvent("w1", "go", { timeout: "1h" });
        first = a.v;
      } catch (e) {
        first = "timeout:" + e.code;
      }
      await ctx.step("between", () => hooks.deliver());
      const b = await ctx.waitEvent("w2", "go");
      return { first, second: b.v };
    });`,
    { hooks },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Twice, {});
  hooks.deliver = () => void rt.runtime.deliverEvent(h.executionId, "go", { v: "late" });
  rt.setCrashHook("before-step:between", crash);
  await assert.rejects(() => rt.clock.advance("1h"), isCrash);
  await rt.simulateEviction(h);
  assert.deepEqual(h.status()?.result, { first: "timeout:PREMIER_E_WAIT_TIMEOUT", second: "late" });
  rt.close();
});

test("F1: a mutate is applied once and its result is kept, whatever happens after it", async () => {
  const repo = {
    bump(storage: { run(sql: string): void; get(sql: string): { n: number } }) {
      storage.run("UPDATE counter SET n = n + 1");
      return storage.get("SELECT n FROM counter").n;
    },
  };
  const mod = await load(
    `export const Bump = premier.durable({ name: "rt-mutate" }, async (ctx) => {
      const n = await ctx.mutate("bump", repo.bump);
      const x = await ctx.step("x", () => n * 10);
      return { n, x };
    });`,
    { repo },
  );
  const rt = await createTestRuntime();
  rt.storage.exec("CREATE TABLE counter (n INTEGER NOT NULL); INSERT INTO counter VALUES (0)");
  rt.setCrashHook("after-mutate:bump", crash);
  const h = await rt.start(mod.Bump, {});
  assert.equal(h.status()?.status, "RUNNING", "the crash hook fired");
  await rt.simulateEviction(h);
  assert.deepEqual(h.status()?.result, { n: 1, x: 10 });
  assert.equal(rt.storage.get("SELECT n FROM counter")?.n, 1);
  rt.close();
});

test("a step that failed for good is recorded: after an eviction the workflow sees the same error and the body does not run again", async () => {
  const T = { calls: 0 };
  const mod = await load(
    `export const Caught = premier.durable({ name: "rt-failed-caught" }, async (ctx) => {
      let seen = "none";
      try {
        await ctx.step("charge", () => { T.calls++; throw new Error("card declined #" + T.calls); });
      } catch (e) {
        seen = e.message;
      }
      return { seen };
    });
    export const Uncaught = premier.durable({ name: "rt-failed-uncaught" }, async (ctx) => {
      await ctx.step("charge", () => { T.calls++; throw new Error("card declined #" + T.calls); });
    });`,
    { T },
  );

  const rt = await createTestRuntime({ gated: STORED }); // no second run only once the failure is stored
  rt.setCrashHook("after-step:charge", crash);
  const h = await rt.start(mod.Caught, {});
  assert.equal(h.status()?.status, "RUNNING", "the crash hook fired");
  await rt.simulateEviction(h);
  assert.deepEqual(h.status()?.result, { seen: "card declined #1" });
  assert.equal(T.calls, 1);
  rt.close();

  T.calls = 0;
  const rt2 = await createTestRuntime({ gated: STORED }); // the same
  rt2.setCrashHook("after-step:charge", crash);
  const h2 = await rt2.start(mod.Uncaught, {});
  await rt2.simulateEviction(h2);
  assert.equal(h2.status()?.status, "FAILED");
  assert.equal(h2.status()?.error?.message, "card declined #1");
  assert.equal(T.calls, 1);
  rt2.close();
});

test("F8: overlapping driveTurn calls for one execution run a step once", async () => {
  const log: string[] = [];
  const api = {
    async capture(approved: boolean) {
      log.push("CAPTURE-start");
      await delay(30);
      log.push("CAPTURE-end");
      return approved;
    },
  };
  const mod = await load(
    `export const Slow = premier.durable({ name: "rt-f8" }, async (ctx) => {
      const d = await ctx.waitEvent("await-mgr", "approval");
      const ok = await ctx.step("capture", () => api.capture(d.approved));
      return { ok };
    });`,
    { api, log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Slow, {});
  rt.runtime.deliverEvent(h.executionId, "approval", { approved: true });
  const first = rt.runtime.driveTurn(h.executionId);
  await delay(5); // the capture step is now waiting on its I/O
  const [a, b] = await Promise.all([first, rt.runtime.driveTurn(h.executionId), rt.runtime.driveTurn(h.executionId)]);
  assert.deepEqual(log, ["CAPTURE-start", "CAPTURE-end"]);
  assert.equal(a?.status, "COMPLETED");
  assert.deepEqual(b?.result, { ok: true });
  assert.deepEqual(h.status()?.result, { ok: true });
  rt.close();

  // A turn that dies does not block the ones queued behind it.
  log.length = 0;
  const rt2 = await createTestRuntime();
  const h2 = await rt2.start(mod.Slow, {});
  rt2.runtime.deliverEvent(h2.executionId, "approval", { approved: true });
  rt2.setCrashHook("after-step:capture", crash);
  const dying = rt2.runtime.driveTurn(h2.executionId);
  const next = rt2.runtime.driveTurn(h2.executionId);
  await assert.rejects(dying, isCrash);
  assert.equal((await next)?.status, "COMPLETED");
  assert.deepEqual(log, ["CAPTURE-start", "CAPTURE-end"]);
  rt2.close();
});

test("M2: ctx.uuid() never repeats, on the catch path and across continueAsNew, with or without an eviction", async () => {
  const mod = await load(
    `export const Ids = premier.durable({ name: "rt-uuid" }, async (ctx) => {
      let id1 = "", id2 = "";
      try {
        id1 = ctx.uuid();
        await ctx.step("fail", () => { throw new Error("x"); });
      } catch (e) {
        id2 = ctx.uuid();
      }
      await ctx.step("mid", () => 1);
      const id3 = ctx.uuid();
      return { id1, id2, id3 };
    });
    export const Gens = premier.durable({ name: "rt-uuid-gens" }, async (ctx, req) => {
      const id = ctx.uuid();
      if (req.ids.length < 2) await ctx.continueAsNew({ ids: [...req.ids, id] });
      return [...req.ids, id];
    });`,
  );
  const runs: Record<string, string>[] = [];
  for (const point of [null, "after-step:fail", "before-step:mid", "after-step:mid"]) {
    const rt = await createTestRuntime();
    if (point) rt.setCrashHook(point, crash);
    const h = await rt.start(mod.Ids, {}, { executionId: "same-id" });
    await rt.simulateEviction(h);
    const ids = h.status()?.result as Record<string, string>;
    assert.equal(new Set(Object.values(ids)).size, 3, `${point}: ${JSON.stringify(ids)}`);
    runs.push(ids);
    rt.close();
  }
  for (const r of runs) assert.deepEqual(r, runs[0], "an eviction does not change the ids");

  const rt = await createTestRuntime();
  const h = await rt.start(mod.Gens, { ids: [] });
  const ids = h.status()?.result as string[];
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, JSON.stringify(ids));
  rt.close();
});

test("M2: a loop iteration after a caught step failure is a new step, not the failed one again", async () => {
  const log: number[] = [];
  const mod = await load(
    `export const Loop = premier.durable({ name: "rt-loop" }, async (ctx) => {
      const out = [];
      for (let i = 0; i < 3; i++) {
        try {
          out.push(await ctx.step("s", () => { log.push(i); if (i === 1) throw new Error("odd"); return i; }));
        } catch (e) {
          out.push("caught:" + e.message);
        }
      }
      return out;
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Loop, {});
  assert.deepEqual(h.status()?.result, [0, "caught:odd", 2]);
  assert.deepEqual(log, [0, 1, 2]);
  rt.close();
});

test("M3: an error caught after a step failure is an Error, and the registered class when one was thrown, before and after an eviction", async () => {
  const Declined = premier.error("DeclinedError", "E_DECLINED");
  const mod = await load(
    `const describe = (e) => ({
      isError: e instanceof Error,
      isDeclined: e instanceof Declined,
      name: e.name,
      message: e.message,
      code: e.code,
      cause: e.cause?.message,
      stack: typeof e.stack,
    });
    export const Pay = premier.durable({ name: "rt-m3" }, async (ctx, req) => {
      try {
        await ctx.step("pay", () => {
          if (req.declined) throw new Declined("no funds", { cause: new Error("bank said no") });
          throw Object.assign(new TypeError("bad input"), { code: "E_BAD" });
        });
      } catch (e) {
        const first = describe(e);
        await ctx.step("after", () => 1);
        return { first, second: describe(e) };
      }
    });`,
    { Declined },
  );
  const declined = { isError: true, isDeclined: true, name: "DeclinedError", message: "no funds", code: "E_DECLINED", cause: "bank said no", stack: "string" };
  const typeErr = { isError: true, isDeclined: false, name: "TypeError", message: "bad input", code: "E_BAD", cause: undefined, stack: "string" };
  for (const point of [null, "after-step:pay", "before-step:after", "after-step:after"]) {
    for (const [input, want] of [[{ declined: true }, declined], [{ declined: false }, typeErr]] as const) {
      const rt = await createTestRuntime();
      if (point) rt.setCrashHook(point, crash);
      const h = await rt.start(mod.Pay, input);
      await rt.simulateEviction(h);
      assert.deepEqual(h.status()?.result, { first: want, second: want }, `crash at ${point}`);
      rt.close();
    }
  }
});

test("premier.error(name) without a code registers one class per name", () => {
  const A = premier.error("RtOnlyNameA");
  const B = premier.error("RtOnlyNameB");
  assert.notEqual(A, B);
  assert.equal(new A("x").code, "RtOnlyNameA");
  assert.equal(premier.error("RtOnlyNameA"), A);
});
