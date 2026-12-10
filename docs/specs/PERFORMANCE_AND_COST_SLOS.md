# Premier v3 Performance, Latency Budgets & Cloudflare Cost SLO Specification

> **Status: design document, not implemented.** **Every latency, memory and cost figure in this document is a target or is modelled from list prices and the design. None is measured.** There is no `bench/` directory and no `perf-slo-gate.yml` workflow. The measurements that exist are `scripts/time-local-loop.ts` (prints local timings, no budget), `scripts/check-bundle-sizes.ts` and the timing assertions in `tests/e2e/vertical-slice/vs01-to-vs10.test.ts`. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); STIR and the Moore-bisimulation subtype checker; `premier_native` and `napi-rs` bindings; Rolldown integration; `celld` and `premier serve`; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); checkpoint compression and R2 spillover; the framework adapter packages; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Document Path:** `docs/specs/PERFORMANCE_AND_COST_SLOS.md`
- **Status:** Design targets and cost models. Not measured.
- **Pricing Baseline:** Cloudflare list prices as the authors read them in **December 2026**. Not re-checked; confirm against the current price list before relying on any figure.
- **Governing ADRs:** [ADR-0002](../adr/ADR-0002-compiler-frontend-oxc-rolldown-vite8.md) (Compiler Frontend), [ADR-0007](../adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md) (`Premier-CDE` & R2 Spillover), [ADR-0009](../adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md) (Tiered Dynamic Workers & `0→1`/`1→0` Outbox Transitions), [ADR-0015](../adr/ADR-0015-production-ops-billing-alarms-and-observability.md) (Production Ops & Billing Optimization), [ADR-0017](../adr/ADR-0017-repository-layer-migrations-and-drizzle.md) (`_premier:schema_watermark` KV Boot), [ADR-0021](../adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md) (Shared-Isolate Memory & Client Bundle Ceilings)

---

## 0. Normative Pricing & Architectural Constants

All latency budgets, cost models, memory proofs, and CI regression gates in this specification are derived from the December 2026 Cloudflare price list and the design's runtime invariants. They are modelled, not measured.

### 0.1 December 2026 Cloudflare Unit Pricing Assumed by the Models

| Resource / Meter | Unit Rate (Over Included Tier) | Workers Paid Plan (`$5.00/mo`) Allowance | Architectural Impact |
| :--- | :--- | :--- | :--- |
| **DO SQLite `rowsWritten`** | **`$1.00 / 1M`** | `50M / mo` | Dominant durable cost driver; `setAlarm()` = **1 `rowsWritten`**; every modified secondary index = **+1 `rowsWritten`** |
| **DO SQLite `rowsRead`** | **`$0.001 / 1M`** | `25B / mo` | **1,000× cheaper than writes**: always prefer extra reads over speculative writes |
| **DO SQLite Storage** | **`$0.20 / GB-mo`** | `5 GB` | Inline `deflate-raw` above `4 KiB` yields 3-4× storage reduction |
| **DO Requests** | **`$0.15 / 1M`** | `1M / mo` | WebSocket Hibernation meters incoming WS frames at **20:1** (`20 msgs = 1 DO req`) |
| **DO Duration** | **`$12.50 / 1M GB-s`** | `400k GB-s / mo` | Billed at `128 MiB` (`0.125 GB`) per active DO wall-second; `$0` while hibernated/evicted |
| **Workers Requests / CPU** | `$0.30 / 1M` req · `$0.02 / 1M` CPU-ms | `10M` req · `30M` CPU-ms | Edge HMAC gate (`placement: { mode: "off" }`) drops bad traffic before DO dispatch |
| **R2 Class A (`PUT`/`LIST`)** | **`$4.50 / 1M`** | `1M / mo` | **4.5× more expensive than 1 DO SQLite row write**: never spill small payloads to R2 |
| **R2 Class B (`GET`)** | `$0.36 / 1M` | `10M / mo` | Deletes are `$0` |
| **R2 Storage / Egress** | **`$0.015 / GB-mo`** · **`$0` egress** | `10 GB` storage | Eliminates cloud egress tax on media/document jobs |
| **Dynamic Workers (`env.LOADER`)** | **`$0.002 / unique DW / day`** + CPU | `1,000 unique DW / day` | Tenant-isolated dynamic execution without container cold starts |
| **Workers Observability** *(live Dec 1, 2026)* | **`$0.25 / GB` ingest** | `50 GB / mo` | Structured compact telemetry keeps <50 GB free for most production workloads |
| **Cloudflare Containers** *(vCPU / RAM / Disk)* | `$0.000020 / vCPU-s` · `$0.0000025 / GiB-s` · `$0.00000007 / GiB-s` | `22.5k` vCPU-s · `90k` GiB-s RAM · `720k` GiB-s disk | Paired with `SANDBOX_TRANSPORT: "rpc"` + R2 zero-egress transfers |

### 0.2 Design Optimizations the Models Assume (most are not implemented)

1. **Zero-Write Cold DO Wake:** Synchronous `ctx.storage.kv.get("_premier:schema_watermark")` executes **1 `rowsRead`, 0 `rowsWritten`, and 0 `blockConcurrencyWhile`** → **`~2-6 ms`** cold wake.
2. **Write-Minimizing SQLite Journal (`journalMode: "compact"` default):**
   - Sequential step checkpoints stored inline in `pending_step_json` on `_premier_fibers` (no separate `_premier_steps` insert per sequential step).
   - **1-phase fast path** (`idempotent: true`): **1 `rowsWritten` / step**; **2-phase durable path** (`idempotent: false`): **2 `rowsWritten` / step**.
   - **Targeted `UPDATE` only**: `INSERT OR REPLACE` is forbidden (avoids delete+reinsert primary & secondary index churn).
   - **Partial secondary indexes** (`WHERE status = 'SUSPENDED_TIMER'`), **folded wake transitions**, **in-RAM `cachedAlarmMs` watermark**, **`WITHOUT ROWID`** small lookup/dedup tables, and **durable `0→1` / `1→0` SQLite→outbox version-presence transitions**.
3. **Storage Compression & Spillover Thresholds:** Inline `deflate-raw` above **`4 KiB`** raw; R2 spillover ONLY above **`512 KiB` compressed OR `4 MiB` raw**.
4. **Shared-Isolate Memory & Placement Caps:** **`8 MiB / DO`** Alarm Pump cap + **`32 MiB`** isolate-wide (`instanceEpoch`-tagged Isolate Memory Lease Table, `decompressedBytes * 2`), **`4 MiB`** in-DO streaming `maxDecompressedBytes`, **`<= 2 KiB`** WS attachment cap, **`placement: { mode: "off" }`** on multi-jurisdiction Ingress Workers.
5. **Client & Compiler Budgets:** `@premierdev/client <= 15 kB` min+gzip (native `capnweb` JSON; 0 CBOR/deflate); framework adapters (`@premierdev/astro`, `@premierdev/react`, `@premierdev/tanstack`, `@premierdev/hono`) **`<= 4 kB`** min+gzip each; Oxc `0.160.x` + Rolldown + single-flight `DashMap` `PremierCompilerSession` (`sharedDuringBuild: true` across `client | worker | cell | container`).

---

## 1. End-to-End Latency & Bundle SLOs (p50 / p95 / p99)

> **Targets, not measurements.** No benchmark in the repository produces these percentiles. Several rows describe components that do not exist.

### 1.1 Compiler & Toolchain Latency SLOs

| Operation | p50 | p95 | p99 | Hard Gate | Governing Mechanism |
| :--- | ---: | ---: | ---: | :--- | :--- |
| **Compiler cold init** (`premier_native` NAPI load + `DashMap` init) | `18 ms` | `35 ms` | `55 ms` | `p95 <= 40 ms` | Prebuilt native Rust binary; zero JS AST parser boot |
| **Incremental single-file transform** (10 KiB TS module) | `1.4 ms` | `3.2 ms` | `6.5 ms` | `p95 <= 4.0 ms` | Oxc `0.160.x` zero-copy arena parse + transform + sourcemap |
| **`CorsaIpcOracle` warm check** (incremental boundary check) | `8.0 ms` | `18.0 ms` | `35.0 ms` | `p95 <= 22.0 ms` | Persistent Unix/named-pipe IPC daemon; incremental graph |
| **`types.lock` structural diff** (100 exported contracts) | `2.5 ms` | `6.0 ms` | `12.0 ms` | `p95 <= 8.0 ms` | Canonical STIR SHA-256 + coinductive `is_subtype` |
| **`premier build` (100-module app, 4 targets)** (`client \| worker \| cell \| container`) | `420 ms` | `680 ms` | `950 ms` | `p95 <= 750 ms` | Single-flight `DashMap` `PremierCompilerSession` (`sharedDuringBuild: true`) |

### 1.2 Runtime Latency SLOs

| Operation | p50 | p95 | p99 | SQLite I/O Budget | Governing Mechanism |
| :--- | ---: | ---: | ---: | :--- | :--- |
| **`Premier-CDE` encode / decode (`1 KiB` JSON)** | `0.04 / 0.03 ms` | `0.09 / 0.08 ms` | `0.18 / 0.15 ms` | `0R / 0W` | Uncompressed fast path (`<= 4 KiB`) |
| **`Premier-CDE` encode / decode (`32 KiB` → ~9 KiB wire)** | `0.55 / 0.28 ms` | `1.10 / 0.60 ms` | `1.90 / 1.10 ms` | `0R / 0W` | Inline `deflate-raw` (`> 4 KiB`, `<= 512 KiB`) |
| **`Premier-CDE` encode / decode (`500 KiB` → ~145 KiB wire)** | `6.80 / 3.20 ms` | `12.5 / 6.00 ms` | `21.0 / 10.5 ms` | `0R / 0W` | Bounded in-DO decode (`<= 4 MiB` `maxDecompressedBytes`) |
| **Cold DO wake** (post-eviction constructor + watermark verify) | **`2.8 ms`** | **`4.8 ms`** | **`6.0 ms`** | **`1R / 0W`** | Sync `ctx.storage.kv.get("_premier:schema_watermark")`; 0 `blockConcurrencyWhile` |
| **`ctx.step` commit - 1-phase (`idempotent: true`)** | `0.65 ms` | `1.40 ms` | `2.80 ms` | **`0R / 1W`** | `journalMode: "compact"`, inline `pending_step_json`, targeted `UPDATE` |
| **`ctx.step` commit - 2-phase (`idempotent: false`)** | `1.35 ms` | `2.90 ms` | `5.50 ms` | **`0R / 2W`** | Phase 1 intent (`1W`) + Phase 3 commit (`1W`), targeted `UPDATE` |
| **`capnweb` HTTP Batch (3-call pipeline, server-side / E2E 15ms RTT)** | `3.8 / 19.0 ms` | `8.5 / 38.0 ms` | `15.0 / 65.0 ms` | Workload-dep. | Single HTTP RTT; native JSON promise pipelining |
| **Zero-wake `channel` ping/pong (edge processing)** | `0.40 ms` | `1.10 ms` | `2.50 ms` | **`0R / 0W`** | `setWebSocketAutoResponse` answered at PoP; 0 DO wake |
| **Dynamic Worker (`env.LOADER`) - Tier A / B / C** | `1.2 / 8.5 / 45 ms` | `3.0 / 18 / 95 ms` | `6.0 / 32 / 160 ms` | `0R / 0W` | Warm slot / local legacy pool / cold R2 fetch + compile |
| **Self-hosted `workerd`+`celld` local commit / async S3 WAL flush** | `1.8 / 38.0 ms` | `4.2 / 85.0 ms` | `8.5 / 160 ms` | Local NVMe / S3 | Group-committed NVMe WAL + async S3 segment flush |

### 1.3 Local Testing & Client Bundle SLOs

- **`@premierdev/testing` 30-day sleep + eviction Vitest run:** p50 `7 ms` · p95 `14 ms` · p99 **`< 20 ms`** (HARD CI FAIL if `>= 20 ms`).
- **`@premierdev/client`:** `<= 15.0 kB` min+gzip (native `capnweb` JSON only; 0 CBOR/deflate).
- **Framework adapters (`@premierdev/astro`, `@premierdev/react`, `@premierdev/tanstack`, `@premierdev/hono`):** `<= 4.0 kB` min+gzip each.

---

## 2. Five Monthly Cost Models (Modelled, Not Measured)

> **Modelled.** The arithmetic follows from the price list in section 0.1 and from write counts the design assumes. No workload was run. Figures for other products are their published list prices as read in December 2026.

> **Accounting Convention:** Reports **Gross Marginal Unit Cost** (pure scale cost at `$0` free tier) and **Net Monthly Bill** (Cloudflare Workers Paid `$5.00/mo` base + overages above included allowances). Note: ADR-0015 models the conservative all-2-phase ceiling (`36 rowsWritten/wf`, `107 rowsWritten/agent`); below models realistic production 60/40 1-phase/2-phase workloads (`18 rowsWritten/wf`, `66 rowsWritten/agent`).

| # | Monthly Workload | Premier v3 (Gross Marginal) | Premier v3 (Net Paid Plan incl. `$5` base) | Primary Alternatives (Published List) | Savings vs Alternatives |
| :-: | :--- | ---: | ---: | :--- | :--- |
| **1** | **1M × 10-step SaaS Workflows** (`18M rowsWritten`) | **$18.98** | **$5.15** | Temporal Cloud `$315` · Vercel WDK `$155` · Inngest `$575` | **88%-99% lower** |
| **2** | **100k × 50-turn AI Agent Sessions** (`40 KiB` ctx + `2×3d` HITL, `0` R2 PUTs) | **$28.84** *(async LLM offload: `$9.70`)* | **$20.16** *(async: `$5.63`)* | Temporal Cloud `$273` · Inngest `$320` · LangGraph Cloud `$810+` | **89%-97% lower** |
| **3** | **100k Concurrent Idle Live WS Users** (`1 msg/5min`, `8.64B` zero-wake pings) | **$21.33** | **$18.18** | Non-hibernating DO `$414` · Pusher `$3,500+` · Ably `$6,484` | **95%-99.7% lower** |
| **4** | **50k Video/Doc Processing Jobs** (`premier.container`, `40 MiB` R2, `$0` egress) | **$33.19** | **$36.41** | AWS StepFn+Fargate+S3 `$126` · Trigger.dev/Modal `$135` | **71%-76% lower** |
| **5** | **10M Webhook Fan-Out** (Tier 3 64-shard pool, `20%` spoofed dropped at Edge HMAC) | **$22.73** | **$6.35** | Naive DO `$65` · AWS APIGW+Lambda+SQS+DDB `$58` · Svix `$800+` | **65%-99% lower** |

### Line-Item Arithmetic (Modelled)
- **Workload 1 (1M × 10-Step SaaS):** `18.0M rowsWritten` (`$18.00`), `15.0M rowsRead` (`$0.02`), `2.0M DO req` (`$0.30`), `5,000 GB-s` (`$0.06`), `1.50 GB` storage (`$0.30`), `1.0M Worker req` (`$0.30`) = **`$18.98` gross / `$5.15` net** (`$5` base + `$0.15` DO req overage).
- **Workload 2 (100k × 50-Turn AI Agents):** `40 KiB` JSON compresses `~3.3×` to `~12 KiB` inline (`<= 512 KiB` → **`0` R2 Class A PUTs**, saving `$22.50/mo` vs naive `>32 KiB` R2 spilling!). `6.6M rowsWritten` (`$6.60`) + `5.2M DO req` (`$0.78`) + `1.56M GB-s` (`$19.53`) + `1.80 GB` storage (`$0.36`) + `5.2M Worker req` (`$1.56`) = **`$28.84` gross / `$20.16` net** (`$9.70` gross with async LLM offload). Both 3-day HITL pauses cost **`$0.00`**.
- **Workload 3 (100k Concurrent Live WS):** Sharded across `100` `channel` DOs (`1,000` sockets/DO, `<= 2 MiB/DO` attachments). All `8.64B` 30s heartbeats answered by `setWebSocketAutoResponse` at **`$0.00`**. `864M` app messages meter 20:1 (`43.2M` DO req) + `18M` upgrades + `540k GB-s` active handler duration = **`$21.33` gross / `$18.18` net** (vs `$414/mo` non-hibernating DO or `$6,484/mo` Ably).
- **Workload 4 (50k Container Jobs):** `1M` container-seconds (`1 vCPU` `$20.00` + `2 GiB RAM` `$5.00` + `4 GiB disk` `$0.28`) + R2 (`100k PUT` `$0.45` + `100k GET` `$0.04` + `466.7 GB-mo` `$7.00` + **`$0` egress on 2 TB** vs `$67.50` S3 egress!) + DO/Worker (`$0.42`) = **`$33.19` gross / `$36.41` net**.
- **Workload 5 (10M Webhooks, 20% Spoofed):** Edge HMAC Gate (`placement: { mode: "off" }`) rejects `2M` spoofed requests at `$0` DO cost; `8M` valid webhooks × `2.25 rowsWritten` (`compact` + `0→1` presence alarm) = `18.0M rowsWritten` (`$18.00`) + `10M Worker req` (`$3.00`) + `10M DO req` (`$1.50`) + `8,250 GB-s` + CPU/storage = **`$22.73` gross / `$6.35` net**.

---

## 3. Shared-Isolate Memory Ceiling Model (16 Co-Located DOs in One 128 MiB V8 Isolate)

> **Modelled.** The lease table this section relies on is not implemented and no memory figure was measured.

Without the `instanceEpoch`-tagged Isolate Memory Lease Table, 16 DOs hitting `8.0 MiB/DO` simultaneously would allocate `128 MiB` and OOM-kill the entire V8 isolate (`1102`). Premier's module-scoped **`instanceEpoch`-tagged Isolate Memory Lease Table (`<= 32.0 MiB`, 30s TTL)** proves worst-case peak RSS stays strictly under **`96.0 MiB`** even under `ctx.abort()` resets:

| # | Memory Bucket | Allocation Formula (16 Co-Located DOs) | Peak RSS (MiB) | Enforcement Mechanism |
| :-: | :--- | :--- | ---: | :--- |
| **1** | V8 Isolate + `workerd` Runtime Base | Fixed runtime overhead | **`12.0 MiB`** | Shared across all 16 DOs |
| **2** | Premier Runtime + App Module Graph | Shared ES bytecode + SQL templates | **`10.0 MiB`** | Single Rolldown bundle |
| **3** | Per-DO Instance & SQLite Metadata | `16 DOs × 0.75 MiB` (state, `cachedAlarmMs`) | **`12.0 MiB`** | Bounded per-DO maps |
| **4** | Active WebSocket Attachments | `16 DOs × 256 active sockets × 2.0 KiB` | **`8.0 MiB`** | Hard throw if attachment `> 2,048 B` |
| **5** | Alarm Pump Buffer Pool (`instanceEpoch` Lease Table) | Per-DO `<= 8.0 MiB`, **isolate-wide `<= 32.0 MiB`** | **`32.0 MiB`** | Same-epoch stacking + post-abort eviction; yields excess DOs to next tick |
| **6** | `Premier-CDE` Decompression Scratchpad | Max `2` concurrent slots × `4.0 MiB` cap | **`8.0 MiB`** | Streaming `maxDecompressedBytes = 4 MiB` |
| **7** | In-Flight `capnweb` RPC + V8 Young-Gen Nursery | Transient JSON frames + scavenger semi-space | **`10.0 MiB`** | Streaming backpressure + payload caps |
| | **WORST-CASE PEAK RSS TOTAL** | `12 + 10 + 12 + 8 + 32 + 8 + 10` | **`92.0 MiB`** | **`<= 96.0 MiB` SLO PASSED (`36.0 MiB` / `28.1%` OOM headroom)** |

---

## 4. Planned Benchmark Suite (`bench/`) & CI Merge Blockers

> **Planned.** There is no `bench/` directory and no `perf-slo-gate.yml` workflow in the repository.

- **Benchmarks (`bench/`):** Rust Criterion (`bench/rust/benches/compiler_slo.rs`), Vitest bench + `rows_written_gate.test.ts` + `isolate_memory_soak.test.ts`, live Cloudflare Workers load test (`bench/cloudflare/load_test.ts` + GraphQL Analytics verifier), bundle AST gate (`bench/bundle/check_bundles.ts`), and cost-drift verifier (`bench/scripts/verify_cost_models.ts`).
- **Hard PR & Release Merge Blockers (`.github/workflows/perf-slo-gate.yml`):**
  1. **Latency Regression:** `> 10.0%` p95 regression (`p < 0.01`) on any Criterion or Vitest benchmark fails CI.
  2. **SQLite Write Amplification:** `+1` extra `rowsWritten` on sequential 1-phase (`> 1W`) or 2-phase (`> 2W`) `ctx.step` fails CI immediately.
  3. **Cold DO Wake Invariant:** `rowsWritten > 0` OR `rowsRead > 1` OR `blockConcurrencyWhile > 0` OR `p99 > 6.0 ms` fails CI.
  4. **Zero-Wake WS & R2 Discipline:** `> 0` DO wakes on `setWebSocketAutoResponse` pings OR `> 0` R2 PUTs below `512 KiB` compressed / `4 MiB` raw fails CI.
  5. **Memory, Placement & Bundle Ceilings:** Peak RSS `> 96 MiB`, isolate memory lease sum `> 32 MiB`, per-DO pump `> 8 MiB`, WS attachment `> 2 KiB`, `placement.mode !== "off"` on multi-jurisdiction Ingress, `@premierdev/client > 15 kB` (or any CBOR/deflate import), adapter `> 4 kB`, `@premierdev/testing` 30-day eviction `p99 >= 20 ms`, or `> 5%` monthly cost model drift all **hard-fail CI**.
