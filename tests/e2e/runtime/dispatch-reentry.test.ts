// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

for (const boundary of ["alarm", "first", "second", "read"]) {
  for (const another of [false, true]) {
    test(`cancelling at ${boundary} from ${another ? "another" : "the same"} runtime suppresses undelivered effects`, async t => {
      const rt = await createTestRuntime();
      t.after(() => rt.close());
      const calls: string[] = [];
      const { Job } = await load(`
        export const Job = premier.durable({ name: "dispatch-reentry" }, async ctx => {
          const event = await ctx.waitEvent<{ n: number }>("gate", "go");
          const one = await ctx.step("first", () => effect("first", event.n));
          return await ctx.step("second", () => effect("second", one));
        });
      `, {
        effect(label: string, n: number) { calls.push(label); return n + 1; },
      });
      assert.deepEqual(Object.values(Job.dispatchSteps ?? {}).map(step => step.label).sort(), ["first", "second"]);
      const h = await rt.start(Job, {}, { executionId: "job" });
      const storage = rt.storage;
      const canceller = another ? new PremierCellRuntime({ storage, clock: rt.clock }) : rt.runtime;
      if (another) canceller.register(Job);

      let cancelled = false;
      function cancel() {
        if (cancelled) return;
        const row = storage.get("SELECT wait_label FROM _premier_fibers WHERE status='READY' AND wait_kind='Retry'");
        if (row?.wait_label !== (boundary === "second" ? "second" : "first")) return;
        cancelled = true;
        canceller.requestCancel(h.executionId);
        assert.equal(storage.get("SELECT status FROM _premier_fibers")?.status, "CANCELLING");
      }
      if (boundary === "read") {
        // An unrelated cancellation invalidates the first handoff. Cancel this
        // job as the adapter returns the otherwise valid revalidation row.
        const get = storage.get.bind(storage);
        storage.get = (sql, params) => {
          const row = get(sql, params);
          if (sql.includes("AND s.step_key=? AND s.status='RUNNING'")) cancel();
          return row;
        };
        const setAlarm = storage.setAlarm.bind(storage);
        let armed = true;
        storage.setAlarm = ms => {
          setAlarm(ms);
          if (armed) {
            armed = false;
            canceller.requestCancel("absent");
          }
        };
      } else if (boundary === "alarm") {
        const setAlarm = storage.setAlarm.bind(storage);
        storage.setAlarm = ms => {
          setAlarm(ms);
          cancel();
        };
      } else {
        const transaction = storage.transactionSync.bind(storage);
        storage.transactionSync = <T>(fn: () => T) => {
          const value = transaction(fn);
          if (!storage.txDepth) cancel();
          return value;
        };
      }

      const { state } = await rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 });
      assert.ok(cancelled, "the storage callback observed the prepared intent");
      assert.deepEqual(calls, boundary === "second" ? ["first"] : []);
      assert.equal(state?.status, "CANCELLED");
    });
  }
}

test("an unrelated cancellation leaves both provider charges and keys intact", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const calls: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "dispatch-unrelated" }, async ctx => {
      const event = await ctx.waitEvent<{ n: number }>("gate", "go");
      const one = await ctx.step("first", s => effect(s.idempotencyKey, event.n));
      return await ctx.step("second", s => effect(s.idempotencyKey, one));
    });
  `, { effect(key: string, n: number) { calls.push(key); return n + 1; } });
  const h = await rt.start(Job, {}, { executionId: "job" });
  await rt.start(Job, {}, { executionId: "a" });
  await rt.start(Job, {}, { executionId: "b" });
  const storage = rt.storage;
  const other = new PremierCellRuntime({ storage, clock: rt.clock });
  other.register(Job);
  const pending = ["a", "b"];
  const transaction = storage.transactionSync.bind(storage);
  storage.transactionSync = <T>(fn: () => T) => {
    const value = transaction(fn);
    if (!storage.txDepth && pending.length) {
      const phase = storage.get("SELECT wait_label FROM _premier_fibers WHERE execution_id='job' AND wait_kind='Retry'");
      if (phase?.wait_label === (pending.length === 2 ? "first" : "second")) other.requestCancel(pending.shift()!);
    }
    return value;
  };
  const { state } = await rt.runtime.dispatchAndDrive(h.executionId, "go", { n: 40 });
  assert.deepEqual(pending, []);
  assert.equal(state?.result, 42);
  assert.equal(calls.length, 2);
  const rows = storage.all("SELECT idempotency_key, runs, attempts FROM _premier_steps WHERE execution_id='job' ORDER BY rowid");
  assert.deepEqual(rows.map(r => [r.idempotency_key, r.runs, r.attempts]), calls.map(key => [key, 1, 1]));
  const exec = storage.get("SELECT total_steps, bill_steps_delta FROM _premier_executions WHERE execution_id='job'");
  assert.deepEqual([exec?.total_steps, exec?.bill_steps_delta], [3, 3]);
});
