// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createMockCloudflareDoState, createTestRuntime } from "../src/index.ts";

test("affected row counts survive eviction and exec clears transaction statements", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  rt.storage.exec("CREATE TABLE counts (n INTEGER PRIMARY KEY)");
  const prepare = t.mock.method(rt.storage.db, "prepare");
  const savepoints = () => prepare.mock.calls.filter(call => /^SAVEPOINT\b/.test(call.arguments[0])).length;
  const insert = () => rt.runtime.storage.transactionSync(() =>
    rt.runtime.storage.run("INSERT OR IGNORE INTO counts VALUES (?)", [1]) as { changes: number });
  assert.equal(rt.runtime.storage.reportsChanges, true);
  assert.equal(insert().changes, 1);
  assert.equal(insert().changes, 0);
  assert.equal(savepoints(), 1);
  rt.storage.exec("SELECT 1");
  await rt.simulateEviction();
  assert.equal(rt.runtime.storage.reportsChanges, true);
  assert.equal(insert().changes, 0);
  assert.equal(savepoints(), 2);
});

test("nested savepoints restore the corresponding KV, alarm and SQL state", t => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  storage.exec("CREATE TABLE example(value TEXT)");
  storage.kv.put("key", { n: 1 });
  storage.setAlarm(10);
  assert.throws(() => storage.transactionSync(() => {
    storage.transactionSync(() => {
      storage.kv.put("key", { n: 2 });
      storage.run("INSERT INTO example VALUES ('nested')");
      storage.setAlarm(20);
    });
    assert.throws(() => storage.transactionSync(() => {
      storage.kv.delete("key");
      storage.run("DELETE FROM example");
      storage.deleteAlarm();
      throw Error("inner");
    }), /inner/);
    assert.equal(storage.alarmAtMs, 20);
    assert.deepEqual(storage.kv.get("key"), { n: 2 });
    assert.equal(storage.get("SELECT value FROM example")?.value, "nested");
    storage.kv.put("other", "outer");
    throw Error("outer");
  }), /outer/);
  assert.equal(storage.alarmAtMs, 10);
  assert.deepEqual(storage.kv.snapshot(), { key: { n: 1 } });
  assert.equal(storage.all("SELECT * FROM example").length, 0);
  assert.equal(storage.txDepth, 0);
});

test("KV rollback includes direct test mutations and preserves reference semantics", t => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  storage.kv.put("key", 1);
  storage.transactionSync(() => {
    assert.throws(() => storage.transactionSync(() => {
      storage.kvMap.set("key", 2);
      throw Error("inner");
    }), /inner/);
    assert.equal(storage.kv.get("key"), 1);
    storage.kv.put("key", 3);
  });
  const raw = storage.kvMap;
  assert.throws(() => storage.transactionSync(() => {
    raw.clear();
    assert.equal(storage.kv.get("key"), undefined);
    throw Error("outer");
  }), /outer/);
  assert.equal(storage.kv.get("key"), 3);
});

test("a host-owned savepoint cannot contain a test adapter commit", t => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  storage.exec("SAVEPOINT host");
  assert.throws(() => storage.transactionSync(() => storage.setAlarm(123)), /transaction/i);
  assert.equal(storage.alarmAtMs, null);
  assert.equal(storage.txDepth, 0);
  storage.exec("RELEASE host");
  storage.transactionSync(() => storage.setAlarm(456));
  assert.equal(storage.alarmAtMs, 456);
});
