# ADR-0006: Wire RPC (`capnweb`), Hibernation Split, Security Hardening & Dual Standard Schema v1.1 Codegen

> **Status: implemented.** In the code: `packages/core/src/schema.ts` & `crates/premier_ir` lower `premier.schema<T>()` into zero-`eval` dual `StandardSchemaV1` & `StandardJSONSchemaV1` (`draft-2020-12`, `draft-07`, `openapi-3.0`, throwing `UnsupportedJsonSchemaTypeError` on `Map`/`Set`/`BigInt`/`RegExp`/`RpcStub`); `packages/client` & `packages/runtime/src/cloudflare.ts` implement 1-RTT HTTP batch promise pipelining (`client.pipe(...).ref(...)` / `$premierPipeRef` with authz re-check & prototype-pollution guard), anti-exhaustion RPC limits (`maxBatchCalls`, `maxJsonDepth`), and safe error redaction; `crates/premier_analyzer` enforces `PREMIER_E304` (banning TS `private`/`protected` methods/fields on `RpcTarget`), `PREMIER_E305`, and `PREMIER_E306`; `packages/runtime/src/channel.ts` & `stream.ts` enforce the hibernation split (hibernatable DO WebSockets `<= 2 KiB` attachment + Dual-Gate inbound/outbound auth revocation vs stateless Edge Worker credit-based streams). Note: HTTP batch pipelining uses Premier's signed JSON batch protocol rather than the external `capnweb` npm package.

- **Status:** Implemented
- **Date:** 2026-12-09
- **Deciders:** Premier Wire & Ecosystem Interop Architecture
- **Depends On:** [ADR-0002](ADR-0002-compiler-frontend-oxc-rolldown-vite8.md), [ADR-0003](ADR-0003-type-oracle-tsrs-tsgo-and-companion-lsp.md), [ADR-0004](ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md)

---

## 1. Context

Premier eliminates manual REST/tRPC/WebSocket/Zod glue across **Browser ↔ Edge Worker ↔ Cell ↔ Container** by synthesizing wire stubs and boundary validators directly from TypeScript types.

Key verified December 2026 facts shape this ADR:
1. **`capnweb`** (`cloudflare/capnweb`, ~10-17 kB gzipped, 0 deps) provides promise-pipelined object-capability RPC (`RpcTarget`, `RpcStub`, `RpcPromise`, `.map()`, `ReadableStream`/`WritableStream` with flow control, TC39 `Symbol.dispose`) over HTTP Batch, WebSockets, and MessagePorts.
2. **Critical Hibernation Caveat (`capnweb#36` / `workerd#6087`):** Standard `capnweb` WebSocket sessions hold live in-memory import/export capability tables that **prevent Cloudflare Durable Objects from hibernating** idle WebSockets (accruing continuous GB-s duration billing).
3. **Critical Disposal & Security Footguns:**
   - Argument stubs/callbacks passed into an `RpcTarget` method are **automatically disposed when that method returns** (`capnweb#110`); storing a callback for async later invocation requires explicit `.dup()`.
   - TypeScript `private foo() {}` compiles to a prototype method and **IS remotely callable** on `RpcTarget`!
   - `capnweb` is schema-less JSON - untrusted clients can pass forged payloads of arbitrary types or huge `BigInt` strings unless guarded.
4. **`@standard-schema/spec` v1.1** (types-only, 0 bytes runtime) ships BOTH `StandardSchemaV1` AND **`StandardJSONSchemaV1`** (`~standard.jsonSchema`), which is natively consumed by **Hono (`@hono/standard-validator`, `hono-openapi`)**, **TanStack Router**, **Vercel AI SDK v5/v6**, and **`@modelcontextprotocol/server` v2.x**.

---

## 2. Decisions

### 2.1 `capnweb` Transport Routing & Hibernation-Safe Split

| Boundary / Pattern | Transport Mechanism | Why |
| :--- | :--- | :--- |
| **Browser ↔ Stateless Edge Worker (Request/Response & Pipelined Calls)** | `capnweb` **HTTP Batch** (`newHttpBatchRpcSession` / `newWorkersRpcResponse`) | 1-RTT promise pipelining + `.map()` fan-out; stateless Worker calls DOs via native Cloudflare Workers RPC - **zero DO hibernation penalty**. |
| **Browser ↔ Active Interactive Session (Streaming / Live Progress)** | `capnweb` **WebSocket** terminated at a **stateless Edge Gateway Worker** (or non-hibernating interactive room DO) | Supports bidirectional `RpcTarget` callbacks & `ReadableStream` without pinning idle DOs. |
| **Browser ↔ Idle Long-Lived Subscriptions on Hibernatable DO (`cell`)** | Native Cloudflare **Hibernatable WebSockets API** (`ctx.acceptWebSocket` + `serializeAttachment` **≤ 2 KiB**, ADR-0021) with Premier's thin JSON / optional binary framing (ADR-0019) | **Preserves $0 GB-s DO hibernation** and 128 MiB isolate headroom until `workerd#6087` adds native hibernatable capability tables. |
| **Worker ↔ Cell / Cell ↔ Cell / Dynamic Worker** | Native Cloudflare **Workers RPC** (`DurableObject` / `WorkerEntrypoint` / `RpcTarget` stubs) | Zero JSON overhead inside `workerd`; native zero-copy intra-datacenter RPC. |

- **Wire Format Separation (v3 - ADR-0021):** `capnweb` HTTP Batch and WebSocket RPC strictly use **`capnweb`'s native JSON wire format** so `@premierdev/client` stays **≤ 15 kB min+gzip** with zero CBOR/deflate code in default browser bundles. `@premierdev/cde` CBOR (ADR-0007) is used exclusively for DO SQLite checkpoints, `SealedRef` internals, and opt-in binary `channel` frames (`@premierdev/cde/lite` ≤ 3 kB via native `CompressionStream`).

### 2.2 Compiler-Enforced `capnweb` Lifetime & Security Hardening

Premier's compiler enforces four mandatory safety rules on every generated `RpcTarget` and client stub:

1. **Default-Deny Auth, Explicit Allowlist & Ban on TS `private`/`protected` Prototype Methods:**
   - Premier never exposes raw user classes directly as `RpcTarget`. Every endpoint defaults to `internal` (ADR-0013). Exposed endpoints compile to `class __PremierRpc_<Name> extends RpcTarget` enforcing `ctx.auth` / `SealedRef<T>` verification and exposing **only** explicitly declared methods.
   - `premier_analyzer` emits **`PREMIER_E304`** if any `RpcTarget` uses TS `private`/`protected` methods (use JS `#privateMethod()`), and **`PREMIER_E306`** if an exposed RPC lacks an explicit `auth` policy or accepts raw `InternalDurableRef`/`DurableFn` on the wire.
2. **Automatic Standard Schema Boundary Validation:**
   - Every exposed method on `__PremierRpc_<Name>` begins with a synchronous compiler-emitted Standard Schema validation check on all parameters (rejecting forged/malformed untrusted payloads before user code executes).
3. **Automatic TC39 `using` Disposal & `.dup()` Ownership Enforcement:**
   - Generated client calls returning transient `RpcStub`s wrap scopes in `using` blocks (relying on `capnweb`'s built-in `Symbol.dispose` polyfill when needed).
   - If a server method stores an incoming `Wire` callback/stub parameter past method return (detected by escape analysis), Premier either auto-inserts `cb.dup()` with a tracked disposal handle or emits **`PREMIER_E305`**.
4. **Mandatory `RpcSessionOptions.limits`, Anti-Exhaustion Caps, Hibernatable WS Revalidation & Safe Error Redaction:**
   - Every generated session configures strict caps (ADR-0013): `maxLiveExportsPerSession = 256`, `maxBatchCallsPerHttpRequest = 64`, `maxConcurrentInFlightCalls = 16`, `maxOpenStreamsPerSession = 8`, `streamIdleTimeoutMs = 30_000`, plus max incoming message bytes, max JSON depth, and max `BigInt` digit length.
   - Hibernatable DO WebSockets (`channel`) MUST NEVER store raw cookies/JWTs in `serializeAttachment()` (capped at Premier's `<= 2 KiB` hibernation-density budget - well below Cloudflare's `16 KiB` platform hard ceiling, ADR-0021) and enforce **Dual-Gate Hybrid Revocation (v4)**:
  1. Check `att.expiresAtMs > Date.now() && att.authEpoch >= meta.min_auth_epoch && !isRevoked(att.sessionId)` on **BOTH** inbound `webSocketMessage()` **AND** immediately before every outbound `ws.send()` broadcast (closing revoked/expired passive listeners with `4401` instead of pushing sensitive data!).
  2. Lease-backed, **sharded**, channel-deduplicated reverse index (ADR-0030): WS attachment stores compact routing coordinates `WsAuthAttachment = { j, tid, uid, sid, k: "user" | "apikey", ep, exp }` (`~200 B`, well under `2 KiB`), routing 3m lease renewal and disconnect unregister directly to **`UserSessionCell(j, tid, uid)`** (or `ApiKeyCell(j, tid, sid)`). Local WS `authExpiresAt` is strictly capped `<= leaseExpiresAt (6m)`; inside `UserSessionCell.registerLease(sid, channelDoId, clientAuthEpoch, expiresAt)`, the DO atomically checks `deprovisioned_at IS NULL AND revoked_at IS NULL AND expires_at > now AND clientAuthEpoch == user.auth_epoch` inside `transactionSync()`: returning `{ ok: false, revoked: true }` on race with logout/SCIM so `ChannelCell` immediately executes `ws.close(4401)` (eliminating the minute-2:59 renewal race, >6m logout misses, and false 64-channel cap rejections!). On `kick(uid, sid?, minAuthEpoch)`, close sockets matching `(uid, sid?)` where `attachment.ep < minAuthEpoch` so newer post-login sessions are never severed.
   - `onSendError` strips `stack`, `cause`, `pcMap`, and raw messages for non-`PremierPublicError` errors (returning `{ code, publicMessage, correlationId }`).
   - Reject cyclic object graphs on untrusted wire boundaries.
5. **Non-JSON `Storable` Types in `StandardJSONSchemaV1`:**
   - `premier.schema<T>()` validates all `Storable` + `RpcStub` types at runtime via `~standard.validate`. For `~standard.jsonSchema`, JSON-compatible types + documented wire encodings (`Date` → `string` ISO-8601 `format: "date-time"`, `URL` → `string` `format: "uri"`, `Uint8Array` → base64 `contentEncoding: "base64"`) emit valid JSON Schema; non-JSON types (`Map`, `Set`, `BigInt`, `RegExp`, `RpcStub`) throw a typed `UnsupportedJsonSchemaTypeError` per the Standard JSON Schema v1.1 spec.

### 2.3 Dual `StandardSchemaV1 & StandardJSONSchemaV1` Codegen (`@standard-schema/spec` v1.1)

For every boundary type (and explicit `premier.schema<T>()` export), Premier's Rust compiler lowers `PremierTypeIR` directly into **monomorphic, zero-`eval`, zero-dependency** JavaScript objects implementing **both** `StandardSchemaV1` and `StandardJSONSchemaV1`:

```ts
export interface PremierSchema<Input = unknown, Output = Input>
  extends StandardSchemaV1<Input, Output>,
    StandardJSONSchemaV1<Input, Output> {
  readonly "~standard": StandardSchemaV1.Props<Input, Output> &
    StandardJSONSchemaV1.Props<Input, Output>;
}
```

**Mandatory Codegen Requirements:**
- `vendor: "premier"`, `version: 1`.
- **Synchronous `validate(value)`:** Emits branch-predicted, hidden-class-stable JS type checks (no `new Function`, no schema interpreter overhead) returning `{ value }` or `{ issues: [{ message, path }] }` synchronously in hot RPC/Hono paths.
- **Static `jsonSchema.input({ target })` & `jsonSchema.output({ target })`:** Pre-computed at Rust compile time (preserving JSDoc `@description` and branded refinements like `Int`, `Min<N>`, `Max<N>`, `Email`, template literals) for all three spec targets:
  - `"draft-2020-12"`
  - `"draft-07"`
  - `"openapi-3.0"`
  - Throws an explicit `Error` on any unsupported target string (per spec).

**Verified Zero-Adapter Ecosystem Compatibility:**
- **Hono:** `sValidator('json', UserSchema)` (`@hono/standard-validator`) & `hono-openapi` (OpenAPI 3.1).
- **TanStack Router:** `createFileRoute('/items')({ validateSearch: SearchSchema })`.
- **Vercel AI SDK v5/v6:** `tool({ inputSchema: ArgsSchema, strict: true, execute })` & `Output.object({ schema: OutSchema })`.
- **MCP Server v2 (`@modelcontextprotocol/server`):** `server.registerTool('name', { inputSchema: ArgsSchema }, handler)`.

---

## 3. Consequences

- **Positive:** Eliminates Zod/Valibot/tRPC boilerplate across the entire app while dropping natively into Hono, TanStack Router, Vercel AI SDK v6, and MCP v2; unlocks 1-RTT Cap'n Web pipelining without falling into the DO hibernation billing trap (`capnweb#36`) or prototype exposure vulnerabilities.
- **Negative / Risks:** Two WebSocket patterns exist (edge-terminated `capnweb` WS vs hibernatable DO WS) until `workerd#6087` lands - Premier hides this cleanly behind explicit `stream` (ephemeral active) vs `channel` (hibernatable DO) primitives.
