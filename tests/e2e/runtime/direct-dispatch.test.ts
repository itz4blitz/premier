// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { SecretRef, type DurableStepContext } from "../../../packages/core/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

test("a wrapper around the same switch still sees the full context", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "wrapped" }, async ctx => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", () => finish(event));
    });
  `, { finish: (v: number) => v + 1 });
  const calls: number[] = [];
  let lookups = 0;
  const wrapper: typeof Job.step = (...args) => {
    calls.push(args[0].$pc);
    assert.equal(typeof args[1].waitEvent, "function");
    return Job.step(...args);
  };
  const wrapped: typeof Job = { ...Job, get step() { lookups++; return wrapper; } };
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start(wrapped, {});
  const pc = h.status()!.pc;
  assert.equal(Job.ordinaryTailV1?.(Job.step, pc), true);
  assert.equal(wrapped.ordinaryTailV1?.(wrapped.step, pc), false);
  await rt.simulateEviction(h);
  lookups = 0;
  await rt.deliverEvent(h, "go", 41);
  assert.equal(lookups, 1, "checking the compiler proof must not double-read an accessor");
  assert.equal(await h.result(), 42);
  assert.deepEqual(calls, [0, pc]);
});

test("a custom call property cannot intercept the verified switch", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "own-call" }, async ctx => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", () => finish(event));
    });
  `, { finish: (v: number) => v + 1 });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start(Job, {});
  Object.defineProperty(Job.step, "call", { value() { throw Error("unexpected call property access"); } });
  await rt.simulateEviction(h);
  await rt.deliverEvent(h, "go", 41);
  assert.equal(await h.result(), 42);
});

test("a prepared direct callback cannot mutate a nested event capture", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "mutation" }, async ctx => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", () => finish(event));
    });
  `, { finish: (v: { data: { n: number } }) => ++v.data.n });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start(Job, {});
  assert.equal(Job.ordinaryTailV1?.(Job.step, h.status()!.pc), true);
  const input = { data: { n: 41 } };
  await rt.simulateEviction(h);
  await rt.deliverEvent(h, "go", input);
  assert.equal(h.status()?.error?.code, "PREMIER_E221");
  assert.equal(input.data.n, 41);
  assert.equal(rt.storage.get("SELECT status FROM _premier_steps")?.status, "FAILED");
});

async function parked(t: TestContext, fail = false) {
  const rt = await createTestRuntime({ doId: "direct-cell", secrets: { TEST: "fixture-value" } });
  t.after(() => rt.close());
  const { storage } = rt;
  const calls: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "direct" }, async (ctx, input) => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", s => effect(s, input.n + event.amount));
    });
  `, {
    async effect(s: DurableStepContext, n: number) {
      calls.push(s.idempotencyKey);
      assert.equal(storage.db.isTransaction, false);
      const row = storage.get("SELECT status, idempotency_key, runs, attempts FROM _premier_steps")!;
      assert.deepEqual([row.status, row.idempotency_key, row.runs, row.attempts], ["RUNNING", s.idempotencyKey, 1, 0]);
      assert.equal(s.attempt, 1);
      assert.equal(s.traceparent, traceparent);
      assert.ok(s.signal instanceof AbortSignal && !s.signal.aborted);
      await Promise.resolve();
      assert.equal(s.secret(new SecretRef("TEST")).expose("fixture"), "fixture-value");
      if (fail) throw new Error("provider rejected");
      return { value: n };
    },
  });
  rt.runtime.startExecution("job", Job, { n: 40 }, { traceparent });
  const wait = await rt.runtime.driveTurn("job");
  assert.ok(wait && wait.waitKind === "WaitEvent");
  assert.equal(Job.dispatchSteps?.[wait.pc]?.label, "finish");
  assert.equal(Job.terminalSteps?.[wait.pc], undefined);
  assert.equal(Job.ordinaryTailV1?.(Job.step, wait.pc), true);
  await rt.simulateEviction();
  return { rt, storage, calls };
}

for (const fail of [false, true]) {
  test(`direct dispatch after eviction preserves the provider context and ${fail ? "failure" : "result"} of a separate turn`, async t => {
    const runs = [];
    for (const direct of [false, true]) {
      const { rt, storage, calls } = await parked(t, fail);
      const { woke, state } = direct
        ? await rt.runtime.dispatchAndDrive("job", "go", { amount: 2 })
        : { woke: rt.runtime.deliverEvent("job", "go", { amount: 2 }), state: await rt.runtime.driveTurn("job") };
      assert.ok(woke);
      assert.equal(state?.status, fail ? "FAILED" : "COMPLETED");
      if (fail) assert.equal(state?.error?.message, "provider rejected");
      else assert.deepEqual(state?.result, { value: 42 });
      await rt.simulateEviction();
      assert.equal(calls.length, 1);
      assert.deepEqual(storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
      const receipts = storage.all("SELECT status, idempotency_key, runs, attempts FROM _premier_steps");
      assert.deepEqual(receipts.map(r => [r.status, r.idempotency_key, r.runs, r.attempts]), [[state?.status, calls[0], 1, 1]]);
      const row = storage.get("SELECT wake_count, bill_turns_delta, total_steps, bill_steps_delta FROM _premier_executions")!;
      assert.deepEqual([row.wake_count, row.bill_turns_delta, row.total_steps, row.bill_steps_delta], [2, 2, 2, 2]);
      runs.push({ calls, state: rt.runtime.getExecutionState("job") });
    }
    assert.deepEqual(runs[1], runs[0]);
  });
}

for (const boundary of ["alarm", "commit", "host"]) {
  test(`cancellation at ${boundary} suppresses the prepared direct provider after eviction`, async t => {
    const { rt, storage, calls } = await parked(t);
    function cancel() {
      assert.equal(storage.get("SELECT status FROM _premier_steps")?.status, "RUNNING");
      rt.runtime.requestCancel("job");
    }
    if (boundary === "alarm") {
      const set = storage.setAlarm.bind(storage);
      storage.setAlarm = ms => {
        storage.setAlarm = set;
        set(ms);
        cancel();
      };
    } else if (boundary === "commit") {
      const tx = storage.transactionSync.bind(storage);
      storage.transactionSync = <T>(fn: () => T) => {
        const value = tx(fn);
        if (!storage.txDepth) {
          storage.transactionSync = tx;
          cancel();
        }
        return value;
      };
    }
    const { woke, state } = await rt.runtime.dispatchAndDrive("job", "go", { amount: 2 },
      boundary === "host" ? admit => { storage.transactionSync(admit); cancel(); } : undefined);
    assert.ok(woke);
    assert.equal(state?.status, "CANCELLED");
    await rt.simulateEviction();
    assert.deepEqual(calls, []);
    assert.equal(storage.get("SELECT attempts FROM _premier_steps")?.attempts, 0);
  });
}
