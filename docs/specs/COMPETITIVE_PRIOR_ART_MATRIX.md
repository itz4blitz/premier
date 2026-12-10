# Competitive Landscape & Prior-Art Engineering Matrix

> **Status: design document, partly implemented.** The Premier column compares the design. Each Premier cell is marked shipped, partial or planned against the code; cells for other products come from their public documentation as read in December 2026 and were not re-checked. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** STIR and the Moore-bisimulation subtype checker; `celld` and `premier serve`.

> **Scope:** Technical comparison of the **Premier (`premier.dev`) design** against ten production durable-execution engines, stateful actor platforms, and full-stack TypeScript frameworks (as of December 2026). The Premier column says, per row, how much of the design is in the code. The other columns reflect public architectures, published runtime semantics, and open-source licensing.

Modern TypeScript backend platforms have converged around two foundational ideas: **durable execution** (code that survives crashes and multi-day waits) and **stateful actor locality** (co-locating compute and tenant state to eliminate cold round-trips). Despite rapid progress across the ecosystem, every established system makes a distinct architectural trade-off - most commonly choosing between event-sourcing replay, runtime-only directives, platform-bound control planes, or decoupled external databases. Premier takes a compiler-first path: a whole-program Rust TypeScript compiler lowers standard TypeScript directly into replay-free, SQLite-co-transactional Control-Flow Graph (CFG) state machines that run identically on Cloudflare's edge or self-hosted `workerd` + `celld`.

---

## 1. 20-Dimension Master Comparison Matrix

**Legend (other products):** `Yes` = native first-class support · `Partial` = supported with structural caveats, manual wiring, or external infra · `No` = absent or outside architectural scope.

**Legend (Premier column):** `shipped` = in this repository and exercised by its tests · `partial` = some of the row is in the code, the note says which part · `planned` = design only, no code. Nothing in the Premier column is published to npm or run in production.

| # | Engineering Dimension | **Premier (design; status in code)** | Temporal (TS) | Restate (TS) | Inngest | CF Workflows | CF Agents | Vercel WDK | Convex | Rivet (RivetKit) | Trigger.dev (v3/v4) | Encore (TS) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | **Replay-Free O(1) Resumption** *(vs Event-Sourcing Replay)* | **shipped** (compiled CFG, resume from the last checkpoint) | No (history replay) | No (journal replay) | No (HTTP replay) | No (step replay) | Partial (DO state only) | No (log replay) | Partial (workflow replays) | Yes (actor memory/KV) | Partial (CRIU waits) | No (stateless pub/sub) |
| 2 | **Zero Directives & Zero Decorators** *(100% Standard TS)* | **shipped** | Yes | Yes | Yes | Yes | Yes | No (`"use workflow"`) | Yes (`"use node"` opt.) | Yes | Yes | Yes |
| 3 | **Whole-Program Rust Effect & Value-Kind Compiler** (`Async`/`Durable`, `Storable`/`Wire`/`Secret<T>`) | **partial** (per-file syntactic lints; no type oracle, no whole-program analysis) | No (V8 sandbox) | No (runtime SDK) | No | No | No | No (SWC directive) | No (TS codegen) | No | No | Partial (AST infra only) |
| 4 | **Co-Transactional User SQLite + Workflow Checkpoint** (`1 transactionSync`) | **shipped** (`ctx.mutate` on the root fiber; a branch commits its own transaction) | No (ext. DB) | Partial (K/V journal) | No (ext. DB) | No (sep. DO/D1) | Partial (no CFG steps) | No (ext. DB) | Partial (shared doc DB) | Partial (no CFG steps) | No (ext. DB) | No (Postgres + broker) |
| 5 | **Formal Compile-Time `types.lock` Evolution** *(STIR Moore-Bisimulation A/B/C + Forward Lenses)* | **planned** (the runtime refuses to resume a checkpoint from changed code) | No (`patched()`) | No | No | No | No | No | Partial (DB schema only) | No | No | No (SQL migrations) |
| 6 | **Zero-Downtime Legacy Version Pinning** *(Bounded Tiered Dynamic Workers, ML-DSA-65)* | **planned** | Partial (Build ID fleets) | Partial (ver. endpoints) | No (manual) | Partial (Worker vers.) | No (in-place DO) | Partial (Skew Protect) | No (atomic push) | No (drain/upgrade) | Partial (image pin) | No |
| 7 | **Promoted Multi-Frame LIFO Sagas** (`_premier_compensations` + `ctx.all` barrier) | **partial** (LIFO compensations in `_premier_compensations`, kept pending across `ctx.all`; promotion across call frames was not verified) | Partial (manual stack) | Partial (manual stack) | No | No | No | No | No | No | No | No |
| 8 | **`$0` Idle Hibernation** *(Workflows + WebSockets)* | **partial** (a waiting workflow runs no code: it is stored rows plus, for timers, one Durable Object alarm; WebSocket channels are helpers only; cost not measured) | Partial (no WS) | Partial (no WS) | Partial (sep. RT) | Partial (no WS) | Yes (DO WS+Alarms) | Partial (no WS) | Partial (managed WS) | Yes (actor sleep+WS) | Partial (CRIU, no WS) | No (always-on) |
| 9 | **Zero-Dependency `< 20 ms` Local Unit Tests** *(Virtual Clock + Crash Injection)* | **partial** (virtual clock and crash injection in `@premierdev/testing`; the timing is asserted in two tests, not as a general gate) | Partial (Core srv, sec) | Partial (srv container) | Partial (dev srv/mock) | Partial (Miniflare) | Partial (Miniflare) | Partial (local world) | Partial (mock, no crash) | Partial (no crash inj.) | No (Docker/srv) | Partial (local PG) |
| 10 | **Zero-Lock-In Single-Binary / K8s Self-Hosting** (`workerd`+`celld`, 0 KV/Queues) | **planned** | Partial (DB+cluster) | Yes (Rust bin+worker) | Partial (PG+Redis) | No (CF-bound) | No (CF-bound) | Partial (PG/queue) | Yes (Rust bin+SQLite) | Yes (Rust Engine) | Partial (PG/Redis/CH) | Partial (PG/broker) |
| 11 | **Native 4-Tier Full-Stack Compilation** (`client <=15 kB` + `worker` + `cell` + `container`) | **partial** (only the `cell` tier is compiled; `@premierdev/client` is a plain package; no container tier) | No | No | No | No | Partial (no container) | Partial (no cell tier) | Partial (no cell/cont.) | Partial (no compiler) | Partial (no cell tier) | Partial (no cell tier) |
| 12 | **Compile-Time Standard Schema v1.1 + Cap'n Web Pipelined RPC** | **partial** (signed JSON batch RPC, Standard Schema validation at run time; no Cap'n Web, no pipelining) | No (gRPC/Proto) | Partial (no pipeline) | No | Partial (manual RPC) | Partial (no pipeline) | No | Partial (`v.*` WS RPC) | Partial (no pipeline) | Partial (HTTP JSON) | Partial (TS HTTP RPC) |
| 13 | **Fail-Closed Jurisdictions (`eu`/`fedramp`) & `< 2s`/`< 60s` GDPR Art. 17 Crypto-Shred** | **planned** (`jurisdiction` is an unenforced config field) | Partial (BYO codec) | No | No | Partial (DO loc. only) | Partial (DO loc. only) | No | No | Partial (regions only) | No | No |
| 14 | **30-Day PITR Safe-Mode Quarantine** (`RESTORED_PAUSED` + `PRMR`) | **planned** | No (event reset) | No | No | No | No | No | Partial (backups only) | No | No | No |
| 15 | **2-Phase Integer `usd_nanos` AI Budgets + MCP v2 Code Mode** | **partial** (`durableGenerate` reserve and settle ledger in integer nanos; no MCP) | No | No | No | No | Partial (MCP only) | No | No | No | No | No |
| 16 | **DST/Dateline-Safe Cron + GCRA Rate Limiter + Weighted Fair Queues** | **partial** (cron next-fire and GCRA functions; no scheduler API, no queues) | Partial (TZ sched.) | Partial (delays only) | Partial (cron+throttle) | No (UTC cron) | Partial (`schedule`) | No | Partial (components) | Partial (`schedule`) | Partial (TZ+queues) | Partial (UTC cron) |
| 17 | **Multi-Tenant Inbound/Outbound Webhooks** (`_premier_webhooks` + Circuit Breaker) | **planned** | No | Partial (ingress only) | Partial (inbound only) | No | No | Partial (inbound hook) | Partial (HTTP actions) | No | No | No |
| 18 | **Zero-DO-Buffering Uploads (`CopyObject If-Match`) + Static Assets** | **planned** | No | No | No | Partial (manual R2) | Partial (manual R2) | No | Partial (presigned) | No | No | Partial (signed URL) |
| 19 | **Per-Tenant Co-Transactional `FTS5` + Tier-1 Int8 Vector RAG** | **planned** | No | No | No | No | Partial (ext. Vectorize) | No | Partial (async vector) | No | No | No |
| 20 | **Permissive OSS License** *(100% MIT / Apache-2.0, zero BSL/SSPL/FSL)* | **shipped** (MIT OR Apache-2.0) | Yes (MIT) | No (BSL 1.1 srv) | No (FSL 1.1 srv) | Partial (prop. CP) | Partial (prop. CP) | Yes (Apache-2.0) | No (FSL 1.1 srv) | Yes (Apache-2.0) | Yes (Apache-2.0) | Partial (MPL-2.0) |

---

## 2. Deep-Dive Architectural Contrast

### 2.1 Temporal (TypeScript SDK)
**What it does brilliantly:** Temporal is the gold standard for enterprise, multi-language durable orchestration - battle-tested at massive scale with rock-solid polyglot SDKs (Go, Java, Python, .NET, TypeScript), rich visibility search, and mature Worker Versioning. **Structural trade-off:** Its event-sourcing replay architecture requires deterministic V8 sandbox bundling, forces history re-execution on cache misses (making long loops sensitive to history-size limits and `Continue-As-New`), and separates workflow history from your application database - leaving dual-write consistency and saga cleanup to user discipline. **Why Premier differs:** Premier eliminates replay altogether by compiling standard TypeScript into an O(1) CFG state machine co-transactional with embedded SQLite (`1 transactionSync`), replacing runtime `patched()` branches with static STIR `types.lock` verification and automatic `ML-DSA-65` (FIPS 204) legacy version pinning.

### 2.2 Restate (TypeScript SDK + Rust Journal Server)
**What it does brilliantly:** Restate pairs an exceptionally clean, fast Rust journal server with Virtual Objects, Workflows, and Services that deploy seamlessly to AWS Lambda, Kubernetes, or plain Node servers, with elegant version-pinned HTTP deployment registration. **Structural trade-off:** Because Restate's server owns a centralized K/V journal decoupled from relational SQL, rich multi-table queries, `FTS5`, and local SQLite transactions sit outside the execution boundary, every resumption replays the journal log, and the server itself is source-available under BSL 1.1 rather than permissive MIT/Apache-2.0. **Why Premier differs:** Premier moves the durability boundary into an embedded per-tenant SQLite Cell co-transactional with compiled CFG frames - delivering relational SQL, `FTS5`, Int8 vector search, and promoted LIFO sagas inside one ACID commit under a 100% MIT/Apache-2.0 stack.

### 2.3 Inngest
**What it does brilliantly:** Inngest delivers an outstanding developer experience for event-driven background jobs, fan-out, debouncing, throttling, and multi-step serverless functions (`step.run`, `step.waitForEvent`) that plug into any existing Next.js or Express HTTP endpoint with minimal ceremony. **Structural trade-off:** Execution relies on HTTP step-memoization replay - re-invoking user functions from the top on every step completion - without static effect checking, co-transactional relational state, or formal legacy-version pinning (meaning mid-flight deploys can trigger non-determinism errors unless manually versioned), while the self-hosted engine is licensed under FSL 1.1. **Why Premier differs:** Premier compiles workflows once into resumable CFG states that jump directly to the active continuation in O(1), checks serialization and secret boundaries statically in Rust, and bundles the full 4-tier runtime without requiring external Redis/Postgres coordinators.

### 2.4 Cloudflare Workflows
**What it does brilliantly:** Native Cloudflare Workflows brings durable `step.do` / `step.sleep` orchestration directly onto Cloudflare's global edge with zero external brokers, automatic Worker version pinning for in-flight instances, and seamless bindings into R2, D1, and Workers RPC. **Structural trade-off:** Its workflow engine is closed-source and Cloudflare-bound (no self-hosted production control plane), relies on step-memoization replay, keeps workflow state isolated from user Durable Object SQLite tables (preventing single-transaction user+checkpoint commits), and offers no built-in Hibernatable WebSockets, formal schema evolution, or multi-frame sagas. **Why Premier differs:** Premier runs natively on Cloudflare Workers + Durable Objects *and* self-hosts via open-source `workerd` + `celld` with zero KV/Queues dependencies, unifying user SQLite, CFG checkpoints, WebSockets, and PITR quarantine inside one transactional Cell.

### 2.5 Cloudflare Agents SDK (`agents` / PartyKit Lineage)
**What it does brilliantly:** Built on Durable Objects and the PartyKit heritage, the Agents SDK excels at real-time collaborative and AI agent state - offering Hibernatable WebSockets, embedded DO SQLite, scheduled tasks, React sync hooks, and pioneering MCP server/client and Code Mode tooling. **Structural trade-off:** It is a runtime library rather than a whole-program compiler: Durable Objects upgrade in place (risking schema/in-flight state skew), multi-step durable orchestration must be delegated out to Cloudflare Workflows (breaking single-transaction atomicity), and production deployments remain coupled to Cloudflare's proprietary DO routing control plane. **Why Premier differs:** Premier keeps the exact `$0`-idle Durable Object + SQLite + WebSocket ergonomics while adding whole-program Rust effect/kind compilation, co-transactional replay-free workflows, STIR `types.lock` upgrades, and a portable `celld` runtime.

### 2.6 Vercel WDK (`"use workflow"`)
**What it does brilliantly:** Vercel's Apache-2.0 Workflow Development Kit makes durable functions feel effortlessly native inside Next.js and Nitro apps via `"use workflow"` and `"use step"` directives, backed by pluggable "Worlds" for local dev, Vercel Cloud, or Postgres. **Structural trade-off:** Directive-driven SWC rewriting still executes via event-log replay, provides no whole-program effect lattice or `Secret<T>` taint tracking, decouples workflow checkpoints from the application database, and relies on platform-specific Deployment Skew Protection rather than compiler-verified bisimulation upgrades. **Why Premier differs:** Premier requires zero directives or decorators - inferring `Async`/`Durable` effects and `Storable`/`Wire`/`Secret<T>` kinds across the whole TypeScript program in Rust - while unifying replay-free execution with per-tenant SQLite and full-stack 4-tier compilation.

### 2.7 Convex
**What it does brilliantly:** Convex sets the bar for reactive full-stack TypeScript ergonomics: end-to-end typed schemas, strictly serializable ACID document mutations, real-time subscriptions out of the box, fast in-memory testing (`convex-test`), and a clean open-source Rust backend binary. **Structural trade-off:** Convex centers on a centralized document database rather than per-tenant isolated SQLite cells (making hard per-tenant GDPR crypto-shredding, fail-closed `eu`/`fedramp` routing, and isolated PITR quarantine non-native), its durable Workflow component still uses journaled replay, and the backend carries an FSL 1.1 license. **Why Premier differs:** Premier brings end-to-end TypeScript ergonomics and reactive WebSockets to a tenant-isolated SQLite Cell architecture with replay-free compiled workflows, formal `types.lock` evolution, `< 2s`/`< 60s` crypto-shredding, and permissive MIT/Apache-2.0 licensing.

### 2.8 Rivet (RivetKit / Actors)
**What it does brilliantly:** Rivet is an Apache-2.0 stateful actor platform with a high-performance Rust engine, real `$0`-idle actor hibernation with WebSockets, and impressive driver portability across Rivet Cloud, Kubernetes, Cloudflare Workers, Vercel, and Node. **Structural trade-off:** RivetKit is intentionally a runtime actor primitive rather than a durable-execution compiler: it does not compile multi-step `async` code into resumable CFG frames with promoted LIFO sagas, does not perform whole-program static effect/secret verification, and lacks formal `types.lock` bisimulation or legacy version pinning for long-lived multi-month workflows. **Why Premier differs:** Premier combines Rivet's portable actor-hibernation philosophy with a whole-program Rust TypeScript compiler that guarantees replay-free workflow durability, co-transactional SQLite checkpoints, and safe Class A/B/C schema evolution at build time.

### 2.9 Trigger.dev (v3/v4)
**What it does brilliantly:** Trigger.dev (Apache-2.0) shines for long-running Node.js, AI, and media workloads - using real CRIU checkpoint-restore in v3/v4 to freeze and resume containers across long waits without replaying prior compute, with zero serverless timeout limits and clean Realtime UI streaming. **Structural trade-off:** Container-level checkpointing brings heavier operational weight (self-hosting spans Postgres, Redis, ClickHouse/Electric, and a supervisor), cannot provide `< 20 ms` zero-dependency crash-injection unit tests, and keeps user relational data, webhooks, rate limits, and RAG indexes outside the task's transactional boundary. **Why Premier differs:** Premier runs everyday durable workflows and WebSockets inside lightweight `$0`-idle V8/SQLite Cells - reserving its native 4th tier (`container`) strictly for heavy binary/FFmpeg/ML compute - giving sub-20 ms deterministic local tests and single-binary self-hosting.

### 2.10 Encore (Encore.ts)
**What it does brilliantly:** Encore pioneered Rust-backed static TypeScript analysis for backend infrastructure: parsing standard TypeScript ASTs (zero decorators) to auto-provision Postgres databases, Pub/Sub topics, typed API clients, distributed tracing, and high-throughput Rust HTTP validation. **Structural trade-off:** Encore targets traditional stateless microservice topologies over shared Postgres + message brokers - it has no durable execution engine, no stateful hibernating actors or WebSockets, no workflow version pinning, and uses MPL-2.0 rather than MIT/Apache-2.0. **Why Premier differs:** Premier applies a deeper whole-program Rust compiler not just to static infrastructure wiring, but to the execution semantics themselves - compiling standard TypeScript into replay-free durable CFG cells with co-transactional SQLite, Cap'n Web pipelined RPC, and 4-tier full-stack output.

---

## 3. The Design Intersection

Individually, every technique in modern distributed systems has respected prior art. What **no existing open-source or commercial system combines today** is the exact 4-way architectural intersection required for zero-friction, portable, high-assurance TypeScript applications:

1. **Whole-Program Rust TS Effect & Value-Kind Compilation (Zero Directives):** Statically distinguishing `Async` vs `Durable` effects and `Storable`/`Wire`/`Secret<T>` value kinds in pure TypeScript - catching nondeterminism, unserializable captures, and secret leaks at compile time instead of in production replay.
2. **Replay-Free O(1) CFG Continuations Co-Transactional with Embedded SQLite:** Compiling `async`/`await` directly into resumable state-machine frames persisted in the *same* `transactionSync` as user SQLite tables, `FTS5`, Int8 vectors, `_premier_compensations`, and `_premier_webhooks`.
3. **Formal STIR `types.lock` Class A/B/C Evolution + Bounded Tiered Dynamic Workers:** Proving safe upgrades via Moore-bisimulation and Forward Lenses at build time, while transparently pinning incompatible Class C in-flight instances to `ML-DSA-65`-signed (FIPS 204) legacy bundles without parallel worker fleets.
4. **Zero-KV / Zero-Queue Portability Across Cloudflare Edge and Self-Hosted `workerd` + `celld`:** Running the exact same compiled artifact on Cloudflare Workers + Durable Objects or a single self-hosted binary / Kubernetes cluster with zero external broker lock-in.

Premier does not ship all four today. Its row gives the status of each in the code.

| System | (1) Whole-Program Rust Effect/Kind Compiler | (2) Replay-Free CFG + Co-Transactional SQLite | (3) Formal STIR `types.lock` + Tiered Version Pinning | (4) Zero-KV/Queue Edge + Self-Hosted Portability | Intersection Score |
|---|---|---|---|---|---|
| **Premier (design; status in code)** | **partial** | **shipped** | **planned** | **planned** | 4 / 4 by design; 1 shipped, 1 partial, 2 planned |
| Temporal (TS) | No | No | Partial *(runtime fleets)* | Partial *(DB+cluster)* | 0 / 4 |
| Restate (TS) | No | Partial *(K/V journal)* | Partial *(ver. endpoints)* | Yes *(BSL server)* | 1 / 4 |
| Inngest | No | No | No | Partial *(PG+Redis)* | 0 / 4 |
| CF Workflows | No | No | Partial *(Worker ver.)* | No *(CF-bound)* | 0 / 4 |
| CF Agents | No | Partial *(no CFG)* | No | No *(CF-bound)* | 0 / 4 |
| Vercel WDK | No *(directives)* | No | Partial *(Skew Protect)* | Partial *(PG/queue)* | 0 / 4 |
| Convex | No | Partial *(doc DB)* | No | Yes *(FSL server)* | 1 / 4 |
| Rivet (RivetKit) | No | Partial *(no CFG)* | No | Yes *(Apache-2.0)* | 1 / 4 |
| Trigger.dev (v3/v4) | No | Partial *(CRIU waits)* | Partial *(image pin)* | Partial *(multi-service)* | 0 / 4 |
| Encore (TS) | Partial *(infra AST)* | No | No | Partial *(PG/broker)* | 0 / 4 |

---

## 4. When NOT to Use Premier (Honest Engineering Trade-Offs)

No architecture dominates every workload. Premier's compiler-first, tenant-isolated SQLite Cell design makes explicit trade-offs where other tools are clearly superior:

1. **Polyglot Workflow & Microservice Fleets (Go, Java, Python, .NET, Rust) → Use Temporal or Restate.**
   Premier's static effect/kind verification, STIR compilation, and 4-tier bundling rely on whole-program analysis of a **TypeScript** codebase.
2. **Multi-Terabyte Cross-Tenant OLAP, Ad-Hoc Global Joins, or Legacy Postgres Monoliths → Use Postgres + Encore or ClickHouse.**
   Premier optimizes for per-tenant / per-entity SQLite Cells (`<= 10 GiB`/Cell with instant locality, zero-jitter `transactionSync`, and clean GDPR crypto-shredding).
3. **Pure Static Marketing Sites, Docs, or Content Blogs with Zero Backend State → Use Plain Astro, Eleventy, or Static Workers.**
   If an application has no durable workflows, no transactional per-tenant state, and no stateful WebSockets, ship plain Astro or static edge assets.
4. **Heavyweight Arbitrary Linux / GPU / ML Training Pipelines Without Transactional Actor State → Use Trigger.dev, Modal, or Kubernetes Batch.**
   While Premier's 4th tier (`container`) cleanly bridges out to heavy native binaries (FFmpeg, ClamAV, PDF rendering) orchestrated by a durable Cell, pure GPU batch pipelines with zero actor state are simpler on dedicated container runners.
