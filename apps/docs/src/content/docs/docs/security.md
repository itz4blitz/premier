---
title: Secrets & Security
description: Compile-time Secret boundaries, active-secret scrubbing, WebCrypto SealedRef capability tokens, and SQLite AST guards.
---

Premier enforces security invariants at both compile time (Rust `premier_oxc` + `premier_analyzer`) and runtime (`@premier/cde` + `@premier/runtime`).

## 1. `SecretRef` vs `Secret<T>` (`PREMIER_E301`)

API keys must never end up serialized inside SQLite checkpoints, error logs, or browser bundles.

- **`ctx.secret("STRIPE_KEY")`** returns a `SecretRef` (`Tag 40965`, holding only `{ keyName: "STRIPE_KEY" }`). It is `Storable` and safe to hold across suspension points.
- **`await secretRef.reveal()`** returns a branded `Secret<string>` strictly inside a `ctx.step` closure.
- If a revealed `Secret<T>` is live across any suspension point (`ctx.sleep`, `ctx.waitEvent`, another `ctx.step`) or returned from a `ctx.step`, the Rust compiler rejects the build with **`PREMIER_E301`**.
- At runtime, `Secret<T>` defeats `JSON.stringify`, template coercion, `util.inspect`, and `Premier-CDE` encoding (which hard-rejects any `Secret` instance).

```ts
// SAFE: SecretRef crosses checkpoints; reveal() stays strictly inside ctx.step
const apiKey = ctx.secret("STRIPE_KEY");
await ctx.sleep("wait", "1h");
await ctx.step("charge", async () => {
  const raw = await apiKey.reveal();
  return fetchStripe(raw);
});
```

## 2. Active-Secret Scrubbing

Even if a third-party SDK accidentally includes an API key inside a thrown error message, URL query string, JSON payload, or HTTP Basic Authorization header, Premier's error normalizer (`coerceErrorCause`) scrubs every revealed secret across raw, URL-encoded, JSON-escaped, Base64, and HTTP Basic variants before anything is persisted to SQLite or returned to callers.

## 3. Per-Turn ALS Fencing Tokens

Each execution turn receives an immutable per-execution `AsyncLocalStorage` fencing token. Detached `queueMicrotask` or `setTimeout` callbacks that try to smuggle a stale `ctx` handle from Turn 1 into Turn 2 are rejected immediately before touching SQLite.

## 4. `SealedRef` (`Tag 40964`) and Signed RPC

When handing a capability token to a browser, webhook, or external service, Premier signs it with WebCrypto `HMAC-SHA256` (`SealedRef`, CBOR `Tag 40964`) with dual-`kid` key rotation and domain-separated CBOR AAD binding `(jurisdiction, tenantId, purpose, expiry)`.

Inter-Cell HTTP Batch RPC requests are signed with a `+/- 60s` timestamp window, explicit target Cell binding (blocking cross-Cell replay), and nonce replay protection.

## 5. Strict SQLite AST Allowlist (`PREMIER_E506`)

Embedded SQL queries are parsed at compile time by `sqlparser 0.64.0`:

- Only `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, and `DROP INDEX` are allowed.
- Stacked queries, `PRAGMA`, `pragma_*` table-valued functions, `ATTACH`, `VACUUM`, triggers, and any access to internal `_premier_*`, `__cf_*`, or `sqlite_*` tables fail compilation with `PREMIER_E506`.
- Runtime `Premier-CDE` decoding requires an explicit `DecodeProfile` (`WIRE_EXTERNAL`, `WIRE_SANDBOX`, or `STORAGE_LOCAL`) and rejects `__proto__`, `constructor`, `prototype`, getter accessors, and `Proxy` traps.
