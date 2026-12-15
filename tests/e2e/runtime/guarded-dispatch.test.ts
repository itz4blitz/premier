// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { historyApprovalSource } from "../../../benchmarks/engines/history.ts";
import { decode } from "../../../packages/cde/src/index.ts";
import { premier } from "../../../packages/core/src/index.ts";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

async function parked(t: TestContext, initial: number | string, hints = true) {
  const rt = await createTestRuntime({ doId: "guarded-cell" });
  t.after(() => rt.close());
  const calls: { key: string; attempt: number; value: number | string }[] = [];
  const receipts = () => rt.storage.all("SELECT status, idempotency_key, runs, attempts, result_cde FROM _premier_steps");
  const { Job } = await load(`
    export const Job = premier.durable({ name: "guarded" }, async (ctx, input) => {
      let n = input;
      const event = await ctx.waitEvent("approval");
      n = n + event.amount;
      return await ctx.step("effect", s => effect(s.idempotencyKey, s.attempt, n));
    });
  `, {
    effect(key: string, attempt: number, value: number | string) {
      assert.equal(rt.storage.txDepth, 0);
      const [intent] = receipts();
      assert.equal(intent.status, "RUNNING");
      assert.equal(intent.idempotency_key, key);
      calls.push({ key, attempt, value });
      return value;
    },
  });
  const workflow = hints ? Job : { ...Job, guardedDispatchSteps: undefined };
  const h = await rt.start(workflow, initial, { executionId: "job" });
  const root = () => rt.storage.get("SELECT pc, wait_kind, wait_label, res_slot, slots_cde FROM _premier_fibers WHERE fiber_id='root'")!;
  const before = root();
  const pc = Number(before.pc);
  assert.equal(before.wait_kind, "WaitEvent");
  assert.ok(Job.guardedDispatchSteps?.[pc], "the assignment requires a guarded descriptor");
  assert.equal(Job.dispatchSteps?.[pc], undefined);
  const slots = decode(before.slots_cde as Uint8Array, "STORAGE_LOCAL") as Record<string, unknown>;
  assert.equal(slots.n, initial);
  const charges = () => rt.storage.get("SELECT total_steps, bill_steps_delta FROM _premier_executions")!;
  const start = charges();
  function checkCharge(delta: number) {
    assert.equal(charges().total_steps, Number(start.total_steps) + delta);
    assert.equal(charges().bill_steps_delta, Number(start.bill_steps_delta) + delta);
  }
  function admitPrepared(admit: () => void, amount: number) {
    rt.storage.transactionSync(admit);
    assert.equal(calls.length, 0);
    const saved = root();
    assert.deepEqual([saved.pc, saved.wait_kind, saved.wait_label], [pc, "Retry", "effect"]);
    assert.deepEqual(decode(saved.slots_cde as Uint8Array, "STORAGE_LOCAL"),
      { ...slots, [String(before.res_slot)]: { amount } }, "admission must persist the frame before addition");
    assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
    assert.notEqual(rt.storage.alarmAtMs, null);
    const [intent] = receipts();
    assert.deepEqual([intent.status, intent.attempts, intent.runs], ["RUNNING", 0, 1]);
    assert.ok(typeof intent.idempotency_key === "string" && intent.idempotency_key);
    checkCharge(1);
    return intent.idempotency_key;
  }
  async function verify(value: number | string, key: string, runs: number) {
    assert.equal(await h.result(), value);
    assert.deepEqual(calls, [{ key, attempt: 1, value }]);
    const rows = receipts();
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.deepEqual([row.status, row.idempotency_key, row.attempts, row.runs], ["COMPLETED", key, 1, runs]);
    assert.equal(decode(row.result_cde as Uint8Array, "STORAGE_LOCAL"), value);
    assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
    assert.equal(rt.storage.alarmAtMs, null);
    checkCharge(1);
  }
  return { rt, h, calls, receipts, checkCharge, admitPrepared, verify, guard: Job.guardedDispatchSteps[pc] };
}

test("the arithmetic guard rejects overflow, missing data and accessors without running user code", async t => {
  const { guard } = await parked(t, 40);
  const check = (s: Record<string, unknown>) => guard.check(s, Object.getOwnPropertyDescriptor, Number.isFinite);
  assert.ok(check({ n: 1, event: { amount: 4 } }));
  assert.equal(check({ n: Number.MAX_VALUE, event: { amount: Number.MAX_VALUE } }), false);
  assert.equal(check({ n: 2, event: null }), false);
  assert.equal(check({ n: 2, event: Object.create({ amount: 3 }) }), false);
  assert.equal(check({ n: 2, event: { get amount() { throw Error("invoked"); } } }), false);
  assert.equal(check({ n: 2, event: { amount: { valueOf() { throw Error("coerced"); } } } }), false);
  assert.equal(check(Object.freeze({ n: 2, event: { amount: 3 } })), false);
});

test("a numeric assignment hands the prepared intent to the first turn", async t => {
  const { rt, h, admitPrepared, verify } = await parked(t, 40);
  let key = "";
  const { woke, state } = await rt.runtime.dispatchAndDrive(h.executionId, "approval", { amount: 2 }, admit => {
    key = admitPrepared(admit, 2);
  });
  assert.ok(woke && state?.status === "COMPLETED");
  await verify(42, key, 1);
});

test("loss after guarded admission recovers the pre-addition frame with one charge and the same key", async t => {
  const { rt, h, admitPrepared, verify } = await parked(t, 40);
  let key = "";
  await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "approval", { amount: 2 }, admit => {
    key = admitPrepared(admit, 2);
    crash();
  }), isCrash);
  await rt.simulateEviction(h);
  await rt.clock.advance("1m");
  // Recovery records a second dispatch start. Only the recovered provider actually ran.
  await verify(42, key, 2);
});

test("a string on either side of addition keeps ordinary JavaScript concatenation and defers the intent", async t => {
  for (const [initial, amount] of [[40, "2"], ["40", 2]] as const) {
    let controlKey: string | undefined;
    for (const hints of [false, true]) {
      const { rt, h, calls, receipts, checkCharge, verify } = await parked(t, initial, hints);
      await rt.runtime.dispatchAndDrive(h.executionId, "approval", { amount }, admit => {
        rt.storage.transactionSync(admit);
        assert.deepEqual(receipts(), [], "a nonnumeric operand cannot authorize an intent");
        checkCharge(0);
      });
      controlKey ??= calls[0].key;
      await verify("402", controlKey, 1);
    }
  }
});

for (const upgrade of [false, true]) {
  test(upgrade ? "an ambiguous effect label blocks a guarded intent upgrade before dispatch"
    : "the original plan recovers a guarded intent even when two steps share a label", async t => {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const calls: { key: string; n: number; attempt: number }[] = [];
    const { Approval } = await load(historyApprovalSource, {
      provider(key: string, n: number, attempt: number) {
        calls.push({ key, n, attempt });
        return n + 1;
      },
    });
    const meta = Approval.meta as { checkpoints: { label: string; kind: string }[] };
    assert.equal(meta.checkpoints.filter(c => c.kind === "Step" && c.label === "effect").length, 2);
    const h = await rt.start(Approval, 0, { executionId: "approval" });
    assert.equal(Approval.guardedDispatchSteps?.[h.status()!.pc]?.label, "effect");
    await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "approval", { amount: 41 }, admit => {
      rt.storage.transactionSync(admit);
      crash();
    }), isCrash);
    const steps = () => rt.storage.all("SELECT status, idempotency_key FROM _premier_steps");
    const key = steps()[0]?.idempotency_key;
    assert.ok(typeof key === "string" && key);
    assert.deepEqual(steps().map(r => r.status), ["RUNNING"]);
    assert.equal(rt.storage.get("SELECT wait_label FROM _premier_fibers WHERE wait_kind='Retry'")?.wait_label, "effect");
    assert.deepEqual(calls, []);

    const runtime = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
    if (upgrade) {
      const target = { ...Approval, replayPlanHash: "rplan:changed" };
      runtime.register(target);
      runtime.registerUpgradeLens(premier.upgrade({
        workflow: Approval.name, from: Approval.replayPlanHash!, to: target.replayPlanHash,
      }, state => state));
    } else runtime.register(Approval);
    const state = await runtime.driveTurn(h.executionId);
    if (upgrade) {
      assert.equal(state?.error?.code, "PREMIER_E_UPGRADE_FAILED");
      assert.match(state?.error?.message ?? "", /"effect".*ambiguous/);
      assert.deepEqual(calls, []);
    } else {
      assert.equal(state?.result, 42);
      assert.deepEqual(calls, [{ key, n: 41, attempt: 1 }]);
      assert.deepEqual(steps().map(r => [r.status, r.idempotency_key]), [["COMPLETED", key]]);
    }
  });
}
