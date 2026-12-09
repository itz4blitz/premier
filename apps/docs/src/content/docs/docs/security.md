---
title: Secrets & Security
description: Compile-time secret boundaries, active-secret scrubbing, ALS fencing, WebCrypto SealedRef tokens, and SQLite AST guards.
---

Premier enforces security invariants at compile time (`premier_oxc` + `premier_analyzer`) and runtime (`@premier/cde` + `@premier/runtime`).

## 1. `SecretRef` vs `Secret<T>` (`PREMIER_E301`)

`ctx.secret("KEY")` returns a `SecretRef` (`Tag 40965`, holding only `{ keyName }`). Calling `.reveal()` yields a `Secret<string>` restricted strictly inside `ctx.step`:

```ts title="src/secret-boundary.cell.ts" del={2,4} ins={7,10}
// PREMIER_E301: revealed Secret<string> crosses a checkpoint
const raw = await ctx.secret("STRIPE_KEY").reveal();
await ctx.sleep("wait", "1h");
await ctx.step("charge", () => fetchStripe(raw));

// SAFE: SecretRef crosses the checkpoint; reveal() stays inside ctx.step
const keyRef = ctx.secret("STRIPE_KEY");
await ctx.sleep("wait", "1h");
await ctx.step("charge", async () => {
  return fetchStripe(await keyRef.reveal());
});
```

At runtime, `Secret<T>` blocks `JSON.stringify`, template coercion, `util.inspect`, and `Premier-CDE` serialization.

## 2. Active-Secret Scrubbing and ALS Turn Fencing

- **Secret scrubbing:** `coerceErrorCause` walks `cause` chains and `AggregateError` trees (depth-capped, cycle-safe) and strips every revealed secret across raw, URL-encoded, JSON-escaped, Base64, and HTTP Basic Authorization variants before writing to SQLite.
- **ALS turn fencing:** Every turn binds an immutable per-execution `AsyncLocalStorage` token so detached `queueMicrotask` callbacks cannot smuggle a stale `ctx` handle into a later turn.

## 3. `SealedRef` (`Tag 40964`) and Signed RPC

Sign capability tokens and inter-Cell HTTP Batch RPC with WebCrypto `HMAC-SHA256` and dual-`kid` rotation:

```ts title="src/auth.ts" {3-7,10-14}
import { sealRef, verifySealedRef, signRpcRequest, verifyRpcRequest } from "@premier/runtime";

// Jurisdiction- and tenant-bound capability token (Tag 40964)
const token = await sealRef({ uploadId: "up_1" }, keyRing, {
  jurisdiction: "eu",
  tenantId: "tenant_7",
  purpose: "upload",
  expiresAtMs: Date.now() + 300_000,
});
const payload = await verifySealedRef(token, keyRing, expectedAad);

// Signed inter-Cell RPC (+/- 60s window, target Cell binding, nonce replay defense)
const headers = await signRpcRequest({ method: "POST", cellId: "order:42", body, keyRing });
await verifyRpcRequest({ method: "POST", cellId: "order:42", body, headers, keyRing, seenNonces });
```

## 4. Static SQLite AST Allowlist (`PREMIER_E506`)

`sqlparser 0.64` validates embedded SQL queries at compile time:

- **Allowed:** `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, `DROP INDEX`.
- **Blocked (`PREMIER_E506`):** stacked statements, `PRAGMA`, `pragma_*` table-valued functions, `ATTACH`, `VACUUM`, triggers, and any access to `_premier_*`, `__cf_*`, or `sqlite_*` tables.
- **Codec hardening:** `Premier-CDE` enforces explicit `DecodeProfile` and rejects `__proto__`, `constructor`, `prototype`, getter accessors, and `Proxy` traps.
