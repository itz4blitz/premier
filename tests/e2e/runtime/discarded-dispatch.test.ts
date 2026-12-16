// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { decode } from "../../../packages/cde/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

const labels = ["first", "second", "third"];
const source = `
  export const Job = premier.durable({ name: "discarded-dispatch" }, async ctx => {
    await ctx.waitEvent("gate", "go");
    await ctx.step("first", s => effect("first", s.idempotencyKey));
    await ctx.step("second", s => effect("second", s.idempotencyKey));
    return await ctx.step("third", s => effect("third", s.idempotencyKey));
  });
`;

async function parked(t: TestContext, pauseSecond?: () => Promise<void>) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const steps = () => rt.storage.all(
    "SELECT step_key, idempotency_key, status, attempts, runs, result_cde FROM _premier_steps ORDER BY rowid",
  );
  const calls: { label: string; key: string }[] = [];
  const { Job } = await load(source, {
    async effect(label: string, key: string) {
      assert.equal(rt.storage.txDepth, 0, "the intent commits before the provider runs");
      const rows = steps();
      const intent = rows.at(-1)!;
      assert.equal(intent.status, "RUNNING");
      assert.equal(intent.idempotency_key, key);
      assert.ok(String(intent.step_key).endsWith(":" + label));
      assert.equal(intent.result_cde, null);
      assert.ok(rows.slice(0, -1).every(row => row.status === "COMPLETED"));
      calls.push({ label, key });
      if (label === "second") await pauseSecond?.();
      return { label };
    },
  });
  const h = await rt.start(Job, {}, { executionId: "job" });
  assert.equal(h.status()?.waitKind, "WaitEvent");
  let pc = h.status()!.pc;
  for (const label of labels) {
    const step = Job.dispatchSteps?.[pc];
    assert.ok(step, "missing dispatch descriptor for " + label);
    assert.equal(step.label, label);
    assert.equal(step.eventSlot, null);
    if (label === "third") assert.ok(step.resultSlot);
    else assert.equal(step.resultSlot, null);
    pc = step.pc;
  }
  const charges = () => rt.storage.get("SELECT total_steps, bill_steps_delta FROM _premier_executions")!;
  const before = charges();
  function checkReceipts(n: number) {
    const rows = steps();
    assert.deepEqual(calls.map(c => c.label), labels.slice(0, n));
    assert.equal(new Set(calls.map(c => c.key)).size, n);
    assert.deepEqual(rows.map(row => row.idempotency_key), calls.map(c => c.key));
    for (const [i, row] of rows.entries()) {
      assert.equal(row.status, "COMPLETED");
      assert.equal(row.attempts, 1);
      assert.deepEqual(decode(row.result_cde as Uint8Array, "STORAGE_LOCAL"), { label: labels[i] });
    }
    assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
    assert.equal(charges().total_steps, Number(before.total_steps) + n);
    assert.equal(charges().bill_steps_delta, Number(before.bill_steps_delta) + n);
  }
  async function recover() {
    await rt.simulateEviction(h);
    await rt.clock.advance("1m");
    assert.deepEqual(await h.result(), { label: "third" });
    checkReceipts(3);
    assert.equal(rt.storage.alarmAtMs, null);
  }
  return { rt, h, calls, steps, checkReceipts, recover };
}

test("discarded results hand off three providers in four wake commits", async t => {
  const { rt, h, steps, checkReceipts } = await parked(t);
  const transaction = rt.storage.transactionSync.bind(rt.storage);
  const commits: unknown[][] = [];
  rt.storage.transactionSync = <T>(fn: () => T) => {
    const result = transaction(fn);
    if (!rt.storage.txDepth) commits.push(steps().map(row => row.status));
    return result;
  };
  assert.equal(await rt.deliverEvent(h, "go", { ignored: true }), true);
  assert.deepEqual(commits, [
    ["RUNNING"],
    ["COMPLETED", "RUNNING"],
    ["COMPLETED", "COMPLETED", "RUNNING"],
    ["COMPLETED", "COMPLETED", "COMPLETED"],
  ]);
  assert.deepEqual(await h.result(), { label: "third" });
  checkReceipts(3);
  assert.equal(rt.storage.alarmAtMs, null);
});

test("a failed second intent preserves the discarded first receipt across eviction", async t => {
  const { rt, h, steps, checkReceipts, recover } = await parked(t);
  rt.storage.exec(`CREATE TEMP TRIGGER stop_second BEFORE INSERT ON _premier_steps
    WHEN NEW.step_key LIKE '%:second' BEGIN SELECT RAISE(ABORT, 'second intent interrupted'); END`);
  await assert.rejects(rt.deliverEvent(h, "go", {}), /second intent interrupted/);
  checkReceipts(1);
  const [first] = steps();
  assert.notEqual(rt.storage.alarmAtMs, null);
  rt.storage.exec("DROP TRIGGER stop_second");
  await recover();
  assert.deepEqual(steps()[0], first);
});

test("a lost acknowledgement reuses the committed second key without repeating the first provider", async t => {
  const { rt, h, calls, steps, recover } = await parked(t);
  const transaction = rt.storage.transactionSync.bind(rt.storage);
  let armed = true;
  rt.storage.transactionSync = <T>(fn: () => T) => {
    const result = transaction(fn);
    if (armed && !rt.storage.txDepth && steps()[1]?.status === "RUNNING") {
      armed = false;
      crash();
    }
    return result;
  };
  await assert.rejects(rt.runtime.dispatchAndDrive(h.executionId, "go", {}), isCrash);
  assert.deepEqual(calls.map(c => c.label), ["first"]);
  const [first, second] = steps();
  assert.equal(first.status, "COMPLETED");
  assert.equal(second.status, "RUNNING");
  await recover();
  assert.equal(calls[1].key, second.idempotency_key);
  assert.deepEqual(steps()[0], first);
});

test("cancellation during a discarded second step keeps its receipt and blocks the third intent", async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { rt, h, checkReceipts } = await parked(t, () => {
    entered.resolve();
    return release.promise;
  });
  const driving = rt.runtime.dispatchAndDrive(h.executionId, "go", {});
  try {
    await Promise.race([entered.promise, driving.then(() => assert.fail("second provider did not start"))]);
    rt.runtime.requestCancel(h.executionId);
  } finally {
    release.resolve();
  }
  assert.equal((await driving).state?.status, "CANCELLED");
  checkReceipts(2);
  await rt.simulateEviction(h);
  await rt.clock.advance("1m");
  assert.equal(h.status()?.status, "CANCELLED");
  checkReceipts(2);
});
