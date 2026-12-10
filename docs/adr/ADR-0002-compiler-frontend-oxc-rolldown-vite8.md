# ADR-0002: Compiler Frontend - Oxc, Custom CFG IR, Vite 8 Environment API & `napi-rs` Hook Filters

> **Status: design document, partly implemented.** In the code: the Oxc parser frontend (`crates/premier_oxc`, oxc 0.162.0) and a small Vite plugin (`packages/vite`, developed against Vite 6). The compiler is a separate binary, `premier-compile`; there is no Vite 8 Environment API integration. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the type oracle (`premier_type_oracle`, `tsrs_api`, `tsgo`); `premier_native` and `napi-rs` bindings; Rolldown integration; `celld` and `premier serve`; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`).

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** Premier Compiler Architecture
- **Depends On:** [ADR-0001](ADR-0001-vision-positioning-and-prior-art-boundaries.md)

---

## 1. Context

Premier must parse, semantically analyze, effect-check, lower, and multi-target bundle a single TypeScript module graph into four distinct runtime environments (`client`, `worker`, `cell`, `container`) at sub-100 ms incremental dev speed with exact ECMA-426 source maps - **without forking Vite, Rolldown, or Oxc**.

Key verified December 2026 platform facts:
1. **Oxc** (`oxc-project/oxc`) publishes crates in lock-step `0.x` releases (`0.160.x` in late 2026, MIT licensed) with frequent breaking AST/API changes across minor versions.
2. **`oxc_cfg`** is a read-only, statement/jump-level CFG built on `petgraph::stable_graph::StableGraph` pointing back to `AstNodeId`s for linter reachability rules (`no-unreachable`, `no-fallthrough`). It has **no** ANF/three-address expression decomposition, **no** SSA/def-use value graph, and **cannot** be lowered back to JS AST.
3. **Vite 8** ships with **Rolldown** as its unified Rust bundler and matures the **Vite Environment API** (supporting arbitrary named environments beyond legacy `client`/`ssr`, validated by `@cloudflare/vite-plugin`).
4. **Vite 8 does NOT dynamically load arbitrary third-party native Rust `.so`/`.dll` plugins into Rolldown.** Native Rust plugins in Vite 8 are Rolldown's own built-in plugins compiled into Rolldown's `napi-rs` binary.

---

## 2. Decisions

### 2.1 Lock-Step Oxc Pinning Behind `premier_oxc` Facade Crate
- Pin all Oxc crates (`oxc_allocator`, `oxc_span`, `oxc_ast`, `oxc_parser`, `oxc_semantic`, `oxc_traverse`, `oxc_codegen`, plus `oxc_sourcemap`) to the **exact same workspace version** (`0.160.x`) and isolate all direct Oxc imports behind an internal facade crate `crates/premier_oxc`.
- **Span Encoding Invariant:** `oxc_span::Span { start: u32, end: u32 }` uses **UTF-8 byte offsets**. Maintain a cached per-file `LineIndex` converting UTF-8 byte spans ↔ UTF-16 code units cleanly whenever bridging to `TypeOracle` (ADR-0003) or LSP diagnostics.
- **Write-Tracking Nuance in `oxc_semantic`:**
  - Use `SemanticBuilder::new().build(&program)` for `Scoping` (`ScopeId`, `SymbolId`, `ReferenceId`, `Reference::is_write()`, `Reference::is_read()`).
  - Remember that `Read` and `Write` flags are **not mutually exclusive** (`x++`, `x += 1` set both), and property mutation (`obj.prop = 1`) registers as a `Read` of `obj`, NOT a `Write` of `obj`: Premier's mutation analyzer MUST inspect enclosing `AssignmentExpression` / `UpdateExpression` / `UnaryExpression(delete)` targets explicitly.

### 2.2 Dedicated Small Premier CFG IR (Do NOT Use `oxc_cfg` for Lowering)
- **Reject** using `oxc_cfg` as Premier's transformation IR.
- Build a dedicated, compact **Premier CFG IR** (`crates/premier_ir`, defined in [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md)) lowered from `oxc_ast` + `oxc_semantic::Scoping` + `TypeOracle`.
- Use `oxc_traverse` (`Traverse` + `TraverseCtx<'a>`) **only** for the final AST rewrite/codegen phase (injecting RPC stubs, stripping foreign-environment function bodies, inserting runtime imports while preserving `Scoping` validity).

### 2.3 Multi-Target Bundling via Vite 8 Environment API (`sharedDuringBuild: true`)
Define four named Vite 8 environments over one shared TypeScript module graph:

| Environment Name | Vite `consumer` | Target Runtime | Build Artifact |
| :--- | :--- | :--- | :--- |
| `client` | `'client'` | Browser ESM | Standard Vite 8 Rolldown browser bundle + Cap'n Web client stubs |
| `worker` | `'server'` | Cloudflare `workerd` (edge) | Stateless Worker entry + Cap'n Web server dispatch + Standard Schema guards |
| `cell` | `'server'` | Cloudflare Durable Object (`workerd`/`celld`) | Compiled DO classes + lowered `switch ($f.$pc)` state machines + Repository contracts |
| `container` | `'server'` | Node.js / OCI Container (`this.ctx.container`) | Heavy native/FFI container entrypoint + RPC handler |

**Plugin Lifecycle & Hook Strategy (`@premierdev/vite-plugin`):**
- Enable **`sharedDuringBuild: true`** (with `builder.sharedConfigBuild`) so ONE Rust `Arc<CompilerSession>` (holding parsed ASTs, `PremierTypeIR`, `TypeOracle` snapshot, and `types.lock` accumulator) stays alive across all 4 environment builds - eliminating 4× redundant parsing/type-checking.
- Orchestrate build order via Vite 8's **`buildApp(builder)`** hook in **two explicit phases** (fixing build-dependency ordering for `types.lock` and cross-cell manifests):
  - **Phase 0 (Whole-Program Analysis & Gate):** Run `TypeOracle` scan across the TS program → discover `\0virtual:premier/cell-registry`, `container-manifest`, `rpc-manifest`, and `repositories` → run `premier_ir` CFG + liveness analysis + cross-tier cycle check (`PREMIER_E401`) → diff against `types.lock` (failing fast on `PREMIER_E402`-`E404` or `PREMIER_E306` security violations before emitting any bundle).
  - **Phase 1 (Multi-Environment Emission):** Emit `cell` & `container` bundles (using Phase 0 manifests) → emit `worker` (wiring `cell`/`container` RPC stubs & edge auth/webhook gates) → emit `client` (wiring `worker` Cap'n Web stubs & stripping all server-only code).
- Use virtual modules (`\0virtual:premier/rpc-manifest`, `\0virtual:premier/cell-registry`, `\0virtual:premier/container-manifest`) resolved via per-environment `resolveId` / `load` hooks keying on `this.environment.name`.
- **Forbidden Removed Rollup Hooks:** Do NOT rely on `shouldTransformCachedModule`, `resolveImportMeta`, or `renderDynamicImport` (removed in Rolldown), nor legacy `{ ssr: true }` hook flags.

### 2.4 Hybrid `napi-rs` Native Bridge + Rolldown Rust-Side Hook Filters
Because Vite 8 does not load external Rust dynamic-library plugins into Rolldown:
1. Keep 100% of Premier's compiler (`premier_compiler`) in pure Rust with `rayon` thread-pool parallelism.
2. Expose a thin **`napi-rs`** native addon (`@premierdev/compiler-native`, `.node` prebuilt binaries for Win/macOS/Linux x64+arm64) wrapping `Arc<CompilerSession>`.
3. Guard per-file AST lowering hooks with **Rolldown Rust-side Hook Filters** broadened to capture ALL Premier & `capnweb` files, while **type-level validation (`PREMIER_E101`, `E102`, `E201`, `E301`, `E305`, `E306`, `E401`) ALWAYS runs in Phase 0's whole-program `TypeOracle` pass** (never bypassed by single-file regexes!):
   ```ts
   transform: {
     filter: {
       id: { include: /\.[cm]?[jt]sx?$/, exclude: /node_modules/ },
       code: {
         include: /@premierdev\/|capnweb|RpcTarget|premier\.(durable|cell|worker|container|upgrade|schema|error|topic)\b/,
       },
     },
     handler(code, id) {
       return nativeSession.transformModule(id, code, this.environment.name);
     },
   }
   ```
   *(Files importing a Premier module from another tier are also matched via Phase 0's resolved dependency graph so foreign-env call sites are rewritten to typed `WorkflowRef` / Cap'n Web stubs without invoking N-API on unrelated `node_modules`.)*
4. **Future Standalone Path:** If Premier later ships a zero-Node CLI bundler, the exact same Rust `CompilerSession` can directly implement `rolldown_plugin::Plugin` in-process with zero compiler rewrite.

### 2.5 Exact VLQ Source Map Preservation (`oxc_codegen` + `oxc_sourcemap`)
- Enable the `sourcemap` feature on `oxc_codegen` and pass `CodegenOptions { source_map_path: Some(path), .. }`.
- **Mandatory AST-Rewrite Invariant:** Every synthesized or lowered AST node produced during CFG lowering or stub injection MUST inherit the originating TypeScript AST `Span` (never `SPAN` / `0..0` for user statements).
- Return `{ code, map }` (from `oxc_sourcemap::SourceMap::to_json_string()`) from Vite's `transform` hook so Rolldown chains source maps cleanly via `ConcatSourceMapBuilder` (SIMD Base64-VLQ).

---

## 3. Consequences

- **Positive:** Native Rust parse/analyze/lower speeds; zero fork of Vite 8, Rolldown, or `@cloudflare/vite-plugin`; 95%+ of files bypass N-API crossings via Rust-side hook filters; seamless local `workerd` + HMR in `premier dev`.
- **Negative / Risks:** Updating lock-step Oxc `0.160.x` requires periodic facade updates in `premier_oxc`; cross-environment import leaks (e.g., browser importing a `cell`-only module directly) must be explicitly caught in `resolveId` and `premier_analyzer` with clear diagnostics.
