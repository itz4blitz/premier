# Premier Architecture Overview

> **Architecture proposal.** The current Worker and SQLite path includes compilation, checkpoint storage, upgrades and RPC. The broader placement and hosting model is a proposal. See the [implementation review](IMPLEMENTATION_REVIEW.md) for release limits.

**Premier (`premier.dev`)** is a 100% MIT/Apache-2.0 distributed compiler and actor runtime written in **Rust** (`Oxc 0.162.0`, `Rolldown`, `tsrs_api`/`tsgo`, `sqlparser 0.64.0`) and **TypeScript**. You write one standard TypeScript codebase - with zero framework directives (`"use server"`, `"use client"`) and zero runtime decorators - and Premier statically compiles it across four execution tiers: Browser (`client`), Edge (`worker`), Stateful Durable Actor (`cell`), and Heavy Compute (`container`).

The same compiled artifacts run locally (`premier dev`), on Cloudflare Workers + Durable Objects (SQLite) + R2 + Containers (`premier deploy`), or on self-hosted Kubernetes running `workerd` + `celld` (`premier serve`). This document is a 10-minute visual tour covering both the mental model for engineers new to Premier and the formal invariants across Premier's **31 ADRs (`ADR-0001`-`ADR-0031`)**, **12 design specifications**, and **20-gate conformance suite**.

| Dimension | Premier Architecture (v5) |
| :--- | :--- |
| **Compiler Toolchain** | Rust: `Oxc 0.162.0` + `TypeOracle` (`tsrs_api`/`tsgo`) + Effect/Kind Analyzer + `sqlparser 0.64.0` + CFG Lowerer + `Rolldown` |
| **Client Footprint** | `@premierdev/client <= 15 kB` min+gzip (native `capnweb` JSON); framework adapters `<= 4 kB` (`@premierdev/astro`, `@premierdev/react`, `@premierdev/tanstack`) |
| **Cell Storage Engine** | **21 DO SQLite tables** (13 Core + 8 Subsystem), **17 partial indexes**, **0 KV**, **0 Queues**, **0 `PRAGMA user_version`** |
| **CBOR Semantic Tags** | `Tag 40964 = SealedRef`, `Tag 40965 = SecretRef`, `Tag 40966 = R2SpilloverPointer`, `Tag 40967 = DurableFnRef` |
| **Runtime Parity** | `premier dev` (`workerd` + Vitest `<20 ms`), `premier deploy` (Cloudflare), `premier serve` (K8s `workerd` + `celld`) |

---

## 1. The 4-Tier Single-Codebase Compilation Pipeline

**Mental model:** Instead of splitting your application into separate frontend, API, workflow, and worker repositories - or sprinkling brittle string directives across files - you write normal typed TypeScript. Premier's Rust compiler inspects the type graph, effects, and SQL queries at build time, lowers durable functions into replay-free O(1) state machines, and emits four tightly scoped bundles plus a structural lockfile (`types.lock`).

```mermaid
flowchart LR
    TS["Standard TypeScript (Zero Directives / Zero Decorators)"]

    subgraph Compiler["Rust Compiler Pipeline (MIT / Apache-2.0)"]
        OXC["Oxc 0.162.0 (Parse & Semantic Graph)"]
        TO["TypeOracle (tsrs_api / tsgo)"]
        EFF["Effect & Kind Analyzer + sqlparser 0.64.0"]
        CFG["CFG Lowerer (Replay-Free State Machines)"]
        LOCK["types.lock (STIR Schema & ABI Lockfile)"]
        ROLL["Rolldown (4-Tier Graph Bundler)"]
        OXC --> TO --> EFF --> CFG --> ROLL
        EFF --> LOCK
    end

    subgraph Targets["4 Compiled Execution Tiers"]
        CLI["Browser: client (<=15 kB min+gzip)"]
        WRK["Edge: worker (Stateless Auth & Ingress)"]
        CELL["Stateful Actor: cell (21 DO SQLite Tables, 0 KV / 0 Queues)"]
        CTR["Heavy Compute: container (OCI / CF Containers)"]
    end

    TS --> OXC
    ROLL --> CLI
    ROLL --> WRK
    ROLL --> CELL
    ROLL --> CTR
```

**Architectural invariants:**
- **Type-directed tier placement:** `TypeOracle` (`tsrs_api`/`tsgo`) resolves exact symbol types and value kinds (`Storable`, `Wire`, `Secret<T>`, `SecretRef`) without invoking `tsc` at runtime. Boundary crossings between `client`, `worker`, `cell`, and `container` are checked statically and lowered into typed Standard Schema v1.1 + Cap'n Web stubs; secrets and server-only closures cannot leak into the `<= 15 kB` browser bundle.
- **Compile-time SQL verification:** Embedded Repository queries are parsed and validated by `sqlparser 0.64.0` against the Cell schema during compilation (paired with Drizzle `>=0.44.7`), catching dialect drift, missing `tenant_id` predicates, and Cloudflare 100-column/100-param limits before deploy.
- **Deterministic replay-free CFG lowering:** Durable workflows and long-lived AI agent loops are lowered from standard `async`/`await` control-flow graphs into explicit `switch ($f.$pc)` state machines. Cells resume directly at their persisted `$pc` in O(1) without replaying execution history from step 0.
- **Single-primitive state topology:** Every durable actor (`cell`) relies solely on its co-located **21 DO SQLite tables** (0 Cloudflare KV, 0 Cloudflare Queues). Eventual consistency across auxiliary stores is eliminated by construction.

---

## 2. The 3-Phase Co-Transactional Execution Turn

**Mental model:** A Durable Object is single-threaded and billed only while active. Premier structures every Cell invocation as a strict three-phase sandwich: read and reserve state atomically in SQLite, perform all network/LLM/container I/O completely outside any database transaction, then atomically commit results and arm the next wakeup before hibernating at `$0` idle cost.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client or Alarm
    participant W as Edge Worker
    participant D as Cell DO (SQLite)
    participant X as External I/O or LLM

    C->>W: HTTP / RPC / Webhook / Scheduled Wakeup
    Note over W: Default-Deny Auth or SSRF-Proof Webhook Gate
    W->>D: Authenticated Actor Turn

    Note over D: Cold Boot: ctx.storage.kv.get("_premier:schema_watermark")
    rect rgba(59, 130, 246, 0.12)
        Note over D: Phase 1 - transactionSync (Atomic Ingress & Reserve)
        D->>D: Verify epoch, hydrate fiber state, reserve usd_nanos budget
    end

    Note over D,X: Phase 2 - Async ctx.step (Outside SQLite Transaction)
    D->>X: Non-blocking I/O, LLM call, container, or outbound webhook
    X-->>D: Step output (or R2SpilloverPointer Tag 40966)

    rect rgba(16, 185, 129, 0.12)
        Note over D: Phase 3 - transactionSync (Commit & Same-Turn Alarm)
        D->>D: Persist Premier-CDE state, settle usd_nanos, advance PC, setAlarm()
    end

    D-->>W: Typed response or stream frame
    W-->>C: Response
    Note over D: Yield to $0 Idle Hibernation
```

**Architectural invariants:**
- **Zero-churn cold boot:** On isolate wake, the Cell reads synchronous `ctx.storage.kv.get("_premier:schema_watermark")` (atomic with `transactionSync`, **0 `PRAGMA user_version`** usage). Schema readiness is verified in one microsecond-class lookup without hitting unsupported Cloudflare DO pragmas.
- **21-table SQLite layout (13 Core + 8 Subsystem, 17 partial indexes):** Core tables govern executions, fibers, stack frames, compensations, joins, steps, events, outbox/inbox, and R2 blob refs; Subsystem tables govern migrations, channel logs/watermarks, `continueAsNew` generations, AI ledger accounting, DST-safe schedules, concurrency/GCRA limiters, and webhooks. All 17 secondary indexes are strictly partial so hot scans stay proportional only to active/pending rows.
- **Typed `Premier-CDE` CBOR persistence tags:** Cell payloads are encoded in canonical RFC 8949 §4.2 CBOR (`PC\x01`) gated by explicit `DecodeProfile` (`WIRE_EXTERNAL`, `WIRE_SANDBOX`, `STORAGE_LOCAL`):
  - **`Tag 40964 = SealedRef`**: Jurisdiction-pinned AEAD/HMAC capability token safe to hand to browsers, containers, or external uploads.
  - **`Tag 40965 = SecretRef`**: Opaque key-name handle (`{ keyName }`) - raw secret values NEVER enter SQLite, checkpoints, logs, or wire payloads.
  - **`Tag 40966 = R2SpilloverPointer`**: Transparent pointer to UUIDv7-keyed, per-blob HKDF AES-256-GCM encrypted R2/S3 storage when values exceed `512 KiB` compressed (`4 MiB` raw).
- **`usd_nanos` 2-phase AI ledger:** All model/tool spend is tracked in integer nanodollars (`10^-9 USD`). Phase 1 atomically reserves worst-case ceiling inside `transactionSync`; Phase 3 settles actual usage and releases unused headroom - making parallel overspend mathematically impossible.
- **Same-turn `setAlarm` & V8-verified cron:** Timers, backoff retries, and recurring schedules commit in Phase 3 paired with same-turn `ctx.storage.setAlarm(...)` + cold-wake `reconcileAlarm()`. Cron expressions use V8-ICU-verified `hourCycle: "h23"` anchored two-probe resolution across DST gaps, fall-back duplicates, and 24-hour dateline jumps (`Pacific/Apia`) before hibernating at `$0`.

---

## 3. Structured Concurrency, Promoted LIFO Sagas & O(1) Continuity

**Mental model:** Real distributed workflows fan out across multiple APIs and must undo partial side effects when one branch fails. Premier models every workflow as a durable fiber tree (`ctx.all` / `ctx.race` / `ctx.map`) paired with automatic LIFO saga compensations. When a child finishes cleanly, its compensations promote to its parent; when anything cancels, unwind semantics behave like deterministic RAII across crashes and restarts.

```mermaid
flowchart TD
    ROOT["Root Fiber (Parent Scope)"]
    JOIN["ctx.all Join Barrier"]
    A["Child Fiber: legA (Registers Compensation A)"]
    B["Child Fiber: legB (Registers Compensation B)"]
    PROM["Normal Return: Promote _premier_compensations (blob_ids_json, promoted_seq) to Parent"]
    FAIL["Sibling Failure or Root Cancellation"]
    CANCEL["Inject CANCEL Completion Record: CompRecord { t: 4 }"]
    SKIP["Skip User catch {} Blocks (Cancellation Cannot Be Swallowed)"]
    UNWIND["Execute finally Blocks + Drain Compensations in Strict LIFO Order"]
    GC["Decrement _premier_blob_refs & Finalize Fiber Tree"]

    ROOT --> JOIN
    JOIN --> A
    JOIN --> B
    A -->|"Returns Ok"| PROM
    PROM --> ROOT
    B -->|"Fails / Aborts"| FAIL
    FAIL --> CANCEL
    CANCEL --> SKIP
    SKIP --> UNWIND
    UNWIND --> GC
```

**Architectural invariants:**
- **Promoted LIFO compensations:** Side-effecting steps register durable compensations in `_premier_compensations` (Core Table #13), tracking `blob_ids_json` (refcounted atomically in `_premier_blob_refs`) and `promoted_seq`. `ctx.saga` defaults to `{ onSuccess: "promote" }`: on normal child or branch exit, compensations atomically re-parent to the enclosing scope so a later failure in `legB` still compensates `legA` in strict reverse causal order after the `ctx.all` join barrier.
- **Un-swallowable `CANCEL` (`CompRecord { t: 4 }`):** Cancellation is a dedicated completion record (`CompRecord { t: 4 }`), distinct from thrown errors. The CFG state machine skips user `catch {}` blocks when unwinding `t: 4`, guaranteeing that broad `try { ... } catch {}` handlers cannot swallow cancellation while still executing every `finally` block and draining LIFO compensations.
- **True O(1) `continueAsNew` (`CompRecord { t: 5 }`):** Infinite-horizon actors (1,000-turn AI agents, subscriptions, digital twins) call `ctx.continueAsNew(nextInput)` to fail-fast check pending compensations, archive Gen `g` asynchronously to R2, and perform a strictly O(1) `transactionSync` CAS swap - with zero bulk `UPDATE` on `_premier_events` (`visible_gen <= active_generation`) and incremental P2 background reaping.

---

## 4. Deploy-Safe Evolution & Tiered Dynamic Workers

**Mental model:** Deploying new code when thousands of durable workflows are mid-flight is the hardest problem in durable execution. Premier solves it at deploy time by diffing the old and new `types.lock` files using a formal **STIR (Semantic Type IR) Moore-bisimulation diff**. Safe edits hot-swap instantly; migratable edits run a typed forward lens; breaking edits keep in-flight cells pinned to their cryptographically signed historical bundle until they finish or `continueAsNew`.

```mermaid
flowchart LR
    PREV["Previous types.lock (STIR)"]
    NEXT["Candidate types.lock (STIR)"]
    DIFF["STIR Moore-Bisimulation Diff"]

    A["Class A: Safe (Bisimilar) -> In-Place Hot-Swap"]
    B["Class B: Migratable -> premier.upgrade Forward Lens in transactionSync"]
    C["Class C: Breaking -> Pinned ML-DSA-65-Signed R2 Bundle"]

    subgraph Tiered["Tiered Dynamic Workers (Class C Execution)"]
        TA["Tier A: Hot Slots 0-1 (Current + Canary N-1)"]
        TB["Tier B: Regional LRU Slots 2-5 (Bounded Local Pool)"]
        TC1["Split Tier C: PREMIER_LEGACY_EXECUTOR (Signed Bundles via Secret-Broker RPC)"]
        TC2["Split Tier C: PREMIER_UNTRUSTED_EXECUTOR (Zero-Secret AI & MCP Code Mode)"]
    end

    EXIT["Complete In-Flight Work or O(1) continueAsNew to Latest Version"]

    PREV --> DIFF
    NEXT --> DIFF
    DIFF --> A
    DIFF --> B
    DIFF --> C
    C --> TA
    C --> TB
    C --> TC1
    C --> TC2
    TA --> EXIT
    TB --> EXIT
    TC1 --> EXIT
    TC2 --> EXIT
```

**Architectural invariants:**
- **Three-class evolution lattice:**
  - **Class A (Bisimilar):** Internal refactors, new endpoints, or compatible step bodies hot-swap directly onto running Cells with zero migration overhead.
  - **Class B (Migratable):** Additive or deterministically transformable state changes invoke a compiler-verified pure `premier.upgrade` forward lens inside Phase 1 `transactionSync` on next wake.
  - **Class C (Breaking):** Incompatible CFG/state shapes never corrupt active cells. Existing instances stay pinned to a deploy-pinned **`ML-DSA-65`-signed (FIPS 204) R2 bundle** of their birth version until they drain or invoke O(1) `continueAsNew` onto the latest release.
- **Bounded isolate footprint & hard security split:** Tier A reserves slots `0-1` for current/canary versions; Tier B acts as an LRU-evicting cache over regional `PREMIER_BUNDLES[_EU|_FEDRAMP]` in slots `2-5` (eliminating `eu`/`fedramp` 7-version deadlocks while staying safely under Cloudflare's 10-DW ceiling). Overflow Tier C strictly separates **`PREMIER_LEGACY_EXECUTOR`** (signed historical bundles accessing secrets only via a narrow secret-broker RPC) from **`PREMIER_UNTRUSTED_EXECUTOR`** (zero `env` secrets, hosting AI tools and MCP Code Mode).

---

## 5. Security, Data-Plane Primitives & Zero-Lock-In Parity

**Mental model:** Production failures usually happen at the edges - giant file uploads OOMing an actor, outbound webhooks hitting internal metadata IPs, GDPR erasure requests stalling on orphaned blobs, or cloud lock-in blocking self-hosting. Premier bakes these primitives into the runtime and guarantees identical semantics across local dev, Cloudflare, and self-hosted Kubernetes.

```mermaid
flowchart LR
    ART["Identical Compiled Artifacts (client, worker, cell, container + types.lock)"]

    subgraph Local["Local Development"]
        DEV["premier dev (Local workerd + Stateful HMR + Vitest <20 ms)"]
    end

    subgraph Cloud["Cloudflare Production"]
        DEP["premier deploy (Workers + DO SQLite + R2 + Containers)"]
        JUR["Jurisdiction Enforcement (eu / fedramp Fail-Closed)"]
        DEP --> JUR
    end

    subgraph SelfHosted["Self-Hosted Kubernetes"]
        SRV["premier serve (K8s workerd + celld + OCI Containers)"]
        CAS["S3-Compatible CAS (<5s Blue/Green Cutover)"]
        SRV --> CAS
    end

    ART --> DEV
    ART --> DEP
    ART --> SRV
```

| Primitive / Guarantee | Architectural Mechanism |
| :--- | :--- |
| **Zero-DO-buffering `premier.upload`** | Cell mints a short-lived `SealedRef` (`Tag 40964`) upload grant + `PENDING` `_premier_blob_refs` row (`< 2 ms`, split `domain_ref_count`); client uploads directly via S3 presigned PUT to `staging/${upload_id}` (`0 B` DO RAM); commit performs a 4 KiB magic-byte check + atomic `CopyObject` (`If-Match: <etag>`) to immutable `uploads/${blob_id}` returning a compact `UploadHandle` (`ADR-0028`). |
| **SSRF-proof `premier.webhook`** | Zero-DO-wake Edge Worker constant-time `HMAC-SHA256` / `ML-DSA-65` (FIPS 204) verification gate + `<= 300s` replay window; outbound Standard Webhooks v1 delivery via AEAD-encrypted `_premier_webhooks` + `_premier_outbox` with atomic `HALF_OPEN` circuit-breaker probe CAS, `410 Gone` auto-disable, and split-runtime `PremierOutboundGuard` (`ADR-0027`). |
| **GDPR Art. 17 crypto-shredding (`<2s` / `<60s`)** | Tenant keys derive through a revocable `tenant_salt` in jurisdiction-pinned `TenantKeyRegistry` (plus optional per-subject sub-salt on `Redacted<T>`). Destroying `tenant_salt` across `v1..vN` achieves NIST SP 800-88 cryptographic erasure in **`<2s`** and full physical purge + `ML-DSA-65` (FIPS 204) erasure certificate in **`<60s`** (`ADR-0025`). |
| **Fail-closed jurisdictions (`eu` / `fedramp`)** | Multi-jurisdiction Edge Ingress Workers set `placement: { mode: "off" }`; regional `TenantKeyRegistry` cold-boot RPC fails closed (`503`) on outage; regional R2 buckets and Tier B LRU prevent any silent fallback to global infrastructure (`ADR-0021`, `ADR-0025`). |
| **Zero-lock-in parity (`workerd` + `celld`)** | `premier dev` runs real local `workerd` with Class A/B/C stateful HMR and `<20 ms` Vitest runs (`ADR-0024`); `premier serve` pairs open-source `workerd` with `celld` and S3 `If-Match` CAS leases supporting `<5s` Blue/Green cutover plus standard OCI containers (`ADR-0011`, `ADR-0025`). |

### One Engine in Node with PostgreSQL or SQLite (`ADR-0031`)

Shipped in `0.1.9`, [`ADR-0031`](adr/ADR-0031-one-engine-postgres-store.md) runs the same `PremierCellRuntime` engine inside any Node 24.22+ / 26.1+ application via `createWorker` (`@premierdev/runtime/worker`) backed by `postgresStore` (`@premierdev/runtime/postgres`, PostgreSQL 13+ at `read committed`) or `sqliteStore` (`@premierdev/runtime/sqlite`):

- **Gated in-memory SQLite image:** Each execution runs against a private in-memory SQLite image serialized by page diff (`DatabaseSync.serialize()`/`deserialize()`). The engine awaits `DoStorageAdapter.flush` before every external provider call and before every public async return, preserving the Durable Object output gate without requiring `workerd`.
- **Multi-process lease ownership:** Workers claim due rows with `FOR UPDATE SKIP LOCKED`, advance monotonic `epoch` + DB-clock `lease_until`, renew leases in batch while long steps run, and abort/discard the image on lost leases or fencing conflicts.
- **Documented cell-only boundary:** On the worker host, one cell holds one execution (1.5 MiB per-value cap; finished executions stay until pruned by the operator). Cell-wide primitives — `ctx.mutate`, `ctx.query`, repositories, schedules, shared limits, channels, streams, and search — remain on cell hosts (Cloudflare Durable Objects, `workerd`, or persistent single-owner Node 24+ SQLite cells) and are rejected at worker registration time.

---

## 6. Reading Guide by Role

All architectural decisions live in the **31 ADRs (`ADR-0001`-`ADR-0031`)** under [`docs/adr/`](adr/README.md) and the **12 design specs/artifacts** under `docs/specs/`.

| Role | Recommended Starting Path | Primary Reference Artifacts |
| :--- | :--- | :--- |
| **New to Premier / Full-Stack Engineer** | [Glossary](GLOSSARY.md) → [Day-1 Starter](specs/DAY1_STARTER_TEMPLATE.md) → API, Uploads, Webhooks & Auth | [ADR-0001](adr/ADR-0001-vision-positioning-and-prior-art-boundaries.md), [ADR-0016](adr/ADR-0016-public-api-frontend-testing-and-adoption.md), [ADR-0022](adr/ADR-0022-ecosystem-migration-and-adoption-guides.md), [ADR-0027](adr/ADR-0027-webhooks-outbound-delivery-and-edge-gate.md), [ADR-0028](adr/ADR-0028-static-assets-uploads-and-media-pipelines.md), [ADR-0030](adr/ADR-0030-composable-auth-rbac-and-sso.md) |
| **Distributed Systems / Cloudflare Engineer** | 3-Phase Turn → Structured Concurrency → [10 Failure Scenarios](specs/WORKED_FAILURE_SCENARIOS.md) | [ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0014](adr/ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0015](adr/ADR-0015-production-ops-billing-alarms-and-observability.md), [AUTHORITATIVE_SQLITE_SCHEMA.sql](specs/AUTHORITATIVE_SQLITE_SCHEMA.sql), [PERFORMANCE_AND_COST_SLOS.md](specs/PERFORMANCE_AND_COST_SLOS.md) |
| **Compiler / Rust Engineer** | Oxc/Rolldown → TypeOracle → CFG Lowering → STIR & `types.lock` | [ADR-0002](adr/ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0005](adr/ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0018](adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md), [RUST_COMPILER_IR_REFERENCE.md](specs/RUST_COMPILER_IR_REFERENCE.md), [CFG_LOWERING_WORKED_EXAMPLES.md](specs/CFG_LOWERING_WORKED_EXAMPLES.md) |
| **Security, Compliance & Platform SRE** | Threat Model → CDE Wire Spec → PITR/GDPR → Composable Auth & `celld` | [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0013](adr/ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md), [ADR-0030](adr/ADR-0030-composable-auth-rbac-and-sso.md), [PREMIER_CDE_WIRE_SPEC.md](specs/PREMIER_CDE_WIRE_SPEC.md), [SECURITY_VERIFICATION_MATRIX.md](specs/SECURITY_VERIFICATION_MATRIX.md) |
| **AI Agent, Search/RAG & FinOps Engineer** | Split-Plane `@premierdev/ai` → FTS5 & Hybrid RAG → Schedules → Cost Attribution | [ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0023](adr/ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md), [ADR-0026](adr/ADR-0026-observability-cost-attribution-and-doctor.md), [ADR-0029](adr/ADR-0029-per-tenant-fts5-and-hybrid-rag.md), [V0_1_IMPLEMENTATION_BLUEPRINT.md](specs/V0_1_IMPLEMENTATION_BLUEPRINT.md) |
