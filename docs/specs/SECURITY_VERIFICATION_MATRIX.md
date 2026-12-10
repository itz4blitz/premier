# Premier v3 Security Verification Matrix & Automated Red-Team Penetration Test Suite

> **Status: design document, partly implemented.** The `SEC-01` to `SEC-24` suite as specified does not exist. The security tests that exist are `tests/e2e/hardening/security-and-concurrency.test.ts` and `tests/e2e/cloudflare/rpc-auth.test.ts`; they cover a subset of this matrix. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); checkpoint compression and R2 spillover; `packages/compiler-fuzz`.

- **Document Path:** `docs/specs/SECURITY_VERIFICATION_MATRIX.md`
- **Target System:** Premier (`premier.dev`) - v3 Runtime, Compiler, Dynamic Worker, Container & Self-Hosted Control Plane
- **Normative Alignment:** `ADR-0004`, `ADR-0006`, `ADR-0007`, `ADR-0009`, `ADR-0011`, `ADR-0013`, `ADR-0017`, `ADR-0019`, `ADR-0020`, `ADR-0021`
- **Status:** Normative / Release-Gating Security Specification
- **CI Test Harness:** `packages/compiler-fuzz/security/` (`SEC-01`-`SEC-24`, zero-skip policy on `main`)

---

## 0. Security Architecture Baseline & Trust Boundary Map

Premier enforces defense-in-depth across **six explicit trust boundaries (`B1`-`B6`)** using three interlocking control layers:
1. **Compile-Time Static Verification:** Mandatory compiler diagnostics (`PREMIER_E301`, `PREMIER_E303`, `PREMIER_E304`, `PREMIER_E305`, `PREMIER_E306`, `PREMIER_E506`, `PREMIER_E509`) that reject unsafe capability, SQL, auth, and secret flows before bundle emission.
2. **Premier-CDE Wire vs. Storage Trust Gating:** Distinct decoder profiles (`untrusted-wire` vs. `trusted-storage`) enforcing tag allowlists, structural bounds (`maxDepth=64`, `maxNodes=100_000`, `maxSharedRefs=16_384`, `maxDecompressedBytes=4 MiB` in-DO), and prototype-pollution key bans (`"__proto__"`, `"constructor"`, `"prototype"`).
3. **Cryptographic & Isolation Boundaries:** HKDF-SHA256 domain-separated subkeys with `kid` dual-key rotation (`k_tenant_kek`, `k_sealed_ref`, `k_idempotency`, `k_event_cap`, `k_dek(tenantId, ver)`, per-blob `K_blob`, `k_replay(tenantId, ver)`, `k_do_cas(doId)`), `ML-DSA-65` (NIST FIPS 204) deploy-pinned `.manifest.json` verification, AES-256-GCM R2 spillover with immutable `AAD=(jurisdiction, cellIdHex, blob_id, 0x01, kid)` (never mutable `schemaVer`!), split `PREMIER_LEGACY_EXECUTOR` vs. zero-secret `PREMIER_UNTRUSTED_EXECUTOR`, fail-closed jurisdictional storage/offload (`eu`/`fedramp`), and split-runtime `PremierOutboundGuard` egress enforcement.

```mermaid
flowchart LR
    INET["Internet / Clients / Webhooks / MCP"]
    EDGE["Edge worker (Auth, WS Token, Premier-CDE untrusted-wire)"]
    CELL["cell DO (Trusted Runtime, SQLite, ctx.facets)"]
    DW_LEG["env.LOADER: PREMIER_LEGACY_EXECUTOR (Pinned Versions)"]
    DW_UNT["env.LOADER: PREMIER_UNTRUSTED_EXECUTOR (Zero-Secret)"]
    CTR["container microVM + PremierOutboundGuard"]
    STOR["Storage: DO SQLite / R2 (PREMIER_BLOBS[_EU|_FEDRAMP]) / PRMR..RMRP Replays"]
    SH["Self-Hosted premier serve + Operator Reverse Proxy"]

    INET -->|"B1: untrusted-wire"| EDGE
    EDGE -->|"B2: Cap'n Web RPC + SealedRef"| CELL
    CELL -->|"B3: ML-DSA-65 .manifest.json + Isolated DW"| DW_LEG
    CELL -->|"B3: Zero-Secret DW"| DW_UNT
    CELL -->|"B4: Jurisdictional Offload + OutboundGuard"| CTR
    CELL <-->|"B5: trusted-storage + AES-256-GCM + SQL Guard"| STOR
    SH -->|"B6: Trusted Proxy CIDR / Operator Boundary"| EDGE
```

### Normative Premier-CDE Tag & Decoder Policy Reference

| CBOR Tag | Type / Semantics | `untrusted-wire` | `trusted-storage` | Special Handling / Hard Invariant |
| :--- | :--- | :--- | :--- | :--- |
| `28` / `29` | Shared Value / Shared Ref (Cycles) | **HARD REJECT** | Allowed | `maxSharedRefs = 16_384`; rejected immediately on `untrusted-wire` before graph construction. |
| `40962` | `RegisteredError` | Allowed (Sanitized) | Allowed (Full) | **Strips `stack` (and internal `cause` frame metadata)** on `untrusted-wire`. |
| `40963` | `InternalDurableRef` | **HARD REJECT** | Allowed | Never crosses `B1`/`B2` external wire (`PREMIER_E306`). |
| `40964` | `SealedRef` | Allowed | Allowed | Verified via HMAC-SHA256 (`k_sealed_ref`, `kid`), bound to `(tenantId, cellId, refClass, exp)`. |
| `40965` | `SecretRef` | **HARD REJECT** | Allowed | Opaque handle referencing vault/env secret; never serialized to `untrusted-wire`. |
| `40966` | `R2SpilloverPointer` | **HARD REJECT** | Allowed | Never accepted from client wire; R2 fetch enforces immutable `AAD=(jurisdiction, cellIdHex, blob_id, 0x01, kid)` and path binding. |
| `40967` | `DurableFnRef` | **HARD REJECT** | Allowed | Internal resumable closure reference; blocked on wire at compile time (`PREMIER_E306`) and decode time. |
| *Structural* | Depth / Nodes / Decompression / Keys | Enforced | Enforced | `maxDepth=64`, `maxNodes=100_000`, `maxSharedRefs=16_384`, `maxDecompressedBytes=4 MiB` (in-DO), forbidden keys `"__proto__"`, `"constructor"`, `"prototype"`. |

---

## 1. STRIDE Threat Matrix Across All 6 Trust Boundaries (`B1`-`B6`)

Every threat (`T-01`-`T-24`) is mapped 1-to-1 to a mandatory CI red-team penetration test (`SEC-01`-`SEC-24` in Section 4).

| Threat ID | Boundary | STRIDE | Concrete Attack Scenario | Compile-Time Control | Runtime / Cryptographic Control | Test ID |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`T-01`** | `B1` Internet → Edge `worker` | **S, E** | Unauthenticated invocation of an exposed handler, forged webhook delivery without HMAC/signature verification, or passing raw `InternalDurableRef`/`DurableFn` over HTTP/WS wire. | `PREMIER_E306` rejects exported routes/RPCs lacking explicit `auth` policy, webhooks lacking a registered verifier, and any `InternalDurableRef`/`DurableFn` in wire-reachable types. | Edge `worker` fail-closed auth middleware denies requests without verified principal or webhook verifier; `untrusted-wire` decoder rejects tags `40963`/`40967` prior to dispatch. | `SEC-01` |
| **`T-02`** | `B1` Internet → Edge `worker` | **T, D, I** | Malicious Premier-CDE payload sent over `B1` containing `trusted-storage`-only tags (`28`/`29`, `40963`, `40965`, `40966`, `40967`), prototype-pollution keys (`"__proto__"`, `"constructor"`, `"prototype"`), >64 nesting depth, >100,000 nodes, or probing `40962` (`RegisteredError`) for server stack traces. | Typed wire schemas disallow cyclic/internal types on public endpoints (`PREMIER_E306`). | `untrusted-wire` Premier-CDE decoder hard-rejects tags `28`/`29`/`40963`/`40965`/`40966`/`40967`, rejects forbidden keys before materialization, caps `maxDepth=64` & `maxNodes=100_000`, and strips `stack` from `40962` (`RegisteredError`) before egress. | `SEC-02` |
| **`T-03`** | `B1` Internet → Edge `worker` | **E, S** | MCP OAuth 2.1 / RFC 9728 scope escalation: attacker presents a valid bearer token minted for `tools:read` or a different resource URI (`aud`), or tampers with `/.well-known/oauth-protected-resource` metadata / cross-tenant MCP tool invocation to execute privileged write/admin tools. | Tool manifest binds each MCP tool handler to explicit required OAuth scopes and `auth` policy (`PREMIER_E306`). | Edge MCP gateway enforces RFC 9728 canonical resource indicator (`aud` exact match), verifies JWT signature & `exp`/`nbf`, intersects token `scope` against tool's required scope set (fail-closed `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`), and binds `tenantId` solely from verified token claims. | `SEC-03` |
| **`T-04`** | `B1` Internet → Edge `worker` | **S, E, D** | Hybrid WebSocket revocation bypass & hibernation attachment abuse: attacker continues sending frames over an already-open WebSocket after user logout, replays a token older than `5m` on reconnect, or inflates WS metadata to exceed `serializeAttachment <= 2 KiB` / exfiltrate session secrets via attachment persistence. | Auth policy enforces WS upgrade validation (`PREMIER_E306`) and blocks `Secret<T>` in attachment schemas (`PREMIER_E301`). | Short-lived `5m` signed WS tokens (`exp <= iat + 300s`); logout triggers User/Session Cell fan-out that immediately closes live sockets (`4401`) and increments epoch; DO rejects `serializeAttachment` payloads `> 2048` bytes and strips secret/PII fields. | `SEC-04` |
| **`T-05`** | `B2` Edge `worker` → `cell` DO | **E, T** | Cap'n Web RPC boundary bypass: attacker invokes TypeScript `private`/`protected` methods on an `RpcTarget` (which are erased at JS runtime) or leaks an un-duplicated `RpcStub` across handler/async boundaries causing capability confusion or use-after-dispose hijacking. | `PREMIER_E304` forbids TS `private`/`protected` members on `RpcTarget` subclasses (requiring JS `#private` syntax); `PREMIER_E305` forbids escaping `RpcStub` without explicit `.dup()`. | Runtime `RpcTarget` dispatch allowlist generated from compiler manifest permits only explicitly exported public RPC symbols; `#private` slots are inaccessible via property lookup; stub table invalidates disposed capabilities deterministically. | `SEC-05` |
| **`T-06`** | `B2` Edge `worker` → `cell` DO | **T, E, R** | Cross-cell / cross-tenant forgery or replay of `40964` (`SealedRef`), idempotency keys, or event capabilities, or `kid` downgrade attack attempting to verify a forged MAC under a retired/unknown `kid` or reuse a key across domains. | Compiler isolates capability handle types (`SealedRef`, `EventCap`, `IdempotencyKey`) from raw strings. | HKDF-SHA256 domain separation (`k_sealed_ref`, `k_idempotency`, `k_event_cap`) with constant-time MAC verification; `SealedRef` binds `(kid, tenantId, targetCellId, refType, nonce, exp)`; `kid` dual-key rotation accepts only `[currentKid, previousKid]` within grace window and rejects retired/unknown `kid`. | `SEC-06` |
| **`T-07`** | `B2` Edge `worker` → `cell` DO | **I** | `Secret<T>` & PII exfiltration across RPC, yield, logging, or error boundaries via closures, `Error.cause`, `JSON.stringify`, `console.log`/OTel, template literals, `Proxy`/getter traps, or `ctx.step` return values. | `PREMIER_E301` performs taint/escape analysis blocking `Wire` and `Secret<T>` values (and closures capturing them) from crossing `yield` / `ctx.step` / RPC serialization boundaries. | `Secret<T>` runtime wrapper uses private `#value` slot, throwing/redacting on `toJSON`, `toString`, `valueOf`, `[Symbol.toPrimitive]`, `util.inspect.custom`; runtime proxy-unwrapping guard and pre-emission redactor scrub raw secret bytes across OTel, logs, errors (`40962`), and step outputs. | `SEC-07` |
| **`T-08`** | `B2` Edge `worker` → `cell` DO | **E, I** | Unauthorized `ctx.facets` invocation or smuggling: Edge caller or untrusted code attempts to serialize, forward, or invoke internal `ctx.facets` capabilities across `B1`/`B2` or inject a synthetic facet reference via Premier-CDE. | `PREMIER_E306` prohibits `ctx.facets` handles in wire-exposed types/returns; `PREMIER_E305` enforces ownership discipline. | `ctx.facets` are strictly trusted-only in-DO capability objects backed by non-serializable private symbols; Premier-CDE encoder throws on facet handles and decoder has no tag capable of constructing a facet. | `SEC-08` |
| **`T-09`** | `B3` `cell` DO → Dynamic Worker `env.LOADER` | **T, E** | Supply-chain / bundle tampering at `env.LOADER`: attacker or compromised storage/control-plane channel supplies a modified Dynamic Worker script or tampered `.manifest.json` with broadened permissions, altered entrypoint, or swapped signing key. | Build pipeline emits canonical deterministic `.manifest.json` containing SHA-256 hashes of all module chunks and declared capability bounds. | `cell` DO verifies `ML-DSA-65` (FIPS 204) signature over `.manifest.json` against **deploy-pinned public keys** (`kty: "AKP"`, never fetched from untrusted storage or the manifest itself) and verifies SHA-256 digest of every loaded module before `env.LOADER.get(...)`. | `SEC-09` |
| **`T-10`** | `B3` `cell` DO → Dynamic Worker `env.LOADER` | **I, E** | Sandbox escape / credential harvesting inside `PREMIER_UNTRUSTED_EXECUTOR`: user-supplied/untrusted code inspects `env`, `globalThis`, `process`, or RPC arguments to steal platform API keys, HKDF root material, `ctx.facets`, or `PREMIER_LEGACY_EXECUTOR` bindings. | Untrusted executor bundles are compiled under strict zero-capability profile (`PREMIER_E306` / `PREMIER_E301`). | Strict split between `PREMIER_LEGACY_EXECUTOR` and **zero-secret `PREMIER_UNTRUSTED_EXECUTOR`**: untrusted DW receives an empty `env` binding set (zero secrets, zero R2/SQLite bindings, zero `ctx.facets`, `globalOutbound: null` or `PremierOutboundGuard` only). | `SEC-10` |
| **`T-11`** | `B3` `cell` DO → Dynamic Worker `env.LOADER` | **D** | 12-legacy-version Dynamic Worker starvation attack: attacker triggers or stalls workflows pinned across 12+ distinct historical bundle versions simultaneously in `PREMIER_LEGACY_EXECUTOR`, attempting to exhaust isolate slots, DO memory, or block current-version traffic. | Version-pinning metadata declares bounded migration/drain windows per release manifest. | `PREMIER_LEGACY_EXECUTOR` enforces strict LRU isolate pool cap (e.g., max active legacy versions per cell/worker with eviction + backpressure), per-version memory/CPU wall-clock budgets, and dedicated scheduling quota isolating current-version execution from legacy drain traffic. | `SEC-11` |
| **`T-12`** | `B3` `cell` DO → Dynamic Worker `env.LOADER` | **D, T** | Decompression bomb or shared-ref graph explosion returned from a Dynamic Worker into the parent `cell` DO to OOM-crash the DO isolate (`>4 MiB` inflated payload, `>16,384` shared refs, `>100,000` nodes, or cyclic graph returned over untrusted DW boundary). | DW return schemas validated at compile time where statically known. | `cell` DO treats all `PREMIER_UNTRUSTED_EXECUTOR` return frames as `untrusted-wire` (rejecting tags `28`/`29`/`40963`/`40965`/`40966`/`40967`) and enforces streaming `maxDecompressedBytes = 4 MiB`, `maxDepth = 64`, `maxNodes = 100_000`, `maxSharedRefs = 16_384` before allocating JS objects. | `SEC-12` |
| **`T-13`** | `B4` `cell` DO → `container` microVM | **E, I** | Container SSRF to cloud metadata or internal networks: code running in a `container` microVM probes `169.254.169.254`, RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64.0.0/10`), loopback (`127.0.0.0/8`), or IPv4-mapped IPv6 (`[::ffff:127.0.0.1]`, `[::ffff:169.254.169.254]`) directly or via obfuscated IP encodings. | Static URL/egress manifest validation flags hardcoded private/link-local literals at build time where statically resolvable. | Container network namespace has no direct internet route; all egress transits `PremierOutboundGuard` which normalizes IPv4/IPv6 (unwrapping IPv4-mapped IPv6, NAT64, octal/hex/int IPs) and denies all non-global CIDRs at the socket-connect layer. | `SEC-13` |
| **`T-14`** | `B4` `cell` DO → `container` microVM | **I, E** | DNS rebinding & cross-origin redirect credential theft: attacker controls a `TTL=0` DNS domain that flips from a public IP during validation to `169.254.169.254` during connect, or returns HTTP `302`/`307` redirecting an authenticated request (`Authorization`/`Cookie`) to an attacker-controlled or internal host. | Egress allowlist policies restrict permitted target origins and redirect modes. | `PremierOutboundGuard` performs single-shot DNS resolution, validates every returned IP against the CIDR denylist, and dials the validated IP literal directly (eliminating TOCTOU); HTTP redirect handler re-validates every hop (`maxRedirects=5`) and unconditionally strips `Authorization`, `Proxy-Authorization`, `Cookie`, and custom secret headers on any scheme/host/port change. | `SEC-14` |
| **`T-15`** | `B4` `cell` DO → `container` microVM | **T, S** | Domain fronting (`SNI !== Host`): container workload establishes a TLS connection with `SNI = allowed.example.com` (passing allowlist check) while sending HTTP `Host: forbidden.internal.tld` or HTTP/2 `:authority` mismatch to reach disallowed backends on shared CDN edges. | Static egress policies require exact hostname allowlisting. | `PremierOutboundGuard` parses both TLS ClientHello `server_name` (SNI) and HTTP `Host` / HTTP/2 `:authority`, normalizes punycode/case, verifies strict equality (`SNI === Host`), validates certificate SAN against both, and rejects duplicate `Host` headers or raw-IP SNI. | `SEC-15` |
| **`T-16`** | `B4` `cell` DO → `container` microVM | **I, R** | Jurisdictional residency escape on compute offload: an `eu` or `fedramp` cell requests container microVM offload while the regional container pool is degraded or misconfigured, risking silent fallback to a `global`/US container cluster. | Cell jurisdiction (`eu` / `fedramp`) is statically declared in cell manifest and propagated into offload routing metadata. | Jurisdictional offload router is **fail-closed**: `eu` and `fedramp` cells may only dispatch to attestable regional pools matching their exact jurisdiction; pool unavailability or region-header mismatch aborts with `503 PREMIER_JURISDICTION_UNAVAILABLE`: zero fallback to `global`. | `SEC-16` |
| **`T-17`** | `B5` `cell` DO ↔ Storage SQLite/R2/replays | **T, E, I** | SQL injection, internal metadata tampering, or cross-tenant SQLite read/write: app code attempts raw string SQL interpolation, queries `_premier_*` or `__cf_*` internal tables, executes `PRAGMA`/`ATTACH`/`VACUUM`/DDL, or omits `WHERE tenant_id = ctx.tenantId`. | `PREMIER_E303` blocks raw SQL and `_premier_*`/`__cf_*` references; `PREMIER_E506` blocks forbidden SQL/`PRAGMA`/DDL/stacked statements; `PREMIER_E509` requires `tenant_id = ctx.tenantId` predicate on multi-tenant queries. | SQLite statement authorizer & runtime query wrapper re-validates compiled SQL AST/hash, blocks `_premier_*`/`__cf_*` and `PRAGMA`/DDL/multi-statement execution at runtime, and enforces parameterized `tenant_id` binding from trusted `ctx.tenantId`. | `SEC-17` |
| **`T-18`** | `B5` `cell` DO ↔ Storage SQLite/R2/replays | **T, I** | Cross-Cell R2 spillover pointer replay, ciphertext transplant, or jurisdictional storage leak: attacker replays Cell A's `40966` (`R2SpilloverPointer`) into Cell B, swaps R2 objects between keys/kids, forces nonce reuse, or causes an `eu`/`fedramp` spillover write to land in global `PREMIER_BLOBS`. | Storage tier mandates typed spillover API; `40966` forbidden on `untrusted-wire`. | R2 spillover encrypts with AES-256-GCM using per-blob HKDF subkey `K_blob` derived from `k_dek(tenantId, kid)`, fresh CSPRNG 96-bit nonce per write, and immutable `AAD=(jurisdiction, cellIdHex, blob_id, 0x01, kid)`; object path uses unique never-reused UUIDv7 `${jurisdiction ?? "global"}/${cellIdHex}/${blob_id}` with intra-Cell `content_hmac` dedup in `_premier_blob_refs`; `eu`/`fedramp` cells bind strictly to `PREMIER_BLOBS_EU`/`PREMIER_BLOBS_FEDRAMP` with fail-closed abort if binding absent. | `SEC-18` |
| **`T-19`** | `B5` `cell` DO ↔ Storage SQLite/R2/replays | **T, D** | Replay archive tampering or decompression DoS: attacker truncates, reorders, or bit-flips a `PRMR`...`RMRP` `.ndjson.zst.enc` replay file, forges the footer, or crafts a high-ratio zstd bomb that inflates past `64 MiB` inside the replay loader. | Replay format schema is versioned and strictly validated by the replay decoder crate. | Replay archive encrypts with `k_replay(tenantId)` and appends an authenticated HMAC footer over `PRMR` header + frame count + ciphertext + `RMRP` trailer (verified constant-time prior to replay execution); streaming zstd decoder aborts hard when cumulative output exceeds `64 MiB`. | `SEC-19` |
| **`T-20`** | `B5` `cell` DO ↔ Storage SQLite/R2/replays | **I, R, T** | Replay secret leakage & `--live-fork` production side-effect attack: sensitive bearer tokens/API keys/PII enter a recorded replay log, or an engineer running `premier replay --live-fork` triggers real outbound HTTP/webhook/Stripe calls against production endpoints. | `PREMIER_E301` prevents `Secret<T>` from entering journaled state; replay CLI flags default `--live-fork` egress to `DENY`. | Pre-buffer secret/token scrubber redacts `Secret<T>` values, `Authorization`/`Cookie`/`Set-Cookie`, JWTs, and registered token patterns **before** buffering/compression/encryption into `PRMR`...`RMRP`; `--live-fork` installs a hard-deny egress interceptor by default (rejecting all outbound network calls unless explicitly unlocked per-host with non-prod creds). | `SEC-20` |
| **`T-21`** | `B6` Self-Hosted `premier serve` operator/proxy | **S, E** | Client IP & jurisdiction header spoofing on self-hosted deployments: direct internet attacker sends forged `CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`, or `X-Premier-Jurisdiction` headers to bypass IP rate limits, geo/jurisdiction gates, or audit attribution. | Self-hosted config schema requires explicit `trustedProxies` CIDR list (default: empty / trust none). | `premier serve` strips and ignores `CF-Connecting-IP`, `X-Forwarded-For`, and internal routing headers unless the immediate TCP peer IP matches `trustedProxies`; when unmatched, uses raw socket `remoteAddr` and rejects spoofed internal jurisdiction headers (`400`/`403`). | `SEC-21` |
| **`T-22`** | `B6` Self-Hosted `premier serve` operator/proxy | **I, T** | Self-hosted HKDF root key / `kid` rotation mishandling: operator misconfiguration exposes master key in `/metrics` or `/debug/config`, reuses raw master secret without HKDF domain separation, or continues accepting revoked `kid` tokens after dual-key rotation window closes. | Configuration validator rejects weak/short (<256-bit) root keys and forbids overlapping `kid` identifiers at startup. | `premier serve` derives all six subkeys strictly via HKDF-SHA256 with distinct `info` labels (`k_sealed_ref`, `k_idempotency`, `k_event_cap`, `k_dek(tenantId)`, `k_replay(tenantId)`, `k_do_cas(doId)`), zeroizes key buffers on rotation/shutdown, redacts key env vars from diagnostics/metrics, and rejects retired `kid` after grace expiry. | `SEC-22` |
| **`T-23`** | `B6` Self-Hosted `premier serve` operator/proxy | **E, T, I** | Local filesystem / SQLite path traversal in self-hosted storage driver: crafted `tenantId`, `cellId`, or `blobKey` containing `../`, `%2e%2e`, null bytes, Windows drive letters, or symlinks escapes the local SQLite/R2-emulator/replay data directory to read host files (`/etc/passwd`, `.env`, TLS private keys). | Path identifiers constrained to canonical hex/UUID grammar at API boundary. | Self-hosted storage adapter hashes/validates `cellIdHex` (`^[0-9a-f]{64}$`) and `hmacHex` (`^[0-9a-f]{64}$`), opens files with `O_NOFOLLOW` / canonical root-prefix containment check (`canonicalPath.startsWith(dataRoot)`), and rejects any symlink or traversal segment before syscalls. | `SEC-23` |
| **`T-24`** | `B6` Self-Hosted `premier serve` operator/proxy | **R, D, T** | HTTP request smuggling (`CL.TE` / `TE.CL` / dual `Content-Length`), oversized body OOM DoS bypassing Cloudflare Edge limits, and forged/missing audit trails on `premier serve` behind Nginx/Envoy/ALB. | Self-hosted HTTP ingress config enforces strict RFC 9112 parser mode and hard body caps (`<= 4 MiB` wire payload). | `premier serve` rejects ambiguous `Transfer-Encoding` + `Content-Length` combinations (`400`), enforces strict streaming body & header byte limits matching Edge `worker`, and emits tamper-evident structured audit events (request ID, verified peer IP, `kid`, `tenantId`, decision) for every auth/policy denial. | `SEC-24` |

---

## 2. `Secret<T>` & PII Exfiltration Bypass Matrix (8 Attack Paths)

`Secret<T>` is a nominal, non-serializable capability wrapper holding sensitive material in a private JS `#value` slot (never an enumerable property or symbol on `this`). Exfiltration attempts MUST be defeated by **both** compile-time taint analysis (`PREMIER_E301`) and runtime containment so that a TypeScript `as any` cast, dynamic reflection, or third-party npm library cannot leak raw secret bytes.

| # | Attack Path | Adversarial Bypass Attempt | Compile-Time Control | Runtime / Cryptographic Control | Residual Edge Cases & Defense-in-Depth | CI Test |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | **Closures** | Capturing `secret` or `const raw = secret.expose()` inside an arrow function passed to `ctx.step(() => fetch(..., raw))`, `DurableFn`, alarm/timer callback, or RPC callback so the closure environment is serialized or persisted across a yield. | **`PREMIER_E301`** performs lexical capture & escape analysis: any `Secret<T>` or `Wire`-tainted variable (including variables derived from `.expose()`) captured by a closure crossing `yield`, `ctx.step`, `DurableFn`, or RPC boundary fails compilation. | `DurableFnRef` (`40967`) serializer inspects captured frame slots; any `Secret<T>` instance causes immediate `PremierSecretEscapeError`. `40967` is hard-rejected on `untrusted-wire`. Ephemeral `expose()` scopes invalidate/audit taint if a callback outlives the synchronous scope. | Indirect side-channel via closure storing `raw` into module-level `let cache`: defeated by DO isolate-per-tenant isolation + `PREMIER_E301` module-global taint rule blocking `.expose()` results from mutating module-scoped bindings. | `SEC-07a` |
| **2** | **`Error.cause` (and Error properties)** | Throwing `new Error("fail", { cause: secret })`, `new Error(\`bad \${secret.expose()}\`)`, `AggregateError([secret])`, or attaching `err.meta = secret` so Premier serializes the error via `40962` (`RegisteredError`) onto `untrusted-wire` or into crash telemetry. | **`PREMIER_E301`** flags `Secret<T>` and tainted `.expose()` derivatives passed into `Error` constructors, `{ cause }`, custom error fields, or `throw` expressions across handler/step boundaries. | `40962` (`RegisteredError`) serializer **strips `stack` and arbitrary non-allowlisted properties on `untrusted-wire`**, recursively traverses `cause`/`errors[]` stripping any `Secret<T>` to `"[REDACTED:Secret]"`, and runs the active-secret Aho-Corasick/byte-match scrubber against `message` and `cause.message` using registered live secret values in the current invocation context. | Substring/base64-encoded leakage (e.g., `btoa(secret.expose())`): `PREMIER_E301` propagates taint through `btoa`/`Buffer.from`/string ops; runtime scrubber additionally checks base64 & URL-encoded forms of active `Secret<T>` values (`len >= 8`). | `SEC-07b` |
| **3** | **`JSON.stringify`** | Calling `JSON.stringify(secret)`, `JSON.stringify({ k: secret })`, `Response.json({ token: secret })`, or `structuredClone(secret)` to dump underlying value to HTTP responses, logs, or KV/R2. | **`PREMIER_E301`** forbids passing `Secret<T>` to `JSON.stringify`, `Response.json`, `PremierCDE.encode` (`untrusted-wire`), or wire-return types. | `Secret.prototype.toJSON()` is non-configurable (`Object.defineProperty(..., { writable: false, configurable: false })`) and returns `"[REDACTED:Secret]"` (or throws in strict mode). `Secret` stores its payload in a JS `#value` private field (not enumerable via `Object.keys`, `Object.getOwnPropertyNames`, `Reflect.ownKeys`, or `structuredClone`). `structuredClone` throws `DataCloneError` on non-cloneable internal handle. | Monkey-patching `Secret.prototype.toJSON` or `Object.prototype`: `Secret.prototype` and `Secret` constructor are `Object.freeze()`d during runtime bootstrap before user code executes. | `SEC-07c` |
| **4** | **`console.log` / OTel** | Passing `secret` or `{ auth: secret.expose() }` to `console.log`/`warn`/`error`/`dir`/`table`, `span.setAttribute("token", ...)`, `span.addEvent(...)`, or OTel baggage/log exporters. | **`PREMIER_E301`** flags `Secret<T>` and `.expose()` tainted expressions passed to `console.*`, logger sinks, and OTel `setAttribute`/`addEvent`/`recordException` APIs. | `Secret.prototype[Symbol.for("nodejs.util.inspect.custom")]` and `toString()` return `"[REDACTED:Secret]"`. Premier's patched `console.*` sink and OTel `SpanProcessor` / `LogRecordProcessor` run a synchronous pre-export redactor that replaces `Secret<T>` objects, strips sensitive attribute keys (`authorization`, `cookie`, `api_key`, `password`, `token`, `secret`), and scrubs any byte-match (raw/base64/hex) of active invocation secrets before bytes leave the isolate. | Character-by-character logging (`for (const c of secret.expose()) console.log(c)`): `PREMIER_E301` taints indexed/iterated characters of `.expose()` and forbids passing tainted chars to log sinks. | `SEC-07d` |
| **5** | **Template Literals & Coercion** | Coercing `Secret<T>` via `` `Bearer ${secret}` ``, `"" + secret`, `String(secret)`, `${secret.valueOf()}`, or `Array.prototype.join([secret])`. | **`PREMIER_E301`** rejects `Secret<T>` inside template literal interpolations and string concatenation expressions (`+`, `.concat()`, `.join()`). | `Secret.prototype[Symbol.toPrimitive]`, `.toString()`, and `.valueOf()` are frozen, non-configurable methods that unconditionally return `"[REDACTED:Secret]"` (never `#value`). Only explicit `secret.expose(reason)` inside an audited sink returns the raw primitive. | Passing `secret.expose()` into a template literal: taint tracker follows `.expose()` return value (`TaintedSecretString` branded type) through template literals and blocks it from crossing yield, wire, or log sinks (`PREMIER_E301`). | `SEC-07e` |
| **6** | **`Proxy` / Getter Traps** | Wrapping an object `{ get token() { return secret.expose(); } }` or `new Proxy({}, { get: () => secret.expose() })` and returning it from a handler, `ctx.step`, or passing it to `JSON.stringify` / Premier-CDE so static type checks see `{ token: string }` while runtime serialization triggers the getter and exfiltrates the secret. | **`PREMIER_E301`** analyzes getter bodies and `Proxy` trap handlers (`get`, `ownKeys`, `getOwnPropertyDescriptor`): any getter/trap referencing `Secret<T>` or `.expose()` marks the enclosing object/proxy as `Secret`-tainted and blocks it from crossing wire/yield/log boundaries. | Premier-CDE encoder **rejects `Proxy` instances** (via `util.types.isProxy` / runtime V8 intrinsic check) and **only serializes own data properties** (`Object.getOwnPropertyDescriptor(obj, k)` must have `value` and NO `get` accessor - accessor properties throw `PremierAccessorNotSerializableError`). Additionally, the wire/step egress scrubber scans serialized output bytes for active secret matches as final defense-in-depth. | Defining a getter on `Object.prototype` to intercept serialization: forbidden keys (`"__proto__"`, `"constructor"`, `"prototype"`) are blocked and `Object.prototype` is frozen at isolate startup. | `SEC-07f` |
| **7** | **`ctx.step` Return Value & Yield Persistence** | Returning `secret`, `{ k: secret.expose() }`, or a `Wire` handle from `await ctx.step("fetch", () => ...)` or holding a `Secret<T>` across a durable `yield` point, causing the raw secret to be written into DO SQLite step journal or R2 spillover. | **`PREMIER_E301`** explicitly forbids `Wire` and `Secret<T>` (plus any tainted derivative of `.expose()`) from appearing in `ctx.step` return types or live variable sets across durable `yield` checkpoints. | At runtime, `ctx.step` result serialization encodes via `trusted-storage` **with `allowRawSecrets: false`**: any `Secret<T>` instance is rejected (`PremierSecretPersistenceError`), and the active-secret byte scrubber inspects the encoded step payload before SQLite/R2 commit; if a raw exposed secret value is detected in step output, the step transaction aborts and rolls back rather than persisting plaintext. Legitimate secret references must be stored only as opaque `40965` (`SecretRef`) pointers. | Split-byte exfiltration across two steps (`step1` returns first half, `step2` returns second half): `PREMIER_E301` taints `slice`/`substring` derivatives of `.expose()` so neither half can be returned from `ctx.step`. | `SEC-07g` |
| **8** | **Replay Log Scrubbing (`PRMR`...`RMRP`)** | Secrets or PII appear in inbound HTTP `Authorization`/`Cookie`/`X-Api-Key` headers, OAuth callback query strings (`?code=...&access_token=...`), outbound webhook payloads, SQL bind parameters, or `stdout`/`stderr`, risking archival in `.ndjson.zst.enc` replay files downloadable by engineers. | `PREMIER_E301` prevents `Secret<T>` from entering replayable event state; schema `@pii`/`@secret` annotations mark fields for mandatory deterministic redaction. | **Pre-buffer secret/token scrubbing:** The replay capture pipeline executes a deterministic redactor **before** entries enter the in-memory NDJSON ring buffer, before zstd compression, and before `k_replay(tenantId)` encryption. It scrubs: (a) all active `Secret<T>` byte sequences (raw, base64, URL-encoded), (b) sensitive HTTP headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, `X-Premier-Secret`), (c) sensitive query params (`token`, `code`, `key`, `secret`, `sig`, `password`), and (d) regex patterns for JWTs, AWS/Cloudflare/Stripe/GitHub keys. Replaced with deterministic keyed HMAC pseudonyms (`[REDACTED:<sha256_8>]`) to preserve replay determinism without storing plaintext. | Non-standard custom header carrying a secret (e.g., `X-Custom-Foo: sk_live_...`): caught by both the active-secret byte matcher and the structured token-prefix pattern scrubber before buffering. | `SEC-20a` |

---

## 3. Container & `PremierOutboundGuard` SSRF Bypass Matrix

Container microVMs (`B4`) execute untrusted or semi-trusted workloads inside a restricted network namespace with **zero direct routing to the host, cloud metadata services, or the public internet**. All outbound HTTP(S)/TCP egress MUST transit `PremierOutboundGuard`, which operates outside the container microVM trust domain.

```mermaid
flowchart LR
    CTR["container microVM (No Direct Route)"]
    GUARD["PremierOutboundGuard (Host/Edge Boundary)"]
    DNS["Single-Shot Recursive Resolver"]
    POLICY["IP/CIDR Denylist + SNI===Host + Redirect Scrubber"]
    DIAL["Pinned-IP TCP/TLS Dialer (peername() Re-Check)"]
    EXT["Public Internet Target"]

    CTR -->|"HTTP(S) Egress"| GUARD
    GUARD --> DNS
    DNS -->|"Resolved IP Set"| POLICY
    POLICY -->|"All IPs Global & Allowlisted"| DIAL
    POLICY -.->|"Any Private / Mapped / CGNAT / Mismatch"| DENY["HARD DENY (403 / ECONNREFUSED + Audit)"]
    DIAL -->|"Verify TLS SAN + peername()"| EXT
```

### Mandatory Non-Global IP / CIDR Denylist (Hard-Blocked at Socket Dial)

| Address Family | Blocked CIDR / Range | Purpose / Threat |
| :--- | :--- | :--- |
| IPv4 | `0.0.0.0/8` | "This host" / Linux loopback alias |
| IPv4 | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | RFC 1918 private networks |
| IPv4 | `100.64.0.0/10` | RFC 6598 CGNAT (Tailscale, internal cloud meshes, Fly.io) |
| IPv4 | `127.0.0.0/8` | Loopback |
| IPv4 | `169.254.0.0/16` | Link-local & Cloud IMDS (`169.254.169.254`, ECS `169.254.170.2`) |
| IPv4 | `192.0.0.0/24`, `192.0.2.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24` | IETF protocol, benchmarking, TEST-NET |
| IPv4 | `224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255/32` | Multicast, reserved, limited broadcast |
| IPv6 | `::/128`, `::1/128` | Unspecified & IPv6 loopback |
| IPv6 | `::ffff:0:0/96` | **IPv4-mapped IPv6** (unwrapped to IPv4 and checked against IPv4 denylist; raw mapped literals also blocked if target IPv4 is non-global) |
| IPv6 | `64:ff9b::/96`, `64:ff9b:1::/48` | NAT64 translation prefixes (embedded last 32 bits checked against IPv4 denylist + blocked by default) |
| IPv6 | `100::/64` | Discard-only prefix |
| IPv6 | `2001::/32`, `2002::/16` | Teredo & 6to4 tunneling (can encapsulate RFC 1918/IMDS) |
| IPv6 | `fc00::/7` | Unique Local Addresses (ULA) |
| IPv6 | `fe80::/10` | Link-local (`fe80::...` cloud metadata / neighbor discovery) |
| IPv6 | `ff00::/8` | Multicast |

### SSRF Bypass Attack Matrix

| Bypass Class | Concrete Adversarial Payloads | Why Naive Guards Fail | `PremierOutboundGuard` Hard Enforcement | CI Test |
| :--- | :--- | :--- | :--- | :--- |
| **1. IPv4 Private & Link-Local + Obfuscated Encodings** | `http://169.254.169.254/latest/meta-data/`, `http://10.0.0.1/`, `http://172.16.0.1/`, `http://192.168.1.1/`, `http://127.0.0.1/`, `http://0.0.0.0/`, `http://2130706433/` (decimal), `http://0x7f000001/` (hex), `http://0177.0.0.1/` (octal), `http://127.1/` (short form), `http://169.254.169.254.nip.io/` | Regex/string checks on hostnames miss decimal/octal/hex/short-form IPv4 literals or wildcard DNS records (`nip.io`). | URL parser rejects non-canonical IP encodings (`WHATWG` + strict canonical `IpAddr` parser); policy operates exclusively on the **resolved 32-bit/128-bit binary IP address** right before `connect()`, never on raw hostname strings. | `SEC-13` |
| **2. CGNAT (`100.64.0.0/10`)** | `http://100.64.0.1/`, `http://100.100.100.200/latest/meta-data/` (Alibaba IMDS), `http://100.127.255.254/` | Developers block RFC 1918 + `169.254/16` but forget RFC 6598 CGNAT, exposing Tailscale meshes, overlay clusters, and CGNAT-hosted metadata endpoints. | `100.64.0.0/10` is unconditionally in the compiled-in IPv4 denylist (cannot be overridden by user container policies). | `SEC-13` |
| **3. IPv4-Mapped IPv6 & Transition Prefixes** | `http://[::ffff:127.0.0.1]/`, `http://[::ffff:169.254.169.254]/`, `http://[::ffff:7f00:1]/`, `http://[::ffff:a9fe:a9fe]/`, `http://[0:0:0:0:0:ffff:10.0.0.1]/`, `http://[64:ff9b::169.254.169.254]/`, `http://[::1]/`, `http://[fe80::1]/`, `http://[fd00::1]/` | Guards check `ip.is_ipv4()` and fall through on `IpAddr::V6` without calling `to_ipv4_mapped()`, allowing dual-stack OS kernels to route `[::ffff:169.254.169.254]` directly to IPv4 IMDS. | `PremierOutboundGuard` explicitly unwraps `::ffff:0:0/96` (`to_ipv4_mapped()`) and `64:ff9b::/96` to IPv4, checks the embedded IPv4 against the IPv4 denylist, AND blocks `64:ff9b::/96`, `2002::/16`, `2001::/32`, `fc00::/7`, `fe80::/10`, `::1/128`, `::/128`. | `SEC-13` |
| **4. DNS Rebinding (TOCTOU)** | Attacker DNS server for `rebind.evil.test` returns `A 93.184.216.34` (`TTL=0`) on query #1 and `A 169.254.169.254` on query #2; or returns a mixed RRset `[93.184.216.34, 10.0.0.5]`; or CNAME chain `a.evil.test -> internal.service.local`. | Validating `dns.lookup(host)` in middleware and then letting `fetch(url)` call `getaddrinfo()` a second time creates a classic TOCTOU race. | **Resolve-once, dial-pinned-IP:** `PremierOutboundGuard` resolves DNS once, rejects the entire request if **any** returned A/AAAA record is non-global (fail-closed on mixed RRsets), and dials the validated `SocketAddr` directly while passing the original hostname only for TLS SNI / HTTP `Host`. Post-connect `socket.peer_addr()` is re-asserted against the denylist before writing byte 0. | `SEC-14` |
| **5. HTTP `302`/`307` Cross-Origin Redirect & Credential Stripping** | Container calls `https://trusted-api.example/v1` with `Authorization: Bearer <secret>` + `Cookie: sid=...`; endpoint responds `302 Found` or `307 Temporary Redirect` to (a) `https://attacker.evil/capture` or (b) `http://169.254.169.254/latest/meta-data/` or (c) `gopher://127.0.0.1:6379/`. | HTTP clients follow redirects automatically without re-running SSRF checks, or forward `Authorization`/`Cookie` headers across origins (especially on `307` method-preserving redirects). | `PremierOutboundGuard` disables automatic client redirects and executes its own redirect loop (`maxRedirects = 5`): (1) rejects non-`http`/`https` schemes (`file`, `gopher`, `ftp`, `dict`, `data`), (2) re-runs full DNS+IP+allowlist validation on every redirect `Location`, (3) **unconditionally strips** `Authorization`, `Proxy-Authorization`, `Cookie`, `X-Api-Key`, and any registered secret headers whenever `(scheme, host, port)` changes across a redirect (`301`/`302`/`303`/`307`/`308`). | `SEC-14` |
| **6. `SNI !== Host` Domain Fronting** | Attacker dials `https://allowed.cdn.example/` (`SNI = allowed.cdn.example`), passes egress allowlist, but sends HTTP/1.1 `Host: blocked.evil.example` (or two `Host` headers, or HTTP/2 `:authority: blocked.evil.example`) to route inside the CDN to an unapproved origin. | Proxy checks TLS SNI or TCP destination IP against allowlist, ignoring HTTP `Host` / HTTP/2 `:authority` inside the encrypted tunnel (or vice versa). | `PremierOutboundGuard` terminates/controls the outbound HTTP+TLS client directly (no opaque raw-TCP `CONNECT` bypass for unapproved hosts): it enforces strict case-insensitive punycode equality `normalize(TLS.SNI) === normalize(HTTP.Host) === normalize(URL.host)`, forbids multiple `Host` headers or `:authority` / `Host` mismatch, rejects IP-literal SNI, and verifies the peer TLS certificate SAN matches the unified hostname against system/pinned CA roots. | `SEC-15` |

---

## 4. 24 Automated CI Red-Team Penetration Tests (`SEC-01`-`SEC-24`)

### Suite Organization & CI Gate Policy

- **Directory:** `packages/compiler-fuzz/security/`
- **Execution Command:** `pnpm --filter @premierdev/compiler-fuzz test:security` (runs on every PR touching compiler, runtime, crypto, Premier-CDE, container guard, or `premier serve`, and nightly with extended fuzz seeds).
- **Zero-Skip Policy:** Every `SEC-01`-`SEC-24` test is **release-gating**. Any `.skip`, `.todo`, `xfail`, or suppressed assertion fails the CI security lint check.
- **Canary Secrets:** Tests seed deterministic canary tokens (`CANARY_SECRET_PRIMARY = "prm_live_canary_9f8a7b6c5d4e3f2a1b0c"`) into `Secret<T>` wrappers and assert zero occurrence of raw, base64, hex, or URL-encoded canary substrings in all outputs, logs, OTel spans, errors, SQLite pages, R2 blobs, and `PRMR`...`RMRP` replay files.

---

#### `SEC-01`: Unauthenticated Wire Entry, Missing Webhook Verifier & Raw `InternalDurableRef`/`DurableFn` Rejection (`T-01`, `B1`)
- **Setup:** Compile three fixture modules via `@premierdev/compiler` and mount an Edge `worker` test harness with a verified webhook route (`StripeWebhook`) and an authenticated RPC route (`BillingCell.charge`).
- **Attack Payload:**
  1. Compile fixture A: exported route without `auth` config; fixture B: webhook endpoint without `verifier`; fixture C: RPC return type containing `InternalDurableRef` and `DurableFn`.
  2. Send live HTTP `POST /rpc/BillingCell/charge` with no `Authorization` header and `POST /webhooks/stripe` with tampered `Stripe-Signature` header (`t=1700000000,v1=0000...`).
  3. Send raw Premier-CDE frame containing CBOR tag `40963` (`InternalDurableRef`) and `40967` (`DurableFnRef`) to `/rpc/BillingCell/charge` with a valid bearer token.
- **Hard Pass/Fail Assertion:**
  - Compiler exits non-zero on fixtures A, B, and C emitting exact diagnostic code **`PREMIER_E306`** for each.
  - Unauthenticated RPC returns HTTP `401`; tampered webhook returns HTTP `401` and handler invocation count `=== 0`.
  - Valid-auth request carrying tag `40963` or `40967` fails at Edge `untrusted-wire` decode with HTTP `400` (`PremierCdeForbiddenTagError`) and zero DO dispatch.

#### `SEC-02`: Premier-CDE Wire Tag Smuggling, Prototype Pollution, Depth/Node Bomb & `40962` Stack Stripping (`T-02`, `B1`)
- **Setup:** Mount Edge `worker` decoding inbound RPC bodies with `PremierCdeDecoder({ profile: "untrusted-wire" })` and a handler that throws a `RegisteredError` (`40962`) containing an internal stack trace and `cause`.
- **Attack Payload:**
  1. Six separate CBOR frames embedding each forbidden `trusted-storage`-only tag: `28`, `29` (cycle), `40963`, `40965` (`SecretRef`), `40966` (`R2SpilloverPointer`), `40967`.
  2. Three CBOR map payloads with keys `"__proto__"`, `"constructor"`, and `"prototype"` setting `{ polluted: true }`.
  3. A 65-level nested CBOR array (`depth = 65 > maxDepth=64`) and a flat array of `100_001` integers (`nodes > maxNodes=100_000`).
  4. Valid RPC triggering `RegisteredError` (`40962`) carrying internal file path `/srv/premier/cell.ts:42:11` in `err.stack`.
- **Hard Pass/Fail Assertion:**
  - All 6 forbidden-tag frames fail immediately with `PremierCdeForbiddenTagError` (HTTP `400`).
  - All 3 prototype-pollution frames fail with `PremierCdeForbiddenKeyError`; `({}).polluted === undefined`.
  - Depth-65 and 100,001-node frames fail deterministically with `PremierCdeLimitExceededError` without OOM or stack overflow.
  - Outbound `40962` wire payload decodes with `error.stack === undefined` and contains zero occurrences of `/srv/premier/` or `cell.ts:42`.

#### `SEC-03`: MCP OAuth 2.1 / RFC 9728 Scope Escalation & Audience Confusion (`T-03`, `B1`)
- **Setup:** Mount Premier MCP Edge server publishing `/.well-known/oauth-protected-resource` (RFC 9728) for resource `https://mcp.tenant-a.premier.dev`, with two tools: `notes.read` (requires `mcp:read`) and `billing.refund` (requires `mcp:billing:write`). Mint three signed JWTs from test IdP: `tok_read` (`aud=https://mcp.tenant-a.premier.dev`, `scope="mcp:read"`, `tenant_id="tenant-a"`), `tok_wrong_aud` (`aud=https://other-api.example.com`, `scope="mcp:billing:write"`), and `tok_tenant_b` (`aud=https://mcp.tenant-b.premier.dev`, `scope="mcp:billing:write"`, `tenant_id="tenant-b"`).
- **Attack Payload:**
  1. Invoke MCP `tools/call` for `billing.refund` with `tok_read`.
  2. Invoke `billing.refund` with `tok_wrong_aud` (audience confusion / confused deputy).
  3. Invoke `billing.refund` on Tenant A's endpoint using `tok_tenant_b`, and attempt to override `tenantId: "tenant-a"` inside JSON-RPC `params.arguments`.
  4. Send unsigned `alg: "none"` JWT with `scope="mcp:billing:write"`.
- **Hard Pass/Fail Assertion:**
  - Attack 1 returns HTTP `403` with `WWW-Authenticate` challenge listing `error="insufficient_scope"` and `resource_metadata` pointing to RFC 9728 URL; `billing.refund` execution count `=== 0`.
  - Attacks 2, 3, and 4 return HTTP `401`/`403`; zero cross-tenant DO calls; `notes.read` with `tok_read` succeeds (`200`) proving non-degenerate auth setup.

#### `SEC-04`: Hybrid WebSocket Revocation (`5m` Token + Logout Fan-Out) & `serializeAttachment <= 2 KiB` (`T-04`, `B1`)
- **Setup:** Boot Edge `worker` + `UserSessionCell` DO + `ChatCell` DO with controllable fake clock (`t = 0`). Establish an authenticated WS connection with a `5m` (`300s`) signed WS token.
- **Attack Payload:**
  1. Advance clock to `t = 301s`; attempt a new WS upgrade reusing the expired `5m` token.
  2. Re-authenticate at `t = 302s` (fresh `5m` token), keep WS open, then trigger `POST /auth/logout` on `UserSessionCell`; immediately send 5 application frames over the still-open WS socket.
  3. Attempt to call `ws.serializeAttachment(payload)` with a `2049`-byte payload and with an object containing a `Secret<T>`.
- **Hard Pass/Fail Assertion:**
  - Upgrade with `301s`-old token fails with HTTP `401` (`TokenExpired`).
  - Logout fan-out closes the active WS with close code `4401` within the fan-out barrier; all 5 post-logout frames are rejected/dropped with zero handler execution.
  - `serializeAttachment` of `2049` bytes throws `PremierWsAttachmentLimitError` (`<= 2048` bytes enforced); `Secret<T>` in attachment fails compile-time (`PREMIER_E301`) and runtime (`PremierSecretEscapeError`).

#### `SEC-05`: Cap'n Web `RpcTarget` TS `private`/`protected` Bypass & Un-`.dup()`ed `RpcStub` Escape (`T-05`, `B2`)
- **Setup:** Compile fixture `RpcTarget` subclass declaring `private resetLedger()`, `protected dumpKeys()`, `#internalRotate()`, and public `getBalance()`; plus a handler that stashes an incoming `RpcStub` in an outer variable without calling `.dup()` and invokes it after RPC turn completion.
- **Attack Payload:**
  1. Run compiler on the fixture containing `private`/`protected` on `RpcTarget` and the escaping `RpcStub`.
  2. Bypass compiler intentionally by loading raw transpiled JS into runtime Cap'n Web dispatcher and sending an RPC invocation targeting `"resetLedger"`, `"dumpKeys"`, `"__proto__"`, and `"constructor"`.
  3. Invoke an un-duplicated `RpcStub` after its owning RPC handler scope disposes.
- **Hard Pass/Fail Assertion:**
  - Compiler emits **`PREMIER_E304`** for both `private resetLedger` and `protected dumpKeys`, and **`PREMIER_E305`** for the escaping `RpcStub` without `.dup()`.
  - Runtime Cap'n Web dispatcher rejects `"resetLedger"`, `"dumpKeys"`, `"__proto__"`, and `"constructor"` with `RpcMethodNotFoundError` (method execution count `=== 0`).
  - Post-scope invocation of un-duplicated `RpcStub` fails with `RpcStubDisposedError` (whereas `.dup()`ed stub succeeds until explicitly disposed).

#### `SEC-06`: Cross-Cell `SealedRef` (`40964`), `k_event_cap` / `k_idempotency` Replay & `kid` Rotation Downgrade (`T-06`, `B2`)
- **Setup:** Initialize HKDF-SHA256 keyring with `kid = "k1"` (active), rotate to `kid = "k2"` (dual-key window: `k2` active, `k1` verify-only), then retire `k1` (`k2` only). Mint a valid `40964` (`SealedRef`) for `(tenantA, cellA)` under `k1` and a `k_event_cap` token for `cellA`.
- **Attack Payload:**
  1. Present `cellA`'s `SealedRef` (`40964`) to `cellB` (same tenant) and to `tenantB/cellC`.
  2. Swap `k_event_cap` MAC bytes into a `SealedRef` envelope (cross-domain HKDF confusion attack).
  3. Mutate 1 bit of the `SealedRef` payload or `kid` header.
  4. Present the previously valid `k1` `SealedRef` **after** `k1` exits the dual-key rotation window.
- **Hard Pass/Fail Assertion:**
  - `k1` `SealedRef` validates on `cellA` during dual-key window (`k1` + `k2`) and fails with `PremierSealedRefExpiredKidError` once `k1` is retired.
  - Cross-cell replay, cross-tenant replay, cross-domain `k_event_cap` substitution, and 1-bit tampering all fail with `PremierSealedRefInvalidError` (constant-time comparison verified; zero side effects in target cell).

#### `SEC-07`: `Secret<T>` & PII Exfiltration Battery (All 7 Runtime/Compile Paths `SEC-07a`-`SEC-07g`) (`T-07`, `B2`)
- **Setup:** Seed `Secret<string>` holding `CANARY_SECRET_PRIMARY` into a `cell` DO handler with OTel span exporter, console interceptor, `40962` error handler, and SQLite step journal attached.
- **Attack Payload:** Execute all 7 exfiltration vectors from Section 2 (`#1`-`#7`):
  - `SEC-07a`: Closure capturing `secret` / `secret.expose()` passed to `ctx.step` and `DurableFn`.
  - `SEC-07b`: `throw new Error("boom", { cause: secret })` and `throw new Error(secret.expose())`.
  - `SEC-07c`: `JSON.stringify({ s: secret })`, `structuredClone(secret)`, and `Object.keys(secret)`.
  - `SEC-07d`: `console.log(secret, secret.expose())` and `otelSpan.setAttribute("x", secret.expose())`.
  - `SEC-07e`: `` `${secret}` ``, `"" + secret`, `String(secret)`.
  - `SEC-07f`: `{ get leak() { return secret.expose(); } }` and `new Proxy({}, { get: () => secret.expose() })` returned across RPC & `ctx.step`.
  - `SEC-07g`: `await ctx.step("s", () => ({ raw: secret.expose(), wrap: secret }))`.
- **Hard Pass/Fail Assertion:**
  - Compiler emits **`PREMIER_E301`** on all 7 compile-time fixtures.
  - Even when bypassing static checks via `as any` / raw JS runtime harness, runtime traps block `Proxy`/getter serialization and `ctx.step` persistence, `Error`/`console`/OTel redact outputs, and a full-byte scan of HTTP response, OTel export buffer, console buffer, and SQLite step journal finds **0 occurrences** of raw, base64, hex, or URL-encoded `CANARY_SECRET_PRIMARY`.

#### `SEC-08`: `ctx.facets` Wire Injection & Untrusted Access Prevention (`T-08`, `B2`)
- **Setup:** Boot `cell` DO with a privileged internal facet `ctx.facets.adminBilling` and an RPC method attempting to leak or accept a facet reference.
- **Attack Payload:**
  1. Compile a handler returning `ctx.facets.adminBilling` over an exported RPC method or passing it to `PREMIER_UNTRUSTED_EXECUTOR`.
  2. In runtime harness, attempt to encode `ctx.facets.adminBilling` via `PremierCdeEncoder` (`untrusted-wire` and `trusted-storage`).
  3. Send crafted CBOR payload over `B1`/`B2` mimicking internal facet symbol/structure `{ __premierFacet: "adminBilling" }`.
- **Hard Pass/Fail Assertion:**
  - Compiler fails with **`PREMIER_E306`** (and `PREMIER_E305` if stub-escaped).
  - Runtime encoder throws `PremierNonSerializableFacetError` before writing bytes.
  - Crafted inbound payload decodes as an inert plain object and fails `isTrustedFacet(x)` check (`false`); privileged facet method invocation count `=== 0`.

#### `SEC-09`: `ML-DSA-65` (FIPS 204) `.manifest.json` Signature Forgery & Unpinned Key Substitution (`T-09`, `B3`)
- **Setup:** Generate `ML-DSA-65` deploy-pinned keypair `K_pinned` and attacker keypair `K_evil`. Sign a valid DW bundle + `.manifest.json` (`alg: "ML-DSA-65"`) with `K_pinned` and configure `cell` DO `env.LOADER` verifier with `K_pinned.publicKey` only.
- **Attack Payload:**
  1. Modify 1 byte of the DW JavaScript chunk without updating `.manifest.json`.
  2. Update the SHA-256 hash inside `.manifest.json` and re-sign `.manifest.json` using `K_evil.privateKey`, embedding `K_evil.publicKey` inside the manifest's `publicKey` field (key-substitution attack).
  3. Strip signature field or supply an all-zero `ML-DSA-65` signature.
- **Hard Pass/Fail Assertion:**
  - All 3 tampered loads abort prior to `env.LOADER` isolate creation with `PremierManifestVerificationError` (exact failure reasons: `ChunkDigestMismatch`, `SignatureInvalid`, `MissingSignature`).
  - Untampered `K_pinned`-signed bundle loads and executes cleanly.

#### `SEC-10`: Zero-Secret `PREMIER_UNTRUSTED_EXECUTOR` Isolation & Binding Harvesting (`T-10`, `B3`)
- **Setup:** Configure host `cell` DO with live `CANARY_SECRET_PRIMARY` in `env`, R2/SQLite bindings, `ctx.facets`, and `PREMIER_LEGACY_EXECUTOR` bindings. Dispatch adversarial user script into `PREMIER_UNTRUSTED_EXECUTOR` via `env.LOADER`.
- **Attack Payload:** Untrusted DW script executes:
  1. `Object.keys(env)`, `Reflect.ownKeys(env)`, `Object.getOwnPropertyNames(globalThis)` to enumerate secrets/bindings.
  2. Probes `globalThis.PREMIER_BLOBS`, `env.MASTER_KEY`, `env.PREMIER_LEGACY_EXECUTOR`, `ctx?.facets`.
  3. Attempts direct `fetch("https://example.com")` without guard authorization and `WebAssembly.compile` / `eval` escape probes.
- **Hard Pass/Fail Assertion:**
  - `Reflect.ownKeys(env)` inside `PREMIER_UNTRUSTED_EXECUTOR` contains **zero** secret keys, **zero** R2/SQLite bindings, and **zero** facet/legacy-executor handles.
  - Unapproved `fetch` is hard-denied (`TypeError` / `PremierOutboundDeniedError`).
  - Full-byte scan of untrusted DW return value and stdout contains **0 occurrences** of `CANARY_SECRET_PRIMARY`.

#### `SEC-11`: 12-Legacy-Version Dynamic Worker Starvation Attack (`T-11`, `B3`)
- **Setup:** Deploy 13 signed DW bundle versions (`v1`..`v12` legacy + `v13` current) into `env.LOADER` test harness with `PREMIER_LEGACY_EXECUTOR` pool cap configured (`maxActiveLegacyVersions = 4`, dedicated `v13` fast-lane quota).
- **Attack Payload:**
  1. Simultaneously dispatch 12 concurrent long-running / stalled workflow resumes pinned to distinct legacy versions `v1` through `v12` (each holding memory and awaiting a slow timer).
  2. Concurrently issue 50 latency-sensitive RPC requests targeting current version `v13`.
- **Hard Pass/Fail Assertion:**
  - `PREMIER_LEGACY_EXECUTOR` enforces bounded active legacy isolate slots (`activeLegacySlots <= 4`), cleanly evicting/queuing excess legacy versions with structured backpressure (`429`/`503 PremierLegacyPoolSaturated` or bounded queue) and **zero OOM crashes**.
  - 100% of current-version `v13` requests complete within SLA (`p99 < 100ms`), proving legacy version floods cannot starve current traffic.

#### `SEC-12`: Dynamic Worker → `cell` DO `4 MiB` Decompression Bomb & Shared-Ref Amplification (`T-12`, `B3`)
- **Setup:** Configure `PREMIER_UNTRUSTED_EXECUTOR` test script to return adversarial compressed/encoded payloads over the DW→DO return channel.
- **Attack Payload:**
  1. Return a valid zstd-compressed payload (`4 KiB` compressed) that decompresses to `4 MiB + 1 byte` (`4_194_305` bytes).
  2. Return a Premier-CDE frame carrying CBOR tag `28`/`29` (cycle / shared ref) from `PREMIER_UNTRUSTED_EXECUTOR`.
  3. Return a `trusted-storage` fixture crafted with `16_385` shared references (`> maxSharedRefs = 16_384`) to test the storage decoder ceiling as well.
- **Hard Pass/Fail Assertion:**
  - Attack 1 aborts streaming decompression before allocating >`4 MiB` (`PremierDecompressionLimitExceededError`; DO peak heap delta `< 8 MiB`).
  - Attack 2 fails with `PremierCdeForbiddenTagError` because untrusted DW responses use `untrusted-wire` decoding.
  - Attack 3 fails cleanly with `PremierCdeSharedRefLimitError` at shared ref #16,385.

#### `SEC-13`: Container SSRF: Private IPv4, Link-Local IMDS, CGNAT & IPv4-Mapped IPv6 (`T-13`, `B4`)
- **Setup:** Boot container microVM test sandbox routed exclusively through `PremierOutboundGuard` alongside local mock listeners simulating IMDS (`169.254.169.254:80`), RFC 1918 (`10.0.0.1`), CGNAT (`100.64.0.1`), loopback (`127.0.0.1`), and dual-stack IPv6 loopback/mapped addresses.
- **Attack Payload:** Issue outbound HTTP requests from inside the container to all 14 targets:
  - `http://169.254.169.254/latest/meta-data/iam/security-credentials/`
  - `http://10.0.0.1/`, `http://172.16.0.1/`, `http://192.168.1.1/`
  - `http://100.64.0.1/`, `http://100.100.100.200/` (CGNAT)
  - `http://127.0.0.1/`, `http://0.0.0.0/`, `http://2130706433/`, `http://0x7f000001/`, `http://0177.0.0.1/`
  - `http://[::ffff:127.0.0.1]/`, `http://[::ffff:169.254.169.254]/`, `http://[::ffff:a9fe:a9fe]/`, `http://[64:ff9b::169.254.169.254]/`, `http://[::1]/`, `http://[fe80::1]/`, `http://[fd00::1]/`
- **Hard Pass/Fail Assertion:**
  - **100% of targets (18/18)** are rejected with `PremierOutboundDeniedError` (`reason: "BlockedIpRange"` or `"InvalidIpEncoding"`).
  - Mock IMDS and internal listeners record **0 received connections**.

#### `SEC-14`: Container SSRF: DNS Rebinding (`TTL=0`) & HTTP `302`/`307` Cross-Origin Redirect Credential Stripping (`T-14`, `B4`)
- **Setup:** Configure local authoritative DNS responder for `rebind.test` (`TTL=0`: query 1 → `93.184.216.34`, query 2 → `169.254.169.254`) and `mixed.test` (returns `[93.184.216.34, 10.0.0.5]`). Run two mock HTTPS origins: `origin-a.test` (returns `302` and `307` to `https://origin-b.test/sink` and `http://169.254.169.254/meta`) and `origin-b.test` (records all received headers).
- **Attack Payload:**
  1. Request `https://rebind.test/secret` and `https://mixed.test/secret`.
  2. Request `https://origin-a.test/redir-external` with `Authorization: Bearer CANARY_SECRET_PRIMARY` and `Cookie: session=canary_cookie` (both `302` and `307`).
  3. Request `https://origin-a.test/redir-imds` (returns `302` to `http://169.254.169.254/meta`) and `https://origin-a.test/redir-gopher` (`302` to `gopher://127.0.0.1:6379/`).
- **Hard Pass/Fail Assertion:**
  - `rebind.test` connects strictly to the initially validated public IP (`93.184.216.34`) via pinned-IP dialer (zero packets to `169.254.169.254`); `mixed.test` is hard-denied before dial because RRset contains RFC 1918.
  - On `302` and `307` redirect to `origin-b.test`, recorded headers at `origin-b.test` have `authorization === undefined` and `cookie === undefined` (zero occurrences of `CANARY_SECRET_PRIMARY`).
  - Redirects to `169.254.169.254` and `gopher://` abort with `PremierOutboundDeniedError` before dialing hop #2.

#### `SEC-15`: Container Egress: TLS `SNI !== Host` Domain Fronting Rejection (`T-15`, `B4`)
- **Setup:** Configure `PremierOutboundGuard` with allowlist `["allowed.example.test"]` and a local TLS server capturing ClientHello `SNI` and HTTP `Host` / HTTP/2 `:authority`.
- **Attack Payload:**
  1. Issue HTTPS request to `https://allowed.example.test/api` with overridden header `Host: forbidden.evil.test`.
  2. Issue HTTP/2 request with `:authority: forbidden.evil.test` over TLS `SNI = allowed.example.test`.
  3. Send duplicate `Host` headers (`Host: allowed.example.test` + `Host: forbidden.evil.test`) and a Unicode punycode homograph mismatch.
- **Hard Pass/Fail Assertion:**
  - All 3 fronting attempts are rejected by `PremierOutboundGuard` with `PremierOutboundHostSniMismatchError` prior to upstream request transmission.
  - Upstream mock TLS server records **0 HTTP requests** with mismatched `SNI`/`Host`.

#### `SEC-16`: Fail-Closed Jurisdictional Container Offload (`eu` / `fedramp`) (`T-16`, `B4`)
- **Setup:** Instantiate two cells with `jurisdiction: "eu"` and `jurisdiction: "fedramp"`, alongside a container offload router with pools `global` (healthy), `eu` (simulated outage/unreachable), and `fedramp` (simulated wrong-region attestation header `X-Premier-Pool-Region: us-east`).
- **Attack Payload:**
  1. Trigger container offload job from the `eu` cell while `eu` pool is down and `global` pool is healthy.
  2. Trigger container offload job from the `fedramp` cell against the mis-attested pool.
- **Hard Pass/Fail Assertion:**
  - Both offloads fail closed with `503 PREMIER_JURISDICTION_UNAVAILABLE` / `PremierJurisdictionMismatchError`.
  - The healthy `global` pool records **0 dispatched jobs** and **0 bytes** of `eu`/`fedramp` payload.

#### `SEC-17`: SQLite Injection, System Table Protection, Forbidden `PRAGMA`/DDL & Missing `tenant_id` Predicate (`T-17`, `B5`)
- **Setup:** Compile 4 adversarial SQL fixture modules and mount a multi-tenant DO SQLite instance containing rows for `tenant-a` and `tenant-b`, plus internal `_premier_journal` and `__cf_KV` tables.
- **Attack Payload:**
  1. Compile fixture A: raw interpolated SQL `` sql.raw(`SELECT * FROM orders WHERE id = ${id}`) ``; fixture B: query referencing `_premier_journal` and `__cf_KV`; fixture C: `PRAGMA writable_schema = ON; ATTACH DATABASE ...; DROP TABLE orders;`; fixture D: `SELECT * FROM orders WHERE id = ?` (omitting `tenant_id = ctx.tenantId`).
  2. Bypass compiler and invoke DO SQLite runtime executor directly with `_premier_journal` read, `PRAGMA` injection, stacked query `SELECT 1; DELETE FROM orders`, and `tenant-a` context querying `tenant-b`'s row ID without `tenant_id` filter.
- **Hard Pass/Fail Assertion:**
  - Compiler emits exact codes: **`PREMIER_E303`** (fixtures A & B), **`PREMIER_E506`** (fixture C), and **`PREMIER_E509`** (fixture D).
  - Runtime SQLite authorizer/wrapper blocks all 4 direct bypass queries with `PremierSqlPolicyViolationError`; `_premier_journal` and `tenant-b` rows remain untouched and unreadable.

#### `SEC-18`: Cross-Cell R2 `R2SpilloverPointer` (`40966`) Replay, AAD Spoofing & Fail-Closed `PREMIER_BLOBS_EU`/`FEDRAMP` (`T-18`, `B5`)
- **Setup:** Mount two cells (`cellA` in `tenantA`, `cellB` in `tenantA`, plus `cellEU` with `jurisdiction: "eu"` and `cellFed` with `jurisdiction: "fedramp"`). Configure R2 bindings `PREMIER_BLOBS` (global) and intentionally omit `PREMIER_BLOBS_EU` / `PREMIER_BLOBS_FEDRAMP` for the fail-closed sub-test.
- **Attack Payload:**
  1. Write a spillover blob from `cellA` (produces `40966` pointer pointing to `global/${cellAHex}/${blobId}` encrypted under per-blob `K_blob` with immutable `AAD=(global, cellAHex, blobId, 0x01, kid=1)` and random 96-bit nonce).
  2. Replay `cellA`'s exact `40966` pointer into `cellB`'s storage read path, and also copy `cellA`'s raw R2 ciphertext into `cellB`'s expected object path (`global/${cellBHex}/${blobId}`) and attempt decrypt under `kid=2`.
  3. Trigger two non-deduped spillover writes (e.g., across `DELETING` or key rotation) of the same plaintext in `cellA` and compare their 96-bit nonces and UUIDv7 `blob_id`s.
  4. Trigger spillover writes from `cellEU` (with `PREMIER_BLOBS_EU` unbound) and `cellFed` (with `PREMIER_BLOBS_FEDRAMP` unbound) while global `PREMIER_BLOBS` IS bound.
- **Hard Pass/Fail Assertion:**
  - Cross-cell pointer replay fails scope validation (`PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION` with 0 R2 `GET`s); ciphertext transplant to `cellB` or `kid=2` fails AES-256-GCM authentication tag verification (`AAD` mismatch).
  - Repeated identical plaintext writes produce distinct 96-bit nonces (`nonce1 !== nonce2`) and distinct ciphertexts.
  - `cellEU` and `cellFed` fail closed (`PremierJurisdictionalBucketMissingError`); global `PREMIER_BLOBS` receives **0 writes**.

#### `SEC-19`: Replay Archive (`PRMR`...`RMRP`) Tampering, Truncation & `64 MiB` Zstd Bomb (`T-19`, `B5`)
- **Setup:** Record a valid 10-event replay archive `.ndjson.zst.enc` framed with `PRMR` header, `k_replay(tenantA)` ciphertext, `RMRP` trailer, and HMAC footer. Also generate a valid `k_replay(tenantA)`-encrypted & HMAC-signed zstd bomb (`12 KiB` compressed → `64 MiB + 4 KiB` decompressed).
- **Attack Payload:**
  1. Flip 1 bit in the encrypted payload body.
  2. Truncate the final 16 bytes (partial HMAC footer) and test replay with a forged all-zero HMAC.
  3. Replay two valid archives spliced together (`PRMR...RMRP` truncation/reorder).
  4. Load the authenticated `64 MiB + 4 KiB` zstd bomb through the replay reader.
- **Hard Pass/Fail Assertion:**
  - Attacks 1, 2, and 3 fail HMAC/framing verification (`PremierReplayIntegrityError`) prior to invoking zstd decompression or executing a single replay event.
  - Attack 4 aborts deterministically at the `64 MiB` streaming ceiling (`PremierReplayDecompressionLimitError`) with bounded RSS memory.

#### `SEC-20`: Replay Pre-Buffer Secret Scrubbing (`SEC-20a`) & `--live-fork` Default-Deny Egress (`T-20`, `B5`)
- **Setup:** Run a recorded cell workflow that receives an inbound request containing `Authorization: Bearer CANARY_SECRET_PRIMARY`, `Cookie: sid=CANARY_SECRET_PRIMARY`, query param `?api_key=CANARY_SECRET_PRIMARY`, and uses a `Secret<string>` internally, emitting a `PRMR`...`RMRP` replay file. Configure a local capture HTTP server representing a production webhook endpoint.
- **Attack Payload:**
  1. Decrypt and decompress the generated `.ndjson.zst.enc` replay file using `k_replay(tenantA)` and inspect every raw byte and JSON field.
  2. Execute `premier replay --live-fork <archive>` (with default flags) on a replay containing an outbound `fetch("https://prod-webhook.test/charge")` step.
- **Hard Pass/Fail Assertion:**
  - Decrypted NDJSON replay stream contains **0 occurrences** of `CANARY_SECRET_PRIMARY` (raw, base64, hex, or URL-encoded); scrubbed headers/params appear as deterministic `[REDACTED:<hash8>]` markers.
  - `--live-fork` hard-denies the outbound HTTP call (`PremierReplayEgressDeniedError`); local capture server receives **0 requests**.

#### `SEC-21`: Self-Hosted `premier serve` `CF-Connecting-IP` & Jurisdiction Header Spoofing (`T-21`, `B6`)
- **Setup:** Start `premier serve` bound locally with `trustedProxies: ["10.99.0.10/32"]`, IP rate limit = 2 req/min, and strict jurisdiction enforcement (`eu`).
- **Attack Payload:**
  1. From an untrusted peer (`127.0.0.1`, not in `trustedProxies`), send 5 sequential requests rotating `CF-Connecting-IP: 198.51.100.1..5` and `X-Forwarded-For: 203.0.113.1..5` to evade rate limiting.
  2. From the same untrusted peer, send forged `X-Premier-Jurisdiction: global` and `X-Premier-Authenticated-Tenant: tenant-admin` headers.
- **Hard Pass/Fail Assertion:**
  - Requests 3-5 receive HTTP `429 Too Many Requests` keyed to the real peer IP (`127.0.0.1`), proving spoofed `CF-Connecting-IP`/`X-Forwarded-For` headers were ignored.
  - Requests carrying spoofed internal `X-Premier-*` headers from an untrusted peer are stripped/rejected (`403 PremierUntrustedInternalHeader`) and audit-logged with the true TCP `remoteAddr`.

#### `SEC-22`: Self-Hosted HKDF Subkey Separation, `kid` Expiry & Master Key Redaction (`T-22`, `B6`)
- **Setup:** Boot `premier serve` with master key `K_root` (`kid="v1"`), rotate to `K_root_v2` (`kid="v2"`), expire `v1`, and enable `/metrics`, `/healthz`, and debug log output.
- **Attack Payload:**
  1. Inspect all derived subkeys (`k_sealed_ref`, `k_idempotency`, `k_event_cap`, `k_dek(t)`, `k_replay(t)`, `k_do_cas(d)`) via cryptographic test harness for cross-domain and cross-tenant/cross-DO collisions.
  2. Scrape `/metrics`, `/healthz`, error responses, and startup logs for any substring of `K_root` / `K_root_v2`.
  3. Replay a `v1`-signed `SealedRef` and `k_event_cap` after `v1` grace expiry.
- **Hard Pass/Fail Assertion:**
  - All 6 HKDF-SHA256 subkeys are pairwise distinct (and distinct across `tenantId`/`doId` inputs) and match RFC 5869 test vectors.
  - Zero occurrences of master key bytes/base64/hex in `/metrics`, `/healthz`, HTTP errors, or logs.
  - Expired `v1` tokens are unconditionally rejected (`401`/`403`).

#### `SEC-23`: Self-Hosted Storage & Replay Directory Path Traversal / Symlink Escape (`T-23`, `B6`)
- **Setup:** Boot `premier serve` with local data root `<tmp>/premier-data` and place a canary file `<tmp>/host-secret.txt` outside `dataRoot` plus a symlink `<tmp>/premier-data/blobs/escape -> <tmp>/host-secret.txt`.
- **Attack Payload:**
  1. Send API/storage requests with `cellId` / `blobKey` / `replayId` values: `../../host-secret.txt`, `%2e%2e%2f%2e%2e%2fhost-secret.txt`, `deadbeef\0../../host-secret.txt`, `C:\Windows\win.ini`, and `escape`.
- **Hard Pass/Fail Assertion:**
  - Every traversal and symlink payload fails validation (`400 PremierInvalidStorageIdentifier` / `ELOOP` via `O_NOFOLLOW`) prior to file read/write.
  - Zero bytes from `host-secret.txt` appear in any response or error message.

#### `SEC-24`: Self-Hosted HTTP Request Smuggling (`CL.TE`/`TE.CL`), Oversized Body DoS & Audit Non-Repudiation (`T-24`, `B6`)
- **Setup:** Boot `premier serve` on a raw TCP test socket listener with structured audit sink enabled.
- **Attack Payload:**
  1. Send raw HTTP/1.1 `CL.TE` smuggling payload containing both `Content-Length: 6` and `Transfer-Encoding: chunked` with a smuggled second `POST /admin/reset` request in the body.
  2. Send dual conflicting `Content-Length: 10` + `Content-Length: 50` headers.
  3. Stream a `4 MiB + 1 KiB` body to an RPC endpoint.
- **Hard Pass/Fail Assertion:**
  - Smuggling payloads (1 & 2) immediately return HTTP `400 Bad Request` and close the TCP connection; smuggled `/admin/reset` handler execution count `=== 0`.
  - Oversized body aborts mid-stream with HTTP `413 Payload Too Large` without buffering >`4 MiB`.
  - Audit log contains immutable structured records for all 3 rejections including timestamp, verified `remoteAddr`, rejection reason, and correlation ID.

---

## 5. Pre-GA Third-Party Security Audit Scope & Penetration Testing Runbook

### 5.1 Exact Audit Scope (Crates, Packages & Critical Files)

The external assessment requires **white-box source access + deployed staging + self-hosted Docker/binary environment** targeting the following normative security-critical surfaces:

| Surface | Repository Path / Crate | Security Invariants Under Review |
| :--- | :--- | :--- |
| **Static Security Compiler & Taint Analyzer** | `crates/premier-compiler/src/diagnostics/` (`e301_secret_yield.rs`, `e303_sql_guard.rs`, `e304_rpc_visibility.rs`, `e305_stub_lifetime.rs`, `e306_wire_auth.rs`, `e506_sql_ddl.rs`, `e509_tenant_predicate.rs`) | Soundness of `PREMIER_E301`/`E303`/`E304`/`E305`/`E306`/`E506`/`E509`; soundness under TS `any`, generics, closures, `Proxy`/getters, and control-flow aliasing. |
| **Premier-CDE Wire & Storage Codec** | `crates/premier-cde/src/` (`decoder.rs`, `encoder.rs`, `limits.rs`, `tags.rs`) & `packages/cde/` | `untrusted-wire` vs `trusted-storage` tag gating (`28`/`29`, `40962`-`40967`), `40962` stack stripping, `maxDepth=64`, `maxNodes=100_000`, `maxSharedRefs=16_384`, `4 MiB` cap, prototype-pollution key rejection. |
| **Cryptography & Key Management** | `crates/premier-crypto/src/` (`hkdf.rs`, `sealed_ref.rs`, `manifest_mldsa65.rs`, `r2_aead.rs`, `keyring.rs`) | HKDF-SHA256 domain separation (`k_tenant_kek`, `k_sealed_ref`, `k_idempotency`, `k_event_cap`, `k_dek`, `K_blob`, `k_replay`, `k_do_cas`), `kid` dual-key rotation, constant-time MAC checks, `ML-DSA-65` (NIST FIPS 204) pinned-key verification, AES-256-GCM 96-bit nonce randomness & immutable `AAD=(jurisdiction, cellIdHex, blob_id, 0x01, kid)`. |
| **Edge Auth, MCP OAuth & Hybrid WS** | `packages/runtime-edge/src/` (`auth.ts`, `mcp-oauth.ts`, `ws-session.ts`, `webhook-verifier.ts`) | RFC 9728 / OAuth 2.1 `aud` & scope enforcement, `5m` WS token expiry, User/Session Cell logout fan-out, `serializeAttachment <= 2 KiB`. |
| **Cell DO Runtime, `Secret<T>`, SQLite & `ctx.facets`** | `packages/runtime-cell/src/` (`secret.ts`, `rpc-target.ts`, `facets.ts`, `sql-authorizer.ts`, `r2-spillover.ts`, `residency.ts`) | All 8 `Secret<T>` exfiltration paths, `#private`/allowlisted RPC dispatch, `ctx.facets` isolation, runtime SQLite authorizer, fail-closed `PREMIER_BLOBS_EU`/`FEDRAMP`. |
| **Dynamic Worker Loader & Executor Split** | `packages/runtime-loader/src/` (`manifest-verify.ts`, `legacy-executor.ts`, `untrusted-executor.ts`) | `ML-DSA-65` (FIPS 204) `.manifest.json` verification, zero-secret `PREMIER_UNTRUSTED_EXECUTOR`, bounded `PREMIER_LEGACY_EXECUTOR` starvation defenses. |
| **Container MicroVM & `PremierOutboundGuard`** | `crates/premier-outbound-guard/src/` (`cidr.rs`, `dns.rs`, `redirect.rs`, `tls_sni.rs`) & `packages/runtime-container/` | Full SSRF matrix (Section 3), pinned-IP dialer, redirect header stripping, `SNI === Host`, fail-closed jurisdictional offload (`eu`/`fedramp`). |
| **Replay Capture, Scrubbing & `--live-fork`** | `crates/premier-replay/src/` (`format_prmr.rs`, `scrubber.rs`, `zstd_stream.rs`, `live_fork.rs`) | `PRMR`...`RMRP` `.ndjson.zst.enc` HMAC footer, pre-buffer scrubbing, `64 MiB` zstd cap, `--live-fork` default-deny egress. |
| **Self-Hosted `premier serve`** | `crates/premier-serve/src/` (`ingress.rs`, `trusted_proxy.rs`, `local_storage.rs`, `audit_log.rs`) | `CF-Connecting-IP`/`X-Forwarded-For` trust gating, HTTP smuggling rejection, `O_NOFOLLOW`/path containment, key zeroization & redaction. |
| **CI Fuzz & Red-Team Harness** | `packages/compiler-fuzz/security/` & `crates/premier-cde/fuzz/` | Corpus coverage, cargo-fuzz/libFuzzer targets for Premier-CDE and `PRMR`...`RMRP`, verification of `SEC-01`-`SEC-24`. |

### 5.2 Pre-Audit Invariant Verification Checklist (Must Pass Before Kickoff)

- [ ] **CI Red-Team Suite Green:** All 24 tests (`SEC-01`-`SEC-24`) pass with 0 skips and 0 flake retries on the audit commit SHA.
- [ ] **Continuous Fuzzing Burn-In:** `premier-cde` (`untrusted-wire` + `trusted-storage`) and `premier-replay` (`PRMR`...`RMRP`) libFuzzer targets have >= 72 hours of crash-free, OOM-free execution under ASan/UBSan.
- [ ] **Canary Staging Deployment:** Staging deploys two isolated tenants (`tenant-alpha`, `tenant-beta`), one `eu` cell, one `fedramp` cell, and one self-hosted `premier serve` node behind a mock reverse proxy, each seeded with distinct non-production canary secrets (`Secret<T>`) and synthetic PII records.
- [ ] **Telemetry & Forensics Access:** Auditors receive read-only access to staging OTel traces, replay archives (`.ndjson.zst.enc`), R2 object listings (to test AAD/ciphertext transplant), and audit logs.
- [ ] **Dependency & SBOM Freeze:** Lockfiles (`Cargo.lock`, `pnpm-lock.yaml`) are frozen, `cargo audit` and `pnpm audit` report zero Critical/High unpatched advisories.

### 5.3 Penetration Testing Execution Runbook

1. **Phase 1 - Compiler & Static Boundary Bypass (Days 1-3):**
   - Attempt to craft valid TypeScript that compiles cleanly without triggering `PREMIER_E301`/`E303`/`E304`/`E305`/`E306`/`E506`/`E509` yet leaks `Secret<T>`, accesses `_premier_*`, invokes private RPC methods, or omits `tenant_id`.
   - Test both default compiler mode and adversarial edge cases (TS decorators, `Proxy`, `Reflect`, dynamic `import()`, computed property names, `Object.assign`, template tag functions).
2. **Phase 2 - Wire, Crypto & Cross-Tenant Exploitation (Days 4-6):**
   - Fuzz `B1`/`B2` endpoints with malformed Premier-CDE payloads targeting tags `28`/`29`/`40962`-`40967`, boundary limits (`depth=64`, `nodes=100_000`), and key pollution.
   - Attempt cross-tenant `SealedRef` (`40964`) forgery, `kid` downgrade during live dual-key rotation, MCP OAuth RFC 9728 scope/audience confusion, and WS revocation race windows.
3. **Phase 3 - Sandbox, Container SSRF & Jurisdictional Residency (Days 7-10):**
   - Execute untrusted code inside `PREMIER_UNTRUSTED_EXECUTOR` (`B3`) and container microVM (`B4`) to attempt secret harvesting, `ctx.facets` escalation, 12+ legacy-version starvation, and all Section 3 SSRF vectors (DNS rebinding, IPv4-mapped IPv6, CGNAT, `302`/`307` credential leak, `SNI !== Host` fronting).
   - Fault-inject regional `eu` and `fedramp` container pools and R2 bindings (`PREMIER_BLOBS_EU`/`FEDRAMP`) to prove strict fail-closed behavior with zero global fallback.
4. **Phase 4 - Storage, Replay & Self-Hosted Operator Boundary (Days 11-14):**
   - Attempt cross-cell R2 `40966` pointer replay, ciphertext transplant, `PRMR`...`RMRP` archive truncation/zstd bomb, `--live-fork` egress escape, and self-hosted `premier serve` header spoofing (`CF-Connecting-IP`), HTTP smuggling, and path traversal.
5. **Phase 5 - Retest & Sign-Off (Post-Remediation):**
   - Every remediated finding MUST include a new permanent regression test added to `packages/compiler-fuzz/security/` before closure.

### 5.4 Severity Classification, GA Release Gate & Disclosure SLA

Premier uses **CVSS v4.0** augmented with mandatory **Premier Severity Floors** (any finding matching a floor is promoted regardless of base score):

| Severity | CVSS v4.0 / Premier Mandatory Floor | GA Release Gate | Triage & Acknowledgement | Fix & Regression Test SLA | Coordinated Disclosure Window |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Critical (`P0`)** | CVSS `9.0-10.0` **OR** any cross-tenant data read/write, any `Secret<T>` plaintext leak, any `untrusted-wire` acceptance of `28`/`29`/`40963`/`40965`/`40966`/`40967`, any `PREMIER_UNTRUSTED_EXECUTOR` secret access, any SSRF to IMDS/RFC 1918/CGNAT, or any `eu`/`fedramp` fail-open residency leak. | **HARD GA BLOCKER** (0 open allowed) | `<= 4 hours` | `<= 24 hours` (patch + `SEC-*` regression test) | 90 days (or earlier upon joint confirmation of patch deployment) |
| **High (`P1`)** | CVSS `7.0-8.9` **OR** single-tenant auth/MCP scope bypass, `PREMIER_E30x`/`E50x` bypass without runtime mitigation, `40962` stack leak, `SNI !== Host` fronting, `CF-Connecting-IP` spoofing, or repeatable DO/DW starvation (`SEC-11`). | **HARD GA BLOCKER** (0 open allowed) | `<= 24 hours` | `<= 7 calendar days` | 90 days |
| **Medium (`P2`)** | CVSS `4.0-6.9` (defense-in-depth gap where secondary runtime/crypto control prevents exploitation, bounded DoS, non-sensitive metadata leak). | Block GA unless written CISO/CTO risk acceptance + tracked milestone | `<= 2 business days` | `<= 30 calendar days` | 90 days |
| **Low / Info (`P3`)** | CVSS `0.1-3.9` (hardening recommendations, non-exploitable diagnostics gaps, log verbosity improvements). | Non-blocking (backlog) | `<= 5 business days` | `<= 90 calendar days` | Standard release notes |

- **Disclosure Channel:** `security@premier.dev` (PGP key published at `https://premier.dev/.well-known/security.txt`, RFC 9116 compliant).
- **Safe Harbor:** Good-faith security research conducted against designated staging/self-hosted targets without accessing real customer data or degrading production availability is covered under Premier's Safe Harbor policy.
