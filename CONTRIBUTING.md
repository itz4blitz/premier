# Contributing to Premier

Thank you for your interest in contributing to **Premier (`premier.dev`)**! Premier is a 100% open-source Rust + TypeScript project dual-licensed under **MIT OR Apache-2.0** (no BSL/SSPL, no CLA).

## Repository Layout

Premier is organized as a 9-crate Rust workspace and a TypeScript monorepo (see [V0_1_IMPLEMENTATION_BLUEPRINT.md](docs/specs/V0_1_IMPLEMENTATION_BLUEPRINT.md) and [OSS_GOVERNANCE_AND_GTM.md](docs/specs/OSS_GOVERNANCE_AND_GTM.md)):

### Rust Workspace (`crates/`)

| Crate | Responsibility |
| --- | --- |
| `premier_oxc` | Oxc `0.160.x` TypeScript/JavaScript parsing and AST extraction |
| `premier_type_oracle` | Read-only `TypeOracle` (`tsrs_api`/`tsgo`), 16-variant `PremierTypeIR`, and diagnostics |
| `premier_ir` | ANF-Lite, small CFG IR, and Moore-bisimulation STIR |
| `premier_analyzer` | Two-color effect lattice (`Async`/`Durable`), value kinds (`Storable`/`Wire`/`Secret`), and `sqlparser 0.64.0` validation |
| `premier_lower` | CFG lowering to `switch ($f.$pc)` state machines, Standard Schema v1.1 codegen, and `wrangler.jsonc` emission |
| `premier_lock` | Deterministic RFC 8785 JCS `types.lock` generation, coinductive `is_subtype` Class A/B/C diffing |
| `premier_cde` | Canonical Deterministic Encoding (`Premier-CDE` `PC\x01`) Rust codec and strict `DecodeProfile` |
| `premier_native` | `napi-rs` native bindings bridging Rust compiler passes to Node.js / Vite 8 Rolldown |
| `premier_cli` | `premier` CLI (`dev`, `build`, `check`, `deploy`, `serve`, `versions`, `restore`, `doctor`, `lsp`) |

### TypeScript Packages (`packages/`)

| Package | Responsibility |
| --- | --- |
| `@premier/core` | Decorator-free public DSL (`premier.cell`, `premier.durable`, `premier.webhook`, `premier.upload`, `Secret<T>`) |
| `@premier/client` | Lightweight typed Cap'n Web HTTP Batch, `channel` & `stream` browser client (`<= 15 kB` min+gzip) |
| `@premier/runtime` | Cell DO runtime, Alarm Pump, `instanceEpoch` lease table, `PremierOutboundGuard`, and 21-table SQLite engine |
| `@premier/cde` | Zero-dep, zero-`eval` TypeScript `Premier-CDE` codec (~3.5 kB), `DecodeProfile`, and `SealedRef` (`Tag 40964`) |
| `@premier/testing` | `<20 ms` Vitest local harness, `VirtualClock`, crash simulator, and deterministic fixtures |
| `@premier/vite` | Vite 8 Environment API plugin for compilation, stateful Class A/B/C HMR, and route precedence |
| `@premier/astro` | Astro integration and edge/SSR adapter (`<= 4 kB` min+gzip) |
| `@premier/ai` | Durable LLM split-plane steps (`usd_nanos` 2-phase ledger), HITL approvals, and `premier.mcp` v2 + Code Mode |
| `@premier/react` | React hooks, Suspense/streaming helpers, and channel bindings (`<= 4 kB` min+gzip) |

## Prerequisites & Local Setup

- **Rust:** latest `stable` toolchain (via `rustup`) with `rustfmt` and `clippy`
- **Node.js:** `22+` (LTS)
- **Package manager:** `pnpm` (version pinned via `packageManager` in root `package.json`)

```bash
git clone https://github.com/premier-dev/premier.git
cd premier
pnpm install
cargo build --workspace
```

## Running Tests & CI Merge Gates

Run the core test suites locally before opening a pull request:

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
pnpm test
pnpm lint
```

Every pull request must pass all CI merge gates before merging:

| Gate | Requirement |
| --- | --- |
| **Rust & TS Test Suites** | `cargo test --workspace` and `pnpm test` pass cleanly across all supported targets |
| **CDE TV/AV Parity** | All 12 Test Vectors (`TV-01`–`TV-12`) and 10 Adversarial Reject Vectors (`AV-01`–`AV-10`) produce byte-identical results across `premier_cde` (Rust) and `@premier/cde` (TypeScript) |
| **SQLite DDL & `types.lock` Verification** | Authoritative 21-table SQLite DDL (`17` partial indexes, `0` non-partial) and Draft 2020-12 `types.lock` schema validate cleanly |
| **`+1 rowsWritten` Budget** | Runtime storage benchmarks enforce the strict `+1 rowsWritten` write-amplification blocker |
| **Bundle Size Gates** | `@premier/client <= 15 kB` min+gzip; framework adapters (`@premier/astro`, `@premier/react`, `@premier/tanstack`) `<= 4 kB` min+gzip; Playground WASM core `<= 1.8 MiB` Brotli |
| **60s TTFD Gate** | End-to-end `create-premier` → Vitest → live deploy smoke suite completes in `<= 60` seconds |

## Pull Request Process & DCO 1.1 Sign-Off

1. Keep PRs focused, include regression tests for bug fixes, and update relevant ADRs or test vectors.
2. **DCO 1.1 Sign-Off Required (No CLA):** Every commit must include a Developer Certificate of Origin 1.1 `Signed-off-by:` trailer certifying that you have the right to submit the work under Premier's dual **MIT OR Apache-2.0** license:

```bash
git commit -s -m "feat(cde): enforce max nesting depth in DecodeProfile"
```

If you forgot `-s` on earlier commits, amend them with `git rebase --signoff main` before pushing.

## RFC Process (`docs/adr/`)

For breaking changes, wire/lockfile format changes (`Premier-CDE`, `types.lock`), new trust boundaries, or major architectural changes, open an RFC PR in `docs/adr/ADR-NNNN-short-title.md` before writing implementation code. Each RFC uses five required sections:

1. **Context & Problem Statement** — Motivation, constraints, and non-goals.
2. **Design & Architecture** — Proposed APIs, IR/wire changes, and affected crates/packages.
3. **Security & Trust Boundary Impact** — Explicit assessment across boundaries `B1`–`B6` (see [SECURITY.md](SECURITY.md)).
4. **Compatibility, Performance & Gate Impact** — Effect on `types.lock`, CDE TV/AV parity, `+1 rowsWritten`, bundle budgets, and 60s TTFD.
5. **Alternatives Considered & Rollout Plan** — Tradeoffs, migration path, and test strategy.

## Security & Community

- Never disclose security vulnerabilities in public issues or PRs; follow [SECURITY.md](SECURITY.md).
- Be respectful, constructive, and direct in reviews and discussions. All contributors are expected to uphold a welcoming open-source engineering environment.
