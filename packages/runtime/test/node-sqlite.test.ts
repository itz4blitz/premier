// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { PremierCellRuntime, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY, SqliteStatements } from "@premierdev/runtime";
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

test("newFilePageSize rejects invalid sizes before creating the file", t => {
  const dir = mkdtempSync(join(tmpdir(), "premier-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "cell.sqlite");
  for (const newFilePageSize of [-512, 0, 256, 513, 1024.5, 3072, 131072, NaN, Infinity]) {
    assert.throws(() => openNodeSqliteStorage(path, { newFilePageSize }).close(), RangeError, String(newFilePageSize));
    assert.equal(existsSync(path), false);
  }
});

test("newFilePageSize preserves the existing page size, alarm, data and exclusive WAL ownership on reopen", t => {
  const dir = mkdtempSync(join(tmpdir(), "premier-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const newFilePageSize of [512, 2048, 65536]) {
    const path = join(dir, newFilePageSize + ".sqlite");
    const first = openNodeSqliteStorage(path, { newFilePageSize });
    try {
      assert.equal(first.get("PRAGMA page_size")?.page_size, newFilePageSize);
      first.transactionSync(() => {
        first.kv.put("progress", { step: 42 });
        first.setAlarm(1234);
      });
    } finally { first.close(); }
    // SQLite stores 65536 as 1 in the two-byte page size field.
    const header = () => readFileSync(path).readUInt16BE(16);
    const stored = header();
    assert.equal(stored, newFilePageSize === 65536 ? 1 : newFilePageSize);
    const reopened = openNodeSqliteStorage(path, { newFilePageSize: 4096 });
    try {
      assert.equal(reopened.get("PRAGMA page_size")?.page_size, newFilePageSize);
      assert.equal(reopened.get("PRAGMA journal_mode")?.journal_mode, "wal");
      assert.equal(reopened.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(reopened.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
      assert.throws(() => openNodeSqliteStorage(path, { newFilePageSize: 8192 }).close(), /locked|busy/i);
      assert.equal(reopened.getAlarm(), 1234);
      assert.deepEqual(reopened.kv.get("progress"), { step: 42 });
    } finally { reopened.close(); }
    assert.equal(header(), stored);
  }
});

test("Node reopens a WAL after process exit and recovers only committed work", t => {
  const dir = mkdtempSync(join(tmpdir(), "premier-wal-"));
  const path = join(dir, "cell.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./fixtures/exit-in-transaction.ts", import.meta.url)), path],
    { encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 23, child.stderr);
  const storage = openNodeSqliteStorage(path);
  try {
    assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
    assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
    assert.equal(storage.getAlarm(), 123);
    assert.equal(storage.kv.get("progress"), "committed");
  } finally {
    storage.close();
  }
});

test("statement pressure retains reused SQL, while exec and reopened connections start cold", t => {
  const db = new DatabaseSync(":memory:");
  const prepare = t.mock.method(db, "prepare");
  const log: string[] = [];
  const storage = new SqliteStatements(db, sql => log.push(sql));
  t.after(() => storage.close());
  const query = "SELECT * FROM tasks WHERE id = ?";
  const count = () => prepare.mock.calls.filter(call => call.arguments[0] === query).length;
  storage.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY, state TEXT); INSERT INTO tasks VALUES (1,'open'),(2,'done')");
  storage.prepare(query);
  for (let i = 0; i < 1000; i++) {
    assert.equal(storage.get("SELECT " + i + " AS value")?.value, i);
    assert.equal(storage.get(query, [1 + i % 2])?.state, i % 2 ? "done" : "open");
  }
  assert.equal(count(), 1);
  assert.equal(log.filter(sql => sql === query).length, 1000);
  storage.run("UPDATE tasks SET state = ? WHERE id = ?", ["changed", 1]);
  assert.equal(storage.get(query, [1])?.state, "changed");
  storage.exec("ALTER TABLE tasks ADD COLUMN added INTEGER DEFAULT 17");
  assert.equal(storage.get(query, [1])?.added, 17);
  assert.equal(count(), 2);
  storage.exec("");
  assert.equal(storage.all(query, [2])[0].state, "done");
  assert.equal(count(), 3);
  const cold = new SqliteStatements(db);
  assert.equal(cold.get(query, [3]), undefined);
  assert.equal(count(), 4);
});

test("nested transactions reuse one pair of controls and roll back only the innermost level", t => {
  const open = cellFile(t);
  const storage = open();
  assert.ok(storage instanceof SqliteStatements);
  const prepare = t.mock.method(storage.db, "prepare");
  const controls = () => prepare.mock.calls.filter(c => /^(SAVEPOINT|RELEASE) /.test(c.arguments[0])).length;
  storage.transactionSync(() => {
    storage.kv.put("key", "outer");
    assert.throws(() => storage.transactionSync(() => {
      storage.kv.put("key", "middle");
      assert.throws(() => storage.transactionSync(() => {
        storage.kv.put("key", "inner");
        throw Error("inner rollback");
      }), /inner rollback/);
      assert.equal(storage.kv.get("key"), "middle");
      storage.transactionSync(() => storage.setAlarm(1000));
      throw Error("middle rollback");
    }), /middle rollback/);
    assert.equal(storage.kv.get("key"), "outer");
    assert.equal(storage.getAlarm(), null);
    storage.transactionSync(() => storage.setAlarm(2000));
  });
  assert.equal(controls(), 2);
  storage.exec("SELECT 1");
  storage.transactionSync(() => storage.transactionSync(() => storage.setAlarm(3000)));
  assert.equal(controls(), 4, "exec invalidates even transaction statements");
  storage.close();
  const reopened = open();
  assert.equal(reopened.kv.get("key"), "outer");
  assert.equal(reopened.getAlarm(), 3000);
});

test("an SQLite transaction-wide rollback poisons its callers until all levels unwind", t => {
  const storage = cellFile(t)();
  storage.setAlarm(42);
  storage.exec(`CREATE TABLE aborts (n INTEGER);
    CREATE TRIGGER stop BEFORE INSERT ON aborts BEGIN SELECT RAISE(ROLLBACK, 'abort all'); END`);
  assert.throws(() => storage.transactionSync(() => {
    storage.setAlarm(43);
    assert.throws(() => storage.transactionSync(() => {
      storage.transactionSync(() => storage.run("INSERT INTO aborts VALUES (1)"));
    }), /abort all/);
    assert.throws(() => storage.setAlarm(44), /abort all/);
  }), /abort all/);
  assert.equal(storage.getAlarm(), 42);
  storage.transactionSync(() => storage.setAlarm(45));
  assert.equal(storage.getAlarm(), 45);
});

test("reconciling identical alarm and KV values on warm and cold SQLite avoids writes", t => {
  const open = cellFile(t);
  let storage = open();
  const changes = () => Number(storage.get("SELECT total_changes() AS n")?.n);
  const sync = () => storage.transactionSync(() => {
    storage.setAlarm(3000);
    storage.kv.put("key", { x: 1n });
  });
  sync();
  const baseline = changes();
  sync();
  assert.equal(changes(), baseline);
  storage.close();
  storage = open();
  assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
  const reopened = changes();
  sync();
  assert.equal(changes(), reopened);
  assert.throws(() => storage.transactionSync(() => {
    storage.setAlarm(5000);
    storage.kv.put("key", { x: 2n });
    throw Error("rollback");
  }), /rollback/);
  assert.equal(storage.getAlarm(), 3000);
  assert.deepEqual(storage.kv.get("key"), { x: 1n });
  storage.setAlarm(5000);
  storage.kv.put("key", { x: 2n });
  storage.close();
  storage = open();
  assert.equal(storage.getAlarm(), 5000);
  assert.deepEqual(storage.kv.get("key"), { x: 2n });
});

test("a pristine file keeps its lock and can retry a rolled-back first transaction", t => {
  const open = cellFile(t);
  const storage = open();
  const tables = () => storage.all("SELECT name FROM sqlite_schema WHERE name GLOB '_premier_node_*'");
  assert.throws(open, /locked|busy/i);
  assert.equal(storage.getAlarm(), null);
  assert.equal(storage.kv.get("first"), undefined);
  assert.equal(tables().length, 0);
  assert.throws(() => storage.transactionSync(() => {
    storage.transactionSync(() => storage.kv.put("first", "discard"));
    storage.setAlarm(987);
    assert.equal(tables().length, 2);
    throw Error("retry");
  }), /retry/);
  assert.equal(tables().length, 0);
  assert.equal(storage.kv.get("first"), undefined);
  assert.equal(storage.getAlarm(), null);
  storage.kv.put("first", "saved");
  storage.setAlarm(321);
  storage.close();
  const reopened = open();
  assert.equal(reopened.kv.get("first"), "saved");
  assert.equal(reopened.getAlarm(), 321);
});

test("reopening a partially initialized Node file restores either missing adapter table", t => {
  const open = cellFile(t);
  const first = open();
  first.kv.put("prior", 1);
  first.setAlarm(42);
  first.exec("DROP TABLE _premier_node_kv");
  first.close();

  const second = open();
  assert.equal(second.getAlarm(), 42);
  assert.equal(second.kv.get("prior"), undefined);
  second.kv.put("next", 2);
  second.exec("DROP TABLE _premier_node_alarm");
  second.close();

  const third = open();
  assert.equal(third.getAlarm(), null);
  assert.equal(third.kv.get("next"), 2);
  third.setAlarm(43);
  assert.throws(open, /locked|busy/i);
  third.close();
  assert.equal(open().getAlarm(), 43);
});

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

test("a new host distinguishes an idle untimed wait from timers, leases and retention", async t => {
  const { Gate } = await load(`
    export const Gate = premier.durable({ name: "cold-gate" }, async ctx => {
      await ctx.waitEvent("hold", "go");
      return 42;
    });
  `);
  const open = cellFile(t);
  const boot = (retentionMs = 0) => {
    const storage = open();
    const runtime = new PremierCellRuntime({ storage, clock: { now: () => 1000 }, retentionMs });
    runtime.register(Gate);
    runtime.syncAlarm();
    return { runtime, storage };
  };
  const first = boot();
  first.runtime.startExecution("one", Gate, null);
  assert.equal((await first.runtime.driveTurn("one"))?.waitKind, "WaitEvent");
  first.storage.setAlarm(2000);
  first.storage.close();
  const parked = boot();
  assert.equal(parked.storage.getAlarm(), null);
  parked.storage.run("INSERT INTO _premier_timers(timer_id,execution_id,kind,due_at_ms) VALUES ('a','one','external',3000)");
  parked.storage.run("INSERT INTO _premier_leases(limiter_key,lease_id,tenant_id,kind,expires_at_ms) VALUES ('pool','b','tenant',0,4000)");
  parked.storage.close();
  const timed = boot();
  assert.equal(timed.storage.getAlarm(), 3000);
  timed.storage.run("UPDATE _premier_timers SET fired=1");
  timed.storage.close();
  const leased = boot();
  assert.equal(leased.storage.getAlarm(), 4000);
  leased.runtime.deliverEvent("one", "go", null);
  assert.equal((await leased.runtime.driveTurn("one"))?.status, "COMPLETED");
  assert.equal(leased.storage.getAlarm(), 4000, "completion must preserve the lease");
  leased.storage.run("DELETE FROM _premier_leases");
  leased.storage.close();
  const retained = boot(60_000);
  assert.equal(retained.storage.getAlarm(), 61_001);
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

for (const action of ["ABORT", "ROLLBACK"]) {
  test(`Node reopens after a nested ${action} with only committed writes`, t => {
    const open = cellFile(t);
    const storage = open();
    assert.equal(storage.nestedSavepoints, true);
    storage.setAlarm(123);
    storage.exec(`CREATE TEMP TRIGGER interrupt BEFORE DELETE ON _premier_node_alarm
      BEGIN SELECT RAISE(${action}, 'interrupted delete'); END`);
    const commit = () => storage.transactionSync(() => {
      storage.kv.put("receipt", 42);
      assert.throws(() => storage.transactionSync(() => {
        storage.kv.put("checkpoint", 43);
        storage.deleteAlarm();
      }), /interrupted delete/);
      if (action === "ROLLBACK") {
        assert.throws(() => storage.kv.put("stray", 1), /interrupted delete/);
      }
    });
    if (action === "ROLLBACK") assert.throws(commit, /interrupted delete/);
    else commit();
    storage.transactionSync(() => storage.kv.put("later", 1));
    storage.close();
    const reopened = open();
    assert.equal(reopened.kv.get("receipt"), action === "ABORT" ? 42 : undefined);
    assert.equal(reopened.kv.get("checkpoint"), undefined);
    assert.equal(reopened.kv.get("stray"), undefined);
    assert.equal(reopened.kv.get("later"), 1);
    assert.equal(reopened.getAlarm(), 123);
  });
}
