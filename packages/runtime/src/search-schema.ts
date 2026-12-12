// SPDX-License-Identifier: MIT OR Apache-2.0
// Search indexes belong to application tables. They add no runtime system tables.
import { isReservedInternalName, tokenizeSqlite } from "./repo.ts";
import type { DoStorageAdapter } from "./schema.ts";

export function invalid(message: string): never {
  throw Object.assign(new Error(`PREMIER_E518: ${message}`), { code: "PREMIER_E518" });
}

export function unsafe(message: string): never {
  throw Object.assign(new Error(`PREMIER_E519: ${message}`), { code: "PREMIER_E519" });
}

function identifier(value: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(value) ||
      isReservedInternalName(value) || value.startsWith("pragma_") ||
      ["rowid", "rank", "oid", "fts5", "constructor"].includes(value)) {
    invalid("Expected a lowercase, non-reserved SQL identifier");
  }
  return value;
}

const tokenizer = "unicode61 remove_diacritics 2";
export interface FtsIndex<C extends string = string> {
  readonly table: string;
  readonly name: string;
  readonly columns: readonly C[];
  readonly tokenizer: typeof tokenizer;
}

export interface VectorIndex {
  readonly table: string;
  readonly name: string;
  readonly dimensions: number;
  readonly modelId: string;
  readonly quantization: "int8" | "binary";
  readonly tier: "local" | "adapter";
  readonly maxChunks: number;
}

const declaredFts = new WeakSet<FtsIndex>();
const declaredVectors = new WeakSet<VectorIndex>();

export const search = Object.freeze({
  fts<const C extends string>(
    table: string,
    options: { name: string; columns: readonly C[]; tokenizer?: typeof tokenizer },
  ): FtsIndex<C> {
    const name = identifier(options.name);
    if (!Array.isArray(options.columns)) invalid("Missing indexed columns");
    const columns = [...options.columns];
    if (!columns.length || columns.length > 96 || new Set(columns).size !== columns.length ||
        columns.some(c => ["doc_id", "tenant_id", name].includes(identifier(c))) ||
        options.tokenizer !== undefined && options.tokenizer !== tokenizer) invalid("Invalid FTS columns or tokenizer");
    const index = Object.freeze({ table: identifier(table), name, columns: Object.freeze(columns), tokenizer });
    declaredFts.add(index);
    return index;
  },

  vector(
    table: string,
    options: Pick<VectorIndex, "name" | "dimensions" | "modelId"> &
      Partial<Pick<VectorIndex, "quantization" | "tier" | "maxChunks">>,
  ): VectorIndex {
    const { name, modelId, dimensions, quantization = "int8", tier = "local" } = options;
    if (!Number.isInteger(dimensions) || dimensions < 384 || dimensions > 1536 ||
        typeof modelId !== "string" || !modelId.trim() || modelId.length > 256 ||
        !["int8", "binary"].includes(quantization) || !["local", "adapter"].includes(tier)) {
      invalid("Expected a model, 384..1536 dimensions and a supported vector format");
    }
    const budget = Math.floor(20_000_000 / dimensions);
    const maxChunks = options.maxChunks ?? (tier === "local" ? budget : Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(maxChunks) || maxChunks <= 0 || tier === "local" && maxChunks > budget) {
      unsafe("Local indexes require chunks × dimensions <= 20,000,000");
    }
    const index = Object.freeze({ table: identifier(table), name: identifier(name), dimensions, modelId, quantization, tier, maxChunks });
    declaredVectors.add(index);
    return index;
  },
});

export function sanitizeFts5(raw: string, mode: "any" | "all" = "any"): string | null {
  if (typeof raw !== "string" || (mode !== "any" && mode !== "all")) invalid("Invalid lexical query");
  const join = mode === "all" ? " AND " : " OR ";
  const tokens = raw.slice(0, 510).match(/\p{L}[\p{L}\p{N}_]*|\p{N}+/gu) ?? [];
  let result = "";
  for (const token of tokens.slice(0, 32)) {
    const part = (result ? join : "") + '"' + token.replaceAll('"', '""') + '"';
    if (result.length + part.length > 512) break;
    result += part;
  }
  return result || null;
}

export function installSchema(db: DoStorageAdapter, fts: FtsIndex, vec: VectorIndex | undefined, shared: boolean): void {
  if (!declaredFts.has(fts) || (vec !== undefined && (!declaredVectors.has(vec) || vec.table !== fts.table))) {
    invalid("Install genuine search declarations for the same table");
  }
  const { name, table } = fts;
  const ddl = db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", [table]);
  const columns = db.all(`PRAGMA table_info("${table}")`);
  const id = columns.find(c => c.name === "doc_id");
  // INTEGER PRIMARY KEY DESC and WITHOUT ROWID have a separate primary-key index.
  // Reject both, including SQLite's inline DESC quirk, even with quoted identifiers.
  if (!ddl || !id || id.pk !== 1 || String(id.type).toUpperCase() !== "INTEGER" ||
      db.all(`PRAGMA index_list("${table}")`).some(index => index.origin === "pk") ||
      tokenizeSqlite(String(ddl.sql)).some(t => t.kind === "word" && t.value === "without")) {
    invalid(`${table} requires an explicit doc_id INTEGER PRIMARY KEY rowid alias`);
  }
  const tenant = columns.find(c => String(c.name).toLowerCase() === "tenant_id");
  if (shared ? !tenant || tenant.notnull !== 1 || String(tenant.type).toUpperCase() !== "TEXT" : tenant) {
    unsafe("Use shared isolation with a tenant_id TEXT NOT NULL column");
  }
  for (const c of fts.columns) {
    if (!columns.some(col => col.name === c && String(col.type).toUpperCase() === "TEXT")) {
      invalid(`Missing indexed TEXT column ${c}`);
    }
  }

  const key = "search.schema:" + table;
  const signature = JSON.stringify([fts, vec, shared]);
  const stored = db.get("SELECT value FROM _premier_meta WHERE key=?", [key]);
  const fields = [...(shared ? ["tenant_id"] : []), ...fts.columns].map(c => `"${c}"`);
  const insert = `INSERT INTO "${name}"(rowid,${fields}) VALUES(new.doc_id,${fields.map(c => "new." + c)});`;
  const remove = `INSERT INTO "${name}"("${name}",rowid,${fields}) VALUES('delete',old.doc_id,${fields.map(c => "old." + c)});`;
  const invalidate = vec ? `DELETE FROM "${vec.name}" WHERE doc_id=old.doc_id${shared ? " AND tenant_id=old.tenant_id" : ""};` : "";
  const objects = new Map<string, string>();
  objects.set(name, `CREATE VIRTUAL TABLE "${name}" USING fts5(${fields}, content='${table}', content_rowid='doc_id', tokenize='${tokenizer}')`);
  if (vec) {
    if (vec.name === name) invalid("Use distinct search index names");
    objects.set(vec.name, `CREATE TABLE "${vec.name}" (
      ${shared ? "tenant_id TEXT NOT NULL," : ""} doc_id INTEGER ${shared ? "NOT NULL" : "PRIMARY KEY"},
      q_vec BLOB NOT NULL, inv_q_norm REAL NOT NULL, doc_version INTEGER NOT NULL
      ${shared ? ", PRIMARY KEY(tenant_id,doc_id)" : ""}
    )${shared ? " WITHOUT ROWID" : ""}`);
  }
  const trigger = (suffix: string, evt: string, body: string, when = "") => {
    const triggerName = name + "_" + suffix;
    objects.set(triggerName, `CREATE TRIGGER "${triggerName}" ${evt} ON "${table}" ${when} BEGIN ${body} END`);
  };
  trigger("ai", "AFTER INSERT", insert);
  trigger("ad", "AFTER DELETE", remove + invalidate);
  trigger("au", `AFTER UPDATE OF ${fields}`, remove + invalidate + insert);
  trigger("id", "BEFORE UPDATE", "SELECT RAISE(ABORT, 'Immutable search identity');",
    "WHEN old.doc_id IS NOT new.doc_id" + (shared ? " OR old.tenant_id COLLATE BINARY IS NOT new.tenant_id" : ""));
  if (stored) {
    if (stored.value !== signature) invalid("Index configuration changed. Migrate the table and reindex explicitly");
    for (const [object, sql] of objects) {
      if (db.get("SELECT sql FROM sqlite_master WHERE name=?", [object])?.sql !== sql) {
        invalid(`Missing or modified search schema object ${object}`);
      }
    }
    return;
  }
  // run() sends an entire CREATE TRIGGER statement to workerd, preserving body semicolons.
  for (const sql of objects.values()) db.run(sql);
  db.run(`INSERT INTO "${name}"("${name}") VALUES('rebuild')`);
  db.run("INSERT INTO _premier_meta(key,value) VALUES(?,?)", [key, signature]);
}
