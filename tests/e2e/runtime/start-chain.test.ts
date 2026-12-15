// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

async function setup(t: TestContext, options: { first?: () => Promise<void>; maxExecutionSteps?: number } = {}) {
  const rt = await createTestRuntime({ maxExecutionSteps: options.maxExecutionSteps });
  t.after(() => rt.close());
  const calls: { label: string; key: string }[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "start-chain" }, async (ctx, input) => {
      const one = await ctx.step("first", s => effect("first", s.idempotencyKey, input.n));
      return await ctx.step("second", s => effect("second", s.idempotencyKey, one));
    });
  `, {
    async effect(label: string, key: string, n: number) {
      assert.equal(rt.storage.txDepth, 0);
      calls.push({ label, key });
      if (label === "first") await options.first?.();
      return n + 1;
    },
  });
  assert.ok(Object.values(Job.dispatchSteps ?? {}).some(step => step.label === "second"));
  rt.runtime.startExecution("job", Job, { n: 40 });
  const drive = () => rt.runtime.driveTurn("job");
  const steps = () => rt.storage.all("SELECT status, idempotency_key FROM _premier_steps ORDER BY rowid");
  function charges(count: number, wakes = 1) {
    const row = rt.storage.get("SELECT total_steps, bill_steps_delta, wake_count, bill_turns_delta FROM _premier_executions")!;
    assert.deepEqual([row.total_steps, row.bill_steps_delta, row.wake_count, row.bill_turns_delta], [count, count, wakes, wakes]);
  }
  async function recover() {
    await rt.simulateEviction();
    await rt.clock.advance("1m");
    assert.equal(rt.runtime.getExecutionState("job")?.result, 42);
    assert.deepEqual(calls.map(c => c.label), ["first", "second"]);
    assert.deepEqual(steps().map(r => [r.status, r.idempotency_key]), calls.map(c => ["COMPLETED", c.key]));
    assert.notEqual(calls[0].key, calls[1].key);
    charges(2, 2);
  }
  return { rt, calls, steps, charges, drive, recover };
}

test("the first committed receipt already includes the second intent and survives a lost acknowledgement", async t => {
  const { rt, calls, steps, charges, drive, recover } = await setup(t);
  const tx = rt.storage.transactionSync.bind(rt.storage);
  rt.storage.transactionSync = <T>(fn: () => T) => {
    const value = tx(fn);
    // Stop at the first visible receipt, even if the implementation split the writes.
    if (!rt.storage.txDepth && steps()[0]?.status === "COMPLETED") {
      rt.storage.transactionSync = tx;
      crash();
    }
    return value;
  };
  await assert.rejects(drive(), isCrash);
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  const committed = steps();
  assert.deepEqual(committed.map(r => r.status), ["COMPLETED", "RUNNING"]);
  assert.equal(rt.storage.get("SELECT wait_label FROM _premier_fibers WHERE wait_kind='Retry'")?.wait_label, "second");
  charges(2);
  await recover();
  assert.deepEqual(calls.map(c => c.key), committed.map(r => r.idempotency_key));
});

test("a rejected second intent preserves the first receipt without billing the next step", async t => {
  const { rt, calls, steps, charges, drive, recover } = await setup(t);
  rt.storage.exec(`CREATE TEMP TRIGGER reject_second BEFORE INSERT ON _premier_steps
    WHEN NEW.step_key LIKE '%:second' BEGIN SELECT RAISE(ABORT, 'second intent rejected'); END`);
  await assert.rejects(drive(), /second intent rejected/);
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  assert.deepEqual(steps().map(r => r.status), ["COMPLETED"]);
  charges(1);
  rt.storage.exec("DROP TRIGGER reject_second");
  await recover();
});

test("cancelling during the first provider prevents the second claim", async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { rt, calls, steps, charges, drive } = await setup(t, { first() { entered.resolve(); return release.promise; } });
  const driving = drive();
  await Promise.race([entered.promise, driving.then(() => assert.fail("provider did not start"))]);
  try { rt.runtime.requestCancel("job"); }
  finally { release.resolve(); }
  assert.equal((await driving)?.status, "CANCELLED");
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  assert.equal(steps().length, 1);
  charges(1);
});

test("a fresh chain respects the execution step limit before claiming another intent", async t => {
  const { calls, steps, charges, drive } = await setup(t, { maxExecutionSteps: 1 });
  assert.equal((await drive())?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_MAX_STEPS");
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  assert.deepEqual(steps().map(r => r.status), ["COMPLETED"]);
  charges(1);
});
