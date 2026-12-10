# Premier Worked Failure Scenarios & Chaos Traces

> **Status: design document, describes the design, not the code.** These traces walk through the design. Crash recovery that the code does implement is tested in `tests/e2e/runtime/durability.test.ts` and `tests/e2e/runtime/sagas.test.ts`. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the 21-table schema (the runtime creates the 13 tables in `packages/runtime/src/schema.ts`); `celld` and `premier serve`; the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); checkpoint compression and R2 spillover; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

Ten turn-by-turn production incident walkthroughs and chaos traces demonstrating how **Premier v5.2** enforces correctness across its **21 DO SQLite tables** (13 Core + 8 Subsystem; 0 KV namespaces, 0 Queues, 0 `PRAGMA user_version` calls; cold-boot schema verified synchronously via `ctx.storage.kv.get("_premier:schema_watermark")`) and same-turn `setAlarm()` + cold-wake `reconcileAlarm()` scheduling discipline.

---

## Scenario 1: Stripe Charges Card, Then DO Crashes Before Phase 3 Commit

- **Failure Trigger:** Step `charge-card` executes Phase 2 outside SQLite, `POST /v1/charges` succeeds at Stripe (`ch_9x4K`), and the Cloudflare Workers isolate receives `SIGKILL` (eviction) 4 ms before Phase 3 commits to `_premier_steps`. On wake, a downstream step (`reserve-inventory`) throws `OUT_OF_STOCK`, triggering Saga rollback across a `ctx.all` branch.
- **Exact Step-by-Step State & Table Trace:**
  1. **Turn 1 (Pre-Crash):** Phase 1 derives deterministic `idempotency_key = HMAC(k_idempotency, exec_id || gen || fiber_id || step_seq || $f.$loop)` (`$f.$loop = 0`). `_premier_executions` stays `RUNNING`; `_premier_steps` has no `COMPLETED` row for `step_seq = 12`; `_premier_compensations` has not yet registered `refund-card`.
  2. **Crash & Wake (Turn 2):** DO cold-boots, validates `_premier:schema_watermark` synchronously, and `reconcileAlarm()` re-dispatches the fiber. Execution jumps directly to `$f.$pc` (`O(1)` replay-free resumption) with identical `$f.$loop = 0`, producing the **exact same** `idempotencyKey`.
  3. **Idempotent Re-Execution:** Phase 2 retries `POST /v1/charges` with `Idempotency-Key: <same>`; Stripe returns the cached `ch_9x4K` response without double-charging. If instead the network timed out ambiguously (`ETIMEDOUT`), `compensateOnAmbiguousTimeout: true` registers the compensation anyway so rollback queries Stripe by `idempotencyKey`.
  4. **Phase 3 Commit (`transactionSync()`):** Writes `_premier_steps` (`step_seq = 12`, `status = 'COMPLETED'`), inserts `_premier_compensations` (`seq = 12`, `status = 'REGISTERED'`, `blob_ids_json = '["0193..."]'`, atomically incrementing `_premier_blob_refs`), advances `$f.$pc`, and calls `setAlarm()` in the same turn.
  5. **Saga Unwind & `ctx.all` Barrier:** `reserve-inventory` fails in a sibling branch of `ctx.all`. Premier enforces a strict join barrier so cancelled sibling fibers unwind their local compensations before parent rejection, promotes completed sibling compensations (`onSuccess: "promote"`, deterministic `promoted_seq`), and emits `CompRecord { t: 4 }` (`CANCEL`), which **skips user `catch {}` blocks** while running `finally` blocks and draining `_premier_compensations` in strict LIFO order.
- **Invariant That Saved It:** Retry-safe `$f.$loop` + deterministic `idempotencyKey`, `compensateOnAmbiguousTimeout`, `ctx.all` join barrier, promoted `_premier_compensations` (`blob_ids_json`), and un-swallowable `CompRecord { t: 4 }`.
- **Operator Command / Automated Recovery:** Fully automatic via Alarm Pump. Inspect via `premier inspect <exec-id> --steps --compensations`; replay permanently failed compensations via `premier dlq replay <exec-id>`.

---

## Scenario 2: 10,000 Tenant Cron Schedules Hit Spring-Forward Gap & Fall-Back Duplicate

- **Failure Trigger:** At `2026-03-08 02:30` (`America/New_York` spring-forward gap), `2026-03-08 00:30` (`America/Havana` midnight DST shift), `2026-11-01 01:30` (`America/New_York` fall-back overlap), and `2011-12-30 12:00` (`Pacific/Apia` 24-hour dateline skip), 10,000 cron schedules across 400 tenants fire simultaneously.
- **Exact Step-by-Step State & Table Trace:**
  1. **Gap & Dateline Resolution:** Premier's V8-ICU-verified `Intl.DateTimeFormat(..., { hourCycle: "h23" })` evaluator anchors at `u0 = approxUtc - offsetAt(approxUtc)` and probes `u0 ± 3h` (widening once to `u0 ± 26h` when `0` round-trip matches occur and `offEarly === offLate`, handling `Pacific/Apia`'s 24h dateline jump). Integer-minute binary search (`loMin`/`hiMin`) shifts missing gaps to the exact first valid minute (`:00.000`, zero ms drift, zero infinite loops).
  2. **Overlap Deduplication (Fall-Back):** On `2026-11-01 01:30 EDT` (`05:30Z`), `_premier_schedules` commits `last_wall_key = "2026-11-01T01:30"` inside `transactionSync()` and advances strictly past `(2026,11,1,1,30)`. When `01:30 EST` (`06:30Z`) arrives 60 minutes later, zero duplicate fires occur.
  3. **Thundering Herd Smoothing:** Deterministic FNV-1a `jitter_bps` spreads `next_fire_ms` across the jitter window while advancing recurrence strictly from `nominal_fire_ms` (zero cumulative drift).
  4. **Fair Dispatch & True O(1) Rollover:** The Bundle- & Execution-Fair DRR Alarm Pump drains due rows (`LIMIT 128`/tick) with same-turn `setAlarm()`. Long-lived cron drivers rotate via true O(1) `ctx.continueAsNew`, bumping `generation_seq` in `_premier_generations` with zero bulk `UPDATE` on `_premier_events` (`visible_gen <= active_generation`).
- **Invariant That Saved It:** V8-verified `hourCycle: "h23"` anchored two-probe DST/dateline solver + `last_wall_key` guard + drift-free `nominal_fire_ms` jitter + DRR Alarm Pump + O(1) `continueAsNew`.
- **Operator Command / Automated Recovery:** Automated. Verify transitions via `premier schedule explain <schedule-id> --count 5`.

---

## Scenario 3: Class C Breaking Deploy Mid-7-Day HITL Approval in `eu` with 9 Historical Versions Active

- **Failure Trigger:** Engineering deploys a **Class C breaking refactor** to an `eu`-pinned workflow while 9 historical versions (`v1`-`v9`, parked on 7-day `ctx.waitEvent` approvals) remain active - risking Cloudflare's 10-DW cap (7-version deadlock) or EU data egress to global Tier C.
- **Exact Step-by-Step State & Table Trace:**
  1. **Deploy Classification & `ML-DSA-65` Signing:** `premier_lock` detects Class C divergence (`PREMIER_E403` until `pinVersion` acknowledged), builds an `ML-DSA-65`-signed (FIPS 204) bundle for `v10`, and uploads it to `PREMIER_BUNDLES_EU` keyed by `bundle_hash`. Active rows in `_premier_fibers`, `_premier_compensations`, and `_premier_outbox` keep their pinned `bundle_hash` (`0→1`/`1→0` presence prevents premature GC).
  2. **Approval Event Arrives on Day 5 for `v3`:** `ctx.sendEvent("approval", ...)` inserts into `_premier_events` inside `transactionSync()` and wakes the `v3` fiber.
  3. **Regional Tier B LRU Dispatch (Slots 2-5):** Slots 0-1 hold Tier A (native `v10` + canary `v9`). Slots 2-5 run as an **LRU-evicting local legacy cache** over `PREMIER_BUNDLES_EU` (verifying deploy-pinned `ML-DSA-65` manifests before `env.LOADER.get`). `bundle_hash`-first DRR batches all due `v3` fibers before evicting an LRU slot for `v4`: scaling cleanly to arbitrary version depth with **zero 7-version deadlock** and **zero bytes leaving `eu`**!
  4. **Split Tier C Isolation:** Untrusted AI / MCP Code Mode runs strictly inside zero-secret `PREMIER_UNTRUSTED_EXECUTOR`; overflow trusted legacy runs (when a regional executor binding is configured) run inside `PREMIER_LEGACY_EXECUTOR` via a narrow secret-broker RPC.
- **Invariant That Saved It:** Deploy-pinned `ML-DSA-65` (FIPS 204) regional bundles + Regional Tier B LRU (slots 2-5) + `bundle_hash`-first DRR + `0→1`/`1→0` version presence across `_premier_fibers UNION _premier_compensations UNION _premier_outbox UNION _premier_schedules`.
- **Operator Command / Automated Recovery:** Automated. Inspect via `premier versions ls --jur eu` and drain old versions via `premier versions drain <hash>`.

---

## Scenario 4: Accidental `DELETE FROM orders` + 30-Day DO SQLite PITR Rewind

- **Failure Trigger:** A buggy migration runs `DELETE FROM orders` inside a domain table at `14:02 UTC`. Operators rewind the Cell DO via Cloudflare DO SQLite 30-day PITR to `13:55 UTC`.
- **Exact Step-by-Step State & Table Trace:**
  1. **Fail-Closed Cold Boot (`503`):** Immediately after PITR restores SQLite, the Cell checks synchronous `ctx.storage.kv.get("_premier:schema_watermark")` and calls its regional per-tenant `TenantKeyRegistry` cold-boot RPC. If unreachable, the Cell **fails closed with `503`** (zero alarm/outbox/WS execution).
  2. **Restore Intent → `RESTORED_PAUSED`:** Detecting the recorded restore intent, the Cell runs one `transactionSync()` updating `_premier_meta` (`boot_epoch++`, `op_mode = 'RESTORED_PAUSED'`, `active_key_version = registry.active_key_version`), incrementing `fencing_token = fencing_token + 1` on all non-terminal `_premier_fibers`, and flipping `PENDING` `_premier_outbox` rows to `QUARANTINED_POST_RESTORE`.
  3. **Blob & Key Preservation:** Because `_premier_blob_refs` enforces a **31-day `pitrSafeMode` deletion floor** (driven by each Cell's own Alarm Pump P2) and `TenantKeyRegistry` retains rotated `tenant_salt_v{k}` in `DECRYPT_ONLY` for **`>= 31 days`**, every restored blob decrypts cleanly under immutable `AAD = (jur, cellIdHex, blob_id, 0x01, kid)`.
  4. **`PRMR` Reconciliation:** `premier restore --reconcile` cross-references non-rewound post-`13:55` `PRMR` replay segments in R2 to classify each quarantined step as `POST_RESTORE_ALREADY_EXECUTED`, `INDETERMINATE_SIDE_EFFECT`, or `SAFE_PURE_COMPUTE`, then emits a `VERSION_PRESENCE_FULL_SNAPSHOT` before `--resume`.
- **Invariant That Saved It:** Fail-closed regional `TenantKeyRegistry` cold boot + `RESTORED_PAUSED` + `fencing_token++` + `QUARANTINED_POST_RESTORE` + `active_key_version` fast-forward + 31d `DECRYPT_ONLY` & `pitrSafeMode` floor.
- **Operator Command / Automated Recovery:**
  ```bash
  premier restore --cell <cell-id> --reconcile --from-replay
  premier restore --cell <cell-id> --resume
  ```

---

## Scenario 5: GDPR Article 17 Erasure Mid-Workflow with 500 R2 Blobs & 30d PITR Backups

- **Failure Trigger:** Tenant `acme-eu` invokes GDPR Article 17 while 18 workflows run, 500 encrypted spillover/upload blobs sit in `PREMIER_BLOBS_EU`, `_premier_webhooks` holds encrypted signing keys, and 30d DO SQLite PITR snapshots exist.
- **Exact Step-by-Step State & Table Trace:**
  1. **Immediate Tombstone (`t = 0.0 s`):** Dual-control RBAC approves erasure; regional `TenantKeyRegistry` marks `acme-eu` `SHREDDED`. All tenant ingress returns **`410 Gone (TENANT_SHREDDED)`**.
  2. **Cryptographic Shredding (`t < 2 s`):** `TenantKeyRegistry` destroys **all** `tenant_salt_v1..vN` versions simultaneously and completes the synchronous **`EVICT_TENANT_KEYS(acme-eu)`** barrier across EU isolates. Every R2 spillover blob, `_premier_webhooks.secret_ciphertext`, `Redacted<T>` frame, `PRMR` replay, and 30-day PITR snapshot becomes cryptographically unrecoverable (NIST SP 800-88) in `< 2 s`.
  3. **Physical Purge (`t < 60 s`):** Active DOs cancel alarms, emit `1→0` version drops, and run `ctx.storage.deleteAll()`; R2 batch-deletes `${jur}/${cellIdHex}/*` (both spillover & `/uploads/*` + `/staging/*` via `r2_key`/`staging_r2_key`, bypassing 31d `gc_after` under explicit shred) and `replays/v1/acme-eu/*`.
  4. **Signed Attestation (`t = 44 s`):** Emits an `ML-DSA-65`-signed (FIPS 204) RFC 8785 JCS certificate (`premier.erasure.v1`, zero PII - only `SHA-256(tenantId)` and purge counts).
- **Invariant That Saved It:** Revocable `tenant_salt` (`k_tenant_kek`) never backed up into PITR/Object-Lock buckets + `< 2 s` `EVICT_TENANT_KEYS` + explicit `r2_key`/`staging_r2_key` tracking + `ML-DSA-65` erasure certificate.
- **Operator Command / Automated Recovery:** `premier tenant shred --tenant acme-eu --jur eu --output cert-acme-eu.json`.

---

## Scenario 6: Runaway AI Agent Fires 10 Parallel `ctx.map` LLM Calls Against `$5.00` Cap + 1 Provider Timeout

- **Failure Trigger:** An autonomous agent launches 10 concurrent `ctx.map` LLM calls (`$0.80` worst-case each) against a `$5.00` (`5_000_000_000 usd_nanos`) budget; Call #1 times out ambiguously after provider billing, and a broken tool errors 5 consecutive times.
- **Exact Step-by-Step State & Table Trace:**
  1. **Atomic 2-Phase Reserve (`transactionSync()`):** Before each stateless Worker LLM stream starts, the DO reserves `800_000_000 usd_nanos` in `_premier_ai_ledger` (`status = 'RESERVED'`, indexed by `idx_ai_ledger_reserved`). Calls #1-#6 reserve `$4.80`; Calls #7-#10 fail synchronously inside `transactionSync()` with `BUDGET_EXCEEDED` before issuing a single HTTP request.
  2. **1-Phase Settle (Calls #2-#6):** Stateless Worker streams tokens (`$0` DO duration) and commits exact token cost (down to `350 usd_nanos`, zero sub-micro truncation!) via `{ idempotent: true }` `transactionSync()`, flipping `RESERVED → SETTLED` and releasing unused headroom.
  3. **Ambiguous Timeout (Call #1):** Timeout flips Call #1 to **`AMBIGUOUS_ESTIMATE`**, keeping its full `$0.80` reservation counted against the cap (NEVER refunding to `$0`!).
  4. **Tool-Loop Circuit Breaker:** 5 consecutive tool failures trip `maxConsecutiveToolErrors = 5`, halting the agent cleanly before exhausting remaining budget.
- **Invariant That Saved It:** Atomic 2-phase integer `usd_nanos` Reserve→Settle in `_premier_ai_ledger` + non-refunded `AMBIGUOUS_ESTIMATE` + `maxConsecutiveToolErrors = 5`.
- **Operator Command / Automated Recovery:** `premier inspect <exec-id> --ai-ledger`.

---

## Scenario 7: Dead Customer Webhook Endpoint Returns `500` × 100k (Then `410 Gone`) While Healthy Tenants Flow

- **Failure Trigger:** Tenant `beta-corp`'s webhook receiver returns `500` across 100,000 completions, then returns `410 Gone`, while 250 healthy tenants emit webhooks concurrently.
- **Exact Step-by-Step State & Table Trace:**
  1. **Bounded Fan-Out & Sign-At-Send-Time:** `ctx.webhook.emit` enforces `MAX_FANOUT_PER_EVENT = 25` and writes **unsigned** payloads into `_premier_outbox` inside `transactionSync()`. Each attempt unwraps `_premier_webhooks.secret_ciphertext` in transient RAM and signs with fresh `ts = now`.
  2. **Race-Free Circuit Breaker (`_premier_webhooks`):**
     - `active → open` after 10 consecutive `500`s: bulk-bumps pending `_premier_outbox` rows for that endpoint to `available_at_ms = MAX(available_at_ms, circuit_open_until)` without incrementing `attempts` (zero alarm hot-spin!).
     - `open → half_open`: atomic `UPDATE ... SET state='half_open', probe_in_flight_until = :now + 15000 ... RETURNING *` guarantees strictly **one** probe fires across concurrent alarm ticks.
     - `half_open → disabled` (`410 Gone`): immediately sets `state = 'disabled'`, cancels queued deliveries for that `endpoint_id`, and emits `premier.webhook.endpoint_disabled`.
  3. **Zero Noisy-Neighbor Impact:** Healthy tenants stay `< 15 ms` p99; queued rows per dead endpoint stay capped (`1_000` / `72h`).
- **Invariant That Saved It:** `_premier_webhooks` AEAD secrets + sign-at-send-time + atomic `probe_in_flight_until` CAS + bulk-bumped `_premier_outbox` + `410 Gone` auto-disable.
- **Operator Command / Automated Recovery:** `premier webhooks ls --state disabled` → update endpoint → `premier webhooks replay --endpoint <id>`.

---

## Scenario 8: 16 Co-Located DOs Hydrate 4 MiB Blobs Simultaneously & 1 DO Calls `ctx.abort()` Mid-Turn

- **Failure Trigger:** On one 128 MiB Cloudflare V8 isolate hosting 16 DOs, all 16 wake and hydrate 4 MiB decompressed R2 blobs simultaneously (`decompressedBytes * 2 = 8 MiB` heap each); DO #4 calls `ctx.abort()` mid-turn without running `finally`.
- **Exact Step-by-Step State & Table Trace:**
  1. **Same-Epoch Stacking & `32 MiB` Isolate Cap:** Each hydration acquires a lease in the module-scoped **`instanceEpoch`-tagged Isolate Memory Lease Table** (`8 MiB/DO`, `32 MiB/isolate`). DOs #1-#4 acquire `4 × 8 MiB = 32 MiB`; DOs #5-#16 receive `null` before touching R2 and reschedule via `setAlarm(now + jitter(250..1000ms))`.
  2. **Crash-Proof Stale-Epoch Eviction:** DO #4 aborts (`instanceEpoch = sym_17`), leaking its un-released lease. On reconstruction (`instanceEpoch = sym_18`), `evictStale("do-4", sym_18, now)` evicts **ONLY** leases where `(doId === "do-4" && instanceEpoch !== sym_18)` or `now >= expiresAt` (`30s` TTL) - reclaiming DO #4's `8 MiB` **without evicting concurrent same-epoch leases** in DO #4 or DOs #1-#3!
  3. **Peak RSS Bounded:** Peak isolate RSS stays `<= 92 MiB / 128 MiB` (verified in `PERFORMANCE_AND_COST_SLOS.md`), zero OOM evictions.
- **Invariant That Saved It:** `instanceEpoch`-tagged Isolate Memory Lease Table (`8/32 MiB`, `decompressedBytes * 2`, `30s` TTL, idempotent `release()`, `FinalizationRegistry`) + jittered alarm deferral.
- **Operator Command / Automated Recovery:** Fully automatic. Monitor via `premier_isolate_pump_bytes` and `premier doctor --live`.

---

## Scenario 9: Self-Hosted `celld` K8s Node Receives `SIGKILL` vs Planned Blue/Green Rollout

- **Failure Trigger:** (A) Unplanned `SIGKILL` kills `celld-blue-2` mid-turn; (B) Planned Blue/Green upgrade rolls `celld` to Green.
- **Exact Step-by-Step State & Table Trace:**
  - **Path A (Unplanned `SIGKILL`):** Lease expires (`20s`); standby claims ownership via S3 `PutObject` **`If-Match: <etag>` CAS**, incrementing `fencing_token = 89`. Any zombie flush carrying `fencing_token = 88` fails with `412 Precondition Failed`. Standby replays S3 WAL, checks `_premier:schema_watermark`, runs `reconcileAlarm()`, and resumes cleanly.
  - **Path B (Planned `< 5s` Blue/Green 3-Step `preStop` Handoff):**
    1. Stop accepting new writes & drain active `transactionSync()` turns (`0-1.5s`).
    2. Flush final dirty WAL/snapshot pages to `WORKERD_CLUSTER_BUCKET` (`1.5-2.2s`).
    3. Write `{ last_lsn, fencing_token, released: true }` via S3 `If-Match` CAS; Green verifies `local_lsn >= lease.last_lsn` and increments `fencing_token` before serving - **1-3s typical (`< 5s` SLA)** with zero split-brain!
- **Invariant That Saved It:** S3 `If-Match` CAS lease fencing + strict 3-step `preStop` handoff (`drain → WAL flush → CAS`).
- **Operator Command / Automated Recovery:** `premier serve drain --flush-timeout=25s --release-leases`.

---

## Scenario 10: Hostile Attacker Sends Zip Bomb + `__proto__` + Cross-Cell `Tag 40966` + Post-Commit Upload Overwrite + DNS-Rebinding SSRF

- **Failure Trigger:** Malicious tenant sends 5 simultaneous exploits: (1) `deflate-raw` zip bomb on external RPC and sandbox reply, (2) `__proto__` CBOR map key, (3) stolen `Tag 40966` R2 pointer from Victim Cell B, (4) re-PUTting malware to a still-valid Direct S3 presigned URL 3s after `/complete`, and (5) DNS-rebinding webhook URL (`198.51.100.9` → `169.254.169.254`).
- **Exact Step-by-Step State & Table Trace:**
  1. **Zip Bomb:** On external RPC, `WIRE_EXTERNAL` `DecodeProfile` rejects `deflate-raw` (`bit 0 = 1`) **before touching zlib** (`PREMIER_E_CDE_DEFLATE_FORBIDDEN`); on sandbox/storage frames, `WIRE_SANDBOX`/`STORAGE_LOCAL` aborts mid-stream the instant decompressed output exceeds `4 MiB` (`PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED`).
  2. **`__proto__` Injection:** Canonical decoder rejects `__proto__`/`constructor`/`prototype` before materialization (`PREMIER_E_CDE_FORBIDDEN_KEY`, `({}).isAdmin === undefined`).
  3. **Cross-Cell `Tag 40966` Replay:** `WIRE_EXTERNAL` hard-rejects internal tags (`PREMIER_E_CDE_FORBIDDEN_TAG`); inside `STORAGE_LOCAL`, scope check rejects mismatched `cellIdHex`/`jurisdiction` with **0 R2 `GET`s** (`PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION`), and AES-GCM immutable `AAD = (jur, cellIdHex, blob_id, 0x01, kid)` fails authentication regardless.
  4. **Post-Commit Upload Overwrite TOCTOU:** Direct S3 presigned PUT URL points **only** to `staging/${upload_id}`; `/complete` atomically promoted verified bytes via `CopyObject` (`x-amz-copy-source-if-match: <etag>`) to immutable `uploads/${blob_id}` and deleted `staging/${upload_id}`. The attacker's second PUT writes harmlessly into an orphaned staging key (swept by 1d lifecycle rule) - **zero mutation of the `ACTIVE` `UploadHandle`**!
  5. **DNS-Rebinding Webhook SSRF:** On Cloudflare Workers (`runtime: "cloudflare"`), `PremierOutboundGuard` enforces `https:`, rejects IP literals/`*.local`/`*.internal`, sets `redirect: "manual"` (blocking `3xx`), forbids `cloudflare:sockets` bypass, and relies on CF L3/L4 egress isolation + `64 KiB` streaming reader cap (`reader.cancel()`). On self-hosted `celld` (`runtime: "self-hosted"`), the native Rust egress proxy resolves DNS once, denies `169.254/16` & private ranges, and pins the validated `SocketAddr` onto `TcpStream::connect` with TLS SNI/SAN verification!
- **Invariant That Saved It:** Explicit `DecodeProfile` + `PREMIER_E_CDE_*` guards + staging-to-immutable `CopyObject If-Match` upload promotion + split-runtime `PremierOutboundGuard`.
- **Operator Command / Automated Recovery:** All 5 attacks fail closed synchronously with zero state mutation.
