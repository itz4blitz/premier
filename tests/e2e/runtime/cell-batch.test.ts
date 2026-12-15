// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { IsolateMemoryLeaseTable } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

async function setup(t: TestContext, cancelSecond = false, memoryLeaseTable?: IsolateMemoryLeaseTable) {
  const rt = await createTestRuntime({ clockStartMs: 1000, memoryLeaseTable });
  t.after(() => rt.close());
  const { storage } = rt;
  const calls: { key: string; amount: number }[] = [];
  const { Bill, Add } = await load(`
    export const Bill = premier.durable({ name: "bill" }, async ctx => {
      const data = await ctx.waitEvent("gate", "go");
      return await ctx.step("send", s => provider(s.idempotencyKey, data.amount));
    });
    export const Add = premier.durable({ name: "add" }, async ctx => {
      const data = await ctx.waitEvent("gate", "go");
      return await ctx.step("add", () => data.amount + 1);
    });
  `, {
    provider(key: string, amount: number) {
      assert.equal(storage.inTransaction, false);
      calls.push({ key, amount });
      if (calls.length === 1) {
        // Both intents and the pure receipt must already be durable.
        assert.equal(storage.get("SELECT count(*) AS n FROM _premier_events WHERE consumed=1")?.n, 3);
        assert.deepEqual(storage.all("SELECT execution_id, status FROM _premier_steps ORDER BY execution_id")
          .map(r => [r.execution_id, r.status]), [["one", "RUNNING"], ["pure", "COMPLETED"], ["two", "RUNNING"]]);
        if (cancelSecond) rt.runtime.requestCancel("two");
      }
      return amount + 1;
    },
  });
  const one = await rt.start(Bill, {}, { executionId: "one" });
  const pure = await rt.start(Add, {}, { executionId: "pure" });
  const two = await rt.start(Bill, {}, { executionId: "two" });
  assert.equal(Bill.dispatchSteps?.[one.status()!.pc]?.label, "send");
  assert.equal(Add.terminalSteps?.[pure.status()!.pc]?.label, "add");
  const jobs = [one, pure, two];
  const events: { executionId: string; eventName: string; payload: unknown }[] =
    jobs.map(({ executionId }, i) => ({ executionId, eventName: "go", payload: { amount: 40 + i } }));
  const persisted = () => ({
    executions: storage.all("SELECT * FROM _premier_executions ORDER BY execution_id"),
    fibers: storage.all("SELECT * FROM _premier_fibers ORDER BY execution_id"),
    events: storage.all("SELECT * FROM _premier_events"),
    steps: storage.all("SELECT * FROM _premier_steps"),
    alarm: storage.alarmAtMs,
  });
  return { rt, storage, calls, events, jobs, persisted };
}

test("a batch commits ordinary intents and a terminal result before dispatch and settles in input order", async t => {
  const { rt, storage, calls, events } = await setup(t);
  const results = await rt.runtime.dispatchWaitingBatch(events);
  assert.deepEqual(results.map(r => r.status === "fulfilled" && [r.value?.executionId, r.value?.status, r.value?.result]),
    [["one", "COMPLETED", 41], ["pure", "COMPLETED", 42], ["two", "COMPLETED", 43]]);
  const keys = storage.all("SELECT idempotency_key FROM _premier_steps WHERE execution_id != 'pure' ORDER BY execution_id");
  assert.deepEqual(calls, [{ key: keys[0].idempotency_key, amount: 40 }, { key: keys[1].idempotency_key, amount: 42 }]);
  assert.notEqual(calls[0].key, calls[1].key);
  assert.equal(storage.get("SELECT count(*) AS n FROM _premier_steps WHERE status='COMPLETED' AND attempts=1")?.n, 3);
  assert.equal(storage.get(`SELECT count(*) AS n FROM _premier_executions WHERE wake_count=2 AND bill_turns_delta=2
    AND total_steps=2 AND bill_steps_delta=2`)?.n, 3);
  assert.equal(storage.alarmAtMs, null);
});

test("the first provider can cancel the second committed intent before dispatch", async t => {
  const { rt, storage, calls, events } = await setup(t, true);
  const results = await rt.runtime.dispatchWaitingBatch(events);
  assert.deepEqual(results.map(r => r.status === "fulfilled" && r.value?.status), ["COMPLETED", "COMPLETED", "CANCELLED"]);
  await rt.simulateEviction();
  assert.deepEqual(calls.map(c => c.amount), [40]);
  assert.equal(storage.get("SELECT attempts FROM _premier_steps WHERE execution_id='two'")?.attempts, 0);
  assert.equal(rt.runtime.getExecutionState("two")?.status, "CANCELLED");
});

test("a post-commit checkpoint failure rejects only its own entry and keeps its receipt", async t => {
  const { rt, storage, calls, events, jobs } = await setup(t);
  storage.exec(`CREATE TEMP TRIGGER abort_checkpoint BEFORE UPDATE ON _premier_executions
    WHEN NEW.execution_id='one' AND NEW.status='COMPLETED' BEGIN SELECT RAISE(ABORT, 'interrupted checkpoint'); END`);
  const results = await rt.runtime.dispatchWaitingBatch(events);
  assert.ok(results[0].status === "rejected");
  assert.match(results[0].reason.message, /interrupted checkpoint/);
  assert.deepEqual(results.slice(1).map(r => r.status === "fulfilled" && r.value?.result), [42, 43]);
  assert.equal(storage.get("SELECT count(*) AS n FROM _premier_steps WHERE status='COMPLETED'")?.n, 3);
  storage.exec("DROP TRIGGER abort_checkpoint");
  await rt.simulateEviction();
  await rt.clock.advance("1m");
  assert.deepEqual(await Promise.all(jobs.map(j => j.result())), [41, 42, 43]);
  assert.deepEqual(calls.map(c => c.amount), [40, 42]);
});

for (const mode of ["missing", "duplicate", "oversize", "intent", "alarm", "outer"] as const) {
  test(`batch admission leaves every wait unchanged on failure (${mode})`, async t => {
    const { rt, storage, calls, events, persisted } = await setup(t);
    const before = persisted();
    if (mode === "missing") events[2].executionId = "absent";
    if (mode === "duplicate") events[2].executionId = "one";
    if (mode === "oversize") events[2].payload = { amount: 42, padding: "a".repeat(4097) };
    if (mode === "intent") storage.exec(`CREATE TEMP TRIGGER abort_intent BEFORE INSERT ON _premier_steps
      WHEN NEW.execution_id='two' BEGIN SELECT RAISE(ABORT, 'rejected second intent'); END`);
    if (mode === "alarm") {
      const set = storage.setAlarm.bind(storage);
      storage.setAlarm = at => { set(at); throw Error("alarm refused"); };
    }
    if (mode === "outer") {
      const tx = storage.transactionSync.bind(storage);
      storage.transactionSync = <T>(fn: () => T) => storage.inTransaction ? tx(fn) : tx(() => {
        fn();
        throw Error("outer interrupted");
      });
    }
    const reason = mode === "intent" ? /rejected second intent/ : mode === "alarm" ? /alarm refused/
      : mode === "outer" ? /outer interrupted/ : /batch/i;
    await assert.rejects(rt.runtime.dispatchWaitingBatch(events), reason);
    assert.deepEqual(calls, []);
    assert.deepEqual(persisted(), before);
  });
}

test("a batch reserves all decoded frames together and releases them on rollback", async t => {
  const table = new IsolateMemoryLeaseTable({ maxPerDoBytes: 41_000 });
  const { rt, calls, events, persisted } = await setup(t, false, table);
  const before = persisted();
  await assert.rejects(rt.runtime.dispatchWaitingBatch(events), /batch|memory/i);
  assert.equal(table.totalBytes(), 0);
  assert.deepEqual(persisted(), before);
  assert.deepEqual(calls, []);
  const [single] = await rt.runtime.dispatchWaitingBatch([events[1]]);
  assert.equal(single.status, "fulfilled");
  assert.equal(table.totalBytes(), 0);
});

test("a host-owned SQLite transaction cannot admit a batch", async t => {
  const { rt, storage, calls, events, persisted } = await setup(t);
  const before = persisted();
  storage.db.exec("BEGIN");
  try {
    await assert.rejects(rt.runtime.dispatchWaitingBatch(events), /batch/i);
    assert.deepEqual(persisted(), before);
  } finally { storage.db.exec("ROLLBACK"); }
  assert.deepEqual(calls, []);
});

test("eviction after batch commit recovers both providers under their original keys", async t => {
  const { rt, storage, calls, events, jobs } = await setup(t);
  const tx = storage.transactionSync.bind(storage);
  storage.transactionSync = <T>(fn: () => T) => {
    if (storage.inTransaction) return tx(fn);
    tx(fn);
    storage.transactionSync = tx;
    throw Error("committed and interrupted");
  };
  await assert.rejects(rt.runtime.dispatchWaitingBatch(events), /committed and interrupted/);
  assert.equal(calls.length, 0);
  assert.notEqual(storage.alarmAtMs, null);
  const keys = storage.all("SELECT idempotency_key FROM _premier_steps WHERE status='RUNNING' AND attempts=0")
    .map(row => row.idempotency_key).sort();
  assert.equal(keys.length, 2);
  await rt.simulateEviction();
  await rt.clock.advance("1m");
  assert.deepEqual(await Promise.all(jobs.map(j => j.result())), [41, 42, 43]);
  assert.deepEqual(calls.map(c => c.key).sort(), keys);
  assert.equal(storage.alarmAtMs, null);
});

test("batch admission rejects null or non-object event entries without mutating waits", async t => {
  const { rt, calls, events, persisted } = await setup(t);
  const before = persisted();
  await assert.rejects(rt.runtime.dispatchWaitingBatch([null as never]), /batch/i);
  await assert.rejects(rt.runtime.dispatchWaitingBatch([events[0], undefined as never]), /batch/i);
  assert.deepEqual(calls, []);
  assert.deepEqual(persisted(), before);
});

test("ordinary pure-tail wakes return hydrated JS results from dispatchAndDrive and dispatchWaitingBatch", async t => {
  const rt = await createTestRuntime({ clockStartMs: 1000 });
  t.after(() => rt.close());
  const { Add } = await load(`
    export const Add = premier.durable({ name: "add-ordinary" }, async ctx => {
      const data = await ctx.waitEvent("gate", "go");
      return await ctx.step("add", () => ({ total: data.amount + 1 }));
    });
  `);
  const ordinary = { ...Add, terminalSteps: undefined };
  await rt.start(ordinary, {}, { executionId: "single" });
  await rt.start(ordinary, {}, { executionId: "batched" });
  const one = await rt.runtime.dispatchAndDrive("single", "go", { amount: 40 });
  assert.deepEqual(one.state?.result, { total: 41 });
  const [two] = await rt.runtime.dispatchWaitingBatch([{ executionId: "batched", eventName: "go", payload: { amount: 41 } }]);
  assert.equal(two.status, "fulfilled");
  assert.deepEqual(two.value?.result, { total: 42 });
});
