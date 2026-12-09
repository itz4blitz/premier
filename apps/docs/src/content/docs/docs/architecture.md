---
title: Architecture
description: How Premier compiles TypeScript across 4 tiers, executes 3-phase Durable Object SQLite turns, and evolves live workflows with types.lock.
---

Premier compiles one standard TypeScript codebase (zero directives, zero decorators) across four execution tiers using a Rust toolchain (`Oxc 0.160`, `sqlparser 0.64`, `Rolldown`) and a replay-free TypeScript actor runtime backed by Cloudflare Durable Object SQLite.

## 1. 4-Tier Compilation Pipeline

```text
TypeScript -> Oxc (SymbolId AST) -> TypeOracle + Effect/SQL Analyzer -> types.lock
                                                 |
                                                 v
                  CFG Lowerer (switch $f.$pc + liveness) -> Rolldown
                                |          |          |           |
                             client     worker      cell      container
```

- **Type-directed boundaries:** `TypeOracle` classifies `Storable`, `Wire`, `Secret<T>`, and `SecretRef` statically; secrets and server closures cannot enter `client` (`<= 15 kB` gzip).
- **Static SQLite guard:** `sqlparser 0.64` validates embedded queries against an explicit allowlist, blocking `_premier_*`, `__cf_*`, `sqlite_*`, `PRAGMA`, `pragma_*` TVFs, and stacked statements (`PREMIER_E506`).
- **Replay-free CFG lowering:** Durable `async` functions lower into flat `switch ($f.$pc)` state machines keyed by Oxc `SymbolId`, verified by `verify_ir` with backward liveness deleting dead slots before serialization.
- **Single-primitive storage:** Every Cell uses only its embedded SQLite tables (zero Cloudflare KV, zero Queues), eliminating cross-store consistency glue.

## 2. 3-Phase Co-Transactional Turn

```text
Client / Alarm -> Edge Worker (Auth & Routing) -> Cell DO (SQLite)
  Cold boot: ctx.storage.kv.get("_premier:schema_watermark")
  Phase 1 (transactionSync): verify fencing_token, hydrate CDE frame, reserve usd_nanos
  Phase 2 (async, NO tx):    external I/O, Stripe, LLM call, or container job
  Phase 3 (transactionSync): commit CDE state, settle usd_nanos, advance $pc, setAlarm()
  -> Yield to $0 idle hibernation
```

- **Cold boot:** Synchronous `ctx.storage.kv.get("_premier:schema_watermark")` verifies schema readiness without unsupported `PRAGMA user_version`.
- **SQLite layout:** Core tables track executions, fibers, stack frames, compensations, joins, steps, events, outbox/inbox, and blob refs; subsystem tables track channels, generations, AI ledger, schedules, and GCRA limiters.
- **Deterministic codec (`@premier/cde`, `<= 4 KiB` gzip):** Canonical RFC 8949 section 4.2 CBOR (`PC\x01`) with explicit `DecodeProfile` (`WIRE_EXTERNAL`, `WIRE_SANDBOX`, `STORAGE_LOCAL`) and semantic tags (`28/29` cycles, `40960` Set, `40962` RegisteredError, `40964` SealedRef, `40965` SecretRef, `40966` R2Spillover, `40967` DurableFnRef, `40968` URL).
- **Same-turn alarm multiplexing:** `SingleAlarmMultiplexer` schedules sleeps, retries, and V8-ICU `h23` cron timers over Cloudflare's single DO alarm slot and re-arms in `finally` after every commit.

## 3. Concurrency, Sagas, and Continuity

- **Structured fiber tree:** `ctx.all`, `ctx.race`, and `ctx.map` spawn deterministic child fibers; see [Durable Workflows](/docs/workflows).
- **Promoted LIFO sagas:** Completed child compensations promote to their parent in deterministic `branchIdx` order; cancellation uses `CompRecord { t: 4 }` to bypass user `catch {}` blocks while draining `finally` and LIFO compensations. See [Sagas & Rollback](/docs/sagas).
- **O(1) continuity:** `ctx.continueAsNew(nextInput)` rolls infinite-horizon actors into a fresh generation without bulk-updating historical event rows.

## 4. Deploy Evolution (`types.lock`)

At deploy time, `premier_lock` diffs the candidate build's STIR (Semantic Type IR) graph and suspension labels against the committed `types.lock`:

| Class | Meaning | Runtime Behavior |
| :--- | :--- | :--- |
| **Class A** | Bisimilar types and labels | Hot-swaps in place on running Cells. |
| **Class B** | State shape changed | Runs a pure `premier.upgrade` forward lens inside Phase 1 `transactionSync` (`PREMIER_E402` if missing). |
| **Class C** | Breaking CFG or label change | Keeps in-flight executions pinned to their Ed25519-signed bundle in Tiered Dynamic Workers until completion or `continueAsNew` (`PREMIER_E403` if unacknowledged). |

Tiered Dynamic Workers cap isolate slots (Tier A: hot current + canary; Tier B: bounded regional LRU; Tier C: hard split between signed legacy bundles and zero-secret untrusted sandboxes).

## 5. Scope: Shipped v0.1 vs. Post-v0.1 Roadmap

- **Shipped in `v0.1`:** 9 Rust compiler crates, replay-free runtime, promoted LIFO sagas, `@premier/cde`, `@premier/client`, `@premier/ai` `usd_nanos` ledger, V8-ICU cron, GCRA rate limiting, Hibernatable WebSockets, `SingleAlarmMultiplexer`, `< 20 ms` `node:sqlite` + `verifyCrashSafety` testing, and `cf 1.0` deployment.
- **Post-v0.1 roadmap (designed and conformance-verified in repo ADRs):** `napi-rs` native Rust bridge + live `tsgo` TypeOracle daemon, self-hosted Kubernetes `celld` daemon (S3 `If-Match` CAS leases), R2 spillover streaming daemon, zero-DO-buffering `premier.upload`, in-Cell FTS5 + Int8 vector RAG, MCP Code Mode v2, and automated `eu`/`fedramp` PITR + `< 2s` GDPR key shredding.
