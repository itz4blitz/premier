# ADR-0024: Developer Tooling - `premier lsp`, Stateful `premier dev` HMR & Browser WASM Playground

> **Implementation in 0.1.3.** [Vite tests](../../packages/vite/test/app.test.ts) cover helper edits, durable plan changes and restart with sleeping SQLite executions. Changed plans retain immutable bundles under `.premier/state/v3` with a default limit of eight. A host can supply `isVersionActive` for pruning. Automatic reset, Class B migration and workerd loader integration remain separate work. The [language service](../../tests/e2e/compiler/adr-0003-0004-oracle-effects-and-guard.test.ts) follows unsaved dependencies.
>
> On [demo.premier.dev](https://demo.premier.dev/), **Local compiler** runs the [Rust compiler in WebAssembly](../../crates/premier_wasm/src/lib.rs) in a dedicated browser Worker. It checks edits, lowers the module, compares `types.lock` with the original template and encodes the example input as a `PC01` entry frame. The [packaged Worker test](../../apps/demo/test/wasm.test.ts) enforces the 1,800 KiB Brotli budget for the compiler, its Worker and the HTML shell. Monaco supplies TypeScript diagnostics and JavaScript emit separately from the Rust project oracle. Live runs execute only the deployed templates. The proposed browser SQLite sandbox, combined TypeScript oracle and browser crash simulation below remain design goals.

- **Status:** Proposed (v3 - Developer Tooling Specification)
- **Date:** 2026-12-09
- **Deciders:** Premier Compiler & DX Architecture
- **Depends On:** [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md), [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0018](ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md)
- **Workspace Scope:** `crates/premier_lsp`, `crates/premier_native`, `crates/premier_type_oracle`, `packages/vite`, `packages/vscode`, `apps/playground`

---

## 1. Context

Distributed TypeScript compilers succeed or fail on their inner developer loop. Three classic failure modes kill adoption:
1. **Slow or noisy IDE squiggles without 1-click fixes:** Synchronous type-checking of durability rules on every keystroke produces 300-1500 ms lag and cascading false positives on half-typed code.
2. **Destructive local dev reloads:** Standard `vite dev` / `wrangler dev` loops either wipe DO SQLite state on reload or crash sleeping workflows when frame schemas change.
3. **High first-touch friction:** Requiring a local Rust toolchain or Cloudflare login just to see a durable workflow compile, survive crashes, and diff `types.lock` kills top-of-funnel adoption.

---

## 2. Decisions

### 2.1 `premier lsp` (`crates/premier_lsp` on `tower-lsp-server 0.24.x`)

#### Two-Tier Debounced Pipeline & `Poison` Isolation
- **Tier 1 (Immediate, `<5 ms` p95, zero type-checker wait):** Updates `DashMap<Uri, Arc<DocumentSnapshot>>` (`LineIndex` UTF-16 ↔ UTF-8) → runs `premier_oxc` (`0.160.x`) parse + semantic scope → publishes syntactic diagnostics (`E102`, `E202`, `E204`, `E205`, `E211`, `E220`, `E230`, `E231`, `E240`-`E242`, `E304`, `E504`-`E506`, `E510`, `E515`) immediately while preserving prior Tier 2 diagnostics on untouched functions.
- **Tier 2 (Debounced `80 ms`, per-URI `CancellationToken`, `<30 ms` warm):** Cancels any superseded task → pushes incremental delta to `CorsaIpcOracle` (`tsgo --api` via `tsrs_api`) → runs full `premier_analyzer` (`Storable`/`Wire`/`Secret<T>` liveness, `sqlparser 0.64.0` + Drizzle tenant checks), `premier_ir`, `premier_cde` static byte estimate, and `premier_lock` diff against workspace `types.lock`.
- **`Poison` Isolation & Crash Resilience:** Partial edits produce `TypeFact::Poison` confined to the enclosing CFG block (suppressing false positives on incomplete expressions while analyzing sibling functions normally). Tier 2 runs under `catch_unwind`; if `tsgo --api` exits, `CorsaIpcOracle` auto-restarts with exponential backoff and degrades gracefully to Tier 1.

#### Catalog of 10 High-Leverage 1-Click LSP Quick-Fixes (`textDocument/codeAction`)

| # | Code | Trigger Pattern | 1-Click Minimal Span `WorkspaceEdit` Transform |
| :-: | :--- | :--- | :--- |
| 1 | `PREMIER_E101` | Raw `await fetch(...)` in `Durable` | Wraps in `await ctx.step("<derived-label>", () => fetch(...))` (label inferred from LHS binding or URL path). |
| 2 | `PREMIER_E202` | `Promise.all(items.map(async x => ...))` | Rewrites to `await ctx.map(items, async (x) => ...)` preserving parameter destructuring & types. |
| 3 | `PREMIER_E301` | `Secret<T>` live across suspension | Hoists `const keyRef = ctx.secret("KEY")` (`Storable` `SecretRef`) and resolves via `ctx.step(({ secret }) => ... secret(keyRef) ...)`. |
| 4 | `PREMIER_E301` | `Wire` handle (`Request`/`Response`/`RpcStub`) live across yield | Hoists `Storable` property extractions (`const { url } = req`) before suspension so the `Wire` handle dies prior to yield. |
| 5 | `PREMIER_E303` | Raw `ctx.storage.sql` inside durable body | Parses SQL via `sqlparser 0.64.0`, scaffolds a typed Repository method, and replaces the call with `await ctx.mutate(...)` (multi-file edit). |
| 6 | `PREMIER_E304` | TS `private`/`protected` on `RpcTarget` | Renames to ECMAScript `#private` and updates all `this.` references inside the class body. |
| 7 | `PREMIER_E306` | Exposed RPC missing explicit `auth` policy | Primary fix inserts `auth: "authenticated"`; secondary inserts `{ scopes: [...], tenantBind: "ctx.auth.tenantId" }`. |
| 8 | `PREMIER_E402` | `types.lock` Class B frame schema drift | Scaffolds `premier.upgrade(Workflow, { from, to, migrate(frame) { ... } })` pre-populated from `premier_lock::StructuralDiff`. |
| 9 | `PREMIER_E509` | Multi-tenant SQL/Drizzle missing `tenant_id` predicate | Injects `AND tenant_id = ${ctx.tenantId}` or Drizzle `and(cond, eq(tbl.tenantId, ctx.tenantId))`. |
| 10 | `PREMIER_W302` | Auto-generated suspension label (`labelKind: "auto"`) | Pins explicit semantic label (`ctx.sleep("trial-wait", "7d")`) to prevent line-reorder Class B/C drift. |

#### Live Inlay Hints, CodeLens & `premier-inspect://` Virtual Documents
- **Inlay Hints (`textDocument/inlayHint`):** Appends inline checkpoint badges:
  `⚡ checkpoint: "charge-card" | 3 live slots (~140 B) | Class A` (hover tooltip lists each live variable, type, and estimated `PC\x01` byte size).
- **CodeLens (`textDocument/codeLens`):** Above every durable workflow/Cell: `▶ Run in Virtual Clock (<20ms)` and `🔍 Inspect Lowered State Machine` (opens live-updating read-only virtual document `premier-inspect://<path>?symbol=<Name>&view=lowered|ir|cde` via custom request `premier/inspectDocument`).
- **Zero-Duplicate-Binary Editor Packaging:** Thin `<150 KiB` VS Code / Cursor / Open VSX extension (`packages/vscode`), Zed WASM extension, and Neovim `vim.lsp.config` all spawn workspace `node_modules/.bin/premier lsp --stdio` so LSP diagnostics stay 100% lock-stepped with `premier_native` and `types.lock`.

### 2.2 Stateful `premier dev` HMR (Zero Lost DO SQLite State)

- **Persistent Local State:** Local DO SQLite databases live under gitignored `.premier/state/v3/do/<ns>/<id>.sqlite` (WAL mode) alongside `.premier/state/v3/dev-lock.json` and `.premier/state/v3/bundles/<hash>/cell.mjs`: NEVER wiped on save (opt-in reset only via `premier dev --reset-state`).
- **Stateless vs. Stateful Reloads (`@premierdev/vite` Vite 8 Environment API, `sharedDuringBuild: true`):**
  - Edits to `client` or `worker` files hot-swap in `<50 ms` without touching DO SQLite handles.
  - Edits to `cell` / `durable` files run in-process `premier_lock::diff(&active_dev_lock, &next_lock)` (`<2 ms`):
    - **Class A:** Hot-swaps `workerd` cell module; sleeping frames & alarms resume seamlessly on the new code.
    - **Class B (with lens):** Hot-swaps module and applies the `premier.upgrade` lens lazily on next wake (`[hmr] Class B lens applied to 2 sleeping frames`).
    - **Class C (breaking dev edit):** Controlled by `devClassCPolicy: "pin" | "reset-execution"` (default **`"pin"`**): archives prior bundle into `.premier/state/v3/bundles/<old-hash>/cell.mjs` via local `workerd` `worker_loaders` (`maxPinnedDevRevisions: 8`, auto-pruned at 0 active frames) so active sleeping runs finish safely while new runs use latest code. `"reset-execution"` clears only incompatible rows in `_premier_executions` / `_premier_fibers` / `_premier_stack_frames` / `_premier_compensations` (atomically decrementing `_premier_blob_refs` for all dropped `blob_ids_json`!) **without touching user domain SQLite tables**.
- **Built-in Local Dev Dashboard (`http://127.0.0.1:8787/__premier`, stripped in prod):**
  1. **Live Fiber Tree Visualizer** (parent/child hierarchy, `pc` label, status, next alarm, decoded `PC\x01` live slots)
  2. **SQLite Table Inspector** (separating domain tables from `_premier_*` tables, read-only SQL runner, per-checkpoint row diffs)
  3. **Virtual Clock Scrubber** (`+1h`, `+1d`, `+7d`, `Jump to Next Alarm`)
  4. **Manual `waitEvent` Sender** (auto-typed JSON editor from `types.lock`)
  5. **DLQ Viewer & 1-Click Replay from Last Checkpoint**

### 2.3 Browser WASM Playground (`premier.dev/playground`, `<= 1.8 MiB` Brotli)

- **WASM Build (`wasm32-unknown-unknown`):** Compiles 6 core crates (`premier_oxc`, `premier_analyzer`, `premier_ir`, `premier_lower`, `premier_lock`, `premier_cde`) via `wasm-bindgen` (`opt-level = "z"`, LTO, `wasm-opt -Oz`, `sqlparser` pruned to SQLite).
- **Two-Phase Batched `TypeScriptCompilerApiOracle` (No `SharedArrayBuffer` / COOP-COEP needed):**
  1. Compiler Web Worker runs `premier_oxc` inside WASM for instant `<5 ms` Tier 1 diagnostics and emits `Vec<TypeQuery>`.
  2. In-worker pruned `ts.LanguageServiceHost` resolves the entire batch in one pass and hands `TypeFactTable` back into WASM for full lowering, `types.lock` diffing, and `PC\x01` encoding (`<35 ms` warm).
- **Zero-Server Interactive Proof:** Sandbox Web Worker runs browser-compiled `@premierdev/testing` + in-memory SQLite WASM + `VirtualClock`. Visitors edit the 45-line Durable AI Refund Agent, click **`Fast-Forward +6 Days`** and **`Simulate Crash`** (literally calling `worker.terminate()` mid-run and re-attaching persisted SQLite bytes!), and inspect lowered JS + color-coded `PC\x01` hex frames + live `types.lock` diffs at **$0 server cost**.
- **Hard CI Brotli Budget (`<= 1,800 KiB` Premier Core Bundle):** `premier_wasm.wasm` (`~520 KiB`) + SQLite WASM/`@premierdev/testing` (`~320 KiB`, background worker) + CodeMirror 6 UI (`~240 KiB`) + glue/CSS (`~100 KiB`) = **`~1,180 KiB`** (hard cap `<= 1,800 KiB`, excluding the lazily-loaded, CDN-cached `typescript.js` Web Worker fetched asynchronously in the background for Tier 2 full typechecking). Tier 1 syntax/CFG/lowering interactive in `<400 ms`.

---

## 3. Consequences & Verification

- **Positive:** Identical 6 Rust core crates power CLI, LSP, Vite HMR, and Browser WASM (zero drift); developers iterate on multi-day durable workflows without wiping DB state or waiting wall-clock days; browser playground proves crash durability in <10 seconds with zero install.
- **Verification:** LSP golden snapshot suite for all 10 quick-fixes + `Poison` fuzzing (`<5 ms` Tier 1, `<30 ms` warm Tier 2); real-`workerd` HMR integration tests across Class A/B/C edits; CI Brotli budget check (`<= 1.8 MiB`) + Playwright E2E crash-simulation test on `apps/playground`.
