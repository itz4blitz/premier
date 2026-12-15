// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createSqliteTransitionStore, openTransitionExecution } from "../src/transition-driver.ts";

test("a reusable transition handle stays exclusive and returns detached results", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const response = Promise.withResolvers<{ amount: number }>();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async ctx => {
      const order = await ctx.waitEvent("approve");
      return await ctx.step("pay", s => pay(s.idempotencyKey, order));
    });
  `, { pay: () => response.promise });
  const options = { store, workflow: Job, id: "order" };
  await assert.rejects(openTransitionExecution({ ...options, maxSteps: 0 }), RangeError);
  assert.equal(await store.read("order"), undefined, "validation precedes ownership claims");
  const handle = await openTransitionExecution(options);
  await handle.start({});
  await assert.rejects(handle.deliverEvent("bad", "wrong", 10), /No matching event wait/);
  const pending = handle.deliverEvent("first", "approve", 10);
  await assert.rejects(handle.deliverEvent("second", "approve", 20), /Execution already active/);
  const original = { amount: 10 };
  response.resolve(original);
  const done = await pending;
  original.amount = 11;
  assert.deepEqual(done.result, { amount: 10 });
  (done.result as { amount: number }).amount = 12;
  assert.deepEqual(handle.snapshot()?.result, { amount: 10 });
  assert.equal(await store.event("order", "second"), undefined);
});
