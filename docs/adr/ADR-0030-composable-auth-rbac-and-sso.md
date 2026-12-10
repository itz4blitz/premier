# ADR-0030: Composable Zero-Trust Authentication, RBAC/ABAC Policies, Scoped API Keys & Enterprise SSO Adapters (`premier.auth`)

> **Status: design document, not implemented.** There is no `premier.auth`, session, API key, RBAC or SCIM code. The only authentication in the code is the signed RPC key ring. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** `celld` and `premier serve`; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Accepted (Premier v5.3 Red-Team Hardened)
- **Date:** 2026-12-09
- **Deciders:** Premier Core Runtime & Compiler Team
- **Aligns With:** [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md) (Hibernation WS & Dual-Gate Revocation), [ADR-0009](ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md) (Dynamic Worker Sandbox), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md) (Capability Security & `PREMIER_E306`), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md) (Jurisdiction Pinning), [ADR-0023](ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md) (GCRA `premier.limiter`), [ADR-0027](ADR-0027-webhooks-outbound-delivery-and-edge-gate.md) (`premier.webhook.inbound`)
- **Platform Invariant:** Zero `kv_namespaces` and zero Cloudflare `queues` bindings; all persistent auth state lives in two O(1)-routable, jurisdiction-pinned sharded control DOs (`UserSessionCell` and `ApiKeyCell`, keeping domain Cells strictly at 21 system tables) on both Cloudflare Workers and self-hosted `workerd`+`celld`.

## 1. Context & Non-Goal

Stateful edge applications fail-open or suffer billing and latency amplification when unauthenticated requests wake domain Durable Objects (Cells), or when ad-hoc auth middleware drifts across RPC, WebSocket channels, uploads, MCP tools, and scheduled jobs.

**Explicit Non-Goal:** Premier does **not** reinvent a full Identity Provider (IdP) (no hosted login UI, password-reset mailers, or SAML IdP server). Instead, `premier.auth` provides a **composable Zero-Trust Edge Verification & Policy Plane** that plugs cleanly into **Better-Auth, Clerk, WorkOS (Enterprise SAML/SCIM), Auth0, Cloudflare Access (Zero Trust JWT), or native WebCrypto JWT/Passkeys**, while unifying `ctx.auth`, sharded session/key DOs, CSRF/CSWSH protection, Dual-Gate WebSocket revocation, and scoped tenant API keys.

## 2. Zero-DO-Wake Edge Authentication (`premier.auth.provider(...)`, v5.3 Hardened)

Every inbound request is verified in the **stateless Edge Worker** *before* routing to or waking any domain Cell DO. Invalid, expired, or unauthenticated requests terminate at the edge with `401`/`403` at zero DO compute cost.

### Supported Credential Extractors & Security Hardening
1. **OIDC / JWT (`Authorization: Bearer <jwt>`):** First-class adapters for Better-Auth, Clerk, WorkOS, Auth0, and native WebCrypto JWT/Passkeys. Server-side tenant config strictly pins **`issuer -> { jwksUri, allowedAlgs, audience }`**; rejects untrusted `jku`/`x5u`/`jwk` headers, `alg: "none"`, and `HS*` algorithm confusion (allowing only `EdDSA`, `ES256`, `RS256` matching JWK `kty`/`alg`).
   - **JWT Revocation Contract (v5.3):** Stateless JWT routes enforce short access-JWT TTL (`<= 5m`); sensitive routes opt into `revocationCheck: true`, consulting a `<= 1s`-cached `revoked_before_ts` epoch on `UserSessionCell` to achieve **`< 2s`** SCIM revocation convergence.
2. **HTTP-Only Session Cookie (`__Host-premier_sid`) + Mandatory CSRF & CSWSH Defense (v5.3):**
   - Cookie carries a `SealedRef` (`Tag 40964`, `AES-256-GCM` with 96-bit random IV, `kid`, `exp`, and `AAD = tenantId|purpose|kid`) encoding `(jurisdiction, tenantId, userId, sessionId)` for O(1) routing to `UserSessionCell`, set strictly with **`HttpOnly; Secure; Path=/; SameSite=Lax`** (no `Domain`).
   - Whenever auth resolves via cookie, the Edge Worker enforces on **all non-`GET`/`HEAD` requests AND all `Upgrade: websocket` upgrades**: (a) reject if `Sec-Fetch-Site` is present and not `same-origin` (unless in explicit `allowedOrigins`), (b) require `Origin` matching exact `allowedOrigins` (rejecting missing `Origin`), and (c) require a non-simple header (`Content-Type: application/json` or `X-Premier-RPC: 1`) on RPC mutations while forbidding state mutations on `GET`/`HEAD`.
3. **Cloudflare Access (`Cf-Access-Jwt-Assertion`):** Strictly pins per-tenant `aud` and `iss` and **ignores** `Cf-Access-Jwt-Assertion` unless Cloudflare Access is explicitly enabled for that tenant.
4. **Scoped API Keys (`Authorization: Bearer prm_live_<jur>_<8charPrefix>_<32B>`):** Encodes `<jur>` (`gl`/`eu`/`fr`) and `<8charPrefix>` directly in the token for O(1) jurisdiction-pinned routing to `ApiKeyCell`, validated against format regex before any DO call.
5. **Internal Sealed Capability (`sealedRef`):** Host-minted `Tag 40964` AEAD token for Cell-to-Cell, `premier.upload`, and workflow callbacks.

### Isolate-RAM JWKS Cache & DoS Hardening
- Verified JWKS keysets live in **isolate RAM** (`<= 15m` TTL, response capped `<= 64 KB`, fetch timeout `<= 3s`).
- Unknown `kid` triggers single-flight coalesced refresh ONLY after validating pinned `iss`, unexpired `exp`, and `kid` charset (`^[A-Za-z0-9._-]{1,64}$`), rate-limited per issuer so bogus `kid` floods cannot starve legitimate key rotation or amplify outbound fetches.

### Immutable `AuthContext` Injection (`ctx.props`)
```ts
export type AuthMethod = "jwt" | "session" | "apiKey" | "cfAccess" | "sealedRef" | "schedule";

export interface AuthContext {
  readonly subjectId: string;
  readonly tenantId: string;
  readonly sessionId: string | null;
  readonly authEpoch: number;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly jurisdiction: "global" | "eu" | "fedramp";
  readonly method: AuthMethod;
}
```
The Edge Worker strips client-supplied internal headers and delivers frozen `AuthContext` into `ctx.auth` strictly via **host-side `ctx.props`** (unreachable/unforgeable by clients or Dynamic Workers, `ADR-0009`).

## 3. Declarative Default-Deny Policy Engine (`premier.policy`) & `premier.schedule` Split (v5.3)

Every external RPC, `channel`, `stream`, `premier.upload`, `premier.mcp` tool, and external `premier.schedule` control-plane RPC (create/pause/delete/manual-trigger) **must** declare an explicit `auth` policy (**`PREMIER_E306`**, `ADR-0013`).
- **`premier.schedule` Internal Alarm Principal:** Internal DO `alarm()` schedule fires are non-HTTP-reachable and run under a synthesized internal principal `{ method: "schedule", scheduleId, tenantId, scopes }` where `scopes` are bounded by the registering caller's permissions at creation time (no privilege escalation!). Schedules tag `ownerType: "tenant" | "user"` so user-delegated schedules auto-suspend on `onIdentityRevoked`.
- **Automatic Tenant & Jurisdiction Pinning (`ADR-0021`):** When a Cell declares `jurisdiction: "eu" | "fedramp"` or `tenantScoped: true`, the runtime verifies `auth.tenantId === cellTenantId` and `auth.jurisdiction === cellJurisdiction` **fail-closed** before executing any action or repository call.

## 4. O(1)-Routable Sharded Auth DOs (`UserSessionCell` + `ApiKeyCell`, v5.3)

To eliminate any global or per-tenant God-Object bottleneck AND make API keys O(1)-routable without knowing `tenantId` beforehand, auth state splits across two **jurisdiction-pinned (`.jurisdiction(jur)`)** control DO classes (each asserting `req.tenantId === this.tenantId` on every RPC):

1. **`UserSessionCell`**: sharded by **`(jurisdiction, tenantId, userId)`**:
   - Stores `_session_records(session_id PK, auth_epoch, expires_at, revoked_at)`, `_session_ws_leases(session_id, channel_do_id PK, lease_until)`, `_user_api_key_refs(key_shard, key_hash PK)`, and `_user_active_executions(execution_id PK, workflow_name, started_at)` (hard-capped at `256` active/user). **Fail-Closed Admission (v5.4):** Workflow admission MUST call `UserSessionCell.registerExecution(uid, sid, execId, workflowDoId)` inside `transactionSync()` *before* starting execution - checking non-revoked user/session, sweeping expired leases if `count >= 256`, and rejecting excess with **`429 Too Many Requests (ERR_USER_ACTIVE_EXECUTION_LIMIT)`** so no workflow can ever escape SCIM cancellation; terminal workflows emit idempotent `unregisterExecution` via `_premier_outbox`.
   - `revokeAll(userId)` is an atomic local transaction over `< 100` rows.
2. **`ApiKeyCell`**: sharded by **`(jurisdiction, keyShard)`** (derived from `prm_live_<jur>_<8charPrefix>_<32B>`):
   - Stores `_api_keys(key_hash PK, prefix, tenant_id, user_id, scopes_json, rate_limit_json, expires_at, revoked_at)` compared via `crypto.subtle.timingSafeEqual` (zero plaintext keys!).
   - **Edge Cache (v5.3):** Positive-hits-only LRU (`maxEntries <= 2_000`, never unbounded negative caching!), keyed strictly by **`SHA-256(full_raw_key)`** (NEVER `prefix`!), with **`TTL <= 1s`**: guaranteeing **`< 2s`** global revocation convergence aligned with SCIM SLA!

### Dual-Gate Hibernation WebSocket Revocation (v5.4 Race-Proof, `ADR-0006` / `ADR-0013`)
- `ChannelCell` stores compact routing coordinates `WsAuthAttachment = { j, tid, uid, sid, k: "user" | "apikey", ep, exp }` (`~200 B <= 2 KiB`) in `ws.serializeAttachment()` and routes `registerLease(sid, channelDoId, clientAuthEpoch, now + 6m)` directly to `UserSessionCell(j, tid, uid)` (or `ApiKeyCell(j, tid, sid)`), capped at 64 channels/session, renewing every `~3m` while open and calling best-effort `unregisterLease` on last close.
- **Minute 2:59 Renewal Race Guard (v5.4):** Inside `UserSessionCell.registerLease(...)` (`transactionSync()`), atomically verify `user.deprovisioned_at IS NULL AND session.revoked_at IS NULL AND session.expires_at > now AND clientAuthEpoch == user.auth_epoch`; on failure, do NOT write the lease and return `{ ok: false, revoked: true }` so `ChannelCell` immediately calls `ws.close(4401)`!
- On logout/revocation, `UserSessionCell` bumps `auth_epoch` and fans out kicks via `_premier_outbox` (`<= 6` concurrent subrequests); `ChannelCell.kick(uid, sid?, minAuthEpoch)` closes matching sockets where `attachment.ep < minAuthEpoch` (preserving any newer post-login session) and enforces Dual-Gate checks on **BOTH** inbound `webSocketMessage()` AND outbound `ws.send()` (`4401`).

## 5. Enterprise SSO & SCIM 2.0 Deprovisioning (`onIdentityRevoked`, `< 2s` SLA)

SCIM 2.0, WorkOS Directory Sync, and Okta revocation webhooks enter via `premier.webhook.inbound` (`ADR-0027`) authenticated by a **per-tenant** hashed bearer token or HMAC webhook signature (`<= 300s` replay window, strictly pinned to one `tenantId`). Verified deprovisioning triggers in **`< 2s`**:
1. `UserSessionCell.revokeAll(userId)` (bumps `auth_epoch` + `revoked_before_ts` + `_premier_outbox` WS fan-out kicks + auto-suspends `ownerType: "user"` schedules).
2. Targeted $O(k)$ fan-out from `_user_api_key_refs` to the exact `ApiKeyCell` shards holding that user's keys (Edge `<= 1s` LRU expires `< 2s`).
3. Bounded-batch (`<= 16` concurrent, with alarm retry fallback) `CANCEL` (`CompRecord { t: 4 }`) across `_user_active_executions`.

## 6. Compiler Diagnostics

| Code | Severity | Trigger | Remediation |
| :--- | :--- | :--- | :--- |
| **`PREMIER_E306`** | Error | External RPC, `channel`, `stream`, `premier.upload`, `premier.mcp` tool, or external `premier.schedule` control RPC omits `auth` (`ADR-0013`). | Attach explicit `policy.*` rule or opt into `"public"`. |
| **`PREMIER_E317`** | Error | Mutating action or MCP write tool marked `auth: "public"` without explicit `allowUnauthenticatedMutation: true` override. | Require authentication or add explicit override. |
| **`PREMIER_E318`** | Error | Policy or handler reads/compares `tenantId` or `roles` from untrusted request body/headers instead of host-verified `ctx.auth`. | Reference `ctx.auth.tenantId` / `ctx.auth.roles` or Cell `tenantScoped: true`. |

## 7. Consequences & Adversarial Verification

- **Positive:** Zero God-Object auth bottleneck; O(1) jurisdiction-pinned routing for both cookies and API keys; CSRF/CSWSH blocked at edge; unified `< 2s` SCIM/logout convergence across sessions, passive WebSockets, API keys, and active workflows.
- **Adversarial Verification Suite (Required in CI):**
  1. **Forged JWT (`alg: "none"`, `jku`/`x5u`, `kid` injection) & Disabled CF Access Header:** Assert `401` with `0` DO wakes.
  2. **CSRF & CSWSH Attack:** Send cross-origin `POST` and `Upgrade: websocket` with valid `__Host-premier_sid` cookie and mismatched/missing `Origin` or `Sec-Fetch-Site: cross-site`; assert `403` before waking any Cell.
  3. **API Key Prefix-Collision & Negative-Cache DoS:** Authenticate with valid key, then replay same 8-char prefix with different 32B secret within `1s`; assert `401` (cache keyed by `SHA-256(full_key)`). Spray 50,000 random keys and assert isolate LRU stays `<= 2,000` positive entries.
  4. **SCIM `< 2s` End-to-End Revocation:** Post tenant-pinned SCIM deprovision webhook; assert passive hibernated WS kicked (`4401`), API key rejected (`< 2s`), `revocationCheck: true` JWT rejected (`< 2s`), and `_user_active_executions` receive `CompRecord { t: 4 }` (`CANCEL`).
