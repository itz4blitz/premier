# ADR-0009: Tiered Dynamic Worker Multiplexer, Version-Sharded Offload, ML-DSA-65 Manifests & `premier versions` CLI

> **Implemented for SQLite inventories and host-supplied loaders.** The runtime tracks bundle references, fences draining builds and verifies signed archives before bounded Worker loading. The [versions CLI](../../packages/cli/test/versions.test.ts) manages one or more SQLite cells. Hosts supply regional archives, loaders and overflow executors. [Multi-cell retirement and reconciliation](../../packages/cli/test/version-fleet.test.ts) · [Version inventory and loader](../../packages/runtime/test/versions.test.ts)

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Runtime, Security & Versioning Architecture
- **Depends On:** [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context

Class C pinned workflows (`pinVersion`) and untrusted JS/Wasm AI-agent tools execute inside Cloudflare **Dynamic Workers (`env.LOADER`)**. Verified Dec 2026 platform constraints and security threat modeling expose four mandatory design requirements:
1. **Concurrency Ceiling & Slot-Starvation DoS:** Cloudflare caps DOs at **10 distinct Dynamic Workers concurrently in-flight** (4 per standard Worker). A naive flat 8-slot pool can be starved if an attacker wakes 8 legacy pinned versions on a shared DO.
2. **Uniqueness & Compile Billing:** Startup CPU is billed + **$0.002 / unique Dynamic Worker / day** above 1,000/day - cache keys MUST strictly be immutable content hashes (`bundleHash`), NEVER `executionId` or `doId`.
3. **Manifest Tampering & Egress Deadlock:** Verifying only `SHA256(.mjs)` leaves `.manifest.json` vulnerable to R2 tampering (`requiredRepoMethods` escalation); conversely, setting raw `globalOutbound: null` breaks legitimate `ctx.step` external HTTP calls inside pinned V1 workflows!
4. **Synchronous Phase 3 vs. Async Isolate Boundary:** Dynamic Workers cannot participate directly inside the Host DO's synchronous `transactionSync`, and `_premier_version_counts` must not incur SQLite writes on every frame transition.

---

## 2. Decisions

### 2.1 Tiered Slot Architecture + Version-Sharded Stateless Executor Offload

Because durable functions NEVER touch `ctx.storage.sql` directly, the state-owning DO **never has to risk slot exhaustion or untrusted OOMs**:

| Tier | Slot Budget (Inside Owning DO) | Assigned Workloads | Eviction / Starvation Guarantee |
| :--- | :--- | :--- | :--- |
| **Tier A - Reserved Hot Slots** | **Slots 0-1 (2 slots)** | `currentBundleHash` (runs natively = 0 slots!) + active canary `N-1` | **NEVER evictable** by legacy versions; 100% guaranteed capacity for current traffic |
| **Tier B - LRU-Evicting Local Legacy Pool (v4)** | **Slots 2-5 (max 4 slots)** | Recent & regulated Class C pinned versions (`N-2`..`N-k`), max concurrency `2` per bundle, **LRU-evicting cache** backed by regional `ML-DSA-65`-verified R2 (`PREMIER_BUNDLES[_EU|_FEDRAMP]`) | Strictly capped at `<= 6` total slots inside DO (**4-slot permanent headroom** below CF's 10-DW cap!). Combined with `bundle_hash`-first DRR batching, **eliminates the `eu`/`fedramp` 7-version deadlock**: regulated Cells scale to arbitrary legacy versions without ever touching global Tier C! |
| **Tier C - Split Stateless Executor Offload (v4)** | **0 slots on Owning DO!** | Overflow cold global legacy versions (`>= N-6`) route to **`PREMIER_LEGACY_EXECUTOR`** (trusted signed bundles; **no broad direct secret bindings**: invokes a narrow, audited Cell/Gateway secret-broker RPC!); **ALL untrusted JS/Wasm AI-agent Dynamic Workers & MCP Code Mode** route strictly to **`PREMIER_UNTRUSTED_EXECUTOR`** (**zero `env` secrets**, `globalOutbound: null` or `PremierOutboundGuard`) | Executes pure workflow slices returning explicit `YieldIntent` deltas (`RUN_STEP`, `MUTATE`, `COMMIT_FRAME`) that the Cell DO validates against per-fiber `fencing_token` inside `transactionSync()`. **Fail-Closed Residency (ADR-0021):** `eu`/`fedramp` Cells NEVER offload to global Tier C unless a jurisdiction-pinned executor binding is configured; otherwise they drain via Tier B's regional LRU cache! |

- **Bundle-Fair Queueing & Pre-Grouping:** Alarm wakes group due fibers by `bundle_hash` via ADR-0015's Bundle-Fair Deficit Round-Robin (DRR), preventing alphabetical `bundle_hash` starvation, with sticky batch reuse (`MAX_CONSECUTIVE_BATCH = 32`) and aged priority (`maxPriority * 10_000 + waitMs`).

### 2.2 Post-Quantum `ML-DSA-65` (NIST FIPS 204) Signed Manifests, Self-Contained Runtime ABI & Host-Mediated Egress

1. **`ML-DSA-65` (NIST FIPS 204) Signature Gate (Before `env.LOADER.get`):**
   - **Post-Quantum Rationale:** Classical asymmetric signature schemes (RSA, ECDSA, and Ed25519) are broken by Shor's algorithm, and pinned legacy manifests can remain live across multi-year drains. Premier avoids RSA and Ed25519 for asymmetric artifacts, pairing `HMAC-SHA256` (128-bit post-quantum security for symmetric auth) with native WebCrypto **`ML-DSA-65` (NIST FIPS 204)** (`alg: "ML-DSA-65"`, JWK `kty: "AKP"`, supported natively in `workerd` via `webcrypto_modern_algorithms` and Node 24+).
   - `env.LOADER.get("premier:v1:" + bundleHash, async () => ...)` loads `bundles/${bundleHash}.mjs` and `bundles/${bundleHash}.manifest.json` from read-only `env.PREMIER_BUNDLES` (with Cache API layer on miss).
   - Host verifies against **deploy-pinned `ML-DSA-65` public key(s)** embedded in code/config (NEVER fetched from R2):
     1. `crypto.subtle.verify({ name: "ML-DSA-65" }, pinnedPubKey, manifest.sig, canonicalCBOR(manifest))` (algorithm-agile envelope verifying `manifest.alg === "ML-DSA-65"`)
     2. `SHA256(mjsBytes) === manifest.codeSha256 === bundleHash`
     3. `manifest.abiVersion === 1` (self-contained `@premierdev/runtime` + local 4-layer `$premierFrame` guard bundled inside the archived `.mjs`!).
2. **Host-Mediated `PremierOutboundGuard` (Replaces Raw `globalOutbound: null`):**
   - Pinned legacy Dynamic Workers set `globalOutbound: this.ctx.exports.PremierOutboundGuard({ props: { tenantId, doId, executionId, bundleHash, traceMode, allowedHosts } })` (while untrusted AI workers default to `globalOutbound: null` unless explicitly allowlisted).
   - `PremierOutboundGuard` blocks all ambient `fetch()` outside an active `StepBarrier` token, enforces SSRF/allowlist rules (ADR-0013), and feeds `CapabilityInterceptor` for v1.5 `premier replay` (ADR-0011).
3. **Immutable Host-Side `ctx.props`, Per-Fiber `fencingToken`, Tenant-Injected Repo Calls & Co-Transactional Intents:**
   - Sensitive execution context (`{ tenantId, doId, executionId, fiberId, fencingToken, allowedRepoMethods, maxBridgeCalls: 128, maxBytes }`) lives strictly in host-side `ctx.props` (unreachable by the Dynamic Worker). **`fencingToken` is scoped per fiber (`_premier_fibers.fencing_token`, ADR-0010)** so concurrent sibling fibers under `Promise.all` never clobber each other's `MUTATE` intents!
   - Read-only Repository queries execute via single-turn `LocalRepoCapability` (`RpcTarget`, auto-disposed) with **host-injected `tenantId`**.
   - Co-transactional Repository mutations return as serializable `MUTATE { label, repo, method, args }` `FrameEffect`s (ADR-0014) executed **synchronously** by the Host DO inside Phase 3 `transactionSync`: zero async-inside-`transactionSync` deadlock!
   - Exceeding per-turn bridge call/byte/wall caps or crashing 3 consecutive times marks the execution `QUARANTINED` (stopping infinite retry storms).

### 2.3 Durable `0→1` / `1→0` Version-Presence Transitions & `premier versions` CLI (v3)

Use the same complete cell list throughout a retirement. Each `--db` names one existing SQLite cell accessible to the operator. The CLI cannot discover omitted hosts or infer their state. A remote host can run these commands where its databases are mounted.

```sh
premier versions ls --db west.sqlite --db east.sqlite --json
premier versions reconcile --db west.sqlite --db east.sqlite --timeout-ms 5000
premier versions drain "$HASH" --db west.sqlite --db east.sqlite
premier versions inspect "$HASH" --db west.sqlite --db east.sqlite --json
premier versions prune "$HASH" --db west.sqlite --db east.sqlite
```

Listing and inspection are read-only. JSON reports include per-cell presence and sequence numbers, aggregate references, incomplete or mixed states and the latest retirement deadline. Reconciliation restores tracking against current references and queues corrected edges for cells with reporting configured. It does not dispatch the outbox. A drain fences every selected cell, including cells where that version had never run.

Mutations acquire SQLite locks in canonical path order and validate all selected cells before the first commit. A missing, timed-out or paused cell aborts the change. SQLite files have independent journals. If a commit fails after another cell committed, reconcile the full set and repeat the operation. Do not use a successful local prune as proof that unlisted cells have retired.

- **Crash- & 7-Day-Hibernation-Proof Version Accounting (Zero Per-Step SQLite Writes, v5):** RAM-only version counts break `draining → retired` if a Cell sleeps for 7 days and gets evicted from RAM before reporting! Instead, Premier tracks live bundle references lazily in DO RAM initialized from SQLite across **`_premier_fibers UNION _premier_compensations UNION _premier_outbox`** (plus **`UNION _premier_schedules WHERE bundle_hash IS NOT NULL`** for any version-pinned deferred/debounce/throttle rows; recurring `premier.schedule` crons always dispatch on Tier A latest!), and writes a monotonic `(cell_id, bundle_hash, present: 0 | 1, seq)` record into `_premier_outbox` **ONLY on `0 → 1` and `1 → 0` transitions** inside the same `transactionSync`!
  - Cost: **0 extra SQLite writes** during normal execution; **100% durable** across DO evictions, crashes, and multi-week hibernations!
- **CLI:** `premier versions ls | inspect <hash> | migrate <from> <to> --lens <id> | drain <hash> | prune <hash>` (enforcing ADR-0008's two-step `draining` → grace window → `retired` protocol before unlocking DB contractions).
