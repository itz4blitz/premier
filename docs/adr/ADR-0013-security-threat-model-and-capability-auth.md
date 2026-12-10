# ADR-0013: Security Threat Model, Capability Auth, Multi-Tenant Isolation & Cryptography

> **Status: design document, partly implemented.** In the code: `Secret` and `SecretRef` handling, HMAC-signed `SealedRef` tokens (signed, not encrypted), signed RPC requests with a nonce table, and `ML-DSA-65` (FIPS 204) manifest signing helpers. No R2 bundle manifest loading, per-tenant salts, jurisdiction pinning or WebSocket revocation. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); checkpoint compression and R2 spillover.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Deciders:** Premier Security & Runtime Architecture
- **Depends On:** [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context & Trust Boundaries

Standard Schema validation (ADR-0006) verifies payload *shape*, never *identity*, *tenant ownership*, or *code provenance*. Without an explicit security architecture, a multi-tier distributed compiler exposes 12 high-impact attack surfaces: forged `DurableRef` cross-tenant IDOR, unsigned R2 manifest privilege escalation, predictable `waitEvent` spoofing, untrusted CBOR tag/allocation bombs, Dynamic Worker slot-starvation DoS, `@secret` taint leaks, hibernated WebSocket zombie sessions, and container SSRF / 302 credential exfiltration.

Premier defines **6 explicit trust boundaries** enforced at compile time (`premier check --security`) and runtime:
1. **B1 - Internet → Stateless Edge Worker (`worker`):** Untrusted headers, cookies, payloads, webhooks, concurrency.
2. **B2 - Edge Worker → Stateful Cell (`cell` DO):** Authenticated internal RPCs carrying immutable `PrincipalContext` or verified `SealedRef<T>`.
3. **B3 - Cell DO → Dynamic Worker (`env.LOADER`):** Semi-trusted (pinned legacy code) or untrusted (JS/Wasm AI tools).
4. **B4 - Cell DO → Container (`this.ctx.container`):** Fully untrusted Linux microVM sandbox.
5. **B5 - Cell DO ↔ Storage (`SQLite`, `PREMIER_BLOBS`, `PREMIER_BUNDLES`, `replays/`):** Honest-but-curious / tamperable; requires cryptographic authenticity of code/manifests and confidentiality of PII/secrets.
6. **B6 - Self-Hosted Operator / Control Plane (`premier serve`):** No Cloudflare Edge WAF/Access by default; requires explicit `trustedProxies` CIDR allowlists and reverse-proxy rate limiting.

---

## 2. Decisions

### 2.1 Pluggable Auth Kernel & Default-Deny Exposure (Not a Full IdP)

Premier does NOT build user tables, passwords, or OAuth UIs. Instead, it ships a minimal, typed **Zero-Trust Auth & OCap Kernel** with thin (~30-50 LOC) `AuthResolver` adapters for **Better Auth**, **Clerk**, **Cloudflare Access (`Cf-Access-Jwt-Assertion` + JWKS)**, **OIDC/JWT**, **API Keys**, and **`SealedRef` Capability Tokens**.

- **Immutable `ctx.auth`:** Resolved **once at the Edge Worker boundary** into a frozen `PrincipalContext` (`{ principalId, tenantId, sessionId?, roles, scopes, authMethod, issuedAtMs, expiresAtMs, authEpoch }`). NEVER accepted from RPC arguments.
- **Default-Deny Entrypoints:** Every `cell`, `durable`, and `worker` method defaults to **`internal`** (unreachable from Browser/HTTP). External exposure requires explicit `auth` policy recorded in `types.lock`:
  - `auth: "public"` (explicit opt-in: health, login handoff, verified webhooks, `SealedRef`-gated callbacks)
  - `auth: "authenticated"` (valid non-expired `ctx.auth`)
  - `auth: { scopes: [...], tenantBind: "ctx.auth.tenantId" }` (RBAC + automatic tenant scoping)
- **`DurableFn` handles (`fnHash`) are NEVER externally callable** and are hard-rejected on untrusted wire boundaries.

### 2.2 Structural Tenant-Scoped Cell Addressing, `SealedRef<T>` & Write-Once DO Binding

- **Collision-Proof Tenant DO Keys:** Ban raw user-supplied DO IDs (`idFromName(req.orgId)`) in public RPCs. `cell.forTenant(ctx.auth, localId)` derives:
  `doName = "v1:" + base32(SHA256("premier:do-key:v1\0" || u32(len(tenantId)) || tenantId || "\0" || u32(len(cellType)) || cellType || "\0" || u32(len(localId)) || localId))`.
- **Write-Once `_premier_meta` Binding:** On first DO activation, write `tenant_id` (and `min_auth_epoch`) into `_premier_meta`. Every subsequent RPC, event, or alarm verifies `callerTenantId === meta.tenant_id` before executing user code.
- **Split `InternalDurableRef<T>` vs. `SealedRef<T>`:**
  - `InternalDurableRef<T>` (`{ kind, cellId, namespace, jurisdiction? }`, CBOR Tag `40963`) is strictly internal and **HARD-REJECTED** on untrusted wire boundaries (`decodeMode: "untrusted-wire"`).
  - Any handle crossing to browsers, email links, or stateless HTTP Batch MUST be a signed **`SealedRef<T>`**:
    ```text
    SealedRef = "pmr1_" + base64url(payloadCbor || HMAC_SHA256(k_sealed_ref[kid], "premier:sealed-ref:v1\0" || payloadCbor))
    payloadCbor = { kid, ns, id, jur: null | "eu" | "fedramp", ver?, tid, sub?, methods[], exp, jti?, aud }
    ```
    Verified in constant time at the Edge Worker; routes via `jur ? ns.jurisdiction(jur).idFromString(id) : ns.idFromString(id)` (ADR-0021); expired, tampered, wrong-tenant, wrong-jurisdiction, or wrong-method calls return `403`.
- **Cap'n Web Session Attenuation:** Stateful gateway `SessionRoot` authenticates once and mints closure-bound attenuated `RpcTarget` stubs scoped to `(tenantId, principalId, allowedMethods, expiresAtMs)`: clients never supply raw `tenantId` or DO IDs.

### 2.3 Hibernatable WebSocket Dual-Gate Revalidation & Lease-Backed Revocation (v4)
- `ws.serializeAttachment()` stores ONLY `{ principalId, tenantId, sessionId, scopes, expiresAtMs, authEpoch }` capped at Premier's **`<= 2 KiB`** hibernation-density budget (well beneath Cloudflare's `16 KiB` platform hard ceiling) - **NEVER** raw cookies, JWTs, or API keys.
- **Dual-Gate Auth Check (Fixes Passive-Listener Bypass):** Verify `Date.now() < att.expiresAtMs && att.authEpoch >= meta.min_auth_epoch && sessionId ∉ _premier_revoked_sessions` on **BOTH** inbound `webSocketMessage()` **AND** immediately before every outbound `ws.send()` push (closing expired/revoked sockets with `4401`/`4003` instead of broadcasting sensitive data!).
- **Sharded Lease-Backed Fan-Out (Fixes God-Object Amplification, ADR-0030):** Revocation state is sharded into jurisdiction-pinned **`UserSessionCell(j, tid, uid)`** (and `ApiKeyCell(j, keyShard)` for API keys). `ChannelCell` stores compact `WsAuthAttachment = { j, tid, uid, sid, k, ep, exp }` (`~200 B <= 2 KiB`), calls `UserSessionCell.registerLease(sid, channelDoId, clientAuthEpoch, now + 6m)` on first WS per channel (renewed every `~3m` with atomic `revoked_at IS NULL AND auth_epoch == clientAuthEpoch` check, best-effort `unregisterLease` on last close, cap 64 channels/session). On logout/SCIM, `UserSessionCell` bumps `auth_epoch` and fans out `kick(uid, sid?, minAuthEpoch)` durably via `_premier_outbox` at `<= 6` concurrent subrequests.

### 2.4 Event Integrity (`ctx.waitEvent`) & Edge-First Webhook Gate
Every typed event contract in `types.lock` declares one of four strict delivery sources (`source`):
1. **`"internal"` (default):** Deliverable only via internal Worker/DO RPC.
2. **`"principal"`:** Requires valid `ctx.auth`, `auth.tenantId === targetDo.tenantId`, and passing `authorize(ctx.auth, key, payload)`.
3. **`"webhook"`:** Verified **statelessly at the Edge Worker** BEFORE waking any DO: constant-time `HMAC-SHA256` (Stripe, GitHub, Svix/Standard Webhooks, Slack) or post-quantum `ML-DSA-65` (NIST FIPS 204) signature verification, replay timestamp window `|now - ts| <= 300s`, and `<= 256 KiB` body cap. Invalid signatures return `401` at the edge with **zero DO wakeups**.
4. **`"capability"` (Human-in-the-loop / Callback URLs):** `ctx.waitEvent` mints a single-use unguessable Event Capability Token (`evt_cap_` + 256-bit random/HMAC bound to `{ doId, executionId, waitNonce, eventType, exp }`), storing ONLY `SHA256(token)` in `wait_event_token_hash`.
- All events validate against Standard Schema BEFORE touching `_premier_events` / `_premier_inbox`, and bind to `(execution_id, wait_nonce)` so cross-execution event replay is mathematically impossible.

### 2.5 Post-Quantum Cryptography, Key Hierarchy, `ML-DSA-65` Signed Bundles & `Secret<T>` Non-Storability

- **Post-Quantum Cryptography Policy:** Premier avoids classical asymmetric signature schemes (RSA, ECDSA, and Ed25519), which are vulnerable to Shor's algorithm. Symmetric primitives (`HMAC-SHA256` for RPC auth and `SealedRef`, `HKDF-SHA256` for key derivation, `AES-256-GCM` for blob encryption) retain 128-bit post-quantum security against Grover's algorithm. All asymmetric signatures (bundle manifests, erasure certificates, Premier-native webhooks) standardize on **NIST FIPS 204 `ML-DSA-65`** (`alg: "ML-DSA-65"`, JWK `kty: "AKP"`) via native WebCrypto in `workerd` (`webcrypto_modern_algorithms`) and Node 24+.
- **HKDF-SHA256 Domain-Separated Keys + Revocable Per-Tenant `tenant_salt` (ADR-0025, `kid` Dual-Key Rotation):**
  Never reuse raw `WORKERD_CLUSTER_KEY` or `PREMIER_MASTER_KEY` directly. Per-tenant keys (`k_dek`, `k_replay`, `k_pii`) derive through a revocable 256-bit per-tenant `tenant_salt` (`k_tenant_kek(tenantId) = HKDF(K_master, tenant_salt || tenantId, info)` stored in jurisdiction-pinned `TenantKeyRegistry` / BYOK KMS, enabling `<2s` GDPR Art. 17 crypto-shredding!). Derive isolated subkeys:
  - `k_sealed_ref` (`"premier:kdf:v1:sealed-ref"`)
  - `k_idempotency` (`"premier:kdf:v1:idempotency"`)
  - `k_event_cap` (`"premier:kdf:v1:event-cap"`)
  - `k_dek(tenantId)` (`"premier:v3:blob-dek:" + tenantId`, with per-blob subkey `K_blob = HKDF(k_dek, cellIdHex || blob_id)`, ADR-0007)
  - `k_replay(tenantId)` (`"premier:v3:replay-key:" + tenantId`)
  - `k_do_cas(doId)` (`"premier:kdf:v1:cas:" + doId`)
- **`ML-DSA-65` (NIST FIPS 204) Signed Dynamic Worker Bundles & Manifests:**
  - CI signs canonical CBOR of `.manifest.json` (`{ alg: "ML-DSA-65", bundleHash, codeSha256, appVersion, abiVersion, requiredRepoMethods, allowedEvents, authContractsHash, issuedAtMs, kid }`) using offline/CI `PREMIER_BUNDLE_SIGNING_KEY`.
  - Host Worker embeds **pinned `ML-DSA-65` public key(s)** (`kty: "AKP"`) in code/config (NEVER fetched from R2). Before `env.LOADER.get(...)`, Host verifies `crypto.subtle.verify({ name: "ML-DSA-65" }, pinnedPubKey, sig, manifest)` AND `SHA256(mjsBytes) === manifest.codeSha256 === bundleHash`. Compromise of R2 cannot inject JS or escalate `requiredRepoMethods`.
- **Non-Storable `Secret<T>` & Envelope-Encrypted `Redacted<T>` (PII):**
  - `Secret<T>` is a standard branded TypeScript type classified as **`Wire` / Non-Storable** (`PREMIER_E301` if live across any suspension point or returned from `ctx.step` / public RPC!). Workflows store only opaque `SecretRef`s and dereference strictly inside `ctx.step`. `Secret.prototype.toString()` / `toJSON()` / `inspect` return `"[REDACTED:SECRET]"`.
  - `Redacted<T>` / PII frames and R2 spillover blobs support **AES-256-GCM** envelope encryption using `k_dek(tenantId)` with AAD binding `(doNamespace, doIdHex, executionId, bundleHash, stepSeq)` and HMAC-keyed CAS paths (`HMAC_SHA256(k_do_cas, plaintext)`) defeating content-confirmation dictionary attacks.
- **Error, `pcMap` & Replay Redaction:**
  - External `onSendError` strips `stack`, `cause`, `pcMap`, and internal messages for non-`PremierPublicError` errors (returns `{ code, publicMessage, correlationId }`).
  - Internal storage & replay logs apply structural `types.lock` scrubbing + deterministic regex scrubbing (Bearer tokens, JWTs, `sk_live_`, `ghp_`, `xoxb-`, `?token=`) BEFORE buffering. `pcMap` bundles stay operator-RBAC-only. Replay archives live at `replays/v1/${tenantId}/${executionId}/${bundleHash}.ndjson.zst.enc` with HMAC footer, `64 MiB` zstd decompression cap, and default `14d` TTL + crypto-shredding.

### 2.6 Five-Tier Isolation Matrix & Anti-DoS Limits

| Tier | Trust Level | Untrusted AI/Plugin Code? | Mandatory Enforcement |
| :--- | :--- | :--- | :--- |
| **`worker`** | Trusted 1st-party | NO | `AuthResolver`, Edge webhook HMAC gate, `SealedRef`, per-tenant/IP rate limits, Cap'n Web limits (`maxLiveExports=256`, `maxBatchCalls=64`, `maxConcurrentInFlight=16`, `maxOpenStreams=8`, `streamIdleTimeout=30s`) |
| **`cell` (DO)** | Trusted 1st-party | NO | Write-once `tenant_id`, per-fiber `fencing_token`, `CdeDecodeLimits` (pre-alloc `N <= remainingBytes`, `maxDecompressedBytes = 4 MiB`, `maxDepth`, `maxContainers`, `maxTotalItems`, `__proto__` ban), lazy hydration cap **`8 MiB`/DO (`32 MiB` isolate-wide, ADR-0021)**, `20%` (≥512 MiB) SQLite system headroom, fail-closed jurisdictional R2 buckets (`PREMIER_BLOBS_EU`/`FEDRAMP`) |
| **`facet`** | Trusted 1st-party ONLY | **STRICTLY FORBIDDEN** | Max 16 concurrent, max depth 1 (shares parent 128 MB RAM & 10 GB SQLite!) |
| **`dynamic-worker`** | Semi-trusted (legacy) / Untrusted (JS/Wasm AI) | **YES (JS/TS/Wasm)** | `ML-DSA-65` (FIPS 204) manifest check, `PremierOutboundGuard` (no ambient internet), host-side immutable `ctx.props` auto-injecting `tenantId` + per-fiber `fencingToken`, per-turn bridge call (`128`)/byte/wall caps + `QUARANTINED` circuit breaker, **Split Stateless Executor Offload** (`PREMIER_LEGACY_EXECUTOR` vs **zero-secret `PREMIER_UNTRUSTED_EXECUTOR`**) + fail-closed jurisdictional offload (ADR-0009, ADR-0021) |
| **`container`** | Fully Untrusted | **YES (Binaries/Python/Bash)** | Ephemeral single-tenant teardown; `enableInternet: false` default; Outbound Worker enforces domain/port/method allowlist, `redirect: "manual"`, private/CGNAT/link-local IPv4+IPv6 (`169.254.0.0/16`, RFC1918, `100.64.0.0/10`, `::ffff:0:0/96`) blocklist, `SNI === Host`, origin-pinned credential injection |

---

## 3. Mandatory v1.0 Security Verification Gate

CI MUST pass automated security tests asserting: (1) forged `InternalDurableRef`/CBOR Tags `40963`/`40965`/`40966`/`40967`/`fnHash` rejected `400/403`, (2) 1-byte `.manifest.json` tampering fails `ML-DSA-65` check, (3) spoofed/replayed/stale (`>300s`) `waitEvent` webhooks rejected at edge without waking DO, (4) `Premier-CDE` bomb corpus (`AV-01`-`AV-10`: 4 MiB inflate zip bomb, depth 65, Tag 29 forward ref, `__proto__`, zstd 64 MiB bomb) + 500-stub Cap'n Web leak + 12-legacy-version starvation test (0 impact on current traffic), (5) `Secret<T>` compile error & zero secret bytes in errors/frames/blobs/replays, and (6) Container SSRF blocklist (`169.254.169.254`, `100.64.0.1`, `[::ffff:127.0.0.1]`, `302` credential leak).
