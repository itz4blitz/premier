-- =============================================================================
-- Premier v5 Authoritative Durable Object SQLite System Schema
-- File: docs/specs/AUTHORITATIVE_SQLITE_SCHEMA.sql
-- Target: Cloudflare Durable Objects SQLite (SQLite 3.45+ compatible DDL)
-- =============================================================================
--
-- STATUS (checked against the source on 2026-12-10): design document.
-- This is not the schema the runtime uses. The runtime sets up 13 tables,
-- defined in packages/runtime/src/schema.ts. Nine of them share a name with
-- a table in this file; their columns are not checked against this file.
-- This file is executed only by spec-simulations/sim_design_schema_transactions.ts,
-- a simulation of the design that runs no shipped code.
--
-- LOCKED v5 ARCHITECTURAL INVARIANTS:
--   1. Total System Tables: 21 (13 Core Runtime + 8 Subsystem, incl. _premier_webhooks ADR-0027).
--   2. ZERO PRAGMA user_version:
--        Cloudflare DO SQLite does not support PRAGMA user_version. Cold-boot
--        schema versioning reads/writes ctx.storage.kv.get("_premier:schema_watermark")
--        and records migration history in _premier_schema_migrations (ADR-0017).
--   3. ZERO INSERT OR REPLACE:
--        Runtime DML MUST use explicit INSERT ... ON CONFLICT (...) DO UPDATE
--        or targeted UPDATE statements omitting unchanged indexed columns.
--   4. Storage Layout (WITHOUT ROWID vs. Default ROWID):
--        - Small lookup, metadata, queue, refcount, compensation, schedule,
--          lease, and ledger tables (12) use WITHOUT ROWID.
--        - Blob-heavy tables (8: _premier_executions, _premier_fibers,
--          _premier_stack_frames, _premier_joins, _premier_join_results,
--          _premier_steps, _premier_events, _premier_channel_log) use default
--          ROWID (and _premier_events requires ROWID for AUTOINCREMENT).
--   5. Partial Indexes Only:
--        All 15 secondary indexes use WHERE predicates so completed/inactive
--        rows incur zero index maintenance rowsWritten billing (ADR-0015).
--   6. Cloudflare DO SQLite Limits:
--        Maximum column count across all 21 tables is 24 (_premier_fibers),
--        well beneath Cloudflare's 100-column-per-table hard limit.
--   7. Idempotent Bootstrap:
--        Every statement uses IF NOT EXISTS and terminates with ';'.
--
-- =============================================================================


-- =============================================================================
-- SECTION I: 13 CORE RUNTIME TABLES (ADR-0010, ADR-0007, ADR-0014, ADR-0021)
-- =============================================================================

-- 1. _premier_meta (Core #1 | WITHOUT ROWID)
CREATE TABLE IF NOT EXISTS _premier_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    CHECK (key != 'op_mode' OR value IN ('NORMAL', 'RESTORED_PAUSED'))
) WITHOUT ROWID;

-- 2. _premier_revoked_sessions (Core #2 | WITHOUT ROWID)
CREATE TABLE IF NOT EXISTS _premier_revoked_sessions (
    session_id    TEXT    PRIMARY KEY,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0)
) WITHOUT ROWID;

-- 3. _premier_executions (Core #3 | ROWID)
CREATE TABLE IF NOT EXISTS _premier_executions (
    execution_id      TEXT    PRIMARY KEY,
    root_fn_id        TEXT    NOT NULL,
    status            TEXT    NOT NULL
        CHECK (status IN (
            'RUNNING',
            'SUSPENDED',
            'CANCELLING',
            'COMPLETED',
            'FAILED',
            'CANCELLED',
            'FORCE_CANCELLED',
            'DLQ',
            'QUARANTINED'
        )),
    active_generation INTEGER NOT NULL DEFAULT 0 CHECK (active_generation >= 0),
    lifetime_steps    INTEGER NOT NULL DEFAULT 0 CHECK (lifetime_steps >= 0),
    priority          INTEGER NOT NULL DEFAULT 0,
    trace_ctx         TEXT,
    rows_written      INTEGER NOT NULL DEFAULT 0 CHECK (rows_written >= 0),
    bytes_spilled     INTEGER NOT NULL DEFAULT 0 CHECK (bytes_spilled >= 0),
    same_label_streak INTEGER NOT NULL DEFAULT 0 CHECK (same_label_streak >= 0),
    bill_turns_delta  INTEGER NOT NULL DEFAULT 0 CHECK (bill_turns_delta >= 0), -- unindexed! +0 rowsWritten (ADR-0026 v5.4)
    bill_steps_delta  INTEGER NOT NULL DEFAULT 0 CHECK (bill_steps_delta >= 0), -- unindexed! +0 rowsWritten
    bill_bytes_delta  INTEGER NOT NULL DEFAULT 0 CHECK (bill_bytes_delta >= 0), -- unindexed! +0 rowsWritten
    dlq_code          TEXT,
    dlq_reason        TEXT,
    result_blob       BLOB,
    cancel_reason     BLOB,
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL,
    expires_at_ms     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_exec_ttl
    ON _premier_executions (expires_at_ms)
    WHERE expires_at_ms IS NOT NULL;

-- 4. _premier_fibers (Core #4 | ROWID)
CREATE TABLE IF NOT EXISTS _premier_fibers (
    execution_id        TEXT    NOT NULL,
    fiber_id            TEXT    NOT NULL,
    generation          INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    parent_fiber_id     TEXT,
    parent_join_id      TEXT,
    join_slot_index     INTEGER CHECK (join_slot_index IS NULL OR join_slot_index >= 0),
    fiber_kind          TEXT    NOT NULL,
    bundle_hash         TEXT    NOT NULL,
    status              TEXT    NOT NULL,
    fencing_token       INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
    rng_seq             INTEGER NOT NULL DEFAULT 0 CHECK (rng_seq >= 0),
    stack_depth         INTEGER NOT NULL DEFAULT 0 CHECK (stack_depth >= 0),
    step_seq            INTEGER NOT NULL DEFAULT 0 CHECK (step_seq >= 0),
    pending_step_json   TEXT,
    wake_at_ms          INTEGER,
    wait_event_key      TEXT,
    wait_nonce          TEXT,
    wait_event_tok_hash TEXT,
    child_exec_id       TEXT,
    cancel_reason       BLOB,
    cancel_deadline_ms  INTEGER,
    cleanup_errors      BLOB,
    result_blob         BLOB,
    updated_at_ms       INTEGER NOT NULL,
    PRIMARY KEY (execution_id, fiber_id)
);

CREATE INDEX IF NOT EXISTS idx_fibers_wake
    ON _premier_fibers (bundle_hash, wake_at_ms)
    WHERE status = 'SUSPENDED_TIMER';

CREATE INDEX IF NOT EXISTS idx_fibers_event
    ON _premier_fibers (wait_event_key)
    WHERE status = 'SUSPENDED_EVENT';

CREATE INDEX IF NOT EXISTS idx_fibers_cancel_dl
    ON _premier_fibers (cancel_deadline_ms)
    WHERE status = 'CANCELLING';

CREATE INDEX IF NOT EXISTS idx_fibers_join
    ON _premier_fibers (execution_id, parent_join_id, join_slot_index)
    WHERE parent_join_id IS NOT NULL;

-- 5. _premier_stack_frames (Core #5 | ROWID; rollback_log_blob moved to _premier_compensations in v4)
CREATE TABLE IF NOT EXISTS _premier_stack_frames (
    execution_id    TEXT    NOT NULL,
    fiber_id        TEXT    NOT NULL,
    depth           INTEGER NOT NULL CHECK (depth >= 0),
    frame_id        TEXT    NOT NULL,
    fn_id           TEXT    NOT NULL,
    bundle_hash     TEXT    NOT NULL,
    pc_label        TEXT    NOT NULL,
    live_vars_blob  BLOB    NOT NULL,
    comp_stack_blob BLOB,
    loop_path_json  TEXT,
    blob_ids_json   TEXT,
    updated_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, fiber_id, depth)
);

-- 6. _premier_compensations (Core #6 / v4 Core Table #13 | WITHOUT ROWID)
--    Execution-scoped LIFO Saga compensations promoted on normal child/branch return.
--    v5: blob_ids_json tracks R2 spillover refs atomically with _premier_blob_refs;
--        promoted_seq persists deterministic unwind ordering after ctx.all barriers.
CREATE TABLE IF NOT EXISTS _premier_compensations (
    execution_id    TEXT    NOT NULL,
    generation      INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    seq             INTEGER NOT NULL CHECK (seq >= 0),
    promoted_seq    INTEGER NOT NULL DEFAULT 0 CHECK (promoted_seq >= 0),
    scope_fiber_id  TEXT    NOT NULL,
    scope_frame_id  TEXT    NOT NULL,
    bundle_hash     TEXT    NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'REGISTERED'
        CHECK (status IN ('REGISTERED', 'RUNNING', 'SUCCEEDED', 'DLQ')),
    fn_ref_blob     BLOB    NOT NULL,
    args_blob       BLOB,
    blob_ids_json   TEXT,
    idempotency_key TEXT    NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error_blob BLOB,
    updated_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, generation, seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_comp_active
    ON _premier_compensations (execution_id, generation, scope_frame_id, promoted_seq, seq)
    WHERE status IN ('REGISTERED', 'RUNNING');

-- 7. _premier_joins (Core #7 | ROWID)
CREATE TABLE IF NOT EXISTS _premier_joins (
    execution_id    TEXT    NOT NULL,
    join_id         TEXT    NOT NULL,
    owner_fiber_id  TEXT    NOT NULL,
    owner_depth     INTEGER NOT NULL CHECK (owner_depth >= 0),
    policy          TEXT    NOT NULL,
    status          TEXT    NOT NULL,
    total_count     INTEGER NOT NULL CHECK (total_count >= 0),
    active_count    INTEGER NOT NULL DEFAULT 0 CHECK (active_count >= 0),
    completed_count INTEGER NOT NULL DEFAULT 0 CHECK (completed_count >= 0),
    next_index      INTEGER NOT NULL DEFAULT 0 CHECK (next_index >= 0),
    max_concurrency INTEGER CHECK (max_concurrency IS NULL OR max_concurrency > 0),
    attempt         INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    max_attempts    INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts >= 1),
    winner_slot     INTEGER CHECK (winner_slot IS NULL OR winner_slot >= 0),
    error_blob      BLOB,
    config_blob     BLOB,
    updated_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, join_id)
);

-- 8. _premier_join_results (Core #8 | ROWID)
CREATE TABLE IF NOT EXISTS _premier_join_results (
    execution_id  TEXT    NOT NULL,
    join_id       TEXT    NOT NULL,
    slot_index    INTEGER NOT NULL CHECK (slot_index >= 0),
    status        TEXT    NOT NULL,
    result_blob   BLOB,
    blob_ids_json TEXT,
    PRIMARY KEY (execution_id, join_id, slot_index)
);

-- 9. _premier_steps (Core #9 | ROWID; NO secondary UNIQUE index on idempotency_key!)
CREATE TABLE IF NOT EXISTS _premier_steps (
    execution_id    TEXT    NOT NULL,
    fiber_id        TEXT    NOT NULL,
    generation      INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    step_seq        INTEGER NOT NULL CHECK (step_seq >= 0),
    label           TEXT    NOT NULL,
    idempotency_key TEXT    NOT NULL,
    status          TEXT    NOT NULL,
    result_blob     BLOB,
    blob_ids_json   TEXT,
    attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    updated_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, fiber_id, generation, step_seq)
);

-- 10. _premier_events (Core #10 | ROWID - AUTOINCREMENT)
--     v5: O(1) continueAsNew - NO bulk UPDATE on visible_gen! Queries match
--         WHERE execution_id = ? AND event_key = ? AND visible_gen <= active_gen
--         AND consumed_by_fiber IS NULL. P2 reaps consumed rows and decrements blob_ids_json.
CREATE TABLE IF NOT EXISTS _premier_events (
    execution_id      TEXT    NOT NULL,
    event_seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    visible_gen       INTEGER NOT NULL DEFAULT 0 CHECK (visible_gen >= 0),
    event_key         TEXT    NOT NULL,
    idempotency_key   TEXT    NOT NULL UNIQUE,
    payload_blob      BLOB,
    blob_ids_json     TEXT,
    consumed_by_fiber TEXT,
    created_at_ms     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_unconsumed
    ON _premier_events (execution_id, event_key, event_seq, visible_gen)
    WHERE consumed_by_fiber IS NULL;

-- 11. _premier_outbox (Core #11 | WITHOUT ROWID)
CREATE TABLE IF NOT EXISTS _premier_outbox (
    idempotency_key TEXT    PRIMARY KEY,
    execution_id    TEXT    NOT NULL,
    fiber_id        TEXT,
    bundle_hash     TEXT,
    target_kind     TEXT    NOT NULL,
    target_ref      TEXT    NOT NULL,
    payload_blob    BLOB    NOT NULL,
    blob_ids_json   TEXT,
    status          TEXT    NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'QUARANTINED_POST_RESTORE', 'DLQ')),
    available_at_ms INTEGER NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts    INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts >= 1),
    last_error      TEXT
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_outbox_due
    ON _premier_outbox (available_at_ms)
    WHERE status = 'PENDING';

-- 12. _premier_inbox (Core #12 | WITHOUT ROWID; periodic scan pruned, zero TTL index)
CREATE TABLE IF NOT EXISTS _premier_inbox (
    idempotency_key TEXT    PRIMARY KEY,
    received_at_ms  INTEGER NOT NULL,
    expires_at_ms   INTEGER NOT NULL,
    response_blob   BLOB,
    blob_ids_json   TEXT
) WITHOUT ROWID;

-- 13. _premier_blob_refs (Core #13 | WITHOUT ROWID | v5.4 split workflow/domain refcounts + staging-to-immutable uploads)
--     State machine is STRICTLY MONOTONIC/TERMINAL: PENDING -> [QUARANTINED ->] ACTIVE -> DELETING (never revive DELETING).
--     kid equals the TenantKeyRegistry active_key_version so v1->v2 rotation never deduplicates onto DECRYPT_ONLY keys.
--     Inside transactionSync(), all refcount += 1 WHERE state='ACTIVE' execute BEFORE any refcount -= 1.
--     v5.4 Split Refcounts: continueAsNew P2 ONLY decrements workflow_ref_count; domain-owned uploads default to
--     domain_ref_count = 1 at /complete so continueAsNew NEVER deletes files referenced by user Drizzle tables!
--     Transition to DELETING iff workflow_ref_count == 0 AND domain_ref_count == 0 (or expires_at_ms <= now AND workflow_ref_count == 0).
CREATE TABLE IF NOT EXISTS _premier_blob_refs (
    blob_id             TEXT    PRIMARY KEY,
    blob_kind           TEXT    NOT NULL DEFAULT 'spillover'
        CHECK (blob_kind IN ('spillover', 'upload')),
    r2_key              TEXT    NOT NULL,
    staging_r2_key      TEXT,
    multipart_upload_id TEXT,
    content_hmac        BLOB,
    content_sha256      BLOB,
    etag                TEXT,
    byte_length         INTEGER NOT NULL DEFAULT 0 CHECK (byte_length >= 0),
    workflow_ref_count  INTEGER NOT NULL DEFAULT 0 CHECK (workflow_ref_count >= 0),
    domain_ref_count    INTEGER NOT NULL DEFAULT 0 CHECK (domain_ref_count >= 0),
    state               TEXT    NOT NULL CHECK (state IN ('PENDING', 'QUARANTINED', 'ACTIVE', 'DELETING')),
    kid                 INTEGER NOT NULL CHECK (kid >= 0),
    expires_at_ms       INTEGER,
    gc_after            INTEGER,
    CHECK (blob_kind != 'spillover' OR state != 'ACTIVE' OR content_hmac IS NOT NULL)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_blob_refs_active_hmac
    ON _premier_blob_refs (content_hmac, kid)
    WHERE state = 'ACTIVE' AND blob_kind = 'spillover' AND content_hmac IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_premier_blob_gc
    ON _premier_blob_refs (gc_after)
    WHERE state IN ('PENDING', 'DELETING');


-- =============================================================================
-- SECTION II: 7 SUBSYSTEM TABLES (ADR-0017, ADR-0019, ADR-0020, ADR-0023)
-- =============================================================================

-- 14. _premier_schema_migrations (Subsystem #1 | WITHOUT ROWID | ADR-0017)
CREATE TABLE IF NOT EXISTS _premier_schema_migrations (
    version       INTEGER PRIMARY KEY,
    scope         TEXT    NOT NULL CHECK (scope IN ('sys', 'app')),
    name          TEXT    NOT NULL,
    checksum      TEXT    NOT NULL,
    applied_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

-- 15. _premier_channel_log (Subsystem #2 | ROWID | ADR-0019)
CREATE TABLE IF NOT EXISTS _premier_channel_log (
    channel_id    TEXT    NOT NULL,
    seq           INTEGER NOT NULL CHECK (seq >= 0),
    payload_blob  BLOB    NOT NULL,
    encoding      TEXT    NOT NULL CHECK (encoding IN ('json', 'cde')),
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (channel_id, seq)
);

-- 16. _premier_channel_watermarks (Subsystem #3 | WITHOUT ROWID | ADR-0019)
CREATE TABLE IF NOT EXISTS _premier_channel_watermarks (
    channel_id    TEXT    PRIMARY KEY,
    last_seq      INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    total_bytes   INTEGER NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
    updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

-- 17. _premier_generations (Subsystem #4 | WITHOUT ROWID | ADR-0020)
CREATE TABLE IF NOT EXISTS _premier_generations (
    execution_id   TEXT    NOT NULL,
    generation_seq INTEGER NOT NULL CHECK (generation_seq >= 0),
    status         TEXT    NOT NULL CHECK (status IN ('ACTIVE', 'REAPING', 'ARCHIVED')),
    step_count     INTEGER NOT NULL DEFAULT 0 CHECK (step_count >= 0),
    archive_r2_key TEXT,
    replay_r2_key  TEXT,
    started_at_ms  INTEGER NOT NULL,
    ended_at_ms    INTEGER,
    PRIMARY KEY (execution_id, generation_seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_gen_reaping
    ON _premier_generations (execution_id, generation_seq)
    WHERE status = 'REAPING';

-- 18. _premier_ai_ledger (Subsystem #5 | WITHOUT ROWID | ADR-0020 v4 2-Phase Reserve -> Settle)
CREATE TABLE IF NOT EXISTS _premier_ai_ledger (
    execution_id       TEXT    NOT NULL,
    generation_seq     INTEGER NOT NULL CHECK (generation_seq >= 0),
    call_id            TEXT    NOT NULL,
    model              TEXT    NOT NULL,
    status             TEXT    NOT NULL
        CHECK (status IN ('RESERVED', 'SETTLED', 'AMBIGUOUS_ESTIMATE', 'FAILED')),
    reserved_usd_nanos INTEGER NOT NULL DEFAULT 0 CHECK (reserved_usd_nanos >= 0),
    settled_usd_nanos  INTEGER NOT NULL DEFAULT 0 CHECK (settled_usd_nanos >= 0),
    input_tokens       INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    created_at_ms      INTEGER NOT NULL,
    updated_at_ms      INTEGER NOT NULL,
    PRIMARY KEY (execution_id, generation_seq, call_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_ai_ledger_reserved
    ON _premier_ai_ledger (execution_id, generation_seq)
    WHERE status = 'RESERVED';

-- 19. _premier_schedules (Subsystem #6 | WITHOUT ROWID | ADR-0023)
--     kind: 0=cron, 1=every, 2=debounce, 3=throttle
--     state: 0=paused, 1=active
--     overlap_policy: 0=skip, 1=bufferOne, 2=cancelOther, 3=allowAll
--     dst_gap_policy: 0=shiftForward, 1=skip
CREATE TABLE IF NOT EXISTS _premier_schedules (
    schedule_id      TEXT    PRIMARY KEY,
    tenant_id        TEXT    NOT NULL,
    name             TEXT    NOT NULL,
    kind             INTEGER NOT NULL CHECK (kind IN (0, 1, 2, 3)),
    spec             TEXT    NOT NULL,
    tz               TEXT    NOT NULL DEFAULT 'UTC',
    overlap_policy   INTEGER NOT NULL DEFAULT 0 CHECK (overlap_policy IN (0, 1, 2, 3)),
    catchup_ms       INTEGER NOT NULL DEFAULT 0 CHECK (catchup_ms >= 0),
    jitter_bps       INTEGER NOT NULL DEFAULT 0 CHECK (jitter_bps >= 0 AND jitter_bps <= 5000),
    dst_gap_policy   INTEGER NOT NULL DEFAULT 0 CHECK (dst_gap_policy IN (0, 1)),
    state            INTEGER NOT NULL DEFAULT 1 CHECK (state IN (0, 1)),
    next_fire_ms     INTEGER,
    nominal_fire_ms  INTEGER,
    last_wall_key    TEXT,
    active_run_id    TEXT,
    buffered_fire_ms INTEGER,
    bundle_hash      TEXT,
    payload          BLOB,
    blob_ids_json    TEXT,
    version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 0),
    updated_ms       INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_schedules_next
    ON _premier_schedules (next_fire_ms, schedule_id)
    WHERE state = 1 AND next_fire_ms IS NOT NULL;

-- 20. _premier_leases (Subsystem #7 | WITHOUT ROWID | ADR-0023)
--     kind: 0=active_permit, 1=queued_waiter, 2=gcra_bucket (excluded from BOTH partial indexes!)
CREATE TABLE IF NOT EXISTS _premier_leases (
    limiter_key   TEXT    NOT NULL,
    lease_id      TEXT    NOT NULL,
    tenant_id     TEXT    NOT NULL,
    kind          INTEGER NOT NULL CHECK (kind IN (0, 1, 2)),
    weight        INTEGER NOT NULL DEFAULT 1 CHECK (weight > 0),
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

-- 21. _premier_webhooks (Subsystem #8 | WITHOUT ROWID, STRICT | ADR-0027 v5.2)
--     Per-tenant outbound webhook endpoints, AEAD-wrapped per-tenant signing secrets
--     (under k_dek(tenant_id, secret_kid), AAD=premier:webhook:v1:tenant:endpoint:slot),
--     and atomic HALF_OPEN single-probe circuit breaker state.
CREATE TABLE IF NOT EXISTS _premier_webhooks (
    tenant_id              TEXT    NOT NULL,
    endpoint_id            TEXT    NOT NULL,
    url                    TEXT    NOT NULL,
    events_json            TEXT    NOT NULL,
    secret_ciphertext      BLOB    NOT NULL,
    secret_kid             INTEGER NOT NULL CHECK (secret_kid >= 0),
    prev_secret_ciphertext BLOB,
    prev_secret_kid        INTEGER CHECK (prev_secret_kid IS NULL OR prev_secret_kid >= 0),
    prev_secret_expires_at INTEGER,
    state                  TEXT    NOT NULL DEFAULT 'active'
        CHECK (state IN ('active', 'open', 'half_open', 'disabled')),
    consecutive_failures   INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    circuit_open_until     INTEGER,
    probe_in_flight_until  INTEGER,
    disabled_reason        TEXT,
    created_at             INTEGER NOT NULL,
    updated_at             INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, endpoint_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX IF NOT EXISTS idx_webhooks_active
    ON _premier_webhooks (tenant_id, endpoint_id)
    WHERE state IN ('active', 'half_open');

CREATE INDEX IF NOT EXISTS idx_webhooks_circuit_probe
    ON _premier_webhooks (circuit_open_until)
    WHERE state = 'open' AND circuit_open_until IS NOT NULL;
