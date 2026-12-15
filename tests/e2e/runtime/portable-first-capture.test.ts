// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { decode, encode, PROFILES } from "../../../packages/cde/src/index.ts";
import type { DurableStepContext } from "../../../packages/core/src/index.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../../../packages/runtime/src/transition-driver.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

function request(shared = false) {
  const data = { n: 41 };
  const bytes = new Uint8Array(4097);
  bytes[4096] = 1;
  return { data, copy: shared ? data : { ...data }, bytes };
}

async function fixture(t: TestContext, effect: (s: DurableStepContext, input: ReturnType<typeof request>) => unknown) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Job, Retried } = await load(`
    export const Job = premier.durable({ name: "first" }, async (ctx, input) => {
      return await ctx.step("send", s => effect(s, input));
    });
    export const Retried = premier.durable({ name: "first-retry" }, async (ctx, input) => {
      return await ctx.step("send", {
        run: s => effect(s, input), retry: { maxAttempts: 2, backoffMs: 50 }
      });
    });
  `, { effect });
  assert.equal(Job.isOriginalStep?.(Job.step), true);
  assert.equal(Retried.isOriginalStep?.(Retried.step), true);
  return { store, Job, Retried };
}

for (const mode of ["original", "older proof", "no descriptor", "wrapped"] as const) {
  test(`portable ${mode} first step recovers the pre-reducer input and original key`, async t => {
    const calls: { key: string; attempt: number; shared: boolean }[] = [];
    const { store, Job } = await fixture(t, (s, input) => {
      calls.push({ key: s.idempotencyKey, attempt: s.attempt, shared: input.data === input.copy });
      return input.data.n + input.bytes[4096];
    });
    const wrapped: typeof Job = {
      ...Job,
      step(frame, ...rest) {
        // This legal reducer edit must run exactly once on recovery, even
        // though the first owner already ran it before committing the intent.
        if (frame.$pc === 0) (frame.s[Job.inputSlot!] as ReturnType<typeof request>).data.n++;
        return Job.step(frame, ...rest);
      },
    };
    assert.equal(Job.isOriginalStep?.(wrapped.step), false);
    const older = { ...Job, isOriginalStep: undefined };
    const disabled = { ...Job, firstStep: undefined };
    const [workflow, recovery] = {
      original: [Job, older],
      "older proof": [older, Job],
      "no descriptor": [disabled, Job],
      wrapped: [wrapped, wrapped],
    }[mode];
    let key: string | undefined;
    const first = createTransitionWorker({
      workflows: [workflow], now: () => 100, recoveryMs: 10,
      store: { ...store, async commit(change) {
        const row = await store.commit(change);
        if (change.create && change.intent) {
          key = change.intent;
          crash();
        }
        return row;
      } },
    });
    const shared = mode === "original";
    const input = request(shared);
    await assert.rejects(first.start("job", Job.name, input), isCrash);
    assert.ok(key);
    assert.deepEqual(calls, []);
    assert.equal(input.data.n, 41);
    assert.equal((await store.step("job", key))?.result, null);
    input.data.n = 0;
    input.bytes[4096] = 0;

    const cold = createTransitionWorker({ store, workflows: [recovery], now: () => 110 });
    const [wake] = await store.due(110);
    const done = await cold.alarm(wake);
    assert.equal(done.phase, "completed");
    assert.equal(done.count, 1);
    assert.equal(done.result, mode === "wrapped" ? 43 : 42);
    assert.deepEqual(calls, [{ key, attempt: 2, shared }]);
    assert.equal(decode((await store.step("job", key))!.result!, "STORAGE_LOCAL"), done.result);
    assert.deepEqual(await cold.inspect("job"), done);
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
  });
}

test("a first provider mutating a binary capture fails without changing the caller's input", async t => {
  const { Job, store } = await fixture(t, (_s, input) => ++input.bytes[4096]);
  const worker = createTransitionWorker({ store, workflows: [Job] });
  const input = request();
  const done = await worker.start("job", Job.name, input);
  assert.equal(done.phase, "failed");
  assert.equal(done.failure, "step");
  assert.equal(done.alarmAtMs, null);
  assert.equal(input.bytes[4096], 1);
  assert.deepEqual(await worker.inspect("job"), done);
});

test("a rejected first provider retries at its policy deadline with one charge and key", async t => {
  const calls: { key: string; attempt: number }[] = [];
  const { Retried, store } = await fixture(t, (s, input) => {
    calls.push({ key: s.idempotencyKey, attempt: s.attempt });
    if (s.attempt === 1) throw Error("retry");
    return input.data.n + input.bytes[4096];
  });
  const worker = createTransitionWorker({ store, workflows: [Retried], now: () => 100 });
  const input = request();
  const pending = await worker.start("job", Retried.name, input);
  assert.equal(pending.alarmAtMs, 150);
  const key = calls[0].key;
  assert.equal((await store.step("job", key))?.result, null);
  input.bytes[4096] = 0;
  const cold = createTransitionWorker({ store, workflows: [Retried], now: () => 150 });
  const [wake] = await store.due(150);
  const done = await cold.alarm(wake);
  assert.equal(done.result, 42);
  assert.equal(done.count, 1);
  assert.equal(done.alarmAtMs, null);
  assert.deepEqual(calls, [{ key, attempt: 1 }, { key, attempt: 2 }]);
  assert.equal(decode((await store.step("job", key))!.result!, "STORAGE_LOCAL"), 42);
});

test("first-step checkpoint limits reject standalone-valid inputs before creating an intent", async t => {
  const { Job, store } = await fixture(t, () => assert.fail("invalid input reached provider"));
  const { maxDepth, maxBytes } = PROFILES.STORAGE_LOCAL;
  let deep: unknown = "x".repeat(600);
  for (let i = 0; i < maxDepth - 1; i++) deep = { child: deep };
  const large = new Uint8Array(maxBytes - 16);
  for (const [kind, value] of [["DEPTH", deep], ["BYTES", large]] as const) {
    encode(value, "STORAGE_LOCAL");
    for (const workflow of [Job, { ...Job, firstStep: undefined }]) {
      const worker = createTransitionWorker({ store, workflows: [workflow] });
      await assert.rejects(worker.start("job", Job.name, value), { code: `PREMIER_E_CDE_MAX_${kind}_EXCEEDED` });
      assert.equal(await store.read("job"), undefined);
    }
  }
});

// When an ordinary reducer is wrapped, a shallow copy shares nested values
// with its pre-reducer checkpoint. Retrying that checkpoint would edit twice.
for (const prior of ["event", "step"]) for (const legacy of [false, true]) {
  test(`portable wrapped ${prior} preserves the pre-reducer graph (legacy ${legacy})`, async t => {
    const calls: number[] = [];
    const { Job } = await load(`
      export const Job = premier.durable({ name: "wrapped" }, async ctx => {
        const data = await ctx.${prior === "event" ? 'waitEvent("gate", "go")' : 'step("load", () => ({ part: { n: 40 } }))'};
        return await ctx.step("publish", () => send(data.part.n));
      });
    `, { send(n: number) { calls.push(n); return n; } });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const store = createSqliteTransitionStore(rt.storage);
    const site = Object.values(Job.dispatchSteps!)[0];
    assert.ok(site.eventSlot);
    const slot = site.eventSlot;
    let lookups = 0;
    const wrapper: typeof Job.step = (frame, ...rest) => {
      if (frame.$pc && frame.s[slot]) (frame.s[slot] as { part: { n: number } }).part.n++;
      return Job.step(frame, ...rest);
    };
    assert.equal(Job.isOriginalStep?.(wrapper), false);
    const wrapped = {
      ...Job, isOriginalStep: legacy ? undefined : Job.isOriginalStep,
      get step() { lookups++; return wrapper; },
    };
    const first = createTransitionWorker({
      workflows: [wrapped], now: () => 100, recoveryMs: 10,
      store: { ...store, async commit(change) {
        const row = await store.commit(change);
        if (change.intent && (change.eventId || change.receipt)) crash();
        return row;
      } },
    });
    if (prior === "event") {
      await first.start("job", Job.name, {});
      await assert.rejects(first.deliverEvent("job", "id", "go", { part: { n: 40 } }), isCrash);
    } else await assert.rejects(first.start("job", Job.name, {}), isCrash);
    assert.deepEqual(calls, []);
    assert.equal(lookups, 2);
    const cold = createTransitionWorker({ store, workflows: [wrapped], now: () => 110 });
    const [wake] = await store.due(110);
    const done = await cold.alarm(wake);
    assert.equal(done.result, 41);
    assert.deepEqual(calls, [41]);
    assert.equal(lookups, 3);
  });
}

test("a pure evaluator cannot bypass a wrapper or read the switch accessor twice", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Job } = await load(`
    export const Job = premier.durable({ name: "add" }, async ctx => {
      const data = await ctx.waitEvent("gate", "go");
      return await ctx.step("add", () => data.n + 1);
    });
  `);
  assert.ok(Job.terminalSteps);
  let lookups = 0;
  const wrapper: typeof Job.step = (frame, ...rest) => {
    if (frame.$pc) (frame.s.data as { n: number }).n++;
    return Job.step(frame, ...rest);
  };
  const wrapped = { ...Job, get step() { lookups++; return wrapper; } };
  const worker = createTransitionWorker({ store, workflows: [wrapped] });
  const wait = await worker.start("job", Job.name, {});
  const done = await worker.deliverEvent("job", "id", "go", { n: 40 });
  assert.equal(done.result, 42);
  assert.equal(done.version, wait.version + 2);
  assert.equal(lookups, 2);
  assert.deepEqual(decode((await store.event("job", "id"))!, "STORAGE_LOCAL"), { n: 40 });
});
