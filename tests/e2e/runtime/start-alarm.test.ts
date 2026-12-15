// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PremierCellRuntime, SqliteStatements } from "../../../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const { Echo, Nap } = await load(`
  export const Echo = premier.durable({ name: "start-echo" }, async (ctx, input) => input);
  export const Nap = premier.durable({ name: "start-nap" }, async ctx => {
    await ctx.sleep("short", "1s");
    return "awake";
  });
`);

function cellFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "premier-start-"));
  const path = join(dir, "cell.sqlite");
  let storage = openNodeSqliteStorage(path);
  t.after(() => { storage.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = 1000;
  const boot = () => {
    // Do not call syncAlarm here. Inspect what the previous owner committed.
    const runtime = new PremierCellRuntime({ storage, clock: { now: () => now } });
    runtime.register(Echo);
    runtime.register(Nap);
    return { storage, runtime };
  };
  return {
    ...boot(),
    reopen(at = now) {
      storage.close();
      now = at;
      storage = openNodeSqliteStorage(path);
      return boot();
    },
  };
}

test("a direct start commits the ready root and recovery alarm together before the first turn", async t => {
  const cell = cellFile(t);
  const { storage, runtime } = cell;
  assert.ok(storage instanceof SqliteStatements);
  const writes: boolean[] = [];
  const setAlarm = storage.setAlarm.bind(storage);
  storage.setAlarm = at => {
    writes.push(storage.db.isTransaction);
    setAlarm(at);
  };
  runtime.startExecution("order", Echo, 42);
  assert.deepEqual(writes, [true]);
  assert.equal(storage.getAlarm(), 31_000);
  const cold = cell.reopen(31_000);
  assert.equal(cold.storage.getAlarm(), 31_000);
  assert.equal(cold.storage.get("SELECT status FROM _premier_fibers WHERE fiber_id='root'")?.status, "READY");
  await cold.runtime.alarm();
  assert.equal(cold.runtime.getExecutionState("order")?.result, 42);
  assert.equal(cold.storage.getAlarm(), null);
});

test("warm and cold starts preserve a sleeping peer's earlier deadline", async t => {
  const cell = cellFile(t);
  cell.runtime.startExecution("peer", Nap, null);
  assert.equal((await cell.runtime.driveTurn("peer"))?.waitKind, "Sleep");
  assert.equal(cell.storage.getAlarm(), 2000);
  cell.runtime.startExecution("warm", Echo, 1);
  assert.equal(cell.storage.getAlarm(), 2000);
  const cold = cell.reopen(1500);
  cold.runtime.startExecution("cold", Echo, 2);
  assert.equal(cold.storage.getAlarm(), 2000);
  const due = cell.reopen(2000);
  assert.equal(due.storage.getAlarm(), 2000);
  await due.runtime.alarm();
  assert.equal(due.runtime.getExecutionState("peer")?.result, "awake");
  assert.equal(due.runtime.getExecutionState("warm")?.result, 1);
  assert.equal(due.runtime.getExecutionState("cold")?.result, 2);
});

test("an alarm write that throws after updating SQLite rolls back the entire start", t => {
  const cell = cellFile(t);
  const setAlarm = cell.storage.setAlarm.bind(cell.storage);
  cell.storage.setAlarm = at => {
    setAlarm(at);
    throw Error("alarm interrupted");
  };
  assert.throws(() => cell.runtime.startExecution("order", Echo, 42), /alarm interrupted/);
  const cold = cell.reopen();
  assert.equal(cold.storage.getAlarm(), null);
  assert.equal(cold.runtime.getExecutionState("order"), null);
  assert.equal(cold.storage.get("SELECT 1 FROM _premier_fibers"), undefined);
  cold.runtime.startExecution("order", Echo, 42);
  assert.equal(cold.storage.getAlarm(), 31_000);
});

test("an outer rollback cannot leave a cached alarm that suppresses the next start", t => {
  const cell = cellFile(t);
  assert.throws(() => cell.storage.transactionSync(() => {
    cell.runtime.startExecution("discard", Echo, 1);
    assert.equal(cell.storage.getAlarm(), 31_000);
    throw Error("abort outer transaction");
  }), /abort outer transaction/);
  assert.equal(cell.storage.getAlarm(), null);
  cell.runtime.startExecution("keep", Echo, 2);
  const cold = cell.reopen();
  assert.equal(cold.runtime.getExecutionState("discard"), null);
  assert.equal(cold.runtime.getExecutionState("keep")?.status, "RUNNING");
  assert.equal(cold.storage.getAlarm(), 31_000);
});

test("a rolled-back start cannot hide an earlier debounce deadline", t => {
  const cell = cellFile(t);
  const { runtime, storage } = cell;
  const job = { key: "order", tenantId: runtime.tenantId, targetName: Echo.name, payload: 42 };
  runtime.schedules.debounce({ ...job, period: "120s" });
  assert.equal(storage.getAlarm(), 121_000);
  assert.throws(() => storage.transactionSync(() => {
    runtime.startExecution("discard", Echo, 1);
    assert.equal(storage.getAlarm(), 31_000);
    throw Error("abort outer transaction");
  }), /abort outer transaction/);
  assert.equal(storage.getAlarm(), 121_000);
  const updated = runtime.schedules.debounce({ ...job, period: "60s" });
  assert.equal(updated.nextFireMs, 61_000);
  assert.equal(cell.reopen().storage.getAlarm(), updated.nextFireMs);
});

test("a nontransactional host publishes the start alarm after committing its root", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const writes: unknown[] = [];
  const runtime = new PremierCellRuntime({
    clock: rt.clock,
    storage: {
      ...rt.runtime.storage,
      transactionalAlarms: undefined,
      setAlarm(at) {
        const root = rt.storage.get("SELECT status FROM _premier_fibers WHERE execution_id='order'");
        writes.push([rt.storage.txDepth, root?.status, at]);
      },
    },
  });
  runtime.startExecution("order", Echo, 42);
  assert.deepEqual(writes, [[0, "READY", rt.clock.now() + 30_000]]);
});
