# ADR-0003: Read-Only `TypeOracle` (`tsrs_api` / `tsgo` IPC) & Standalone Companion LSP (`premier lsp`)

> **Implemented with a different default checker.** The in-process Rust oracle uses Oxc and supports unsaved editor overlays. For disk-backed projects the CLI can also query TypeScript 7 for unresolved boundary types, package exports and diagnostics. [Project oracle and editor diagnostics](../../tests/e2e/compiler/adr-0003-0004-oracle-effects-and-guard.test.ts) · [TypeScript 7 conformance](../../tests/e2e/semantic/tsgo.test.ts)

- **Status:** Accepted with implementation amendments
- **Date:** 2026-12-09
- **Deciders:** Premier Compiler & DX Architecture
- **Depends On:** [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md)

### Implementation amendments

The default `tsrs` configuration selects Premier's Rust implementation. It does not depend on the external `tsrs_api` crate. For a project with TypeScript 7 installed, use `typeOracle: { mode: "tsgo-ipc", tsconfig: "./tsconfig.json" }` in the Premier build config. Pass `--tsconfig ./tsconfig.json` to `premier check`, `premier compile` and `premier lock-gen` when invoking them directly. A strict build verifies its lock against the same checker configuration.

The [adapter](../../packages/cli/src/tsgo-bridge.ts) uses Microsoft's `typescript/unstable/sync` API to open a native snapshot and translates Oxc byte spans into UTF-16 positions. The native client owns the MessagePack connection. Rust and the adapter exchange private JSON frames over stdio. A missing project, an unavailable checker or a failed semantic request stops the command. The CLI checks diagnostics on entry files. Use the project’s normal TypeScript build for diagnostics across every file.

The [conformance suite](../../tests/e2e/semantic/tsgo.test.ts) pins TypeScript 7.0.2 separately from the workspace compiler and exercises a path alias, an exported declaration subpath, a re-export barrel, Unicode positions, a generic expression, lock drift and parity of generated code and replay hashes. The timing targets and additional transport options below are design goals.

---

## 1. Context

Premier's compiler MUST resolve real TypeScript types at semantic boundaries - including inferred types (`z.infer<...>`, Drizzle `InferSelectModel<...>`, generic return types, conditional types, and local variable types at suspension points) - to enforce `Storable` vs `Wire` safety (ADR-0004), generate Standard Schema v1.1 validators (ADR-0006), and compute canonical Structural Type IR for `types.lock` (ADR-0008).

Two verified December 2026 constraints govern this layer:
1. **`isolatedDeclarations` alone is insufficient:** It only guarantees explicit annotations on *exports*; it cannot resolve inferred local variables inside `premier.durable` bodies or complex inferred generic types.
2. **Legacy TypeScript Language Service Plugins (`compilerOptions.plugins`) are DEAD under TypeScript 7 (`tsgo`):** Microsoft's native Go TS 7 LSP (`tsgo --lsp --stdio`) ignores legacy Node `tsserver` plugins completely.
3. **Two production native TS 7 type checkers exist and share an IPC protocol:**
   - **`oxc-project/tsrs`** (Apache-2.0, published on crates.io: `tsrs_api`, `tsrs_checker`, `tsrs_astnav`, `tsrs_api_transport`, tracking TS 7.1 RC, backed by Cloudflare & VoidZero - up to **5× faster** and **70-80% lower peak RSS** than `tsgolint`).
   - **Microsoft TypeScript 7 (`tsgo` / `tsc --api`)** exposing the Corsa MessagePack tuple IPC protocol (`[type, method, payload]`) over stdio / Unix socket / Windows named pipe.

---

## 2. Decisions

### 2.1 Own a Narrow, Read-Only 3-Method `TypeOracle` Trait (Zero Fork)
Never couple Premier's analyzer, lowering pass, or `types.lock` engine to `tsrs` or `tsgo` internal checker structs. Define a minimal read-only trait in `crates/premier_type_oracle`:

```rust
pub trait TypeOracle: Send + Sync {
    /// Resolve canonical PremierTypeIR for an expression or binding at an Oxc UTF-8 Span.
    fn type_of_span(&self, file: &Path, span: Span) -> Result<PremierTypeId>;

    /// Resolve declaration site (file + span + symbol flags) of the identifier at Span.
    fn symbol_decl(&self, file: &Path, span: Span) -> Result<Option<SymbolDecl>>;

    /// List exported value/type symbols of a resolved module path.
    fn module_exports(&self, file: &Path) -> Result<Vec<ExportedSymbol>>;
}
```

Every result is immediately normalized into Premier's own compact, **16-variant `PremierTypeIR`** interned in an arena and memoized per `(SnapshotId, FileId, Span)`:
1. `Null` · 2. `Undefined` · 3. `Boolean` · 4. `Number` · 5. `BigInt` · 6. `String` · 7. `Literal(bool|num|bigint|str)` · 8. `Tuple(Vec<PremierTypeId>)` · 9. `Array(PremierTypeId, readonly: bool)` · 10. `Object { props, indexSig?, nominalBrand? }` · 11. `Union(Vec<PremierTypeId>)` · 12. `Intersection(Vec<PremierTypeId>)` · 13. `RecursiveRef(TypeNodeId)` · 14. `StorableBuiltin(Date | RegExp | URL | Map | Set | Uint8Array | ArrayBuffer | TypedArray | Error | RegisteredError | InternalDurableRef | SealedRef | DurableFnRef | DurableDisposable)` · 15. `WireOpaque(RpcTarget | RpcStub | Stream | WebHandle | Secret | Function | ClassWithPrivate | UnknownWire)` · 16. **`Poison`** *(represents `tsrs`/`tsgo` error-recovered types mid-keystroke: absorbing/silent in `premier lsp` to prevent cascading `E101`/`E202`/`E301` flashes while typing, hard compile error in `premier check`/`build`!)*.

- **Fail-Closed Normalization Invariant:** Any unresolvable, opaque, `any`/`unknown`, or instantiation-depth-exceeded conditional/mapped type MUST normalize to `WireOpaque(UnknownWire)` (or `Poison` on type-checker errors) and **fail closed** under `PREMIER_E301` across durable suspension and wire boundaries - `TypeOracle` MUST NEVER silently promote an unknown or fallback type to `Storable`.

### 2.2 Dual Zero-Fork Implementations (`tsrs` Default + `tsgo` IPC Fallback)

1. **`TsrsInProcessOracle` (Default Primary Backend):**
   - Direct Cargo dependency on crates.io **`tsrs_api`**, **`tsrs_checker`**, and **`tsrs_astnav`** (Apache-2.0, zero fork, single static Rust binary, zero IPC).
   - Maintains a persistent `tsrs_api::Session` updated incrementally via `update_snapshot` on file changes, with in-memory virtual-FS buffer overlays (`callbackfs`) for unsaved editor files.
   - Maps Oxc UTF-8 `Span` → `LineIndex` offset → `tsrs_astnav` node → `checker.getTypeAtLocation(node)` / `getSymbolAtLocation(node)` / `getExportsOfModule(sym)`.
   - Latency: sub-microsecond to low-microsecond per query once snapshot is warm.

2. **`CorsaIpcOracle` (Official Microsoft `tsgo` Escape Hatch):**
   - Selected via `premier.config.ts` (`typeOracle: "tsrs" | "tsgo-ipc"`) and exercised continuously in Premier's dual-checker CI matrix.
   - Uses `tsrs_api_transport` (MessagePack tuple protocol `[type, method, payload]` over persistent stdio / Unix socket / Windows named pipe) to communicate with official `tsgo --api` / `tsc --api`.
   - **Boundary-Only Query Budget:** Because local IPC costs ~50-200 µs per unbatched query, Premier **ONLY queries `TypeOracle` at Premier semantic boundaries** (RPC params/returns, `cell` Repository signatures, `premier.durable` suspension-point live slots, `for..of` iterables, and cross-tier imports) - ~20-200 queries per Premier module, keeping even IPC mode in single-digit milliseconds per edit.

### 2.3 Standalone Companion LSP (`premier lsp`) on `tower-lsp-server`
- **Reject** legacy `tsserver` plugins completely.
- Ship a standalone Rust LSP subcommand **`premier lsp`** inside the main `premier` binary, built on **`tower-lsp-server` `0.24.x`** (`features = ["url-fluent-uri"]`) over stdio (matching `oxc_language_server`'s battle-tested architecture).
- Thin editor extensions (VS Code, Cursor, Zed, Neovim, Helix) spawn `premier lsp` alongside `tsgo --lsp`.

#### Strict Capability Partitioning (Zero Conflicts with `tsgo`)
- `tsgo --lsp` retains standard TypeScript completions, hover, goto-definition, rename, and base TS diagnostics.
- `premier lsp` advertises **ONLY**:
  1. **Diagnostics** (`source: "premier"`, codes `PREMIER_E101`-`E301` and `types.lock` evolution errors).
  2. **Code Actions** (`quickfix` and `source.fixAll.premier` returning pure LSP `TextEdit`s - never writing disk directly - e.g., *"Convert `arr.map` to `ctx.map`"*, *"Wrap raw `await` in `ctx.step(...)`"*, *"Scaffold `premier.upgrade` forward lens"*).
  3. **Additive Inlay Hints / CodeLens** (subtle tier badges `[client]` / `[worker]` / `[cell]` / `[container]` and `types.lock` status indicators).
- **LSP 3.17 Pull + Push Diagnostics:** Support `textDocument/diagnostic` (pull) when advertised by the client (VS Code / Cursor), with automatic fallback to `textDocument/publishDiagnostics` (push).

#### Two-Tier Editor Latency Pipeline & Mid-Keystroke Syntax Isolation
- **Function-Span Syntax Isolation:** If Oxc Tier 1 reports syntax errors inside one `premier.durable` function span, skip CFG/effect checks for *that span only* (preserving last-known-good hover/symbols) while continuing to check all intact functions in the same file.
- **Versioned Debounce Cancellation:** Debounce Tier 2 (50 ms) and cancel stale `tsrs` tasks by monotonic LSP `document_version`.

| Tier | Trigger | Engine | Latency Target | Diagnostics Delivered |
| :--- | :--- | :--- | :---: | :--- |
| **Tier 1 (Syntactic / Intra-File Semantic)** | Every keystroke (`didChange`) | Pure in-memory `oxc_parser` + `oxc_semantic` | **< 5 ms** | Fast `E102` (syntactic `ctx.*`), `E202`-`E205`, `E211`, `E220`, `E221`, `E230`, `E231`, `E240`-`E242`, `E304` (TS `private`/`protected` on `RpcTarget`) |
| **Tier 2 (Type-Aware + Lockfile)** | Debounced (50 ms) / Pull / Save | Shared in-process `TsrsInProcessOracle` (`Poison`-absorbing) + unsaved overlay FS + `types.lock` diff | **15-100 ms** | `E101`, authoritative `E102`, `E201`, `E210`, `E301` (`Wire`/`Secret` across suspension), `E303`, `E305`, `E306`, `E401`-`E404` + lens quick-fixes |

---

## 3. Consequences

- **Positive:** True Rust-speed type resolution (70-80% less RAM than Go/Node baselines), zero dependency on deprecated `tsserver` plugins, instant sub-frame red squiggles in VS Code/Cursor/Neovim, and full insulation from `tsrs` internal churn (~800 LOC adapter boundary).
- **Negative / Risks:** Any rare type-inference divergence between `tsrs` and official Microsoft `tsgo` could affect `types.lock` hashes - mitigated by running a dual `tsrs` vs `tsgo-ipc` conformance matrix in CI and treating `PremierTypeIR` normalization strictly deterministically.
