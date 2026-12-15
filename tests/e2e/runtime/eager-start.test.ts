// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { observe } from "../../../benchmarks/dispatch-metrics.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

async function setup(t: TestContext, options: { chain?: boolean; loseResponse?: boolean } = {}) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const { storage } = rt;
  const calls: string[] = [];
  const steps = () => storage.all("SELECT status, idempotency_key, runs, attempts FROM _premier_steps ORDER BY rowid");
  function charges(count: number, wakes: number) {
    const row = storage.get("SELECT total_steps, bill_steps_delta, wake_count, bill_turns_delta FROM _premier_executions")!;
    assert.deepEqual([row.total_steps, row.bill_steps_delta, row.wake_count, row.bill_turns_delta], [count, count, wakes, wakes]);
  }
  const { Job } = await load(`
    export const Job = premier.durable({ name: "eager-start" }, async (ctx, input) => {
      const one = await ctx.step("first", s => effect(s.idempotencyKey, input.n));
      ${options.chain ? `
        const two = await ctx.step("second", s => effect(s.idempotencyKey, one));
        return await ctx.step("third", s => effect(s.idempotencyKey, two));
      ` : "return one;"}
    });
  `, {
    async effect(key: string, n: number) {
      calls.push(key);
      assert.equal(storage.txDepth, 0);
      assert.equal(storage.db.isTransaction, false);
      const row = steps().at(-1)!;
      assert.deepEqual([row.status, row.idempotency_key, row.attempts], ["RUNNING", key, 0]);
      assert.notEqual(storage.alarmAtMs, null);
      if (options.loseResponse && calls.length === 1) crash();
      return n + 1;
    },
  });
  const start = () => rt.runtime.startAndDrive("job", Job, { n: 40 });
  function afterAdmission(fn: () => void) {
    const tx = storage.transactionSync.bind(storage);
    storage.transactionSync = <T>(body: () => T) => {
      const value = tx(body);
      // Stop at the first committed root, even if its intent was deferred.
      if (!storage.txDepth && storage.get("SELECT 1 FROM _premier_executions")) {
        storage.transactionSync = tx;
        fn();
      }
      return value;
    };
  }
  return { rt, storage, Job, calls, steps, charges, start, afterAdmission };
}

for (const count of [1, 3]) {
  test(`startAndDrive commits the first intent with the root and each receipt once (steps = ${count})`, async t => {
    const { storage, Job, calls, steps, charges, start, afterAdmission } = await setup(t, { chain: count === 3 });
    assert.equal(Job.firstStep?.label, "first");
    const writes = observe(storage);
    let admittedKey: unknown;
    afterAdmission(() => {
      assert.deepEqual(calls, []);
      charges(1, 1);
      const [intent] = steps();
      assert.deepEqual([intent.status, intent.runs, intent.attempts], ["RUNNING", 1, 0]);
      admittedKey = intent.idempotency_key;
      assert.ok(admittedKey);
      assert.notEqual(storage.alarmAtMs, null);
    });
    const state = await start();
    assert.equal(state?.status, "COMPLETED");
    assert.equal(state?.result, 40 + count);
    assert.equal(writes.writeCommits, count + 1);
    assert.equal(writes.autocommitWrites, 0);
    assert.equal(calls[0], admittedKey);
    assert.equal(calls.length, count);
    assert.equal(new Set(calls).size, count);
    assert.deepEqual(steps().map(r => [r.status, r.idempotency_key, r.runs, r.attempts]),
      calls.map(key => ["COMPLETED", key, 1, 1]));
    charges(count, 1);
    assert.equal(storage.alarmAtMs, null);
  });
}

for (const loseResponse of [false, true]) {
  test(`eviction ${loseResponse ? "after provider acceptance" : "at the start commit"} recovers the original provider key`, async t => {
    const { rt, storage, calls, steps, charges, start, afterAdmission } = await setup(t, { loseResponse });
    if (!loseResponse) afterAdmission(crash);
    await assert.rejects(start(), isCrash);
    const [intent] = steps();
    assert.deepEqual([intent.status, intent.runs, intent.attempts], ["RUNNING", 1, 0]);
    const key = intent.idempotency_key;
    assert.ok(key);
    assert.deepEqual(calls, loseResponse ? [key] : []);
    charges(1, 1);
    assert.notEqual(storage.alarmAtMs, null);
    await rt.simulateEviction();
    await rt.clock.advance("1m");
    assert.equal(rt.runtime.getExecutionState("job")?.result, 41);
    assert.deepEqual(calls, loseResponse ? [key, key] : [key]);
    assert.deepEqual(steps().map(r => [r.status, r.idempotency_key, r.attempts]), [["COMPLETED", key, 1]]);
    charges(1, 2);
    assert.equal(storage.alarmAtMs, null);
  });
}

test("cancellation from the start commit suppresses the prepared provider", async t => {
  const { rt, calls, steps, start, afterAdmission } = await setup(t);
  afterAdmission(() => {
    assert.equal(steps()[0]?.status, "RUNNING");
    rt.runtime.requestCancel("job");
  });
  assert.equal((await start())?.status, "CANCELLED");
  assert.deepEqual(calls, []);
});

test("startAndDrive rejects a nested start before admitting work in the caller's transaction", async t => {
  const { storage, calls, steps, start } = await setup(t);
  const pending = storage.transactionSync(start);
  await assert.rejects(pending, /inside a storage transaction/);
  assert.deepEqual(calls, []);
  assert.deepEqual(steps(), []);
  assert.equal(storage.get("SELECT 1 FROM _premier_executions"), undefined);
  assert.equal(storage.alarmAtMs, null);
});

test("a rejected first intent leaves an uncharged READY root for recovery", async t => {
  const { rt, storage, calls, steps, charges, start } = await setup(t);
  storage.exec(`CREATE TEMP TRIGGER reject_first BEFORE INSERT ON _premier_steps
    BEGIN SELECT RAISE(ABORT, 'first intent rejected'); END`);
  await assert.rejects(start(), /first intent rejected/);
  assert.deepEqual(calls, []);
  assert.deepEqual(steps(), []);
  charges(0, 0);
  const root = storage.get("SELECT status, wait_kind, pc FROM _premier_fibers WHERE fiber_id='root'")!;
  assert.deepEqual([root.status, root.wait_kind, root.pc], ["READY", null, 0]);
  assert.notEqual(storage.alarmAtMs, null);
  storage.exec("DROP TRIGGER reject_first");
  await rt.simulateEviction();
  await rt.clock.advance("1m");
  assert.equal(rt.runtime.getExecutionState("job")?.result, 41);
  assert.deepEqual(calls, [steps()[0].idempotency_key]);
  charges(1, 1);
  assert.equal(storage.alarmAtMs, null);
});

test("a duplicate start cannot redispatch or charge the completed execution", async t => {
  const { rt, Job, calls, steps, charges, start } = await setup(t);
  assert.equal((await start())?.result, 41);
  const receipts = steps();
  await assert.rejects(rt.runtime.startAndDrive("job", Job, { n: 99 }), { code: "PREMIER_E_EXECUTION_EXISTS" });
  assert.equal(rt.runtime.getExecutionState("job")?.result, 41);
  assert.deepEqual(calls, [receipts[0].idempotency_key]);
  assert.deepEqual(steps(), receipts);
  charges(1, 1);
});

test("a bundle without a first-step hint starts through the ordinary driver", async t => {
  const { rt, Job, calls, steps, charges, afterAdmission } = await setup(t);
  const legacy = { ...Job, firstStep: undefined };
  afterAdmission(() => {
    assert.deepEqual(steps(), []);
    charges(0, 0);
  });
  assert.equal((await rt.runtime.startAndDrive("job", legacy, { n: 40 }))?.result, 41);
  assert.equal(calls.length, 1);
  charges(1, 1);
});

test("split start defers the first intent and wake charge until driveTurn", async t => {
  const { rt, Job, storage, calls, steps, charges } = await setup(t);
  rt.runtime.startExecution("job", Job, { n: 40 });
  assert.deepEqual(calls, []);
  assert.deepEqual(steps(), []);
  charges(0, 0);
  assert.notEqual(storage.alarmAtMs, null);
  assert.equal((await rt.runtime.driveTurn("job"))?.result, 41);
  assert.equal(calls.length, 1);
  charges(1, 1);
});

test("a failed host claim rolls back the intent, root, billing and transactional alarm", async t => {
  const { rt, Job, calls, storage, steps, start } = await setup(t);
  await assert.rejects(rt.runtime.startAndDrive("job", Job, { n: 40 }, {}, () => {
    assert.ok(storage.db.isTransaction);
    assert.equal(steps()[0].status, "RUNNING");
    throw new Error("claim failed");
  }), /claim failed/);
  assert.deepEqual(calls, []);
  assert.deepEqual(steps(), []);
  assert.equal(storage.alarmAtMs, null);
  assert.equal(storage.get("SELECT 1 FROM _premier_executions"), undefined);
  assert.equal(storage.get("SELECT 1 FROM _premier_fibers"), undefined);
  assert.equal((await start())?.result, 41);
});
