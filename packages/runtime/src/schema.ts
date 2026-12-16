// SPDX-License-Identifier: MIT OR Apache-2.0
// SQLite cell schema and versioned migrations (ADR-0010, ADR-0017).
// Store the schema watermark in transactional KV for hosts that restrict PRAGMAs.

import { computeMigrationChainChecksum, REPO_LIMITS, type CompiledAppMigration } from "@premierdev/core";
import { isReservedInternalName, tokenizeSqlite, type SqlToken } from "./repo.ts";
import { BOOTSTRAP_SQL, BOOTSTRAP_VERSION, MIGRATIONS, RUNTIME_CORE_DDL, type Migration } from "./bootstrap-schema.ts";
export { BOOTSTRAP_SQL, BOOTSTRAP_VERSION, MIGRATIONS, RUNTIME_CORE_DDL, type Migration };

export const SCHEMA_WATERMARK_KEY = "_premier:schema_watermark";
export const APP_SCHEMA_WATERMARK_KEY = "_premier:app_schema_watermark";

/** Host contract for a SQLite cell. SQL and KV must share the synchronous transaction.
 * The host owns routing, exclusive access, alarm delivery and recovery after restart. */
export type CellStorageAdapter = DoStorageAdapter;

/** Original public name retained for existing adapters and declaration merging. */
export interface DoStorageAdapter {
  /** run() returns SQLite's direct row count as { changes: number | bigint }. */
  readonly reportsChanges?: true;
  /** Alarm writes inside transactionSync commit and roll back with the SQL rows. */
  readonly transactionalAlarms?: true;
  /** An inner transactionSync failure rolls back to a savepoint. Its caller
   * can catch the error and commit the outer transaction independently. */
  readonly nestedSavepoints?: true;
  /** True while the caller owns a transaction. A provider must only run after commit. */
  readonly inTransaction?: boolean;
  /** Existing SQLite file with INDEXED BY and native missing-table/index errors.
   * Allows transition store startup to resolve its schema without issuing DDL. */
  readonly canProbeSchema?: boolean;
  /** False on managed hosts that prohibit changing SQLite foreign key enforcement. */
  readonly canToggleForeignKeys?: boolean;
  /** Compile parameterized SQL for a known continuation, if the connection caches statements.
   * No execution state is retained. Correctness must never depend on this hint. */
  prepare?(sql: string): void;
  kv: {
    get(key: string): unknown;
    put(key: string, value: unknown): void;
    delete(key: string): void;
  };
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): unknown;
  get(sql: string, params?: unknown[]): Record<string, unknown> | undefined;
  all(sql: string, params?: unknown[]): Record<string, unknown>[];
  /** Return the current deadline without consuming it, including writes in this transaction. */
  readAlarmSync?(): number | null;
  setAlarm(tsMs: number): void;
  /** Clears the alarm; without it a finished cell keeps a stale alarm that fires once for nothing. */
  deleteAlarm?(): void;
  /** Resolves once every `setAlarm`/`deleteAlarm` issued so far has reached the platform, in order. */
  flushAlarms?(): Promise<void>;
  /** Resolves once every transaction committed before the call is durable, or returns undefined if nothing
   * is pending. Omit it when a commit is already durable. A rejection means this storage lost ownership: the
   * engine must not call a provider, record a result or retry against it (ADR-0031). */
  flush?(): Promise<void> | undefined;
  transactionSync<T>(fn: () => T): T;
}

export const SCHEMA_VERSION = MIGRATIONS.length;
export const PREMIER_SCHEMA_VERSION = SCHEMA_VERSION;
export const REAP_CHUNK_LIMIT = 500;

export interface AppSchemaWatermark {
  readonly app: number;
  readonly appChecksum: string;
}

const ALLOWED_MIGRATION_VERBS = new Set(["create", "alter", "drop", "insert", "update", "delete", "replace", "with"]);
// Also forbidden inside trigger bodies, apart from their opening BEGIN.
const FORBIDDEN_BODY_VERBS = new Set(["pragma", "attach", "detach", "vacuum", "reindex", "begin", "commit", "rollback", "savepoint", "release"]);
const OBJECT_PREFIXES = new Set(["from", "join", "into", "update", "table", "index", "view", "trigger", "exists", "on", "to", "rename", "references"]);

/** Split a migration SQL body into discrete statements respecting `CREATE TRIGGER ... BEGIN ... END;` blocks. */
const scFnCall = Function.prototype.call;
const scDefineProp = Object.defineProperty;
const scSetHas = /* @__PURE__ */ scFnCall.bind(Set.prototype.has) as <T>(s: ReadonlySet<T>, v: T) => boolean;
const scStrStartsWith = /* @__PURE__ */ scFnCall.bind(String.prototype.startsWith) as (s: string, p: string) => boolean;
const scCharCodeAt = /* @__PURE__ */ scFnCall.bind(String.prototype.charCodeAt) as (s: string, i: number) => number;
const scIsInteger = Number.isInteger;
const scAssign = Object.assign;
function scErr(code: string, msg: string): never {
  throw scAssign(new Error(`${code}: ${msg}`), { code });
}

function escapeDoubleQuotedIdent(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const c = scCharCodeAt(name, i);
    out += c === 34 ? '""' : name[i];
  }
  return out;
}

function scArrPush<T>(a: T[], v: T): number {
  const len = a.length;
  scDefineProp(a, len, { value: v, writable: true, enumerable: true, configurable: true });
  return len + 1;
}

function scTokAt<T>(arr: readonly T[], idx: number): T | undefined {
  return idx >= 0 && idx < arr.length ? arr[idx] : undefined;
}

function splitMigrationStatements(tokens: readonly SqlToken[]): SqlToken[][] {
  const stmts: SqlToken[][] = [];
  let cur: SqlToken[] = [];
  let inTriggerBody = false;
  let beginDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (cur.length === 0 && t.kind === "punct" && t.value === ";") continue;
    scArrPush(cur, t);
    // Detect `CREATE [TEMP] TRIGGER ... BEGIN ... END`
    if (
      !inTriggerBody &&
      cur.length >= 2 &&
      cur[0].kind === "word" &&
      cur[0].value === "create" &&
      t.kind === "word" &&
      t.value === "trigger"
    ) {
      inTriggerBody = true;
    }
    if (inTriggerBody && t.kind === "word" && t.value === "begin") {
      beginDepth++;
    } else if (inTriggerBody && t.kind === "word" && t.value === "end" && beginDepth > 0) {
      beginDepth--;
      if (beginDepth === 0) inTriggerBody = false;
    } else if (!inTriggerBody && t.kind === "punct" && t.value === ";") {
      scArrPush(stmts, cur);
      cur = [];
    }
  }
  if (cur.length > 0) scArrPush(stmts, cur);
  return stmts;
}

function validateAppMigrationDdl(m: CompiledAppMigration): void {
  const mig = `Migration v${m.version} ("${m.name}")`;
  const stmts = splitMigrationStatements(tokenizeSqlite(m.sql));
  if (stmts.length === 0) scErr("PREMIER_E506", `${mig} contains no SQL statements`);
  for (let si = 0; si < stmts.length; si++) {
    const stmt = stmts[si];
    const first = scTokAt(stmt, 0);
    const verb = first?.kind === "word" ? first.value : "";
    if (!scSetHas(ALLOWED_MIGRATION_VERBS, verb)) scErr("PREMIER_E506", `${mig} contains forbidden SQL statement "${verb.toUpperCase() || "UNKNOWN"}" (ADR-0017 §2.3)`);
    // Reject `CREATE TEMP / TEMPORARY ...` and `CREATE TABLE temp.*`
    if (verb === "create") {
      const second = scTokAt(stmt, 1);
      if (second?.kind === "word" && (second.value === "temp" || second.value === "temporary")) {
        scErr("PREMIER_E506", `${mig} cannot create TEMP/TEMPORARY objects in DO SQLite`);
      }
    }
    // Scan every token in the statement (including inside triggers, CTAS, DROP, DELETE, UPDATE, single-quoted table names!)
    let isTrigger = false;
    if (verb === "create") {
      for (let ti = 0; ti < stmt.length; ti++) {
        if (stmt[ti].kind === "word" && stmt[ti].value === "trigger") {
          isTrigger = true;
          break;
        }
      }
    }
    for (let i = 0; i < stmt.length; i++) {
      const t = stmt[i];
      if (t.kind === "word" || t.kind === "ident") {
        if (isReservedInternalName(t.value)) scErr("PREMIER_E303", `${mig} cannot access or modify internal identifier "${t.value}"`);
        if (t.value === "load_extension" || scStrStartsWith(t.value, "pragma_")) scErr("PREMIER_E506", `${mig} uses forbidden function "${t.value}"`);
        // Reject schema-qualified `temp.*` or attached schemas
        const nextTok = scTokAt(stmt, i + 1);
        if (nextTok?.kind === "punct" && nextTok.value === "." && (t.value === "temp" || isReservedInternalName(t.value))) {
          scErr(t.value === "temp" ? "PREMIER_E506" : "PREMIER_E303", `${mig} uses forbidden schema "${t.value}"`);
        }
        // Reject transaction/PRAGMA/ATTACH verbs even inside multi-clause bodies (except BEGIN/END inside CREATE TRIGGER)
        if (t.kind === "word" && scSetHas(FORBIDDEN_BODY_VERBS, t.value)) {
          if (isTrigger && t.value === "begin") continue;
          scErr("PREMIER_E506", `${mig} contains forbidden keyword "${t.value.toUpperCase()}"`);
        }
      }
      // Guard single-quoted table/object names everywhere SQLite accepts them (`main.'_premier_steps'`,
      // `ON '_premier_steps'`, `RENAME TO '_premier_evil'`, comma-joins `, '_premier_steps'`, `FROM/JOIN/INTO/UPDATE/TABLE/...`)!
      if (t.kind === "string" && isReservedInternalName(t.value)) {
        const prev = scTokAt(stmt, i - 1);
        if (
          (prev?.kind === "punct" && (prev.value === "." || prev.value === ",")) ||
          (prev?.kind === "word" &&
            scSetHas(OBJECT_PREFIXES, prev.value))
        ) {
          scErr("PREMIER_E303", `${mig} cannot touch internal table "${t.value}"`);
        }
      }
    }
  }
}

/**
 * 3-Tier Zero-Waste App Schema Migration Engine backed by synchronous `ctx.storage.kv` (ADR-0017 §2.3):
 * - Tier 1 (Cold Boot, Already Migrated): single `kv.get` -> 1 rowsRead, 0 rowsWritten, 0 SQL parses.
 * - Tier 2 (Fresh / Upgrade): verifies host downgrade (`PREMIER_E513`) & historical checksum immutability (`PREMIER_E512`),
 *   applies pending DDL inside one `transactionSync`, enforces 100-column DO SQLite cap (`PREMIER_E515`), updates watermark
 *   atomically, and runs `PRAGMA optimize` ONLY when DDL actually changed.
 */
export function ensureAppSchema(
  storage: DoStorageAdapter,
  migrations: readonly CompiledAppMigration[],
  nowMs: number = Date.now(),
): { applied: number; tier: 1 | 2 } {
  const expectedChain = computeMigrationChainChecksum(migrations);
  const rawWm = storage.kv.get(APP_SCHEMA_WATERMARK_KEY) as AppSchemaWatermark | undefined;
  const currentApp = rawWm?.app ?? 0;
  if (!scIsInteger(currentApp) || currentApp < 0) scErr("PREMIER_E_SCHEMA_WATERMARK", `unreadable app schema version ${String(currentApp)}`);
  // Host downgrade guard (ADR-0017 §2.3 -> PREMIER_E513)
  if (currentApp > migrations.length) scErr("PREMIER_E513", `DO app schema is at version ${currentApp}, but this host build only knows up to ${migrations.length}`);
  // Tier 1 cold-boot fast path: 1 kv.get, 0 SQL queries, 0 writes!
  if (currentApp === migrations.length && (currentApp === 0 || rawWm?.appChecksum === expectedChain)) {
    return { applied: 0, tier: 1 };
  }

  let applied = 0;
  storage.transactionSync(() => {
    // Verify historical checksum immutability (`PREMIER_E512`)
    const history = storage.all(
      `SELECT version, name, checksum FROM _premier_schema_migrations WHERE scope = 'app' ORDER BY version ASC`,
    );
    for (let hi = 0; hi < history.length; hi++) {
      const row = history[hi];
      const v = Number(row.version);
      const expected = scTokAt(migrations, v - 1);
      if (!expected || expected.checksum !== String(row.checksum)) {
        scErr("PREMIER_E512", `Historical migration v${v} ("${String(row.name)}") checksum drifted (stored=${String(row.checksum)}, host=${expected?.checksum ?? "missing"})`);
      }
    }
    if (currentApp === migrations.length && rawWm?.appChecksum !== expectedChain) scErr("PREMIER_E512", `App schema watermark checksum mismatch at v${currentApp}`);

    for (let i = currentApp; i < migrations.length; i++) {
      const m = migrations[i];
      validateAppMigrationDdl(m);
      storage.exec(m.sql);
      // Enforce Cloudflare DO SQLite 100 columns/table cap (`PREMIER_E515`) — escape `_` wildcards properly!
      const userTables = storage.all(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_premier\\_%' ESCAPE '\\' AND name NOT LIKE '\\_\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
      );
      for (let ti = 0; ti < userTables.length; ti++) {
        const tbl = userTables[ti];
        const tname = String(tbl.name);
        const cols = storage.all(`PRAGMA table_info("${escapeDoubleQuotedIdent(tname)}")`);
        if (cols.length > REPO_LIMITS.maxColumnsPerTable) {
          scErr("PREMIER_E515", `Table "${tname}" has ${cols.length} columns (Cloudflare DO SQLite limit is ${REPO_LIMITS.maxColumnsPerTable})`);
        }
      }
      storage.run(
        `INSERT INTO _premier_schema_migrations (scope, version, name, checksum, applied_at_ms) VALUES ('app', ?, ?, ?, ?)`,
        [m.version, m.name, m.checksum, nowMs],
      );
      applied++;
    }
    storage.kv.put(APP_SCHEMA_WATERMARK_KEY, { app: migrations.length, appChecksum: expectedChain } satisfies AppSchemaWatermark);
  });

  if (applied > 0) {
    // Run PRAGMA optimize ONLY when DDL actually changed (ADR-0017 §2.3)
    storage.exec(`PRAGMA optimize`);
  }
  return { applied, tier: 2 };
}

/** Initialize an empty cell or apply the missing migrations in order in one transaction. */
export function ensureRuntimeSchema(storage: DoStorageAdapter, migrations: readonly Migration[] = MIGRATIONS): boolean {
  const current = storage.kv.get(SCHEMA_WATERMARK_KEY) ?? 0;
  if (current === migrations.length) return false;
  if (typeof current !== "number" || !Number.isInteger(current) || current < 0) scErr("PREMIER_E_SCHEMA_WATERMARK", `unreadable schema version ${String(current)}`);
  // Written by newer code: running would use tables this build does not know, and stamping would hide that.
  if (current > migrations.length) scErr("PREMIER_E_SCHEMA_NEWER", `database is at schema version ${current}, this build knows up to ${migrations.length}`);
  storage.transactionSync(() => {
    // A missing watermark alone does not prove the database is empty. The Node
    // adapter and host create their own tables before the runtime can read KV.
    // Any other Premier object requires migration.
    let from = current;
    if (current === 0 && migrations === MIGRATIONS && BOOTSTRAP_VERSION <= migrations.length &&
        !storage.get(`SELECT 1 AS present FROM sqlite_master WHERE name GLOB '_premier_*' AND NOT (type='table' AND name IN ('_premier_node_kv','_premier_node_alarm','_premier_host_owner')) LIMIT 1`)) {
      storage.exec(BOOTSTRAP_SQL);
      from = BOOTSTRAP_VERSION;
    }
    for (let v = from; v < migrations.length; v++) migrations[v](storage);
    storage.kv.put(SCHEMA_WATERMARK_KEY, migrations.length);
  });
  return true;
}
