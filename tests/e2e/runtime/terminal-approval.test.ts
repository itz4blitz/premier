// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createSqliteTransitionStore, openTransitionExecution } from "../../../packages/runtime/src/transition-driver.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { runNative } from "../compiler/harness.ts";
import { load } from "./helpers.ts";

const source = `
  export const Approval = premier.durable({ name: "terminal-approval" }, async ctx => {
    const event = await ctx.waitEvent("gate", "go");
    return await ctx.step("approve", () => {
      return { approved: event.decision === "yes", route: event.amount >= 100 ? event.review.id : "auto" };
    });
  });
`;
const { Approval } = await load(source);
assert.ok(Approval.terminalSteps);

for (const { name, event, eligible } of [
  // Reading review.id eagerly would throw before the decision.
  { name: "unselected invalid path", event: { decision: "yes", amount: "9", review: null }, eligible: true },
  { name: "inclusive numeric boundary", event: { decision: "no", amount: 100, review: { id: "R1" } }, eligible: true },
  // JS strict equality accepts an object operand. The guarded reader must defer to the switch.
  { name: "nonprimitive fallback", event: { decision: {}, amount: 1 }, eligible: false },
]) {
  test(`terminal approval matches JavaScript on both runtimes with and without the evaluator: ${name}`, async t => {
    const native = await runNative(source, {}, { events: { go: event } });
    assert.ok(native.ok);
    assert.deepEqual(native.steps, ["approve"]);
    for (const optimized of [true, false]) {
      const workflow = optimized ? Approval : { ...Approval, terminalSteps: undefined };
      const fast = optimized && eligible;
      const rt = await createTestRuntime();
      t.after(() => rt.close());
      const h = await rt.start(workflow, {});
      await rt.simulateEviction(h);
      const admission = rt.runtime.dispatchEvent(h.executionId, "go", event);
      assert.equal(admission.woke, true);
      assert.equal(!!admission.completed, fast);
      if (!admission.completed) await rt.runtime.driveTurn(h.executionId);
      assert.deepEqual(await h.result(), native.value);
      assert.equal(rt.storage.get("SELECT count(*) n FROM _premier_steps WHERE status='COMPLETED'")?.n, 1);

      const store = createSqliteTransitionStore(rt.storage);
      const opts = { workflow, store, id: "approval" };
      const waiting = await (await openTransitionExecution(opts)).start({});
      const resumed = await openTransitionExecution(opts);
      const done = await resumed.deliverEvent("event-1", "go", event);
      assert.equal(done.version - waiting.version, fast ? 1 : 2);
      assert.equal(done.phase, "completed");
      assert.deepEqual(done.result, native.value);
      assert.equal(rt.storage.get("SELECT count(*) n FROM _premier_transition_steps WHERE result IS NOT NULL")?.n, 1);
    }
  });
}

test("an approval failure still unwinds a prior reservation and the compact worker declines the saga", async t => {
  const undos: string[] = [];
  const { Saga } = await load(`
    export const Saga = premier.durable({ name: "approval-saga" }, async ctx => {
      await ctx.step("reserve", { run: () => "hold", compensate: id => { release(id); } });
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("approve", () => { return event.amount >= 100 ? event.review.id : "auto"; });
    });
  `, { release: (id: string) => undos.push(id) });
  assert.equal(Saga.terminalSteps, undefined);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  await assert.rejects(openTransitionExecution({ workflow: Saga, store, id: "saga" }), /Compact execution/);
  assert.equal(await store.read("saga"), undefined);
  const h = await rt.start(Saga, {});
  await rt.simulateEviction(h);
  await rt.deliverEvent(h, "go", { amount: 100, review: null });
  assert.equal(h.status()?.status, "FAILED");
  assert.deepEqual(undos, ["hold"]);
});
