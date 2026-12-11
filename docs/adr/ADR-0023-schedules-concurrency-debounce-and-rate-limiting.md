# ADR-0023: Durable Schedules (`premier.schedule`), DST-Safe Cron, Concurrency Semaphores (`premier.limiter`), Debounce & Rate Limiting

> **Status: largely implemented.** In the code: `premier.schedule`, `premier.limiter` (`packages/core`), bound via `runtime.schedules.forTenant(def, tenantId)` / `runtime.limiters.bind(def, tenantId)`, DST-safe cron/interval `ScheduleEngine` (all 4 overlap policies `skip`/`bufferOne`/`cancelOther`/`allowAll`, `catchupWindow`, drift-free FNV-1a jitter, `last_wall_key` fall-back guard, `pause`/`resume`/`triggerNow`), key-based trailing `debounce` (`maxWait`, `merge`, lazy alarm) & leading/trailing `throttle`, `LimiterEngine` (exact microsecond & soft RAM GCRA rate limits, sharded routing, concurrency semaphores with crash auto-reap & `withPermit`, weighted fair queues with `deliverEvent` promotion) backed by `_premier_schedules` and `_premier_leases` in `packages/runtime/src/flow-control.ts` and wired into `PremierCellRuntime.alarm()`/`syncAlarm()`, plus ISO-8601 `rt.clock.advance(...)` in `@premierdev/testing`. Remaining: `types.lock` static cron/auth/sharding rules in `premier check` (Slice 4/5) and `ctx.auth` policy enforcement (ADR-0030). Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.

- **Status:** Proposed (v3 - Flow-Control & Scheduling Primitives)
- **Date:** 2026-12-09
- **Deciders:** Premier Core Architecture Team
- **Depends On:** [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)
- **Subsystems Added:** `_premier_schedules` (Subsystem Table #18), `_premier_leases` (Subsystem Table #19)

---

## 1. Context

Production teams migrating from Temporal, Inngest, or BullMQ consistently require four operational flow-control primitives alongside durable workflows:
1. **Dynamic per-tenant DST-safe schedules:** e.g. *"Run 50,000 tenants' monthly billing at 09:00 AM in each tenant's local IANA timezone (`America/New_York`, `Europe/London`, `Australia/Lord_Howe`) without double-firing on fall-back or silently skipping spring-forward."*
2. **Distributed concurrency semaphores & fair queues:** e.g. *"Cap outbound calls to `maxConcurrent: 5` per Stripe Connect account or OpenAI key, auto-reap leaked leases on Worker crash, and prevent noisy tenants from starving smaller ones."*
3. **Distributed rate limiting:** Exact or RAM-fast-path GCRA / token buckets returning `retryAfterMs` without external Redis/Upstash.
4. **Key-based debounce & throttle:** Coalescing bursty webhook streams (e.g., 200 saves in 4s) into a single durable run with `O(1)` SQLite writes.

Cloudflare native `crons` are capped at 3-5 static UTC triggers; Cloudflare `kv_namespaces` and `queues` violate Premier's Portable Core Invariant (DO SQLite + S3 + `workerd` ONLY for 100% `premier serve` parity); external Redis breaks `$0` idle billing and `<20 ms` local Vitest determinism. This ADR delivers all four directly on DO SQLite + Alarm Pump.

---

## 2. Decisions

### 2.1 `premier.schedule(...)`: Dynamic Per-Tenant DST-Safe Cron & Interval Scheduler

- **Decorator-Free Tenant-Scoped API:** `premier.schedule({ name, payload, target, defaults: { overlapPolicy, catchupWindow, jitterPct }, placement: "tenant-cell" | { poolShards: 64 }, auth })`, accessed exclusively via `BillingSchedule.forTenant(ctx.auth, tenantId).upsert / pause / resume / triggerNow / delete / inspect`.
- **Overlap, Catchup & Drift-Free Jitter:**
  - `overlapPolicy`: `"skip"` (default) | `"bufferOne"` (coalesces at most 1 queued fire launched immediately when `active_run_id` settles) | `"cancelOther"` | `"allowAll"`.
  - `catchupWindow`: discards missed ticks older than `now - catchupWindowMs` (preventing post-outage storms).
  - `jitterPct` (`0..0.5`): deterministic FNV-1a jitter applied on `next_fire_ms` while advancing recurrence strictly from **`nominal_fire_ms`** (zero cumulative drift!).
- **Zero-Dependency DST- & Dateline-Safe Next-Fire Algorithm (`Intl.DateTimeFormat`):**
  - Uses `workerd`'s native V8 ICU database (zero tzdb bundle weight; isolate LRU of 64 `Intl.DateTimeFormat` formatters configured with **`hourCycle: "h23"`**: NEVER `hour12: false`, which formats midnight as `"24:xx"` in V8/ICU - plus defensive `hour === 24 ? 0 : hour` normalization!).
  - Resolves wall-clock cron tuple `W = (Y, M, D, h, m)` via **anchored two-probe offset bracketing + round-trip verification**:
    1. Compute `approxUtc = Date.UTC(Y, M - 1, D, h, m)`, anchor `u0 = approxUtc - offsetAt(approxUtc)`, and probe `offEarly = offsetAt(u0 - 3h)` and `offLate = offsetAt(u0 + 3h)`.
    2. Evaluate candidate UTC instants `approxUtc - offEarly` and `approxUtc - offLate`, **always verifying exact round-trip wall-clock equality** `wallTupleAt(cand, tz) === W`.
    3. **Dateline-Jump Fallback:** If `0` candidates round-trip match AND `offEarly === offLate` (e.g., 24h dateline skips like `Pacific/Apia` 2011-12-30 or `Pacific/Kwajalein`), widen probes once to `u0 ± 26h` before declaring a spring-forward gap.
    - **Fall-Back Ambiguous Time** (e.g. `2026-11-01 01:30 America/New_York`): both `05:30Z` (EDT) and `06:30Z` (EST) round-trip match `01:30` → fires **ONCE** at the earlier instant (`05:30Z`), records `last_wall_key = "2026-11-01T01:30"`, and advances strictly past `(2026,11,1,1,30)` → **zero double-fire**.
    - **Spring-Forward Gap** (e.g. `2026-03-08 02:30 America/New_York`, `00:00` midnight transitions like `America/Havana`, or 30-min DST like `Australia/Lord_Howe`): neither candidate round-trip matches → `dstGapPolicy: "shiftForward"` (default) runs binary search strictly on **integer minutes**: `loMin = Math.floor(lo / 60_000); hiMin = Math.ceil(hi / 60_000); while (loMin + 1 < hiMin) { const mid = Math.floor((loMin + hiMin) / 2); if (offsetAt(mid * 60_000) === offEarly) loMin = mid; else hiMin = mid; } return hiMin * 60_000;` (exact `:00.000`, zero ms drift, mathematically impossible to infinite-loop); `"skip"` advances to the next valid cron match.
- **SQLite Schema (`_premier_schedules`, Subsystem Table #18):**
  ```sql
  CREATE TABLE IF NOT EXISTS _premier_schedules (
    schedule_id      TEXT    PRIMARY KEY, -- "<tenantId>:<name>:<id>" or "deb:..." / "thr:..."
    tenant_id        TEXT    NOT NULL,
    name             TEXT    NOT NULL,
    kind             INTEGER NOT NULL,    -- 0=cron, 1=every, 2=debounce, 3=throttle
    spec             TEXT    NOT NULL,
    tz               TEXT    NOT NULL DEFAULT 'UTC',
    overlap_policy   INTEGER NOT NULL DEFAULT 0,
    catchup_ms       INTEGER NOT NULL DEFAULT 0,
    jitter_bps       INTEGER NOT NULL DEFAULT 0,
    dst_gap_policy   INTEGER NOT NULL DEFAULT 0,
    state            INTEGER NOT NULL DEFAULT 1, -- 0=paused, 1=active
    next_fire_ms     INTEGER,
    nominal_fire_ms  INTEGER,
    last_wall_key    TEXT,
    active_run_id    TEXT,
    buffered_fire_ms INTEGER,
    payload          BLOB,
    version          INTEGER NOT NULL DEFAULT 1,
    updated_ms       INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_schedules_next
    ON _premier_schedules (next_fire_ms, schedule_id)
    WHERE state = 1 AND next_fire_ms IS NOT NULL;
  ```
  Coalesces alarms via in-RAM `cachedAlarmMs` (`LIMIT 128` per Alarm Pump tick respecting the `8 MiB/DO` and `32 MiB` isolate caps).

### 2.2 `premier.limiter(...)`: Concurrency Semaphores, GCRA Rate Limits & Fair Queues

- **Unified Decorator-Free API:**
  - `strategy: "concurrency"`: `maxConcurrent`, mandatory `leaseTtl` (crash auto-reap), `heartbeatEvery`, optional durable `queue: { maxDepth, waitTimeout }`, ergonomic `limiter.withPermit(async (lease) => ...)` with `lease.signal: AbortSignal`.
  - `strategy: "rateLimit"`: **GCRA (Generic Cell Rate Algorithm)** storing only a single 64-bit `tat_ms` (`expires_at_ms`):
    - Admitted iff `newTat - burst * T <= now` (1 `rowsWritten` in `durability: "exact"`, **0 `rowsWritten`** on hot path in `durability: "soft"` RAM cache + `5s` periodic checkpoint).
    - Rejected: **0 `rowsWritten`** (pure read - immune to DDoS write amplification!), returning exact `retryAfterMs`.
  - `strategy: "fairQueue"`: Weighted Virtual Finish Time (`v_finish = max(v_pool, v_last(k)) + cost / weight(k)`), popping `ORDER BY vtime ASC LIMIT 1` on permit release/reap so noisy tenants cannot starve small tenants.
- **Anti-God-Object Sharding Math (ADR-0013):**
  - Default `scope: "entity"` (1 DO per `(tenantId, key)`): exact linearizability, unbounded horizontal scale, `$0` idle.
  - Shared/global endpoints `> 500 req/s` MUST declare `scope: "sharded", shards: K` (`K = ceil(peakRps / 400)`; unsharded `scope: "global"` is rejected by `premier check`), partitioning budgets evenly with Chernoff concentration bound $\eta \approx 1 - \sqrt{2 K \ln K / L}$ (`>94%` utilization at $L = 10\text{k}, K = 8$).
- **SQLite Schema (`_premier_leases`, Subsystem Table #19) & Alarm Pump P2 Reaping:**
  ```sql
  CREATE TABLE IF NOT EXISTS _premier_leases (
    limiter_key   TEXT    NOT NULL,
    lease_id      TEXT    NOT NULL, -- ULID for permit/waiter; "__gcra__" for rate bucket
    tenant_id     TEXT    NOT NULL,
    kind          INTEGER NOT NULL, -- 0=active_permit, 1=queued_waiter, 2=gcra_bucket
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
  ```
  Notice `kind = 2` (GCRA buckets) is **excluded from both partial indexes** → **0 secondary index writes** on exact rate-limit updates! Alarm Pump P2 reaps expired permits (`LIMIT 256`/tick), promotes the lowest-`vtime` waiter atomically, and sweeps 24h-idle GCRA rows.

### 2.3 Key-Based `debounce` & `throttle` on `premier.durable` / `ctx.waitEvent`

- Reuses `_premier_schedules` (`kind = 2` debounce, `kind = 3` throttle) with `O(1)` atomic `INSERT ... ON CONFLICT DO UPDATE` and custom `merge(prev, next)`.
- **Trailing-Edge `debounce: { key, period: "5s", maxWait: "30s" }`:** Lazy-alarm optimization skips `setAlarm()` when pushing `next_fire_ms` forward past an already-armed earlier alarm, spawning **exactly 1** durable execution with `ctx.coalescedCount`.
- **Leading + Trailing `throttle: { key, period: "10s", leading: true, trailing: true }`:** Burst events 2..N update ONLY `payload` and `version` (`next_fire_ms` unchanged → **0 index ops, 0 `setAlarm()`**, **1 `rowsWritten` per coalesced event**!).

### 2.4 `types.lock`, `<20 ms` Vitest DST Testing & Self-Hosted Parity

- `premier check` statically validates cron expressions, IANA timezones, default-deny `auth`, and anti-god-object `scope: "sharded"` rules in `types.lock`.
- `@premierdev/testing` runs real `_premier_schedules`, `_premier_leases`, and `Intl.DateTimeFormat` under `rt.clock.advance("2026-11-01T01:30:00-05:00")` in **`<20 ms`**, proving fall-back non-duplication, spring-forward shift, crash lease reaping, and debounce coalescing deterministically.
- 100% parity on `premier serve` (`workerd` + `celld`) with zero `kv_namespaces`/`queues`.

---

## 3. Consequences & Billing Math

- **Exact `rowsWritten` Economics (ADR-0015):**
  - Cron fire: `3-4 rowsWritten` (**50,000 monthly tenant billings = 200k `rowsWritten` = `$0.20/mo`**, `$0` idle).
  - Debounce burst event: `3 rowsWritten` (0 `setAlarm()`); Throttle burst event: **`1 rowsWritten`** (0 index ops, 0 `setAlarm()`).
  - Lease acquire + release: `4-5 rowsWritten`; GCRA exact allow: **`1 rowsWritten`**; GCRA reject: **`0 rowsWritten`**; GCRA soft RAM fast-path: **`~0.0004 rowsWritten`/req** at 500 req/s.
- **Accepted Constraints:** Cron minimum resolution is 1 minute (`every` minimum `1s`); sharded limiters trade strict global linearizability for `>500 req/s` throughput; soft rate limiters allow up to 1 burst slip on unexpected DO eviction.
