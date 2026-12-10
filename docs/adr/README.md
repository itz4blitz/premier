# Premier (`premier.dev`) - Architecture Decision Records (ADRs)

**Status: design documents.** These 30 ADRs describe the intended design. They are not a description of the code. Each ADR opens with a status line saying what is in the code today, and the Status column below summarises it: 19 are partly implemented and 11 are not implemented. None is implemented in full. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today. Scripts in `spec-simulations/` simulate parts of these designs; a passing simulation says the design is internally consistent, not that the feature exists. Related guides, also design-level: [Explained Simply](../EXPLAINED_SIMPLY.md), [Architecture Overview](../ARCHITECTURE_OVERVIEW.md), [FAQ](../FAQ.md), [Glossary](../GLOSSARY.md).

## Master ADR Index (30 ADRs)

| ID | Title | Layer | Status |
| :--- | :--- | :--- | :--- |
| [ADR-0001](ADR-0001-vision-positioning-and-prior-art-boundaries.md) | Vision, Positioning, Prior-Art Proof & Explicit Non-Goals | Strategy | Partly implemented |
| [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md) | Compiler Frontend: Oxc `0.160.x`, Custom CFG IR, Vite 8 Env API & `napi-rs` Hook Filters | Compiler | Partly implemented |
| [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md) | Read-Only `TypeOracle` (`tsrs_api`/`tsgo`), 16-Variant `PremierTypeIR` & `premier lsp` | Compiler / DX | Partly implemented |
| [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md) | Two-Color Effect Lattice, Value Kinds (`Storable`/`Wire`/`Secret`/`SecretRef`), `E222`/`E243` & Hybrid Guard | Semantics / Safety | Partly implemented |
| [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md) | AST → ANF-Lite → Small CFG IR → `switch ($f.$pc)`, `CompRecord 0..5`, Retry-Safe `$f.$loop`, `$f.$rng`, Liveness | Compiler Backend | Partly implemented |
| [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md) | Wire RPC (`capnweb` Native JSON), `stream` vs `channel`, Dual-Gate WS Revocation + 3m Lease Renewal & Standard Schema v1.1 | Wire / Interop | Partly implemented |
| [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md) | `Premier-CDE` (`DecodeProfile`, `40960`-`40968`), `4 MiB` Streaming Inflate & Key-Version-Isolated Monotonic R2 Spillover | Storage / Codec | Partly implemented |
| [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md) | `types.lock`, `labelKind` Semantic Fingerprinting, Forward Lenses & Expand-and-Contract DB Gate | Evolution / CI | Not implemented |
| [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md) | Tiered DW Multiplexer, Regional Tier B LRU, Split Executors (Secret-Broker) & `0→1`/`1→0` Presence | Runtime / Versioning | Not implemented |
| [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md) | Authoritative DO SQLite Schema (**13 Core + 8 Subsystem = 21 Tables**), `kv`+`sql` Atomicity, `_premier_compensations` | Runtime / State | Partly implemented |
| [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md) | Zero-Lock-In Self-Hosting (`premier serve` on `workerd`+`celld`), `OciContainerAdapter` & `premier replay` v1.5 | Deployment / Replay | Not implemented |
| [ADR-0012](ADR-0012-differential-fuzzing-verification-and-roadmap.md) | 10,000-Program Differential Fuzzer, MIT/Apache-2.0 Workspace Layout, CI Bundle Gates & 4-Stage Roadmap | Verification / Plan | Partly implemented |
| [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md) | Security Threat Model, Jurisdiction-Pinned `SealedRef`, Dual-Gate WS Revocation, Per-Tenant `tenant_salt` & `ML-DSA-65` | Security | Partly implemented |
| [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md) | Structured Concurrency, Durable Fiber Tree, Multi-Frame Stacks & Two-Phase `CANCEL` | Concurrency | Partly implemented |
| [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md) | Production Ops, 3.2×-7.7× Billing Optimization (modelled), `instanceEpoch`-Tagged Isolate Lease Table (`8/32 MiB`), OTel & Circuit Breakers | Ops / Scale | Partly implemented |
| [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md) | Unified `@premierdev/core` API, `@premierdev/client` (`<=15 kB`) / `@premierdev/astro`/`tanstack` (`<=4 kB`), `<20 ms` Testing | DX / API | Partly implemented |
| [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md) | Typed Repository Layer, Synchronous `_premier:schema_watermark` KV Boot, `sqlparser 0.64.0` & Drizzle `>=0.44.7` | Storage / ORM | Not implemented |
| [ADR-0018](ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md) | Rust `CfgIr`, Moore-Bisimulation STIR Subtyping (Ground-Only Memo), `DashMap` Guard-Drop FFI & RFC 8785 UTF-16 JCS | Compiler Spec | Partly implemented |
| [ADR-0019](ADR-0019-wire-protocols-config-and-cli.md) | Zero-Wake Hibernatable `channel` Protocol, Credit-Based `stream`/SSE, `premier.config.ts` → `cf` 1.0 `cloudflare.config.ts` & `--json` CLI | Wire / CLI | Partly implemented |
| [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md) | `premier.mcp` v2 + Untrusted Code Mode, True O(1) `continueAsNew` + Chunk Reaping, 2-Phase `@premierdev/ai` (`usd_nanos`) & `PRMR` | AI / Agents | Partly implemented |
| [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md) | Jurisdictional Residency (`eu`/`fedramp`), Smart Placement Guard, Promoted LIFO Sagas (`blob_ids_json`) & Memory Budgets | Compliance / Scale | Partly implemented |
| [ADR-0022](ADR-0022-ecosystem-migration-and-adoption-guides.md) | Ecosystem Migration & Incremental Adoption Guides (Temporal, CF Workflows, Vercel WDK, Inngest, Astro, Hono, TanStack, Next.js) | Adoption / Interop | Not implemented |
| [ADR-0023](ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md) | Durable V8-Verified DST/Dateline-Safe Cron (`premier.schedule`), Concurrency/Fair Queues/GCRA (`premier.limiter`), Debounce & Throttle | Scheduling / Flow | Partly implemented |
| [ADR-0024](ADR-0024-lsp-stateful-hmr-and-wasm-playground.md) | Developer Tooling: `premier lsp` 10 Quick-Fixes & Inlay Hints, Stateful `premier dev` HMR & `<=1.8 MiB` Browser WASM Playground | Tooling / DX | Partly implemented |
| [ADR-0025](ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md) | Disaster Recovery (Fail-Closed 30d PITR + 37d `DECRYPT_ONLY` & `min_active_kid`), `<60s` Fenced GDPR Shred & `<5s` Blue/Green `celld` | DR / Compliance | Not implemented |
| [ADR-0026](ADR-0026-observability-cost-attribution-and-doctor.md) | Observability (`premier.*` OTel, Closed Metric Labels), Eviction-Safe `usd_nanos` Cost Attribution & Read-Only `premier doctor` | Observability / FinOps | Not implemented |
| [ADR-0027](ADR-0027-webhooks-outbound-delivery-and-edge-gate.md) | Multi-Tenant Webhooks (`premier.webhook`), AEAD Per-Tenant Secrets, Atomic `HALF_OPEN` CAS & Split-Runtime `PremierOutboundGuard` | Webhooks / Events | Not implemented |
| [ADR-0028](ADR-0028-static-assets-uploads-and-media-pipelines.md) | Edge Static Assets, Full-Stack Route Precedence, Staging-to-Immutable `CopyObject If-Match` Uploads (`premier.upload`) & Media Pipelines | Assets / Media | Not implemented |
| [ADR-0029](ADR-0029-per-tenant-fts5-and-hybrid-rag.md) | Per-Tenant Full-Text Search (`FTS5`), Two-Tier Quantized Vector Retrieval, Hybrid RRF (`k=60`) & Co-Transactional Agent Memory | Search / RAG | Not implemented |
| [ADR-0030](ADR-0030-composable-auth-rbac-and-sso.md) | Composable Zero-Trust Edge Auth (`premier.auth`), CSRF/CSWSH, Sharded `UserSessionCell`/`ApiKeyCell`, Scoped API Keys & `<2s` SCIM | Auth / Security | Not implemented |

---

## Canonical Diagnostic Code Registry (`PREMIER_E101`-`E519`, `PREMIER_W301`-`W302`)

> **Design registry.** This table reserves codes for the whole design. The compiler and runtime emit only a subset of them, and the runtime also emits named codes (`PREMIER_E_...`) that are not in this table. The codes the code emits today, with their meaning, are listed in [errors.mdx](../../apps/docs/src/content/docs/docs/errors.mdx). The Tier column refers to the design's analysis tiers; the analysis in the code is syntactic.

| Code | Tier | Category | Authoritative ADR |
| :--- | :---: | :--- | :--- |
| `PREMIER_E101` | Tier 2 | Raw `Async` `await` inside `Durable` scope | ADR-0004 |
| `PREMIER_E102` | Tier 1 + Tier 2 | `Durable` op/call inside `Async`/`Sync` scope | ADR-0004 |
| `PREMIER_E201` | Tier 2 | `DurableFn` / durable closure widened to `Function`/`Promise`/`any`/`unknown` | ADR-0004 |
| `PREMIER_E202` | Tier 1 + Tier 2 | Durable closure passed to uncompiled HOF (outside `ctx.{all,allSettled,race,any,map,retry}`) | ADR-0004, ADR-0014 |
| `PREMIER_E203` | Tier 1 + Tier 2 | `DurableContext` (`ctx`) escapes to uncompiled fn / object / closure | ADR-0004 |
| `PREMIER_E204` | Tier 1 | `this` or `super` referenced inside durable scope | ADR-0004, ADR-0014 |
| `PREMIER_E205` | Tier 1 | `arguments` or `new.target` inside durable scope | ADR-0004, ADR-0014 |
| `PREMIER_E210` | Tier 2 | Suspending `for..of` over non-Array `Iterable` | ADR-0004, ADR-0005 |
| `PREMIER_E211` | Tier 1 | `for await..of` inside `Durable` scope | ADR-0004 |
| `PREMIER_E220` | Tier 1 | Shared mutable `let`/`var` captured across closure/concurrency/suspension | ADR-0004 |
| `PREMIER_E221` | Tier 1 + runtime freeze | Outer durable binding/object mutated inside `ctx.step` | ADR-0004 |
| `PREMIER_E222` | Tier 1 + Tier 2 | Block-level `ctx.retry` wraps single `ctx.step` or step reading `idempotencyKey` (move `{ retry }` onto `ctx.step`) | ADR-0004, ADR-0005 |
| `PREMIER_E230` | Tier 1 | `using`/`await using` across suspension in v0.1 | ADR-0004 |
| `PREMIER_E231` | Tier 1 | Abrupt `return`/`break`/`continue` inside durable `finally` | ADR-0005, ADR-0014 |
| `PREMIER_E240`-`E242` | Tier 1 | `eval`/`new Function` (`E240`), `with` (`E241`), or generator passed to `premier.durable*` (`E242`) | ADR-0004 |
| `PREMIER_E243` | Tier 1 | Ambient non-deterministic `Date.now()`/`new Date()`/`Math.random()`/`crypto.randomUUID()`/`performance.now()` in `Durable` | ADR-0004, ADR-0020 |
| `PREMIER_E301` | Tier 2 | `Wire` capability or `Secret<T>` live across suspension point (use `SecretRef` via `ctx.secret`) | ADR-0004, ADR-0013 |
| `PREMIER_E303` | Tier 2 | Direct raw `ctx.storage.sql` / `_premier_*` / `__cf_*` / `.$client` access | ADR-0008, ADR-0010, ADR-0017 |
| `PREMIER_E304` | Tier 1 | TypeScript `private`/`protected` method on `RpcTarget` (use `#private`) | ADR-0006 |
| `PREMIER_E305` | Tier 2 | Incoming `RpcStub`/callback escapes RPC method without `.dup()` | ADR-0006 |
| `PREMIER_E306` | Tier 2 / Security Gate | Exposed RPC missing explicit `auth` policy, raw `InternalDurableRef` on wire, or missing webhook verifier | ADR-0013 |
| `PREMIER_E311`-`E313` | Tier 1 / Tier 2 | Webhook safety: unverified raw body read (`E311`), non-`SecretRef` signing secret (`E312`), missing `StandardSchemaV1` payload (`E313`) | ADR-0027 |
| `PREMIER_E314`-`E316` | Tier 1 / Tier 2 | Upload safety: non-serializable `File`/`Blob`/`ReadableStream` in durable args (`E314`), missing/invalid `maxBytes`/`allowedMime` policy (`E315`), inline untrusted active MIME (`E316`) | ADR-0028 |
| `PREMIER_E317`-`E318` | Tier 1 / Tier 2 | Auth safety: mutating action/tool marked `auth: "public"` without explicit override (`E317`), checking `tenantId`/`roles` from untrusted body instead of host `ctx.auth` (`E318`) | ADR-0030 |
| `PREMIER_E401` | Tier 2 | Cross-tier runtime value cycle or inverted tier import (`cell -> client`) | ADR-0002, ADR-0014 |
| `PREMIER_E402` | CI / Tier 2 | `types.lock` Class B `FRAME_TRANSFORM_REQUIRED` (missing `premier.upgrade` lens) | ADR-0008, ADR-0018 |
| `PREMIER_E403` | CI / Tier 2 | `types.lock` Class C `CONTROL_FLOW_PIN_REQUIRED` (missing `pinVersion` or jurisdiction change) | ADR-0008, ADR-0018, ADR-0021 |
| `PREMIER_E404` | CI / Tier 2 | `types.lock` DB `CONTRACT_VIOLATION` (column/repo dropped while active pin depends on it) | ADR-0008, ADR-0017 |
| `PREMIER_E504`-`E517` | Tier 1 / Tier 2 / Boot | Repository & Migration diagnostics: async repo (`E504`), write in query (`E505`), forbidden SQL/`PRAGMA user_version` (`E506`), un-contracted dynamic SQL (`E507`), unknown col (`E508`), missing `tenant_id` (`E509`), nested tx (`E510`), runtime dynamic breach (`E511`), checksum drift (`E512`), host downgrade (`E513`), Drizzle/SQL drift (`E514`), CF 100-col/100-param/100KB limit (`E515`), Wrangler tag rewrite (`E516`), signature mismatch (`E517`) | ADR-0017 |
| `PREMIER_E518`-`E519` | Tier 1 / Tier 2 | Search/FTS5 safety: unsanitized raw `MATCH` string (`E518`), unbounded `FTS5`/vector query missing `LIMIT <= 100` or `tenant_id` filter (`E519`) | ADR-0029 |
| `PREMIER_W301` | Warning | `SELECT *` / `alias.*` expanded via `SchemaCatalog` (prefer explicit column list) | ADR-0017 |
| `PREMIER_W302` | Warning | Auto-generated suspension label (`labelKind: "auto"`: pin explicit label for long-lived upgrades) | ADR-0008, ADR-0024 |

---

## Fifteen Non-Negotiable Architectural Invariants (Cross-ADR Contract v5)

> **Design goals.** These are the rules the design sets for itself. Most of the mechanisms they name are not built, and the figures in them are targets, not measurements. See the Status column above for each ADR.

1. **100% Standard TypeScript & 100% MIT/Apache-2.0:** Zero custom syntax, zero string directives, zero TS decorators, DCO-only contributions, and zero BSL/SSPL dependencies.
2. **Explicit Boundaries & Default-Deny Auth:** Every entrypoint/schedule/limiter/webhook/upload defaults to `internal` / `private`; external calls require `ctx.auth`, Edge verification gate, or jurisdiction-pinned `kid`-tagged HMAC `SealedRef<T>` (`Tag 40964`, ADR-0013, ADR-0021, ADR-0027, ADR-0028).
3. **Zero Uncompiled-Frame Corruption & Retry-Safe Idempotency:** Static `PREMIER_E101`-`E517` + 4-layer hybrid `$premierFrame` guard; step-level `ctx.step({ retry })` NEVER increments `$f.$loop` so `idempotencyKey` stays 100% identical across retries; block-level `ctx.retry` wraps each attempt in an implicit sub-saga (ADR-0004, ADR-0005, ADR-0021).
4. **Zero `eval` / `new Function` in Runtime Code:** All validators, `@premierdev/cde`, and lowered state machines are 100% Cloudflare Workers CSP-safe.
5. **No Raw SQL Inside Durable Functions & Synchronous `kv`+`sql` Atomicity:** Shared SQLite mutations use synchronous typed Repository methods (`sqlparser 0.64.0`); cold-boot schema verification uses synchronous `ctx.storage.kv.get("_premier:schema_watermark")` (atomic with `transactionSync`, zero `PRAGMA user_version`), paired with same-turn `setAlarm()` + cold-wake `reconcileAlarm()` (ADR-0010, ADR-0017).
6. **Crash- & Concurrency-Proof Shared-Isolate Memory & Bundle Ceilings:** Alarm Pump capped at `8 MiB/DO` (`decompressedBytes * 2`) + isolate-wide **`instanceEpoch`-tagged Lease Table (`<= 32 MiB`, 30s TTL)** that stacks concurrent leases within an isolate instance and auto-evicts only stale epochs/expired TTLs; `maxDecompressedBytes = 4 MiB` streaming abort; Premier WS attachment budget `<= 2 KiB` (CF ceiling `16 KiB`); `@premierdev/client <= 15 kB`; adapters `<= 4 kB` (ADR-0015, ADR-0021).
7. **Regional Tier B LRU, Split Executors & Crash-Proof Version Accounting:** Reserved local DW hot slots (0-1) + LRU-evicting regional Tier B pool (2-5, zero `eu`/`fedramp` 7-version deadlock!) + Split Tier C (`PREMIER_LEGACY_EXECUTOR` via secret-broker RPC vs zero-secret `PREMIER_UNTRUSTED_EXECUTOR`) + durable `0→1`/`1→0` presence across `_premier_fibers UNION _premier_compensations UNION _premier_outbox UNION _premier_schedules (WHERE bundle_hash IS NOT NULL)` (ADR-0009, ADR-0020).
8. **Fail-Closed Residency & Strictly Monotonic Key-Version-Isolated R2 Spillover:** Every R2 upload uses a unique never-reused UUIDv7 `blob_id` at `${jurisdiction ?? "global"}/${cellIdHex}/${blob_id}`, per-blob HKDF subkey `K_blob`, fresh 96-bit AES-GCM nonce, immutable `AAD = (jurisdiction, cellIdHex, blob_id, 0x01, kid)`, strictly monotonic/terminal `PENDING → ACTIVE → DELETING` intra-Cell dedup on `(content_hmac, kid = active_key_version)` (never reviving `DELETING`; all `+1` before `-1` inside `transactionSync()`), fail-closed `PREMIER_BLOBS_EU`/`FEDRAMP`, and `placement: { mode: "off" }` on multi-jurisdiction Ingress Workers (ADR-0007, ADR-0021, ADR-0028).
9. **Dual-Gate Hibernation WS Revocation & Race-Proof 3m Lease Renewal:** `stream` vs `channel` (`setWebSocketAutoResponse`) checking auth on **BOTH** inbound `webSocketMessage()` AND outbound `ws.send()`, storing compact `WsAuthAttachment = { j, tid, uid, sid, k, ep, exp }` (`~200 B <= 2 KiB`), renewing `UserSessionCell.registerLease` every `~3m` with atomic `revoked_at IS NULL AND auth_epoch == clientAuthEpoch` check, and durable `_premier_outbox` logout/SCIM fan-out (ADR-0006, ADR-0013, ADR-0030).
10. **Cryptographic Provenance, Explicit `DecodeProfile` & `<2s` GDPR Crypto-Shredding:** Mandatory `WIRE_EXTERNAL | WIRE_SANDBOX | STORAGE_LOCAL` CDE profile (tested across all 12 TV + 10 AV vectors); `ML-DSA-65` (NIST FIPS 204) deploy-pinned `.manifest.json`; per-tenant revocable `tenant_salt` (`>= 37d` `DECRYPT_ONLY` rotation retention + `min_active_kid` pre-retirement barrier across R2 & `_premier_webhooks`; simultaneous `v1..vN` shred + fenced Tier-2 vector purge on Art. 17) enabling `<2s` crypto-shredding + `<60s` physical purge + `ML-DSA-65` erasure certificate (ADR-0007, ADR-0013, ADR-0025, ADR-0027, ADR-0029).
11. **Zero Fork & Sound Compiler Concurrency:** Lock-step Oxc `0.160.x`, `DashMap` `Arc<OnceCell>` guard-drop rule, ground-proved-only global subtype memo cache, RFC 8785 §3.2.3 UTF-16 JCS ordering in `types.lock`, and shared 6-crate `<=1.8 MiB` Brotli Premier WASM core playground (ADR-0002, ADR-0018, ADR-0024).
12. **Portable Core & `<5s` Self-Hosted Cluster Upgrades:** Zero `kv_namespaces` or `queues` across all 30 ADRs and 21 SQLite tables, ensuring 1:1 portability to `premier serve` (`workerd`+`celld`) with strict 3-step `preStop` cooperative S3 `If-Match` CAS handoff (`drain → WAL flush → (last_lsn, fencing_token)`) (ADR-0011, ADR-0023, ADR-0025, ADR-0027, ADR-0028, ADR-0029, ADR-0030).
13. **Execution-Scoped Promoted LIFO Sagas & True O(1) `continueAsNew`:** Dedicated `_premier_compensations` (`blob_ids_json`, `promoted_seq`) promoted by default (`onSuccess: "promote"`) across child frames & `ctx.all` join barriers; `CANCEL` (`t: 4`) skips `catch {}` and drains `finally` + LIFO compensations; `continueAsNew` (`t: 5`) fails fast before `t: 5`, performs an O(1) CAS swap with zero `_premier_events` bulk `UPDATE` (`visible_gen <= active_generation`), and chunk-reaps Gen `N` while decrementing `_premier_blob_refs` (ADR-0005, ADR-0010, ADR-0020, ADR-0021).
14. **Fail-Closed PITR, V8-Verified DST/Dateline Cron & 2-Phase `usd_nanos` FinOps:** `>= 31d` R2 soft-delete/Object-Lock floor, fail-closed regional `TenantKeyRegistry` cold-boot (`503` on RPC failure) + `RESTORED_PAUSED` quarantine + `PRMR` reconciliation, V8-ICU-verified `hourCycle: "h23"` anchored DST/dateline cron, atomic 2-phase Reserve→Settle `usd_nanos` LLM budgets, and real-time per-tenant COGS attribution + 12-check `premier doctor` (ADR-0020, ADR-0023, ADR-0025, ADR-0026).
15. **Executable Specs, Differential/Fuzz/Security/Cost & 60s TTFD Gates:** Executable SQLite 3.50.4 DDL (`21` tables, `17` partial indexes), Draft 2020-12 `types.lock` JSON Schema + JCS integrity proof, CDE TV/AV & DST suites, 10,000-program differential fuzzer, 24 security tests (`SEC-01`-`SEC-24`), `+1 rowsWritten` CI blocker, and `<= 60s` TTFD gate (ADR-0012, `docs/specs/`).
