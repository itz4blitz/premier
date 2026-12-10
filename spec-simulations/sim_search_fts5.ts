// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the full-text and vector tables of ADR-0029 on node:sqlite, with the
// query sanitizer the ADR describes. Nothing in packages/ creates these tables.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON;");

// 1. Confirm SQLite trap: FK referencing implicit rowid fails at runtime!
db.exec(`
  CREATE TABLE t_implicit (body TEXT);
  CREATE TABLE t_vec_bad (doc_id INTEGER PRIMARY KEY REFERENCES t_implicit(rowid) ON DELETE CASCADE);
`);
let trapCaught = false;
try {
  db.exec(`INSERT INTO t_implicit VALUES ('hello'); INSERT INTO t_vec_bad VALUES (1);`);
} catch (err) {
  trapCaught = /foreign key mismatch/i.test(String(err));
}
assert.equal(trapCaught, true, "Expected SQLite foreign key mismatch on implicit rowid FK!");
console.log("PASS [1/2 rowid]: a foreign key to an implicit rowid fails, which is why the design uses an explicit doc_id");

// 2. Premier ADR-0029 schema: explicit doc_id INTEGER PRIMARY KEY + FTS5 + AFTER DELETE trigger + VACUUM
db.exec(`
  CREATE TABLE agent_memory (
    doc_id INTEGER PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE agent_memory_fts USING fts5(body, content='agent_memory', content_rowid='doc_id');
  CREATE TABLE agent_memory_vec (
    doc_id INTEGER PRIMARY KEY,
    q_vec BLOB NOT NULL,
    inv_q_norm REAL NOT NULL
  );
  CREATE TRIGGER trg_mem_ai AFTER INSERT ON agent_memory BEGIN
    INSERT INTO agent_memory_fts(rowid, body) VALUES (new.doc_id, new.body);
  END;
  CREATE TRIGGER trg_mem_ad AFTER DELETE ON agent_memory BEGIN
    INSERT INTO agent_memory_fts(agent_memory_fts, rowid, body) VALUES ('delete', old.doc_id, old.body);
    DELETE FROM agent_memory_vec WHERE doc_id = old.doc_id;
  END;
`);

db.prepare(`INSERT INTO agent_memory (doc_id, tenant_id, body) VALUES (1, 't1', 'cloudflare durable objects sqlite')`).run();
db.prepare(`INSERT INTO agent_memory_vec (doc_id, q_vec, inv_q_norm) VALUES (1, X'01020304', 0.5)`).run();
db.prepare(`INSERT INTO agent_memory (doc_id, tenant_id, body) VALUES (2, 't1', 'premier replay free compiler')`).run();
db.prepare(`INSERT INTO agent_memory_vec (doc_id, q_vec, inv_q_norm) VALUES (2, X'05060708', 0.5)`).run();

db.prepare(`DELETE FROM agent_memory WHERE doc_id = 1`).run();
assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM agent_memory_vec`).get() as { c: number }).c, 1);

db.exec("VACUUM;");
db.exec(`INSERT INTO agent_memory_fts(agent_memory_fts) VALUES ('integrity-check');`);

function sanitizeFts5(raw: string): string | null {
  const tokens = raw.match(/\p{L}[\p{L}\p{N}_]*|\p{N}+/gu)?.slice(0, 32) ?? [];
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}
assert.equal(sanitizeFts5("??? !!!"), null, "Punctuation-only input MUST short-circuit!");
const q = sanitizeFts5('premier "compiler" OR NOT *');
assert.ok(q);
const hits = db.prepare(`SELECT rowid FROM agent_memory_fts WHERE agent_memory_fts MATCH ? LIMIT 10`).all(q);
assert.equal(hits.length, 1);

const plan = db
  .prepare(`EXPLAIN QUERY PLAN SELECT doc_id, q_vec, inv_q_norm FROM agent_memory_vec WHERE doc_id > ? ORDER BY doc_id ASC LIMIT 512`)
  .all(0) as Array<{ detail: string }>;
const detail = plan.map((p) => p.detail).join(" | ");
assert.equal(detail.includes("TEMP B-TREE"), false);
console.log(`PASS [2/2 FTS5]: delete trigger cleans the vector row, the index survives VACUUM, hostile query text is quoted, paging needs no sort (${detail})`);
console.log("ALL passed (simulation of a design, no shipped code)");
db.close();
