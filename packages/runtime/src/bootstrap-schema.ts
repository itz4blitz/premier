// SPDX-License-Identifier: MIT OR Apache-2.0
// Runtime schema migrations and synthesized clean-install DDL.
import type { DoStorageAdapter } from "./schema.ts";

export type Migration = (storage: DoStorageAdapter) => void;

export const RUNTIME_CORE_DDL = ` CREATE TABLE IF NOT EXISTS _premier_meta ( key TEXT PRIMARY KEY, value TEXT NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_executions ( execution_id TEXT PRIMARY KEY, durable_name TEXT NOT NULL, bundle_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'RUNNING', active_generation INTEGER NOT NULL DEFAULT 1, result_cde BLOB, error_cde BLOB, wake_count INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_fibers ( fiber_id TEXT NOT NULL, execution_id TEXT NOT NULL, parent_id TEXT, status TEXT NOT NULL DEFAULT 'READY', pc INTEGER NOT NULL DEFAULT 0, loop_iter INTEGER NOT NULL DEFAULT 0, rng_seq INTEGER NOT NULL DEFAULT 0, fencing_token INTEGER NOT NULL DEFAULT 1, res_slot TEXT, wait_kind TEXT, wait_label TEXT, wait_event TEXT, wake_at_ms INTEGER, slots_cde BLOB NOT NULL, pending_comp TEXT, PRIMARY KEY (execution_id, fiber_id) ); CREATE TABLE IF NOT EXISTS _premier_steps ( execution_id TEXT NOT NULL, fiber_id TEXT NOT NULL, step_key TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, result_cde BLOB, error_cde BLOB, PRIMARY KEY (execution_id, fiber_id, step_key) ); CREATE TABLE IF NOT EXISTS _premier_compensations ( comp_seq INTEGER PRIMARY KEY AUTOINCREMENT, execution_id TEXT NOT NULL, fiber_id TEXT NOT NULL, label TEXT NOT NULL, handler_name TEXT NOT NULL, args_cde BLOB NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING' ); CREATE TABLE IF NOT EXISTS _premier_events ( event_seq INTEGER PRIMARY KEY AUTOINCREMENT, execution_id TEXT NOT NULL, event_key TEXT NOT NULL, visible_gen INTEGER NOT NULL DEFAULT 1, consumed INTEGER NOT NULL DEFAULT 0, payload_cde BLOB NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_ai_ledger ( entry_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL, reserved_nanos TEXT NOT NULL, settled_nanos TEXT NOT NULL DEFAULT '0', created_at_ms INTEGER NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_generations ( execution_id TEXT NOT NULL, generation INTEGER NOT NULL, archived_at INTEGER NOT NULL, PRIMARY KEY (execution_id, generation) ); CREATE TABLE IF NOT EXISTS _premier_timers ( timer_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, kind TEXT NOT NULL, due_at_ms INTEGER NOT NULL, payload_cde BLOB, fired INTEGER NOT NULL DEFAULT 0 ); CREATE TABLE IF NOT EXISTS _premier_idempotency ( idempotency_key TEXT PRIMARY KEY, method TEXT NOT NULL, result_cde BLOB NOT NULL, created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_rpc_nonces ( nonce TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_rate_limits ( rate_key TEXT PRIMARY KEY, tat_ms INTEGER NOT NULL ); CREATE TABLE IF NOT EXISTS _premier_channel_log ( seq INTEGER PRIMARY KEY AUTOINCREMENT, channel_name TEXT NOT NULL, payload_cde BLOB NOT NULL, created_at_ms INTEGER NOT NULL ); CREATE INDEX IF NOT EXISTS idx_timers_due ON _premier_timers (due_at_ms ASC) WHERE fired = 0; CREATE INDEX IF NOT EXISTS idx_events_unconsumed ON _premier_events (execution_id, event_key, event_seq, visible_gen) WHERE consumed = 0; CREATE INDEX IF NOT EXISTS idx_comp_pending ON _premier_compensations (execution_id, comp_seq DESC) WHERE status = 'PENDING'; `;

const actGen = (t: string) => `COALESCE((SELECT active_generation FROM _premier_executions e WHERE e.execution_id = ${t}.execution_id), 1)`;

export const MIGRATIONS: readonly Migration[] = [
  (s) => s.exec(RUNTIME_CORE_DDL),
  // Sagas: a compensation keeps what its compiled handler captured and a key that makes registering it idempotent; a fiber keeps the throw it is unwinding.
  (s) =>
    s.exec(` ALTER TABLE _premier_compensations ADD COLUMN comp_key TEXT; ALTER TABLE _premier_compensations ADD COLUMN captures_cde BLOB; ALTER TABLE _premier_compensations ADD COLUMN error_cde BLOB; CREATE UNIQUE INDEX IF NOT EXISTS idx_comp_key ON _premier_compensations (execution_id, comp_key); ALTER TABLE _premier_fibers ADD COLUMN unwind_cde BLOB; `),
  // Deploy safety: the replay hash of the build whose frame layout the execution's rows were written with. NULL on rows older than this step.
  (s) => s.exec(`ALTER TABLE _premier_executions ADD COLUMN replay_plan_hash TEXT;`),
  // A turn that threw: how many in a row, and when the alarm tries the next one (NULL while none is owed).
  (s) =>
    s.exec(` ALTER TABLE _premier_executions ADD COLUMN drive_failures INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN retry_at_ms INTEGER; `),
  // What is due or cut off is found through an index, not by reading every execution the cell ever ran; an RPC
  // idempotency key remembers the call it was used for; a compensation knows when its step's result could not be kept.
  (s) =>
    s.exec(` CREATE INDEX IF NOT EXISTS idx_fibers_status ON _premier_fibers (status, wake_at_ms); CREATE INDEX IF NOT EXISTS idx_exec_retry ON _premier_executions (retry_at_ms) WHERE retry_at_ms IS NOT NULL; CREATE INDEX IF NOT EXISTS idx_exec_blocked ON _premier_executions (status) WHERE status = 'BLOCKED'; CREATE INDEX IF NOT EXISTS idx_premier_rpc_nonces_exp ON _premier_rpc_nonces (expires_at_ms); ALTER TABLE _premier_idempotency ADD COLUMN args_hash TEXT; ALTER TABLE _premier_compensations ADD COLUMN no_result INTEGER NOT NULL DEFAULT 0; `),
  // A compensation counts its runs so a transient failure is retried a bounded number of times; a step counts the
  // times its body was started, so one that keeps killing the process is failed instead of re-run forever; the lookups that
  // expire idempotency keys, total an execution's AI spend and read a channel's log go through an index.
  (s) =>
    s.exec(` ALTER TABLE _premier_compensations ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_steps ADD COLUMN runs INTEGER NOT NULL DEFAULT 0; CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON _premier_idempotency (expires_at_ms); CREATE INDEX IF NOT EXISTS idx_ai_ledger_exec ON _premier_ai_ledger (execution_id); CREATE INDEX IF NOT EXISTS idx_channel_log_name_seq ON _premier_channel_log (channel_name, seq); `),
  // The W3C traceparent an execution was started under, so every later turn (an alarm too) reports into the same trace.
  (s) => s.exec(`ALTER TABLE _premier_executions ADD COLUMN traceparent TEXT;`),
  // Durable spillover blob ledger for orphan R2 GC, plus indexes for retention pruning, execution timers/events, and channel log GC.
  (s) =>
    s.exec(` CREATE TABLE IF NOT EXISTS _premier_blobs ( blob_key TEXT PRIMARY KEY, execution_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL ); CREATE INDEX IF NOT EXISTS idx_blobs_exec ON _premier_blobs (execution_id); CREATE INDEX IF NOT EXISTS idx_exec_status_updated ON _premier_executions (status, updated_at_ms); CREATE INDEX IF NOT EXISTS idx_timers_exec ON _premier_timers (execution_id); CREATE INDEX IF NOT EXISTS idx_events_exec ON _premier_events (execution_id); CREATE INDEX IF NOT EXISTS idx_channel_log_created ON _premier_channel_log (created_at_ms); `),
  // ADR-0007/0015/0021: monotonic R2 spillover dedup/GC table (_premier_blob_refs),
  // jurisdictional residency enforcement, and per-execution circuit-breaker counters.
  (s) =>
    s.exec(` CREATE TABLE IF NOT EXISTS _premier_blob_refs ( blob_id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, content_hmac BLOB NOT NULL, content_sha256 BLOB NOT NULL, iv_blob BLOB NOT NULL, byte_length INTEGER NOT NULL DEFAULT 0, compressed_bytes INTEGER NOT NULL DEFAULT 0, workflow_ref_count INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL CHECK (state IN ('PENDING', 'ACTIVE', 'DELETING')), kid INTEGER NOT NULL DEFAULT 1, gc_after INTEGER ) WITHOUT ROWID; CREATE UNIQUE INDEX IF NOT EXISTS idx_blob_refs_active_hmac ON _premier_blob_refs(content_hmac, kid) WHERE state = 'ACTIVE'; CREATE INDEX IF NOT EXISTS idx_premier_blob_gc ON _premier_blob_refs(gc_after) WHERE state IN ('PENDING', 'DELETING'); ALTER TABLE _premier_executions ADD COLUMN jurisdiction TEXT; ALTER TABLE _premier_executions ADD COLUMN generation_started_at_ms INTEGER; ALTER TABLE _premier_executions ADD COLUMN total_steps INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN last_step_label TEXT; ALTER TABLE _premier_executions ADD COLUMN consecutive_same_label INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN spilled_bytes INTEGER NOT NULL DEFAULT 0; `),
  // ADR-0023 + ADR-0010: durable schedules/debounce/throttle (_premier_schedules), concurrency semaphores/fair queues/GCRA (_premier_leases),
  // and co-transactional outbox/inbox (_premier_outbox, _premier_inbox).
  (s) =>
    s.exec(` CREATE TABLE IF NOT EXISTS _premier_schedules ( schedule_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, kind INTEGER NOT NULL, spec TEXT NOT NULL, tz TEXT NOT NULL DEFAULT 'UTC', overlap_policy INTEGER NOT NULL DEFAULT 0, catchup_ms INTEGER NOT NULL DEFAULT 0, jitter_bps INTEGER NOT NULL DEFAULT 0, dst_gap_policy INTEGER NOT NULL DEFAULT 0, state INTEGER NOT NULL DEFAULT 1, next_fire_ms INTEGER, nominal_fire_ms INTEGER, last_wall_key TEXT, active_run_id TEXT, buffered_fire_ms INTEGER, target_name TEXT NOT NULL, payload BLOB, version INTEGER NOT NULL DEFAULT 1, updated_ms INTEGER NOT NULL ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS idx_schedules_next ON _premier_schedules (next_fire_ms, schedule_id) WHERE state = 1 AND next_fire_ms IS NOT NULL; CREATE INDEX IF NOT EXISTS idx_schedules_buffered ON _premier_schedules (active_run_id) WHERE buffered_fire_ms IS NOT NULL; CREATE TABLE IF NOT EXISTS _premier_leases ( limiter_key TEXT NOT NULL, lease_id TEXT NOT NULL, tenant_id TEXT NOT NULL, kind INTEGER NOT NULL, weight INTEGER NOT NULL DEFAULT 1, expires_at_ms INTEGER NOT NULL, vtime REAL, callback_ref TEXT, PRIMARY KEY (limiter_key, lease_id) ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS idx_leases_expiry ON _premier_leases (expires_at_ms, limiter_key, lease_id) WHERE kind IN (0, 1); CREATE INDEX IF NOT EXISTS idx_leases_waiters ON _premier_leases (limiter_key, vtime, lease_id) WHERE kind = 1; CREATE TABLE IF NOT EXISTS _premier_outbox ( idempotency_key TEXT PRIMARY KEY, execution_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_ref TEXT NOT NULL, payload_cde BLOB NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DLQ')), available_at_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 8, last_error TEXT ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS idx_outbox_due ON _premier_outbox (available_at_ms) WHERE status = 'PENDING'; CREATE TABLE IF NOT EXISTS _premier_inbox ( idempotency_key TEXT PRIMARY KEY, received_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, response_cde BLOB ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS idx_inbox_expires ON _premier_inbox (expires_at_ms); `),
  // Migration #11: ADR-0006 & ADR-0019 hibernatable WS channel v2 bounded ring buffer,
  // watermarks, single-use channel tickets, and Dual-Gate revoked session ledger.
  (s) =>
    s.exec(` ALTER TABLE _premier_channel_log ADD COLUMN scope_hash TEXT NOT NULL DEFAULT ''; ALTER TABLE _premier_channel_log ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_channel_log ADD COLUMN authz_tag TEXT; CREATE INDEX IF NOT EXISTS idx_pcl_ch_scope_seq ON _premier_channel_log (channel_name, scope_hash, seq); CREATE TABLE IF NOT EXISTS _premier_channel_watermarks ( channel_name TEXT NOT NULL, scope_hash TEXT NOT NULL, min_seq INTEGER NOT NULL, max_seq INTEGER NOT NULL, event_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, PRIMARY KEY (channel_name, scope_hash) ) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS _premier_revoked_sessions ( session_id TEXT PRIMARY KEY, revoked_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS idx_revoked_sessions_exp ON _premier_revoked_sessions (expires_at_ms); CREATE TABLE IF NOT EXISTS _premier_channel_tickets ( ticket_hash TEXT PRIMARY KEY, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, principal_id TEXT NOT NULL, session_id TEXT NOT NULL, auth_epoch INTEGER NOT NULL, auth_exp_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL ) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS idx_channel_tickets_exp ON _premier_channel_tickets (expires_at_ms); `),
  // Migration #12: ADR-0017 declarative SQLite app migration checksum ledger (`_premier_schema_migrations`).
  (s) =>
    s.exec(` CREATE TABLE IF NOT EXISTS _premier_schema_migrations ( scope TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at_ms INTEGER NOT NULL, PRIMARY KEY (scope, version) ) WITHOUT ROWID; `),
  // Migration #13: ADR-0020 true O(1) continueAsNew chunk reaping (`REAPING` generations),
  // per-generation step/compensation tagging, and continuation loop circuit breaker counters.
  (s) =>
    s.exec(` ALTER TABLE _premier_generations ADD COLUMN state TEXT NOT NULL DEFAULT 'ARCHIVED'; ALTER TABLE _premier_generations ADD COLUMN archive_key TEXT; ALTER TABLE _premier_generations ADD COLUMN replay_key TEXT; ALTER TABLE _premier_generations ADD COLUMN reaped_at_ms INTEGER; CREATE INDEX IF NOT EXISTS idx_gens_reaping ON _premier_generations (state, execution_id, generation) WHERE state = 'REAPING'; ALTER TABLE _premier_steps ADD COLUMN generation INTEGER NOT NULL DEFAULT 0; UPDATE _premier_steps SET generation = ${actGen("_premier_steps")}; CREATE INDEX IF NOT EXISTS idx_steps_exec_gen ON _premier_steps (execution_id, generation); ALTER TABLE _premier_compensations ADD COLUMN generation INTEGER NOT NULL DEFAULT 0; UPDATE _premier_compensations SET generation = ${actGen("_premier_compensations")}; CREATE INDEX IF NOT EXISTS idx_comps_exec_gen ON _premier_compensations (execution_id, generation); ALTER TABLE _premier_ai_ledger ADD COLUMN generation INTEGER NOT NULL DEFAULT 1; UPDATE _premier_ai_ledger SET generation = CASE WHEN label = '__prior_generations__' THEN 0 ELSE ${actGen("_premier_ai_ledger")} END; CREATE INDEX IF NOT EXISTS idx_ai_ledger_exec_gen ON _premier_ai_ledger (execution_id, generation); ALTER TABLE _premier_executions ADD COLUMN lifetime_steps INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN continuation_window_start_ms INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN continuations_in_window INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN consecutive_zero_step_continuations INTEGER NOT NULL DEFAULT 0; `),
  // Migration #14: ADR-0026 +0 rowsWritten unindexed billing deltas on `_premier_executions`,
  // ADR-0013 single-use Event Capability Token SHA-256 hash on `_premier_fibers`, and
  // ADR-0025 `QUARANTINED_POST_RESTORE` status on `_premier_outbox`.
  (s) =>
    s.exec(` ALTER TABLE _premier_executions ADD COLUMN bill_turns_delta INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN bill_steps_delta INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_executions ADD COLUMN bill_bytes_delta INTEGER NOT NULL DEFAULT 0; ALTER TABLE _premier_fibers ADD COLUMN wait_event_token_hash TEXT; ALTER TABLE _premier_events ADD COLUMN target_fiber_id TEXT; CREATE TABLE _premier_outbox_v14 ( idempotency_key TEXT PRIMARY KEY, execution_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_ref TEXT NOT NULL, payload_cde BLOB NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DLQ', 'QUARANTINED_POST_RESTORE')), available_at_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 8, last_error TEXT ) WITHOUT ROWID; INSERT INTO _premier_outbox_v14 SELECT * FROM _premier_outbox; DROP TABLE _premier_outbox; ALTER TABLE _premier_outbox_v14 RENAME TO _premier_outbox; CREATE INDEX IF NOT EXISTS idx_outbox_due ON _premier_outbox (available_at_ms) WHERE status = 'PENDING'; `),
  // A mutation's return value must survive the gap between its SQL commit and the R2 PUT.
  // Reaping or pruning the step also drops unfinished uploads.
  (s) =>
    s.exec(` CREATE TABLE _premier_mutation_chunks ( execution_id TEXT NOT NULL, fiber_id TEXT NOT NULL, step_key TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (execution_id, fiber_id, step_key, part), FOREIGN KEY (execution_id, fiber_id, step_key) REFERENCES _premier_steps (execution_id, fiber_id, step_key) ON DELETE CASCADE ) WITHOUT ROWID; `),
  // NULL pins executions started before 0.1.2 to their original external keys.
  (s) => s.exec(` ALTER TABLE _premier_executions ADD COLUMN effect_scope TEXT; CREATE INDEX idx_comp_loser ON _premier_compensations (execution_id, comp_seq DESC) WHERE status = 'LOSER'; `),
  // Tickets issued by earlier builds lack scope and must be reissued after upgrade.
  (s) => s.exec(` ALTER TABLE _premier_channel_tickets ADD COLUMN auth_scope TEXT; ALTER TABLE _premier_timers ADD COLUMN generation INTEGER NOT NULL DEFAULT 0; CREATE TABLE _premier_app_kv ( key TEXT PRIMARY KEY, value TEXT NOT NULL ); `),
];

export const BOOTSTRAP_VERSION = MIGRATIONS.length;

function buildBootstrapSql(): string {
  const t = new Map<string, string>();
  const i = new Map<string, { t: string; s: string }>();
  const q = (s: string) => s.replaceAll('"', "");
  for (const r of MIGRATIONS) r({
    exec(sql: string) {
      for (const raw of sql.split(";")) {
        const s = raw.trim();
        if (!s) continue;
        let m = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w]+"?)\s*\(/i.exec(s);
        if (m) {
          t.set(q(m[1]), s.replace(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+/i, "CREATE TABLE "));
          continue;
        }
        m = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[\w]+"?)\s+ON\s+("?[\w]+"?)/i.exec(s);
        if (m) {
          i.set(q(m[1]), {
            t: q(m[2]),
            s: s.replace(/^(CREATE\s+(?:UNIQUE\s+)?INDEX)\s+IF\s+NOT\s+EXISTS\s+/i, "$1 "),
          });
          continue;
        }
        m = /^ALTER\s+TABLE\s+("?[\w]+"?)\s+ADD\s+COLUMN\s+([\s\S]+)$/i.exec(s);
        if (m) {
          const n = q(m[1]);
          const cur = t.get(n)!;
          const wr = cur.endsWith(" WITHOUT ROWID") ? " WITHOUT ROWID" : "";
          const base = wr ? cur.slice(0, -wr.length) : cur;
          const pk = /,\s*PRIMARY\s+KEY\s*\(/i.test(base);
          t.set(n, (pk ? base.replace(/(,\s*PRIMARY\s+KEY\s*\()/, ", " + m[2] + "$1") : base.slice(0, base.lastIndexOf(")")) + ", " + m[2] + ")") + wr);
          continue;
        }
        m = /^DROP\s+TABLE\s+("?[\w]+"?)$/i.exec(s);
        if (m) {
          const d = q(m[1]);
          t.delete(d);
          for (const [k, v] of i) if (v.t === d) i.delete(k);
          continue;
        }
        m = /^ALTER\s+TABLE\s+("?[\w]+"?)\s+RENAME\s+TO\s+("?[\w]+"?)$/i.exec(s);
        if (m) {
          const o = q(m[1]);
          const n = q(m[2]);
          const cur = t.get(o)!;
          t.delete(o);
          t.set(n, cur.replace(o, '"' + n + '"'));
        }
      }
    },
  } as never);
  return "\n" + [...t.values(), ...[...i.values()].map((v) => v.s)].join(";\n\n") + ";\n";
}

export const BOOTSTRAP_SQL = buildBootstrapSql();
