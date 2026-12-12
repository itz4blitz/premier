# ADR-0018: Rust Compiler IR, Equi-Recursive STIR Subtyping, `napi-rs` FFI & `types.lock` v1 Formal Schema

> **Implemented with binding amendments.** Rust provides control-flow analysis, recursive structural comparison and canonical lock fingerprints. Vite can share a native compiler session. Opt-in TypeScript 7 resolution follows imported package declarations into the lock. [Lock compatibility](../../tests/e2e/deploy/adr-0008-0018-lockfile-and-upgrades.test.ts) · [Native parity](../../packages/cli/test/native-session.test.ts) · [Cross-package locks](../../tests/e2e/semantic/tsgo.test.ts)

- **Status:** Accepted with implementation amendments
- **Date:** 2026-12-09
- **Deciders:** Premier Compiler & Verification Architecture
- **Depends On:** [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md), [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)
- **Full Rust Reference:** [RUST_COMPILER_IR_REFERENCE.md](../specs/RUST_COMPILER_IR_REFERENCE.md)

---

## 1. Context

ADR-0002 through ADR-0008 established the compiler architecture (`Oxc` + `Rolldown` + `tsrs_api`/`CorsaIpcOracle` + `types.lock`). Implementing the 8 Rust crates requires exact, unambiguous data structures and sound algorithms for four foundational boundaries:
1. **Canonical equi-recursive type hashing (`STIR`):** TypeScript supports mutually recursive interfaces (`Node → Edge → Node`) and structurally identical aliases (`A = { x: number, next?: A }` vs `B = { x: number, next?: { x: number, next?: B } }`). Naive DFS hashing loops infinitely or assigns different hashes to semantically identical types, breaking `types.lock` determinism.
2. **Coinductive structural subtyping (`is_subtype`):** Proving Class A (auto-upgrade) vs Class B (Expand-and-Contract) vs Class C (hard break) on recursive unions/intersections requires Amadio-Cardelli coinductive assumptions **with speculative backtracking** so failed union branches never leave poisoned assumptions in the cache.
3. **Small CFG IR (`premier_ir`):** The compiler needs a compact, serializable CFG intermediate representation between Oxc AST and JS codegen that natively encodes `EX_TABLE`, `CompRecord`, multi-frame child calls, `Promise.all`/`race` nurseries, `$rng` sequence counters, and LIFO Saga compensation scopes.
4. **Zero-copy `napi-rs` FFI (`premier_native` ↔ `@premierdev/vite`):** Vite 8's Environment API invokes plugin hooks concurrently across 4 environments (`client`, `worker`, `cell`, `container`) for the same source file. Copying ASTs or re-parsing 4× per module would destroy HMR speed.

---

## 2. Decisions

### 2.1 `PremierTypeIR` 16-Variant Arena & Equi-Recursive STIR Canonicalization (`premier_type_oracle`)

All type information returned by `tsrs_api` or `CorsaIpcOracle` (`tsgo --api`) is lowered into a compact, arena-allocated, interned graph (`TypeId(u32)`):
- **16 `TypeNode` Variants:** `Never`, `Unknown`, `Any`, `Poison(PoisonReason)`, `Primitive(PrimitiveKind)`, `Literal(LiteralValue)`, `Builtin(BuiltinType)` (`Date`, `RegExp`, `Uint8Array`, `ArrayBuffer`, `Url`, `Error`, `Map`, `Set`), `Array`, `Tuple` (prefix + optional rest + suffix), `Object` (UTF-8-sorted `PropSpec[]`, string/number index signatures, `exact`), `Union`, `Intersection`, `Function`, `Promise`, `Brand(BrandedType)`, `TypeParam`.
- **8 Nominal `BrandedType` Kinds:** `Secret(T)`, `SecretRef(name)` (v3: `Storable` key-name handle from `ctx.secret("KEY")`, never raw value), `Redacted(T)`, `InternalDurableRef(CellSym)`, `SealedRef(CellSym)`, `DurableDisposable(T)`, `RegisteredError { tag, payload }`, and user `Nominal { brand_id, inner }`.
- **Canonical Normalization Invariants:**
  - IEEE-754 `-0.0` normalized to `+0.0` via `CanonicalF64`.
  - Unions/intersections flattened, deduplicated, sorted by `StirHash`, and simplified (`T | never → T`, `T | unknown → unknown`, `T & never → never`, `true | false → boolean`).
- **Equi-Recursive Canonical Hashing Algorithm (Moore Bisimulation + Tarjan SCC):**
  1. Extract reachable subgraph from `root: TypeId`.
  2. Partition nodes into initial equivalence classes by local structural signature (discriminant, literal payload, property key set, flags).
  3. Iteratively refine partitions (**Moore partition refinement**, $O(E \log V)$) until fixpoint - collapsing unrolled cycles (`A = { next?: A }` and `B = { next?: { next?: B } }`) into the exact same equivalence class!
  4. Run **Tarjan's SCC** on the quotient DFA graph in topological post-order.
  5. Acyclic SCCs hash directly bottom-up; cyclic SCCs canonicalize via deterministic minimum-lexicographic root selection + 0-based De Bruijn μ-binders (`Mu` / `RecVar(depth)`).
  6. Domain-separate with `premier:stir:v1:` → `stir1:<64-lowercase-hex>`.

### 2.2 Coinductive `is_subtype(a, b, arena)` & Operational Soundness Proof

- **Speculative `AssumptionTrail` Backtracking & Ground-Only Global Memoization (v4):**
  - `SubtypeCtx` maintains a `visited: HashSet<(TypeId, TypeId)>` plus an undo trail (`Vec<(TypeId, TypeId)>`).
  - Before probing any speculative union/intersection branch (e.g., `A <: B1 | B2` trying `B1` first), record `checkpoint = trail.len()`. If the branch fails, pop and remove every assumption added since `checkpoint` before probing `B2`.
  - **Sound Global Memoization Rule:** Only commit **ground-proved** `(A, B)` verdicts (proofs that depended on zero active cycle assumptions) to the global subtype memo cache; cycle-dependent intermediate results stay strictly local to the current `AssumptionTrail` so false-positive subtype verdicts are mathematically impossible!
  - **Fail-Closed `LockStrict` Mode:** `Any` and `Poison` ALWAYS return `Err(SubtypeError::Poisoned)` in `SubtypeMode::LockStrict` (preventing silent unsoundness in `types.lock` upgrades), while `DevLsp` permits gradual typing with warnings.
- **Coinductive `Storable` & `Wire` Kind Predicates:**
  - Checked with cycle detection (`visited: HashSet<TypeId>`) returning exact field paths (`order.items[0].handler`) on failure (`E101`-`E105`).
  - `Secret<T>` fails both `Storable` and `Wire`; `SecretRef` passes `Storable` (stores only key name); `Redacted<T>` and `InternalDurableRef<T>` pass `Storable` but fail `Wire`; `SealedRef<T>` passes both; `Promise<T>` fails `Storable` but passes `Wire` (pipelined Cap'n Web promise!).
- **Operational Soundness Theorem (Class A vs Class B vs Class C):**
  An in-place deployment $V_1 \to V_2$ of a suspended frame $\sigma_1 = (L, \rho_1, \ell_1, \chi_1)$ is operationally sound iff:
  1. **Label Preservation:** $L \in \text{Labels}(V_2)$ (or mapped via `aliasOf` in `META.labelToPc`), AND if `labelKind == "auto"`, no suspension points were inserted/reordered above $L$.
  2. **Control-Flow Stack Identity:** `enclosingLoops(V1, L) == enclosingLoops(V2, L)` and `enclosingHandlers(V1, L) == enclosingHandlers(V2, L)`.
  3. **Covariant Frame Subtyping:** `Frame(V1, L) <: Frame(V2, L)` (width subtyping safely drops dead $V_1$ slots; every read in $V_2$ sees a valid value).
  4. **Covariant Await Result:** `AwaitResult(V1, L) <: AwaitResult(V2, L)`.
  5. **Covariant Function Return:** `Return(V2, f) <: Return(V1, f)`.
  6. **RPC Variance:** Contravariant params (`Params(V1) <: Params(V2)`), covariant return (`Return(V2) <: Return(V1)`), covariant errors (`Errors(V2) <: Errors(V1)`).
  - **Class A (`SafeAutoUpgrade`):** All 6 invariants hold directly + additive-only changes.
  - **Class B (`ExpandAndContractRequired`):** One or more invariants fail, AND every failure is covered by a verified `premier.upgrade` lens (`fromHash == oldFrameHash && toHash == newFrameHash`), `labelAlias`, or version-pinned handler in `types.lock.migrations`.
  - **Class C (`HardBreaking`):** Any uncovered invariant failure, any `Poison` in `LockStrict`, any Cell `jurisdiction` change, or any dropped/narrowed SQLite column (`!(OldCol <: NewCol)`).

### 2.3 Exact `CfgIr` Intermediate Representation (`premier_ir`)

Each durable function lowers to a `DurableFnIr`:
- **Typed Indices:** `BlockId(u32)`, `SlotId(u32)`, `Pc(u32)`, `LoopId(u32)`, `HandlerId(u32)`, `ExprId(u32)` (index into per-function ANF-Lite JS expression pool).
- **Basic Blocks & Terminators:** `Jump`, `Branch`, `Switch`, `Suspend(SuspendSite)`, `Return`, `Throw`, `PendingCompletion` (`CompRecord` dispatch for `finally` blocks).
- **`SuspendSite` Kinds:** `Step { label, label_kind, has_compensate }`, `Sleep`, `WaitEvent`, `ChildCall`, `NurseryAll`, `NurseryRace`, `NurseryMap`, `ContinueAsNew`, `OnRollback`.
- **Metadata Tables Emitted Directly from `CfgIr`:**
  - `EX_TABLE`: sorted `ExceptionRange { pc_start, pc_end, catch_pc, finally_pc, handler_id, skips_catch_on_cancel: true }`.
  - `LivenessMap`: exact `BitSet<SlotId>` live-in at each `Pc`, driving dead-slot nulling (`$f.$s[k] = undefined`) and minimal `Frame(V, L)` shape computation.
  - `RngCursor`: tracks `$f.$rng` increments for deterministic `ctx.uuid()` / `ctx.random()` across crashes.

### 2.4 Zero-Copy `napi-rs` FFI (`premier_native` ↔ `@premierdev/vite`)

The shipped [Node-API crate](../../crates/premier_napi/src/lib.rs) is named `premier_napi`. [`createCompilerSession()`](../../packages/cli/src/compiler-session.ts) loads the matching platform package. A per-build session caches up to 256 compiled results keyed by file, BLAKE3 source digest and strictness. A mutex protects lookup only, and a per-entry `OnceLock` prevents duplicate analysis under contention. Invalidation accepts entry or dependency paths. The session exposes generation, compilation and hit counters.

Ordinary Node buffers are borrowed for synchronous calls. Shared memory inputs are copied before parsing. JavaScript owns the output buffers, which are isolated from cached results to prevent mutation across Vite environments. The static CLI is available on systems without a compatible addon. Cross-package resolution with the optional TypeScript 7 checker is a disk-backed CLI feature described in [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md).

The original performance and API design follows.

- **Single Shared Session (`sharedDuringBuild: true`):** `@premierdev/vite` instantiates ONE `#[napi] pub struct PremierCompilerSession` shared across all 4 Vite 8 environments (`ViteEnvironmentKind::Client | Worker | Cell | Container`).
- **Single-Flight `ModuleIr` Cache (`DashMap` Shard-Lock Deadlock Guard, v4):** `DashMap<(Box<str>, [u8; 32]), Arc<OnceCell<Arc<ModuleIr>>>>` keyed by `(posix_module_id, blake3_source_hash)`. Lookup clones the `Arc<OnceCell>` and **drops the `DashMap` shard guard immediately BEFORE entering recursive module analysis**, eliminating same-shard deadlocks on cyclic/deep imports. When all 4 Vite environments invoke `transform_module` concurrently, Oxc parsing + Corsa type query + `CfgIr` lowering + liveness run **EXACTLY ONCE**; each environment executes only its fast target codegen pass.
- **Zero-Copy Buffers:** `source_utf8`, `source_map_bytes`, and `lockfile_bytes` cross N-API via `napi::bindgen_prelude::Buffer` (zero-copy ownership handoff to V8 external memory).
- **HMR Coherence:** `Phase0AnalyzeResponse.generation: u32` guards `transform_module` against stale HMR races; `invalidate_files(module_ids)` evicts dirty IR entries incrementally.

### 2.5 Canonical `types.lock` v1 Format & Determinism Rules (`premier_lock`)

`types.lock` v1 is a strictly canonical, git-merge-friendly JSON document with **8 top-level registries** (all `BTreeMap` for UTF-8 byte-lexicographic key ordering):
1. `types`: content-addressed `stir1:<64-hex>` → `LockStirNode` (dead-type GC'd on every write so only reachable types remain).
2. `workflows`: durable functions & `suspensionPoints` (including `labelKind: "explicit" | "auto"`, `frameHash`, `awaitResultHash`, `enclosingLoops`, `enclosingHandlers`, `liveSlots`, optional `aliasOf`).
3. `cells`: stateful Cells (`stateTypeHash`, `jurisdiction?: "eu" | "fedramp"`, `methods`, `channels`, optional `alarmHandler`).
4. `rpc`: Cap'n Web RPC contracts (`contractHash`, `paramsHash`, `returnTypeHash`, `errorUnionHash`, `authScope`).
5. `events`: typed signals / `waitEvent` contracts.
6. `tables`: persisted DO SQLite / Drizzle tables & columns (`primaryKey`, `columns` with `typeHash`, `nullable`, `hasDefault`).
7. `errors`: `RegisteredError` catalog (`payloadTypeHash`, `retryable`, `httpStatus`).
8. `migrations`: active Expand-and-Contract records (`Expand` / `Dual` / `Contract`, `fromHash`, `toHash`, `migratorHash`).

- **Domain-Separated SHA-256 Prefixes & RFC 8785 UTF-16 JCS Ordering (v4):** `stir1:`, `frame1:`, `fn1:`, `rpc1:`, `mig1:`, and top-level `integrity` (`lock1:<64-hex>` computed over minified **RFC 8785 JCS** JSON with `"integrity"` omitted). **JCS Key Comparator Rule:** `premier_lock`'s JCS serializer sorts object keys strictly by **RFC 8785 §3.2.3 UTF-16 code-unit order** (matching JS `Array.prototype.sort` on non-BMP `U+10000+` characters rather than Rust `BTreeMap` UTF-8 byte order) and encodes 64-bit integers as canonical strings, guaranteeing 100% Rust CLI ↔ JS runtime `lock1:` parity!
- **Zero Environmental Entropy:** UTF-8 without BOM, LF (`\n`), 2-space indent, POSIX `/` relative paths, no timestamps, no compiler version noise, no `Poison` nodes. Concurrent PRs touching different Cells/workflows produce disjoint git hunks; only `"integrity"` conflicts and is recomputed deterministically via `premier lock --fix`.

---

## 3. Consequences

- **Positive:** Guarantees bit-for-bit reproducible `types.lock` across macOS, Linux, and Windows CI; eliminates infinite loops on recursive TypeScript types; eliminates 4× redundant parsing across Vite 8 environments; provides a mathematically sound foundation for zero-downtime frame upgrades.
- **Negative / Trade-offs:** Moore bisimulation + Tarjan SCC adds ~600 LOC of non-trivial Rust graph code in `premier_type_oracle`, requiring property-based fuzz testing (`proptest`) against randomly generated cyclic type graphs (100k random graphs in CI).
