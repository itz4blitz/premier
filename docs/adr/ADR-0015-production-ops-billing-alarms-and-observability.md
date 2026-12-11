# ADR-0015: Production Operations, Billing Optimization, Chunked Alarm Fairness, Sharding & Observability

> **Status: design document, partly implemented.** In the code: single-alarm multiplexing, AI spend ledger, OpenTelemetry observer (`@premierdev/runtime/otel`), inline checkpoint compression (`>4 KiB` deflate-raw) and `512 KiB` R2 spillover, wired `IsolateMemoryLeaseTable` (`instanceEpoch`-tagged stacking + jittered alarm deferral + hard-cap abort), 1-phase `idempotent: true` step fast path, deterministic `sleep(..., { jitterPct })`, and per-execution/DO runaway-spend circuit breakers (`maxExecutionSteps`, `maxConsecutiveSameLabel`, `maxExecutionDurationMs`, `maxSpilledBytesPerExecution`, `alarmSpinLimit`, `PRODUCTION_CIRCUIT_BREAKERS`). **Every cost and write-reduction figure in this ADR is modelled from list prices and the design. None is measured.** Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the CLI commands `premier dev`, `deploy`, `build`, `replay`, `dlq` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); DRR bundle-fair alarm scheduling and `PremierOpsRegistry`.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Production Reliability & Economics Architecture
- **Depends On:** [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context & Dec 2026 Cloudflare Pricing Assumptions (Not Re-Checked)

Durable Objects SQLite billing went live January 7, 2026 (`$1.00 / 1M rowsWritten` after 50M included; `$0.001 / 1M rowsRead` after 25B included - **reads are 1,000× cheaper than writes!**; `$0.20 / GB-mo` storage; `$0.15 / 1M` requests; `$12.50 / 1M GB-s` duration; `setAlarm()` = 1 `rowsWritten`; every modified secondary/UNIQUE/autoindex B-tree counts as +1 `rowsWritten`; R2 Class A PUT = `$4.50 / 1M`: **4.5× more expensive than a SQLite row write**; Workers Observability live Dec 1, 2026 = `$0.25/GB` ingest over 50 GB).

Naive checkpointing writes ~115 `rowsWritten` per 10-step SaaS workflow and ~826 `rowsWritten` + 40 R2 PUTs per 50-turn AI agent session, while unbounded `alarm()` loops OOM or permanently drop alarms on 10,000-workflow thundering herds.

---

## 2. Decisions

### 2.1 Six SQLite & R2 Billing Optimizations (Modelled: 3.2×-7.7× Write Reduction, 200× R2 PUT Reduction)

1. **Inline Sequential Pending-Step Slot (`journalMode: "compact"` default):** Because Premier resumes in O(1) from compiled `(pc_label, live_vars_blob)`: not event-log replay - completed step rows are NOT needed for crash recovery after Phase 3 commits. Store sequential 2-phase intent directly in `_premier_fibers.pending_step_json` (0 writes to `_premier_steps` on sequential hot path!). Use `_premier_steps` ONLY for concurrent fan-out branches (compacted on join) or opt-in `journalMode: "full"` (for v1.5 `premier replay`). Drop redundant `UNIQUE(idempotency_key)` secondary index on `_premier_steps`.
2. **1-Phase Fast Path for Idempotent/Read Steps (`ctx.step(label, fn, { idempotent: true })`):** Skip Phase 1 `PENDING` write for retry-safe/idempotent steps (LLM calls, reads, idempotent APIs), committing in a single Phase 3 `UPDATE` (also cuts self-hosted S3/R2 WAL RTT latency by 50%). Mutating external side effects (Stripe, email) retain full 2-phase pre-IO `PENDING` commit.
3. **Partial Indexes + Targeted `UPDATE`s + Folded Wake Transitions:**
   - Every wake/event/cancel/TTL/outbox index MUST be a **partial index** (`WHERE wake_at_ms IS NOT NULL`, `WHERE status = 'PENDING'`, `WHERE expires_at_ms IS NOT NULL`) so active `RUNNING` frames trigger **zero** secondary index writes.
   - **Ban `INSERT OR REPLACE`** (executes `DELETE + INSERT` = 2× writes!). Mandate targeted `UPDATE` omitting unchanged indexed columns.
   - **Fold wake transition (`SUSPENDED_* → RUNNING`)** into the woken step's Phase 1 (or Phase 3 for idempotent steps) `transactionSync`: saving a full `UPDATE` per sleep/event wake.
4. **Durable `0→1` / `1→0` Version-Presence Transitions (v3 - ADR-0009, Replaces RAM-Only Counts):** Track per-bundle active frame counts lazily in DO RAM initialized from SQLite (`$0.001 / 1M rowsRead`), and emit a durable monotonic `(cell_id, bundle_hash, present: 0 | 1, seq)` record into `_premier_outbox` **ONLY on `0 → 1` and `1 → 0` transitions** inside the same `transactionSync`: **0 per-step SQLite writes** AND 100% crash/7-day-hibernation proof so sleeping Cells can NEVER be falsely retired!
5. **In-RAM Alarm Watermark Cache (`cachedAlarmMs`):** Seeded lazily via `getAlarm()` once per cold start; only invoke `ctx.storage.setAlarm(t)` when `cachedAlarmMs === null || t < cachedAlarmMs`.
6. **Inline Deflate Compression (>4 KiB) + 512 KiB Spillover Threshold + `WITHOUT ROWID`:**
   - Compress `live_vars_blob` > 4 KiB synchronously (LLM JSON histories shrink 3×-5×).
   - Raise ADR-0007 `SPILL_THRESHOLD_BYTES` from 64 KiB → **512 KiB (post-compression)**: cutting AI-agent R2 PUTs by **200×** while keeping inline blobs far below DO SQLite's 8 MiB cap.
   - Apply **`WITHOUT ROWID`** to small-row tables (`_premier_outbox`, `_premier_inbox`, `_premier_blob_refs`, `_premier_meta`, `_premier_revoked_sessions`) - and `DELETE` outbox rows directly on confirmed delivery rather than marking `SENT`. *(Keep default `ROWID` on `_premier_stack_frames` to avoid B-tree leaf splitting on large blobs.)*

#### Modelled Monthly Cost Impact (Cloudflare Workers Paid, Dec 2026 Rates; Not Measured)
| Workload | BEFORE (Gross / Net) | AFTER (Gross / Net) | Improvement |
| :--- | :--- | :--- | :--- |
| **1M × 10-Step SaaS Workflows / mo** | $123.76-$178.76 / $69.45-$124.45 | **$40.16 / $0.45** *(flat, zero leak)* | **3.2×-3.5× fewer writes** (`115 → 36 rowsWritten/wf`) |
| **100k × 50-Turn AI Agent Sessions / mo** | $137.02-$181.02 / $75.83-$119.83 | **$42.53 / $26.25** *(flat)* | **7.7× fewer writes** (`826 → 107`), **200× fewer R2 PUTs** |

### 2.2 Chunked Fair Alarm Pump (Thundering Herd & 10,000-Wake Protection)

Defeats 128 MB OOMs, 30s CPU kills (which permanently drop alarms after 6 retries), alphabetical `bundle_hash` starvation, and interactive RPC starvation:

```ts
export const ALARM_DEFAULTS = {
  WALL_BUDGET_MS: 2_000,               // 15x under 30s CPU cap; keeps interactive RPCs snappy
  CPU_SAFETY_MAX_FRAMES: 128,          // Hard cap per tick even on fast no-ops
  BATCH_FETCH_LIMIT: 32,               // Never unbounded SELECT * (cursor-paginated LIMIT <= 50)
  MEM_SOFT_CAP_BYTES: 8 << 20,         // v4 (ADR-0021): 8 MiB per-DO decoded JS heap budget (decompressedBytes * 2!)
  ISOLATE_MEM_CAP_BYTES: 32 << 20,     // v4: 32 MiB isolate-wide Idempotent Lease Table across co-located DOs
  ISOLATE_LEASE_TTL_MS: 30_000,        // Auto-expires leaked leases if any DO calls ctx.abort() or resets!
  IO_CONCURRENCY: 4,                   // Under CF's 6 simultaneous outbound conn cap
  STEP_TIMEOUT_MS: 10_000,             // Per-step AbortSignal timeout in alarm pump
  YIELD_IDLE_MS: 10,                   // Reschedule delay when backlog remains & DO is idle
  YIELD_INTERACTIVE_MS: 100,           // Adaptive yield when interactive RPCs arrived during tick!
  MAX_BUNDLE_SLOTS: 6,                 // Fits local slots (ADR-0009/0013) with regional Tier B LRU + Tier C offload
  HOUSEKEEPING_MIN_BUDGET_MS: 500,     // Run GC/TTL if >500ms remains OR >5m overdue escape hatch
} as const;
```

- **Crash-Proof Isolate Memory Lease Table (v5 - Prevents Both `ctx.abort()` Leaks & Concurrent-Op OOMs!):**
  - Never use a bare module-level integer for `globalActivePumpBytes` (if a DO calls `ctx.abort()` or resets, pending `finally` blocks never run and would permanently leak `8 MiB` per reset, deadlocking all co-located DOs!).
  - Maintain a module-scoped **`Map<symbol, { doId: string, instanceEpoch: symbol, bytes: number, expiresAt: number }>`** where `instanceEpoch = Symbol()` is minted once per DO constructor invocation.
  - **Concurrency-Safe Eviction Rule (v5):** Evict prior leases for `doId` **ONLY** when `lease.instanceEpoch !== currentInstanceEpoch` (genuine DO reconstruction after crash/abort) OR `now >= lease.expiresAt` (`30s` TTL). Concurrent in-flight operations within the **same** `instanceEpoch` (e.g., `ctx.all` hydrating two R2 blobs simultaneously or concurrent WS + Alarm) **stack (sum)** their leases instead of evicting each other - preventing shared-isolate 128 MiB OOM crashes! Pair with one-shot idempotent `release()`, `FinalizationRegistry` backup reclamation, and **`decompressedBytes * 2`** decoded JS heap accounting. On contention, reschedule DO alarm with `250-1000 ms` jitter instead of queueing promises in RAM.

- **Priority, Bundle- & Execution-Fair Deficit Round-Robin (DRR, v3):**
  1. **P0 (Due Timers & Cancel Deadlines via `_premier_fibers` `idx_fibers_wake`):** Group due fibers by `bundle_hash` ordered by `MIN(wake_at_ms) ASC LIMIT 6`, allocating equal quantum `q = max(4, floor(32 / bundles.length))` per bundle and round-robining across distinct `execution_id`s (then `fiber_id`) so one noisy execution's 500 fan-out fibers cannot starve other executions in the same Cell - stopping as soon as `MEM_SOFT_CAP_BYTES` (8 MiB/DO), `ISOLATE_MEM_CAP_BYTES` (32 MiB isolate-wide), or `BATCH_FETCH_LIMIT` is reached. Commit each completed turn in its own small `transactionSync` so mid-tick evictions lose zero progress.
  2. **P1 (Outbox Pump):** If wall budget > 300 ms, drain up to 32 due `_premier_outbox` rows (concurrency 4), `DELETE`ing on ack.
  3. **P2 (Housekeeping):** Run if budget > 500 ms OR oldest GC/TTL item > 5 min overdue (cap: 100 R2 blob deletes + 200 expired inbox/execution rows/tick).
  4. **Guaranteed `finally` Rearm:** Compute `earliest = MIN(nextTimer, nextCancelDl, nextOutbox, nextBlobGc, nextTtl)`. If `earliest <= now`, reschedule at `now + (interactiveSeen > 0 ? 100 : 10)` ms; else `earliest`; else clear `cachedAlarmMs = null` to allow `$0` hibernation.
- **Built-In Timer Jitter & Smart Placement Guard (v3 - ADR-0021):** `ctx.sleep(duration, { jitterPct?: number })` (recommended `0.05-0.10` for bulk/scheduled jobs). Multi-jurisdiction Edge Ingress Workers MUST set `placement: { mode: "off" }` (avoiding 80-150 ms cross-Atlantic Smart Placement detours before routing to jurisdictional Cells).

### 2.3 Four-Tier Placement Strategy & Anti-"God Object" Guardrails

| Tier | Mode | DO Naming | Default Use Case | Runtime Warning Guardrails |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1 (Default)** | `per-execution` | `exec:<executionId>` | Standalone workflows, AI agent sessions, multi-day sagas | Infinite scale (10k wakes = 10k DOs in <1s); `storage.deleteAll()` on expiry |
| **Tier 2** | `per-entity` | `<entityKind>:<tenantScopedId>` | Workflows needing ACID domain SQL + steps in one `transactionSync` | Ban global singletons (`"global"`); warn at `>500` active frames, `>2 GB` DB, or `>250 turns/s` |
| **Tier 3** | `sharded-pool` | `pool:<name>:v<epoch>:<fnv1a % K>` | High-frequency short jobs / webhook fan-out | Size `K >= max(ceil(peakTurns/150), ceil(GB/2))`; reshard via epoch bump + drain |
| **Tier 4** | `facet` | `ctx.facets.get(name, ...)` | Trusted isolated child workspace ONLY (ADR-0013) | Must `ctx.facets.abort()` after 30s idle; shares parent 10 GB / 128 MB limits |

### 2.4 OpenTelemetry Dual Span-Links, DLQ CLI & Runaway-Spend Circuit Breakers

- **W3C TraceContext + Dual Span Links Across Sleeps:** Persist compact unindexed `trace_ctx` (`{ root, last }`, ~130 B). On suspend, **close the active turn span immediately**. On resume (minutes or weeks later), open a fresh `premier.turn.resume` span with **two Span Links**: `follows_from` (`trace_ctx.last`) and `workflow_root` (`trace_ctx.root`). Record `premier.sql.rows_written` (from live `cursor.rowsWritten`), `rows_read`, `spilled_bytes`, `bundle_hash`. Default `head_sampling_rate: 0.05` + **100% tail-aware error promotion** (`ERROR`, `DLQ`, breaker trip, `alarmLagMs > 5_000`, `turnRowsWritten > 50`); `tracePayloads: false` default (keeps Workers Observability under 50 GB free tier).
- **Unified DLQ & `premier dlq` CLI:** Exhausted/tripped executions transition to `status = 'DLQ'` with `dlq_code` + truncated `dlq_reason` (≤4 KiB) and push a lightweight summary to `PremierOpsRegistry` (for global listing without DO scatter-gather). Commands: `premier dlq list`, `inspect`, `replay [--from-step] [--bump-limits] [--target-bundle]`, `replay-batch --rate 50/s --jitter 10s --dry-run`, `purge`.
- **Mandatory Default-ON Runaway-Spend Circuit Breakers (Prevents $36k Billing Loops):**
  - *Per-Execution:* `maxSteps = 1_000` (eternal actors require explicit `Infinity` + `minStepIntervalMs`), `maxConsecutiveSameLabel = 25` (catches tight spin loops in <2s), `maxRowsWritten = 10_000` (metered via live `cursor.rowsWritten`, capping worst-case single-execution blast radius to **$0.01**!), `maxDurationMs = 30d`, `maxBytesSpilled = 50 MiB`.
  - *Per-DO:* Alarm spin-loop breaker (`>120 alarms/60s` with `0` progress → exponential cooldown `1s..5m` + P0 alert); rolling `rowsWritten` rate breaker (soft alert `50k/min`, hard shed `250k/min` = `$0.25/min` cap); **Storage High-Watermark Guard** (at `70%` / 7.0 GB → aggressive TTL compaction + CRITICAL alert; at `85%` / 8.5 GB → reject new `start()` with `507`, preserving 1.5 GB headroom to prevent unrecoverable `SQLITE_FULL`!).

---

## 3. Consequences

- **Positive:** Is modelled to make Premier 3×-8× cheaper than naive DO SQLite durable engines (not measured), immunizes production apps against thundering-herd alarm storms and $36k billing bugs, and delivers clean OTel waterfalls across 30-day sleeps.
- **Negative / Risks:** Default `journalMode: "compact"` discards historical step results once the frame advances; teams wanting v1.5 `premier replay` opt into `journalMode: "full"` or `traceMode: "record"` (ADR-0011).
