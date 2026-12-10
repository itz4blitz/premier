# ADR-0027: Multi-Tenant Webhooks, Outbound Event Delivery (`premier.webhook`) & Edge Verification Gate

> **Status: design document, not implemented.** There is no webhook code; the runtime does not create `_premier_webhooks`. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** `celld` and `premier serve`; the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Accepted
- **Date:** 2026-12-09
- **Deciders:** Premier Core Runtime & Security Team
- **Relates to:** `ADR-0004` (`Secret<T>`), `ADR-0006` (`StandardSchemaV1`), `ADR-0009`/`0013` (`PremierOutboundGuard` & Secret Boundaries), `ADR-0020` (`premier replay`), `ADR-0021` (Jurisdiction Pinning), `ADR-0023` (`premier.limiter`), `ADR-0026` (`premier.otel`)

## 1. Context & Problem

Production SaaS backends on Cloudflare Workers and self-hosted `workerd`+`celld` routinely bolt on external webhook brokers (Svix, Hookdeck, Inngest) because naive in-worker webhook handling breaks down in four ways:
1. **Unauthenticated DO wake-ups & billing amplification:** Verifying webhook signatures inside a Durable Object wakes and bills a Cell DO on every spoofed request or replay flood.
2. **Secret leakage:** Storing signing secrets in workflow state, DO SQLite rows, or structured logs violates `ADR-0004`/`0013` secret boundaries.
3. **SSRF & DNS-rebinding TOCTOU:** Tenant-supplied outbound webhook URLs can target RFC1918 networks, cloud metadata endpoints (`169.254.169.254`), or flip DNS records between validation and connection.
4. **Retry storms & noisy-neighbor starvation:** Unbounded retries against one unresponsive tenant endpoint exhaust worker concurrency, bloat retry tables, and delay deliveries for healthy tenants.

Premier v5 provides native, zero-broker inbound and outbound multi-tenant webhooks with **zero `kv_namespaces` and zero Cloudflare `queues` bindings**, persisting all durable state exclusively in Cell DO SQLite (`_premier_inbox`, `_premier_outbox`, and compact subsystem table `#21 _premier_webhooks`).

## 2. Inbound Webhooks (`premier.webhook.inbound`) & Edge Verification Gate

Inbound handlers run a **Zero-DO-Wake Edge Verification Gate** inside the stateless Edge Worker before any Cell DO stub is resolved or awakened. Requests failing rate limits (`premier.limiter`, `ADR-0023`), signature verification, replay-window checks, or schema validation terminate immediately at the edge with `429`/`401`/`400`.

### Verification Pipeline (Stateless Edge Worker)
1. **Body & Rate Guard (Pre-Parse DoS Shield):** Enforce per-route/IP token bucket (`premier.limiter`) and stream-cap the raw body at `maxBodyBytes` (default `1 MiB`) into a `Uint8Array` **strictly BEFORE** calling `JSON.parse()` or `StandardSchemaV1` validation.
2. **Timestamp Replay Window:** Reject requests where `|now - timestamp| > 300s` (configurable `maxAgeSeconds`, hard cap `<= 300s`), returning a uniform `401` on all auth/timestamp failures.
3. **Constant-Time Signature Verification:** Verify raw bytes using WebCrypto `crypto.subtle.verify("HMAC", ...)` (SHA-256) or `crypto.subtle.verify({ name: "ML-DSA-65" }, ...)` (NIST FIPS 204): never JS `===` over computed digests. Supports **dual-secret zero-downtime rotation** (`secrets: [currentRef, previousRef]`) using either deploy-time `SecretRef` (`env` secrets for platform-wide providers like Stripe/GitHub) OR per-tenant AEAD-wrapped `TenantWebhookSecret` (for BYO customer inbound webhooks).
4. **Provider Presets:** Built-in verifiers and canonical delivery-ID extractors for `standard` (Standard Webhooks v1), `stripe`, `github`, `slack`, and `linear`, plus custom verifier hooks (falling back to `SHA-256(ts || "." || rawBody)` when a provider omits a delivery ID to defeat within-300s replay attacks!).
5. **Typed Payload Validation:** Validate parsed payload against a `StandardSchemaV1` schema (`ADR-0006`) only AFTER cryptographic signature verification passes.
6. **Jurisdiction-Pinned Cell Routing & Deduplication:** Resolve the tenant's Cell DO honoring `eu`/`fedramp` jurisdiction pinning (`ADR-0021`), atomically record `(provider, delivery_id)` via `INSERT OR IGNORE` in `_premier_inbox` (retained `>= 2×` window / retry horizon to stop within-window replays and provider retries), and dispatch via `ctx.sendEvent(...)` or the durable handler.

```ts
import { premier, secret } from "premier";
import { z } from "zod"; // StandardSchemaV1 (ADR-0006)

export const stripeWebhook = premier.webhook.inbound({
  path: "/webhooks/stripe",
  provider: "stripe", // "standard" | "stripe" | "github" | "slack" | "linear"
  secrets: [secret("STRIPE_WHSEC_CURRENT"), secret("STRIPE_WHSEC_PREV")],
  maxAgeSeconds: 300,
  rateLimit: { key: "ip", limit: 120, window: "1m" }, // ADR-0023
  schema: z.object({ id: z.string(), type: z.string(), data: z.unknown() }),
  tenantKey: (payload) => payload.data.object.metadata.tenantId,
  async handle(ctx, payload, meta) {
    // Runs inside jurisdiction-pinned Cell DO after _premier_inbox dedup on meta.deliveryId
    await ctx.sendEvent("billing.stripe_received", { eventId: meta.deliveryId, type: payload.type });
  },
});
```

## 3. Outbound Webhooks (`premier.webhook.outbound`) & `_premier_webhooks`

Outbound webhooks conform to **Standard Webhooks v1**: every request carries `webhook-id` (`msg_<ulid>`), `webhook-timestamp` (Unix seconds), and `webhook-signature` (`v1,<base64>` HMAC-SHA256 over `${id}.${timestamp}.${body}`). During key rotation, Premier emits space-delimited dual signatures (`v1,<curr> v1,<prev>`) until `prev_secret_expires_at`.

### Durable State: Subsystem Table `#21 _premier_webhooks` + `_premier_outbox` (Dynamic Per-Tenant AEAD Secrets & Key Rotation)
Because multi-tenant SaaS creates and rotates thousands of customer webhook secrets dynamically at runtime (where deploy-time `env` `SecretRef` bindings cannot scale), `_premier_webhooks` stores each endpoint's signing secret **AEAD-wrapped under `k_dek(tenant_id, secret_kid)`** (derived from revocable `k_tenant_kek(tenant_id)`, `ADR-0025`) with immutable `AAD = "premier:webhook:v1:" || tenant_id || ":" || endpoint_id || ":" || slot` (`"current" | "prev"`). Plaintext signing keys **never** sit in SQLite, `_premier_outbox`, WAL/PITR snapshots, logs, or spans - and GDPR Art. 17 crypto-shredding renders every tenant webhook secret unrecoverable in `< 2s`! Rotation overlap is hard-capped at `prev_secret_expires_at <= now + 7d` and auto-nulled on alarm sweep. **Key-Rotation & PITR Safety:** During tenant key rotation (`v1 → v2`), the Cell's unified encrypted-asset sweeper re-wraps BOTH `secret_ciphertext` and non-null `prev_secret_ciphertext` inside `transactionSync()` (plus opportunistic re-wrap on read and mandatory synchronous `rekeyLocalAeadTables(current_kid)` before `RESTORED_PAUSED → ACTIVE`), and Control Plane enforces a `min_active_kid >= target_kid` barrier before retiring `v1` (`ADR-0025`).

```sql
-- Table #21 in Cell DO SQLite (WITHOUT ROWID, STRICT - ADR-0027 v5.2)
CREATE TABLE IF NOT EXISTS _premier_webhooks (
  tenant_id              TEXT    NOT NULL,
  endpoint_id            TEXT    NOT NULL,
  url                    TEXT    NOT NULL,
  events_json            TEXT    NOT NULL, -- JSON array of event glob filters
  secret_ciphertext      BLOB    NOT NULL, -- AEAD(k_dek, rawSecret, AAD=tenant:endpoint:current)
  secret_kid             INTEGER NOT NULL CHECK (secret_kid >= 0),
  prev_secret_ciphertext BLOB,             -- Active during zero-downtime rotation window (<= 7d)
  prev_secret_kid        INTEGER CHECK (prev_secret_kid IS NULL OR prev_secret_kid >= 0),
  prev_secret_expires_at INTEGER,
  state                  TEXT    NOT NULL DEFAULT 'active'
      CHECK (state IN ('active','open','half_open','disabled')),
  consecutive_failures   INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  circuit_open_until     INTEGER,
  probe_in_flight_until  INTEGER,          -- Atomic single-probe HALF_OPEN CAS lease!
  disabled_reason        TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, endpoint_id)
) WITHOUT ROWID, STRICT;

CREATE INDEX IF NOT EXISTS idx_webhooks_active
  ON _premier_webhooks (tenant_id, endpoint_id)
  WHERE state IN ('active', 'half_open');

CREATE INDEX IF NOT EXISTS idx_webhooks_circuit_probe
  ON _premier_webhooks (circuit_open_until)
  WHERE state = 'open' AND circuit_open_until IS NOT NULL;
```

### Decorator-Free Outbound API & Delivery Semantics
```ts
export const billingWebhooks = premier.webhook.outbound({
  events: {
    "invoice.paid": z.object({ invoiceId: z.string(), amountCents: z.number().int() }),
    "subscription.canceled": z.object({ subscriptionId: z.string() }),
  },
  circuitBreaker: { failureThreshold: 10, cooldownSeconds: 900, disableAfterOpenCycles: 3 },
  timeoutMs: 10_000,
});

// Inside any Cell workflow / handler (transactional with DO SQLite state):
await ctx.webhook.emit(billingWebhooks, "invoice.paid", { invoiceId: "inv_42", amountCents: 4900 });
```

1. **Bounded Transactional Fan-Out & Sign-At-Send-Time:** Enforce hard quotas (`MAX_ENDPOINTS_PER_TENANT = 25`, `MAX_FANOUT_PER_EVENT = 25`, configurable per tier; excess registration fails with `PREMIER_E_WEBHOOK_QUOTA`, defeating fan-out write-bomb DoS). `ctx.webhook.emit(...)` validates the payload against `StandardSchemaV1`, queries `idx_webhooks_active`, and enqueues **unsigned** payloads into `_premier_outbox` inside `transactionSync()`. Each delivery attempt unwraps `secret_ciphertext` in transient RAM **immediately before HTTP send** and signs with fresh `ts = now` (so retries >300s later never fail replay windows and automatically pick up rotated keys!).
2. **Jittered Exponential Backoff:** DO alarm workers deliver `_premier_outbox` rows with **8 attempts over 24h** (`0s, 30s, 2m, 10m, 30m, 2h, 6h, 15h` with `±20%` full jitter), capped at `1_000` queued rows / `72h` TTL per endpoint (`<= 4` concurrent deliveries/endpoint). `2xx` marks delivered; `429`/`5xx`/network errors retry (honoring bounded `Retry-After`).
3. **Race-Free Per-Endpoint Circuit Breaker (`CLOSED → OPEN → HALF_OPEN`):**
   - `CLOSED` (`active`) trips to `OPEN` (`open`) after `failureThreshold` (default `10`) consecutive failures, **bulk-bumping pending outbox rows for that endpoint to `available_at_ms = MAX(available_at_ms, circuit_open_until)` without incrementing `attempts`** (zero alarm hot-spin, zero premature attempt exhaustion!).
   - **Atomic Single-Probe `HALF_OPEN` CAS Lease:** Prevents concurrent alarm ticks from firing duplicate probes:
     `UPDATE _premier_webhooks SET state='half_open', probe_in_flight_until = :now + 15000 WHERE tenant_id=:t AND endpoint_id=:e AND ((state='open' AND circuit_open_until <= :now) OR (state='half_open' AND (probe_in_flight_until IS NULL OR probe_in_flight_until <= :now))) RETURNING *`.
     Success resets `consecutive_failures = 0`, closes the circuit, and drains queued rows with jittered pacing (`<= 4` concurrent); failure re-opens it.
   - **410 Gone Auto-Disable & Exhaustion:** Any `410 Gone` response (or `disableAfterOpenCycles` consecutive open cycles) immediately sets `state = 'disabled'`, cancels queued `_premier_outbox` deliveries for that `endpoint_id`, and emits `premier.webhook.endpoint_disabled`.
4. **Split-Runtime SSRF-Proof Delivery (`PremierOutboundGuard`, v5.2):**
   - **Cloudflare Workers (`runtime: "cloudflare"`):** Enforce `https:` only (port `443` unless allowlisted), reject all IPv4/IPv6 literals after WHATWG `URL` canonicalization, reject embedded credentials and `localhost`/`*.localhost`/`*.local`/`*.internal`. Issue `fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) })`, treating any `3xx` as `WEBHOOK_REDIRECT_BLOCKED` (never follow). Explicitly **forbid** `cloudflare:sockets` `connect()` bypass; rely on Cloudflare's L3/L4 egress isolation against RFC 1918/link-local/metadata/CGNAT/loopback (optional Cloudflare Gateway / static-egress proxy for enterprise). Stream-cap response body via `res.body.getReader()` at `65_536` bytes and **always** invoke `reader.cancel()` to avoid leaking subrequest slots!
   - **Self-Hosted (`runtime: "self-hosted"` on `workerd`+`celld`):** Route all outbound webhook egress through a **native Rust egress proxy in `celld`** (`workerd` service binding). The Rust connector resolves DNS once, denies all private/loopback/link-local/metadata/CGNAT/ULA/IPv6-mapped IPv4 ranges (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `::1`, `::ffff:0:0/96`, `64:ff9b::/96`, `fc00::/7`, `fe80::/10`), pins the validated `SocketAddr` onto `TcpStream::connect`, verifies TLS SNI/SAN against the original hostname, disables redirects, and enforces the `10s` timeout + `64 KiB` body cap.
5. **Observability, Jurisdiction & Replay:** Outbound/inbound deliveries emit `premier.otel` spans (`ADR-0026`) with `premier.webhook.{direction,provider,endpoint_id,delivery_id,attempt,circuit_state}` and `http.response.status_code` (stripping URL query strings to `origin + pathname`; never logging payloads or signatures). Execution stays pinned inside the tenant's `eu`/`fedramp` Cell (`ADR-0021`), and failed deliveries integrate with `premier replay` (`ADR-0020`).

## 4. Compiler Diagnostics & CLI

Static analysis in the Premier Rust compiler enforces webhook safety at build time using diagnostic codes `PREMIER_E311`-`PREMIER_E313`:

| Code | Severity | Rule Enforced |
| :--- | :--- | :--- |
| `PREMIER_E311` | Error | Unverified raw body read (`req.text()`/`req.json()`/`req.arrayBuffer()`) on a webhook route bypassing `premier.webhook.inbound` Edge Verification Gate. |
| `PREMIER_E312` | Error | Non-`SecretRef` / plaintext string literal passed to `secrets` or endpoint signing key configuration (`ADR-0004`/`0013`). |
| `PREMIER_E313` | Error | Missing or non-`StandardSchemaV1` payload schema on `premier.webhook.inbound` or `premier.webhook.outbound` event definitions (`ADR-0006`). |

**CLI (`premier webhooks`):**
- `premier webhooks ls [--tenant <id>] [--state active|open|disabled]`: lists registered endpoints, circuit state, and recent failure counts.
- `premier webhooks test <endpoint-id> --event <name> [--payload <file>]`: signs and sends a synthetic Standard Webhooks v1 probe through `PremierOutboundGuard`.
- `premier webhooks replay <delivery-id | --endpoint <id> --since <dur>>`: re-enqueues failed inbound/outbound deliveries via `premier replay` (`ADR-0020`).
- `premier webhooks rotate-secret <endpoint-id> --grace <dur>`: mints a new `SecretRef`, moves current key to `prev_secret_ref` with `prev_secret_expires_at`, and enables dual-signature emission during overlap.

## 5. Consequences & Verification

**Consequences:**
- **Positive:** Eliminates external webhook SaaS and CF Queues/KV bindings; zero DO wake-ups on forged traffic; strict tenant isolation under customer outages; first-class SSRF and secret-boundary enforcement.
- **Trade-offs:** Dual-signature rotation slightly enlarges `webhook-signature` headers during grace windows; strict `redirect: "error"` requires tenants to register canonical HTTPS endpoints without 301/302 hops.

**Required Verification Suite (Unit & Adversarial):**
1. **Constant-Time Verification:** Verify all 5 presets (`standard`, `stripe`, `github`, `slack`, `linear`) + `ML-DSA-65` (FIPS 204) use `crypto.subtle.verify`; assert tampered byte / truncated tag returns `401` at the Edge Worker with `0` DO stub calls.
2. **Replay-Window Rejection:** Assert timestamps skewed `> 300s` (past or future) reject with `401` before DO dispatch; duplicate valid `webhook-id` within window returns `200` idempotently via `_premier_inbox` with handler invoked once.
3. **Key-Rotation Overlap:** Assert inbound accepts both `current` and `previous` secrets until grace expiry and rejects `previous` immediately after; assert outbound emits valid space-delimited `v1,<curr> v1,<prev>` headers.
4. **DNS-Rebinding & SSRF Defense:** Adversarial test with a DNS responder returning public IP on query #1 and `169.254.169.254` / `::ffff:127.0.0.1` / `100.64.0.1` on query #2, plus `302` redirect to `http://127.0.0.1`, slowloris `> 10s`, and `1 MiB` response body - all blocked or capped at `<= 64 KiB`.
5. **Circuit Breaker Isolation & `410` Auto-Disable:** Simulate Tenant A returning `500` (10x) while Tenant B returns `200`; assert Tenant A trips `CLOSED → OPEN → HALF_OPEN` with zero latency degradation for Tenant B. Simulate `410 Gone` and assert immediate `disabled` transition, `_premier_outbox` cancellation, and `premier.webhook.endpoint_disabled` emission.
6. **Compiler Diagnostics & Secret Scrubbing:** Snapshot tests confirming `PREMIER_E311`-`PREMIER_E313` fire on invalid code and verifying zero plaintext secrets appear in SQLite dumps, `premier.otel` spans, or `premier replay` artifacts.
