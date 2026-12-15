// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PremierCellRuntime, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY } from "@premierdev/runtime";
import { openNodeSqliteStorage } from "@premierdev/runtime/node-sqlite";
import { load } from "../../../tests/e2e/runtime/helpers.ts";

function cellFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "premier-node-"));
  const path = join(dir, "cell.sqlite");
  const handles = new Set<ReturnType<typeof openNodeSqliteStorage>>();
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const handle = openNodeSqliteStorage(path);
    handles.add(handle);
    return handle;
  };
}

test("Node SQLite keeps exclusive ownership between writes and rolls back SQL, KV and alarms together", t => {
  const open = cellFile(t);
  const storage = open();
  assert.throws(open, /locked|busy/i);
  storage.exec("CREATE TABLE example (n INTEGER)");
  const original = { n: 10n, bytes: new Uint8Array([1, 2]) };
  storage.transactionSync(() => {
    storage.kv.put("value", original);
    storage.setAlarm(42);
    storage.run("INSERT INTO example VALUES (1)");
    assert.throws(() => storage.transactionSync(() => {
      storage.kv.delete("value");
      storage.deleteAlarm();
      storage.run("DELETE FROM example");
      throw Error("nested");
    }), /nested/);
    assert.deepEqual(storage.kv.get("value"), original);
    assert.equal(storage.getAlarm(), 42);
  });
  assert.throws(() => storage.transactionSync(() => {
    storage.transactionSync(() => {
      storage.kv.put("value", "discard");
      storage.setAlarm(100);
      storage.run("UPDATE example SET n=2");
    });
    throw Error("outer");
  }), /outer/);
  assert.throws(() => storage.transactionSync(async () => storage.deleteAlarm()), /synchronous callback/);
  assert.throws(open, /locked|busy/i);
  storage.close();
  const reopened = open();
  assert.deepEqual(reopened.kv.get("value"), original);
  assert.equal(reopened.getAlarm(), 42);
  assert.equal(reopened.get("SELECT n FROM example")?.n, 1);
  reopened.deleteAlarm();
  reopened.kv.delete("value");
  reopened.close();
  const last = open();
  assert.equal(last.getAlarm(), null);
  assert.equal(last.kv.get("value"), undefined);
});

test("a compiled timed workflow resumes on a fresh Node SQLite connection exactly at its persisted deadline", async t => {
  const { Remind } = await load(`
    export const Remind = premier.durable({ name: "remind" }, async (ctx, name) => {
      const start = await ctx.now();
      await ctx.sleep("pause", "1s");
      return { name, start };
    });
  `);
  const open = cellFile(t);
  let now = 5000;
  const boot = () => {
    const storage = open();
    const runtime = new PremierCellRuntime({ storage, clock: { now: () => now } });
    runtime.register(Remind);
    runtime.syncAlarm();
    return { runtime, storage };
  };
  const first = boot();
  first.runtime.startExecution("one", Remind, "Ada");
  assert.equal((await first.runtime.driveTurn("one"))?.waitKind, "Sleep");
  assert.equal(first.storage.getAlarm(), 6000);
  first.storage.close();
  now = 5999;
  const cold = boot();
  assert.equal(cold.storage.kv.get(SCHEMA_WATERMARK_KEY), SCHEMA_VERSION);
  assert.equal(cold.storage.getAlarm(), 6000);
  await cold.runtime.alarm();
  assert.equal(cold.runtime.getExecutionState("one")?.status, "RUNNING");
  now++;
  await cold.runtime.alarm();
  assert.equal(cold.runtime.getExecutionState("one")?.status, "COMPLETED");
  assert.deepEqual(cold.runtime.getExecutionState("one")?.result, { name: "Ada", start: 5000 });
  assert.equal(cold.storage.getAlarm(), null);
  cold.storage.close();
  const final = boot();
  assert.equal(final.runtime.getExecutionState("one")?.status, "COMPLETED");
  assert.equal(final.storage.getAlarm(), null);
});
