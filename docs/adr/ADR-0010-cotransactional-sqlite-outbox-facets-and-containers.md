# ADR-0010: Authoritative DO SQLite Schema, Co-Transactional Commits, Outbox/Inbox, Facets & Containers

> **Status: partly implemented.** In the code: checkpoints and `ctx.mutate` commit in one SQLite transaction (`packages/runtime`), inline deflate-raw + encrypted R2 spillover (`_premier_blob_refs`), durable schedules & limiters (`_premier_schedules`, `_premier_leases`), and co-transactional `_premier_outbox` (via `db.enqueueOutbox` inside `ctx.mutate` + `alarm()` dispatcher with exponential retry & DLQ) and receiver `_premier_inbox` (`OutboxInboxEngine`). Remaining: DO Facets (`ctx.facets`), Cloudflare Containers (`premier.container`), `celld`/`premier serve`, and remaining subsystem tables (`_premier_webhooks`, `_premier_stack_frames`). Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Runtime, State & Billing Architecture
- **Depends On:** [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0019](ADR-0019-wire-protocols-config-and-cli.md), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0023](ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md), [ADR-0025](ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)

---

## 1. Context

This ADR is the **single authoritative source of truth** for Premier's per-Cell Durable Object SQLite schema (**21 total system tables: 13 Core Runtime tables defined here + 8 Subsystem tables defined in ADR-0017/0019/0020/0023/0027**, specified in [AUTHORITATIVE_SQLITE_SCHEMA.sql](../specs/AUTHORITATIVE_SQLITE_SCHEMA.sql)), 3-phase co-transactional commit boundary, deterministic idempotency keys, transactional outbox/inbox, DO Facets, and Cloudflare Containers integration (including multi-frame promoted `_premier_compensations` with `blob_ids_json`, strictly monotonic rotation-safe `_premier_blob_refs`, zero-UPDATE O(1) `_premier_events` carry-forward, synchronous `kv`+`sql` atomicity + alarm reconciliation, and PITR quarantine support).

---

## 2. Decisions

### 2.1 Authoritative Per-Cell DO SQLite System Schema (13 Core + 8 Subsystem = 21 System Tables)

**Zero-`blockConcurrencyWhile` Cold-Boot Provisioning & `kv`+`sql` Atomicity (v4 - ADR-0017):** Because `PRAGMA user_version` is unsupported in Cloudflare DO SQLite, cold-boot schema verification performs a single synchronous **`ctx.storage.kv.get("_premier:schema_watermark")`** (1 `rowsRead`, 0 `rowsWritten`, ~2-6 ms cold wake!). Verified Cloudflare invariant: synchronous `ctx.storage.kv.*` writes to `__cf_kv` on the **exact same SQLite connection** as `ctx.storage.sql.exec()`, so mixing `ctx.storage.kv.*` and `ctx.storage.sql.exec()` inside `ctx.storage.transactionSync()` is **100% atomic** (legacy async `ctx.storage.{get,put}` is forbidden near `transactionSync()`). Because `ctx.storage.setAlarm()` is async, Premier ALWAYS invokes `setAlarm(nextAt)` in the **same synchronous turn immediately after `transactionSync()` returns** (before any `await`, coalesced by `workerd`'s write coalescer) AND runs a lightweight `reconcileAlarm()` check on every cold DO wakeup so crashes can never strand alarms! All small-row lookup tables use `WITHOUT ROWID`; all queue/timer/event/TTL indexes are **partial indexes**; **`INSERT OR REPLACE` is strictly banned** (use targeted `UPDATE` omitting unchanged indexed columns).

```sql
-- 1. Write-once tenant binding, diagnostics boot_epoch & revocation floor (ADR-0013, ADR-0011)
CREATE TABLE _premier_meta (
  key   TEXT PRIMARY KEY, -- 'tenant_id' | 'boot_epoch' | 'min_auth_epoch' | 'version_report_seq'
  value TEXT NOT NULL
) WITHOUT ROWID;

-- 2. Revoked sessions for Hibernatable WebSockets (ADR-0013; periodic scan prune, no TTL index)
CREATE TABLE _premier_revoked_sessions (
  session_id    TEXT PRIMARY KEY,
  expires_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

-- 3. Execution roots, budgets, W3C OTel trace links, DLQ metadata & Tier-2/3 TTL (ADR-0014, ADR-0015)
CREATE TABLE _premier_executions (
  execution_id       TEXT PRIMARY KEY,
  root_fn_id         TEXT NOT NULL,
  status             TEXT NOT NULL, -- RUNNING|SUSPENDED|CANCELLING|COMPLETED|FAILED|CANCELLED|FORCE_CANCELLED|DLQ|QUARANTINED
  priority           INTEGER NOT NULL DEFAULT 0,
  trace_ctx          TEXT,          -- Compact W3C {root,last} (~130B, unindexed)
  rows_written       INTEGER NOT NULL DEFAULT 0,
  bytes_spilled      INTEGER NOT NULL DEFAULT 0,
  same_label_streak  INTEGER NOT NULL DEFAULT 0,
  dlq_code           TEXT,
  dlq_reason         TEXT,          -- Truncated <= 4 KiB
  result_blob        BLOB,
  cancel_reason      BLOB,
  created_at_ms      INTEGER NOT NULL,
  updated_at_ms      INTEGER NOT NULL,
  expires_at_ms      INTEGER        -- NULL on Tier-1 per-execution DOs (use ctx.storage.deleteAll()!)
);
CREATE INDEX idx_exec_ttl ON _premier_executions(expires_at_ms) WHERE expires_at_ms IS NOT NULL;

-- 4. Durable Fiber Tree + per-fiber fencing_token + rng_seq + inlined sequential pending_step_json (ADR-0014, ADR-0015, v3)
CREATE TABLE _premier_fibers (
  execution_id         TEXT NOT NULL,
  fiber_id             TEXT NOT NULL, -- "0", "0/j0:0", "0/j0:0/r0:a1"
  parent_fiber_id      TEXT,
  parent_join_id       TEXT,
  join_slot_index      INTEGER,
  fiber_kind           TEXT NOT NULL, -- STACKFUL|LEAF_STEP|LEAF_TIMER|LEAF_EVENT|LEAF_CHILD_WF
  bundle_hash          TEXT NOT NULL, -- Top-frame bundle_hash for alarm pre-grouping!
  status               TEXT NOT NULL, -- READY|RUNNING|SUSPENDED_STEP|SUSPENDED_TIMER|SUSPENDED_EVENT|SUSPENDED_JOIN|SUSPENDED_CHILD_WF|CANCELLING|COMPLETED|FAILED|CANCELLED|FORCE_CANCELLED
  fencing_token        INTEGER NOT NULL DEFAULT 0, -- Per-fiber fence (prevents Promise.all split-brain!)
  rng_seq              INTEGER NOT NULL DEFAULT 0, -- Monotonic counter for deterministic ctx.uuid() across crashes!
  stack_depth          INTEGER NOT NULL DEFAULT 0,
  step_seq             INTEGER NOT NULL DEFAULT 0,
  pending_step_json    TEXT,          -- Sequential 2-phase intent {seq,key,attempts}; 0 writes to _premier_steps!
  wake_at_ms           INTEGER,
  wait_event_key       TEXT,
  wait_nonce           TEXT,          -- Anti-replay nonce bound to single waitEvent (ADR-0013)
  wait_event_tok_hash  TEXT,          -- SHA-256 of single-use capability token (ADR-0013)
  child_exec_id        TEXT,
  cancel_reason        BLOB,
  cancel_deadline_ms   INTEGER,
  cleanup_errors       BLOB,
  result_blob          BLOB,
  updated_at_ms        INTEGER NOT NULL,
  PRIMARY KEY (execution_id, fiber_id)
);
CREATE INDEX idx_fibers_wake      ON _premier_fibers(bundle_hash, wake_at_ms) WHERE status = 'SUSPENDED_TIMER';
CREATE INDEX idx_fibers_event     ON _premier_fibers(wait_event_key)          WHERE status = 'SUSPENDED_EVENT';
CREATE INDEX idx_fibers_cancel_dl ON _premier_fibers(cancel_deadline_ms)      WHERE status = 'CANCELLING';
CREATE INDEX idx_fibers_join      ON _premier_fibers(execution_id, parent_join_id) WHERE parent_join_id IS NOT NULL;

-- 5. Multi-frame call stack (1..64 frames/fiber; default ROWID for <=512 KiB compressed blobs)
CREATE TABLE _premier_stack_frames (
  execution_id      TEXT NOT NULL,
  fiber_id          TEXT NOT NULL,
  depth             INTEGER NOT NULL,
  fn_id             TEXT NOT NULL,
  bundle_hash       TEXT NOT NULL, -- Per-frame version for mixed-version upgrades (ADR-0014)
  pc_label          TEXT NOT NULL, -- Semantic label mapped via META.labelToPc (ADR-0005/0008)
  live_vars_blob    BLOB NOT NULL, -- Premier-CDE + Tag 28/29 + deflate >4KiB + R2 spill >512KiB
  comp_stack_blob   BLOB,          -- $c_0..$c_{D-1} using semantic targetLabel (CompRecord 0..5)
  loop_path_json    TEXT,          -- $f.$loop counters for deterministic idempotencyKey (NEVER bumped on step retry!)
  blob_hashes       TEXT,          -- JSON string[] tracked in _premier_blob_refs
  updated_at_ms     INTEGER NOT NULL,
  PRIMARY KEY (execution_id, fiber_id, depth)
);

-- 5b. Core Table #13 (v4 - P0-1): Execution-scoped LIFO Saga compensations (promoted on child/branch return!)
CREATE TABLE _premier_compensations (
  execution_id    TEXT NOT NULL,
  generation      INTEGER NOT NULL,
  seq             INTEGER NOT NULL, -- Monotonic per execution+gen, defines strict LIFO order
  scope_fiber_id  TEXT NOT NULL,
  scope_frame_id  TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('REGISTERED','RUNNING','SUCCEEDED','DLQ')),
  fn_ref_blob     BLOB NOT NULL,    -- DurableFnRef (Tag 40967, pinned to bundle_hash)
  args_blob       BLOB NOT NULL,
  idempotency_key TEXT NOT NULL,    -- Deterministic: HMAC(k_idempotency, exec_id || gen || seq)
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error_blob BLOB,
  PRIMARY KEY (execution_id, generation, seq)
) WITHOUT ROWID;

-- 6. Structured concurrency JoinNodes & sliding-window results (ADR-0014)
CREATE TABLE _premier_joins (
  execution_id    TEXT NOT NULL,
  join_id         TEXT NOT NULL,
  owner_fiber_id  TEXT NOT NULL,
  owner_depth     INTEGER NOT NULL,
  policy          TEXT NOT NULL, -- ALL|ALL_SETTLED|RACE|ANY|MAP|RETRY
  status          TEXT NOT NULL, -- ACTIVE|CANCELLING|RESOLVED
  total_count     INTEGER NOT NULL,
  active_count    INTEGER NOT NULL,
  completed_count INTEGER NOT NULL,
  next_index      INTEGER NOT NULL DEFAULT 0,
  max_concurrency INTEGER,
  attempt         INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER,
  winner_slot     INTEGER,
  error_blob      BLOB,
  config_blob     BLOB,
  updated_at_ms   INTEGER NOT NULL,
  PRIMARY KEY (execution_id, join_id)
);

CREATE TABLE _premier_join_results (
  execution_id TEXT NOT NULL,
  join_id      TEXT NOT NULL,
  slot_index   INTEGER NOT NULL,
  status       TEXT NOT NULL, -- COMPLETED|FAILED|CANCELLED
  result_blob  BLOB,
  blob_hashes  TEXT,
  PRIMARY KEY (execution_id, join_id, slot_index)
);

-- 7. Step journal (used ONLY for concurrent fan-out or opt-in journalMode='full'; NO UNIQUE index!)
CREATE TABLE _premier_steps (
  execution_id    TEXT NOT NULL,
  fiber_id        TEXT NOT NULL,
  step_seq        INTEGER NOT NULL,
  label           TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL, -- PENDING|COMPLETED|FAILED
  result_blob     BLOB,
  blob_hashes     TEXT,
  attempts        INTEGER NOT NULL DEFAULT 1,
  updated_at_ms   INTEGER NOT NULL,
  PRIMARY KEY (execution_id, fiber_id, step_seq)
);

-- 8. Early-arrival event buffer (ADR-0014)
CREATE TABLE _premier_events (
  execution_id      TEXT NOT NULL,
  event_seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key         TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  payload_blob      BLOB NOT NULL,
  consumed_by_fiber TEXT,
  created_at_ms     INTEGER NOT NULL
);
CREATE INDEX idx_events_unconsumed ON _premier_events(execution_id, event_key, event_seq) WHERE consumed_by_fiber IS NULL;

-- 9. Transactional Outbox & Receiver Inbox (WITHOUT ROWID; DELETE outbox on ack; scan-prune inbox!)
CREATE TABLE _premier_outbox (
  idempotency_key TEXT PRIMARY KEY,
  execution_id    TEXT NOT NULL,
  fiber_id        TEXT,
  target_kind     TEXT NOT NULL, -- cell_rpc|child_start|child_cancel|registry_sync|webhook|container
  target_ref      TEXT NOT NULL,
  payload_blob    BLOB NOT NULL,
  blob_hashes     TEXT,
  status          TEXT NOT NULL, -- PENDING|DLQ
  available_at_ms INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 8,
  last_error      TEXT
) WITHOUT ROWID;
CREATE INDEX idx_outbox_due ON _premier_outbox(available_at_ms) WHERE status = 'PENDING';

CREATE TABLE _premier_inbox (
  idempotency_key TEXT PRIMARY KEY,
  received_at_ms  INTEGER NOT NULL,
  expires_at_ms   INTEGER NOT NULL, -- Pruned via periodic P2 scan (1000x cheaper than secondary index!)
  response_blob   BLOB,
  blob_hashes     TEXT
) WITHOUT ROWID;

-- 10. Multi-owner R2 spillover refcounts (defined in ADR-0007: _premier_blob_refs WITHOUT ROWID, PENDING->ACTIVE->DELETING)
-- (Total Core tables above = 13 tables: _premier_meta, _premier_revoked_sessions, _premier_executions,
--  _premier_fibers, _premier_stack_frames, _premier_compensations, _premier_joins, _premier_join_results,
--  _premier_steps, _premier_events, _premier_outbox, _premier_inbox, _premier_blob_refs)
```

**8 Subsystem System Tables (Total = 13 Core + 8 Subsystem = 21 System Tables):**
14. `_premier_schema_migrations` ([ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md)) - domain migration audit log paired with synchronous `ctx.storage.kv.get("_premier:schema_watermark")`.
15. `_premier_channel_log` ([ADR-0019](ADR-0019-wire-protocols-config-and-cli.md)) - bounded hibernatable WebSocket ring buffer (256 msgs / 15m / 4 MiB).
16. `_premier_channel_watermarks` ([ADR-0019](ADR-0019-wire-protocols-config-and-cli.md)) - generation-agnostic per-channel monotonic sequence counters.
17. `_premier_generations` ([ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)) - 2-phase `ctx.continueAsNew(...)` generation chain (`ACTIVE`/`REAPING`).
18. `_premier_ai_ledger` ([ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)) - 2-phase Reserve→Settle `usd_nanos` & token budget ledger for `@premierdev/ai`.
19. `_premier_schedules` ([ADR-0023](ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md)) - DST-safe cron schedules, trailing debounce & throttle slots (`WITHOUT ROWID`).
20. `_premier_leases` ([ADR-0023](ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md)) - concurrency semaphores, weighted fair-queue waiters & GCRA rate-limit buckets (`WITHOUT ROWID`).
21. `_premier_webhooks` ([ADR-0027](ADR-0027-webhooks-outbound-delivery-and-edge-gate.md)) - per-tenant outbound webhook endpoints, rotating `SecretRef` handles & circuit-breaker state (`WITHOUT ROWID, STRICT`).

*(Version-presence telemetry uses durable `0→1` / `1→0` SQLite→outbox transitions across `_premier_fibers UNION _premier_compensations UNION _premier_outbox UNION _premier_schedules (WHERE bundle_hash IS NOT NULL)` per ADR-0009 v5 - zero per-step writes AND 100% 7-day-hibernation-proof!)*

### 2.2 Co-Transactional Execution Boundary & Length-Prefixed Deterministic `ctx.idempotencyKey`

- **1-Phase Fast Path (`{ idempotent: true }`):** Skips Phase 1 `PENDING` write; folds `SUSPENDED_* → RUNNING` wake + step completion + frame update into a **single Phase 3 `transactionSync`** (also halves self-hosted S3 WAL flush latency).
- **2-Phase Side-Effect Path (Default for Mutating Steps):**
  1. **Phase 1 (`transactionSync`):** Verify `fencing_token` (equals S3 CAS lease epoch on `celld`), check budgets (`ADR-0015`), fold wake transition, persist `pending_step_json` on `_premier_fibers` (or `_premier_steps` under fan-out/full journal).
  2. **Phase 2 (Outside Transaction):** Execute external I/O with `stepCtx.idempotencyKey` + `AbortSignal` inside hybrid `stepBarrierALS.run()` guard (ADR-0004/0014).
  3. **Phase 3 (`transactionSync`):** Verify `fencing_token` + check in-flight cancel race, execute any co-transactional `MUTATE` Repository intents synchronously against domain SQLite tables, commit updated `_premier_stack_frames` + `_premier_fibers` + `_premier_outbox` + `_premier_blob_refs`, accumulate metered `cursor.rowsWritten`, and update `setAlarmCoalesced(minDeadline)` via in-RAM `cachedAlarmMs` watermark!
- **Collision-Proof Length-Prefixed `ctx.idempotencyKey` (Fixes Delimiter Injection, ADR-0013):**
  ```ts
  // Canonical CBOR array (length-prefixed; zero delimiter collision even if label contains ":")
  canonicalBytes = cdeEncode(["premier:idem:v1", keyVersion, appId, doId, executionId, fiberId, fnId, label, loopPath]);
  rawHmac        = HMAC_SHA256(k_idempotency[keyVersion], canonicalBytes);
  ctx.idempotencyKey // "prm_" + base64url(rawHmac.slice(0, 24))
  ctx.uuid()         // RFC 4122 deterministic UUIDv5-style slice (ADR-0016)
  ```

### 2.3 Transactional Outbox, Cross-Cell Exactly-Once, Facets & Containers

- **Outbox & Inbox:** Eager `ctx.waitUntil(pumpOutbox())` + Chunked Fair Alarm Pump P1 fallback (ADR-0015); `DELETE` from `_premier_outbox` on confirmed delivery (`DLQ` at `max_attempts = 8`). Receiver Cell checks `_premier_inbox` inside `transactionSync` for end-to-end exactly-once cross-cell transitions without 2PC.
- **DO Facets (`ctx.facets`):** Strictly **TRUSTED-ONLY** (ADR-0013 - never run untrusted user/AI code in a facet!); max 16 concurrent, max nesting depth 1; explicit `ctx.facets.abort(name)` after 30s idle (prevents parent DO hibernation interlock); terminate WebSockets at supervisor DO; reserve ≥20% (≥512 MiB) of 10 GB SQLite for `_premier_*` tables.
- **Cloudflare Containers (`premier.container`):** `scheduling_policy: "durable_object"`; mandatory **`SANDBOX_TRANSPORT: "rpc"`** (1 subrequest total); pass scoped env explicitly on each `exec()` (does not inherit `start({ env })` except `PATH`); bounded TCP/health readiness probe; ephemeral single-tenant teardown; `enableInternet: false` default + SSRF-safe Outbound Workers (`redirect: "manual"`, private/CGNAT IPv4+IPv6 blocklist, `SNI === Host`, origin-pinned credential injection, ADR-0013); payloads >10 MiB via `env.PREMIER_BLOBS` (`container-io/v1/...`, refcounted in `_premier_blob_refs`).
