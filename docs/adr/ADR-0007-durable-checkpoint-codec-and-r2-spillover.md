# ADR-0007: `Premier-CDE` Deterministic CBOR, Inline Deflate & >512 KiB Multi-Owner R2 Spillover

> **Status: design document, partly implemented.** In the code: the TypeScript codec `@premierdev/cde` (with inline `deflate-raw` compression `encodeFramed`/`decodeFramed` and streaming `4 MiB` zip-bomb abort `inflateRawBounded`) and encrypted multi-owner R2 spillover (`packages/runtime/src/spillover.ts`: per-blob HKDF-SHA256 + AES-256-GCM + immutable AAD, UUIDv7 keys under `${jurisdiction}/${cellIdHex}/${blobId}`, fail-closed jurisdictional R2 buckets, key-version-isolated `_premier_blob_refs` dedup and strictly monotonic `PENDING → ACTIVE → DELETING` GC). Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** a Rust codec crate (`premier_cde`, the codec is the TypeScript package `@premierdev/cde`); upload/media domain refcounting (`ADR-0028`).

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Storage, Security & Billing Architecture
- **Depends On:** [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0005](ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)
- **Formal Byte Spec:** [PREMIER_CDE_WIRE_SPEC.md](../specs/PREMIER_CDE_WIRE_SPEC.md)

---

## 1. Context

Every durable suspension persists live frame variables (keyed by canonical variable name via `META.liveSlotNames`) into Cloudflare Durable Objects SQLite. Verified Dec 2026 realities shape this codec:
1. **DO SQLite Limits & Billing Economics:** Max DB = 10 GB; max row/BLOB = 8 MiB (2 MB on D1); `sql.exec()` returns `ArrayBuffer` for BLOBs. Because **1 R2 Class A PUT ($4.50/M) costs 4.5× MORE than 1 DO SQLite row write ($1.00/M)**, spilling at 64 KiB uncompressed punishes multi-turn AI agents on every single turn. Compressing >4 KiB blobs inline (LLM JSON shrinks 3×-5×) and raising the spillover threshold to **512 KiB (post-compression)** slashes AI-agent R2 PUTs by **200×** while staying 16× below the 8 MiB row cap.
2. **Workers `EvalError` Trap:** `cbor-x` and `msgpackr` probe `new Function()` at startup (falsely passing under `allow_eval_during_startup`) and throw `EvalError` at request time.
3. **Security & Multi-Owner Refcounting:** Untrusted wire payloads must never inject storage tags (`40963`/`40965`/`40966`/`40967`), trigger allocation/nesting bombs, or pollute `Object.prototype`. Spilled blobs can be referenced by `_premier_stack_frames`, `_premier_steps`, `_premier_outbox`, `_premier_inbox`, and Container >10 MiB transfers - refcounting MUST span **all** owners to prevent dangling deletes.

---

## 2. Decisions

### 2.1 `@premierdev/cde`: Zero-Dep, Zero-`eval` RFC 8949 §4.2 Deterministic CBOR

Ship **`@premierdev/cde`** (~3.5 kB pure TypeScript, 0 deps, 0 `eval`/`new Function`, 100% bit-identical to `premier_cde` Rust crate; see normative hex vectors in [PREMIER_CDE_WIRE_SPEC.md](../specs/PREMIER_CDE_WIRE_SPEC.md)):
- **Envelope Header (4 Bytes):** `0x50 0x43` (`"PC"`) + `0x01` (v1) + 1-byte `flags` (`bit 0 = deflate-raw`, `bit 1 = R2 spillover pointer`, `bit 2 = Tag 28/29 cycles present`; `bits 3-7 = 0`).
- **Inline Deflate Compression:** Any encoded frame `> 4 KiB` is compressed with `deflate-raw` (`bit 0 = 1`); spillover triggers if post-compression `> 512 KiB` OR raw `> 4 MiB` (`bit 1 = 1`, never outer-compressed).
- **Canonical Determinism Rules:** Definite lengths only; shortest integers & IEEE-754 floats; canonical quiet `NaN` (`0xf97e00`); `-0.0` canonicalized to `+0` (`0x00`); plain object & `Map` keys sorted by RFC 8949 §4.2.1 encoded byte length then unsigned lexicographic bytes; `Set` preserves insertion order.

#### Exact Premier-CDE Tag Table & Trust-Domain Gating (Authoritative v3 - Matches `PREMIER_CDE_WIRE_SPEC.md`)

| JS / Premier Type | CBOR Tag & Exact Payload | `untrusted-wire` | `trusted-storage` |
| :--- | :--- | :---: | :---: |
| `null`, `bool`, `number`, `string`, `undefined` | Native Major Types `0,1,3,7` + Simple `23` (`0xf7` = `undefined`) | Allowed | Allowed |
| `BigInt` | IANA **Tag 2/3** + minimal big-endian bytes (`1n !== 1`, max `4 KiB`) | Allowed (`<= 64 B`) | Allowed (`<= 4 KiB`) |
| `Uint8Array` / TypedArrays / `ArrayBuffer` | Native MT2 / RFC 8746 LE **68-86** / **Tag 40968** (`ArrayBuffer`) | Allowed | Allowed |
| `Date` / `URL` / `RegExp` | **Tag 1** (exact `int64` epoch ms) / IANA **Tag 32** / **Tag 35** `[source, flags]` | Allowed | Allowed |
| **Intra-Frame Shared Refs / Cycles** | IANA **Tag 28 / Tag 29** (Value Sharing, `structuredClone`-equivalent intra-frame aliasing) | **HARD REJECT** | **Allowed** |
| `Set` / `Map` | **Tag 40960** `[...els]` / **Tag 40961** `{ k => v }` (supports non-string keys, CDE-sorted) | Allowed | Allowed |
| **`RegisteredError` / `Error`** | **Tag 40962** `{ tag, cause?, stack?, message, payload }` (`cause` lossy safe-coerced max depth 5!) | Allowed **ONLY without `stack`** | Allowed |
| **`InternalDurableRef<T>`** | **Tag 40963** `{ kind, cellId, namespace, jurisdiction? }` | **HARD REJECT** | Allowed |
| **`SealedRef<T>`** | **Tag 40964** `{ v: 1, iv, alg, keyId, ciphertext }` (AEAD/HMAC signed capability incl. `jurisdiction`) | Allowed | Allowed |
| **`SecretRef`** | **Tag 40965** `{ keyName }` (key name handle ONLY; NEVER raw secret value!) | **HARD REJECT** | Allowed |
| **`R2SpilloverPointer`** | **Tag 40966** `{ v: 1, iv, alg, key, bucket, sha256, rawBytes, compressedBytes }` (root only!) | **HARD REJECT** | Allowed |
| **`DurableFnRef`** | **Tag 40967** `[fnId, fnHash]` | **HARD REJECT** | Allowed |

#### Decoder Profiles & Limits (`CdeDecodeLimits`: ADR-0013 & ADR-0021)
- **Explicit Non-Defaulted `DecodeProfile` (v4):** Every `cde.decode(bytes, profile)` call MUST explicitly pass one of three profiles (never defaulted):
  1. `WIRE_EXTERNAL` (`maxBytes=256 KiB` [max `1 MiB`], `maxDepth=32`, `maxContainers=4_096`, `maxTotalItems=16_384`): Rejects `deflate-raw`, cycles (`28`/`29`), and all internal tags (`40963`/`40965`/`40966`/`40967`); strips `stack` on `40962`; verifies `SealedRef` (`40964`) AEAD with `kid` and caller-bound AAD.
  2. `WIRE_SANDBOX` (responses from `container` / `PREMIER_UNTRUSTED_EXECUTOR`): Rejects cycles (`28`/`29`) and all internal tags (`40963`/`40965`/`40966`/`40967`); enforces streaming `maxDecompressedBytes = 4 MiB`, `maxDepth = 64`, `maxTotalItems = 100_000`.
  3. `STORAGE_LOCAL` (DO SQLite / verified R2 spillover): Permits `28`/`29` (strictly backward refs `< currentSharedCount`, forbidding cyclic Map/Set keys) and internal tags; enforces `maxDecompressedBytes = 4 MiB` in-DO via a **streaming `TransformStream`/reader loop** that cancels & throws the instant `totalDecompressed > limit` (never buffers before checking!).
- Pre-allocation guard (`N <= remainingInputBytes`, initial JS pre-alloc `<= 1024`); rejects indefinite lengths, non-minimal ints, duplicate/unsorted object keys, and `"__proto__"` / `"constructor"` / `"prototype"` keys (decoded via `Object.defineProperty`).

### 2.2 Automatic >512 KiB Multi-Owner R2 Spillover (`env.PREMIER_BLOBS`) & Monotonic ABA-Proof GC (v4)

- **Exact Threshold Pipeline Order:**
  1. Encode JS value → `Premier-CDE` CBOR bytes.
  2. If raw CBOR bytes `> 4 KiB`: run inline `deflate-raw` compression (keep compressed bytes if `< 90%` of raw size).
  3. Spill to R2 iff **post-compression bytes `> 512 KiB` (`524_288`) OR raw bytes `> 4 MiB` (`4_194_304`)**.
- **Decoupled Unique `blob_id` + Per-Blob HKDF + Immutable AAD (v4 - Fixes Dedup vs Nonce & Migration Brick!):**
  - **NEVER reuse an R2 object key!** Every physical upload allocates a brand-new `blob_id` (UUIDv7) stored at **`${jurisdiction ?? "global"}/${cellIdHex}/${blob_id}`**.
  - Derive a per-blob encryption subkey `K_blob = HKDF-SHA256(k_dek(tenantId)[kid], info = cellIdHex || blob_id)` (eliminating the $2^{32}$ random-nonce birthday bound across long-lived Cells!) and encrypt with **AES-256-GCM**, a **fresh random 96-bit nonce**, and **immutable `AAD = (jurisdiction, cellIdHex, blob_id, cde_format_version = 0x01, kid)`**: NEVER mutable Cell `schemaVer`, so schema migrations never brick pre-existing R2 blobs!
  - Dynamically select **`PREMIER_BLOBS_EU`** or **`PREMIER_BLOBS_FEDRAMP`** from `this.ctx.id.jurisdiction`; **fail-closed** (`PREMIER_E_JURISDICTION_BUCKET_MISSING`) if missing.
- **Quotas (ADR-0013, ADR-0015 & ADR-0021):** `maxSingleBlobBytes = 4 MiB`, `maxSpilledBytesPerExecution = 50 MiB` (`CIRCUIT_BREAKER_SPILL`), `maxBlobsPerFrame = 32`, `maxR2PutsPerDoPerMin = 20`, lazy hydration RAM budget **`8 MiB`/DO** (`32 MiB` isolate-wide lease cap, ADR-0015/0021).

#### Monotonic State-Machine `WITHOUT ROWID` Multi-Owner Dedup & GC Schema (ABA-Proof)
```sql
CREATE TABLE _premier_blob_refs (
  blob_id             TEXT PRIMARY KEY, -- UUIDv7 (unique physical R2 object key; NEVER reused!)
  blob_kind           TEXT NOT NULL DEFAULT 'spillover' CHECK (blob_kind IN ('spillover', 'upload')),
  r2_key              TEXT NOT NULL,    -- Final canonical R2 object key (spillover OR upload)
  staging_r2_key      TEXT,             -- Direct S3 untrusted staging key (deleted on promote/GC, ADR-0028)
  multipart_upload_id TEXT,             -- R2 multipart upload ID aborted on PENDING expiry
  content_hmac        BLOB,             -- HMAC-SHA256(k_do_cas, sha256Raw); NOT NULL for ACTIVE spillover
  content_sha256      BLOB,             -- Optional S3 ChecksumSHA256 for Direct S3 uploads
  etag                TEXT,             -- Verified R2 ETag for CopyObject/read tamper checks
  byte_length         INTEGER NOT NULL DEFAULT 0,
  workflow_ref_count  INTEGER NOT NULL DEFAULT 0, -- Incremented/decremented by frames/steps/compensations/continueAsNew P2
  domain_ref_count    INTEGER NOT NULL DEFAULT 0, -- Default 1 for domain-owned uploads (ADR-0028); 0 for spillover/ephemeral
  state               TEXT NOT NULL CHECK (state IN ('PENDING', 'QUARANTINED', 'ACTIVE', 'DELETING')),
  kid                 INTEGER NOT NULL, -- TenantKeyRegistry active_key_version; isolates key rotations!
  expires_at_ms       INTEGER,          -- Optional auto-expiry TTL for uploads
  gc_after            INTEGER,          -- lease_until while PENDING (5-15m); deletion floor while DELETING (31d under pitrSafeMode)
  CHECK (blob_kind != 'spillover' OR state != 'ACTIVE' OR content_hmac IS NOT NULL)
) WITHOUT ROWID;
CREATE UNIQUE INDEX idx_blob_refs_active_hmac ON _premier_blob_refs(content_hmac, kid)
  WHERE state = 'ACTIVE' AND blob_kind = 'spillover' AND content_hmac IS NOT NULL;
CREATE INDEX idx_premier_blob_gc              ON _premier_blob_refs(gc_after)
  WHERE state IN ('PENDING', 'DELETING');
```
- **Intra-Cell Content Dedup + Orphan-Proof Write Protocol (v5 Race- & Rotation-Proof):**
  1. Compute `content_hmac = HMAC-SHA256(k_do_cas, sha256Raw)` (no `iv`).
  2. **Key-Version-Isolated Dedup Lookup:** Look up `WHERE content_hmac = ? AND kid = ?active_key_version AND state = 'ACTIVE' LIMIT 1`. Filtering by `kid = active_key_version` guarantees that during partial `v1 → v2` key rotation, new writes NEVER deduplicate onto a `DECRYPT_ONLY` `v1` blob!
  3. **Same-Tx Ordering & Phase-2 TOCTOU Guard:** Inside every `transactionSync()`, execute **ALL** `UPDATE _premier_blob_refs SET ref_count = ref_count + 1 WHERE blob_id = ? AND state = 'ACTIVE'` **strictly BEFORE** any `ref_count -= 1` (preventing a same-tx decrement-then-increment from needlessly flipping `ref_count = 1` to `DELETING`). On a Phase-1 dedup hit committed in Phase 2, verify `changes === 1`; if `changes === 0` (lost race to concurrent dereference), fall back cleanly to step 4 (fresh UUIDv7 `PENDING` → async R2 `PUT` → `ACTIVE`).
  4. **Dedup Miss (including if an older identical blob is `DELETING` or older `kid`):** Allocate a brand-new UUIDv7 `blob_id`, insert `('PENDING', ref_count=0, kid=active_key_version, gc_after=now + 300_000)` in `transactionSync()`, upload encrypted ciphertext to `${jurisdiction ?? "global"}/${cellIdHex}/${blob_id}`, and promote `state='ACTIVE', ref_count=1, gc_after=NULL` atomically with the referencing row in Phase 3 `transactionSync()`.
- **Mathematically ABA-Free Strictly Monotonic GC (Never Revive `DELETING`, Split Refcounts):** Transition to `state = 'DELETING'` (a **strictly terminal state** that can NEVER transition back to `ACTIVE`: even under 31d `pitrSafeMode`!) **iff `workflow_ref_count == 0 AND domain_ref_count == 0`** (or `expires_at_ms <= now AND workflow_ref_count == 0`), setting `gc_after = now + (pitrSafeMode ? 31d : 60s)` so `continueAsNew` P2 reaping ONLY decrements `workflow_ref_count` and never deletes domain-owned uploads (`ADR-0028`). 31d hard-deletes are driven strictly from each Cell's own Alarm Pump P2 (`state = 'DELETING' AND gc_after <= now`), deleting `r2_key` while in-place PITR restores preserve previously `ACTIVE` rows automatically. Stale `PENDING` crash orphans (`gc_after < now`) abort any `multipart_upload_id`, delete `staging_r2_key`, and transition to `DELETING` in P2.
- **Single-Round-Trip Hydration + Pure Upgrade Lenses:** Hydration reads `blob_ids` in 1 parallel `Promise.all` (capped at `8 MiB/DO`, `32 MiB` isolate-wide `instanceEpoch`-tagged lease table per ADR-0015/0021) **before** invoking pure `premier.upgrade` lens chains (`V1 → V2 → ... → Vk`), re-encodes migrated vars, and diffs `_premier_blob_refs` atomically inside one `transactionSync`.
