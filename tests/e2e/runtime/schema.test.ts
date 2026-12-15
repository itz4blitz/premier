// SPDX-License-Identifier: MIT OR Apache-2.0
// Schema versions: ordered migration steps in one transaction, a watermark that only moves up, and a
// refusal to run on a database written by newer code.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import {
  MIGRATIONS,
  PremierCellRuntime,
  SCHEMA_VERSION,
  SCHEMA_WATERMARK_KEY,
  ensureRuntimeSchema,
  type DoStorageAdapter,
} from "../../../packages/runtime/src/index.ts";
import { createMockCloudflareDoState } from "../../../packages/testing/src/index.ts";

const columns = (s: DoStorageAdapter, table: string) => s.all(`SELECT name FROM pragma_table_info('${table}')`).map((r) => r.name);

test("F16: a fresh database has the same schema and seed rows as all incremental migrations without rebuilding tables", t => {
  const { storage, close } = createMockCloudflareDoState();
  const reference = createMockCloudflareDoState();
  t.after(close);
  t.after(() => reference.close());
  const started = performance.now();
  ensureRuntimeSchema(reference.storage, [...MIGRATIONS]);
  const migrated = performance.now();
  assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
  assert.equal(ensureRuntimeSchema(storage), true);
  t.diagnostic(`incremental ${(migrated - started).toFixed(2)}ms, fresh ${(performance.now() - migrated).toFixed(2)}ms`);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), SCHEMA_VERSION);
  assert.ok(columns(storage, "_premier_fibers").includes("slots_cde"));
  assert.equal(ensureRuntimeSchema(storage), false, "nothing to do the second time");
  const schema = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
  const expected = reference.storage.all(schema);
  assert.deepEqual(storage.all(schema), expected);
  for (const { type, name } of expected) {
    if (type !== "table") continue;
    assert.deepEqual(storage.all(`SELECT * FROM "${name}"`), reference.storage.all(`SELECT * FROM "${name}"`));
  }
  assert.ok(!storage.sqlLog.some(sql => /\b(?:ALTER|DROP) TABLE\b/i.test(sql)), "empty cells should create the final tables directly");
});

test("a new Node cell bootstraps directly without replacing the adapter's KV and alarm tables", t => {
  const directory = mkdtempSync(join(tmpdir(), "premier-bootstrap-"));
  const storage = openNodeSqliteStorage(join(directory, "cell.sqlite"));
  t.after(() => {
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  });
  storage.setAlarm(100);
  storage.kv.put("saved", { value: 1n });
  const exec = t.mock.method(storage, "exec");
  assert.equal(ensureRuntimeSchema(storage), true);
  assert.equal(ensureRuntimeSchema(storage), false);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), SCHEMA_VERSION);
  assert.deepEqual(storage.kv.get("saved"), { value: 1n });
  assert.equal(storage.getAlarm(), 100);
  assert.ok(!exec.mock.calls.some(call => /\b(?:ALTER|DROP) TABLE\b/i.test(call.arguments[0])));
});

test("a runtime table alongside adapter metadata prevents direct schema bootstrap", t => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  storage.exec("CREATE TABLE _premier_node_alarm(slot INTEGER PRIMARY KEY, deadline INTEGER)");
  storage.exec("CREATE TABLE _premier_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  storage.run("INSERT INTO _premier_meta VALUES ('custom', 'retained')");
  assert.equal(ensureRuntimeSchema(storage), true);
  assert.equal(storage.get("SELECT value FROM _premier_meta WHERE key='custom'")?.value, "retained");
  assert.ok(storage.sqlLog.some(sql => /\bALTER TABLE\b/i.test(sql)));
});

test("migration 17 keeps queued timers and separates application KV from runtime metadata", t => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  ensureRuntimeSchema(storage, MIGRATIONS.slice(0, 16));
  storage.run("INSERT INTO _premier_timers(timer_id, execution_id, kind, due_at_ms) VALUES ('t', 'one', 'notify', 10)");
  ensureRuntimeSchema(storage);
  assert.equal(storage.get("SELECT generation FROM _premier_timers WHERE timer_id='t' AND fired=0")?.generation, 0);
  assert.ok(columns(storage, "_premier_channel_tickets").includes("auth_scope"));
  storage.run("INSERT INTO _premier_app_kv (key, value) VALUES ('test', 'app')");
  assert.equal(storage.get("SELECT value FROM _premier_meta WHERE key='test'"), undefined);
});

test("a database at migration 13 keeps pending outbox work through upgrades and a restart", t => {
  const { storage, close } = createMockCloudflareDoState();
  t.after(close);
  ensureRuntimeSchema(storage, MIGRATIONS.slice(0, 13));
  storage.run(`INSERT INTO _premier_outbox
    (idempotency_key, execution_id, target_kind, target_ref, payload_cde, status, available_at_ms)
    VALUES ('invoice-42', 'order-42', 'event', 'invoice', X'01', 'PENDING', 1000)`);
  ensureRuntimeSchema(storage);
  assert.equal(ensureRuntimeSchema(storage), false);
  assert.equal(storage.get("SELECT status FROM _premier_outbox WHERE idempotency_key='invoice-42'")?.status, "PENDING");
  assert.ok(columns(storage, "_premier_events").includes("target_fiber_id"));
  assert.ok(columns(storage, "_premier_mutation_chunks").includes("data"));
});

test("F16: a database stamped by newer code is refused and its watermark is left alone", () => {
  const { storage, close } = createMockCloudflareDoState();
  ensureRuntimeSchema(storage);
  storage.kv.put(SCHEMA_WATERMARK_KEY, SCHEMA_VERSION + 1);
  assert.throws(
    () => new PremierCellRuntime({ storage, clock: { now: () => 0 } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_SCHEMA_NEWER",
  );
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), SCHEMA_VERSION + 1);
  close();
});

test("F16: only the steps a database is missing run, in order, and a failing step rolls the whole upgrade back", () => {
  const { storage, close } = createMockCloudflareDoState();
  const ran: string[] = [];
  const v1 = (s: DoStorageAdapter) => { ran.push("v1"); s.exec("CREATE TABLE t (a INTEGER)"); };
  const v2 = (s: DoStorageAdapter) => { ran.push("v2"); s.exec("ALTER TABLE t ADD COLUMN b INTEGER"); };
  const v3 = (s: DoStorageAdapter) => { ran.push("v3"); s.exec("ALTER TABLE t ADD COLUMN c INTEGER"); };
  const broken = () => { throw new Error("step failed"); };

  ensureRuntimeSchema(storage, [v1]);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 1);

  assert.throws(() => ensureRuntimeSchema(storage, [v1, v2, broken]), /step failed/);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 1, "the watermark moves only when every step committed");
  assert.deepEqual(columns(storage, "t"), ["a"], "v2 was rolled back with the failed step");

  ran.length = 0;
  assert.equal(ensureRuntimeSchema(storage, [v1, v2, v3]), true);
  assert.deepEqual(ran, ["v2", "v3"], "v1 is not run again");
  assert.deepEqual(columns(storage, "t"), ["a", "b", "c"]);
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 3);

  // Older code (two steps) against this version-3 database: refused, never stamped back down.
  assert.throws(() => ensureRuntimeSchema(storage, [v1, v2]), (e: unknown) => (e as { code?: string }).code === "PREMIER_E_SCHEMA_NEWER");
  assert.equal(storage.kv.get(SCHEMA_WATERMARK_KEY), 3);
  close();
});
