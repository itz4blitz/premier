// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { BOOTSTRAP_SQL } from "../../runtime/src/bootstrap-schema.ts";

const cli = path.resolve(import.meta.dirname, "../src/cli.ts");
const hash = "sha256:" + "a".repeat(64);
const active = "INSERT INTO _premier_executions(execution_id,durable_name,bundle_hash,created_at_ms,updated_at_ms) VALUES('id','orders',?,1,1)";
function query<T>(file: string, fn: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-version-fleet-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["a", "b"].map(name => path.join(dir, name + ".sqlite"));
  for (const file of files) query(file, db => db.exec(BOOTSTRAP_SQL));
  const read = (index: number) => query(files[index], db => db.prepare("SELECT status,present,seq FROM _premier_versions WHERE bundle_hash=?").get(hash));
  const run = (status: number, time: number, ...args: string[]) => {
    const clock = "data:text/javascript," + encodeURIComponent("Date.now = () => " + time);
    const res = spawnSync(process.execPath, ["--import", clock, cli, "versions", ...args, "--db", files[1], "--db", files[0], "--json"],
      { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    assert.equal(res.status, status, res.error?.message ?? res.stdout + res.stderr);
    return res.status === 0 ? JSON.parse(res.stdout) : res.stderr;
  };
  return { files, read, run };
}

test("a multi-cell drain fences unused cells, checks all references, and enforces the longest grace exactly", t => {
  const { files, read, run } = fixture(t);
  query(files[1], db => db.prepare(active).run(hash));
  const before = run(0, 1, "ls");
  assert.equal(before.versions[0].status, "incomplete");
  assert.deepEqual(before.versions[0].missingCells.map((cell: { file: string }) => cell.file), [fs.realpathSync(files[0])]);
  assert.equal(before.versions[0].references.executions, 1);
  assert.equal(run(0, 2, "reconcile").cells.length, 2);
  query(files[1], db => db.exec("UPDATE _premier_version_config SET sync_interval_ms=60000"));
  const result = run(0, 10, "drain", hash);
  assert.equal(result.versions[0].status, "draining");
  assert.deepEqual(result.versions[0].missingCells, []);
  assert.equal(result.versions[0].retireAfterMs, 120010);
  query(files[0], db => assert.throws(() => db.prepare(active).run(hash), /DRAINING/));
  assert.match(run(3, 120010, "prune", hash), /REFERENCES/);
  assert.equal(read(0)?.status, "draining", "a later rejected cell must roll back earlier staged retirement");
  query(files[1], db => db.exec("UPDATE _premier_executions SET status='COMPLETED'"));
  assert.match(run(3, 120009, "prune", hash), /GRACE/);
  assert.equal(read(0)?.status, "draining");
  assert.equal(run(0, 120010, "prune", hash).versions[0].status, "retired");
  assert.equal(run(0, 120010, "prune", hash).versions[0].status, "retired");
});

test("reconciliation repairs presence once, queues the runtime sync edge and rejects duplicate cell identities", t => {
  const { files, read, run } = fixture(t);
  run(0, 1, "register", hash);
  query(files[0], db => {
    db.prepare(active).run(hash);
    db.exec("UPDATE _premier_version_config SET cell_id='a'; UPDATE _premier_versions SET present=0");
  });
  assert.equal(read(0)?.seq, 1);
  const result = run(0, 2, "reconcile");
  assert.equal(result.cells[0].cellId, "a");
  assert.equal(result.versions[0].present, true);
  assert.equal(read(0)?.seq, 2);
  run(0, 3, "reconcile");
  assert.equal(read(0)?.seq, 2);
  query(files[0], db => {
    const rows = db.prepare("SELECT idempotency_key FROM _premier_outbox WHERE target_kind='registry_sync'").all();
    assert.deepEqual(rows.map(row => row.idempotency_key), ["premier:version:presence:v1:" + JSON.stringify(["a", hash, 2])]);
  });
  query(files[1], db => db.exec("UPDATE _premier_version_config SET cell_id='a'"));
  assert.match(run(2, 4, "drain", hash), /Duplicate version registry cell ID/);
  assert.equal(read(0)?.status, "active");
});

test("a locked, missing, duplicated or fenced host prevents the entire update", t => {
  const { files, read, run } = fixture(t);
  run(0, 1, "register", hash, "--timeout-ms", "60000");
  for (const value of ["0", "60001", "3.5"]) assert.match(run(2, 2, "ls", "--timeout-ms", value), /Usage/);
  assert.match(run(2, 2, "ls", "--db", files[0]), /Duplicate cell/);
  query(files[1], db => {
    db.exec("BEGIN IMMEDIATE");
    assert.match(run(2, 3, "drain", hash, "--timeout-ms", "250"), /lock timeout/);
    db.exec("ROLLBACK");
  });
  assert.equal(read(0)?.status, "active");
  query(files[1], db => db.exec("INSERT OR REPLACE INTO _premier_meta(key,value) VALUES('op_mode','RESTORED_PAUSED')"));
  assert.match(run(3, 4, "drain", hash), /FENCED/);
  assert.equal(read(0)?.status, "active");
  fs.unlinkSync(files[1]);
  assert.match(run(2, 5, "drain", hash), /ENOENT/);
  assert.equal(fs.existsSync(files[1]), false);
  assert.equal(read(0)?.status, "active");
});
