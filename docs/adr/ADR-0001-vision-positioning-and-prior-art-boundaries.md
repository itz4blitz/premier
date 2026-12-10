# ADR-0001: Vision, Positioning, Prior-Art Proof & Explicit Non-Goals

> **Status: design document, partly implemented.** In the code: the compiler and runtime core (CFG lowering, SQLite checkpoints, sagas, the test harness). Comparisons with other products describe the design; no figure here is measured. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); STIR and the Moore-bisimulation subtype checker; Rolldown integration; `celld` and `premier serve`.

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** Premier Core Architecture

---

## 1. Context & Problem Statement

By late 2026, the **single-machine** JavaScript/TypeScript runtime and build-tool wars are effectively consolidated:
- **Anthropic** acquired **Bun** (Dec 2025; rewritten in Rust in Bun 1.4).
- **Cloudflare** acquired **VoidZero** (Jun 2026: Vite 8, Vitest, Rolldown, Oxc, Vite+, and `tsrs`), **Deno** (Oct 2026: merging `celld` into `workerd` for self-hosted Workers & Durable Objects), **Astro** (Jan 2026), **Varlock** (Dec 2026), **Replicate** (Nov 2025), **Outerbase** (Apr 2025), **Arroyo** (Apr 2025 → Basin), **PartyKit**, and **Baselime**.
- **Vercel** acquired **NuxtLabs/Nitro** and **Better Auth** (Jul 2026); **Supabase** acquired **Turso** (Oct 2026); **Databricks** acquired **Neon** and **ElectricSQL/PGlite**.

Despite owning every raw runtime and build primitive of the post-Lambda edge cloud (`Oxc`/`Rolldown`/`tsrs`/`Vite+`, `workerd`/`celld`, SQLite Durable Objects & Facets, `Cap'n Web`, Dynamic Workers `env.LOADER`, and Containers `this.ctx.container`), **no unifying distributed TypeScript compiler or reified type plane exists**.

Building a real stateful web or AI-agent application today still forces developers (and AI coding agents) to manually stitch together four incompatible execution tiers (**Browser**, **Stateless Edge Worker**, **Stateful SQLite Actor Cell**, and **Heavy Linux Container**) across 10-15 files while enduring:
1. Manual REST/tRPC/WebSocket/Wrangler plumbing and duplicate runtime schema validation (Zod/Valibot) because TypeScript erases 100% of types at runtime.
2. Top-to-bottom deterministic **event-log replay** (Temporal, Restate, DBOS, Cloudflare Workflows, Vercel Workflow DevKit), which imposes fragile determinism rules and degrades on 500-1,000-turn AI agent loops.
3. Catastrophic **deploy-skew** when long-running workflows or sleeping stateful actors wake up days or months later against refactored code or migrated SQLite schemas.

---

## 2. Decision: The Four Pillars of `Premier` (`premier.dev`)

Premier is an open-source (MIT/Apache-2.0) Rust compiler and lightweight TypeScript runtime built natively on **Oxc + Rolldown/Vite 8 + `tsrs_api`/`tsgo`** that unifies four capabilities never previously combined:

1. **Pillar 1 - 4-Tier Capability-Placed Single-Codebase TS Compilation:** Compile one standard TypeScript module graph across **Browser (`client`) ↔ Edge Worker (`worker`) ↔ Stateful Actor Cell (`cell` / DO SQLite) ↔ Heavy Container (`container`)** using explicit typed capability placements - **zero string directives** (`"use server"`, `"use workflow"`) and **zero custom syntax/DSL**.
2. **Pillar 2 - Replay-Free O(1) Durable Continuations, Structured Concurrency & Effect/Value Safety:** Lower `premier.durable` / `premier.durable.fn` functions via AST → ANF-Lite → Small CFG IR → flat `switch ($f.$pc)` JS executing natively in V8/`workerd`, with structured concurrency (`ctx.all`, `ctx.race`, `ctx.map`, `ctx.retry` + shielded `CANCEL` `finally` unwind, ADR-0014), compile-time `Async` vs `Durable` effect coloring, `Storable` vs `Wire` / `Secret<T>` capability checking, and a 4-layer unbypassable hybrid `$premierFrame` runtime guard.
3. **Pillar 3 - Compiler-Synthesized Cap'n Web RPC, Default-Deny Auth & Dual Standard Schema v1.1:** Automatically generate promise-pipelined **Cap'n Web** HTTP Batch stubs, `stream` vs hibernatable `channel` transports, default-deny `ctx.auth` / HMAC-signed `SealedRef<T>` (ADR-0013), automatic TC39 `using` disposal, and zero-`eval` compile-time **Standard Schema v1.1** (`StandardSchemaV1` + `StandardJSONSchemaV1`) boundary validators.
4. **Pillar 4 - Reified Type Plane (`types.lock`) & Deploy-Safe Evolution:** Commit canonical Structural Type IR (STIR), auth/event contracts, wire contracts, Repository SQLite contracts, and semantic suspension-point fingerprints into `types.lock`; enforce 3-class CI evolution (**Auto-Upgrade** / **Typed Forward Frame Lens `premier.upgrade`** / **`pinVersion` + Tiered Dynamic Worker Multiplexer & Version-Sharded Offload**) plus CI **Expand-and-Contract** database protection.

---

## 3. Exhaustive Prior-Art Proof Matrix (Verified Dec 2026)

We audited every relevant OSS project, cloud platform launch, startup, and 2024-2026 PLDI/OOPSLA/OSDI paper. **Zero existing systems combine Premier's 4 pillars** (max overlap of any single system is ~24%):

| Closest Prior Art (Dec 2026) | Overlap % | What It Solves | Exact Missing Capabilities vs. Premier |
| :--- | :---: | :--- | :--- |
| **`Trigora` (`trigora.dev` / `@tcc-engine`)** | ~24% | Replay-free O(1) TS continuations ("TCC", ~0.06ms resume) for a restricted subset | Custom **BUSL-1.1** (non-OSS) `tcc-ir` Rust/WASM VM (not native V8/`workerd` JS); restricted `ts.subset.v1` with no shadow-stack npm interop; **strict artifact pinning only** (zero forward lenses or expand/contract); zero 4-tier splitting; zero Cap'n Web. |
| **Cloudflare Void (`void.cloud`, Oct 2026)** | ~22% | Vite/VoidZero → CF Workers full-stack binding inference & `void.lock.json` resource tracking | Convention-based Vite/dir routing only; zero durable continuations; zero `Async`/`Durable` coloring; no auto Cap'n Web stubs; `void.lock.json` tracks *infra resource IDs*, NOT continuation frame schemas or upgrade lenses. |
| **Vercel Workflow DevKit (`"use workflow"`)** | ~20% | Directive-based step extraction + AES-GCM replay log on Vercel Fluid Compute | String directives; **O(N) event-log replay** (not O(1) CFG continuations); no 4-tier DO/Container actor model; no Cap'n Web; no `types.lock` forward lenses. |
| **EffectfulJS (`@effectful/es-persist`)** | ~18% | Babel AST transform compiling JS async/generators to serializable continuations | Legacy slow Babel plugin; zero static `Async`/`Durable` or `Wire`/`Durable` type safety; no runtime shadow-stack guard; zero multi-tier splitting; zero Cap'n Web; zero `types.lock`/lenses. |
| **CF Workflows + `@cloudflare/dynamic-workflows`** | ~18% | DO SQLite step workflows + `WorkerLoader` per-tenant pinning | **O(N) deterministic replay**; manual step API; no compiler CFG lowering; no forward frame lenses; no `types.lock`. |
| **Effect Cluster (`@effect/cluster`)** | ~17% | Typed functional actors, workflows & `@effect/schema` | Requires full monadic Effect style (not standard imperative TS); runtime library (no Oxc/CFG compiler); replay/journal based; no 4-tier splitting or Cap'n Web. |
| **Encore.ts** | ~16% | Rust-parsed TS backend infra inference + API validation | Backend-only (no Browser tier, no CF DO/Container 4-tier); delegates durability to external Temporal (replay); no CFG continuations; no Cap'n Web; no `types.lock` lenses. |
| **Trigger.dev (v3/v4 CRIU)** | ~15% | Replay-free Linux container memory checkpoint/restore | Requires heavy Linux containers (cannot run in V8 isolates/browsers); snapshots opaque OS memory pages (**impossible to apply schema/frame upgrade lenses across deploys**); no 4-tier splitting or Cap'n Web. |
| **Project Think (`runFiber` / `ctx.stash`)** | ~12% | Manual sync SQLite checkpointing in CF Agents SDK | 100% manual developer `ctx.stash()` + hand-written `onFiberRecovered()` state machines; zero compiler lowering or static checks. |
| **Restate / DBOS / Resonate / Temporal / Inngest / RivetKit** | ~9-14% | Runtime durable execution / stateful actors | All replay/memoization-based runtime SDKs; zero Oxc CFG continuation lowering, zero static effect/value-kind checks, zero 4-tier splitting, zero Cap'n Web, zero `types.lock` lenses. |
| **Qwik / TanStack Start / Jitar / Electric Clojure / Unison** | ~10-15% | UI closure extraction (Qwik), 2-tier RPC (TanStack), JSON monolith split (Jitar), custom languages (Electric/Unison) | None target 4-tier Browser↔Edge↔DO↔Container standard TS with replay-free CFG durable continuations, Cap'n Web, and `types.lock`. |
| **Wasp / Darklang / Winglang / Service Weaver** | ~7-10% | Custom cloud DSLs/languages | **Empirical proof for standard TS:** Wasp's mid-2026 post-mortem (*"5 Years and $5M Later: Inventing a New Programming Language for Web Development Was a Mistake"*), Darklang's VC wind-down (2025), and Google archiving Service Weaver (Jun 2025) prove custom languages/DSLs fail adoption. |

---

## 4. Explicit Non-Goals (Scope Cuts Enforced Forever)

To keep Premier shippable by a 3-engineer founding team (4-month v0.1, 12-15 month v1.0) and avoid historical distributed-compiler graveyards (CORBA, Meteor, Qwik's lexical friction):

1. **NO custom syntax or language extensions**: 100% valid, erasable TypeScript.
2. **NO transparent CPS unwinding across arbitrary uncompiled `node_modules`**: explicit `Async` vs `Durable` coloring + `ctx.{all,race,map,retry}` + runtime shadow-stack guard instead (ADR-0004).
3. **NO Qwik-style implicit UI/DOM micro-closure serialization**: Premier splits *coarse distributed capability boundaries*, never React/Vue `onClick` closures.
4. **NO bidirectional Cambria lenses pretending to rewrite raw legacy SQL strings**: private frame state uses forward lenses (`types.lock`), while shared SQLite tables use typed Repository RPCs under CI expand-and-contract (ADR-0008).
5. **NO new UI framework, ORM, or JS engine**: stay UI-agnostic (React, Vue, Solid, Svelte, TanStack inside Vite 8) and DB-agnostic (raw DO SQLite, Drizzle, Kysely inside `cell`).
6. **NO Day-1 lowest-common-denominator AWS Lambda parity**: zero vendor lock-in is delivered via open-source self-hosted `premier serve` on clustered `workerd` + S3/R2/GCS (ADR-0011), preserving full access to DO SQLite, Cap'n Web, and Dynamic Workers.

---

## 5. Consequences

- **Positive:** Premier rides Cloudflare's exact 2026 strategic stack (`Oxc`, `Rolldown`, `Vite 8`, `tsrs`, `workerd`/`celld`, `Cap'n Web`, `Dynamic Workers`, `Containers`) instead of competing with it, while remaining genuinely self-hostable and OSS-portable.
- **Negative / Risks:** Tight engineering discipline is required on compiler diagnostics (must feel as helpful as `rustc`/Elm, never cryptic) and on tracking pre-1.0 Oxc / `tsrs` API evolution (mitigated by strict facade crates in ADR-0002 & ADR-0003).
