---
title: Error Codes
description: Reference for Premier Rust compiler and runtime diagnostic codes (PREMIER_E101 through PREMIER_E519).
---

Premier fails fast at compile time whenever durable code violates replay-free, determinism, secret-boundary, SQLite, or deploy-evolution invariants. Run `premier-compile --json` to emit machine-readable diagnostics with exact spans and suggested fixes.

## Effect and Control-Flow Diagnostics

| Code | Trigger | How to Fix |
| :--- | :--- | :--- |
| `PREMIER_E101` | Raw `await` on a non-durable Promise inside `premier.durable`. | Wrap the async call inside `await ctx.step("label", () => ...)`. |
| `PREMIER_E202` | Reading or mutating a module-level mutable variable or container inside `premier.durable`. | Pass data via workflow input, `ctx.mutate(...)`, or return it from `ctx.step(...)`. |
| `PREMIER_E221` | Direct `fetch()` inside a durable body, or runtime mutation of outer durable state detected by the purity guard. | Move network I/O into `ctx.step(...)` and treat outer durable variables as immutable inside step closures. |
| `PREMIER_E231` | Mutating an outer durable binding (or a local alias to an outer object/array, or via `Reflect.set` / `Object.defineProperty`) inside `ctx.step`, `ctx.mutate`, or `ctx.compensate`. | Return the updated value from `ctx.step(...)` and assign it in the durable body. |
| `PREMIER_E240` | Dynamic code construct (`eval`, `new Function`, or `with`) inside `premier.durable`. | Remove dynamic code evaluation from durable functions. |
| `PREMIER_E243` | Non-deterministic global (`Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()`, including local aliases) inside `premier.durable`. | Replace with `ctx.now()` or `ctx.uuid()`, or move inside `ctx.step(...)`. |

## Value-Kind, Secret, and Storage Diagnostics

| Code | Trigger | How to Fix |
| :--- | :--- | :--- |
| `PREMIER_E301` | A `Secret<T>`, `Wire` handle (`ReadableStream`, socket, RPC stub), closure, or opaque non-`Storable` type is live across a suspension point or returned from `ctx.step`. | Hold `SecretRef` (`ctx.secret("KEY")`) across checkpoints and call `.reveal()` strictly inside `ctx.step`. For files, pass an `UploadHandle`. |
| `PREMIER_E303` | Embedded repository SQL query violates tenant-scoping or safety rules. | Include the required `tenant_id` predicate or scoped Cell key in the query. |
| `PREMIER_E506` | Forbidden SQLite syntax, stacked statements, `PRAGMA`, `pragma_*` table-valued functions, `ATTACH`, `VACUUM`, triggers, or direct access to `_premier_*` / `__cf_*` / `sqlite_*` tables. | Use only allowlisted DML/DDL (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, `DROP INDEX`) against user tables. |
| `PREMIER_E519` | Per-Cell Tier-1 vector scan budget exceeded (`chunks x dims > 20,000,000`). | Offload the tenant's vector index to Tier-2 Cloudflare Vectorize. |

## Deploy-Evolution (`types.lock`) Diagnostics

| Code | Trigger | How to Fix |
| :--- | :--- | :--- |
| `PREMIER_E402` | Class B state shape change detected against `types.lock` without a `premier.upgrade` forward lens. | Register a pure `premier.upgrade(...)` lens converting the prior checkpoint shape to the new shape. |
| `PREMIER_E403` | Unacknowledged Class C breaking control-flow or suspension-label change against `types.lock`. | Keep labels stable for Class A/B, or explicitly acknowledge the Class C version pin so in-flight executions finish on their signed historical bundle. |
