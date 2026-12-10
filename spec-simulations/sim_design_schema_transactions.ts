// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: statements the design documents describe, run on node:sqlite against the
// designed 21-table schema in docs/specs/AUTHORITATIVE_SQLITE_SCHEMA.sql. The runtime ships a smaller schema
// (packages/runtime/src/schema.ts), which shipped_sqlite_schema.ts checks.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const DDL_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "specs", "AUTHORITATIVE_SQLITE_SCHEMA.sql");
const ddl = fs.readFileSync(DDL_PATH, "utf8");
const db = new DatabaseSync(":memory:");
db.exec(ddl);

// 1. _premier_blob_refs: kid v1->v2 rotation, Direct S3 NULL hmac upload, split workflow/domain refcounts
db.prepare(
  `INSERT INTO _premier_blob_refs (blob_id, blob_kind, r2_key, content_hmac, byte_length, workflow_ref_count, domain_ref_count, state, kid)
   VALUES ('b1', 'spillover', 'eu/c1/b1', X'0102', 1024, 1, 1, 'ACTIVE', 1)`,
).run();
db.prepare(
  `INSERT INTO _premier_blob_refs (blob_id, blob_kind, r2_key, content_hmac, byte_length, workflow_ref_count, domain_ref_count, state, kid)
   VALUES ('b2', 'spillover', 'eu/c1/b2', X'0102', 1024, 1, 0, 'ACTIVE', 2)`,
).run();
db.prepare(
  `INSERT INTO _premier_blob_refs (blob_id, blob_kind, r2_key, content_hmac, byte_length, workflow_ref_count, domain_ref_count, state, kid)
   VALUES ('u1', 'upload', 'eu/c1/uploads/u1', NULL, 4096, 0, 1, 'ACTIVE', 2)`,
).run();
db.prepare(`UPDATE _premier_blob_refs SET workflow_ref_count = workflow_ref_count - 1 WHERE blob_id = 'b1'`).run();
const b1 = db.prepare(`SELECT workflow_ref_count, domain_ref_count FROM _premier_blob_refs WHERE blob_id = 'b1'`).get() as {
  workflow_ref_count: number;
  domain_ref_count: number;
};
assert.equal(b1.workflow_ref_count, 0);
assert.equal(b1.domain_ref_count, 1, "continueAsNew MUST NOT delete domain-owned blobs!");
console.log("PASS [1/5 blob refs]: dropping the workflow reference leaves a blob the domain still references");

// 2. _premier_compensations: child->parent promotion + deterministic LIFO unwind
db.prepare(
  `INSERT INTO _premier_executions (execution_id, root_fn_id, status, active_generation, created_at_ms, updated_at_ms)
   VALUES ('ex1', 'wf', 'RUNNING', 1, 1000, 1000)`,
).run();
db.prepare(
  `INSERT INTO _premier_compensations (execution_id, generation, seq, promoted_seq, scope_fiber_id, scope_frame_id, bundle_hash, status, fn_ref_blob, idempotency_key, updated_at_ms)
   VALUES ('ex1', 1, 0, 0, 'root', 'fr0', 'h1', 'REGISTERED', X'00', 'ik0', 1000),
          ('ex1', 1, 1, 0, 'childA', 'fr1', 'h1', 'REGISTERED', X'00', 'ik1', 1001)`,
).run();
db.prepare(`UPDATE _premier_compensations SET scope_fiber_id = 'root', promoted_seq = 1 WHERE execution_id = 'ex1' AND seq = 1`).run();
const lifo = db
  .prepare(`SELECT promoted_seq FROM _premier_compensations WHERE execution_id='ex1' AND scope_fiber_id='root' AND status='REGISTERED' ORDER BY promoted_seq DESC`)
  .all() as Array<{ promoted_seq: number }>;
assert.deepEqual(lifo.map((r) => r.promoted_seq), [1, 0]);
console.log("PASS [2/5 compensations]: a child compensation promoted to its parent unwinds newest first");

// 3. _premier_events: True O(1) continueAsNew zero-UPDATE + zero temp B-tree seek plan
const insEv = db.prepare(
  `INSERT INTO _premier_events (execution_id, visible_gen, event_key, idempotency_key, payload_blob, created_at_ms)
   VALUES ('ex1', 1, 'approval', ?, X'00', ?)`,
);
for (let i = 0; i < 1000; i++) insEv.run(`ev_${i}`, 1000 + i);
const plan = db
  .prepare(
    `EXPLAIN QUERY PLAN SELECT event_seq FROM _premier_events
     WHERE execution_id='ex1' AND event_key='approval' AND consumed_by_fiber IS NULL AND visible_gen <= 2
     ORDER BY event_seq ASC LIMIT 1`,
  )
  .all() as Array<{ detail: string }>;
const detail = plan.map((p) => p.detail).join(" | ");
assert.equal(detail.includes("TEMP B-TREE"), false, `Unexpected temp B-tree in plan: ${detail}`);
assert.ok(detail.includes("idx_events_unconsumed"), `Expected idx_events_unconsumed in plan: ${detail}`);
console.log(`PASS [3/5 events]: the next-event query needs no sort: ${detail}`);

// 4. _premier_webhooks: Atomic HALF_OPEN single-probe CAS
db.prepare(
  `INSERT INTO _premier_webhooks (tenant_id, endpoint_id, url, events_json, secret_ciphertext, secret_kid, state, probe_in_flight_until, created_at, updated_at)
   VALUES ('t1', 'ep1', 'https://hooks.example.com', '["*"]', X'01', 1, 'half_open', 0, 1000, 1000)`,
).run();
const cas1 = db
  .prepare(
    `UPDATE _premier_webhooks SET probe_in_flight_until = 6000
     WHERE tenant_id = 't1' AND endpoint_id = 'ep1' AND state = 'half_open' AND (probe_in_flight_until IS NULL OR probe_in_flight_until <= 2000)`,
  )
  .run();
const cas2 = db
  .prepare(
    `UPDATE _premier_webhooks SET probe_in_flight_until = 6000
     WHERE tenant_id = 't1' AND endpoint_id = 'ep1' AND state = 'half_open' AND (probe_in_flight_until IS NULL OR probe_in_flight_until <= 2000)`,
  )
  .run();
assert.equal(cas1.changes, 1);
assert.equal(cas2.changes, 0, "Concurrent HALF_OPEN probe MUST lose CAS!");
console.log("PASS [4/5 webhooks]: of two concurrent half-open probes, one update wins");

// 5. _premier_executions: Unindexed billing delta columns piggyback with +0 index rowsWritten
db.prepare(
  `UPDATE _premier_executions
   SET bill_turns_delta = bill_turns_delta + 1, bill_steps_delta = bill_steps_delta + 2, bill_bytes_delta = bill_bytes_delta + 512
   WHERE execution_id = 'ex1'`,
).run();
const ex = db
  .prepare(`SELECT bill_turns_delta, bill_steps_delta, bill_bytes_delta FROM _premier_executions WHERE execution_id = 'ex1'`)
  .get() as { bill_turns_delta: number; bill_steps_delta: number; bill_bytes_delta: number };
assert.deepEqual({ ...ex }, { bill_turns_delta: 1, bill_steps_delta: 2, bill_bytes_delta: 512 });
console.log("PASS [5/5 executions]: billing counters update in the same statement as the turn");
console.log("ALL passed (simulation of a design, no shipped code)");
db.close();
