// SPDX-License-Identifier: MIT OR Apache-2.0
// Authoritative 21-table DO SQLite runtime bootstrap (ADR-0010, ADR-0017)
// Uses synchronous ctx.storage.kv("_premier:schema_watermark") — never unsupported DO SQLite pragmas!

export const SCHEMA_WATERMARK_KEY = "_premier:schema_watermark";
export const SCHEMA_VERSION = 1;

export interface DoStorageAdapter {
  kv: {
    get(key: string): unknown;
    put(key: string, value: unknown): void;
    delete(key: string): void;
  };
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): unknown;
  get(sql: string, params?: unknown[]): Record<string, unknown> | undefined;
  all(sql: string, params?: unknown[]): Record<string, unknown>[];
  setAlarm(tsMs: number): void;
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
  fiber_id      TEXT PRIMARY KEY,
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
  pending_comp  TEXT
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

CREATE INDEX IF NOT EXISTS idx_events_unconsumed
  ON _premier_events (execution_id, event_key, event_seq, visible_gen)
  WHERE consumed = 0;

CREATE INDEX IF NOT EXISTS idx_comp_pending
  ON _premier_compensations (execution_id, comp_seq DESC)
  WHERE status = 'PENDING';
`;

export function ensureRuntimeSchema(storage: DoStorageAdapter): boolean {
  const current = storage.kv.get(SCHEMA_WATERMARK_KEY);
  if (current === SCHEMA_VERSION) return false;
  storage.transactionSync(() => {
    if (storage.kv.get(SCHEMA_WATERMARK_KEY) === SCHEMA_VERSION) return;
    storage.exec(RUNTIME_CORE_DDL);
    storage.kv.put(SCHEMA_WATERMARK_KEY, SCHEMA_VERSION);
  });
  return true;
}
