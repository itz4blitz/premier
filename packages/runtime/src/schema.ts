// SPDX-License-Identifier: MIT OR Apache-2.0
// SQLite cell schema and versioned migrations (ADR-0010, ADR-0017).
// Store the schema watermark in transactional KV for hosts that restrict PRAGMAs.

import { computeMigrationChainChecksum, REPO_LIMITS, type CompiledAppMigration } from "@premierdev/core";
import { isReservedInternalName, tokenizeSqlite, type SqlToken } from "./repo.ts";
import { BOOTSTRAP_SQL, BOOTSTRAP_VERSION } from "./bootstrap-schema.ts";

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
  transactionSync<T>(fn: () => T): T;
}

export const RUNTIME_CORE_DDL = `
CREATE TABLE IF NOT EXISTS _premier_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_executions (
  execution_id      TEXT PRIMARY KEY,
  durable_name      TEXT NOT NULL,
  bundle_hash       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'RUNNING',
  active_generation INTEGER NOT NULL DEFAULT 1,
  result_cde        BLOB,
  error_cde         BLOB,
  wake_count        INTEGER NOT NULL DEFAULT 0,
  created_at_ms     INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_fibers (
  fiber_id      TEXT NOT NULL,
  execution_id  TEXT NOT NULL,
  parent_id     TEXT,
  status        TEXT NOT NULL DEFAULT 'READY',
  pc            INTEGER NOT NULL DEFAULT 0,
  loop_iter     INTEGER NOT NULL DEFAULT 0,
  rng_seq       INTEGER NOT NULL DEFAULT 0,
  fencing_token INTEGER NOT NULL DEFAULT 1,
  res_slot      TEXT,
  wait_kind     TEXT,
  wait_label    TEXT,
  wait_event    TEXT,
  wake_at_ms    INTEGER,
  slots_cde     BLOB NOT NULL,
  pending_comp  TEXT,
  PRIMARY KEY (execution_id, fiber_id)
);

CREATE TABLE IF NOT EXISTS _premier_steps (
  execution_id    TEXT NOT NULL,
  fiber_id        TEXT NOT NULL,
  step_key        TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  result_cde      BLOB,
  error_cde       BLOB,
  PRIMARY KEY (execution_id, fiber_id, step_key)
);

CREATE TABLE IF NOT EXISTS _premier_compensations (
  comp_seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id    TEXT NOT NULL,
  fiber_id        TEXT NOT NULL,
  label           TEXT NOT NULL,
  handler_name    TEXT NOT NULL,
  args_cde        BLOB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING'
);

CREATE TABLE IF NOT EXISTS _premier_events (
  event_seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id  TEXT NOT NULL,
  event_key     TEXT NOT NULL,
  visible_gen   INTEGER NOT NULL DEFAULT 1,
  consumed      INTEGER NOT NULL DEFAULT 0,
  payload_cde   BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_ai_ledger (
  entry_id        TEXT PRIMARY KEY,
  execution_id    TEXT NOT NULL,
  label           TEXT NOT NULL,
  status          TEXT NOT NULL,
  reserved_nanos  TEXT NOT NULL,
  settled_nanos   TEXT NOT NULL DEFAULT '0',
  created_at_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_generations (
  execution_id  TEXT NOT NULL,
  generation    INTEGER NOT NULL,
  archived_at   INTEGER NOT NULL,
  PRIMARY KEY (execution_id, generation)
);

CREATE TABLE IF NOT EXISTS _premier_timers (
  timer_id      TEXT PRIMARY KEY,
  execution_id  TEXT NOT NULL,
  kind          TEXT NOT NULL,
  due_at_ms     INTEGER NOT NULL,
  payload_cde   BLOB,
  fired         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS _premier_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  method          TEXT NOT NULL,
  result_cde      BLOB NOT NULL,
  created_at_ms   INTEGER NOT NULL,
  expires_at_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_rpc_nonces (
  nonce         TEXT PRIMARY KEY,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_rate_limits (
  rate_key      TEXT PRIMARY KEY,
  tat_ms        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _premier_channel_log (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_name  TEXT NOT NULL,
  payload_cde   BLOB NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timers_due
  ON _premier_timers (due_at_ms ASC)
  WHERE fired = 0;

CREATE INDEX IF NOT EXISTS idx_events_unconsumed
  ON _premier_events (execution_id, event_key, event_seq, visible_gen)
  WHERE consumed = 0;

CREATE INDEX IF NOT EXISTS idx_comp_pending
  ON _premier_compensations (execution_id, comp_seq DESC)
  WHERE status = 'PENDING';
`;

export type Migration = (storage: DoStorageAdapter) => void;

// To change the schema, append a step (e.g. `(s) => s.exec("ALTER TABLE _premier_steps ADD COLUMN x TEXT")`); never edit or reorder an earlier one.
export const MIGRATIONS: readonly Migration[] = [
  (s) => s.exec(RUNTIME_CORE_DDL),
  // Sagas: a compensation keeps what its compiled handler captured and a key that makes registering it idempotent; a fiber keeps the throw it is unwinding.
  (s) =>
    s.exec(`
ALTER TABLE _premier_compensations ADD COLUMN comp_key TEXT;
ALTER TABLE _premier_compensations ADD COLUMN captures_cde BLOB;
ALTER TABLE _premier_compensations ADD COLUMN error_cde BLOB;
CREATE UNIQUE INDEX IF NOT EXISTS idx_comp_key ON _premier_compensations (execution_id, comp_key);
ALTER TABLE _premier_fibers ADD COLUMN unwind_cde BLOB;
`),
  // Deploy safety: the replay hash of the build whose frame layout the execution's rows were written with. NULL on rows older than this step.
  (s) => s.exec(`ALTER TABLE _premier_executions ADD COLUMN replay_plan_hash TEXT;`),
  // A turn that threw: how many in a row, and when the alarm tries the next one (NULL while none is owed).
  (s) =>
    s.exec(`
ALTER TABLE _premier_executions ADD COLUMN drive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN retry_at_ms INTEGER;
`),
  // What is due or cut off is found through an index, not by reading every execution the cell ever ran; an RPC
  // idempotency key remembers the call it was used for; a compensation knows when its step's result could not be kept.
  (s) =>
    s.exec(`
CREATE INDEX IF NOT EXISTS idx_fibers_status ON _premier_fibers (status, wake_at_ms);
CREATE INDEX IF NOT EXISTS idx_exec_retry ON _premier_executions (retry_at_ms) WHERE retry_at_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exec_blocked ON _premier_executions (status) WHERE status = 'BLOCKED';
CREATE INDEX IF NOT EXISTS idx_premier_rpc_nonces_exp ON _premier_rpc_nonces (expires_at_ms);
ALTER TABLE _premier_idempotency ADD COLUMN args_hash TEXT;
ALTER TABLE _premier_compensations ADD COLUMN no_result INTEGER NOT NULL DEFAULT 0;
`),
  // A compensation counts its runs so a transient failure is retried a bounded number of times; a step counts the
  // times its body was started, so one that keeps killing the process is failed instead of re-run forever; the lookups that
  // expire idempotency keys, total an execution's AI spend and read a channel's log go through an index.
  (s) =>
    s.exec(`
ALTER TABLE _premier_compensations ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_steps ADD COLUMN runs INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON _premier_idempotency (expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_ai_ledger_exec ON _premier_ai_ledger (execution_id);
CREATE INDEX IF NOT EXISTS idx_channel_log_name_seq ON _premier_channel_log (channel_name, seq);
`),
  // The W3C traceparent an execution was started under, so every later turn (an alarm too) reports into the same trace.
  (s) => s.exec(`ALTER TABLE _premier_executions ADD COLUMN traceparent TEXT;`),
  // Durable spillover blob ledger for orphan R2 GC, plus indexes for retention pruning, execution timers/events, and channel log GC.
  (s) =>
    s.exec(`
CREATE TABLE IF NOT EXISTS _premier_blobs (
  blob_key      TEXT PRIMARY KEY,
  execution_id  TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blobs_exec ON _premier_blobs (execution_id);
CREATE INDEX IF NOT EXISTS idx_exec_status_updated ON _premier_executions (status, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_timers_exec ON _premier_timers (execution_id);
CREATE INDEX IF NOT EXISTS idx_events_exec ON _premier_events (execution_id);
CREATE INDEX IF NOT EXISTS idx_channel_log_created ON _premier_channel_log (created_at_ms);
`),
  // ADR-0007/0015/0021: monotonic R2 spillover dedup/GC table (_premier_blob_refs),
  // jurisdictional residency enforcement, and per-execution circuit-breaker counters.
  (s) =>
    s.exec(`
CREATE TABLE IF NOT EXISTS _premier_blob_refs (
  blob_id             TEXT PRIMARY KEY,
  r2_key              TEXT NOT NULL,
  content_hmac        BLOB NOT NULL,
  content_sha256      BLOB NOT NULL,
  iv_blob             BLOB NOT NULL,
  byte_length         INTEGER NOT NULL DEFAULT 0,
  compressed_bytes    INTEGER NOT NULL DEFAULT 0,
  workflow_ref_count  INTEGER NOT NULL DEFAULT 0,
  state               TEXT NOT NULL CHECK (state IN ('PENDING', 'ACTIVE', 'DELETING')),
  kid                 INTEGER NOT NULL DEFAULT 1,
  gc_after            INTEGER
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_blob_refs_active_hmac ON _premier_blob_refs(content_hmac, kid)
  WHERE state = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_premier_blob_gc ON _premier_blob_refs(gc_after)
  WHERE state IN ('PENDING', 'DELETING');
ALTER TABLE _premier_executions ADD COLUMN jurisdiction TEXT;
ALTER TABLE _premier_executions ADD COLUMN generation_started_at_ms INTEGER;
ALTER TABLE _premier_executions ADD COLUMN total_steps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN last_step_label TEXT;
ALTER TABLE _premier_executions ADD COLUMN consecutive_same_label INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN spilled_bytes INTEGER NOT NULL DEFAULT 0;
`),
  // ADR-0023 + ADR-0010: durable schedules/debounce/throttle (_premier_schedules), concurrency semaphores/fair queues/GCRA (_premier_leases),
  // and co-transactional outbox/inbox (_premier_outbox, _premier_inbox).
  (s) =>
    s.exec(`
CREATE TABLE IF NOT EXISTS _premier_schedules (
  schedule_id      TEXT    PRIMARY KEY,
  tenant_id        TEXT    NOT NULL,
  name             TEXT    NOT NULL,
  kind             INTEGER NOT NULL,
  spec             TEXT    NOT NULL,
  tz               TEXT    NOT NULL DEFAULT 'UTC',
  overlap_policy   INTEGER NOT NULL DEFAULT 0,
  catchup_ms       INTEGER NOT NULL DEFAULT 0,
  jitter_bps       INTEGER NOT NULL DEFAULT 0,
  dst_gap_policy   INTEGER NOT NULL DEFAULT 0,
  state            INTEGER NOT NULL DEFAULT 1,
  next_fire_ms     INTEGER,
  nominal_fire_ms  INTEGER,
  last_wall_key    TEXT,
  active_run_id    TEXT,
  buffered_fire_ms INTEGER,
  target_name      TEXT    NOT NULL,
  payload          BLOB,
  version          INTEGER NOT NULL DEFAULT 1,
  updated_ms       INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_schedules_next
  ON _premier_schedules (next_fire_ms, schedule_id)
  WHERE state = 1 AND next_fire_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_schedules_buffered
  ON _premier_schedules (active_run_id)
  WHERE buffered_fire_ms IS NOT NULL;

CREATE TABLE IF NOT EXISTS _premier_leases (
  limiter_key   TEXT    NOT NULL,
  lease_id      TEXT    NOT NULL,
  tenant_id     TEXT    NOT NULL,
  kind          INTEGER NOT NULL,
  weight        INTEGER NOT NULL DEFAULT 1,
  expires_at_ms INTEGER NOT NULL,
  vtime         REAL,
  callback_ref  TEXT,
  PRIMARY KEY (limiter_key, lease_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_leases_expiry
  ON _premier_leases (expires_at_ms, limiter_key, lease_id)
  WHERE kind IN (0, 1);
CREATE INDEX IF NOT EXISTS idx_leases_waiters
  ON _premier_leases (limiter_key, vtime, lease_id)
  WHERE kind = 1;

CREATE TABLE IF NOT EXISTS _premier_outbox (
  idempotency_key TEXT PRIMARY KEY,
  execution_id    TEXT NOT NULL,
  target_kind     TEXT NOT NULL,
  target_ref      TEXT NOT NULL,
  payload_cde     BLOB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DLQ')),
  available_at_ms INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 8,
  last_error      TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_outbox_due
  ON _premier_outbox (available_at_ms)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS _premier_inbox (
  idempotency_key TEXT PRIMARY KEY,
  received_at_ms  INTEGER NOT NULL,
  expires_at_ms   INTEGER NOT NULL,
  response_cde    BLOB
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_inbox_expires
  ON _premier_inbox (expires_at_ms);
`),
  // Migration #11: ADR-0006 & ADR-0019 hibernatable WS channel v2 bounded ring buffer,
  // watermarks, single-use channel tickets, and Dual-Gate revoked session ledger.
  (s) =>
    s.exec(`
ALTER TABLE _premier_channel_log ADD COLUMN scope_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE _premier_channel_log ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_channel_log ADD COLUMN authz_tag TEXT;
CREATE INDEX IF NOT EXISTS idx_pcl_ch_scope_seq
  ON _premier_channel_log (channel_name, scope_hash, seq);

CREATE TABLE IF NOT EXISTS _premier_channel_watermarks (
  channel_name TEXT NOT NULL,
  scope_hash   TEXT NOT NULL,
  min_seq      INTEGER NOT NULL,
  max_seq      INTEGER NOT NULL,
  event_count  INTEGER NOT NULL,
  total_bytes  INTEGER NOT NULL,
  PRIMARY KEY (channel_name, scope_hash)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS _premier_revoked_sessions (
  session_id    TEXT PRIMARY KEY,
  revoked_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_revoked_sessions_exp
  ON _premier_revoked_sessions (expires_at_ms);

CREATE TABLE IF NOT EXISTS _premier_channel_tickets (
  ticket_hash   TEXT PRIMARY KEY,
  actor_kind    TEXT NOT NULL,
  actor_id      TEXT NOT NULL,
  principal_id  TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  auth_epoch    INTEGER NOT NULL,
  auth_exp_ms   INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_channel_tickets_exp
  ON _premier_channel_tickets (expires_at_ms);
`),
  // Migration #12: ADR-0017 declarative SQLite app migration checksum ledger (`_premier_schema_migrations`).
  (s) =>
    s.exec(`
CREATE TABLE IF NOT EXISTS _premier_schema_migrations (
  scope         TEXT    NOT NULL,
  version       INTEGER NOT NULL,
  name          TEXT    NOT NULL,
  checksum      TEXT    NOT NULL,
  applied_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, version)
) WITHOUT ROWID;
`),
  // Migration #13: ADR-0020 true O(1) continueAsNew chunk reaping (`REAPING` generations),
  // per-generation step/compensation tagging, and continuation loop circuit breaker counters.
  (s) =>
    s.exec(`
ALTER TABLE _premier_generations ADD COLUMN state TEXT NOT NULL DEFAULT 'ARCHIVED';
ALTER TABLE _premier_generations ADD COLUMN archive_key TEXT;
ALTER TABLE _premier_generations ADD COLUMN replay_key TEXT;
ALTER TABLE _premier_generations ADD COLUMN reaped_at_ms INTEGER;
CREATE INDEX IF NOT EXISTS idx_gens_reaping
  ON _premier_generations (state, execution_id, generation)
  WHERE state = 'REAPING';

ALTER TABLE _premier_steps ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
UPDATE _premier_steps
   SET generation = COALESCE((SELECT active_generation FROM _premier_executions e WHERE e.execution_id = _premier_steps.execution_id), 1);
CREATE INDEX IF NOT EXISTS idx_steps_exec_gen
  ON _premier_steps (execution_id, generation);

ALTER TABLE _premier_compensations ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
UPDATE _premier_compensations
   SET generation = COALESCE((SELECT active_generation FROM _premier_executions e WHERE e.execution_id = _premier_compensations.execution_id), 1);
CREATE INDEX IF NOT EXISTS idx_comps_exec_gen
  ON _premier_compensations (execution_id, generation);

ALTER TABLE _premier_ai_ledger ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
UPDATE _premier_ai_ledger
   SET generation = CASE
     WHEN label = '__prior_generations__' THEN 0
     ELSE COALESCE((SELECT active_generation FROM _premier_executions e WHERE e.execution_id = _premier_ai_ledger.execution_id), 1)
   END;
CREATE INDEX IF NOT EXISTS idx_ai_ledger_exec_gen
  ON _premier_ai_ledger (execution_id, generation);

ALTER TABLE _premier_executions ADD COLUMN lifetime_steps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN continuation_window_start_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN continuations_in_window INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN consecutive_zero_step_continuations INTEGER NOT NULL DEFAULT 0;
`),
  // Migration #14: ADR-0026 +0 rowsWritten unindexed billing deltas on `_premier_executions`,
  // ADR-0013 single-use Event Capability Token SHA-256 hash on `_premier_fibers`, and
  // ADR-0025 `QUARANTINED_POST_RESTORE` status on `_premier_outbox`.
  (s) =>
    s.exec(`
ALTER TABLE _premier_executions ADD COLUMN bill_turns_delta INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN bill_steps_delta INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_executions ADD COLUMN bill_bytes_delta INTEGER NOT NULL DEFAULT 0;
ALTER TABLE _premier_fibers ADD COLUMN wait_event_token_hash TEXT;
ALTER TABLE _premier_events ADD COLUMN target_fiber_id TEXT;

CREATE TABLE _premier_outbox_v14 (
  idempotency_key TEXT PRIMARY KEY,
  execution_id    TEXT NOT NULL,
  target_kind     TEXT NOT NULL,
  target_ref      TEXT NOT NULL,
  payload_cde     BLOB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DLQ', 'QUARANTINED_POST_RESTORE')),
  available_at_ms INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 8,
  last_error      TEXT
) WITHOUT ROWID;
INSERT INTO _premier_outbox_v14
  (idempotency_key, execution_id, target_kind, target_ref, payload_cde, status, available_at_ms, attempts, max_attempts, last_error)
  SELECT idempotency_key, execution_id, target_kind, target_ref, payload_cde, status, available_at_ms, attempts, max_attempts, last_error
  FROM _premier_outbox;
DROP TABLE _premier_outbox;
ALTER TABLE _premier_outbox_v14 RENAME TO _premier_outbox;
CREATE INDEX IF NOT EXISTS idx_outbox_due
  ON _premier_outbox (available_at_ms)
  WHERE status = 'PENDING';
`),
  // A mutation's return value must survive the gap between its SQL commit and the R2 PUT.
  // Reaping or pruning the step also drops unfinished uploads.
  (s) =>
    s.exec(`
CREATE TABLE _premier_mutation_chunks (
  execution_id TEXT NOT NULL,
  fiber_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  part INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (execution_id, fiber_id, step_key, part),
  FOREIGN KEY (execution_id, fiber_id, step_key)
    REFERENCES _premier_steps (execution_id, fiber_id, step_key) ON DELETE CASCADE
) WITHOUT ROWID;
`),
  // NULL pins executions started before 0.1.2 to their original external keys.
  (s) => s.exec(`
ALTER TABLE _premier_executions ADD COLUMN effect_scope TEXT;
CREATE INDEX idx_comp_loser ON _premier_compensations (execution_id, comp_seq DESC) WHERE status = 'LOSER';
`),
  // Tickets issued by earlier builds lack scope and must be reissued after upgrade.
  (s) => s.exec(`
ALTER TABLE _premier_channel_tickets ADD COLUMN auth_scope TEXT;
ALTER TABLE _premier_timers ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
CREATE TABLE _premier_app_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`),
];
export const SCHEMA_VERSION = MIGRATIONS.length;
export const PREMIER_SCHEMA_VERSION = SCHEMA_VERSION;
export const REAP_CHUNK_LIMIT = 500;

export interface AppSchemaWatermark {
  readonly app: number;
  readonly appChecksum: string;
}

const ALLOWED_MIGRATION_VERBS = new Set(["create", "alter", "drop", "insert", "update", "delete", "replace", "with"]);
const FORBIDDEN_MIGRATION_VERBS = new Set([
  "pragma",
  "attach",
  "detach",
  "vacuum",
  "reindex",
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
  "analyze",
  "explain",
]);

/** Split a migration SQL body into discrete statements respecting `CREATE TRIGGER ... BEGIN ... END;` blocks. */
const scFnCall = Function.prototype.call;
const scDefineProp = Object.defineProperty;
const scSetHas = /* @__PURE__ */ scFnCall.bind(Set.prototype.has) as <T>(s: ReadonlySet<T>, v: T) => boolean;
const scStrStartsWith = /* @__PURE__ */ scFnCall.bind(String.prototype.startsWith) as (s: string, p: string) => boolean;
const scCharCodeAt = /* @__PURE__ */ scFnCall.bind(String.prototype.charCodeAt) as (s: string, i: number) => number;
const scIsInteger = Number.isInteger;
const scAssign = Object.assign;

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
  const tokens = tokenizeSqlite(m.sql);
  const stmts = splitMigrationStatements(tokens);
  if (stmts.length === 0) {
    throw scAssign(
      new Error(`PREMIER_E506: Migration v${m.version} ("${m.name}") contains no SQL statements`),
      { code: "PREMIER_E506" },
    );
  }
  for (let si = 0; si < stmts.length; si++) {
    const stmt = stmts[si];
    const first = scTokAt(stmt, 0);
    const verb = first?.kind === "word" ? first.value : "";
    if (!verb || scSetHas(FORBIDDEN_MIGRATION_VERBS, verb) || !scSetHas(ALLOWED_MIGRATION_VERBS, verb)) {
      throw scAssign(
        new Error(
          `PREMIER_E506: Migration v${m.version} ("${m.name}") contains forbidden SQL statement "${verb.toUpperCase() || "UNKNOWN"}" (ADR-0017 §2.3)`,
        ),
        { code: "PREMIER_E506" },
      );
    }
    // Reject `CREATE TEMP / TEMPORARY ...` and `CREATE TABLE temp.*`
    if (verb === "create") {
      const second = scTokAt(stmt, 1);
      if (second?.kind === "word" && (second.value === "temp" || second.value === "temporary")) {
        throw scAssign(
          new Error(`PREMIER_E506: Migration v${m.version} ("${m.name}") cannot create TEMP/TEMPORARY objects in DO SQLite`),
          { code: "PREMIER_E506" },
        );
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
        if (isReservedInternalName(t.value)) {
          throw scAssign(
            new Error(
              `PREMIER_E303: Migration v${m.version} ("${m.name}") cannot access or modify internal identifier "${t.value}"`,
            ),
            { code: "PREMIER_E303" },
          );
        }
        if (t.value === "load_extension" || scStrStartsWith(t.value, "pragma_")) {
          throw scAssign(
            new Error(`PREMIER_E506: Migration v${m.version} ("${m.name}") uses forbidden function "${t.value}"`),
            { code: "PREMIER_E506" },
          );
        }
        // Reject schema-qualified `temp.*` or attached schemas
        const nextTok = scTokAt(stmt, i + 1);
        if (nextTok?.kind === "punct" && nextTok.value === "." && (t.value === "temp" || isReservedInternalName(t.value))) {
          throw scAssign(
            new Error(
              `${t.value === "temp" ? "PREMIER_E506" : "PREMIER_E303"}: Migration v${m.version} ("${m.name}") uses forbidden schema "${t.value}"`,
            ),
            { code: t.value === "temp" ? "PREMIER_E506" : "PREMIER_E303" },
          );
        }
        // Reject transaction/PRAGMA/ATTACH verbs even inside multi-clause bodies (except BEGIN/END inside CREATE TRIGGER)
        if (t.kind === "word" && scSetHas(FORBIDDEN_MIGRATION_VERBS, t.value)) {
          if (isTrigger && t.value === "begin") continue;
          if (t.value === "pragma" || t.value === "attach" || t.value === "detach" || t.value === "vacuum" || t.value === "reindex" || t.value === "begin" || t.value === "commit" || t.value === "rollback" || t.value === "savepoint" || t.value === "release") {
            throw scAssign(
              new Error(`PREMIER_E506: Migration v${m.version} ("${m.name}") contains forbidden keyword "${t.value.toUpperCase()}"`),
              { code: "PREMIER_E506" },
            );
          }
        }
      }
      // Guard single-quoted table/object names everywhere SQLite accepts them (`main.'_premier_steps'`,
      // `ON '_premier_steps'`, `RENAME TO '_premier_evil'`, comma-joins `, '_premier_steps'`, `FROM/JOIN/INTO/UPDATE/TABLE/...`)!
      if (t.kind === "string" && isReservedInternalName(t.value)) {
        const prev = scTokAt(stmt, i - 1);
        if (
          (prev?.kind === "punct" && (prev.value === "." || prev.value === ",")) ||
          (prev?.kind === "word" &&
            (prev.value === "from" ||
              prev.value === "join" ||
              prev.value === "into" ||
              prev.value === "update" ||
              prev.value === "table" ||
              prev.value === "index" ||
              prev.value === "view" ||
              prev.value === "trigger" ||
              prev.value === "exists" ||
              prev.value === "on" ||
              prev.value === "to" ||
              prev.value === "rename" ||
              prev.value === "references"))
        ) {
          throw scAssign(
            new Error(`PREMIER_E303: Migration v${m.version} ("${m.name}") cannot touch internal table "${t.value}"`),
            { code: "PREMIER_E303" },
          );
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
  if (!scIsInteger(currentApp) || currentApp < 0) {
    throw Object.assign(new Error(`PREMIER_E_SCHEMA_WATERMARK: unreadable app schema version ${String(currentApp)}`), {
      code: "PREMIER_E_SCHEMA_WATERMARK",
    });
  }
  // Host downgrade guard (ADR-0017 §2.3 -> PREMIER_E513)
  if (currentApp > migrations.length) {
    throw Object.assign(
      new Error(`PREMIER_E513: DO app schema is at version ${currentApp}, but this host build only knows up to ${migrations.length}`),
      { code: "PREMIER_E513" },
    );
  }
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
        throw scAssign(
          new Error(
            `PREMIER_E512: Historical migration v${v} ("${String(row.name)}") checksum drifted (stored=${String(row.checksum)}, host=${expected?.checksum ?? "missing"})`,
          ),
          { code: "PREMIER_E512" },
        );
      }
    }
    if (currentApp === migrations.length && rawWm?.appChecksum !== expectedChain) {
      throw scAssign(
        new Error(`PREMIER_E512: App schema watermark checksum mismatch at v${currentApp}`),
        { code: "PREMIER_E512" },
      );
    }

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
          throw scAssign(
            new Error(`PREMIER_E515: Table "${tname}" has ${cols.length} columns (Cloudflare DO SQLite limit is ${REPO_LIMITS.maxColumnsPerTable})`),
            { code: "PREMIER_E515" },
          );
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
  if (typeof current !== "number" || !Number.isInteger(current) || current < 0) {
    throw Object.assign(new Error(`PREMIER_E_SCHEMA_WATERMARK: unreadable schema version ${String(current)}`), { code: "PREMIER_E_SCHEMA_WATERMARK" });
  }
  // Written by newer code: running would use tables this build does not know, and stamping would hide that.
  if (current > migrations.length) {
    throw Object.assign(
      new Error(`PREMIER_E_SCHEMA_NEWER: database is at schema version ${current}, this build knows up to ${migrations.length}`),
      { code: "PREMIER_E_SCHEMA_NEWER" },
    );
  }
  storage.transactionSync(() => {
    // A missing watermark alone does not prove the database is empty. The Node
    // adapter and host create their own tables before the runtime can read KV.
    // Any other Premier object requires migration.
    let from = current;
    if (current === 0 && migrations === MIGRATIONS && BOOTSTRAP_VERSION <= migrations.length &&
        !storage.get(`SELECT 1 AS present FROM sqlite_master WHERE name GLOB '_premier_*'
          AND NOT (type='table' AND name IN ('_premier_node_kv','_premier_node_alarm','_premier_host_owner')) LIMIT 1`)) {
      storage.exec(BOOTSTRAP_SQL);
      from = BOOTSTRAP_VERSION;
    }
    for (let v = from; v < migrations.length; v++) migrations[v](storage);
    storage.kv.put(SCHEMA_WATERMARK_KEY, migrations.length);
  });
  return true;
}
