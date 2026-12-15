// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { decode } from "../../../packages/cde/src/index.ts";
import type { DurableStepContext } from "../../../packages/core/src/index.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../../../packages/runtime/src/transition-driver.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

async function fixture<T>(t: TestContext, effect: (s: DurableStepContext, base: number, event: T) => unknown) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Job } = await load(`
    export const Job = premier.durable({ name: "portable-tail" }, async (ctx, input) => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", s => effect(s, input.base, event));
    });
  `, { effect });
  assert.ok(Job.ordinaryTailV1);
  assert.equal(Job.terminalSteps, undefined);
  return { store, Job };
}

test("capture validation precedes step exhaustion and leaves an invalid event unconsumed", async t => {
  const { store, Job } = await fixture(t, () => assert.fail("exhausted step ran"));
  const worker = createTransitionWorker({ store, workflows: [Job], maxSteps: 1 });
  const waiting = await worker.start("bound", Job.name, { base: 40 });
  let payload: unknown = "x".repeat(600);
  // A standalone event fits at depth 64. The enclosing slots map adds one.
  for (let i = 0; i < 64; i++) payload = { child: payload };
  await assert.rejects(worker.deliverEvent("bound", "id", "go", payload),
    { code: "PREMIER_E_CDE_MAX_DEPTH_EXCEEDED" });
  assert.deepEqual(await worker.inspect("bound"), waiting);
  assert.equal(await store.event("bound", "id"), undefined);
  const exhausted = await worker.deliverEvent("bound", "id", "go", "x".repeat(600));
  assert.equal(exhausted.failure, "step-limit");
});

test("portable direct return rejects a provider that mutates a nested event capture", async t => {
  const calls: string[] = [];
  const { store, Job } = await fixture<{ data: { n: number } }>(t, (s, base, event) => {
    calls.push(s.idempotencyKey);
    return base + ++event.data.n;
  });
  const worker = createTransitionWorker({ store, workflows: [Job] });
  await worker.start("job", Job.name, { base: 40 });
  const event = { data: { n: 1 } };
  const end = await worker.deliverEvent("job", "evt", "go", event);
  assert.equal(calls.length, 1);
  assert.equal(end.phase, "failed");
  assert.equal(end.failure, "step");
  assert.equal(end.alarmAtMs, null);
  assert.equal(event.data.n, 1);
  assert.deepEqual(decode((await store.event("job", "evt"))!, "STORAGE_LOCAL"), event);
  assert.deepEqual(await worker.inspect("job"), end);
});

test("portable capture checks use the slot value set by a wrapped switch before dispatch", async t => {
  const calls: number[] = [];
  const { store, Job } = await fixture<{ n: number }>(t, (_s, base, event) => {
    calls.push(event.n);
    return base + event.n;
  });
  const wrapped: typeof Job = {
    ...Job,
    step(frame, ...rest) {
      if (Object.hasOwn(frame.s, "event")) frame.s.event = { n: 2 };
      return Job.step(frame, ...rest);
    },
  };
  async function run(id: string, workflow: typeof Job) {
    const worker = createTransitionWorker({ store, workflows: [workflow] });
    await worker.start(id, Job.name, { base: 40, bytes: new Uint8Array(4096) });
    const end = await worker.deliverEvent(id, "evt", "go", { n: 1 });
    assert.equal(end.phase, "completed");
    assert.deepEqual(decode((await store.event(id, "evt"))!, "STORAGE_LOCAL"), { n: 1 });
    assert.deepEqual(await worker.inspect(id), end);
    return end;
  }
  const original = await run("current", Job);
  assert.equal(original.result, 41);
  assert.deepEqual(await run("old", { ...Job, ordinaryTailV1: undefined }), original);
  const changed = await run("wrapped", wrapped);
  assert.equal(changed.result, 42);
  assert.deepEqual(await run("old-wrapped", { ...wrapped, ordinaryTailV1: undefined }), changed);
  assert.deepEqual(calls, [1, 1, 2, 2]);
});

for (const legacy of [false, true]) for (const shape of ["small nested", "binary", "shared binary"]) {
  const shared = shape === "shared binary";
  test(`portable recovery with the ${legacy ? "older" : "original"} switch preserves the intent and ${shape} event`, async t => {
    type Part = { value: number | Uint8Array };
    const calls: { key: string; attempt: number; shared: boolean }[] = [];
    const { store, Job } = await fixture<{ a: Part; b: Part }>(t, (s, base, event) => {
      calls.push({ key: s.idempotencyKey, attempt: s.attempt, shared: event.a === event.b });
      const value = event.a.value;
      return base + (typeof value === "number" ? value : value.at(-1)!);
    });
    let key: string | undefined;
    const first = createTransitionWorker({
      workflows: [Job], now: () => 100, recoveryMs: 10,
      store: { ...store, async commit(change) {
        const row = await store.commit(change);
        if (change.eventId && change.intent) {
          key = change.intent;
          crash();
        }
        return row;
      } },
    });
    await first.start("job", Job.name, { base: 40 });
    const part: Part = { value: shape === "small nested" ? 2 : new Uint8Array(4097) };
    if (part.value instanceof Uint8Array) part.value[4096] = 2;
    const event = { a: part, b: shared ? part : { value: 3 } };
    await assert.rejects(first.deliverEvent("job", "evt", "go", event), isCrash);
    assert.ok(key);
    assert.deepEqual(calls, []);
    assert.equal((await store.step("job", key))?.result, null);
    if (part.value instanceof Uint8Array) part.value[4096] = 0;
    else part.value = 0;

    const workflow = legacy ? { ...Job, ordinaryTailV1: undefined } : Job;
    const cold = createTransitionWorker({ store, workflows: [workflow], now: () => 110 });
    const [wake] = await store.due(110);
    const end = await cold.alarm(wake);
    assert.equal(end.phase, "completed");
    assert.equal(end.result, 42);
    assert.equal(end.count, 2);
    assert.deepEqual(calls, [{ key, attempt: 2, shared }]);
    assert.equal(decode((await store.step("job", key))!.result!, "STORAGE_LOCAL"), 42);
    assert.deepEqual(await cold.inspect("job"), end);
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
  });
}
