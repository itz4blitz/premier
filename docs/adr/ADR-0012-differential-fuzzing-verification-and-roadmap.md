# ADR-0012: 10,000-Program Differential Fuzzing Harness, Workspace Layout & 15-Month Execution Roadmap

> **Status: design document, partly implemented.** In the code: `scripts/fuzz-differential.ts` (200 generated programs per run by default) and the design simulations in `spec-simulations/`. The 10,000-program fuzzer and most gates listed here do not exist; the roadmap is a plan. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); STIR and the Moore-bisimulation subtype checker; `premier_native` and `napi-rs` bindings; Rolldown integration; `celld` and `premier serve`; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); checkpoint compression and R2 spillover; the framework adapter packages; `packages/compiler-fuzz`; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Engineering & Verification Leadership
- **Depends On:** All prior ADRs ([ADR-0001](ADR-0001-vision-positioning-and-prior-art-boundaries.md) - [ADR-0022](ADR-0022-ecosystem-migration-and-adoption-guides.md))

---

## 1. Context

A compiler that lowers TypeScript control flow into flat `switch ($f.$pc)` durable state machines and persists live variables across months of hibernation has **zero margin for subtle semantic bugs** (wrong evaluation order, dropped `finally` completion records, leaked `Wire` objects, or duplicate committed steps). Unit tests alone cannot achieve sufficient confidence.

Simultaneously, the engineering plan must remain realistically buildable by a **3-person founding team** (1 Rust/Oxc compiler engineer, 1 Cloudflare `workerd`/DO distributed systems engineer, 1 TypeScript/`TypeOracle`/LSP engineer) hitting a viral public alpha (`v0.1`) in **4 months** and production `v1.0` in **12-15 months**.

---

## 2. Decisions

### 2.1 Mandatory 10,000-Program Stratified Differential Fuzzing Harness (`packages/compiler-fuzz`)

Every compiler lowering change MUST pass an automated differential verification suite proving **bit-exact equivalence** between Premier's lowered state machines (across cold hibernation & crash faults) and native V8 `async/await`:

#### Generator (`PremierFuzzGen`)
- Deterministic `xoshiro256**` PRNG (`seed ∈ [0, 9999]` + nightly random sweeps; 1-command repro `pnpm fuzz:repro --seed=<id>`).
- Fuel-guarded loops (`if (++$fuel > 12) break;`) and bounded recursion depth (`≤ 3`) guarantee 0 hangs.
- Every branch entry, operand, short-circuit RHS, `case` test, `catch`, `finally`, and `step` pushes an integer tag into a `Storable` `evalTrace[]` so evaluation-order bugs are caught even when final return values match.

#### Stratified 10,000-Program Positive Matrix + 2,000-Program Negative Matrix
- **2,500 programs - `try/catch/finally` torture:** Nesting depth 1-3; suspensions across all 8 subsets of `{try, catch, finally}`; pending `return`/`throw`/labeled `break`/`continue` crossing multiple `finally` blocks; abrupt overrides inside `finally`.
- **2,000 programs - `switch` + Loops + Labels:** Fallthrough `switch`, mid-block `default`, `await` in `case` tests & bodies, `while`/`do..while`/`for`/Array `for..of` (including mid-loop `arr.push`), nested labeled `break`/`continue`.
- **2,000 programs - Expression Lowering & LTR Eval Order:** Nested calls `f(sideEffect(), await a(), await b())`, short-circuit `&&`/`||`/`??`/`?:`/`?.`, logical assignments `??=`/`&&=`/`||=`, compound `+=`, templates, destructuring defaults.
- **2,000 programs - Multi-Frame Durable Stacks:** 2-4 calling `DurableFn`s throwing across hibernated frame boundaries into grandparent `catch`/`finally`.
- **1,500 programs - Liveness & Ephemeral `Wire` Boundaries:** Construct mock `Wire` handles, extract `Storable` data, suspend immediately after - asserting compilation succeeds AND serialized bytes contain **0 dead slots and 0 `Wire` refs**.
- **2,000 Negative Programs:** 1,500 illegal programs across `PREMIER_E101`-`E301` (asserting **0 false negatives** in static enforcement) + 500 type-stripped `as any` escape programs asserting **100% deterministic `PremierUncompiledFrameError`** from the 4-layer `$premierFrame` runtime guard (ADR-0004).

#### Cold-Hibernation & Adversarial Fault Schedule
For every generated program:
1. **Mode A:** Continuous execution vs. V8 native `async/await`.
2. **Mode B (Cold Hibernate at EVERY Suspension):** Serialize frame to `Premier-CDE` bytes → assert serialized slot set strictly equals `META.liveSlots[pc]` → destroy runtime & object graph → deserialize in fresh runtime → resume.
3. **Mode C (Crash/Replay Faults):** Inject pre-commit crash (step re-executes cleanly), post-commit/pre-advance crash (journaled result served with `stepExecCount === 1`), and resume-with-rejection inside `try`/`catch`/`finally`.

#### 4-Way Bit-Exact Oracle & Automated Delta Shrinker
Pass requires exact equality on: (1) `Object.is`-exact completion `{ kind, value/error }` (distinguishing `-0`/`+0`, `NaN`, `undefined`/absent), (2) `evalTrace[]`, (3) `committedStepLog[]`, and (4) reconstructed `pcMap` durable stack `(line, col)` vs V8 stack. Any failure triggers hierarchical AST + fault-schedule delta shrinking emitting a minimal ~10-line regression test in <2s.
- **CI Tiered Budget:** 1,000-program in-process + 100-program real-`workerd` stratified slice on every PR merge (<10s across worker threads); full 12,000-program (10k positive + 2k negative) + random-seed sweep + v1.0 adversarial security gate (ADR-0013) on merge/nightly (~30-50s on 8-core CI).

---

### 2.2 Canonical Monorepo Crate & Package Architecture (~38k-52k LOC + ~45k LOC Tests, 100% MIT/Apache-2.0)

- **Strict Permissive Licensing (v3 - ADR-0021):** Every Rust crate and TypeScript package in Premier is dual-licensed **MIT / Apache-2.0** (explicitly forbidding BSL/SSPL).
- **CI Bundle & Onboarding Gates (v3 - ADR-0021):**
  - `@premierdev/client` ≤ **15 kB min+gzip** (no CBOR/deflate by default; uses `capnweb` native JSON).
  - `@premierdev/react`, `@premierdev/tanstack`, **`@premierdev/astro`**, `@premierdev/hono` ≤ **4 kB min+gzip** each.
  - **60-Second Time-to-First-Deploy Gate:** `npx create-premier` → `<20 ms` Vitest test → live Cloudflare Workers deploy in `<= 60 seconds`.

```text
Premier/
├── crates/                    # 8 Rust crates (MIT/Apache-2.0)
│   ├── premier_oxc/           # Lock-step Oxc 0.160.x facade + UTF-8/UTF-16 LineIndex (ADR-0002)
│   ├── premier_type_oracle/   # 3-method TypeOracle + TsrsInProcessOracle + CorsaIpcOracle + 16-variant STIR + Moore bisimulation (ADR-0003/0018)
│   ├── premier_analyzer/      # Effect lattice, Storable/Wire/Secret checks, sqlparser 0.64.0 static SQL extractor, E101-E517 diagnostics (ADR-0004/0013/0017)
│   ├── premier_ir/            # ANF-Lite + Small CFG IR + backward bitset liveness + EX_TABLE + $f.$loop + $f.$rng + $f.$rb (ADR-0005/0018/0021)
│   ├── premier_lower/         # switch($f.$pc), FrameEffect, Standard Schema v1.1, Cap'n Web stubs, VLQ pcMap (ADR-0005/0006)
│   ├── premier_lock/          # types.lock v1 canonical STIR (8 registries), premier diff/check (--db/--security), Expand-and-Contract (ADR-0008/0018)
│   ├── premier_lsp/           # Standalone `premier lsp` on tower-lsp-server 0.24.x (2-tier + Poison isolation) (ADR-0003)
│   └── premier_native/        # napi-rs Node addon wrapping Arc<PremierCompilerSession> (sharedDuringBuild, ADR-0002/0018)
├── packages/                  # Core + Ecosystem TS packages (MIT/Apache-2.0, ADR-0016/0019/0020/0021)
│   ├── core/                  # @premierdev/core (schema, error, topic, worker, cell, container, mcp, durable, durable.fn, upgrade)
│   ├── cde/                   # @premierdev/cde zero-dep RFC 8949 §4.2 CBOR + deflate + Tags 28/29 & 40960-40968 + >512KiB R2 spill (ADR-0007)
│   ├── runtime/               # @premierdev/runtime (Fiber Tree, KV watermark cold boot, 3-phase DO SQLite, Saga LIFO, Outbox/Inbox, 8 MiB/DO Chunked Alarm Pump, Tiered DW Offload, ADR-0009/0010/0013-0021)
│   ├── client/                # @premierdev/client (<=15kB) + @premierdev/react + @premierdev/tanstack + @premierdev/astro + @premierdev/hono (<=4kB each)
│   ├── ai/                    # @premierdev/ai (split-plane durable LLM steps, usd_nanos 2-phase budget ledger, needsApproval -> waitEvent, ADR-0020)
│   ├── vite/                  # @premierdev/vite (Vite 8 Env API client|worker|cell|container, Phase 0/1 buildApp, Rolldown Rust hook filters, ADR-0002)
│   ├── testing/               # @premierdev/testing (Vitest <20ms virtual clock, real SQLite, eviction/crash faults, testUpgrade, ADR-0016)
│   ├── cli/                   # `premier` CLI (dev, check, diff, build, deploy, serve, inspect, versions, dlq, migrate, lsp, replay - all --json, ADR-0019)
│   └── compiler-fuzz/         # 10,000-program differential fuzzer + 2,000 negative suite + ADR-0013 red-team security suite
├── docs/adr/                  # 22 Architecture Decision Records (v3 Reconciled)
└── docs/specs/                # Byte-level wire specs, Rust IR reference, worked CFG examples & v0.1 blueprint
```

---

### 2.3 Phased 4-Stage Public Launch & 15-Month Execution Roadmap (3 Senior Engineers, ADR-0021)

- **Role Split:**
  - *Eng 1 (Rust / Compiler):* `premier_oxc`, `premier_ir`, `premier_lower`, `premier_native`, `compiler-fuzz`.
  - *Eng 2 (Cloudflare / Distributed Runtime):* `@premierdev/cde`, `@premierdev/runtime`, Cap'n Web transport, DO SQLite/Outbox/Facets/Containers, `VersionMultiplexer`, `premier serve`.
  - *Eng 3 (TypeScript / `TypeOracle` / DX):* `premier_type_oracle`, `premier_analyzer`, `premier_lock`, `premier_lsp`, `@premierdev/vite`, `@premierdev/client` + framework adapters, `premier` CLI.

#### Stage 1 - Months 1-3 (`v0.1`: Initial Public Milestone)
- *"Durable AI Agents & Human-in-the-Loop Workflows in 40 lines of TypeScript, $0 idle, 1-command deploy."*
- `premier_oxc` → ANF-Lite → Small CFG IR → `switch ($f.$pc)` core (`if`/`for`/`while`/`switch`/`try/catch/finally` + liveness + Saga LIFO `compensate`); `CorsaIpcOracle` (`tsgo --api`) / `TsrsInProcessOracle` + `Storable`/`Wire`/`Secret` checker.
- `@premierdev/vite` (Vite 8 Env API `client`/`worker`/`cell`), `capnweb` HTTP Batch RPC (`@premierdev/client <= 15 kB`) + Standard Schema v1.1 codegen, `@premierdev/cde` + DO SQLite (`_premier:schema_watermark` KV boot, 8 MiB/DO Alarm Pump), `ctx.step`/`sleep`/`waitEvent`/`compensate`/`uuid`/`secret`, `@premierdev/ai`, `<20 ms` `@premierdev/testing`, `premier inspect`, `npx create-premier` (<=60s deploy gate), and 10,000-program fuzzer at 100% pass.
- *Explicitly deferred from v0.1:* Dynamic Worker pinned-version pool, `premier.container`, `using` across suspension, >512 KiB R2 spillover, `premier replay`.

#### Stage 2 - Months 4-6 (`v0.3`: Full-Stack Ecosystem & MCP)
- Hibernatable WebSocket `channel` (zero-wake `setWebSocketAutoResponse` + `_premier_channel_log` ring buffer, ADR-0019) + credit-based `stream` (SSE fallback).
- Framework adapters (`<= 4 kB` each): **`@premierdev/astro`** (strategic bridge into Cloudflare's Astro ecosystem), `@premierdev/react`, `@premierdev/tanstack`, `@premierdev/hono`.
- `premier.mcp(...)` v2 + RFC 9728 OAuth metadata + auto Code Mode (`>= 16` tools, ADR-0020); `premier lsp` (VS Code/Cursor instant squiggles + quick-fixes); `ctx.continueAsNew(...)`.

#### Stage 3 - Months 7-10 (`v0.6`: Enterprise Evolution Moat)
- Zero-downtime `types.lock` v1 (`premier diff`/`check --db --security`, Class A/B/C, `premier.upgrade` forward lenses, Expand-and-Contract DB gate + Drizzle `>=0.44.7` static SQL extractor).
- Tiered 2+4-slot Local Dynamic Worker Pool + Split Tier C Stateless Executor Offload (`PREMIER_LEGACY_EXECUTOR` vs secret-free `PREMIER_UNTRUSTED_EXECUTOR`) + `ML-DSA-65` (FIPS 204) manifests + `premier versions` CLI (`0→1`/`1→0` durable outbox transitions, ADR-0009).
- `premier.container` 4th placement tier (`SANDBOX_TRANSPORT: "rpc"`, Outbound Workers); >512 KiB per-Cell jurisdictional R2 spillover + ABA-safe GC (ADR-0007); DO Facets idle-abort lifecycle (ADR-0010); v0.2 `DurableDisposable`; Base64-VLQ `pcMap` durable stack traces.

#### Stage 4 - Months 11-15 (`v1.0` GA + `v1.5` Replay)
- `premier serve` self-hosting on clustered `workerd`+`celld` + S3/MinIO + `OciContainerAdapter` (ADR-0011).
- Jurisdictional data residency (`eu`, `fedramp`) fail-closed R2 & executor isolation (ADR-0021); OpenTelemetry tracing + `premier dlq`; 6-month simulated deploy-skew & failover chaos soak; third-party security audit.
- **`v1.5` (`premier replay`):** `PRMR`...`RMRP` binary `.ndjson.zst.enc` trace recording + $0 offline replay + `--live-fork` (exit code 42 divergence detection, ADR-0020).

---

## 3. Consequences

- **Positive:** Mathematically verified compiler correctness from Month 4 onward; crystal-clear scope discipline prevents boiling the ocean; clean 3-engineer ownership boundaries with minimal merge contention.
- **Negative / Risks:** Maintaining 100% fuzzer pass across all ES2025 corner cases requires resisting shortcuts during Months 1-3 - non-negotiable investment because compiler trust is the entire brand moat.
