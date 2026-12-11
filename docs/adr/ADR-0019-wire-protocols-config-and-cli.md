# ADR-0019: `channel`/`stream` Wire Protocols, `premier.config.ts`, Wrangler Synthesis & Agent-First CLI Specification

> **Status: implemented (channel v2, stream WS+SSE, `premier.config.ts` & `cf` 1.0/wrangler synthesis, `premier build`).** In the code: `packages/runtime/src/channel.ts` + `cloudflare.ts` + `packages/client/src/channel.ts` implement hibernatable WS `channel` v2 (`/__premier/ch/<actorKind>/<actorId>`, single-use `/__premier/ch-ticket`, zero-wake `setWebSocketAutoResponse('{"t":"ping"}','{"t":"pong"}')`, `<= 2 KiB` attachment cap, Dual-Gate inbound/outbound revocation + `4401` refresh + `4003`/`4001`/`4008`/`4013`/`4029`/`4500` close codes, bounded SQLite `_premier_channel_log` + `_premier_channel_watermarks` ring buffer with `<epoch>:<seq>` cursors & `gap_resync`, and `ActorSocketPool`); `packages/runtime/src/stream.ts` + `packages/client/src/stream.ts` implement stateless credit-based WS (`premier.stream.v2`, `credits=16`, backpressure timeout) + automatic SSE fallback (`ByteLengthQueuingStrategy(32 KiB)` + HMAC-signed `POST /__premier/stream/cancel`); `packages/cli/src/config.ts` & `cli.ts` implement `defineConfig`, `loadPremierConfig`, `synthesizeProjectConfig` (`cf` 1.0 `cloudflare.config.ts` with `nodejs_als` + `placement: { mode: "off" }` + `SANDBOX_TRANSPORT: "rpc"` + `maxInstances` guardrail, plus legacy `wrangler.jsonc`), and `premier build --json` with deterministic exit codes (`0`/`2`/`3`/`4`). Note: `dev`, `serve`, `versions`, `dlq`, `replay`, and `doctor` CLI subcommands are scheduled in Slices 9–11.

- **Status:** Implemented
- **Date:** 2026-12-09
- **Deciders:** Premier Wire, Config & CLI Architecture
- **Depends On:** [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0007](ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md)

---

## 1. Hibernatable `channel` Wire Protocol & `_premier_channel_log` Ring Buffer

### 1.1 Handshake, Zero-Wake Auto-Response & 2 KiB Attachment Budget
- **Endpoint:** `GET /__premier/ch/<actorKind>/<actorId>?v=2&codec=json|cde` (`Sec-WebSocket-Protocol: premier.v2.json` default, or `premier.v2.cde` optional binary frames).
- **Zero-JWT-in-URL Auth:** First-party browsers validate `Origin ∈ auth.allowedOrigins` + `HttpOnly; SameSite=Lax; Secure` cookie at the edge Worker; cross-origin/native clients exchange bearer token at `POST /__premier/ch-ticket` for a single-use 30s opaque ticket bound to `actorKind:actorId` + `principalId`.
- **Zero-Wake Keepalive ($0 Idle DO Billing):** In the Cell DO constructor, register Cloudflare's edge auto-response:
  ```ts
  this.ctx.setWebSocketAutoResponse(
    new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}')
  );
  ```
  Clients send `'{"t":"ping"}'` every `25_000 ms`; Cloudflare replies `'{"t":"pong"}'` without waking the isolate.
- **Attachment Cap (≤ 2,048 bytes):** `ws.serializeAttachment()` stores ONLY `{ v: 2, connId, principalId, sessionId, authEpoch, authExpMs, codec, connectedAtMs, subs: Record<subId, { ch, sh, cur }>, rl }` (NEVER raw cookies/JWTs; max `32` subs/socket).
- **Mandatory Auth Revalidation:** On EVERY `webSocketMessage` wake AND outbound fan-out `emit()`, verify `authExpMs` + `authEpoch >= meta.min_auth_epoch` + `sessionId ∉ _premier_revoked_sessions`. At `now >= authExpMs - 60_000`, emit in-band `4401` (`auth_required`, `graceMs: 10_000`) for zero-disconnect token refresh; close `4001` on expiry or `4003` immediately on revocation.

### 1.2 Exact Frame Schemas & WebSocket Close Codes
- **`c2s` frames:** `auth_refresh`, `sub { id, channel, params?, sinceCursor?, batchWindowMs? }`, `unsub { id, subId }`, `ack { subId, cursor }`, `ping`.
- **`s2c` frames:** `welcome { connId, actor, epoch, serverTimeMs, authExpMs, refreshBeforeMs, maxSubsPerSocket }`, `sub_ok { id, subId, channel, cursor, replayedCount }`, `event { subId, channel, cursor, ts, payload }`, `events { subId, channel, items[] }`, `gap_resync { subId, channel, requestedCursor, oldestAvailableCursor, latestCursor, reason }`, `auth_required { code: 4401, reason, graceMs }`, `error { id?, subId?, code, message, retryable }`, `pong`.
- **Close Codes:** `1000` NormalClosure, `4000` ProtocolError, `4001` AuthExpired (reconnect after refresh), `4003` SessionRevoked (hard stop), `4008` SlowConsumer (>256 KB / 128 unacked frames → reconnect w/ `sinceCursor`), `4013` PayloadTooLarge (>64 KB inbound), `4029` RateLimited (>60 frames/10s → exp backoff), `4401` in-band refresh frame, `4500` ActorReset (fast 100-500 ms jittered reconnect w/ `sinceCursor`).

### 1.3 `<epoch>:<seq>` Cursors, Bounded Ring Buffer & `ActorSocketPool`
- **Cursor Format:** `/^[0-9a-z]{8}:[0-9]+$/` (`<epoch>` stored in `_premier_meta(key='channel_epoch')`, rotated on PITR/reset; `<seq>` monotonic per actor).
- **Bounded SQLite Ring Buffer (2 Tables in Cell DO):**
  - `_premier_channel_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, channel, scope_hash, created_at_ms, payload_cde, byte_size, authz_tag)` + `idx_pcl_ch_scope_seq(channel, scope_hash, seq)` + `idx_pcl_created(created_at_ms)`.
  - `_premier_channel_watermarks(channel, scope_hash, min_seq, max_seq, event_count, total_bytes, PRIMARY KEY(channel, scope_hash)) WITHOUT ROWID`.
- **Retention Caps:** `defaultMaxEvents = 256` per scope (`32..10_000`), `defaultTtlMs = 900_000` (15 min), hard per-actor ring ceiling `maxActorRingBytes = 4_194_304` (4 MiB). Written atomically in the same `transactionSync` as the actor mutation; pruned deterministically when exceeding `maxEvents + 32` or 4 MiB.
- **SSR → Hydration Replay:** On `sub` with `sinceCursor`, replay up to `500` missed events in `s2c.events` before going live; on epoch mismatch, eviction, TTL expiry, or `>500` gap, emit `gap_resync`, causing `@premierdev/tanstack` to auto-invalidate the query key without dropping the WebSocket.
- **Client `ActorSocketPool`:** 1 physical WebSocket per `(origin, actorKind, actorId, authPartition)`. Logical subscriptions are refcounted with `unsubGraceMs = 500` (eliminating React StrictMode double-mount churn) and `idleCloseMs = 5_000`.

---

## 2. Stateless `stream` Protocol (Credit-Based WS + Automatic SSE Fallback)

- **Invariant:** Runs exclusively in Tier 2 Stateless Edge Workers (never pins a DO!).
- **Primary WS (`GET /__premier/stream`, `premier.stream.v2`):** Multiplexes streams by `sid` using **credit-based backpressure** (`credits = 16` default, `4..256`; producer awaits credit semaphore before `iterator.next()`; client replenishes at 50% low-water mark; `backpressureTimeoutMs = 30_000` aborts stalled tabs to protect the 128 MB Worker isolate). Frames: `c2s` (`open`, `credit`, `cancel`); `s2c` (`chunk`, `done`, `error`, `cancel`).
- **Automatic SSE Fallback (`POST /__premier/stream/<procPath>`):** If WS upgrade fails or exceeds `wsConnectTimeoutMs = 2_500 ms` (corporate proxies), client caches `streamTransport = "sse"` in `sessionStorage` (10 min cooldown). Server streams `text/event-stream` (`: keepalive\n\n` every `15_000 ms`) via `ReadableStream({ pull })` with `ByteLengthQueuingStrategy({ highWaterMark: 32_768 })`. Cancellation aborts the reader AND fires `POST /__premier/stream/cancel` (`keepalive: true`, HMAC-signed `X-Premier-Cancel-Token`) so buffering proxies cannot delay upstream LLM/container cancellation.

---

## 3. `premier.config.ts` Schema & Verified `cf` 1.0 `cloudflare.config.ts` Synthesis

- **`defineConfig(config: PremierConfig)`** covers: `appId`, `compatibilityDate`, `typeOracle: { mode: "tsrs" | "tsgo-ipc", tsconfig, strictLocks }`, `auth`, `actors` (`codeUpdateStrategy`), `channels`, `streams`, `bundles` (`PREMIER_BUNDLES`, `PREMIER_LOADER`), `blobs` (`PREMIER_BLOBS` + jurisdictional `PREMIER_BLOBS_EU`/`FEDRAMP`), `containers` (`schedulingPolicy: "durable_object" | "default"`, `transport: "rpc"`), `bindings` (escape hatches for custom R2, D1, KV, Vectorize, Workers AI, Hyperdrive, Workers VPC, Queues, vars, secrets), `limits`, `observability`, `selfHost`, `deploy` (`tool: "cf" | "wrangler"`, **defaulting to `"cf"`** for Cloudflare CLI `cf` 1.0 GA released Dec 8, 2026), and `cloudflare.transform` raw escape hatch.
- **Verified Dec 2026 `cf` 1.0 (`cf/config`) Synthesis Guardrails:**
  1. Emits typed **`.premier/generated/cloudflare.config.ts`** importing `{ defineConfig, bindings, exports } from "cf/config"` and `import * as entrypoint from "./worker.ts" with { type: "cf-worker" }`, declaring every SQLite-backed Durable Object Cell declaratively via `exports.durableObject({ storage: "sqlite" })` (eliminating imperative legacy Wrangler `migrations` arrays!).
  2. Auto-emits `compatibilityFlags: ["nodejs_als"]` (required for `stepBarrierALS.run()`) and `placement: { mode: "off" }` on multi-jurisdiction Edge Ingress Workers (preventing Smart Placement cross-Atlantic RTT penalties, ADR-0021).
  3. When `containers.schedulingPolicy === "durable_object"`, emits named `images: { ... }` and **rejects `maxInstances`** with exit code `2` (Cloudflare forbids `max_instances` under `durable_object` scheduling).
  4. Auto-sets `SANDBOX_TRANSPORT: "rpc"` and dispatches **`cf dev` / `cf deploy`** by default (with legacy `.premier/generated/wrangler.jsonc` emitted only when `deploy.tool === "wrangler"`).

---

## 4. Agent-First `premier` CLI Specification (`--json` & Deterministic Exit Codes)

- **Global Flags:** `--json` (single valid JSON envelope on `stdout`, NDJSON stream for `dev`/`serve`, ANSI stripped automatically), `--config`, `--env`, `--cwd`, `--quiet`, `--verbose`, `--no-color`.
- **Deterministic Exit Codes:**
  - `0`: OK (all checks/gates passed)
  - `1`: Runtime / IO / Infra error
  - `2`: Compiler / Type / Config error (`PREMIER_E101`-`E305`, `E504`-`E516`, TS errors)
  - `3`: `types.lock` Class B/C or DB Expand-and-Contract violation (`PREMIER_E402`-`E404`)
  - `4`: Security Gate failure (`PREMIER_E306`, `E509`, missing auth/verifier/origin)
  - `42`: `premier replay --live-fork` pre-fork divergence detected (ADR-0020)
- **Subcommands:** `premier dev`, `premier check [--only type|lock|db|security] [--update-lock]`, `premier diff [--base gitRef|deployed] [--fail-on classB|classC|any]`, `premier build [--target cloudflare|self-host]`, `premier deploy [--dry-run] [--gradual 1-100] [--tool wrangler|cf]`, `premier serve`, `premier versions <ls|inspect|migrate|drain|prune>`, `premier dlq <list|inspect|replay|replay-batch|purge>`, `premier lsp [--stdio]`, `premier inspect <file>` (prints readable lowered JS + SQLite DDL for escape-hatch trust!), and `premier replay <executionId> [--live-fork --at-step N --patch ./src]`.
- **Standard `--json` Envelope:** `{ schemaVersion: "2.0", command, ok, exitCode, durationMs, data, diagnostics: [{ code, category, severity, message, location?, suggestedFix?: { summary, command?, edits? } }] }`: enabling Claude Code, Cursor, and Codex to autonomously run `premier check --json`, apply exact `suggestedFix`, and verify zero regressions.
