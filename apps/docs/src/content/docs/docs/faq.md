---
title: FAQ
description: Hard systems questions and honest architectural trade-offs for production engineers evaluating Premier.
---

Premier compiles a single standard TypeScript codebase into a 4-tier durable runtime (`client`, `worker`, `cell`, `container`) without framework directives, runtime decorators, or event-sourcing replay. Below are the 10 hardest systems questions we expect from production engineers, with concrete numbers and explicit trade-offs.

## 1. Compiling arbitrary `async` TypeScript into resumable state machines sounds like a leaky abstraction. Where does it break?

Premier does **not** try to compile arbitrary dynamic JavaScript. It compiles a statically verified subset and fails fast at build time on everything else. The Rust compiler lowers durable `async` functions into explicit `switch ($f.$pc)` state machines with zero replay from step 0. A static effect and kind lattice (`Storable`, `Wire`, `Secret<T>`, `SecretRef`, enforced by `PREMIER_E301`) proves what can safely cross a durable yield; when `TypeOracle` encounters opaque or unresolved conditional/mapped types, it **fails closed** (emitting `PREMIER_E301` rather than assuming `Storable`).

Dynamic escape hatches (`eval`, `with`, unanalyzed closures capturing `Wire`/`Secret`, opaque iterators) emit hard compile errors (`PREMIER_E101` through `PREMIER_E519`) with machine-applicable `--json` quick-fix suggestions. Cancellation uses a dedicated completion record (`CompRecord { t: 4 }`), making it un-swallowable by user `catch {}` blocks while deterministically running `finally` handlers and promoted LIFO compensating sagas (`_premier_compensations`).

**Honest trade-off:** You give up full dynamic JS semantics across durable suspension points. Third-party npm packages holding open sockets, native handles, or non-serializable closures across `await` cannot suspend mid-call and must run inside a stateless `ctx.step`, `worker`, or `container` boundary.

## 2. Why build a custom Rust compiler instead of using Temporal, Restate, or Cloudflare Workflows?

Event-sourced replay runtimes pay a permanent architectural tax: every wake-up replays history from step 0, forcing developers to obey invisible determinism rules (`Date.now()`, `Math.random()`, non-deterministic iteration, code edits mid-flight) that fail only at runtime in production.

Premier moves those invariants to compile time using `Oxc 0.160.x`, `Rolldown`, `Vite 8`, `TypeOracle`, and `sqlparser 0.64.0`. One codebase emits all 4 tiers, keeping `@premier/client <= 15 kB` min+gzip with zero `"use server"` / `"use client"` directives, while durable loops support true `O(1)` `continueAsNew` with zero bulk `UPDATE` on `_premier_events`.

**Honest trade-off:** Premier is unapologetically TypeScript-first. If your backend is polyglot (Go, Java, and Python services sharing workflows directly), Temporal or Restate is the better fit.

## 3. 21 SQLite tables inside one Durable Object? Will I hit the 10 GB cap, single-thread ceiling, and `rowsWritten` billing shock?

Premier consolidates state into a single primitive (21 DO SQLite tables: 13 Core + 8 Subsystem, 17 partial indexes, 0 Cloudflare KV, 0 Cloudflare Queues, synchronous `ctx.storage.kv.get("_premier:schema_watermark")` instead of `PRAGMA user_version`) specifically to eliminate distributed-consistency glue. To protect DO memory and write costs:

- Payloads exceeding **512 KiB compressed / 4 MiB raw** spill automatically to R2 via `Premier-CDE` (`PC\x01`, RFC 8949 section 4.2 canonical CBOR, `Tag 40966`) with per-blob HKDF AES-256-GCM and immutable AAD.
- User file uploads bypass the DO entirely (`0 B` DO RAM) via direct presigned S3 PUT to `staging/`, followed by atomic 4 KiB magic-byte verification and `CopyObject If-Match` to immutable `uploads/`.
- Auth is sharded into jurisdiction-pinned `UserSessionCell` and `ApiKeyCell` (no global god-object DO), and hot execution billing deltas piggyback on unindexed `_premier_executions` columns (`+0 rowsWritten`).

**Honest trade-off:** A single Cell is still bound by Cloudflare DO's 10 GB SQLite limit and single-isolate write serialization. Workloads with extreme hot write contention on one global key (global leaderboards or single-tenant tables over 10 GB) must explicitly shard across Cells.

## 4. How do I run cross-tenant joins, BI dashboards, or OLAP queries if every tenant lives in its own DO SQLite?

You do not run ad-hoc cross-tenant SQL `JOIN`s against live Cells. Premier optimizes for per-tenant transactional isolation: zero cross-tenant noisy neighbors, sub-millisecond local reads, and per-tenant FTS5/vector retrieval. Global reporting, telemetry, and cross-tenant analytics are exported asynchronously via Workers Analytics Engine and CDC pipelines into analytical storage (Parquet/Iceberg on R2, ClickHouse, or DuckDB).

**Honest trade-off:** Premier loses decisively to monolithic Postgres (RDS, Neon, Supabase) when you want a single SQL database you can point Metabase, `psql`, or ad-hoc cross-tenant `JOIN`s at directly.

## 5. What happens to 50,000 suspended workflows when I deploy a breaking code or state change?

Compiling to `switch ($f.$pc)` means naively overwriting code would corrupt in-flight frames. Premier solves this with `types.lock` STIR Moore-bisimulation diffing at deploy time:

- **Class A (safe):** Proven structurally equivalent; hot-swapped in place.
- **Class B (migratable):** Runs a developer-supplied pure `premier.upgrade` forward lens atomically inside `transactionSync`.
- **Class C (breaking):** Existing executions stay pinned to their immutable, Ed25519-signed R2 bundle and execute via Tiered Dynamic Workers until they complete or call `O(1)` `continueAsNew`.

**Honest trade-off:** Long-lived Class C workflows accumulate operational version tail. You maintain pinned historical bundles until they drain or write a Class B lens, and heavy version sprawl across Regional Tier B LRU slots (`2-5`) increases cold-load latency compared to hot Tier A (`0-1`).

## 6. Dynamic Workers running legacy or untrusted bundles sounds like a lateral-movement risk. How is blast radius contained?

Three layers enforce strict isolation:

1. **Hard Tier C split:** Signed historical bundles run in `PREMIER_LEGACY_EXECUTOR` (accessing secrets only via a narrow secret-broker RPC); untrusted code and MCP Code Mode run in a physically separate, zero-secret `PREMIER_UNTRUSTED_EXECUTOR`.
2. **Cryptographic and static isolation:** Pinned R2 bundles are Ed25519-verified against deploy-pinned keys before `env.LOADER.get`, and compile-time `Secret<T>` / `SecretRef` taint tracking (`PREMIER_E301`) prevents raw secrets from crossing `Wire` or serialized state boundaries.
3. **Fair scheduling:** Bundle/Exec-Fair Deficit Round Robin (DRR) prevents a hot tenant or misbehaving legacy bundle from starving Tier A/B slots.

**Honest trade-off:** Dynamic Workers provide V8 isolate isolation, not hardware microVM boundaries. If you need to execute hostile native binaries or arbitrary untrusted Python/C code, route to the `container` tier (OCI / Cloudflare Containers) and accept container cold-start and memory overhead.

## 7. In-DO vector search? Does brute-force JS embedding search fall over at real scale?

Yes, for a million-document global corpus, brute force inside a DO is the wrong tool, and Premier does not pretend otherwise. Premier uses a deliberate two-tier split:

- **Tier 1 (in-Cell):** Per-tenant `FTS5` + streaming keyset-paginated (`WHERE doc_id > ? ORDER BY doc_id ASC LIMIT 512`, `< 1.5 MiB` working set) asymmetric `Int8 x F32` cosine scan, benchmarked at **~6 ms p50 for 10,000 x 768-d vectors in real V8**, capped at `chunks x dims <= 20,000,000` (for example `25,000 @ 768-d` or `12,500 @ 1536-d`, `PREMIER_E519`) for zero-network-hop workspace and agent RAG.
- **Tier 2 (external):** Workloads exceeding per-Cell scale offload to Cloudflare Vectorize with monotonic `search_epoch` fencing to prevent post-PITR ghost vectors.

**Honest trade-off:** Tier-1 scan scales linearly `O(N x D)` against DO CPU time. Once a tenant outgrows `chunks x dims > 20,000,000` or requires shared cross-tenant search, you leave local SQLite consistency behind and accept Tier-2 Vectorize's eventual consistency.

## 8. Is `premier serve` real Cloudflare exit insurance, or a README checkbox?

Both the local loop and self-hosting run on the same open-source `workerd` runtime: local tests run in `< 20 ms` on in-memory `node:sqlite`, `cf deploy` targets Cloudflare, and `premier serve` targets Kubernetes (`workerd` + `celld`) using S3 `If-Match` CAS leases for single-writer Cell fencing and a `< 5s` 3-step `preStop` Blue/Green handoff. Crucially, `celld` is not in the initial `v0.1` slice; it ships in Stages 2 to 4.

**Honest trade-off:** On Day 1, Premier is Cloudflare-first. Even once `celld` ships, self-hosting shifts S3 CAS lease latency, regional routing, and Kubernetes failover operations onto your team and will not match Cloudflare's global anycast DO placement automatically.

## 9. How does Premier stop runaway AI agent loops from burning $5,000 overnight, and handle GDPR without corrupting durable state?

Agent spend is enforced inside the Cell via a **2-phase atomic Reserve-to-Settle ledger denominated in integer `usd_nanos` (`10^-9 USD`)**, capping budget *before* external LLM calls fire, paired with `O(1)` `continueAsNew` for unbounded agent lifetimes. If an isolate crashes after reserving budget and dispatching an external LLM call before settlement, the reservation remains locked in `AMBIGUOUS_ESTIMATE` (never prematurely refunded), preventing crash-loop budget bypasses.

For compliance:
- Jurisdictions (`eu`, `fedramp`) fail closed (`503`), never silently falling back to global infrastructure.
- 30-day PITR restores into a `RESTORED_PAUSED` quarantine (preserving `AMBIGUOUS_ESTIMATE` rows and quarantining outbox rows) so restored snapshots never double-fire external side effects.
- GDPR Art. 17 deletion destroys the tenant's revocable salt in `< 2s` (cryptographic erasure), finishes physical purge in `< 60s`, and emits an Ed25519-signed zero-PII erasure certificate.

**Honest trade-off:** Pre-call Reserve-to-Settle requires conservative max-token ceilings, which can temporarily over-reserve budget during high-concurrency parallel tool calls until settlement completes. Full `fedramp` and PITR/GDPR automation ship in Stages 2 to 4, not `v0.1`.

## 10. Isn't this too big in scope for a v0.1 release?

It would be if we tried to ship all 30 ADRs at once. We do not. The `v0.1` release is strictly fenced to the minimal vertical slice: **9 Cargo crates, 4 core primitives, a 60-second starter, and conformance milestones `VS-01` through `VS-10`**. FTS5/RAG, self-hosted `celld`, MCP v2, and FedRAMP are staged after the compiler, replay-free runtime, and `types.lock` evolution engine prove themselves in production.

**Honest trade-off:** If you need production self-hosted `celld`, FedRAMP, or built-in RAG today in `v0.1`, wait for Stages 2 to 4. Judge `v0.1` strictly on the core durable TypeScript compiler, runtime, and developer experience.
