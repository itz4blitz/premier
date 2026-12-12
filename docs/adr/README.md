# Premier architecture decisions

This index reviews the local source on 2026-12-11. **Partial** means an executable part of the decision exists. **Building blocks** means related primitives exist without the proposed product API. **Design** means the main feature is absent. Each document opens with the implementation boundary. The body describes the proposed architecture, including performance targets. The [implementation review](../IMPLEMENTATION_REVIEW.md) links the critical guarantees to executable tests and lists the next release decisions.

## All 30 decisions

| Decision | Area | Local support | What remains |
| --- | --- | --- | --- |
| [ADR-0001](ADR-0001-vision-positioning-and-prior-art-boundaries.md) | Product direction | Partial | Complete placement across browser, Worker, cell and container remains a design. |
| [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md) | Compiler frontend | Partial | The plugin invokes the CLI. Native Rolldown hooks and the full placement pipeline are outstanding. |
| [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md) | Type analysis | Partial | The optional Corsa bridge has no production caller. Its protocol and semantic parity with TypeScript need integration tests. |
| [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md) | Effects and values | Partial | Dynamic callbacks and opaque types still require annotations or strict diagnostics. The subset needs differential coverage. |
| [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md) | Lowering | Partial | Nested durable call stacks and general JavaScript lowering remain outside the supported subset. |
| [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md) | Wire and schemas | Partial | The optional gateway handles Cap’n Web HTTP batches. Cells use signed Premier RPC. Generated capability targets, lifetime diagnostics and WebSocket interoperability remain open. |
| [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md) | Checkpoints | Partial | The Rust codec and cross-language conformance are pending. Custom blob stores must bound reads. |
| [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md) | Deploy safety | Partial | Strict builds can check an independent previous release lock. Retaining earlier code and validating lens registration remain host responsibilities. |
| [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md) | Version hosting | Design | Dynamic Worker placement, remote artifact retention and the versions drain and prune commands are absent. |
| [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md) | SQLite and outbox | Partial | Hosted facets and container orchestration remain open. External consumers must deduplicate deliveries. |
| [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md) | Self-hosting | Design | No supported clustered server, lease handoff, OCI adapter or serve and replay CLI is available. |
| [ADR-0012](ADR-0012-differential-fuzzing-verification-and-roadmap.md) | Verification | Partial | The 10,000-seed run covers a generated language subset. Broader fault injection and production cost measurements remain open. |
| [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md) | Access controls | Partial | Hosts own identity resolution, method authorization and egress enforcement. Helper exports alone do not apply those policies. |
| [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md) | Concurrency | Partial | General nested durable function stacks remain open. A branch cannot call continueAsNew. |
| [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md) | Operations | Partial | Measured production costs and fleet-wide operational objectives are unverified. |
| [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md) | Public API | Partial | Dedicated frontend adapters and a production Node host remain open. |
| [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md) | Repositories | Partial | Support is limited to checked SQL and adapter shapes. Live provider upgrade and recovery drills are still needed. |
| [ADR-0018](ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md) | IR and evolution | Partial | The native FFI layer and complete cross-package type resolution are pending. |
| [ADR-0019](ADR-0019-wire-protocols-config-and-cli.md) | Transports and CLI | Partial | Only Cloudflare config is generated. Some declared integration fields still lack emitters, and live probes need host endpoints. |
| [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md) | Agents and replay | Partial | Replay and live fork are library operations. There is no replay CLI or production isolation guarantee for arbitrary code. |
| [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md) | Residency and sagas | Partial | Global routing guarantees need deployed multi-region evidence. Custom stores have their own transport limits. |
| [ADR-0022](ADR-0022-ecosystem-migration-and-adoption-guides.md) | Adoption | Partial | Automated engine-specific migrations and dedicated framework adapters are pending. |
| [ADR-0023](ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md) | Schedules and limits | Partial | Cross-cell fairness and capacity under production load still need measurements. |
| [ADR-0024](ADR-0024-lsp-stateful-hmr-and-wasm-playground.md) | Editor and playground | Partial | State-preserving hot replacement and an in-browser WASM compiler remain open. |
| [ADR-0025](ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md) | Recovery | Partial | The host must configure the registry, coordinate restoration and verify reconciliation. No timed erasure, cloud restore or cluster failover is certified. |
| [ADR-0026](ADR-0026-observability-cost-attribution-and-doctor.md) | Observability | Partial | Live checks require operator endpoints. Estimated row costs are not a provider invoice. Export and recovery need production validation. |
| [ADR-0027](ADR-0027-webhooks-outbound-delivery-and-edge-gate.md) | Webhooks | Building blocks | The webhook authoring API, managed subscriptions and complete outbound delivery service are absent. |
| [ADR-0028](ADR-0028-static-assets-uploads-and-media-pipelines.md) | Assets and uploads | Design | The framework has no upload authoring API, immutable promotion or media processing service. |
| [ADR-0029](ADR-0029-per-tenant-fts5-and-hybrid-rag.md) | Search | Design | Tenant FTS, vector indexing, hybrid retrieval and agent memory are absent. |
| [ADR-0030](ADR-0030-composable-auth-rbac-and-sso.md) | Authentication | Building blocks | There is no integrated auth product, session service, SSO lifecycle or SCIM provisioning. |

---

## Canonical Diagnostic Code Registry (`PREMIER_E101`-`E519`, `PREMIER_W301`-`W302`)

> **Design registry.** This table reserves codes for the whole design. The compiler and runtime emit only a subset of them, and the runtime also emits named codes (`PREMIER_E_...`) that are not in this table. The codes the code emits today, with their meaning, are listed in [errors.mdx](../../apps/docs/src/content/docs/docs/errors.mdx). The tiers are design targets. Current analysis combines syntax, flow analysis and a project type oracle with partial coverage.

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

> **Design goals.** These rules describe the target architecture. Performance figures need reproducible measurements. See the [implementation review](../IMPLEMENTATION_REVIEW.md) for the behavior covered by tests.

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
