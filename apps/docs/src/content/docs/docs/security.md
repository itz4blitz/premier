---
title: Secrets & Security
description: Compile-time secret boundaries, active-secret scrubbing, ALS turn fencing, WebCrypto SealedRef tokens, and static SQLite AST guards.
---

Premier enforces security invariants statically at compile time (Rust `premier_oxc` + `premier_analyzer`) and dynamically at runtime (`@premier/cde` + `@premier/runtime`).

## 1. `SecretRef` vs `Secret<T>` (`PREMIER_E301`)

API keys cannot serialize into SQLite checkpoints, error payloads, or browser bundles:

- `ctx.secret("STRIPE_KEY")` returns a `SecretRef` (`Tag 40965`, holding only `{ keyName }`), which is safe across checkpoints.
- `await secretRef.reveal()` yields a branded `Secret<string>` strictly inside `ctx.step`.
- Any revealed `Secret<T>` live across a suspension point or returned from `ctx.step` fails compilation with `PREMIER_E301`.
- At runtime, `Secret<T>` blocks `JSON.stringify`, template coercion, `util.inspect`, and `Premier-CDE` encoding.

```ts
const apiKey = ctx.secret("STRIPE_KEY");
await ctx.sleep("wait", "1h");
await ctx.step("charge", async () => {
  const raw = await apiKey.reveal();
  return fetchStripe(raw);
});
```

## 2. Active-Secret Scrubbing

Before any thrown error persists to SQLite or returns to a caller, `coerceErrorCause` walks `cause` chains and `AggregateError` trees (capped at depth 5, cycle-safe) and scrubs every active secret across raw, URL-encoded, JSON-escaped, Base64, and HTTP Basic Authorization variants.

## 3. Per-Turn ALS Fencing

Every turn binds an immutable per-execution `AsyncLocalStorage` fencing token. Detached `queueMicrotask` or `setTimeout` callbacks that try to reuse a stale `ctx` handle across turns are rejected immediately before touching SQLite.

## 4. `SealedRef` (`Tag 40964`) and Signed HTTP Batch RPC

- `sealRef` / `verifySealedRef` (`@premier/runtime`) sign capability tokens with WebCrypto `HMAC-SHA256`, dual-`kid` rotation, and domain-separated CBOR AAD binding `(jurisdiction, tenantId, purpose, expiry)`.
- `signRpcRequest` / `verifyRpcRequest` authenticate inter-Cell HTTP Batch RPC with a `+/- 60s` clock window, explicit target Cell binding (blocking cross-Cell replay), and nonce replay defense.

## 5. Static SQLite AST Allowlist (`PREMIER_E506`)

`sqlparser 0.64` validates embedded SQL queries at compile time:

- **Allowed statements:** `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, `DROP INDEX`.
- **Blocked (`PREMIER_E506`):** stacked statements, `PRAGMA`, `pragma_*` table-valued functions, `ATTACH`, `VACUUM`, triggers, and any reference to `_premier_*`, `__cf_*`, or `sqlite_*` tables.
- **Codec hardening:** `Premier-CDE` requires an explicit `DecodeProfile` on every decode and rejects `__proto__`, `constructor`, `prototype`, getter accessors, and `Proxy` traps.
