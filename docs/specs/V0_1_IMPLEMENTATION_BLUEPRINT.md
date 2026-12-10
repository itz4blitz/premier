# Premier `v0.1`: Initial Milestone Implementation Blueprint

> **Status: design document, partly implemented.** This is the original plan. The README lists which parts exist. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); a Rust codec crate (`premier_cde`, the codec is the TypeScript package `@premierdev/cde`); STIR and the Moore-bisimulation subtype checker; `premier_native` and `napi-rs` bindings; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`).

- **Document Path:** `docs/specs/V0_1_IMPLEMENTATION_BLUEPRINT.md`
- **Status:** Locked Implementation Specification (M1-M3 / Weeks 1-12, v3 Reconciled)
- **License:** 100% `MIT OR Apache-2.0` across all Rust crates, TypeScript packages, and transitive dependencies (enforced in CI via `cargo-deny` and license-checker)
- **Target Team:** 3 Founding Engineers (`Eng 1`: Rust Compiler / IR / Lowering, `Eng 2`: DO SQLite Runtime / CDE / Testing, `Eng 3`: TypeOracle / Vite 8 / `capnweb` RPC / `@premierdev/ai` / CLI)
- **Governing ADRs:** [ADR-0002](../adr/ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0004](../adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0010](../adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0012](../adr/ADR-0012-differential-fuzzing-verification-and-roadmap.md), [ADR-0016](../adr/ADR-0016-public-api-frontend-testing-and-adoption.md), [ADR-0017](../adr/ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0018](../adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md), [ADR-0019](../adr/ADR-0019-wire-protocols-config-and-cli.md), [ADR-0020](../adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](../adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md)
- **North-Star Pitch:** *"Durable AI Agents & Human-in-the-Loop Workflows in 40 lines of TypeScript, $0 idle, 1-command deploy."*
- **Hard Release Gate (TTFD):** `npx create-premier` → `<20 ms` Vitest crash-recovery test → live Cloudflare Workers + DO SQLite deploy in **`<= 60 seconds`** wall-clock.

---

## 0. Non-Negotiable Architecture Invariants

Every PR merged during M1-M3 MUST preserve these invariants; CI enforces each automatically:

1. **License Purity:** `MIT OR Apache-2.0` only across every crate and package. Zero GPL/AGPL/LGPL/BSL/SSPL transitive dependencies.
2. **Decorator-Free Public API (ADR-0016 & ADR-0021):** `premier.cell(...)`, `premier.durable(...)`, `premier.durable.fn(...)`, `premier.worker(...)`, `premier.upgrade(...)`, `premier.schema<T>()`, `premier.error(...)`; context primitives `ctx.step(label?, fnOrOpts)` (supporting `{ run, compensate, retry, timeout, idempotencyKey }` + `ctx.onRollback(...)`), `ctx.mutate(...)`, `ctx.sleep(label?, duration)`, `ctx.waitEvent(label?, eventName, opts?)`, `ctx.uuid()`, `ctx.secret("KEY")`, `ctx.all` / `ctx.race` / `ctx.map`, `ctx.continueAsNew(...)`.
3. **Storage & Migration Watermark (ADR-0017):** Durable Object SQLite schema versioning MUST use synchronous `ctx.storage.kv.get("_premier:schema_watermark")` / `ctx.storage.kv.put("_premier:schema_watermark", ...)`. **`PRAGMA user_version` is strictly unsupported in DO SQLite and banned** (`PREMIER_E506` / CI grep gate). Raw `ctx.storage.sql` inside durable bodies is banned (`PREMIER_E303`); use typed Repository methods (`ctx.mutate`).
4. **Canonical Wire & Storage Codec (`Premier-CDE`, ADR-0007):** RFC 8949 §4.2 Deterministic CBOR (CDE) with Premier tags `40960`-`40968` + `Error.cause` lossy safe-coercion (max depth 5). Rust and TypeScript codecs share golden byte-for-byte test vectors ([PREMIER_CDE_WIRE_SPEC.md](PREMIER_CDE_WIRE_SPEC.md)).
5. **Shared-Isolate Memory Budget Caps (ADR-0015 & ADR-0021):** Alarm Pump enforces **`8 MiB` per-DO** buffered payload cap, **`32 MiB` isolate-wide** (`instanceEpoch`-tagged Isolate Memory Lease Table) cap across co-located DOs, and **`4 MiB`** in-DO streaming `CdeDecodeLimits.maxDecompressedBytes`.
6. **Thin Client RPC (ADR-0006 & ADR-0021):** `capnweb` native JSON HTTP Batch RPC + Standard Schema v1.1 (`@standard-schema/spec`). `@premierdev/client` MUST remain **`<= 15 kB` min+gzip** with **zero CBOR, zero deflate, and zero Node polyfills** in default browser bundles.
7. **Unified Compiler Session (ADR-0002 & ADR-0018):** Single Rust `napi-rs` v3 addon (`premier_native`) exposing `PremierCompilerSession` with Vite 8 `sharedDuringBuild: true` coordinating 4 Vite 8 environments (`client | worker | cell | container`), powered by `oxc 0.160.x`, `rolldown`, `sqlparser 0.64.0`, and `CorsaIpcOracle` (`tsgo --api`) / `TsrsInProcessOracle`.
8. **Deterministic Testing & Structured CLI (ADR-0016 & ADR-0019):** `@premierdev/testing` runs `<20 ms` in-memory SQLite Vitest suites via `createTestRuntime()` (`clock.advance("7d")`, `simulateEviction(handle)`). Every CLI subcommand (`dev`, `build`, `deploy`, `inspect`, `dlq`, `check`, `diff`) supports `--json`.

---

## 1. Exact Monorepo Directory Tree & Manifests

### 1.1 Repository Layout (Aligned with ADR-0012)

```text
Premier/
├── Cargo.toml                          # Rust workspace root (8 core crates + premier_cde)
├── Cargo.lock
├── deny.toml                           # cargo-deny: MIT/Apache-2.0 allowlist only
├── pnpm-workspace.yaml                 # pnpm v10 workspace (9 packages + examples + tests)
├── package.json                        # Root scripts, Node >=22.16 engine pin
├── turbo.json                          # Build/test/size-gate task graph
├── LICENSE-MIT
├── LICENSE-APACHE
├── crates/
│   ├── premier_oxc/                    # [1] Lock-step Oxc 0.160.x facade, UTF-8/UTF-16 LineIndex, diagnostics (E101-E517)
│   ├── premier_type_oracle/            # [2] TypeOracle trait, TsrsInProcessOracle + CorsaIpcOracle (tsgo --api), 16-variant STIR + Moore bisimulation
│   ├── premier_analyzer/               # [3] Effect lattice, Storable/Wire/Secret<T> checks (E101-E306), sqlparser 0.64.0 static SQL extractor (E504-E511)
│   ├── premier_ir/                     # [4] ANF-Lite, Small CFG IR, backward bitset liveness, EX_TABLE, $f.$loop, $f.$rng, $f.$rb (Saga LIFO)
│   ├── premier_lower/                  # [5] switch($f.$pc) lowering, FrameEffect, Standard Schema v1.1, Cap'n Web stubs, VLQ pcMap, inspect metadata
│   ├── premier_lock/                   # [6] types.lock v1 canonical 8-registry STIR, coinductive is_subtype Class A/B/C diff, Expand-and-Contract
│   ├── premier_lsp/                    # [7] Standalone `premier lsp` on tower-lsp-server 0.24.x (deferred full polish to v0.3; basic diagnostics in v0.1)
│   ├── premier_native/                 # [8] napi-rs v3 bindings (PremierCompilerSession, sharedDuringBuild, single-flight DashMap IR cache)
│   └── premier_cde/                    # [9] Reference Rust RFC 8949 §4.2 Premier-CDE codec for golden byte-parity fuzzing & CLI inspect/replay
├── packages/
│   ├── core/                           # [1] @premierdev/core (<= 4 kB min+gzip)
│   ├── cde/                            # [2] @premierdev/cde (<= 4 kB min+gzip, zero-eval TS RFC 8949 CDE + deflate + Tags 28/29 & 40960-40968)
│   ├── client/                         # [3] @premierdev/client (<= 15 kB min+gzip, capnweb JSON + Standard Schema v1.1; zero CBOR/deflate!)
│   ├── runtime/                        # [4] @premierdev/runtime (<= 48 kB min+gzip, DO SQLite + KV watermark + 8/32 MiB Alarm Pump + Saga LIFO + Drizzle >=0.44.7)
│   ├── ai/                             # [5] @premierdev/ai (<= 8 kB min+gzip, durableGenerate, usd_nanos 2-phase ledger, needsApproval -> waitEvent)
│   ├── vite/                           # [6] @premierdev/vite (<= 12 kB min+gzip, Vite 8 Env API client|worker|cell|container, sharedDuringBuild: true)
│   ├── testing/                        # [7] @premierdev/testing (<= 18 kB min+gzip, createTestRuntime <20ms on node:sqlite)
│   ├── cli/                            # [8] @premierdev/cli (<= 35 kB min+gzip, dev/build/deploy/inspect/dlq/check/diff --json)
│   └── create-premier/                 # [9] create-premier (<= 6 kB min+gzip, zero-dep 60s TTFD scaffolder)
├── examples/
│   └── ai-approval-agent/              # 45-line Hero Demo App + 15-line <20ms Vitest test
├── tests/
│   ├── e2e/vertical-slice/             # 10 mandatory Week-4 vertical-slice integration tests (VS-01..VS-10)
│   └── fixtures/cde-vectors/           # Shared Rust <-> TypeScript Premier-CDE golden CBOR test vectors
├── scripts/
│   ├── check-bundle-sizes.mjs          # Hard min+gzip + forbidden-import CI gate
│   ├── check-invariants.mjs            # Forbids PRAGMA user_version & verifies MIT/Apache-2.0 SPDX headers
│   └── bench-ttfd.mjs                  # Automated 60-second TTFD stopwatch harness
└── .github/workflows/
    ├── ci.yml                          # Rust + TS + VS-01..VS-10 + bundle & license gates
    ├── release-napi.yml                # 8-target napi-rs prebuilt native binaries matrix
    ├── fuzz-nightly.yml                # 10k CFG differential fuzzer + 1M proptest CDE/STIR fuzzing
    └── bench-ttfd.yml                  # Live Cloudflare staging 60s TTFD canary
```

### 1.2 Root `Cargo.toml` (Pinned Late-2026 Crate Versions)

```toml
[workspace]
resolver = "2"
members = [
  "crates/premier_oxc",
  "crates/premier_type_oracle",
  "crates/premier_analyzer",
  "crates/premier_ir",
  "crates/premier_lower",
  "crates/premier_lock",
  "crates/premier_lsp",
  "crates/premier_native",
  "crates/premier_cde",
]

[workspace.package]
version = "0.1.0"
edition = "2024"
rust-version = "1.88"
license = "MIT OR Apache-2.0"
repository = "https://github.com/itz4blitz/premier"
homepage = "https://premier.dev"

[workspace.dependencies]
# --- Oxc 0.160.x Toolchain (MIT) ---
oxc_allocator    = "=0.160.0"
oxc_ast          = "=0.160.0"
oxc_codegen      = "=0.160.0"
oxc_diagnostics  = "=0.160.0"
oxc_parser       = "=0.160.0"
oxc_semantic     = "=0.160.0"
oxc_sourcemap    = "=0.160.0"
oxc_span         = "=0.160.0"
oxc_syntax       = "=0.160.0"
oxc_transformer  = "=0.160.0"
oxc_traverse     = "=0.160.0"

# --- Bundler, LSP & Native Bindings (MIT / Apache-2.0) ---
rolldown         = "1.0.0"
tower-lsp-server = "0.24.0"
napi             = { version = "3.8.2", default-features = false, features = ["napi9", "serde-json", "tokio_rt"] }
napi-derive      = "3.5.1"
napi-build       = "2.3.1"

# --- SQL Analysis (Apache-2.0) ---
sqlparser = { version = "=0.64.0", features = ["visitor"] }

# --- Core Data Structures & Crypto (MIT OR Apache-2.0) ---
arc-swap    = "1.7.1"
blake3      = "1.8.3"
bytes       = "1.11.0"
dashmap     = "6.1.0"
half        = "2.6.0"
indexmap    = { version = "2.13.0", features = ["serde"] }
miette      = { version = "7.6.0", features = ["fancy-no-syscall"] }
rustc-hash  = "2.1.1"
serde       = { version = "1.0.228", features = ["derive"] }
serde_json  = "1.0.149"
sha2        = "0.10.9"
smallvec    = "1.15.1"
thiserror   = "2.0.18"
tokio       = { version = "1.50.0", features = ["rt-multi-thread", "io-util", "process", "sync", "time"] }
tracing     = "0.1.44"

# --- Testing & Fuzzing (MIT OR Apache-2.0) ---
criterion = "0.7.0"
insta     = { version = "1.46.0", features = ["json", "redactions"] }
proptest  = "1.9.0"

[profile.release]
lto = "thin"
codegen-units = 1
opt-level = 3
strip = "symbols"
```

### 1.3 `pnpm-workspace.yaml` & Package CI Size Gates

```yaml
packages:
  - "packages/*"
  - "examples/*"
  - "tests/e2e/*"

catalog:
  "@cloudflare/workers-types": "^4.20261001.0"
  "@standard-schema/spec": "^1.1.0"
  "capnweb": "^0.4.0"
  "drizzle-orm": "^0.44.7"
  "typescript": "^5.9.3"
  "valibot": "^1.2.0"
  "vite": "^8.0.0"
  "vitest": "^4.0.0"
  "wrangler": "^4.15.0"
```

| Package | Hard CI Gate (min+gzip) | Forbidden Imports / Enforced Rules |
| :--- | :---: | :--- |
| `@premierdev/core` | `<= 4.0 kB` | Type-only `@standard-schema/spec`; zero heavy runtime deps. |
| `@premierdev/cde` | `<= 4.0 kB` | Zero deps, zero `eval`/`new Function`, 100% parity with `premier_cde` Rust vectors. |
| **`@premierdev/client`** | **`<= 15.0 kB` (HARD)** | **Zero `@premierdev/cde`/CBOR, zero deflate/pako/fflate, zero `node:*`, zero Drizzle.** Native `capnweb` JSON + Standard Schema v1.1 only. |
| `@premierdev/runtime` | `<= 48.0 kB` | Zero `PRAGMA user_version`; KV `_premier:schema_watermark`; 8 MiB/DO + 32 MiB/isolate Alarm Pump; Saga LIFO rollback. |
| `@premierdev/ai` | `<= 8.0 kB` | Split-plane durable LLM steps, integer `usd_nanos` 2-phase ledger (`_premier_ai_ledger`), `needsApproval` → `ctx.waitEvent`. |
| `@premierdev/vite` | `<= 12.0 kB` (JS) | Singleton `PremierCompilerSession` (`sharedDuringBuild: true`) across `client \| worker \| cell \| container`. |
| `@premierdev/testing` | `<= 18.0 kB` | Uses Node `>=22.16` built-in `node:sqlite` (zero `node-gyp`), `<20 ms` Vitest target. |
| `@premierdev/cli` | `<= 35.0 kB` (JS) | Every command (`dev`, `build`, `deploy`, `inspect`, `dlq`, `check`, `diff`) supports `--json` (ADR-0019). |
| `create-premier` | `<= 6.0 kB` | Zero third-party deps; scaffolds `ai-approval-agent` in `<300 ms`. |

---

## 2. Week-by-Week M1-M3 Engineering Plan (Weeks 1-12)

### Milestone 1 (Weeks 1-4): Compiler + Runtime Vertical Slice
- **Week 1:** Bootstrap 9-crate Rust workspace + `deny.toml` (MIT/Apache-2.0) + `pnpm` workspace; implement `premier_cde` + `@premierdev/cde` RFC 8949 §4.2 codec (including `Error.cause` lossy safe-coercion max depth 5) with shared golden vectors; bootstrap `premier_oxc` (`0.160.0`) + diagnostic catalog (`PREMIER_E101`-`E517`).
- **Week 2:** Implement `premier_type_oracle` (`TypeOracle` trait + `CorsaIpcOracle` over `tsgo --api` + 16-variant `PremierTypeIR`); implement `premier_analyzer` (`Storable`/`Wire`/`Secret<T>` checks + `sqlparser 0.64.0` static SQL extractor banning `PRAGMA user_version` and raw SQL in durable bodies); implement DO SQLite core tables (`ADR-0010`) + synchronous `ctx.storage.kv.get("_premier:schema_watermark")` boot (ADR-0017) + deterministic `ctx.uuid()` (`_premier_fibers.rng_seq`).
- **Week 3:** Implement `premier_ir` (ANF-Lite + Small CFG IR + backward bitset liveness + `EX_TABLE` + `$f.$loop` + `$f.$rng` + `$f.$rb` Saga LIFO) & `premier_lower` (`switch ($f.$pc)` emitter + `META` + `premier inspect` metadata); implement `premier_native` (`napi-rs` v3 `PremierCompilerSession` with single-flight `DashMap` IR cache) + `@premierdev/vite` 4-env plugin; implement Alarm Pump, Saga LIFO rollback, Drizzle `>=0.44.7` `MUTATE` atomic rollback, and `@premierdev/testing` (`createTestRuntime()` on `node:sqlite`).
- **Week 4 (M1 Exit Gate):** Wire `oxc` → `PremierCompilerSession` → `@premierdev/vite` → `capnweb` HTTP Batch RPC stubs; pass **all 10 vertical-slice integration tests (`VS-01`-`VS-10`)** deterministically in `<20 ms` median on Windows/macOS/Linux; `cargo deny check licenses` green; zero occurrences of `PRAGMA user_version`.

### Milestone 2 (Weeks 5-8): Concurrency, `@premierdev/ai`, 8/32 MiB Alarm Pump & Hero Demo
- **Week 5:** Complete `ctx.all`/`ctx.race`/`ctx.map` fiber-tree lowering & runtime `CANCEL` fan-out (proving `CANCEL` skips `catch {}` and drains `finally` + LIFO `$f.$rb`); implement `ctx.continueAsNew(...)` 2-phase generation handoff (`_premier_generations`); lock `@premierdev/client <= 15 kB` CI gate.
- **Week 6:** Enforce **8 MiB per-DO** + **32 MiB isolate-wide** (`instanceEpoch`-tagged Isolate Memory Lease Table) Alarm Pump caps + `4 MiB` streaming `maxDecompressedBytes`; launch `proptest` fuzzing (100k PR cases, 1M nightly) on `premier_cde` + `premier_ir` + Moore bisimulation STIR hashing; build `@premierdev/ai` (`durableGenerate`, `usd_nanos` 2-phase Reserve→Settle budget ledger, `needsApproval` → `ctx.waitEvent`).
- **Week 7:** Emit `wrangler.jsonc` automatically from `premier.config.ts` (auto-injecting `nodejs_als`, forbidding `max_instances` under `scheduling_policy: "durable_object"`, ADR-0019); build `premier dev`, `premier build --json`, `premier dlq --json`; build the **45-line Hero Demo App** (`examples/ai-approval-agent/`).
- **Week 8 (M2 Exit Gate):** Hero Demo runs end-to-end on real local `workerd` DO SQLite + browser `capnweb` UI and passes its 15-line `<20 ms` Vitest crash test; chaos kill-test `workerd` mid-step and mid-rollback with 0 duplicate side effects; 1,000-program differential fuzzer slice green on PRs.

### Milestone 3 (Weeks 9-12): Prebuilt `napi-rs` Binaries, 1-Command Deploy & 60s TTFD Launch
- **Week 9:** Stand up 8-target `napi-rs` v3 prebuilt binary CI (`win32`/`darwin`/`linux` × `x64`/`arm64`/`musl`); build `premier deploy --json` & `create-premier`; run live Cloudflare Workers + DO SQLite staging soak (1,000 workflows, 7-day alarms verified).
- **Week 10:** Optimize cold `PremierCompilerSession` init `<40 ms` & per-file transform `<8 ms` (`premier build < 2.5s`); polish `10,000-program` differential fuzzer to 100% pass (ADR-0012); harden OTel dual Span-Links across sleeps.
- **Week 11:** Freeze `v0.1` diagnostic catalog & `--json` schemas; complete 24-hour live staging chaos soak & `Secret<T>` security audit; run `bench-ttfd.mjs` on fresh Windows/macOS/Linux VMs with external alpha testers.
- **Week 12 (M3 Launch Gate):** **60-Second TTFD Gate green (`<= 60.0s`, target `<= 45s`)** across Windows/macOS/Linux from published npm packages (`npx create-premier` → `<20 ms` Vitest → live `*.workers.dev` HTTP 200); tag & launch `v0.1.0`.

---

## 3. Exact 10 First Vertical-Slice End-to-End Integration Tests (`VS-01`-`VS-10`)

| ID | Test File | Invariant Verified | Exact Trigger & Assertions |
| :--- | :--- | :--- | :--- |
| **VS-01** | `vs01-crash-mid-step.test.ts` | Crash mid-`ctx.step` recovery & O(1) resume | Inject crash immediately after `step("charge")` commits and before `step("ship")` completes; call `await rt.simulateEviction(handle)`. Assert `chargeCalls === 1` (never replayed), `shipCalls === 1`, result `{ charged: true, shipped: true }`, `<20 ms`. |
| **VS-02** | `vs02-sleep-7d-zero-idle.test.ts` | `ctx.sleep("7d")` virtual clock & $0 idle billing | Spawn workflow with `ctx.sleep("cooldown", "7d")`. Assert 1 DO alarm at `t0 + 604_800_000`; `await rt.clock.advance("7d")`. Assert `wakeCount === 2`, `intermediateAlarmPolls === 0`, `idleBilledMs === 0`. |
| **VS-03** | `vs03-wait-event-approval.test.ts` | `ctx.waitEvent` HITL + eviction + timeout | Advance `"3d"`, call `simulateEviction(handle)`, deliver invalid schema (assert `400` without waking DO), then deliver valid approval. Subtest B advances `"7d"` asserting deterministic timeout. |
| **VS-04** | `vs04-saga-lifo-cancel.test.ts` | Saga `compensate` + `ctx.onRollback` LIFO under `CANCEL` + crash mid-rollback | Run steps `A`, `B`, `C` (each with `compensate`) + `ctx.onRollback` inside `try { ... } catch {} finally { ... }`; trigger parent Nursery `CANCEL`; inject crash after `compensate:B` and evict. Assert `catch {}` was **skipped**, `finally` ran, exact LIFO log `["onRollback:C", "compensate:C", "compensate:B", "compensate:A"]` with zero duplicate compensations! |
| **VS-05** | `vs05-secret-leak-e301.test.ts` | `Secret<T>` live across suspension (`PREMIER_E301`) | Compile fixture holding revealed `Secret<string>` across `ctx.sleep("1m")` and fixture returning `Secret<string>` from `ctx.step`. Assert compile fails with `PREMIER_E301`; valid `SecretRef` (`ctx.secret("STRIPE_KEY")`) passed into `ctx.step` compiles cleanly! |
| **VS-06** | `vs06-non-storable-closure-e301.test.ts` | Non-`Storable` closure & `ReadableStream` across yield (`PREMIER_E301`) | Compile fixtures keeping `(x: number) => x * 2` and `new ReadableStream()` live across `ctx.step`. Assert `premier_analyzer` rejects both with `PREMIER_E301` naming exact symbol & non-`Storable` type; moving closure before/inside step passes cleanly. |
| **VS-07** | `vs07-uuid-deterministic.test.ts` | `ctx.uuid()` deterministic across crash via `_premier_fibers.rng_seq` | Generate `id1 = ctx.uuid()`, inject crash before `ctx.step("s1")` commits, restart. Assert `s1` observes byte-identical `id1` pre- vs post-crash, and subsequent `id2 = ctx.uuid()` has `id2 !== id1`. |
| **VS-08** | `vs08-error-cause-coercion.test.ts` | `Error.cause` non-`Storable` safe coercion (max depth 5) | Throw `new Error("Upstream 502", { cause: { status: 502, res: new Response(), fn: () => {} } })` from `ctx.step`. Evict & reload from SQLite. Assert `@premierdev/cde` never crashes, `err.cause.status === 502` preserved, and `res`/`fn` safely coerced without leaking handles. |
| **VS-09** | `vs09-drizzle-mutate-rollback.test.ts` | Drizzle `>=0.44.7` `MUTATE` atomic rollback + KV watermark | Run a `ctx.mutate` repository method executing 2 Drizzle inserts where the 2nd hits `UNIQUE` violation. Assert 0 rows committed, `_premier:schema_watermark` set in `ctx.storage.kv`, and **0 SQL queries matching `/PRAGMA\s+user_version/i`**. |
| **VS-10** | `vs10-premier-inspect-diff.test.ts` | `premier inspect --json` & `--diff` output | Inspect `examples/ai-approval-agent/src/refund.cell.ts`. Assert JSON reports exact 4 checkpoints (`assess-risk`, `hold-funds`, `await-mgr`, `capture`), live-slot table shows only `Storable` vars (0 `Secret<T>` live), and diff matches golden snapshot. |

---

## 4. The 45-Line Hero Demo App (`examples/ai-approval-agent/`)

### 4.1 `src/refund.cell.ts` (45 Lines - Copy-Paste Ready)

```ts
import { premier } from "@premierdev/core";
import { durableGenerate } from "@premierdev/ai";
import * as v from "valibot";
import { refundRepo, stripe } from "./lib";

const RefundInput = v.object({ orderId: v.string(), amountCents: v.number(), reason: v.string() });
const Approval = v.object({ approved: v.boolean(), managerId: v.string() });

export const RefundAgent = premier.durable(
  {
    name: "refund-agent",
    auth: { scopes: ["refunds:write"], tenantBind: "ctx.auth.tenantId" },
    input: RefundInput,
    events: { "manager-approval": Approval },
  },
  async (ctx, req) => {
    const txId = ctx.uuid();
    const stripeKey = ctx.secret("STRIPE_KEY"); // Storable SecretRef (key name only)
    const risk = await durableGenerate(ctx, "assess-risk", {
      model: "claude-sonnet-4-5",
      schema: v.object({ score: v.number(), summary: v.string() }),
      prompt: `Score refund $${req.amountCents / 100} on ${req.orderId}: ${req.reason}`,
    });
    const hold = await ctx.step("hold-funds", {
      retry: { maxAttempts: 3, backoff: "exponential" },
      run: ({ idempotencyKey, secret }) => stripe.hold(secret(stripeKey), req.orderId, req.amountCents, idempotencyKey),
      compensate: (h, { secret }) => stripe.release(secret(stripeKey), h.holdId),
    });
    ctx.onRollback("audit-rollback", refundRepo.record, { id: txId, status: "rolled_back", reason: risk.summary });
    const decision = await ctx.waitEvent("await-mgr", "manager-approval", { timeout: "7d" });
    if (!decision.approved) throw new Error("Manager declined");
    await ctx.step("capture", ({ secret }) => stripe.capture(secret(stripeKey), hold.holdId));
    await ctx.mutate("audit-refund", refundRepo.record, { id: txId, status: "refunded", reason: risk.summary });
    return { status: "refunded" as const, holdId: hold.holdId, riskScore: risk.score };
  }
);

export const refundApi = premier.worker(
  { name: "refund-api", auth: "authenticated" },
  {
    start: (ctx, input: v.InferInput<typeof RefundInput>) => RefundAgent.forTenant(ctx.auth, input.orderId).start(input),
    approve: (ctx, orderId: string, body: v.InferInput<typeof Approval>) =>
      RefundAgent.forTenant(ctx.auth, orderId).send("manager-approval", body),
    status: (ctx, orderId: string) => RefundAgent.forTenant(ctx.auth, orderId).status(),
  }
);
```

### 4.2 `test/refund.test.ts` (15-Line `<20 ms` Vitest Crash-Recovery Proof)

```ts
import { expect, test, vi } from "vitest";
import { createTestRuntime } from "@premierdev/testing";
import { RefundAgent } from "../src/refund.cell";
import { stripe } from "../src/lib";
test("survives crash during 6-day approval wait in <20ms", async () => {
  const holdSpy = vi.spyOn(stripe, "hold").mockResolvedValue({ holdId: "h_123" });
  await using rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_t" }, mockAi: { "assess-risk": { score: 0.2, summary: "Low risk" } } });
  const handle = await RefundAgent.start({ orderId: "ord_42", amountCents: 4900, reason: "Damaged" });
  await rt.clock.advance("6d");
  await rt.simulateEviction(handle);
  await rt.deliverEvent(handle, "manager-approval", { approved: true, managerId: "mgr_7" });
  expect(await handle.result()).toMatchObject({ status: "refunded", holdId: "h_123" });
  expect(holdSpy).toHaveBeenCalledTimes(1);
  expect(rt.metrics(handle)).toMatchObject({ idleBilledMs: 0, wakeCount: 2 });
});
```

---

## 5. CI/CD, Prebuilt `napi-rs` Matrix & 60s TTFD Gate

- **Prebuilt `napi-rs` v3 Matrix (8 targets):** `win32-x64-msvc`, `win32-arm64-msvc`, `darwin-arm64`, `darwin-x64`, `linux-x64-gnu`, `linux-arm64-gnu`, `linux-x64-musl`, `linux-arm64-musl`: zero Rust toolchain or `node-gyp` needed during `npm i`!
- **60-Second TTFD Stopwatch (`scripts/bench-ttfd.mjs`):** `npx create-premier` (`<= 3s`) + `pnpm i` (`<= 14s`) + `vitest run` (`<= 2.5s`, test `<20 ms`) + `premier build` (`<= 3.5s`) + `premier deploy` (`<= 15s`) + live HTTP 200 smoke (`<= 2s`) = **`<= 40s` target (`<= 60.0s` hard CI ceiling)**.
- **Forbidden-Import & Invariant CI Gates:**
  - `@premierdev/client` bundle scanned on every PR for forbidden imports (`cbor|pako|fflate|zlib|drizzle|node:|@premierdev/cde`) and byte ceiling (`<= 15,360 B` min+gzip).
  - Repo-wide grep gate banning `PRAGMA\s+user_version` outside `premier_analyzer` error tests.
  - `cargo deny check licenses` strictly allowing `MIT`/`Apache-2.0`/`ISC`/`BSD-2-Clause`/`BSD-3-Clause`/`Unicode-3.0` (`copyleft = "deny"`).
  - Nightly `proptest` (1M cases) + 10,000-program differential CFG fuzzer (ADR-0012).
