---
title: FAQ
description: Direct engineering answers and honest trade-offs for production teams evaluating Premier.
---

## 1. Is compiling `async` TypeScript into state machines a leaky abstraction?

Premier does not compile arbitrary dynamic JavaScript. It compiles a statically verified subset and fails fast at build time on anything unsafe (`eval`, `with`, raw `await`, non-deterministic globals, non-`Storable` handles crossing checkpoints). Trade-off: third-party npm packages holding open sockets or non-serializable closures cannot suspend mid-call and must run inside `ctx.step`, `worker`, or `container`.

## 2. Why build a custom Rust compiler instead of using Temporal, Restate, or Cloudflare Workflows?

Event-sourced replay runtimes re-run your function from line 1 on every wake-up, turning determinism rules (`Date.now()`, `Math.random()`, mid-flight code edits) into production runtime hazards. Premier enforces those invariants at compile time via Oxc and lowers workflows into O(1) replay-free `switch ($f.$pc)` state machines with zero framework directives. Trade-off: Premier is TypeScript-first; polyglot Go/Java/Python backends are better served by Temporal or Restate.

## 3. Do multiple SQLite tables inside one Durable Object hit the 10 GB cap or `rowsWritten` billing shock?

All Cell state lives in embedded DO SQLite (zero KV, zero Queues) using partial indexes so hot queries scan only active rows. Rejections in GCRA rate limiting cost `0 rowsWritten`, and large payloads spill to R2 on the post-v0.1 spillover path. Trade-off: a single Cell is still bound by Cloudflare DO's 10 GB SQLite limit and single-isolate write serialization; global hot keys must be explicitly sharded across Cells.

## 4. How do I run cross-tenant SQL `JOIN`s, BI dashboards, or OLAP queries?

You do not run ad-hoc cross-tenant `JOIN`s against live Cells. Premier optimizes for per-tenant isolation and sub-millisecond local reads; global reporting exports asynchronously to Workers Analytics Engine or Parquet/Iceberg on R2. Trade-off: monolithic Postgres (RDS, Neon, Supabase) wins when you need one shared SQL database to point `psql` or Metabase at directly.

## 5. What happens to 50,000 suspended workflows during a breaking deploy?

`types.lock` diffs STIR types and suspension labels into Class A (hot-swap), Class B (`premier.upgrade` forward lens), or Class C (in-flight instances stay pinned to their signed birth bundle until completion or `continueAsNew`). See [Architecture](/docs/architecture#4-deploy-evolution-typeslock). Trade-off: long-lived Class C workflows carry version-tail bundles until they drain or migrate.

## 6. How is blast radius contained when running legacy bundles or untrusted code?

Signed legacy bundles run separately from untrusted/AI code (`PREMIER_LEGACY_EXECUTOR` vs zero-secret `PREMIER_UNTRUSTED_EXECUTOR`), bundles are Ed25519-verified before loading, and compile-time `Secret<T>` taint tracking (`PREMIER_E301`) blocks secret exfiltration. See [Secrets & Security](/docs/security). Trade-off: Dynamic Workers provide V8 isolate isolation, not hardware microVMs; hostile native binaries belong in `container`.

## 7. How does Premier stop runaway AI agent loops from burning thousands overnight?

`@premier/ai` enforces a 2-phase atomic Reserve-to-Settle ledger in integer `usd_nanos` (`10^-9 USD`) inside the Cell before an LLM call fires. Crashed in-flight calls stay locked rather than prematurely refunding budget. See [Channels, Cron & AI](/docs/primitives#ai-budget-ledger-premierai). Trade-off: conservative max-cost ceilings can temporarily over-reserve headroom during high-concurrency tool fan-outs until settlement commits.

## 8. Is self-hosting real Cloudflare exit insurance?

Local tests already run without Cloudflare on `node:sqlite` (`< 20 ms`), and Cloudflare's open-source `workerd` runtime powers the same compiled artifacts. The self-hosted Kubernetes `celld` daemon (S3 `If-Match` CAS leases, `< 5s` Blue/Green cutover) is designed and conformance-tested, and ships after `v0.1`. Trade-off: Day-1 `v0.1` is Cloudflare-first, and self-hosting shifts failover and routing operations onto your team.

## 9. What ships today in `v0.1` vs. later stages?

`v0.1` ships the 9 Rust compiler crates, replay-free runtime, promoted LIFO sagas, `@premier/cde`, `@premier/client`, `@premier/ai`, cron/GCRA, Hibernatable WebSockets, `< 20 ms` `verifyCrashSafety` testing, and `cf 1.0` deployment. Self-hosted `celld`, R2 spillover streaming, in-DO FTS5/RAG, MCP Code Mode v2, and automated `fedramp`/GDPR pipelines are explicitly staged post-v0.1 so the core compiler and runtime stay lean and battle-tested first.
