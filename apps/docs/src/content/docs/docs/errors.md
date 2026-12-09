---
title: Error Codes
description: Sorted reference for Premier Rust compiler and runtime diagnostics (PREMIER_E101 through PREMIER_E519).
---

Premier fails fast at compile time (and in IDE editors via `premier_lsp`) whenever durable code violates replay-free, determinism, secret-boundary, SQLite, or deploy-evolution invariants. Run `premier-compile --json` for machine-readable diagnostics with spans and quick-fix edits.

## Diagnostic Catalog

| Code | Trigger | Fix |
| :--- | :--- | :--- |
| `PREMIER_E101` | Raw `await` on a non-durable Promise inside `premier.durable`. | Wrap the async call in `await ctx.step("label", () => ...)`. |
| `PREMIER_E202` | Reading or mutating a module-level mutable variable or container inside `premier.durable`. | Pass via input, persist with `ctx.mutate`, or return from `ctx.step`. |
| `PREMIER_E221` | Direct `fetch()` inside a durable body, or runtime mutation of outer durable state caught by the CDE purity guard. | Move network I/O into `ctx.step` and treat outer durable state as immutable inside step closures. |
| `PREMIER_E231` | Mutating an outer durable binding (or local alias, or via `Reflect.set` / `Object.defineProperty`) inside `ctx.step`, `ctx.mutate`, or `ctx.compensate`. | Return the updated value from `ctx.step` and assign it in the durable body. |
| `PREMIER_E240` | Dynamic code construct (`eval`, `new Function`, or `with`) inside `premier.durable`. | Remove dynamic code evaluation from durable functions. |
| `PREMIER_E243` | Non-deterministic global (`Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()`, or local alias) inside `premier.durable`. | Use `ctx.now()` / `ctx.uuid()`, or move inside `ctx.step`. |
| `PREMIER_E301` | A `Secret<T>`, `Wire` handle (`ReadableStream`, socket, RPC stub), closure, or opaque non-`Storable` type crosses a suspension point or returns from `ctx.step`. | Hold `SecretRef` (`ctx.secret("KEY")`) across checkpoints and call `.reveal()` strictly inside `ctx.step`. |
| `PREMIER_E303` | Embedded repository SQL query violates tenant-scoping rules. | Include the required `tenant_id` predicate in the query. |
| `PREMIER_E402` | `types.lock` Class B state shape change missing a `premier.upgrade` forward lens. | Register a pure `premier.upgrade` lens converting old state to new state. |
| `PREMIER_E403` | Unacknowledged `types.lock` Class C breaking CFG or suspension-label change. | Preserve suspension labels or explicitly pin the Class C version bump. |
| `PREMIER_E506` | Forbidden SQLite syntax, stacked queries, `PRAGMA`, `pragma_*` TVFs, `ATTACH`, `VACUUM`, triggers, or access to `_premier_*` / `__cf_*` / `sqlite_*`. | Use only allowlisted DML/DDL (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `CREATE INDEX`, `DROP INDEX`) on user tables. |
| `PREMIER_E519` | Per-Cell Tier-1 vector scan budget exceeded (`chunks x dims > 20,000,000`). | Route the tenant's vector index to Tier-2 Cloudflare Vectorize. |

## Compiler IR Verification

Before code emission, `premier_lower` runs `verify_ir(&CfgFunction)` to verify every jump target, laminar exception range, and `replayPlanHash` consistency, preventing malformed state machines from ever reaching production.
