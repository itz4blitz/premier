# ADR-0026: Distributed Observability, Per-Tenant Cost Attribution (`premier.metering`), OTel Conventions & `premier doctor`

> **Status: design document, not implemented.** There is no OTel export or cost attribution in the code. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** `celld` and `premier serve`; the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); checkpoint compression and R2 spillover; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Proposed (v4 - Observability, FinOps & Production Diagnostics)
- **Date:** 2026-12-09
- **Deciders:** Premier Platform & Reliability Architecture
- **Depends On:** [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0019](ADR-0019-wire-protocols-config-and-cli.md), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0025](ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)
- **Runtime Parity:** 100% Cloudflare Edge & self-hosted `premier serve` (zero `kv_namespaces`, zero `queues`)

---

## 1. Context

Multi-tenant SaaS and AI-agent apps running on Premier (Cloudflare Workers + DO SQLite Cells + R2 + Containers + `@premierdev/ai`) need three Day-2 capabilities:
1. **Affordable Multi-Day Tracing:** Standard parent-child spans shatter across multi-day hibernations and blow past Cloudflare Workers Observability's **50 GB/month free tier** (`$0.25 / GB` ingest above 50 GB, live Dec 1, 2026) when exported at 100% sampling.
2. **Real-Time Per-Tenant Unit Economics:** Combining DO SQLite `rowsWritten`/`rowsRead`, DO active duration GB-s, R2 spillover PUTs/GB, Container vCPU-s, Dynamic Workers, and `_premier_ai_ledger.settled_usd_nanos` into idempotent per-tenant usage records for Stripe Billing Meters, Lago, Orb, or in-app gross-margin dashboards - at **zero extra SQLite writes per step**.
3. **Shift-Left Deploy & Live Health Checks (`premier doctor [--live] [--json]`):** Catching silent production footguns (missing `nodejs_als`, Smart Placement on multi-jurisdiction Ingress, missing EU/FedRAMP R2 bindings, `max_instances` on DO-scheduled Containers, secrets bound to `PREMIER_UNTRUSTED_EXECUTOR`, banned `PRAGMA user_version`, stale `types.lock`, expired `backup-verify` drills) deterministically before deploy and continuously in prod.

---

## 2. Decisions

### 2.1 Normative OpenTelemetry Semantic Conventions (`premier.*` Namespace)

- **Seven Canonical Span Names:**
  `premier.rpc.invoke` (`SERVER`/`CLIENT`), `premier.turn.exec` (`INTERNAL`), `premier.step.run` (`INTERNAL`), `premier.saga.compensate` (`INTERNAL`), `premier.ai.generate` (`CLIENT`, paired with `gen_ai.*`), `premier.container.exec` (`CLIENT`), `premier.alarm.pump` (`INTERNAL`).
- **Dual Span-Links Across Multi-Day Hibernation:** Every resumed `premier.turn.exec` opens a fresh short-lived `traceId` with two mandatory Span Links: `follows_from` → `trace_ctx.last` and `workflow_root` → `trace_ctx.root` (ADR-0015). `tracePayloads` defaults strictly to **`false`**.
- **Strict Cardinality Split & URL Sanitization (v5.2):**
  - **Low-Cardinality Metric Labels (Closed Allowlist ONLY - enforced by TS `MetricAttributes` type + exporter sanitizer):** `premier.runtime`, `premier.cell.type`, `premier.jurisdiction`, `premier.op.outcome`, `premier.error_code`, `premier.plan_tier`, `premier.sampling.reason`, `premier.ai.provider`, `premier.ai.model`.
  - **High-Cardinality Span-Only / Analytics Engine Attributes (NEVER Metric Labels!):** `premier.tenant.id`, `premier.cell.id`, `premier.workflow.id`, `premier.step.name`, `premier.webhook.endpoint_id`, `premier.upload.blob_id`, `premier.bundle.version`, `premier.turn.rows_written`, `premier.turn.rows_read`, `premier.turn.active_duration_ms`, `premier.turn.spilled_bytes`, `premier.alarm.lag_ms`, `premier.ai.settled_usd_nanos`, `premier.container.vcpu_ms`, `premier.dw.unique_bundles`.
  - **Strictly Banned:** `Secret<T>` (dropped & redacted at wrapper + exporter layers), unredacted PII, raw SQL bind params, query strings / userinfo on logged URLs (strip strictly to `origin + pathname` so `?token=` and `X-Amz-Signature=` never leak!), and payloads when `tracePayloads: false`.
- **Tail-Sampling Promotion & Free-Tier Ingest Proof:**
  - Deterministic `head_sampling_rate: 0.05` (`fnv1a32(trace_ctx.root.traceId)`) PLUS **100% tail-aware promotion** on `ERROR`, `DLQ`, circuit-breaker trip, `alarmLagMs > 5_000`, or `turnRowsWritten > 50` (buffered in-RAM per turn, 0 extra SQLite writes).
  - At `1,000,000 workflows/mo × 10 turns × 8.4 KB/turn = 84.0 GB` unsampled → `7%` effective export = **`5.88 GB/mo`** (**11.8%** of Cloudflare's 50 GB free tier = **`$0.00/mo` ingest**, >8.5× headroom!).

### 2.2 Real-Time Per-Tenant Metered Cost Attribution (`premier.metering`, v5.2 Eviction-Safe Split)

- **Strict Two-Tier Telemetry vs. Durable Billing Split (Solves BOTH `+0 rowsWritten` AND DO Idle-Eviction Loss!):**
  1. **Real-Time Telemetry & OTel Spans (`+0 rowsWritten`, Eviction-Safe):** NEVER writes to `_premier_outbox`! Emits immediately via **Cloudflare Workers Analytics Engine** (`writeDataPoint`: 0 SQLite writes, immediately offloaded out of DO RAM before idle eviction!) or Tail Workers / bounded `ctx.waitUntil` OTLP batching (best-effort drop-on-overload).
  2. **Durable Billing Attribution (`+0 rowsWritten` on Workflow Turns, `<= 0.02 rowsWritten/turn` on Non-Execution CRUD):**
     - **Workflow/Execution Turns (True `+0 rowsWritten`):** Add three **unindexed** integer columns directly onto `_premier_executions` (`bill_turns_delta`, `bill_steps_delta`, `bill_bytes_delta`, `AUTHORITATIVE_SQLITE_SCHEMA.sql`), incremented in the exact same `UPDATE _premier_executions` statement already executed on every turn (**truly `+0` extra `rowsWritten`**, zero index overhead, 100% immune to DO idle eviction!). Roll deltas into `_premier_meta('billing_acc')` + `_premier_outbox` (`topic = "premier.metering.usage"`, carrying raw counters + `pricing_table_ver`) only on execution completion or 60s Alarm Pump P2 flush (`~0.01 rowsWritten/turn` amortized).
     - **Non-Execution Turns (Stateless RPC / WS / User-Table CRUD):** Accumulate in memory and checkpoint to the single `_premier_meta('billing_acc')` row every `K = 50` turns, `5s` alarm, or pre-hibernation (`+0.02 rowsWritten/turn`, bounded `<= 50` turns max loss on hard OOM crash; strict per-turn durability opt-in explicitly budgets `+1 rowsWritten/turn`).
- **Pluggable `MeteringSink` Adapters:** First-party `StripeMetersSink` (`identifier = delta.idempotencyKey`), `LagoSink` (compatible with Orb `/v1/ingest`), `OtlpMetricsSink` (aggregated without `tenantId` label), and `CellSink` (in-app real-time gross margin & tenant budget circuit breakers).
- **Exact Integer Nanodollar Unit-Economics Formula (`1 USD = 10^9 usd_nanos`, zero float drift):**
  - `rowsWritten * 1_000n` (`$1.00/1M`)
  - `rowsRead * 1n` (`$0.001/1M`)
  - `ceilDiv(activeDurationMs * doMemoryMb * 12_500n, 1_024_000n)` (`$12.50/1M GB-s`)
  - `spilledPuts * 4_500n + ceilDiv(spilledBytes * 15_000_000n * retentionDays, 1_073_741_824n * 30n)` (R2 PUT `$4.50/1M` + `$0.015/GiB-mo` over 31d PITR floor)
  - `containerVcpuMs * 20n` (`$0.000020/vCPU-s`)
  - `dwUniqueBundles * 660n` (amortized DW unique isolate/load unit; configurable for self-hosted)
  - `+ sum(_premier_ai_ledger.settled_usd_nanos)` (ADR-0020 v4) = **`total_cogs_usd_nanos`**, giving exact real-time `gross_margin_bps` per tenant!

### 2.3 `premier doctor [--live] [--json]` Health Check Suite (`DOC-01`-`DOC-12`)

Follows ADR-0019 structured exit codes with highest-severity precedence (`4 > 3 > 2 > 1 > 0`): `0` pass, `1` live/generic ops error, `2` compiler/config, `3` `types.lock`, `4` security/residency/crypto gate.

| ID | Mode | Exit | Verification Invariant |
| :--- | :---: | :---: | :--- |
| **`DOC-01`** | Static | `2` | Every Premier Worker `compatibility_flags` includes `nodejs_als` or `nodejs_compat`. |
| **`DOC-02`** | Static | `2` | Multi-jurisdiction Ingress Worker explicitly sets `placement: { mode: "off" }`. |
| **`DOC-03`** | Static | `4` | Jurisdictional Cells (`eu`/`fedramp`) declare matching `PREMIER_BLOBS_EU`/`FEDRAMP` and `PREMIER_BUNDLES_EU`/`FEDRAMP` bindings. |
| **`DOC-04`** | Static | `2` | Zero `max_instances` declared under `scheduling_policy: "durable_object"` (ADR-0019). |
| **`DOC-05`** | Static | `4` | `PREMIER_UNTRUSTED_EXECUTOR` declares strictly **zero** secret env bindings. |
| **`DOC-06`** | Static | `3` | `types.lock` `integrity` (`lock1:...` RFC 8785 UTF-16 JCS) valid, zero unresolved Class B/C or DB contract breaks, AND **zero banned `PRAGMA user_version`** statements (`PREMIER_E506`; verifies monotonic `_premier:schema_watermark` KV migrations, ADR-0017). |
| **`DOC-07`** | Static | `4` | Deploy-pinned `ML-DSA-65` (FIPS 204) bundle public keys valid, dual-key `kid` rotation healthy, zero private keys in repo/config. |
| **`DOC-08`** | Static / `--live` | `2` | R2 spillover & bundle buckets configured with `>= 31d` soft-delete/versioning (`pitrSafeMode: true`, ADR-0025) AND `1d` lifecycle rules for `*/staging/*` + `AbortIncompleteMultipartUpload` (ADR-0028); when `runtime: "self-hosted"`, verifies native `celld` Rust egress proxy is active (ADR-0027). |
| **`DOC-09`** | Static | `2` | Zero `kv_namespaces` or `queues` in portable core when `selfHostPortable: true` (ADR-0011). |
| **`DOC-10`** | Static | `2` | `@premierdev/client <= 15 kB` (zero CBOR/deflate symbols!) and framework adapters `<= 4 kB` min+gzip (ADR-0021). |
| **`DOC-11`** | `--live` (RO) | `1` | Live `PremierVersionRegistry` & SQLite parity check: zero draining bundles stuck past grace window, zero Cells stuck in `RESTORED_PAUSED > 30m`, live `_premier_webhooks`/`_premier_blob_refs` schema parity, zero DLQ spike. |
| **`DOC-12`** | `--live` (RO) | `4` | Live `TenantKeyRegistry` health + latest automated `backup-verify` restore drill succeeded `< 36h` ago (ADR-0025). |

- **`--live` Secret-Safety & Read-Only Contract (v5.2):** `premier doctor --live` is strictly **read-only by default** (active write/egress canary probes require explicit `--probe-write` under `__premier_doctor_probe/` with immediate cleanup). `--json` output follows a strict schema (`{ check, status, binding_name, present, fingerprint?: "sha256:8hex", remediation }`) with mandatory regex redaction and `<= 256`-char truncation over all external error strings - NEVER printing secret values, `Authorization` headers, or presigned URL query strings!

---

## 3. Consequences & Privacy Guardrails

- **Positive:** Keeps 1M workflows/mo at `$0/mo` Cloudflare Observability ingest (`5.88 GB / 50 GB`) with 100% anomaly coverage; unlocks real-time per-tenant COGS/margin metering at zero extra per-step SQLite writes; turns Premier's sharpest misconfiguration traps into a fast deterministic CI gate (`premier doctor --json`).
- **Privacy Guardrails:** Jurisdictional Cells (`eu`/`fedramp`) MUST export OTLP spans and `TenantUsageDelta` batches only to jurisdiction-pinned endpoints (`otelEndpoints.eu`/`fedramp`, fail-closed); `premier doctor --json` evidence emits only structural identifiers (binding names, `kid`s, byte sizes - never secrets, PII, or raw SQL rows).
