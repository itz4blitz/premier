# ADR-0025: Disaster Recovery (DO SQLite PITR), Sub-60s GDPR Crypto-Shredding & Self-Hosted `celld` Cluster Operations

> **Partial.** The opt-in [restore coordinator](../../packages/runtime/src/dr-recovery.ts) journals provider requests in the regional registry, checks rewind evidence and keeps unresolved effects quarantined. Erasure retains target receipts across failures and verifies object deletion before signing. The host must supply provider status, idempotent actions, a complete purge inventory and independent residual checks. [Recovery and purge retries](../../packages/runtime/test/dr-recovery.test.ts), [SQLite rewinds](../../tests/e2e/runtime/restore-snapshot.test.ts) and [local workerd failover](../../packages/cli/test/host-cluster.test.ts) exercise these paths. Production timing, legal compliance and remote storage behavior require deployment-specific evidence. [Implementation review](../IMPLEMENTATION_REVIEW.md)

- **Status:** Proposed (v3 - Enterprise Reliability, Compliance & Self-Hosted Ops)
- **Date:** 2026-12-09
- **Deciders:** Premier Core Architecture & Reliability Engineering
- **Depends On:** [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context

Regulated enterprise adoption (**EU GDPR**, **FinTech**, **HealthTech/HIPAA**, **FedRAMP Moderate**) stalls at Day-2 security and reliability review unless Premier provides automated, cryptographically verifiable operational guarantees for three hard failure modes:
1. **Point-in-Time Recovery (PITR) Without Dangling Blobs or Double-Charges:** Rolling back a Cell DO's SQLite tables to $T_{\text{restore}} < T_{\text{now}}$ risks (a) dangling `_premier_blob_refs` pointers whose R2 objects were GC'd after $T_{\text{restore}}$, (b) re-firing `_premier_outbox` / `ctx.step` side effects that already executed between $T_{\text{restore}}$ and $T_{\text{now}}$, and (c) `PremierVersionRegistry` drift on `0→1`/`1→0` version-presence transitions (ADR-0009).
2. **Sub-60-Second Verifiable GDPR Article 17 Right-to-Erasure:** Deriving `k_dek(tenantId)` and `k_replay(tenantId)` solely from a shared global master key makes per-tenant revocation across live storage AND immutable 30-day PITR / S3 Object-Lock backups impossible.
3. **Zero-Downtime Self-Hosted `workerd`+`celld` Operations (`premier serve`):** Because `workerd` clustering requires homogeneous runtime versions across active peers in a lease ring (ADR-0011), naive Kubernetes rolling updates cause mixed-version faults or 20-second S3 lease-expiry blackouts per Cell.

---

## 2. Decisions

### 2.1 PITR-Safe Disaster Recovery Protocol (`premier backup` / `premier restore`)

Use the [restore drill](../RESTORE_DRILL.md) to exercise the runtime API locally and collect evidence on a disposable hosted cell.

Premier wraps Cloudflare DO SQLite's native **30-day Point-in-Time Recovery bookmarks** (`ctx.storage.getBookmarkForTime(ts)` / `ctx.storage.onNextSessionRestoreBookmark(bookmark)`) - and S3 versioned WAL bookmarks on self-hosted `celld`: in a mandatory **3-Part PITR Safety Protocol**:

1. **R2 Soft-Delete Retention Floor (`>= 31 Days`):**
   - Configure bucket versioning + noncurrent/soft-delete expiration `>= 31 days` (`35d` recommended) on `PREMIER_BLOBS`, `PREMIER_BLOBS_EU`, `PREMIER_BLOBS_FEDRAMP`, and bundle stores (`PREMIER_BUNDLES` / `S3BundleStoreAdapter`), matching DO SQLite's 30-day PITR window + 24h margin.
   - Under `pitrSafeMode: true`, `_premier_blob_refs` sets `gc_after = now + 31d` when `ref_count` drops to `0` (explicitly bypassed by `premier tenant shred`). Post-restore hydration transparently recovers soft-deleted noncurrent versions if needed.
2. **Post-Restore Safe-Mode Quarantine (`boot_epoch` Bump + `RESTORED_PAUSED`, v5 Fail-Closed & SPOF-Free):**
   - Before arming `onNextSessionRestoreBookmark`, `premier restore` records `{ cellId, restoreId, targetTs, bookmark, preRestoreBootEpoch }` inside the **regional per-tenant `TenantKeyRegistry`** DO (co-locating `erased_at`, `active_key_version`, retained `DECRYPT_ONLY` key versions, and per-cell restore-epoch flags in the same single cold-boot RPC - eliminating any global ledger SPOF and keeping zero `kv_namespaces`/`queues`!).
   - **Mandatory Fail-Closed Cold Boot:** If the `TenantKeyRegistry` cold-boot RPC fails or times out, the Cell **MUST fail closed (`503 Service Unavailable`, retryable)** with **zero** alarm, outbox, step, or WebSocket execution (never failing open past `RESTORED_PAUSED`, stale `fencing_token`, or GDPR Art. 17 erasure!).
   - On cold boot after rewind (immediately after synchronous `ctx.storage.kv.get("_premier:schema_watermark")` check), detecting the restore intent enters `transactionSync`:
     ```sql
     INSERT INTO _premier_meta(key, value) VALUES
       ('boot_epoch', CAST(:next_boot_epoch AS TEXT)),
       ('op_mode', 'RESTORED_PAUSED'),
       ('last_restore_id', :restore_id),
       ('active_key_version', CAST(:registry_active_key_version AS TEXT))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;

     UPDATE _premier_fibers
     SET fencing_token = fencing_token + 1
     WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'FORCE_CANCELLED');

     UPDATE _premier_outbox
     SET status = 'QUARANTINED_POST_RESTORE'
     WHERE status = 'PENDING';
     ```
   - **Unified Encrypted-Asset Rotation, Pre-Retirement `min_active_kid` Barrier & PITR Rekey Gate:** `TenantKeyRegistry` retains rotated `tenant_salt_v{k}` in `DECRYPT_ONLY` state for **`>= 37 days`** (`30d PITR + 7d rekey buffer`), and Control Plane **MUST NOT destroy `v{k}`** on a blind timer - retirement is blocked until every active Cell attests `min_active_kid > k` across **both** `_premier_blob_refs` AND all local AEAD SQLite tables (`_premier_webhooks.(secret_ciphertext, prev_secret_ciphertext)` re-wrapped inside `transactionSync()`, ADR-0027; alert Day 28; GDPR Art. 17 shreds `v1..vN` simultaneously!). Before exiting `RESTORED_PAUSED → ACTIVE`, the Cell MUST execute a synchronous `rekeyLocalAeadTables(current_kid)` pass inside `transactionSync()` (upgrading any resurrected `secret_kid < current_kid` rows immediately) AND allocate a monotonic `new_search_epoch` for any Tier-2 external vector index (`ADR-0029`) so ghost vectors & version inversions are impossible!
   - While `op_mode = 'RESTORED_PAUSED'`, `_premier_outbox` dispatches and external mutating `ctx.step`s are halted, late callbacks carrying pre-restore `fencing_token` return `409 FENCING_TOKEN_STALE`, any `_premier_ai_ledger` row still in `RESERVED` / `AMBIGUOUS_ESTIMATE` at $T_{\text{restore}}$ remains conservatively locked (never auto-refunded on restore, preventing PITR AI-budget double-spend!), and Premier cross-references post-$T_{\text{restore}}$ `PRMR` replay archives in R2 (which are NOT rewound!) to classify each quarantined step and ledger reservation as `POST_RESTORE_ALREADY_EXECUTED`, `INDETERMINATE_SIDE_EFFECT`, or `SAFE_PURE_COMPUTE`. Operators reconcile via `premier restore --reconcile [--mark-completed <step> --from-replay] [--resume]` or move indeterminate items to `premier dlq`.
3. **Full Version-Registry Re-Sync:**
   - Before exiting `RESTORED_PAUSED`, the Cell runs `SELECT bundle_hash, COUNT(*) FROM _premier_stack_frames GROUP BY bundle_hash` (unioned with `_premier_compensations`, `_premier_outbox`, and non-null `_premier_schedules`) and emits an idempotent `VERSION_PRESENCE_FULL_SNAPSHOT` (`{ cellId, bootEpoch, snapshotMode: "REPLACE", activeBundleHashes }`) to `PremierVersionRegistry`, blocking `--resume` (`ERR_MISSING_BUNDLE_ARTIFACT`) if any resurrected bundle is missing.

### 2.2 Sub-60-Second GDPR Article 17 Right-to-Erasure & Tenant Crypto-Shredding (`premier tenant shred`)

#### Layer 1 - Revocable Per-Tenant Root Key Wrapping (`k_tenant_kek(tenantId)`)
Amends ADR-0013 §2.5 so per-tenant keys (`k_dek`, `k_replay`, `k_pii`) derive through a random 256-bit revocable **`tenant_salt`** stored in a jurisdiction-pinned **`TenantKeyRegistry`** DO (or external BYOK KMS/HSM on `premier serve`) - NEVER archived inside Object-Lock / PITR backup buckets:
```text
k_tenant_kek(tenant) := HKDF-SHA256(ikm = K_master, salt = tenant_salt || UTF8(tenantId), info = "premier:v3:tenant-kek:" || jurisdiction)
k_dek(tenant, ver)   := HKDF-SHA256(ikm = k_tenant_kek(tenant), salt = uint32be(ver), info = "premier:v3:blob-dek:" || UTF8(tenantId))
k_replay(tenant, ver):= HKDF-SHA256(ikm = k_tenant_kek(tenant), salt = uint32be(ver), info = "premier:v3:replay-key:" || UTF8(tenantId))
k_pii(tenant, ver)   := HKDF-SHA256(ikm = k_tenant_kek(tenant), salt = uint32be(ver), info = "premier:v3:redacted-pii:" || UTF8(tenantId))
```
Edge/cluster isolates cache derived keys in volatile RAM for `<= 30s` and immediately evict on `EVICT_TENANT_KEYS(tenantId)` broadcasts.

#### Layer 2 - Instant Cryptographic Erasure (`< 2s` SLA) + Layer 3 - Physical Scrub (`< 60s` SLA)
1. **Crypto-Shred (`< 2s`):** Verify dual-control RBAC approval, return `410 Gone (TENANT_SHREDDED)` on all tenant traffic, destroy `tenant_salt` in `TenantKeyRegistry` (+ BYOK KMS) writing an immutable `SHREDDED` tombstone, and complete the `EVICT_TENANT_KEYS` broadcast barrier - immediately rendering 100% of R2 spillover blobs, `Redacted<T>` PII frames, `PRMR` replays, 30-day DO PITR snapshots, and 31-day S3 Object-Lock backups cryptographically unrecoverable (NIST SP 800-88 Rev. 1 Cryptographic Erase).
2. **Physical Scrub & Fenced Tier-2 Search Purge (`< 60s`):** Control Plane Shred Orchestrator enforces strict 4-step fencing so `deleteAll()` NEVER drops Tier-2 vector tombstones and in-flight upserts NEVER resurrect erased embeddings: **(a)** mark tenant `SHREDDING` + reject Tier-2 vector writes with `410 Gone`; **(b)** invoke `do.enterShredFence()` (halting alarms & outbox) → `1→0` version drops → `ctx.storage.deleteAll()` across tenant DOs (`< 20s`) + batch-delete R2 `${jurisdiction ?? "global"}/${cellIdHex}/*` and `replays/v1/${tenantId}/*` (`< 20s`, bypassing `gc_after`); **(c)** Control Plane executes durable `tier2.deleteNamespace(tenantId)` with retry until verified `count == 0` (`ADR-0029`); **(d)** emit the signed `ML-DSA-65` (FIPS 204) Erasure Certificate **ONLY after** KEK destruction AND verified `0` residual keys/vectors succeed!
3. **Signed Cryptographic Erasure Certificate:** Emits an `ML-DSA-65`-signed (NIST FIPS 204, `alg: "ML-DSA-65"`, `kty: "AKP"`) RFC 8785 JCS JSON certificate (`schemaVersion: "premier.erasure.v1"`, containing **zero PII**: only `SHA-256(tenantId)`, `keyFingerprintSha256`, `cryptoShredDurationMs`, `physicalPurge` counts, and signature verifiable against `/.well-known/premier-compliance-jwks.json`).
   - *Optional Single-Subject Erasure:* `Redacted<T>` frames tagged with `subjectId` derive an optional per-subject sub-salt (`premier subject shred --tenant <t> --subject <subId>`) for `< 2s` single-user erasure inside continuing multi-tenant Cells.

### 2.3 Self-Hosted `workerd`+`celld` Multi-Node Cluster Operations (`premier serve`)

1. **Blue/Green Zero-Downtime Cluster Upgrades (`< 5s` Cooperative S3 CAS Lease Handoff):**
   - In-place `RollingUpdate` is prohibited for major/minor `workerd`+`celld` upgrades (homogeneous lease-ring requirement, ADR-0011).
   - **5-Step Runbook:**
     1. Run `premier serve preflight` & deploy `premier-celld-green` (`PREMIER_ADMISSION_MODE=standby`, `PodDisruptionBudget minAvailable: 2`).
     2. Validate synthetic canary Cells on Green for 5 min (`premier_celld_lease_renew_latency_ms` p99 `< 150 ms`).
     3. Activate Green (`PREMIER_ADMISSION_MODE=active`), flip Ingress selector `blue → green`, and freeze Blue readiness (`POST /admin/drain/freeze`).
     4. Scale Blue to `0`: Kubernetes `preStop` executes `premier serve drain --flush-timeout=25s --release-leases` in a **strict 3-step handoff sequence**: **(a)** stop accepting new writes & drain in-flight turns → **(b)** flush final dirty WAL/snapshot pages to `WORKERD_CLUSTER_BUCKET` → **(c)** write `{ last_lsn, fencing_token, released: true }` via S3 `If-Match: <etag>` CAS. Green `celld` MUST verify `local_lsn >= lease.last_lsn` and atomically increment `fencing_token` before serving - cutting failover from `20s` lease expiry to **`< 5s` (1-3s typical)** with zero split-brain!
     5. Verify `sum(premier_celld_active_leases{ring="blue"}) == 0` for 15 min before retiring Blue.
2. **Off-Cloudflare Backup & Daily Automated Restore Drills (`premier serve backup-verify`):**
   - Enable S3 Bucket Versioning + **S3 Object Lock (`>= 31d`)** + Cross-Region Replication (`RPO <= 60s`, `RTO <= 15m`) on `WORKERD_CLUSTER_BUCKET`, `S3BlobStoreAdapter`, and `S3BundleStoreAdapter` (keeping `TenantKeyRegistry` `tenant_salt` strictly in external KMS/HSM).
   - Run a daily Kubernetes `CronJob` executing `premier serve backup-verify --target-offset "1h,7d" --sample-cells 25 --isolated-sandbox`, verifying SQLite `PRAGMA integrity_check`, 100% `_premier_blob_refs` AES-GCM decryption, and `RESTORED_PAUSED` zero-egress boot.
3. **Production Monitoring & Alerting Thresholds (`/metrics` Prometheus + OTel):**

| Metric | Healthy | P1 Warning | P0 Page | Primary Operator Command |
| :--- | :--- | :--- | :--- | :--- |
| `premier_celld_lease_renew_latency_ms` | p99 `< 150ms` | p99 `> 500ms` (3m) | p99 `> 2000ms` (1m) | `premier serve diag s3` → cordon & `premier serve drain --release-leases` |
| `premier_alarm_lag_ms` | p99 `< 500ms` | p99 `> 5000ms` (5m) | p99 `> 30000ms` (2m) | `premier serve top --sort alarm-lag` → scale out & `premier serve rebalance` |
| `premier_isolate_pump_bytes` | `< 25 MB/s` | `> 150 MB/s` (5m) | `> 400 MB/s` (2m) | `premier serve top --sort pump-bytes` → `premier tenant throttle` |
| `premier_dlq_depth` | `0` | `> 25` (10m) | `> 250` or `> 50/min` | `premier dlq stats --group-by reason,tenant` → `premier dlq replay --rate 10/s` |
| `premier_sqlite_usage_ratio` | `< 0.50` | `> 0.75` | `> 0.90` | `premier cell inspect <id> --table-sizes` → `premier cell compact --vacuum` |

---

## 3. Consequences & Compliance Alignment

- **Positive:** Eliminates all three distributed PITR corruption/double-charge traps; achieves verifiable `< 2s` NIST SP 800-88 crypto-shredding + `< 60s` physical purge with `ML-DSA-65` (FIPS 204) erasure certificates; cuts self-hosted `celld` planned failover to `< 5s` with zero `kv_namespaces`/`queues`; directly maps technical controls to **SOC 2 Type II** (A1.2/A1.3/CC6.1/CC7.2), **GDPR Art. 17 & 44-49**, **HIPAA BAA**, and **FedRAMP Moderate** (CP-9/CP-10/MP-6/SC-12/SC-28).
- **Trade-offs:** 31-day spillover retention adds ~5-15% cold R2/S3 storage overhead (at `$0.015/GB-mo`, `$0` egress); blue/green upgrades briefly require `2×` `celld` pod capacity for 15-20 minutes; `TenantKeyRegistry` becomes a Tier-0 availability dependency mitigated by `<= 30s` volatile RAM caching and multi-zone HA.
