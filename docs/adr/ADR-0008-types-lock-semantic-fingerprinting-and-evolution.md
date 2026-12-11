# ADR-0008: `types.lock`, Semantic Suspension Fingerprinting, Forward Lenses & Expand-and-Contract DB Gate

> **Status: largely implemented.** Canonical `types.lock` v1 generation (`premier lock-gen` / `crates/premier_lock`), RFC 8785 UTF-16 JCS integrity verification & repair (`lock-verify`, `lock-fix`), equi-recursive STIR Moore bisimulation + coinductive `is_subtype` (`LockStrict`), semantic suspension fingerprinting (`labelKind: "explicit" | "auto"`, `enclosingLoops`, `enclosingHandlers`, `META.labelToPc`/`targetLabelToPc`), Three-Class diff (`lock-diff` emitting `PREMIER_E402` / `PREMIER_E403`), Expand-and-Contract DB gate (`--db` emitting `PREMIER_E404` / `PREMIER_W302`), Security gate (`--security` emitting `PREMIER_E301` / `PREMIER_E306`), and runtime transactional pure forward upgrade lenses (`premier.upgrade`, transitive chains, 1:1 injective `labelMap`, encrypted R2 spillover hydration/re-spill, Saga safety) are implemented and tested end-to-end. Checked against the source on 2026-12-10.
>
> **Not yet in the codebase:** external cross-file `tsgo`/`CorsaIpcOracle` type resolution (Slice 5), `PremierVersionRegistry` 2-step `versions drain`/`prune` CLI (Slice 10), and Dynamic Worker legacy bundle archiving (`env.PREMIER_BUNDLES`).

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Evolution & Contract Architecture
- **Depends On:** [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md), [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0018](ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context

Upgrading long-lived workflows and AI agents without Temporal's `patched()` spaghetti or Trigora's hard-pinning dead end requires a compiler-checked contract lockfile that understands: (a) live variables at every suspension point, (b) enclosing control-flow AND exception-handler (`EX_TABLE`) nesting, (c) multi-frame return-type contracts, (d) security/auth/event contracts, and (e) shared DO SQLite Repository schemas.

---

## 2. Decisions

### 2.1 Canonical `types.lock` v1 Format

Committed to Git, canonically formatted (sorted keys, 2-space indent, LF), hash-anchored from `PremierTypeIR` Structural Type IR (STIR) - preserving branded `Secret<T>` and `Redacted<T>` markers (zero magic comments or TS decorators!). Tracks **eight top-level registries**:

1. **`types`**: Content-addressed STIR definitions (`t:<hash>`).
2. **`authPolicies` & `eventContracts`**: Default-deny auth policies (`internal | public | authenticated | scopes`), `tenantBind` assertions, and typed `waitEvent` contracts (`source: internal | principal | webhook | capability`, schema hash, webhook verifier ref) (ADR-0013).
3. **`rpcContracts`**: Wire contracts (`params`, `returns`, `errors`, `transport: batch | stream | channel`, `idempotent`, `signatureHash`) for `worker`, `cell`, and `container`.
4. **`repositories`**: Shared DO SQLite table schemas (`columns`, `sqliteType`, `nullable`, `default`, `indexes`) + typed Repository methods (`mode`, `params`, `returns`, `tenantBound: true`, `readsColumns`, `writesColumns`, `signatureHash`).
5. **`durableFunctions`** (including compiler-lifted synthetic combinator closures `$branch_N`, `$map_N`, `$retry_N` per ADR-0014): Keyed by `fnId` and **semantic suspension label** (mapped to `$pc` via `META.labelToPc`, ADR-0005), recording:
   - `label`, **`labelKind: "explicit" | "auto"`** (v3 - ADR-0016 & ADR-0018: optional labels like `ctx.sleep("7d")` record `"auto"`; inserting/reordering suspension sites above an `"auto"` label is automatically caught as Class B/C rather than silently shifting resume points!), `kind: "step" | "mutate" | "sleep" | "event" | "call" | "join" | "child"`
   - `liveVarSchemaHash`, `liveVars` (by canonical variable name, mapped via `META.liveSlotNames`)
   - **`returnTypeHash`** (awaited result STIR - enables mixed-version multi-frame upgrades, ADR-0014!)
   - `enclosingLoops`, **`enclosingHandlers`** (`try/catch/finally` depth + handler labels from `EX_TABLE`: fixes Class A misclassification!)
   - `predecessors`, `successors`, `repoDeps`, `cancelTimeoutMs`
   - Cell entries also record `jurisdiction?: "eu" | "fedramp"` (v3 - ADR-0021: changing a Cell's jurisdiction is a hard Class C breaking change!).
6. **`lenses`**: Registered compiler-verified pure Forward Frame Upgrade Lenses (`premier.upgrade`, zero dynamic IO).
7. **`pinnedVersions`**: Active legacy bundles archived in `env.PREMIER_BUNDLES` (`bundleHash`, `r2Key: "bundles/${bundleHash}.mjs"`, `manifestKey`, `abiVersion`, `compatibilityDate`, `pinReason`, `functions`, `requiredRepoMethods`, `requiredColumns`, `status: "active" | "draining" | "retired"`).
8. **`bundleSigningKeys`**: Pinned `ML-DSA-65` (NIST FIPS 204, `kty: "AKP"`) public-key `kid` fingerprints for manifest authenticity verification (ADR-0013).

### 2.2 Three-Class CI Classification (`premier diff` / `premier check`)

**Sound Subtyping Rules:**
- **Sleeping Frames (`V1` read by `V2`):** Covariant - requires `V1.liveVars[L] <: V2.liveVars[L]`.
- **Multi-Frame Return Contract (ADR-0014):** When caller `B` suspends at `kind: "call"` awaiting a Class C pinned callee `C`, Class A auto-upgrade on `B` ALSO requires `V1.returnType(C) <: V2.expectedReturnType(B, L)`.
- **RPC Contracts (Old caller → New callee):** Contravariant params (`Params_V1 <: Params_V2`), covariant returns (`Return_V2 <: Return_V1`).

**Three Disjoint Evolution Classes:**
1. **Class A - Auto-Upgradable (`AUTO_UPGRADE`, Exit 0, ~90% of deploys):** Every active label `L ∈ V1` exists in `V2` with identical `kind`, `enclosingLoops`, and **`enclosingHandlers`**, plus `V1.liveVars[L] <: V2.liveVars[L]` (and return subtyping for `call` sites). **Zero Dynamic Workers needed**: frame advances natively onto `V2` using `META.labelToPc` + `META.targetLabelToPc`!
2. **Class B - Transform-Required (`PREMIER_E402: FRAME_TRANSFORM_REQUIRED`):** Control-flow & `enclosingHandlers` skeleton preserved (or 1:1 injectively relabeled), but `V1.liveVars[L] </: V2.liveVars[L]`. Resolved by registering a statically verified pure **`premier.upgrade(Workflow, { from, to, migrate })`** lens (auto-typed from `.premier/versions/` generated from `types.lock`). Runtime hydrates spilled >512 KiB blobs first (ADR-0007), runs transitive `V1 → V2 → ... → Vk` purely, re-encodes, and commits atomically inside one `transactionSync`: **still zero Dynamic Workers needed!**
3. **Class C - Control-Flow / Handler Incompatible (`PREMIER_E403: CONTROL_FLOW_PIN_REQUIRED`):** An active label was deleted, split non-injectively, changed `kind`, or changed `enclosingLoops` / `enclosingHandlers`. Resolved via standard TS config **`pinVersion: { since: "<bundleHash>", reason: "..." }`** on `premier.durable({...})` (NO `@premier.pin` TS decorator!). CI emits a self-contained tree-shaken `bundles/${bundleHash}.mjs` + `ML-DSA-65`-signed (FIPS 204) `.manifest.json` (`abiVersion: 1`, `alg: "ML-DSA-65"`) into `env.PREMIER_BUNDLES`.

### 2.3 Two-Step Retirement & Expand-and-Contract CI DB Gate (`premier check --db --security`)

- **Hard Invariant:** Durable functions and pinned Dynamic Workers NEVER touch `ctx.storage.sql` (`PREMIER_E303`); shared SQLite mutations run exclusively via typed Repository methods / `ctx.mutate(...)` (ADR-0010, ADR-0014).
- **CI Security Gate (`--security`):** Fails (`PREMIER_E306`) on exposed RPCs lacking `auth`, raw `InternalDurableRef`/`DurableFn` on wire, `Secret<T>` across yields (`E301`), webhooks missing edge verifiers, or repo methods missing tenant binding.
- **CI Expand-and-Contract Gate (`--db`):**
  - *Expand* (`CREATE TABLE`, nullable/defaulted `ADD COLUMN`, `CREATE INDEX`, new/dual-write repo methods) is always allowed.
  - *Contract* (`DROP`/`RENAME COLUMN`, `DROP TABLE`, narrowing `NOT NULL`, breaking repo methods) fails with **`PREMIER_E404: CONTRACT_VIOLATION`** if ANY column/method appears in `⋃(nonRetiredPins.requiredColumns ∪ nonRetiredPins.requiredRepoMethods)`.
  - **Race-Free Two-Step Retirement (v3):** `premier versions drain <hash>` transitions status to `draining` (blocking new spawns) → `premier versions prune <hash>` verifies `0` live frames across `PremierVersionRegistry` (driven by crash-proof durable `0→1` / `1→0` SQLite→outbox version-presence transitions, ADR-0009, guaranteeing 7-day sleeping Cells are NEVER falsely retired!) **plus** a mandatory `drainGraceWindow >= 2 * syncInterval` (60s+) before flipping status to `retired` in `types.lock` and unlocking DB contractions!
