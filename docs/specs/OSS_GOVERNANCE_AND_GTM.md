# Premier Open-Source Governance, RFC Process, Contributor Onboarding & Public GTM Playbook

> **Status: design document, partly implemented.** In effect today: the dual license and DCO sign-off by convention. The RFC process, working groups, license gates, release policy and launch plan are intentions. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); a Rust codec crate (`premier_cde`, the codec is the TypeScript package `@premier/cde`); `premier_native` and `napi-rs` bindings; `celld` and `premier serve`; the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); the framework adapter packages; `packages/compiler-fuzz`; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Document Path:** `docs/specs/OSS_GOVERNANCE_AND_GTM.md`
- **Status:** Normative (Public Specification)
- **Applies To:** All crates, packages, CLIs, protocols, and community repositories under `premier.dev`
- **Aligned Decisions:** [ADR-0012](../adr/ADR-0012-differential-fuzzing-verification-and-roadmap.md), [ADR-0016](../adr/ADR-0016-public-api-frontend-testing-and-adoption.md), [ADR-0019](../adr/ADR-0019-wire-protocols-config-and-cli.md), [ADR-0021](../adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0022](../adr/ADR-0022-ecosystem-migration-and-adoption-guides.md)

---

## Table of Contents

1. [License & Open-Source Commitments](#1-license--open-source-commitments)
2. [SemVer, `types.lock` ABI & Runtime Compatibility Policy](#2-semver-typeslock-abi--runtime-compatibility-policy)
3. [RFC Process & Governance Model](#3-rfc-process--governance-model)
4. [Security Disclosure Policy (`SECURITY.md` Template)](#4-security-disclosure-policy-securitymd-template)
5. [Contributor Onboarding Map (`CONTRIBUTING.md` Guide)](#5-contributor-onboarding-map-contributingmd-guide)
6. [4-Stage Developer-First GTM & Community Playbook](#6-4-stage-developer-first-gtm--community-playbook)

---

## 1. License & Open-Source Commitments

Premier is built on a simple premise: **durable execution infrastructure should be as openly inspectable, embeddable, and forkable as your compiler and HTTP framework.** Developers bet long-lived production state on Premier; they deserve permanent, unambiguous legal guarantees.

### 1.1 Dual License (`MIT OR Apache-2.0`)

Every Rust crate, TypeScript package, CLI, language server, wire codec, and self-hosted runtime component in the Premier workspace is **100% dual-licensed under `MIT OR Apache-2.0`** at the user's option:

- **SPDX identifier:** `MIT OR Apache-2.0` in every `Cargo.toml` (`license.workspace = true`) and every `package.json` (`"license": "MIT OR Apache-2.0"`).
- **Covered surface (complete, no exceptions):**
  - **9 Rust crates:** `premier_oxc`, `premier_type_oracle`, `premier_analyzer`, `premier_ir`, `premier_lower`, `premier_lock`, `premier_lsp`, `premier_native`, `premier_cde`.
  - **13+ TypeScript packages:** `@premier/core`, `@premier/cde`, `@premier/client`, `@premier/runtime`, `@premier/ai`, `@premier/vite`, `@premier/testing`, `@premier/cli`, `create-premier`, `@premier/astro`, `@premier/react`, `@premier/tanstack`, `@premier/hono`.

### 1.2 No Source-Available Traps & No Paywalled Core

Premier makes three binding open-source commitments:

1. **Zero BSL, SSPL, Elastic License, or Delayed-OSS clauses.** Premier will never adopt source-available licenses or non-compete terms on the compiler, wire format, runtime, or self-hosted server.
2. **Zero paywalled core compiler or runtime features.** Features that make durable systems safe in production are **core open source**, including:
   - Static workflow analysis, IR lowering, and `premier lsp`
   - `types.lock` Class A/B/C verification and `premier.upgrade` pure forward lenses
   - Hibernatable `channel`, `premier.mcp` + Code Mode, and `premier.container`
   - Tiered Dynamic Worker Multiplexer and Expand-and-Contract DB migration gates
   - Self-hosted `premier serve` (`workerd` + `celld`), `eu`/`fedramp` jurisdiction routing primitives, OTel/DLQ exporters, and `premier replay --live-fork`
3. **Sustainable ecosystem model.** Optional commercial offerings built around Premier (such as managed control planes, 24/7 enterprise support SLAs, or turnkey compliance audits) live outside the core repository and never gate core language, compiler, or self-hosting capabilities.

### 1.3 Zero-CLA Contributions (DCO Only)

Premier does **not** require a Contributor License Agreement (CLA). Instead, Premier uses the **Developer Certificate of Origin (DCO 1.1)**:
- Contributors retain copyright and certify their right to contribute under `MIT OR Apache-2.0` via `git commit -s` (`Signed-off-by: Name <email>`). Today this is a convention that reviewers check by hand; no CI job or bot verifies the sign-off.

### 1.4 Automated License Hygiene (`cargo-deny` & JS License Gate)

> **Planned.** `deny.toml` is in the repository, but no CI job runs `cargo deny` and there is no `check:licenses` script.

- **Rust (`deny.toml` via `cargo deny check licenses advisories bans sources`):** Allow-list only (`MIT`, `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `Unicode-3.0`, `Zlib`, `BSL-1.0`, `CC0-1.0`); `copyleft = "deny"`; explicitly forbids `GPL-*`, `AGPL-*`, `LGPL-*`, `SSPL-*`, `BUSL-*`, `Elastic-2.0`.
- **TypeScript (`pnpm run check:licenses`):** Enforces the same permissive SPDX allow-list across every transitive runtime dependency.

---

## 2. SemVer, `types.lock` ABI & Runtime Compatibility Policy

Compatibility in Premier covers **four distinct contracts**:
1. **Public SDK & CLI APIs** (`@premier/*`, `premier` CLI)
2. **Premier-CDE Wire Format** (`PC\x01` binary envelope)
3. **Evolution Lockfile Schema** (`types.lock`, `schemaVersion: 1`)
4. **Archived Execution Bundle ABI** (`abiVersion: 1`)

### 2.1 Versioning Guarantees: `v0.x` vs. `v1.0+`

| Surface | Pre-1.0 (`v0.1` - `v0.9`) | Post-1.0 (`v1.0+`) |
| :--- | :--- | :--- |
| **SemVer Rules** | Breaking changes allowed on minor bumps (`0.x.0`); patch bumps (`0.x.y`) are strictly backwards-compatible bug/security fixes. | Strict SemVer 2.0.0. Zero breaking changes within a major version (`1.x.y`). |
| **Wire Format (`PC\x01`)** | `PC\x01` header frozen at `v0.1`; new type tags are strictly additive. | `PC\x01` decoders MUST remain backwards-compatible across all `v1.x` releases. A future `PC\x02` requires an RFC and a dual-decode transition period of at least **24 months**. |
| **`types.lock` (`schemaVersion: 1`)** | Additive optional fields permitted in minor releases; breaking schema changes ship with `premier lock migrate`. | `schemaVersion: 1` is frozen for all `v1.x`. Readers MUST ignore unknown additive fields. Any `schemaVersion: 2` requires an RFC and lossless automatic migration from `v1`. |
| **Archived Bundle (`abiVersion: 1`)** | Runtime preserves resume compatibility for at least `N-1` minor releases. | `abiVersion: 1` bundles produced by any `v1.x` compiler MUST execute and resume cleanly on any newer `v1.y` (`y >= x`) runtime. |
| **Deprecation Window** | Best-effort 1 minor release warning with codemod where feasible. | **Minimum 12-month deprecation window** (or 2 minor releases, whichever is longer) before removal in the next major version. |

### 2.2 Deprecation Protocol (Post-`v1.0`)
1. Inline `@deprecated` diagnostic with replacement API & removal date (`>= 12 months` out) in `premier lsp` and `premier build`.
2. Automated `premier migrate` codemod rule wherever statically expressible.
3. Documented before/after migration guide in `CHANGELOG.md` and `premier.dev/docs/migrations`.
4. Removal only on the next major version bump after the 12-month window expires.

---

## 3. RFC Process & Governance Model

### 3.1 Governance Evolution Path
- **Phase 1 (`v0.1` - `v0.6`): Core Maintainers & 3 Public Working Groups:**
  - **WG-Compiler:** `premier_oxc`, `premier_type_oracle`, `premier_analyzer`, `premier_ir`, `premier_lower`, `premier_lock`, `premier_lsp`
  - **WG-Runtime:** `premier_cde`, `premier_native`, `@premier/runtime`, `@premier/cde`, `premier serve` (`workerd` + `celld`)
  - **WG-Ecosystem:** `@premier/core`, `@premier/client`, `@premier/ai`, `@premier/vite`, `@premier/testing`, `@premier/cli`, `create-premier`, `@premier/astro`, `@premier/react`, `@premier/tanstack`, `@premier/hono`
- **Phase 2 (`v1.0+`): Technical Steering Committee (TSC):**
  - 5-7 elected maintainers on staggered 2-year terms; **max 40% single-employer cap** to guarantee vendor neutrality.
  - Additive RFCs use lazy consensus with a **10-calendar-day Final Comment Period (FCP)**; breaking ABI/wire/governance RFCs require a **2/3 TSC supermajority**.

### 3.2 Lightweight 5-Section RFC Template (`docs/rfcs/NNNN-kebab-title.md`)
1. **Summary & Motivation** (1 paragraph + `<= 25`-line before/after code example)
2. **Detailed Design** (TS/CLI syntax, compiler pass/IR/wire/ABI spec, diagnostic codes)
3. **Compatibility & Migration Impact** (Class A/B/C impact, suspended frame safety, `premier migrate` rule)
4. **Alternatives Considered & Unresolved Questions** (`>= 2` concrete alternatives)
5. **Verification, Fuzzing & Rollout Plan** (conformance vectors, `compiler-fuzz` + `proptest` invariants, latency/bundle budgets)

### 3.3 Mandatory Quality Gates for Every RFC Implementation
1. **`compiler-fuzz` Gate:** Targeted fuzz corpus seeds + 100k PR iterations / nightly continuous soak with 0 panics or hangs.
2. **`proptest` Invariant Gate:** Codec Rust↔TS parity, cross-OS `types.lock` byte determinism, and evolution soundness.
3. **Virtual-Clock Conformance Gate:** `@premier/testing` deterministic `<20 ms` replay/eviction coverage.
4. **Docs & Diagnostics Gate:** Documented diagnostic codes and `premier lsp` quick-fixes where applicable.

---

## 4. Security Disclosure Policy (`SECURITY.md` Template)

- **Private Reporting Only:** GitHub private vulnerability reporting (`https://github.com/itz4blitz/premier/security/advisories/new`) is the single channel. There is no security email address and no PGP key. [SECURITY.md](../../SECURITY.md) is the policy in force.
- **Response & Patch Targets (planned; SECURITY.md makes no response-time promise today):**
  - **Acknowledgement:** `<= 24 hours`
  - **Triage & CVSS v3.1 Classification:** `<= 72 hours`
  - **Critical Patch (CVSS 9.0-10.0):** `<= 7 days`
  - **High Patch (CVSS 7.0-8.9):** `<= 30 days`
  - **Medium / Low Patch:** `<= 90 days`
- **CNA & Coordinated Disclosure:** GitHub CNA CVE assignment, optional 24-72h embargoed pre-notification for registered self-hosted `premier serve` operators on Critical CVEs, and permanent recognition in the Premier Security Hall of Fame (`https://premier.dev/security/hall-of-fame`).

---

## 5. Contributor Onboarding Map (`CONTRIBUTING.md` Guide)

### 5.1 Build & Verify in 4 Commands (<5 Minutes)
```bash
git clone https://github.com/itz4blitz/premier.git && cd premier
pnpm install
cargo test --workspace
pnpm build:native && pnpm test
```

### 5.2 Module Ownership Matrix
- **Rust (`crates/`):** `premier_oxc`, `premier_type_oracle`, `premier_analyzer`, `premier_ir`, `premier_lower`, `premier_lock`, `premier_lsp` → `@premier-dev/wg-compiler`; `premier_native`, `premier_cde` → `@premier-dev/wg-runtime`.
- **TypeScript (`packages/`):** `@premier/cde`, `@premier/runtime` → `@premier-dev/wg-runtime`; `@premier/core`, `@premier/client`, `@premier/ai`, `@premier/vite`, `@premier/testing`, `@premier/cli`, `create-premier`, `@premier/astro`, `@premier/react`, `@premier/tanstack`, `@premier/hono` → `@premier-dev/wg-ecosystem`.

### 5.3 10 Curated "Good First Issue" Tracks
1. `premier migrate` Oxc AST codemod rules (Temporal, CF Workflows, Vercel WDK, Inngest)
2. Framework adapter hooks & bundle-size guards (`@premier/astro <= 4 kB`, React, TanStack, Hono)
3. `Premier-CDE` (`PC\x01`) Rust↔TS fuzz & conformance vectors
4. `premier lsp` one-click quick-fixes (wrapping raw `fetch`/`Date.now()`, scaffolding `premier.upgrade` lenses)
5. `@premier/testing` Vitest matchers (`toHaveSuspendedFor`, `toMatchCheckpoint`) under `<20 ms`
6. `premier inspect` terminal timelines & `--json` schemas
7. `types.lock` human-readable Class A/B/C diff & GitHub PR comment formatting
8. `premier.mcp` v2 + Code Mode reference tool recipes
9. `create-premier` starter templates & `<= 60s` deploy smoke verification
10. `premier.dev/playground` WASM presets & reproducible benchmark scripts

---

## 6. 4-Stage Developer-First GTM & Community Playbook

### 6.1 Always-On Interactive Infrastructure
- **`premier.dev/playground`:** Runs `premier_native` compiled to **WASM** + `@premier/testing`'s virtual clock completely in-browser (edit 40-line durable TS, click **Fast-Forward +3 Days**, inspect `premier_ir`, `PC\x01` hex frames, and `types.lock` diffs with zero login).
- **`premier.dev/cost`:** Open-source interactive cost calculator comparing `$0` idle hibernation math side-by-side against Temporal Cloud, Inngest, and Vercel WDK with every formula linked to source.
- **Community Hubs:** GitHub Discussions (RFCs/Q&A), Discord (`premier.dev/discord`), and deep engineering devlogs (`premier.dev/blog`).

### 6.2 Four Public Wedge Launches (Aligned with ADR-0021)

| Stage | Target | Flagship Showcase | Core Launch Artifacts |
| :--- | :--- | :--- | :--- |
| **Stage 1 (`v0.1`, M3)** | 90-Day Viral Wedge: *"Durable AI Agents & HITL Workflows in 40 lines of TS, $0 idle, 1-command deploy"* | **AI Refund Agent** (`examples/ai-approval-agent`, 45 lines + 15-line `<20 ms` Vitest test) | Show HN + 60s unedited terminal video (`npx create-premier` → `14 ms` test → `48s` deploy → `premier inspect`), `premier.dev/playground`, `premier.dev/cost` |
| **Stage 2 (`v0.3`, M6)** | Full-Stack Ecosystem & MCP: Hibernatable `channel`, `@premier/astro` (`<=4 kB`), `@premier/react`/`tanstack`/`hono`, `premier.mcp` v2 + Code Mode, `premier lsp` | **Astro Live Collab App** (`examples/astro-live-collab`) & `examples/mcp-code-mode` | VS Code / Open VSX `premier lsp` extension, CI `@premier/astro <= 4 kB` badge, deep-dive posts on zero-wake channels & Code Mode |
| **Stage 3 (`v0.6`, M10)** | Enterprise Evolution Moat: `types.lock` Class A/B/C, `premier.upgrade` forward lenses, Tiered DW Multiplexer, Expand-and-Contract DB gates, `premier.container` | **Zero-Downtime Subscription & Media Pipeline** (`examples/zero-downtime-evolution`) | Official `itz4blitz/premier-types-lock-action` GitHub Action, "Break & Fix a Sleeping Workflow" playground preset, Show HN systems post *"Why Durable Systems Break on Deploy #2"* |
| **Stage 4 (`v1.0` GA M15 + `v1.5` Replay)** | Sovereign Self-Hosting & Time Travel: `premier serve` (`workerd`+`celld`), `eu`/`fedramp` jurisdictions, OTel/DLQ, `premier replay --live-fork` | **Self-Hosted `workerd` Cluster** (`examples/self-hosted-workerd-cluster`, Docker/Helm + OTel/Grafana + `eu`/`fedramp`) | Elected TSC charter + `v1.0` 18-month LTS pledge, 3-5 production adopter case studies, 3-minute `v1.5` `premier replay --live-fork` demo |
