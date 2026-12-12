// SPDX-License-Identifier: MIT OR Apache-2.0
// ctx.step options the runtime honours: retry with a durable backoff, a custom idempotencyKey, and a
// result the codec refuses is a recorded, non-retryable failure instead of a reason to run the body again.

import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

const stepRows = (rt: Awaited<ReturnType<typeof createTestRuntime>>) =>
  rt.storage.all(`SELECT status, attempts, idempotency_key FROM _premier_steps ORDER BY step_key`);

test("a step result the codec refuses fails the step once: no retry, no second run after eviction, catchable as an Error", async () => {
  const T = { calls: 0 };
  const api = { fetch: () => { T.calls++; return new Float64Array(2); } };
  const mod = await load(
    `export const Codec = premier.durable({ name: "rt-codec" }, async (ctx) => {
      try {
        await ctx.step("fetch", { retry: { maxAttempts: 3 }, run: () => api.fetch() });
        return "no error";
      } catch (e) {
        return { isError: e instanceof Error, code: e.code, says: e.message.includes('step "fetch"') };
      }
    });`,
    { api },
  );
  for (const point of [null, "after-step:fetch"]) {
    T.calls = 0;
    const rt = await createTestRuntime();
    if (point) rt.setCrashHook(point, crash);
    const h = await rt.start(mod.Codec, {});
    await rt.simulateEviction(h);
    assert.deepEqual(h.status()?.result, { isError: true, code: "PREMIER_E_CDE_UNSUPPORTED_TYPE", says: true }, `crash at ${point}`);
    assert.equal(T.calls, 1, "the body ran once: its side effect already happened");
    assert.equal(stepRows(rt)[0].status, "FAILED");
    rt.close();
  }
});

test("F14: retry.backoffMs is a durable wait: attempts are counted in storage and the next one is woken by the alarm, across evictions", async () => {
  const seen: Array<[number, number]> = [];
  let now = () => 0;
  const api = {
    flaky(attempt: number) {
      seen.push([attempt, now()]);
      if (attempt < 3) throw new Error("503 #" + attempt);
      return "ok";
    },
  };
  const mod = await load(
    `export const Flaky = premier.durable({ name: "rt-retry" }, async (ctx) => {
      return await ctx.step("flaky", { retry: { maxAttempts: 3, backoffMs: 60000 }, run: ({ attempt }) => api.flaky(attempt) });
    });
    export const Hopeless = premier.durable({ name: "rt-retry-exhausted" }, async (ctx) => {
      return await ctx.step("flaky", { retry: { maxAttempts: 2, backoffMs: 1000 }, run: ({ attempt }) => api.flaky(attempt) });
    });`,
    { api },
  );

  const rt = await createTestRuntime();
  const t0 = rt.clock.now();
  now = () => rt.clock.now() - t0;
  const h = await rt.start(mod.Flaky, {});
  assert.deepEqual(seen, [[1, 0]]);
  assert.deepEqual([h.status()?.status, h.status()?.waitKind, h.status()?.wakeAtMs], ["RUNNING", "Retry", t0 + 60_000]);
  assert.equal(rt.storage.alarmAtMs, t0 + 60_000, "woken through the alarm, like a sleep");
  assert.deepEqual(stepRows(rt).map((r) => [r.status, r.attempts]), [["RUNNING", 1]]);

  await rt.simulateEviction(h);
  await rt.runtime.driveTurn(h.executionId); // an early wake does not run the attempt
  await rt.clock.advance("59s");
  assert.equal(seen.length, 1);
  rt.setCrashHook("after-wake:flaky", crash); // dies right after the wait ended
  await assert.rejects(() => rt.clock.advance("1s"), isCrash);
  assert.equal(seen.length, 1);
  await rt.simulateEviction(h);
  assert.deepEqual(seen, [[1, 0], [2, 60_000]]);
  assert.equal(h.status()?.wakeAtMs, t0 + 120_000);

  await rt.simulateEviction(h);
  await rt.clock.advance("1m");
  assert.deepEqual(seen, [[1, 0], [2, 60_000], [3, 120_000]]);
  assert.equal(h.status()?.result, "ok");
  assert.deepEqual(stepRows(rt).map((r) => [r.status, r.attempts]), [["COMPLETED", 3]]);
  rt.close();

  seen.length = 0;
  const rt2 = await createTestRuntime();
  const start2 = rt2.clock.now();
  now = () => rt2.clock.now() - start2;
  const h2 = await rt2.start(mod.Hopeless, {});
  await rt2.clock.advance("1s");
  assert.deepEqual(seen, [[1, 0], [2, 1000]]);
  assert.equal(h2.status()?.status, "FAILED");
  assert.equal(h2.status()?.error?.message, "503 #2");
  rt2.close();
});

test("F14: without backoffMs retries are immediate, and the attempt count still survives an eviction", async () => {
  const seen: number[] = [];
  const api = {
    flaky(attempt: number) {
      seen.push(attempt);
      if (seen.length === 1) throw new Error("first attempt fails");
      if (seen.length === 2) crash(); // the process dies inside the second attempt
      return "ok";
    },
  };
  const mod = await load(
    `export const Flaky = premier.durable({ name: "rt-retry-now" }, async (ctx) => {
      return await ctx.step("flaky", { retry: { maxAttempts: 3 }, run: ({ attempt }) => api.flaky(attempt) });
    });`,
    { api },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Flaky, {});
  assert.deepEqual(seen, [1, 2]);
  await rt.simulateEviction(h);
  assert.deepEqual(seen, [1, 2, 2], "the interrupted attempt is attempt 2 again, not attempt 1");
  assert.equal(h.status()?.result, "ok");
  assert.equal(rt.storage.alarmAtMs, null);
  rt.close();
});

test("F14: retry.backoffMs inside ctx.all parks durably via child fiber and succeeds after clock advance", async () => {
  const T = { calls: 0, bCalls: 0 };
  const mod = await load(
    `export const Fan = premier.durable({ name: "rt-retry-branch" }, async (ctx) => {
      return await ctx.all([
        ctx.step("a", {
          retry: { maxAttempts: 2, backoffMs: 1000 },
          run: () => {
            T.calls++;
            if (T.calls === 1) throw new Error("transient");
            return 1;
          },
        }),
        ctx.step("b", () => { T.bCalls++; return 2; }),
      ]);
    });`,
    { T },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Fan, {});
  assert.equal(h.status()?.status, "RUNNING");
  assert.equal(h.status()?.waitKind, "Join");
  assert.equal(T.calls, 1);
  assert.equal(T.bCalls, 1);
  await rt.simulateEviction(h);
  await rt.clock.advance(1000);
  assert.equal(h.status()?.status, "COMPLETED");
  assert.deepEqual(h.status()?.result, [1, 2]);
  assert.equal(T.calls, 2);
  assert.equal(T.bCalls, 1, "completed sibling never re-runs after retry wake");
  rt.close();
});

test("recovery reuses the first provider key even when configuration changed while the process was down", async (t) => {
  const calls: string[] = [];
  let prefix = "before";
  const { Pay } = await load(
    `export const Pay = premier.durable({ name: "persist-key" }, async (ctx, req) => {
      return await ctx.step("charge", {
        idempotencyKey: providerPrefix() + req.id,
        run: ({ idempotencyKey }) => charge(idempotencyKey),
      });
    });`,
    { providerPrefix: () => prefix, charge: (key: string) => { calls.push(key); return key; } },
  );
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  rt.setCrashHook("after-run:charge", crash);
  const h = await rt.start(Pay, { id: 42 });
  assert.equal(stepRows(rt)[0].idempotency_key, "before42");
  prefix = "after";
  await rt.simulateEviction(h);
  assert.deepEqual(calls, ["before42", "before42"]);
  assert.equal(h.status()?.result, "before42");
  assert.equal(stepRows(rt)[0].idempotency_key, "before42");
});

test("F14: a custom idempotencyKey is the key the step body gets and the one stored", async () => {
  const mod = await load(
    `export const Keys = premier.durable({ name: "rt-idem" }, async (ctx, req) => {
      const custom = await ctx.step("pay", { idempotencyKey: "order-" + req.id, run: ({ idempotencyKey }) => idempotencyKey });
      const derived = await ctx.step("ship", ({ idempotencyKey }) => idempotencyKey);
      return { custom, derived };
    });`,
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Keys, { id: 42 });
  const res = h.status()?.result as { custom: string; derived: string };
  assert.equal(res.custom, "order-42");
  assert.match(res.derived, /^idem:.+:ship$/);
  assert.deepEqual(stepRows(rt).map((r) => r.idempotency_key).sort(), [res.derived, "order-42"].sort());
  rt.close();
});
