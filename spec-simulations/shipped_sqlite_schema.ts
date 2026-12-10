// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: the schema the runtime really creates (packages/runtime/src/schema.ts), on node:sqlite.
import assert from "node:assert/strict";
import { MIGRATIONS, SCHEMA_VERSION, ensureRuntimeSchema } from "../packages/runtime/src/index.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";

const rt = await createTestRuntime();
const { storage } = rt;

// 1. Every migration step ran, and running the upgrade again changes nothing.
assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
const objects = () => storage.all(`SELECT type, name, sql FROM sqlite_master WHERE name LIKE '%premier%' ORDER BY name`);
const before = objects();
ensureRuntimeSchema(storage);
assert.deepEqual(objects(), before, "a second ensureRuntimeSchema must not change the schema");
assert.equal(storage.get(`PRAGMA integrity_check`)?.integrity_check, "ok");

const tables = before.filter((o) => o.type === "table").map((o) => String(o.name));
assert.ok(tables.includes("_premier_executions") && tables.includes("_premier_steps") && tables.includes("_premier_compensations"));
for (const o of before) assert.equal(/PRAGMA\s+user_version/i.test(String(o.sql ?? "")), false);

// 2. Cloudflare allows 100 columns per table.
let maxColumns = 0;
for (const t of tables) maxColumns = Math.max(maxColumns, storage.all(`PRAGMA table_info(${t})`).length);
assert.ok(maxColumns <= 100, `a table has ${maxColumns} columns`);
console.log(`PASS [schema]: version ${SCHEMA_VERSION}, ${tables.length} tables, widest ${maxColumns} columns, idempotent, integrity ok`);

// 3. Compensations unwind newest first by comp_seq, and one (execution, comp_key) is stored once.
storage.run(
  `INSERT INTO _premier_executions (execution_id, durable_name, bundle_hash, status, active_generation, wake_count, created_at_ms, updated_at_ms)
   VALUES ('ex1', 'wf', 'h', 'RUNNING', 1, 0, 0, 0)`,
);
const insertComp = (seq: number, key: string) =>
  storage.run(
    `INSERT OR IGNORE INTO _premier_compensations (execution_id, comp_seq, fiber_id, handler_name, label, args_cde, status, comp_key)
     VALUES ('ex1', ?, 'root', 'h', ?, x'00', 'PENDING', ?)`,
    [seq, key, key],
  );
insertComp(0, "a");
insertComp(1, "b");
insertComp(2, "b"); // the same registration again, as after a re-run of its block
const lifo = storage.all(`SELECT label FROM _premier_compensations WHERE execution_id = 'ex1' AND status = 'PENDING' ORDER BY comp_seq DESC`);
assert.deepEqual(lifo.map((r) => r.label), ["b", "a"]);
console.log("PASS [compensations]: newest-first order by comp_seq; a repeated registration is stored once");

rt.close();
console.log("ALL shipped SQLite schema checks passed");
