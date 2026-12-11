# ADR-0021: Jurisdictional Residency (`eu`/`fedramp`), Smart Placement, Saga Compensation & Cold-Start Memory Budgets

> **Status: design document, partly implemented.** In the code: LIFO sagas (`ctx.onRollback`, `ctx.step({ compensate, compensateOnAmbiguousTimeout })`, `ctx.continueAsNew(..., { commitCompensations })`, `_premier_compensations`), wired `IsolateMemoryLeaseTable` (8 MiB/DO, 32 MiB/isolate), inline `deflate-raw` + encrypted jurisdictional R2 spillover, fail-closed `jurisdiction` enforcement across runtime (`startExecution` & resume), `resolveJurisdictionalBucket` (`PREMIER_BLOBS_EU`/`PREMIER_BLOBS_FEDRAMP`, zero global fallback), Worker routing (`resolveJurisdiction`), `SealedRef` jurisdiction AAD pinning, and `placement: { mode: "off" }` multi-jurisdiction config synthesis. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** `celld` and `premier serve`; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor`; `ctx.saga` scoped promotion; the framework adapter packages; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Runtime, Compliance & GTM Architecture
- **Depends On:** [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md)

---

## 1. Context

An architectural design review surfaced four critical production gaps across earlier ADRs:
1. **Shared 128 MiB DO Isolate Memory Trap:** Multiple DO instances of the same class in one colo share ONE 128 MiB V8 isolate - a 32 MiB per-DO Alarm Pump budget lets 4 co-located DOs OOM-kill the entire isolate and drop every co-located Cell's WebSockets.
2. **Jurisdictional Residency (`eu`, `fedramp`) & Smart Placement Breaks:** Unpinned `SealedRef`s throw on `.jurisdiction()` namespaces; spilling an EU/FedRAMP Cell to a global R2 bucket or offloading to a global Stateless Executor violates GDPR/FedRAMP; enabling Smart Placement on a multi-region Ingress Worker adds 80-150 ms cross-Atlantic RTT.
3. **Saga Compensation Ergonomics:** Classic `const rollbacks: (() => Promise<void>)[] = []` is illegal in Premier (closures are non-`Storable`!) and `try/catch` breaks under parent Nursery `CANCEL` (which bypasses `catch`).
4. **Client Bundle Bloat & 15-Month Cathedral Risk:** Pulling `@premierdev/cde` into `@premierdev/client` balloons browser payloads; staying stealth for 15 months risks missing the 2027 durable AI agent wave.

---

## 2. Decisions

### 2.1 Shared-Isolate Memory Budget & Client Bundle Ceilings (CI-Enforced)

1. **DO Shared-Isolate Alarm Pump Budget (v4 - Amends ADR-0015):**
   - Lower per-DO Alarm Pump heap cap from `32 MiB` → **`8 MiB`** (counting `decompressedBytes * 2` decoded JS heap) AND enforce an **isolate-scoped Idempotent Lease Table (`<= 32 MiB`, 30s TTL, auto-evicting stale `doId` leases + `FinalizationRegistry` backup)** across all co-located DOs in the same V8 isolate - immune to `ctx.abort()` lease leaks!
   - All SQLite scans MUST cursor-paginate (`LIMIT 50`, never unbounded `.toArray()`).
   - Cap in-DO streaming `CdeDecodeLimits.maxDecompressedBytes = 4 MiB` (defeating inflate zip-bombs inside 128 MiB RAM) and WS hibernation attachments at Premier's `<= 2 KiB` density budget (well below Cloudflare's `16 KiB` platform hard ceiling).
   - Cold-boot latency target: **~2-6 ms** on already-migrated DO wakes (1 sync `ctx.storage.kv.get("_premier:schema_watermark")`, zero `blockConcurrencyWhile`, ADR-0017).
2. **Client Bundle CI Gates (Amends ADR-0012 & ADR-0016):**
   - `@premierdev/client` (HTTP Batch + WS `channel`/`stream` + typed proxies): **≤ 15 kB min+gzip** (zero CBOR/deflate by default; relies on `capnweb` native JSON wire format; optional `@premierdev/cde/lite` ≤ 3 kB using browser-native `CompressionStream` only when opting into binary `channel` frames).
   - `@premierdev/react` / `@premierdev/tanstack` / `@premierdev/astro`: **≤ 4 kB min+gzip** (peer deps only).

### 2.2 Jurisdictional Data Residency (`eu`, `fedramp`) & Smart Placement Policy

1. **Jurisdiction-Pinned `SealedRef<T>` (Amends ADR-0013):**
   - Encode `{ cellClass, doIdHex, jurisdiction: null | "eu" | "fedramp", tenantId }` inside AEAD/HMAC-protected `SealedRef<T>`.
   - Edge router resolves via `jurisdiction ? ns.jurisdiction(jurisdiction).idFromString(doIdHex) : ns.idFromString(doIdHex)`.
   - Expose declarative `premier.cell({ jurisdiction?: "eu" | "fedramp" })` and per-call `OrgCell.forTenant(auth, id, { jurisdiction: "eu" })`.
2. **Fail-Closed Jurisdictional R2 Buckets & Decoupled Immutable `blob_id` Scoping (v4 - Amends ADR-0007):**
   - Scope EVERY R2 spillover upload to a **unique never-reused `blob_id` (UUIDv7)** under `${jurisdiction ?? "global"}/${cellIdHex}/${blob_id}` (with intra-Cell content dedup indexed via `content_hmac` in `_premier_blob_refs`'s monotonic `PENDING → ACTIVE → DELETING` table!), per-blob HKDF subkey `K_blob`, fresh random 96-bit AES-256-GCM nonce, and **immutable `AAD = (jurisdiction, cellIdHex, blob_id, cde_format_version=0x01, kid)`**: eliminating cross-Cell GC loss, ABA delete races, GCM nonce bounds, and schema-migration decryption breaks!
   - Select `PREMIER_BLOBS_EU` or `PREMIER_BLOBS_FEDRAMP` dynamically from `this.ctx.id.jurisdiction`; **fail-closed** (`PREMIER_E_JURISDICTION_BUCKET_MISSING`) if a jurisdictional Cell attempts spillover without its matching jurisdictional R2 bucket.
3. **Fail-Closed Jurisdictional Offload, Regional Tier B LRU & Split Executors (v4 - Amends ADR-0009 & ADR-0013):**
   - Split Stateless Executor Offload into TWO distinct Worker bindings: **`PREMIER_LEGACY_EXECUTOR`** (trusted signed bundles invoking a narrow audited secret-broker RPC - zero broad env secrets!) and **`PREMIER_UNTRUSTED_EXECUTOR`** (**zero `env` secrets**, `globalOutbound: null` or `PremierOutboundGuard`, also hosting MCP Code Mode!).
   - Jurisdictional Cells (`eu`/`fedramp`) **fail-closed** on global Stateless Executor offload unless an explicit jurisdiction-pinned executor binding is configured; Tier B (`slots 2-5`) runs as an **LRU-evicting cache** backed by regional `PREMIER_BUNDLES_EU`/`FEDRAMP` so regulated Cells never deadlock past 6 active legacy versions!
4. **Smart Placement Anti-Pattern Prevention & FedRAMP Ingress Boundary (v4 - Amends ADR-0015 & ADR-0019):**
   - Mandate `placement: { mode: "off" }` on Premier's Edge Ingress Worker for multi-jurisdiction apps (keeps Ingress at the user's nearest PoP → 1 direct hop to the jurisdictional Cell, avoiding 80-150 ms cross-Atlantic Smart Placement detours). Use `locationHint` only for non-jurisdictional latency optimization.
   - **Explicit Boundary Note:** `placement: { mode: "off" }` enforces **compute and storage residency at the Cell DO + R2 tier**; full FedRAMP *ingress* residency additionally requires Cloudflare Regional Services / FedRAMP Customer Metadata Boundary at the zone/route layer + zero-PII ingress logging.

### 2.3 Compiler-Native Saga Compensation (`ctx.step({ run, compensate })`, `ctx.onRollback` & `ctx.saga`)

Solves both the non-`Storable` closure ban (ADR-0004) and `CANCEL` bypassing `catch` (ADR-0014), AND prevents child-return / parallel-branch compensation leaks:

```ts
const flight = await ctx.step("book-flight", {
  run: ({ idempotencyKey }) => bookFlight(req, idempotencyKey),
  // Compiler lifts `compensate` to a pinned DurableFnRef (Tag 40967) + Storable payload!
  compensate: (res, { idempotencyKey }) => cancelFlight(res.bookingId, idempotencyKey),
  compensateOnAmbiguousTimeout: true, // Optional: compensates even if step timed out ambiguously
});
// Explicit imperative registration or scoped sub-saga:
ctx.onRollback("release-inventory", releaseInventoryFn, { holdId: hold.id });
await ctx.saga("payment-leg", async () => { /* unhandled throw unwinds ONLY this scope LIFO before propagating */ });
```

- **Exact v5 Execution-Scoped Semantics (Core Table #13 `_premier_compensations`, ADR-0010):**
  - Compensations persist in dedicated **`_premier_compensations`** (`WITHOUT ROWID`, keyed by `(execution_id, generation, seq)` with `promoted_seq`, `blob_ids_json`, durable status `REGISTERED → RUNNING → SUCCEEDED | DLQ`, and deterministic `idempotency_key = HMAC(k_idempotency, exec_id || gen || seq)`).
  - **Spillover Blob Refcounting (v5):** `args_blob` spillover IDs are recorded in `blob_ids_json` and atomically increment `_premier_blob_refs.ref_count` on insert, remain unchanged on child→parent promotion, and atomically decrement on compensation execution/deletion, `commitCompensations: true`, and Gen `g` P2 chunked reaping (preventing both `BlobNotFoundError` during rollback and R2 blob leaks!).
  - **Structured Promotion, `ctx.all` Join Barrier & `ctx.retry` Sub-Saga (v5):**
    - `ctx.saga(name, fn, opts?)` defaults to **`{ onSuccess: "promote" }`** (explicit opt-in `"commit"` ONLY when collapsing into a coarse outer compensation, so `ctx.all([legA, legB])` never orphans `legA`'s side effects if `legB` fails!).
    - On normal return of a child `premier.durable.fn` frame OR normal completion of a `ctx.all`/`ctx.map`/`ctx.race` branch, its `REGISTERED` compensations atomically promote to the parent frame/fiber (`scope_frame_id = parent_frame_id`, deterministic `promoted_seq`) preserving reverse-chronological LIFO unwind!
    - **`ctx.all` Join Barrier:** If branch B fails while branch A is still in-flight (with registered compensation `A1`), `ctx.all` enforces a strict structured-concurrency join barrier so cancelled branch A finishes unwinding `A1` *before* parent rejection unwinds outer compensations.
    - **Block-Level `ctx.retry` Scope:** Each attempt of a block-level `ctx.retry` runs in an implicit sub-saga - unwinding a failed attempt's compensations before starting the next attempt, and promoting only the winning attempt's compensations on success.
  - **Fail-Fast `continueAsNew` Guard (v5):** Discarded only when the owning root execution completes normally (or explicit `ctx.continueAsNew(..., { commitCompensations: true })`). Without `commitCompensations: true`, `continueAsNew` fails fast with `PendingCompensationsError` **before** emitting `CompRecord { t: 5 }` (and rejects any `ctx.compensate()` inside `t: 5` `finally` unwind with `IllegalStateError`, re-asserting zero pending rows in Phase 2 CAS).
  - Executed durably in strict reverse `(promoted_seq, seq)` LIFO order on **both** unhandled exceptions AND parent Nursery `CANCEL` (alongside `finally` blocks). Permanent compensation failures transition to `DLQ` without aborting earlier compensations, surfacing an `AggregateCompensationError`.

### 2.4 4-Stage Public Launch & Open-Source Strategy (Defeating the 15-Month Cathedral Trap)

- **Strict Permissive Licensing (Amends ADR-0012):** 100% **MIT / Apache-2.0** across all 8 Rust crates and 8 TS packages (explicitly forbidding BSL/SSPL). Ship `premier inspect <file>` so developers can read the clean generated JS & SQLite DDL anytime.
- **Hard 60-Second Release Gate:** `npx create-premier` → `<20 ms` Vitest test → live Cloudflare Workers deploy in `<= 60 seconds`.
- **4-Stage Public Wedge Launches:**
  - **M3 (`v0.1`: Initial Public Milestone):** Durable Cells + `ctx.step`/`sleep`/`waitEvent`/`compensate` + `capnweb` HTTP Batch + `<20 ms` `@premierdev/testing` + `@premierdev/ai`: durable AI agents and human-in-the-loop workflows in plain TypeScript with `$0` idle cost.
  - **M6 (`v0.3`: Full-Stack Ecosystem):** Hibernatable `channel` + `@premierdev/react` + `@premierdev/tanstack` + **`@premierdev/astro`** (direct strategic bridge into Cloudflare's Astro ecosystem!) + `@premierdev/hono` + `premier.mcp`.
  - **M10 (`v0.6`: Enterprise Evolution Moat):** Zero-downtime `types.lock` upgrades (`premier.upgrade`), Tiered Dynamic Worker Multiplexer, Expand-and-Contract DB gates, and `premier.container`.
  - **M15 (`v1.0` GA + `v1.5` Replay):** Self-hosted `premier serve` (`workerd`+`celld`), EU/FedRAMP jurisdictions, OTel/DLQ, and `premier replay --live-fork`.
