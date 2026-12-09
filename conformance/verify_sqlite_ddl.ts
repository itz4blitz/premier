// SPDX-License-Identifier: MIT OR Apache-2.0
// Gate 4: Real Node 24 `node:sqlite` DDL Execution Proof of AUTHORITATIVE_SQLITE_SCHEMA.sql
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const DDL_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "specs", "AUTHORITATIVE_SQLITE_SCHEMA.sql");
const ddl = fs.readFileSync(DDL_PATH, "utf8");

const ddlNoComments = ddl.replace(/--.*$/gm, "");
assert.equal(/PRAGMA\s+user_version/i.test(ddlNoComments), false, "DDL MUST NOT execute PRAGMA user_version");

const db = new DatabaseSync(":memory:");
db.exec(ddl);
db.exec(ddl); // Idempotency check!

const ver = (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
assert.equal(integrity, "ok");

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '_premier_%' ORDER BY name")
  .all() as Array<{ name: string }>;
assert.equal(tables.length, 21, `Expected 21 system tables, got ${tables.length}`);

const indexes = db
  .prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
  .all() as Array<{ name: string; sql: string }>;
const nonPartial = indexes.filter((i) => !/\bWHERE\b/i.test(i.sql));
assert.equal(indexes.length, 17, `Expected 17 partial indexes, got ${indexes.length}`);
assert.equal(nonPartial.length, 0, `Found non-partial indexes: ${nonPartial.map((x) => x.name).join(", ")}`);

let maxCols = 0;
for (const t of tables) {
  const cols = db.prepare(`PRAGMA table_info(${t.name})`).all();
  if (cols.length > maxCols) maxCols = cols.length;
}
assert.ok(maxCols <= 100, `Max columns ${maxCols} exceeds Cloudflare DO 100-column limit`);

console.log(`SQLite version: ${ver}`);
console.log(`Integrity check: ${integrity}`);
console.log(`System tables verified: ${tables.length} (expected 21)`);
console.log(`Explicit partial indexes verified: ${indexes.length} (non-partial: ${nonPartial.length})`);
console.log(`Max columns on any table: ${maxCols} (CF limit: 100)`);
console.log("ALL SQLITE DDL CHECKS PASSED 100%!");
db.close();
