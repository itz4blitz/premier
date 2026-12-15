// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { observe } from "../../../benchmarks/dispatch-metrics.ts";
import { decode } from "../../../packages/cde/src/index.ts";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { crash, isCrash, load } from "./helpers.ts";

async function parked(t: TestContext, peer: "none" | "untimed" | "timed") {
  const calls: string[] = [];
  const { Job, Nap } = await load(`
    export const Job = premier.durable({ name: "job" }, async ctx => {
      const event = await ctx.waitEvent("gate", "go");
      return await ctx.step("finish", s => effect(s.idempotencyKey, event));
    });
    export const Nap = premier.durable({ name: "nap" }, async ctx => {
      await ctx.sleep("rest", "1m");
      return "awake";
    });
  `, { effect(key: string, n: number) { calls.push(key); return n + 1; } });
  const dir = mkdtempSync(join(tmpdir(), "premier-siblings-"));
  const path = join(dir, "cell.sqlite");
  let storage = openNodeSqliteStorage(path);
  t.after(() => { storage.close(); rmSync(dir, { recursive: true, force: true }); });
  function boot() {
    const runtime = new PremierCellRuntime({ storage, clock: { now: () => 1000 } });
    runtime.register(Job);
    runtime.register(Nap);
    return { storage, runtime };
  }
  function reopen() {
    storage.close();
    storage = openNodeSqliteStorage(path);
    return boot();
  }
  const { runtime } = boot();
  runtime.syncAlarm();
  runtime.startExecution("job", Job, {});
  const wait = await runtime.driveTurn("job");
  assert.ok(wait && wait.waitKind === "WaitEvent");
  assert.equal(Job.terminalSteps?.[wait.pc], undefined);
  assert.equal(Job.ordinaryTailV1?.(Job.step, wait.pc), true);
  if (peer !== "none") {
    runtime.startExecution("peer", peer === "timed" ? Nap : Job, {});
    assert.equal((await runtime.driveTurn("peer"))?.waitKind, peer === "timed" ? "Sleep" : "WaitEvent");
  }
  function checkReceipt() {
    assert.equal(calls.length, 1);
    const steps = storage.all("SELECT execution_id, status, idempotency_key, attempts, result_cde FROM _premier_steps");
    assert.deepEqual(steps.map(s => [s.execution_id, s.status, s.idempotency_key, s.attempts,
      decode(s.result_cde as Uint8Array, "STORAGE_LOCAL")]), [["job", "COMPLETED", calls[0], 1, 42]]);
    const events = storage.all("SELECT execution_id, event_key, consumed, payload_cde FROM _premier_events");
    assert.deepEqual(events.map(e => [e.execution_id, e.event_key, e.consumed,
      decode(e.payload_cde as Uint8Array, "STORAGE_LOCAL")]), [["job", "go", 1, 41]]);
  }
  return { reopen, checkReceipt };
}

for (const peer of ["none", "untimed", "timed"] as const) {
  test(`ordinary wake after file reopen preserves the cell deadline (peer = ${peer})`, async t => {
    const { reopen, checkReceipt } = await parked(t, peer);
    const { storage, runtime } = reopen();
    const deadline = peer === "timed" ? 61_000 : null;
    assert.equal(storage.getAlarm(), deadline);
    const writes = observe(storage);
    runtime.syncAlarm();
    assert.equal((await runtime.dispatchAndDrive("job", "go", 41)).state?.result, 42);
    assert.equal(writes.writeCommits, 2);
    assert.equal(writes.autocommitWrites, 0);
    const cold = reopen();
    // Check the previous owner's committed deadline before syncAlarm can repair it.
    assert.equal(cold.storage.getAlarm(), deadline);
    assert.equal(cold.runtime.getExecutionState("job")?.result, 42);
    if (peer !== "none") {
      const state = cold.runtime.getExecutionState("peer");
      assert.equal(state?.waitKind, peer === "timed" ? "Sleep" : "WaitEvent");
      assert.equal(state?.wakeAtMs, deadline);
    }
    checkReceipt();
  });
}

test("a crash deleting the last alarm rolls back completion but preserves the effect receipt", async t => {
  const { reopen, checkReceipt } = await parked(t, "untimed");
  const { storage, runtime } = reopen();
  runtime.syncAlarm();
  const remove = storage.deleteAlarm.bind(storage);
  storage.deleteAlarm = () => {
    assert.equal(storage.inTransaction, true);
    remove();
    assert.equal(storage.getAlarm(), null);
    crash();
  };
  await assert.rejects(runtime.dispatchAndDrive("job", "go", 41), isCrash);
  const retry = reopen();
  assert.notEqual(retry.storage.getAlarm(), null);
  assert.equal(retry.runtime.getExecutionState("job")?.status, "RUNNING");
  checkReceipt();
  retry.runtime.syncAlarm();
  await retry.runtime.alarm();
  const done = reopen();
  assert.equal(done.runtime.getExecutionState("job")?.result, 42);
  assert.equal(done.runtime.getExecutionState("peer")?.waitKind, "WaitEvent");
  assert.equal(done.storage.getAlarm(), null);
  checkReceipt();
});

test("a crash restoring a sleeping peer's alarm preserves the receipt and recovery wake", async t => {
  const { reopen, checkReceipt } = await parked(t, "timed");
  const { storage, runtime } = reopen();
  runtime.syncAlarm();
  const set = storage.setAlarm.bind(storage);
  storage.setAlarm = at => {
    set(at);
    if (at !== 61_000) return;
    assert.equal(storage.inTransaction, true);
    assert.equal(runtime.getExecutionState("job")?.status, "COMPLETED");
    assert.equal(storage.getAlarm(), 61_000);
    crash();
  };
  await assert.rejects(runtime.dispatchAndDrive("job", "go", 41), isCrash);
  const retry = reopen();
  assert.equal(retry.storage.getAlarm(), 1000);
  assert.equal(retry.runtime.getExecutionState("job")?.status, "RUNNING");
  assert.equal(retry.runtime.getExecutionState("peer")?.wakeAtMs, 61_000);
  checkReceipt();
  retry.runtime.syncAlarm();
  await retry.runtime.alarm();
  const done = reopen();
  assert.equal(done.storage.getAlarm(), 61_000);
  assert.equal(done.runtime.getExecutionState("peer")?.wakeAtMs, 61_000);
  assert.equal(done.runtime.getExecutionState("job")?.result, 42);
  checkReceipt();
});
