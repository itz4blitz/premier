---
title: Architecture
description: How Premier compiles standard TypeScript across 4 execution tiers, executes 3-phase Durable Object SQLite turns, and evolves live workflows with types.lock.
---

Premier is an MIT / Apache-2.0 distributed compiler and actor runtime written in **Rust** (`Oxc 0.160.x`, `Rolldown`, `TypeOracle`, `sqlparser 0.64.0`) and **TypeScript**. You write one standard TypeScript codebase with zero framework directives (`"use server"`, `"use client"`) and zero runtime decorators. Premier statically compiles it across four execution tiers: Browser (`client`), Edge (`worker`), Stateful Durable Actor (`cell`), and Heavy Compute (`container`).

The same compiled artifacts run locally (`premier dev`), on Cloudflare Workers + Durable Objects (SQLite) + R2 + Containers (`cf deploy`), or on self-hosted Kubernetes running `workerd` + `celld` (`premier serve`).

| Dimension | Premier Architecture |
| :--- | :--- |
| **Compiler Toolchain** | Rust: `Oxc 0.160.x` + `TypeOracle` (`tsrs_api`/`tsgo`) + Effect/Kind Analyzer + `sqlparser 0.64.0` + CFG Lowerer + `Rolldown` |
| **Client Footprint** | `@premier/client <= 15 kB` min+gzip (native HTTP Batch RPC); framework adapters `<= 4 kB` |
| **Cell Storage Engine** | **21 DO SQLite tables** (13 Core + 8 Subsystem), **17 partial indexes**, **0 KV**, **0 Queues**, **0 `PRAGMA user_version`** |
| **CBOR Semantic Tags** | `40964 = SealedRef`, `40965 = SecretRef`, `40966 = R2SpilloverPointer`, `40967 = DurableFnRef` |
| **Runtime Parity** | Local `<20 ms` Vitest on `node:sqlite`, Cloudflare (`cf deploy`), self-hosted K8s (`workerd` + `celld`) |

## 1. The 4-Tier Compilation Pipeline

Instead of splitting your app into separate frontend, API, workflow, and worker repositories, you write normal typed TypeScript. Premier's Rust compiler inspects the type graph, effects, and SQL queries at build time, lowers durable functions into replay-free O(1) state machines, and emits four scoped bundles plus a structural lockfile (`types.lock`).

```text
Standard TypeScript (Zero Directives / Zero Decorators)
  |
  v
Oxc 0.160.x (Parse & Semantic SymbolId Graph)
  |
  v
TypeOracle (tsrs_api / tsgo) --> Effect & Kind Analyzer + sqlparser 0.64.0
  |                                   |
  |                                   +--> types.lock (STIR Schema & ABI Lockfile)
  v
CFG Lowerer (Replay-Free switch($f.$pc) State Machines + Dead-Slot Liveness)
  |
  v
Rolldown (4-Tier Graph Bundler)
  +---> client    : Browser bundle (<= 15 kB min+gzip)
  +---> worker    : Stateless Edge ingress, auth, and webhook verification
  +---> cell      : Stateful Durable Object actor (21 SQLite tables, 0 KV / 0 Queues)
  +---> container : Heavy Linux compute (OCI / Cloudflare Containers)
```

**Core compiler guarantees:**

- **Type-directed tier placement:** `TypeOracle` resolves symbol types and value kinds (`Storable`, `Wire`, `Secret<T>`, `SecretRef`) without running `tsc` at runtime. Boundary crossings between tiers are checked statically and lowered into typed Standard Schema v1.1 RPC stubs. Secrets and server-only closures cannot leak into the browser bundle.
- **Compile-time SQL verification:** Embedded repository queries are parsed by `sqlparser 0.64.0` against an explicit statement allowlist (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, `DROP INDEX`) with an AST visitor that blocks `_premier_*`, `__cf_*`, `sqlite_*`, `pragma_*` table-valued functions, `ATTACH`, `VACUUM`, triggers, and stacked statements (`PREMIER_E506`).
- **Replay-free CFG lowering:** Durable `async` functions lower into flat `switch ($f.$pc)` state machines with SymbolId-keyed frame slots, laminar exception tables, and backward liveness analysis that deletes dead slots before persisting. Resuming from a crash or multi-week sleep jumps directly to `$f.$pc` in O(1).
- **Single-primitive state topology:** Every Cell uses only its co-located **21 DO SQLite tables** (0 Cloudflare KV, 0 Cloudflare Queues). Eventual consistency across auxiliary stores is eliminated by construction.

## 2. The 3-Phase Co-Transactional Execution Turn

A Durable Object is single-threaded and billed only while active. Premier structures every Cell invocation as a strict three-phase sandwich: read and reserve state atomically in SQLite, run all network/LLM/container I/O completely outside any SQLite transaction, then atomically commit results and arm the next alarm before hibernating at `$0` idle cost.

```text
Client / Alarm ---> Edge Worker (Default-Deny Auth & Webhook Gate) ---> Cell DO
                                                                           |
  Cold Boot: ctx.storage.kv.get("_premier:schema_watermark")               |
                                                                           v
  +------------------------------------------------------------------------+
  | Phase 1 (transactionSync): Atomic Ingress & Reserve                    |
  |   Verify fencing_token, hydrate Premier-CDE frame, reserve usd_nanos   |
  +------------------------------------------------------------------------+
                                     |
                                     v
  +------------------------------------------------------------------------+
  | Phase 2 (Async ctx.step, OUTSIDE SQLite transaction):                  |
  |   External HTTP, Stripe, LLM call, container job, or outbound webhook  |
  +------------------------------------------------------------------------+
                                     |
                                     v
  +------------------------------------------------------------------------+
  | Phase 3 (transactionSync): Atomic Commit & Same-Turn Alarm             |
  |   Persist Premier-CDE state, settle usd_nanos, advance $pc, setAlarm() |
  +------------------------------------------------------------------------+
                                     |
                                     v
                         Yield to $0 Idle Hibernation
```

**Core runtime invariants:**

- **Zero-churn cold boot:** On isolate wake, the Cell reads synchronous `ctx.storage.kv.get("_premier:schema_watermark")` (atomic with `transactionSync`, never touching unsupported `PRAGMA user_version`).
- **21-table SQLite layout (13 Core + 8 Subsystem, 17 partial indexes):** Core tables govern executions, fibers, stack frames, compensations, joins, steps, events, outbox/inbox, and R2 blob refs. Subsystem tables govern migrations, channel logs, `continueAsNew` generations, AI ledger accounting, DST-safe schedules, GCRA rate limiters, and webhooks.
- **Typed `Premier-CDE` CBOR codec (`PC\x01`, `<= 4 kB` gzip):** Canonical RFC 8949 section 4.2 CBOR gated by explicit `DecodeProfile` (`WIRE_EXTERNAL`, `WIRE_SANDBOX`, `STORAGE_LOCAL`):
  - **`Tag 40964` (`SealedRef`)**: Jurisdiction-pinned HMAC/AEAD capability token safe to hand to browsers or external uploads.
  - **`Tag 40965` (`SecretRef`)**: Opaque key-name handle (`{ keyName }`). Raw secrets never enter SQLite, checkpoints, logs, or wire payloads.
  - **`Tag 40966` (`R2SpilloverPointer`)**: Transparent pointer to UUIDv7-keyed, per-blob HKDF AES-256-GCM encrypted R2/S3 storage when values exceed `512 KiB` compressed (`4 MiB` raw).
- **`usd_nanos` 2-phase AI ledger:** Model spend is tracked in exact integer nanodollars (`10^-9 USD`). Phase 1 atomically reserves the worst-case ceiling; Phase 3 settles actual usage and releases unused headroom.
- **Same-turn `setAlarm` and V8-ICU cron:** Timers, backoff retries, and recurring schedules commit in Phase 3 paired with same-turn `setAlarm()` and cold-wake `reconcileAlarm()`. Cron evaluation uses V8-ICU `hourCycle: "h23"` across DST spring-forward gaps, fall-back folds, and leap days.

## 3. Structured Concurrency, Promoted Sagas, and O(1) Continuity

Real distributed workflows fan out across multiple APIs and must undo partial side effects when one branch fails. Premier models every workflow as a durable fiber tree (`ctx.all`, `ctx.race`, `ctx.map`) paired with automatic LIFO Saga compensations.

```text
Root Fiber
  |
  +---> ctx.all Join Barrier
          |
          +---> legA (registers undoA) ---> Returns Ok ---> Promotes undoA to Root
          |
          +---> legB (registers undoB) ---> Throws / Fails
                                                |
                                                v
                    Inject CompRecord { t: 4 } (CANCEL)
                                |
                                v
               Skip user catch {} blocks (un-swallowable)
                                |
                                v
        Run finally blocks + drain compensations in strict LIFO order
                     (undoB -> undoA -> rootUndo)
```

- **Promoted LIFO compensations:** Side-effecting steps register durable compensations in `_premier_compensations`. On normal child or branch exit, compensations atomically re-parent to the enclosing scope so a later failure in `legB` still compensates `legA` in strict reverse order after the join barrier.
- **Un-swallowable `CANCEL` (`CompRecord { t: 4 }`):** Cancellation is a dedicated completion record distinct from thrown errors. The CFG state machine skips user `catch {}` blocks when unwinding `t: 4`, ensuring broad `try / catch` blocks cannot swallow cancellation while still running every `finally` block and draining compensations.
- **True O(1) `continueAsNew` (`CompRecord { t: 5 }`):** Infinite-horizon actors (1,000-turn AI agents, subscriptions, digital twins) call `ctx.continueAsNew(nextInput)` to check pending compensations, archive generation `g`, and perform an O(1) `transactionSync` CAS swap with zero bulk `UPDATE` on `_premier_events`.

## 4. Deploy-Safe Evolution and Tiered Dynamic Workers

Deploying new code while thousands of durable workflows are mid-flight is the hardest problem in durable execution. Premier diffs the old and new `types.lock` files using a formal **STIR (Semantic Type IR) Moore-bisimulation diff**:

```text
Previous types.lock + Candidate types.lock
                  |
                  v
       STIR Moore-Bisimulation Diff
          |            |            |
          v            v            v
      Class A      Class B      Class C
    (Bisimilar)  (Migratable)  (Breaking)
         |            |            |
         v            v            v
     Hot-swap    premier.upgrade  Pinned Ed25519 R2 bundle
     in place    forward lens     in Tiered Dynamic Workers
```

- **Class A (Bisimilar):** Internal refactors, new endpoints, or compatible step bodies hot-swap directly onto running Cells with zero migration overhead.
- **Class B (Migratable):** Additive or transformable state changes invoke a compiler-verified pure `premier.upgrade` forward lens inside Phase 1 `transactionSync` on next wake.
- **Class C (Breaking):** Existing instances stay pinned to a deploy-pinned **Ed25519-signed R2 bundle** of their birth version until they complete or call O(1) `continueAsNew`.
- **Bounded isolate footprint and hard security split:** Tier A reserves slots `0-1` (current + canary); Tier B is a regional LRU cache over `PREMIER_BUNDLES[_EU|_FEDRAMP]` in slots `2-5`; Tier C strictly splits `PREMIER_LEGACY_EXECUTOR` (signed historical bundles via narrow secret-broker RPC) from `PREMIER_UNTRUSTED_EXECUTOR` (zero `env` secrets, hosting AI tools and MCP Code Mode).

## 5. Security, Data-Plane Primitives, and Zero-Lock-In Parity

| Primitive / Guarantee | Architectural Mechanism |
| :--- | :--- |
| **Zero-DO-buffering `premier.upload`** | Cell mints a short-lived `SealedRef` (`Tag 40964`) upload grant (`< 2 ms`); client streams directly via presigned PUT to `staging/${upload_id}` (`0 B` DO RAM); commit verifies first 4 KiB magic bytes and runs atomic `CopyObject If-Match` to immutable `uploads/${blob_id}`, returning a compact `UploadHandle`. |
| **SSRF-proof `premier.webhook`** | Zero-DO-wake Edge Worker constant-time HMAC/Ed25519 verification gate + `<= 300s` replay window; outbound Standard Webhooks v1 delivery via AEAD-encrypted `_premier_webhooks` + `_premier_outbox` + `PremierOutboundGuard` blocking RFC 1918, loopback, metadata, and DNS-rebinding TOCTOU. |
| **GDPR Art. 17 crypto-shredding** | Tenant keys derive through a revocable `tenant_salt` in jurisdiction-pinned `TenantKeyRegistry`. Destroying `tenant_salt` achieves cryptographic erasure in `< 2s` and full physical purge + Ed25519 erasure certificate in `< 60s`. |
| **Fail-closed jurisdictions (`eu` / `fedramp`)** | Multi-jurisdiction ingress Workers set `placement: { mode: "off" }`; regional `TenantKeyRegistry` cold-boot RPC fails closed (`503`) on outage; regional R2 buckets and Tier B LRU prevent silent fallback to global infrastructure. |
| **Zero-lock-in parity (`workerd` + `celld`)** | Identical compiled artifacts run locally on `workerd` / `node:sqlite`, on Cloudflare via `cf deploy`, or on self-hosted Kubernetes via `celld` using S3 `If-Match` CAS leases with `< 5s` Blue/Green cutover. |

For detailed term definitions, see the [Glossary](/docs/glossary). For tough engineering trade-offs, see the [FAQ](/docs/faq).
