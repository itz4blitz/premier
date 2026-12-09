---
title: Secrets & Security
description: Compile-time secret boundaries, SQL allowlisting, and WebCrypto SealedRef.
---

Premier enforces security at **compile time** (Rust) and **runtime** (`@premier/cde` + WebCrypto):

### `Secret<T>` & `SecretRef`
- `ctx.secret("STRIPE_KEY")` returns a Storable `SecretRef` containing only the key name.
- Revealed `Secret<T>` values are allowed **only** inside `ctx.step(...)` and `compensate` callbacks. Keeping a `Secret<T>` live across a suspension point fails compilation with `PREMIER_E301`.
- `@premier/cde` hard-rejects raw `Secret` instances (`PREMIER_E_CDE_SECRET_FORBIDDEN`), getter accessors, and `Proxy` traps.
- Active secrets are automatically scrubbed (raw, URL-encoded, JSON-escaped, Base64, and HTTP Basic variants) from persisted error messages and `AggregateError` causes.

### SQLite AST Allowlist (`sqlparser 0.64.0`)
- Application repository queries allow only `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, and `DROP INDEX`.
- `PRAGMA` (including `PRAGMA user_version` and `pragma_*` table-valued functions), `ATTACH`, `VACUUM`, `TRIGGER`, `DROP TABLE`, `ALTER`, and stacked queries are rejected (`PREMIER_E506`).
- Any access to `_premier_*`, `__cf_*`, or `sqlite_*` tables (even quoted or schema-qualified) is rejected (`PREMIER_E303`).

### WebCrypto `SealedRef` & Signed RPC
- `sealRef` / `verifySealedRef` (`Tag 40964`) authenticate values with constant-time `HMAC-SHA256`, dual-`kid` rotation, and canonical CBOR AAD bound to `(tenantId, workflowId, executionId, stepSeq, purpose, expiresAtMs)`.
- `signRpcRequest` / `verifyRpcRequest` enforce `±60s` replay windows, cross-cell binding (`cellId`), and SQLite nonce deduplication.
