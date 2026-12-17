# Premier Engineering FAQ: Hard Questions & Honest Trade-offs

> **Design questions.** Treat latency and cost figures as targets. For `0.1.9` runtime behavior, hosts and day-to-day usage, see the [developer FAQ](../apps/docs/src/content/docs/docs/faq.md) and [implementation review](IMPLEMENTATION_REVIEW.md).

**Premier (`premier.dev`)** (MIT / Apache-2.0) compiles a single standard TypeScript codebase into a 4-tier durable runtime (`client`, `worker`, `cell`, `container`) without framework directives, runtime decorators, or event-sourcing replay. Below are the 10 hardest systems questions we expect from production engineers - with concrete numbers, verified ADR citations, and explicit trade-offs.

---

### 1. Compiling arbitrary `async` TypeScript into resumable state machines sounds like a leaky abstraction. Where does it break?

Premier does **not** try to compile arbitrary dynamic JavaScript - it compiles a statically verified subset and fails fast at build time on everything else ([ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0005](adr/ADR-0005-cfg-lowering-liveness-and-source-maps.md)). The Rust compiler lowers durable `async` functions into explicit `switch ($f.$pc)` state machines with zero replay from step 0. A static effect/kind lattice (`Storable`, `Wire`, `Secret<T>`, `SecretRef`, enforced by `PREMIER_E301`) proves what can safely cross a durable yield; when `TypeOracle` encounters opaque or unresolved conditional/mapped types, it **fails closed** (emitting `PREMIER_E301` rather than assuming `Storable`). Dynamic escape hatches (`eval`, `with`, unanalyzed closures capturing `Wire`/`Secret`, opaque `for..of` iterators) emit hard compile errors (`PREMIER_E101`-`E519`) with machine-applicable `--json` `suggestedFix` edits. Cancellation uses a dedicated completion record (`CompRecord { t: 4 }`), making it un-swallowable by user `catch {}` blocks while deterministically running `finally` handlers and promoted LIFO compensating sagas (`_premier_compensations`, [ADR-0014](adr/ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md)).

**Honest trade-off:** You give up full dynamic JS semantics across durable suspension points. Third-party npm packages holding open sockets, native handles, or non-serializable closures across `await` cannot suspend mid-call and must run inside a stateless `ctx.step`, `worker`, or `container` boundary.

---

### 2. Why build a custom Rust compiler instead of using Temporal, Restate, or Cloudflare Workflows?

Event-sourced replay runtimes pay a permanent architectural tax: every wake-up replays history from step 0, forcing developers to obey invisible determinism rules (`Date.now()`, `Math.random()`, non-deterministic iteration, code edits mid-flight) that fail only at runtime in production. Premier moves those invariants to compile time using `Oxc 0.162.0`, `Rolldown`, `Vite 8`, `TypeOracle` (`tsrs_api`/`tsgo`), and `sqlparser 0.64.0` ([ADR-0002](adr/ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0003](adr/ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md), [ADR-0018](adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md)). One codebase emits all 4 tiers - keeping `@premierdev/client <= 15 kB` min+gzip (framework adapters `<= 4 kB`, [ADR-0016](adr/ADR-0016-public-api-frontend-testing-and-adoption.md)) with zero `"use server"`/`"use client"` directives - while durable loops support true `O(1)` `continueAsNew` with zero bulk `UPDATE` on `_premier_events` (verified SQLite `SEARCH` index plan, zero temp B-tree, [ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)).

**Honest trade-off:** Premier is unapologetically TypeScript-first. If your backend is polyglot (Go, Java, Python services sharing workflows directly), Temporal or Restate is the better fit (see [Competitive Prior-Art Matrix](specs/COMPETITIVE_PRIOR_ART_MATRIX.md)).

---

### 3. 21 SQLite tables inside one Durable Object? Won't I hit the 10 GB cap, single-thread ceiling, and `rowsWritten` billing shock?

Premier consolidates state into a single primitive - **21 DO SQLite tables** (13 Core + 8 Subsystem, 17 partial indexes, 0 Cloudflare KV, 0 Cloudflare Queues, synchronous `ctx.storage.kv.get("_premier:schema_watermark")` instead of `PRAGMA user_version`) - specifically to eliminate distributed-consistency glue ([ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0017](adr/ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0023](adr/ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md)). To protect DO memory and write costs:
- Payloads exceeding **512 KiB compressed / 4 MiB raw** spill automatically to R2 via `Premier-CDE` (`PC\x01`, RFC 8949 §4.2 canonical CBOR, `Tag 40966`) with per-blob HKDF AES-256-GCM and immutable AAD ([ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md)).
- User file uploads bypass the DO entirely (`0 B` DO RAM) via direct presigned S3 PUT to `staging/` followed by atomic 4 KiB magic-byte verification and `CopyObject If-Match` to immutable `uploads/` with split `domain_ref_count` ([ADR-0028](adr/ADR-0028-static-assets-uploads-and-media-pipelines.md)).
- Auth is sharded into jurisdiction-pinned `UserSessionCell` and `ApiKeyCell` (no global god-object DO, [ADR-0030](adr/ADR-0030-composable-auth-rbac-and-sso.md)), and hot execution billing deltas piggyback on unindexed `_premier_executions` columns (`+0 rowsWritten`, [ADR-0026](adr/ADR-0026-observability-cost-attribution-and-doctor.md)).

**Honest trade-off:** A single Cell is still bound by Cloudflare DO's 10 GB SQLite limit and single-isolate write serialization. Workloads with extreme hot write contention on one global key (global leaderboards, single-tenant >10 GB relational tables) must explicitly shard across Cells.

---

### 4. How do I run cross-tenant joins, BI dashboards, or OLAP queries if every tenant lives in its own DO SQLite?

You don't run ad-hoc cross-tenant SQL `JOIN`s against live Cells. Premier optimizes Cells for per-tenant transactional isolation: zero cross-tenant noisy neighbors, sub-millisecond local reads, and per-tenant FTS5/vector retrieval ([ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0029](adr/ADR-0029-per-tenant-fts5-and-hybrid-rag.md)). Global reporting, telemetry, and cross-tenant analytics are exported asynchronously via Workers Analytics Engine and CDC pipelines into analytical storage (Parquet/Iceberg on R2, ClickHouse, or DuckDB, [ADR-0026](adr/ADR-0026-observability-cost-attribution-and-doctor.md)).

If your workflows do not need cell-local SQLite repositories (`ctx.mutate` / `ctx.query`), `0.1.9` lets you run `createWorker` with `postgresStore` ([ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)): all executions live as rows in one PostgreSQL schema (with cross-process `worker.list()`), while your application tables stay in the same PostgreSQL database.

**Honest trade-off:** Isolated Cells lose to monolithic Postgres when you want a single SQL database you can point Metabase, `psql`, or ad-hoc cross-tenant `JOIN`s at directly. Using `createWorker` + `postgresStore` keeps executions in Postgres, while leaving cell-wide primitives (`ctx.mutate`, schedules, shared limits, channels, streams, search) on cell hosts.

---

### 5. What happens to 50,000 suspended workflows when I deploy a breaking code or state change?

Compiling to `switch ($f.$pc)` means naively overwriting code would corrupt in-flight frames. Premier solves this with `types.lock` STIR Moore-bisimulation diffing at deploy time ([ADR-0008](adr/ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md)):
- **Class A (safe):** Proven structurally equivalent; hot-swapped in place.
- **Class B (migratable):** Runs a developer-supplied pure `premier.upgrade` forward lens atomically inside `transactionSync`.
- **Class C (breaking):** Existing executions stay pinned to their immutable, `ML-DSA-65`-signed (FIPS 204) R2 bundle and execute via Tiered Dynamic Workers until they complete or call `O(1)` `continueAsNew` ([ADR-0009](adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0015](adr/ADR-0015-production-ops-billing-alarms-and-observability.md)).

**Honest trade-off:** Long-lived Class C workflows accumulate operational version tail - you maintain pinned historical bundles until they drain or write a Class B lens, and heavy version sprawl across Regional Tier B LRU slots (`2-5`) increases cold-load latency compared to hot Tier A (`0-1`).

---

### 6. Dynamic Workers running legacy or untrusted bundles sounds like a lateral-movement and noisy-neighbor risk. How is blast radius contained?

Three layers ([ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0009](adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0013](adr/ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0015](adr/ADR-0015-production-ops-billing-alarms-and-observability.md)):
1. **Hard Tier C split:** Signed historical bundles run in `PREMIER_LEGACY_EXECUTOR` (accessing secrets only via a narrow secret-broker RPC); untrusted code and MCP Code Mode run in a physically separate, zero-secret `PREMIER_UNTRUSTED_EXECUTOR`.
2. **Cryptographic & static isolation:** Pinned R2 bundles are `ML-DSA-65`-verified (NIST FIPS 204) against deploy-pinned keys before `env.LOADER.get`, and compile-time `Secret<T>`/`SecretRef` taint tracking (`PREMIER_E301`) prevents raw secrets from crossing `Wire` or serialized state boundaries.
3. **Fair scheduling:** Bundle/Exec-Fair Deficit Round Robin (DRR) prevents a hot tenant or misbehaving legacy bundle from starving Tier A/B slots.

**Honest trade-off:** Dynamic Workers provide V8 isolate isolation, not hardware microVM boundaries. If you need to execute hostile native binaries or arbitrary untrusted Python/C code, route to the `container` tier (OCI/CF Containers) and accept container cold-start and memory overhead.

---

### 7. In-DO vector search? Isn't brute-force JS embedding search a toy benchmark that falls over at real scale?

Yes - for a million-document global corpus, brute force inside a DO is the wrong tool, and Premier doesn't pretend otherwise ([ADR-0029](adr/ADR-0029-per-tenant-fts5-and-hybrid-rag.md)). Premier uses a deliberate two-tier split:
- **Tier 1 (in-Cell):** Per-tenant `FTS5` + streaming keyset-paginated (`WHERE doc_id > ? ORDER BY doc_id ASC LIMIT 512`, `< 1.5 MiB` working set) asymmetric `Int8×F32` cosine scan, benchmarked at **5.1 ms p50 for 10,000 × 768-d vectors in real V8**, capped at `chunks × dims <= 20,000,000` (e.g., `25,000 @ 768-d` or `12,500 @ 1536-d`, `PREMIER_E519`) for zero-network-hop workspace and agent RAG.
- **Tier 2 (external):** Workloads exceeding per-Cell scale offload to Cloudflare Vectorize with monotonic `search_epoch` fencing to prevent post-PITR ghost vectors.

**Honest trade-off:** Tier-1 scan scales linearly `O(N × D)` against DO CPU time. Once a tenant outgrows `chunks × dims > 20,000,000`: or requires shared cross-tenant search - you leave local SQLite consistency behind and accept Tier-2 Vectorize's eventual consistency and external index limits.

---

### 8. Is `premier serve` real Cloudflare exit insurance, or a README checkbox?

Both the local loop and self-hosting run on the same open-source `workerd` runtime ([ADR-0011](adr/ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0024](adr/ADR-0024-lsp-stateful-hmr-and-wasm-playground.md), [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)): `premier dev` delivers `<20 ms` Vitest execution on local `workerd` with Stateful HMR; `premier deploy` targets Cloudflare; and `premier serve` targets Kubernetes (`workerd` + `celld`) using S3 `If-Match` CAS leases for single-writer Cell fencing and a `<5s` 3-step `preStop` Blue/Green handoff. Crucially, `celld` is **not** in the `v0.1` slice - full cluster orchestration ships in Stages 2-4 ([v0.1 Implementation Blueprint](specs/V0_1_IMPLEMENTATION_BLUEPRINT.md)).

Without Cloudflare or `workerd`, `0.1.8` and `0.1.9` provide two Node 24+ paths (see the [developer FAQ](../apps/docs/src/content/docs/docs/faq.md)):
- **`createWorker` with `postgresStore` or `sqliteStore` (`0.1.9`, [ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)):** Runs workflows using steps, waits, branches and compensations inside any Node app (Express, Fastify, Hono, etc.) across multiple processes backed by PostgreSQL 13+ or a single-machine SQLite file.
- **Persistent Node SQLite cells (`0.1.8`):** Runs a full single-owner cell on a local SQLite file via `@premierdev/runtime/node-sqlite` / `@premierdev/runtime/node-host` (preview, no automatic distributed failover).

**Honest trade-off:** `ctx.mutate`, `ctx.query`, repositories, schedules, shared limits, channels, streams and search still need a cell host (Cloudflare DO, self-hosted `workerd`, or a single-owner Node SQLite cell). Even once `celld` ships, self-hosting shifts S3 CAS lease latency, regional routing, and Kubernetes failover operations onto your team and will not match Cloudflare's global anycast DO placement automatically.

---

### 9. How does Premier stop runaway AI agent loops from burning $5,000 overnight - and handle GDPR without corrupting durable state?

Agent spend is enforced inside the Cell via a **2-phase atomic Reserve→Settle ledger denominated in integer `usd_nanos` (`10^-9 USD`)** ([ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)), capping budget *before* external LLM calls fire, paired with `O(1)` `continueAsNew` for unbounded agent lifetimes. If an isolate crashes after reserving budget and dispatching an external LLM call before settlement, the reservation remains locked in `AMBIGUOUS_ESTIMATE` (never prematurely refunded), preventing crash-loop budget bypasses. For compliance ([ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)):
- Jurisdictions (`eu`, `fedramp`) fail closed (`503`) - never silently falling back to global infrastructure.
- 30-day PITR restores into a `RESTORED_PAUSED` quarantine (preserving `AMBIGUOUS_ESTIMATE` rows and quarantining outbox rows) so restored snapshots never double-fire external side effects.
- GDPR Art. 17 deletion destroys the tenant's revocable salt in `<2s` (cryptographic erasure), finishes physical purge in `<60s`, and emits an `ML-DSA-65`-signed (FIPS 204) zero-PII erasure certificate.

**Honest trade-off:** Pre-call Reserve→Settle requires conservative max-token ceilings, which can temporarily over-reserve budget during high-concurrency parallel tool calls until settlement completes. Full `fedramp` and PITR/GDPR automation ship in Stages 2-4, not `v0.1`.

---

### 10. 31 ADRs, custom Rust compiler, vector search, self-hosted `celld`, FedRAMP - isn't this classic "boiling the ocean" vaporware?

It would be if we tried to ship all 31 ADRs at once. We aren't ([v0.1 Implementation Blueprint](specs/V0_1_IMPLEMENTATION_BLUEPRINT.md)). The `v0.1` line (currently `0.1.9`, **10 Cargo crates** in `Cargo.toml`) ships the core compiler, replay-free runtime, `types.lock` evolution engine, Cloudflare Durable Objects, persistent Node 24+ SQLite cells (`0.1.8`), and `createWorker` with `postgresStore`/`sqliteStore` (`0.1.9`), verified by conformance milestones `VS-01`-`VS-10` and the differential fuzzer. Hosted multi-region `celld` orchestration, MCP Code Mode v2 (`PREMIER_UNTRUSTED_EXECUTOR`), and full FedRAMP automation remain explicitly deferred to later stages. See the [implementation review](IMPLEMENTATION_REVIEW.md) and [developer FAQ](../apps/docs/src/content/docs/docs/faq.md) for exact boundaries.

**Honest trade-off:** If you need production hosted `celld` failover or FedRAMP automation *today* in `v0.1`, wait for Stages 2-4. Judge `0.1.9` on the shipped compiler, replay-free runtime, Node/PostgreSQL worker, and Cloudflare Durable Object host.
