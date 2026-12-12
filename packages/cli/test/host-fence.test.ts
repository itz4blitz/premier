// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { fenceState } from "../src/host-fence.ts";
import { PremierCellRuntime } from "../../runtime/src/index.ts";
import { createWorkerdStorageAdapter } from "../../runtime/src/workerd-storage.ts";

function open(file: string) {
  const db = new DatabaseSync(file);
  const storage = {
    sql: {
      exec(query: string, ...args: unknown[]) {
        const rows = db.prepare(query).all(...args as SQLInputValue[]);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    kv: { put() { assert.fail("a stale KV mutation reached the backend"); } },
    setAlarm() { assert.fail("a stale alarm reached the backend"); },
  };
  return { db, storage, activate: (instance: string) => fenceState({ storage }, instance).storage };
}

test("a durable owner change fences stale writes, alarms, transactions and captured handlers, including A to B to A", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-fence-"));
  const file = path.join(dir, "cell.sqlite");
  const a = open(file);
  const b = open(file);
  t.after(() => { a.db.close(); b.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  a.db.exec("CREATE TABLE _premier_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
    "INSERT INTO _premier_meta VALUES ('boot_epoch', '7');" +
    "CREATE TABLE _premier_fibers(status TEXT, fencing_token INTEGER);" +
    "INSERT INTO _premier_fibers VALUES ('WAITING',2),('READY',23),('COMPLETED',5);" +
    "CREATE TABLE domain(value TEXT)");
  const tokens = () => b.db.prepare("SELECT fencing_token FROM _premier_fibers ORDER BY rowid").all().map(row => row.fencing_token);
  const first = a.activate("a");
  const stale = first.sql.exec;
  const write = "INSERT INTO domain VALUES (?)";
  stale(write, "first");
  assert.deepEqual(tokens(), [9, 24, 5]);
  a.activate("a"); // A cold isolate in the same workerd process keeps its lease.
  assert.deepEqual(tokens(), [9, 24, 5]);
  const second = b.activate("b");
  assert.deepEqual(tokens(), [10, 25, 5]);
  const fenced = { code: "PREMIER_E_STALE_HOST" };
  assert.throws(() => stale(write, "stale"), fenced);
  assert.throws(() => first.transactionSync(() => assert.fail("stale")), fenced);
  assert.throws(() => first.kv.put(), fenced);
  assert.throws(() => first.setAlarm(), fenced);
  second.sql.exec(write, "second");
  const third = a.activate("a");
  assert.deepEqual(tokens(), [11, 26, 5]);
  assert.throws(() => stale(write, "stale"), fenced);
  assert.throws(() => second.sql.exec(write, "stale"), fenced);
  third.sql.exec(write, "third");
  assert.deepEqual(b.db.prepare("SELECT * FROM domain ORDER BY rowid").all().map(row => row.value), ["first", "second", "third"]);
});

test("an empty activation creates no schema and a failed takeover rolls back both owner and boot epoch", t => {
  const { db, activate } = open(":memory:");
  t.after(() => db.close());
  const owner = activate("a");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master").get()!.n, 0);
  owner.sql.exec("CREATE TABLE _premier_meta(key TEXT PRIMARY KEY,value TEXT)");
  owner.sql.exec("CREATE TABLE _premier_fibers(status TEXT, fencing_token INTEGER)");
  owner.sql.exec("INSERT INTO _premier_fibers VALUES ('WAITING', 2)");
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON _premier_fibers BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(() => activate("b"), /injected failure/);
  assert.deepEqual(owner.sql.exec("SELECT value FROM _premier_meta ORDER BY key").toArray().map(row => row.value), ["1", "a:1"]);
});

test("a clustered runtime can purge tenant data and persist the final tombstone without fencing itself", async t => {
  const { db, storage: backend } = open(":memory:");
  t.after(() => db.close());
  const storage = { sql: backend.sql, transactionSync: backend.transactionSync, setAlarm() {}, deleteAlarm() {} };
  const adapter = (owner: string) => createWorkerdStorageAdapter(fenceState({ storage }, owner).storage);
  const first = adapter("first");
  const rt = new PremierCellRuntime({ storage: first, clock: { now: () => 1000 } });
  first.exec("CREATE TABLE customers(id TEXT); INSERT INTO customers VALUES('private')");
  rt.enterShredFence();
  rt.purgeAllData();
  assert.equal(rt.opMode, "SHREDDED");
  assert.equal(rt.bootEpoch, 1);
  const next = adapter("second");
  assert.equal(next.get("SELECT COUNT(*) AS n FROM customers")?.n, 0);
  assert.equal(next.get("SELECT value FROM _premier_meta WHERE key='op_mode'")?.value, "SHREDDED");
  assert.equal(next.get("SELECT value FROM _premier_meta WHERE key='boot_epoch'")?.value, "2");
  assert.throws(() => first.run("INSERT INTO customers VALUES ('stale')"), { code: "PREMIER_E_STALE_HOST" });
});
