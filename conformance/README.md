# Premier Conformance & Executable Verification Suite

Zero-dependency **pure TypeScript** executable verification suite running natively on **Node.js 24+** (built-in `node:sqlite` + `node:crypto` + WebCrypto, zero npm packages, zero Python) proving Premier's 21-table SQLite DDL, runtime transactions, `FTS5` triggers, `types.lock` JSON Schema + RFC 8785 JCS integrity, Moore-bisimulation STIR math, V8 ICU DST/dateline cron resolution, `Premier-CDE` binary wire vectors, runtime primitives (`GCRA`, `WFQ`, `instanceEpoch` Memory Lease Table, `usd_nanos` 2-phase ledger), and Tier-1 `Int8 × Float32` vector scan budgets directly against `docs/specs/`.

## Run All 20 Gates (`~3 seconds`)

Requires **Node.js 24+** only (zero external packages):

```bash
node conformance/run_all.ts
```

## Automated Verification Gates

| Gate | Script | What It Proves |
| :---: | :--- | :--- |
| **1** | `run_all.ts` | Zero broken relative links across all Markdown ADRs, specs, and root docs |
| **2** | `run_all.ts` | Public OSS repository hygiene & zero private strategy leakage |
| **3** | `run_all.ts` | CBOR Tag `40964` (`SealedRef`) / `40965` (`SecretRef`) alignment & diagnostic uniqueness |
| **4** | `verify_sqlite_ddl.ts` | Authoritative 21-table DO SQLite DDL executes idempotently in real `node:sqlite` (`17` partial indexes, `0` non-partial, `0` `PRAGMA user_version`, `PRAGMA integrity_check = ok`) |
| **5** | `verify_sqlite_runtime_transactions.ts` | `_premier_blob_refs` rotation isolation & split workflow/domain refcounts (`continueAsNew`-safe!), `_premier_compensations` LIFO promotion, true O(1) `continueAsNew` zero-temp-B-tree seek, `_premier_webhooks` atomic `HALF_OPEN` CAS, and unindexed `_premier_executions` `+0 rowsWritten` billing deltas |
| **6** | `verify_search_and_fts5.ts` | Confirms SQLite implicit-`rowid` FK trap; proves explicit `doc_id INTEGER PRIMARY KEY` + `FTS5` triggers + `AFTER DELETE` vector cleanup + `VACUUM` + `integrity-check` + empty/adversarial query sanitizer + keyset scan plan |
| **7** | `validate_types_lock.ts` | Validates `docs/specs/types-lock.v1.example.json` (40 STIR types) against Draft 2020-12 `types-lock.v1.schema.json` + exact RFC 8785 JCS SHA-256 `lock1:` integrity hash |
| **8** | `verify_stir_and_jcs.ts` | Proves Moore-bisimulation equi-recursive equivalence (`ListA == unfolded ListB`), coinductive `is_subtype` with ground-proved-only memoization, and RFC 8785 §3.2.3 UTF-16 code-unit sorting (`U+10000 < U+E000`) |
| **9** | `verify_dst_v8.ts` | Proves `ADR-0023` anchored two-probe `hourCycle: "h23"` DST & dateline resolution in real V8 ICU across 10 nasty cases |
| **10** | `verify_cde_v8.ts` | Decodes all 12 normative hex vectors (`TV-01`–`TV-12`) and rejects all 10 adversarial vectors (`AV-01`–`AV-10`) + `DecodeProfile` gating + real AES-256-GCM AAD tamper check |
| **11** | `verify_cde_roundtrip_v8.ts` | Canonical `Premier-CDE` encoder produces 100% byte-for-byte matches on all 12 `TV-01`–`TV-12` hex vectors + 500-case key-shuffle & `-0.0` determinism fuzz |
| **12** | `verify_cfg_and_saga_v8.ts` | Proves replay-free O(1) `switch ($f.$pc)`, retry-safe `$f.$loop` idempotency, `CompRecord { t: 4 }` (`CANCEL` skipping `catch {}`), `ctx.all` join barrier + promoted LIFO sagas, and fail-fast `continueAsNew` before `t: 5` |
| **13** | `verify_runtime_primitives_v8.ts` | Fuzz-proves `GCRA` (0-write DDoS rejection + 5,000-arrival rate bound), Weighted Fair Queue (`3:1` fairness), `instanceEpoch` Isolate Memory Lease Table (`8/32 MiB`), and `usd_nanos` 2-phase Reserve→Settle + `AMBIGUOUS_ESTIMATE` |
| **14** | `bench_int8_vector_v8.ts` | Benchmarks `10,000 × 768-d` asymmetric `Int8 × Float32` cosine scan in real Node.js V8 (`< 15 ms` budget, zero `NaN` heap poisoning, strict `[-1, 1]` cosine bounds) |
| **15** | `verify_webhooks_crypto_v8.ts` | Real WebCrypto (`crypto.subtle`) Standard Webhooks v1 dual-secret HMAC-SHA256 + Ed25519 + 300s replay window + AEAD per-tenant webhook secrets + 12-vector `PremierOutboundGuard` SSRF matrix |
| **16** | `verify_crypto_shred_and_sealedref_v8.ts` | Real WebCrypto 3-layer HKDF key rotation (`DECRYPT_ONLY`), GDPR Art. 17 `tenant_salt` crypto-shredding + Ed25519 zero-PII erasure cert, `SealedRef` (`Tag 40964`) jurisdiction/purpose/expiry binding, and Ed25519 bundle manifest gate |
| **17** | `verify_drr_and_tier_b_lru_v8.ts` | Proves 9 active EU Class C historical versions + 500-fiber whale + 50 normal executions drain cleanly with peak `4/4` Tier B LRU slots, `0` global Tier C offload, and `0` starvation |
| **18** | `verify_celld_s3_cas_v8.ts` | Proves self-hosted `celld` S3 `If-Match` CAS fencing under unplanned `SIGKILL` (zombie `412` reject) and planned `<5s` 3-step `preStop` Blue/Green handoff (`drain → WAL flush → CAS` + LSN lag guard) |
| **19** | `verify_ws_dual_gate_and_auth_v8.ts` | Proves Dual-Gate passive WS revocation (`4401`), minute-2:59 lease-renewal race rejection, race-safe `kick` preserving newer sessions, Cookie CSRF/CSWSH edge guard (`403`), and fail-closed `256` active-execution SCIM cap (`429`) |
| **20** | `verify_pitr_prmr_and_search_epoch_v8.ts` | Proves fail-closed `503` regional `TenantKeyRegistry` cold boot, `RESTORED_PAUSED` quarantine + `409` stale fencing token, mandatory `rekeyLocalAeadTables` gate, `PRMR` classification, monotonic `search_epoch` Tier-2 ghost/version-inversion prevention, and conservative `_premier_ai_ledger` `AMBIGUOUS_ESTIMATE` preservation across PITR |
