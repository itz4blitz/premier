// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { decode } from "../../../packages/cde/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { premier } from "../../../packages/core/src/index.ts";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { crash, isCrash, load, STORED } from "./helpers.ts";

test("a bare wait consumes its payload without putting it in the recovered frame", async t => {
  const calls: Array<{ key: string; order: string }> = [];
  const { Send } = await load(`
    export const Send = premier.durable({ name: "notify" }, async (ctx, order) => {
      await ctx.waitEvent("gate", "go");
      return await ctx.step("send", async s => notify(s.idempotencyKey, order.id));
    });
  `, {
    notify(key: string, order: string) { calls.push({ key, order }); return order; },
  });
  assert.equal(Send.terminalSteps, undefined);
  assert.deepEqual(Object.values(Send.dispatchSteps ?? {}).map(step => step.eventSlot), [null]);
  for (const optimized of [false, true]) {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const job = optimized ? Send : { ...Send, dispatchSteps: undefined };
    const h = await rt.start(job, { id: "order-id" }, { executionId: "notify" });
    const root = () => rt.storage.get("SELECT slots_cde, res_slot FROM _premier_fibers")!;
    const charges = () => rt.storage.get("SELECT total_steps, bill_steps_delta FROM _premier_executions")!;
    const initial = root();
    const before = charges();
    assert.equal(initial.res_slot, null);
    const event = { id: "ack-id", ignored: true };
    await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "go", event, admit => {
      rt.storage.transactionSync(admit);
      throw new Error("interrupted before provider");
    }), /interrupted before provider/);
    assert.equal(calls.length, 0);
    assert.deepEqual(root(), initial);
    const saved = rt.storage.get("SELECT consumed, payload_cde FROM _premier_events")!;
    // Without the descriptor, admission buffers the event for the driver.
    assert.equal(saved.consumed, Number(optimized));
    assert.deepEqual(decode(saved.payload_cde as Uint8Array, "STORAGE_LOCAL"), event);
    const intent = rt.storage.get("SELECT status, idempotency_key FROM _premier_steps");
    assert.equal(intent?.status, optimized ? "RUNNING" : undefined);
    assert.notEqual(rt.storage.alarmAtMs, null);
    await rt.simulateEviction(h);
    await rt.clock.advance("1m");
    assert.equal(await h.result(), "order-id");
    assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
    const receipt = rt.storage.get("SELECT status, idempotency_key FROM _premier_steps")!;
    assert.equal(receipt.status, "COMPLETED");
    if (intent) assert.equal(receipt.idempotency_key, intent.idempotency_key);
    assert.deepEqual(calls.splice(0), [{ key: receipt.idempotency_key, order: "order-id" }]);
    assert.equal(charges().total_steps, Number(before.total_steps) + 1);
    assert.equal(charges().bill_steps_delta, Number(before.bill_steps_delta) + 1);
    assert.equal(rt.storage.alarmAtMs, null);
  }
});

async function parked(t: TestContext, first?: () => Promise<void>, gated?: typeof STORED) {
  const rt = await createTestRuntime({ gated });
  t.after(() => rt.close());
  const calls: { label: string; key: string; value: number }[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "dispatch-recovery" }, async ctx => {
      const event = await ctx.waitEvent<{ n: number }>("gate", "go");
      const one = await ctx.step("first", s => effect("first", s.idempotencyKey, event.n));
      return await ctx.step("second", s => effect("second", s.idempotencyKey, one));
    });
  `, {
    async effect(label: string, key: string, value: number) {
      assert.equal(rt.storage.txDepth, 0, "the provider runs outside the intent transaction");
      calls.push({ label, key, value });
      if (label === "first") await first?.();
      return value + 1;
    },
  });
  assert.deepEqual(Object.values(Job.dispatchSteps ?? {}).map(step => step.label).sort(), ["first", "second"]);
  const h = await rt.start(Job, {}, { executionId: "job" });
  const steps = () => rt.storage.all("SELECT status, idempotency_key FROM _premier_steps ORDER BY rowid");
  const charges = () => rt.storage.get("SELECT total_steps, bill_steps_delta FROM _premier_executions")!;
  const before = charges();
  function checkCharges(count: number) {
    assert.equal(charges().total_steps, Number(before.total_steps) + count, "step limit counts each intent once");
    assert.equal(charges().bill_steps_delta, Number(before.bill_steps_delta) + count, "each step billed once");
  }
  async function recover(retriedFirst = false) {
    await rt.simulateEviction(h);
    await rt.clock.advance("1m");
    assert.equal(await h.result(), 42);
    assert.deepEqual(calls.map(c => c.label), retriedFirst ? ["first", "first", "second"] : ["first", "second"]);
    if (retriedFirst) assert.equal(calls[0].key, calls[1].key);
    assert.deepEqual(steps().map(r => r.status), ["COMPLETED", "COMPLETED"]);
    assert.deepEqual(steps().map(r => r.idempotency_key), calls.slice(-2).map(c => c.key));
    assert.equal(rt.storage.alarmAtMs, null);
    checkCharges(2);
  }
  return { rt, h, calls, steps, checkCharges, recover, Job };
}

test("cancellation between bare wait admission and dispatch suppresses the provider", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  let calls = 0;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "cancel-send" }, async ctx => {
      await ctx.waitEvent("gate", "go");
      return await ctx.step("send", () => send());
    });
  `, { send() { return ++calls; } });
  const h = await rt.start(Job, {});
  const { state } = await rt.runtime.dispatchAndDrive(h.executionId, "go", {}, admit => {
    rt.storage.transactionSync(admit);
    assert.equal(rt.storage.get("SELECT status FROM _premier_steps")?.status, "RUNNING");
    rt.runtime.requestCancel(h.executionId);
  });
  assert.equal(state?.status, "CANCELLED");
  assert.equal(calls, 0);
  await rt.simulateEviction(h);
  await rt.clock.advance("1m");
  assert.equal(h.status()?.status, "CANCELLED");
  assert.equal(calls, 0);
});

test("a crash after event and intent commit recovers the same provider key and charge", async t => {
  const { rt, h, calls, steps, checkCharges, recover } = await parked(t);
  await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 }, admit => {
    rt.storage.transactionSync(admit);
    throw new Error("lost after admission");
  }), /lost after admission/);
  assert.equal(calls.length, 0);
  assert.deepEqual(steps().map(r => r.status), ["RUNNING"]);
  const key = steps()[0].idempotency_key;
  assert.ok(key);
  assert.equal(rt.storage.get("SELECT wait_label FROM _premier_fibers")?.wait_label, "first");
  assert.equal(rt.storage.get("SELECT consumed FROM _premier_events")?.consumed, 1);
  assert.notEqual(rt.storage.alarmAtMs, null);
  checkCharges(1);
  await recover();
  assert.equal(calls[0].key, key);
  assert.equal(rt.storage.get("SELECT wait_label FROM _premier_fibers")?.wait_label, null);
});

for (const move of [false, true]) {
  test(`a prepared intent can upgrade only with the original provider key (moved=${move})`, async t => {
    const { rt, h, calls, steps, Job } = await parked(t);
    await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 }, admit => {
      rt.storage.transactionSync(admit);
      throw new Error("lost after admission");
    }), /lost after admission/);
    const key = steps()[0].idempotency_key;
    const target = { ...Job, replayPlanHash: "rplan:changed" };
    if (move) {
      const meta = Job.meta as { checkpoints: { label: string; resume_pc: number }[] };
      target.meta = { ...meta, checkpoints: meta.checkpoints.map(c => c.label === "first" ? { ...c, resume_pc: c.resume_pc + 1 } : c) };
    }
    const runtime = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
    runtime.register(target);
    runtime.registerUpgradeLens(premier.upgrade({
      workflow: Job.name, from: Job.replayPlanHash!, to: target.replayPlanHash,
    }, state => state));
    const state = await runtime.driveTurn(h.executionId);
    if (move) {
      assert.equal(state?.error?.code, "PREMIER_E_UPGRADE_FAILED");
      assert.deepEqual(calls, []);
    } else {
      assert.equal(state?.result, 42);
      assert.equal(calls[0].key, key);
    }
  });
}

test("a failed second intent keeps the first receipt and retries only the unfinished step", async t => {
  const { rt, h, calls, steps, checkCharges, recover } = await parked(t);
  rt.storage.exec(`CREATE TEMP TRIGGER stop_second BEFORE INSERT ON _premier_steps
    WHEN NEW.step_key LIKE '%:second' BEGIN SELECT RAISE(ABORT, 'second intent interrupted'); END`);
  await assert.rejects(rt.deliverEvent(h, "go", { n: 40 }), /second intent interrupted/);
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  assert.deepEqual(steps().map(r => r.status), ["COMPLETED"]);
  assert.notEqual(rt.storage.alarmAtMs, null);
  checkCharges(1);
  rt.storage.exec("DROP TRIGGER stop_second");
  await recover();
});

test("a failed combined retry frame keeps only the first receipt and charge", async t => {
  const { rt, h, calls, steps, checkCharges, recover } = await parked(t);
  rt.storage.exec(`CREATE TEMP TRIGGER stop_frame BEFORE UPDATE OF slots_cde ON _premier_fibers
    WHEN NEW.wait_kind='Retry' AND NEW.wait_label='second'
    BEGIN SELECT RAISE(ABORT, 'next frame interrupted'); END`);
  await assert.rejects(rt.deliverEvent(h, "go", { n: 40 }), /next frame interrupted/);
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  assert.deepEqual(steps().map(r => r.status), ["COMPLETED"]);
  assert.equal(rt.storage.get("SELECT wait_label FROM _premier_fibers")?.wait_label, "first");
  assert.notEqual(rt.storage.alarmAtMs, null);
  checkCharges(1);
  rt.storage.exec("DROP TRIGGER stop_frame");
  await recover();
});

test("a lost acknowledgement after the second intent never repeats the first provider", async t => {
  const { rt, h, calls, steps, checkCharges, recover } = await parked(t);
  const transaction = rt.storage.transactionSync.bind(rt.storage);
  let armed = true;
  rt.storage.transactionSync = <T>(fn: () => T) => {
    const value = transaction(fn);
    if (armed && !rt.storage.txDepth && steps()[1]?.status === "RUNNING") {
      armed = false;
      crash();
    }
    return value;
  };
  await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 }), isCrash);
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  assert.deepEqual(steps().map(r => r.status), ["COMPLETED", "RUNNING"]);
  const key = steps()[1].idempotency_key;
  assert.ok(key);
  assert.equal(rt.storage.get("SELECT wait_label FROM _premier_fibers")?.wait_label, "second");
  checkCharges(2);
  await recover();
  assert.equal(calls[1].key, key);
});

test("cancellation after host admission prevents dispatch of the prepared effect", async t => {
  const { rt, h, calls } = await parked(t);
  const billing = () => rt.storage.get("SELECT wake_count, bill_turns_delta FROM _premier_executions")!;
  const before = billing();
  const { state } = await rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 }, admit => {
    rt.storage.transactionSync(admit);
    rt.runtime.requestCancel(h.executionId);
  });
  assert.equal(state?.status, "CANCELLED");
  assert.deepEqual(calls, []);
  assert.equal(billing().wake_count, Number(before.wake_count) + 1);
  assert.equal(billing().bill_turns_delta, Number(before.bill_turns_delta) + 1);
});

for (const phase of ["before-step", "after-run", "after-step"] as const) {
  test(`ordinary dispatch preserves the ${phase} crash hook and its billing boundary`, async t => {
    // After the step its receipt is stored, and nothing runs twice.
    const { rt, h, calls, steps, recover } = await parked(t, undefined, phase === "after-step" ? STORED : undefined);
    rt.faults.crashOnce(`${phase}:first`);
    assert.equal(await rt.deliverEvent(h, "go", { n: 40 }), true);
    assert.deepEqual(calls.map(c => c.label), phase === "before-step" ? [] : ["first"]);
    assert.deepEqual(steps().map(r => r.status), [phase === "after-step" ? "COMPLETED" : "RUNNING"]);
    await recover(phase === "after-run");
  });
}

for (const race of ["cancel", "event"]) {
  test(`a concurrent ${race} cannot dispatch the next step from a stale frame`, async t => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { rt, h, calls, steps, checkCharges } = await parked(t, () => {
      entered.resolve();
      return release.promise;
    });
    const driving = rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 });
    await Promise.race([entered.promise, driving.then(() => assert.fail("provider did not start"))]);
    try {
      assert.deepEqual(steps().map(r => r.status), ["RUNNING"]);
      if (race === "cancel") rt.runtime.requestCancel(h.executionId);
      else assert.equal(await rt.deliverEvent(h, "go", { n: 99 }), false);
    } finally {
      release.resolve();
    }
    const { woke, state } = await driving;
    assert.ok(woke);
    assert.equal(state?.status, race === "cancel" ? "CANCELLED" : "COMPLETED");
    assert.deepEqual(calls.map(c => c.value), race === "cancel" ? [40] : [40, 41]);
    assert.equal(steps().length, calls.length);
    checkCharges(calls.length);
    if (race === "event") {
      assert.equal(await h.result(), 42);
      assert.equal(rt.storage.get("SELECT count(*) AS n FROM _premier_events WHERE consumed=1")?.n, 1);
    }
  });
}
