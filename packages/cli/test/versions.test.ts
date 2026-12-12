// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { BOOTSTRAP_SQL } from "../../runtime/src/bootstrap-schema.ts";

const cli = path.resolve(import.meta.dirname, "../src/cli.ts");
const old = "sha256:" + "a".repeat(64);
const next = "sha256:" + "b".repeat(64);
const run = (...args: string[]) => spawnSync(process.execPath, [cli, "versions", ...args], { encoding: "utf8" });

test("versions CLI uses an explicit existing cell, keeps reads read-only, and enforces drain gates across processes", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-versions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "cell.sqlite");
  const call = (...args: string[]) => run(...args, "--db", file, "--json");
  assert.equal(call("ls").status, 2);
  assert.equal(fs.existsSync(file), false);
  const db = new DatabaseSync(file);
  db.exec(BOOTSTRAP_SQL);
  db.prepare("INSERT INTO _premier_executions(execution_id,durable_name,bundle_hash,created_at_ms,updated_at_ms) VALUES('txn','orders',?,1,1)").run(old);
  db.close();
  const bytes = fs.readFileSync(file);
  const list = call("ls");
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout)[0].references.executions, 1);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(call("drain", "bad").status, 2);
  assert.equal(call("prune", old, "--force").status, 2);
  assert.equal(call("prune", old).status, 3);
  assert.equal(call("drain", old).status, 0);
  assert.equal(call("register", next).status, 0);
  const requested = call("migrate", old, next, "--lens", "ordersV2");
  assert.equal(requested.status, 0, requested.stderr);
  assert.equal(JSON.parse(requested.stdout).migration.target, next);
  assert.equal(JSON.parse(call("inspect", old).stdout).status, "draining");
  const prune = call("prune", old);
  assert.equal(prune.status, 3);
  assert.match(prune.stderr, /GRACE/);
  const checked = new DatabaseSync(file);
  try {
    assert.throws(() => checked.prepare("INSERT INTO _premier_executions(execution_id,durable_name,bundle_hash,created_at_ms,updated_at_ms) VALUES('late','orders',?,1,1)").run(old), /DRAIN/);
  } finally {
    checked.close();
  }
});
