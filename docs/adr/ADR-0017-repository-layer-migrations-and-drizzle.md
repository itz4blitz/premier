# ADR-0017: Repository Layer, Declarative SQLite Migrations, Drizzle Interop & Static Column Extraction

> **Status: implemented.** Repository layer (`premier.repo` / `defineRepository`, `sql` tagged template, `DomainRollbackError`, `RepoNotFoundError`, `createPremierDrizzleAdapter`), 3-tier `ctx.storage.kv` declarative SQLite app migrations (`premier.migrations.define`, `fromDrizzle`, Migration #12 `_premier_schema_migrations`, `ensureAppSchema`), durable `ctx.query`/`ctx.queryLive`/`ctx.mutate`/`ctx.mutateBatch` with Two-Tier Rollback & pre-transaction `PREMIER_E517` verification, Rust `sqlparser` static analyzer (`crates/premier_analyzer/src/repo_checks.rs`: `PREMIER_E504`–`E515`, `W301`, `E303`), and Wrangler append-only `doMigrations` (`PREMIER_E516` in `packages/cli/src/config.ts`) are implemented and verified end-to-end.

- **Status:** Implemented
- **Date:** 2026-12-09
- **Deciders:** Premier Data & Compiler Architecture
- **Depends On:** [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0010](ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md)

---

## 1. Verified Dec 2026 DO SQLite Platform Reality Checks

1. **`PRAGMA user_version` is NOT supported in Cloudflare DO SQLite** (`workerd` throws a runtime error). Instead, Premier uses Cloudflare DO SQLite's synchronous **`ctx.storage.kv.get/put`** backed by `__cf_kv` in the **exact same SQLite file, same `transactionSync()`, and same PITR snapshot**: giving a true **1-`rowsRead`, 0-`rowsWritten`, 0-`blockConcurrencyWhile`** cold-boot fast path!
2. **Manual SQL transactions (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`) are forbidden via `sql.exec()`**: `ctx.storage.transactionSync(() => ...)` is the sole atomic boundary and MUST be strictly synchronous.
3. **Hard DO SQLite Limits:** Max **100 columns/table**, **100 bound params/query**, **100 KB SQL statement**, **8 MiB row/BLOB**, and JS 53-bit `Number.MAX_SAFE_INTEGER` precision ceiling on 64-bit `INTEGER`.
4. **Verified Crates / Packages:** `sqlparser = "0.64.0"` (`SQLiteDialect`), `drizzle-orm >= 0.44.7` (`drizzle-orm/durable-sqlite`).

---

## 2. Decisions

### 2.1 Strictly Synchronous Repository API (`ctx.sql` & Opt-In Drizzle Interop)

Durable functions and pinned Dynamic Workers NEVER touch `ctx.storage.sql` (`PREMIER_E303`). All shared domain SQLite access flows through typed Repositories attached to `premier.cell`:

- **Durable Invocation:**
  - `ctx.query(label, repo.queries.fn, ...args)`: journaled deterministic read (cached in `_premier_steps` so replay never diverges; opt-in `ctx.queryLive(...)` for explicit live polling).
  - `ctx.mutate(label, repo.mutations.fn, ...args)` / `ctx.mutateBatch(label, ops)`: yields serializable `FrameEffect::MUTATE` / `MUTATE_BATCH` executed synchronously by the Host Cell DO inside Phase 3 `transactionSync()` alongside `_premier_stack_frames`, `_premier_fibers`, and `_premier_steps`.
- **Compile-Time Sync Safety (`SyncValue<T>`):** Every Repository handler return type is constrained to `SyncValue<T> = T extends PromiseLike<unknown> ? never : T`: immediately rejecting `async` handlers AND forgotten `.all()`/`.get()`/`.run()` on Drizzle's thenable query builders!
- **Split Read/Write SQL Surfaces:**
  - `ReadRepoContext` injects immutable host `tenantId` (ADR-0013), `cellId`, deterministic `nowMs`, `ReadOnlySqlClient` (`all`, `one`, `maybeOne`: never exposing raw `SqlStorageCursor`), and opt-in `PremierDrizzleReadDb` (`Pick<..., "select" | "selectDistinct" | "query" | "$with" | "with">`).
  - `WriteRepoContext` upgrades to `SqlClient` (`+ run`, `returningAll`, `returningOne`) and `PremierDrizzleWriteDb = Omit<DrizzleSqliteDODatabase<S>, "transaction" | "$client" | "batch">` (Host DO owns `transactionSync`, preventing nested transactions and `$client` escapes!).

### 2.2 Pure-Rust Static Column Extraction (`premier_lock` + `sqlparser 0.64.0`)

1. **Compile-Time `SchemaCatalog`:** Replay `cell.migrations` in ascending version order via `sqlparser::parser::Parser::parse_sql(&SQLiteDialect {}, ddl)` into `SchemaCatalog` (tracking tables, ordered columns, nullability, PKs, defaults, views, and enforcing `cols.len() <= 100` → `PREMIER_E515`). Cross-check Drizzle `sqliteTable()` definitions against `SchemaCatalog` (`PREMIER_E514` on drift).
2. **Tagged-Template SQL Extraction (`ctx.sql.*`):**
   - Stitch adjacent quasis with positional `?1..?N`, validating `N <= 100` & length `<= 100 KB` (`PREMIER_E515`), single statement only, zero forbidden SQL (`BEGIN`/`COMMIT`/`PRAGMA`/`ATTACH`/`VACUUM`/DDL → `PREMIER_E506`), zero `_premier_*`/`__cf_*` access (`PREMIER_E303`), and zero writes inside `queries` (`PREMIER_E505`).
   - Run a **lexical-scope-aware `sqlparser` column lineage walker** (handling CTEs, table aliases, joins, `SELECT *` / `alias.*` expansion via `SchemaCatalog` with warning `PREMIER_W301`, `INSERT` omitted-column expansion, `ON CONFLICT DO UPDATE` + `excluded.col`, `UPDATE SET` LHS vs RHS, `DELETE` PK + `deleteFromTables`, and `RETURNING`).
   - Verify `tenantBound: true` (default): `SELECT`/`UPDATE`/`DELETE` must carry top-level `AND tenant_id = ?k` bound directly to `ctx.tenantId`, and `INSERT` must bind `tenant_id` to `ctx.tenantId` (`PREMIER_E509` unless table is explicitly in `cellGlobalTables`).
3. **Drizzle Static AST Recognition:** Walks fluent `ctx.db` chains (`.select`, `.from`, `.innerJoin`/`.leftJoin`, `.where`, `.insert().values({...})`, `.onConflictDoUpdate`, `.update().set({...})`, `.delete()`, `.returning()`, `.query.<tbl>.findMany(...)`, plus embedded `sql\`...\``) mapping JS keys via `DrizzleTableMap` to physical `table.col`. Rejects `.transaction()` (`PREMIER_E510`) and `.$client` (`PREMIER_E303`).
4. **Fail-Closed Dynamic SQL (`PREMIER_E507`) & Audited Escape Hatch:** Any non-static SQL or spread `.set({ ...patch })` fails with `PREMIER_E507` unless the method declares an explicit typed `columns: { reads: [...], writes: [...] }` contract (marked `dynamicContract: true` in `types.lock` and verified at test/dev runtime by Premier's SQL auditor → `PREMIER_E511`).

### 2.3 Zero-Waste 3-Tier Schema Migration Engine (`ctx.storage.kv` Watermark)

Replaces broken `PRAGMA user_version` and wasteful per-cold-start `CREATE TABLE IF NOT EXISTS`:
- **Tier 0 (Warm Request):** `this.#schemaReady === true` → **0 `rowsRead`, 0 `rowsWritten`, 0 SQL parses**.
- **Tier 1 (Cold Boot / Hibernation Wake, Already Migrated):** Synchronous `ctx.storage.kv.get<SchemaWatermark>("_premier:schema_watermark")` (`{ sys, app, appChecksum }`) directly inside `constructor()`: **1 `rowsRead`, 0 `rowsWritten`, 0 `blockConcurrencyWhile`!**
- **Tier 2 (Fresh DO or Upgrade):** Enters `blockConcurrencyWhile` → rejects host downgrade (`wm.sys > SYS || wm.app > APP` → `PREMIER_E513`) → inside one `transactionSync`: applies pending `sys` migrations (all 12+ `_premier_*` tables + `_premier_schema_migrations`), verifies historical `appChecksum` immutability (`PREMIER_E512`), applies pending `app` migrations, and atomically writes `ctx.storage.kv.put("_premier:schema_watermark", ...)` inside the **exact same `transactionSync`**! Runs `PRAGMA optimize` ONLY when DDL actually changed.
- **Drizzle Kit Adapter:** `premier.migrations.fromDrizzle(drizzleMigrations)` runs Drizzle migrations through Premier's 0-waste watermark engine instead of Drizzle's per-cold-start `__drizzle_migrations` check.
- **Wrangler `migrations` Auto-Synthesis:** `premier build` generates append-only immutable `new_sqlite_classes` tags in `wrangler.jsonc` from `types.lock` (`PREMIER_E516` on historical rewrite; requires explicit `renamedFrom` for renames and zero active pins for `deleted_classes`).

### 2.4 Co-Transactional `MUTATE` Wire Contract & Two-Tier Rollback Semantics

1. **Pre-Transaction Validation (0 SQL writes):** Verify `(repo, method, expectedSignatureHash)` + Standard Schema args + 8 MiB payload cap + `(execution_id, fiber_id, fencing_token)` (ADR-0014/7E).
2. **Atomic Phase 3 Execution:** Inside `transactionSync`, check `_premier_steps` for `(execution_id, fiber_id, step_seq)` (returning cached outcome on crash-after-commit replay with 0 domain writes!), execute synchronous repo handler (runtime guard rejects sneaky JS thenables → `PREMIER_E504`), commit domain SQL + `_premier_steps` + `_premier_stack_frames` + `_premier_fibers` atomically!
3. **Two-Tier Rollback Error Propagation:**
   - *Intentional `DomainRollbackError` / `SQLITE_CONSTRAINT_*` / `RepoNotFoundError`:* Exception aborts `transactionSync` (rolling back all partial domain SQL!), then Host DO catches it outside and runs a clean tiny second `transactionSync` journaling `{ ok: false, error }` into `_premier_steps` so `try/catch` in the workflow handles it deterministically on replay without re-running the failed mutation.
   - *Transient storage / unexpected JS errors:* Entire `transactionSync` rolls back and is NOT journaled - Premier's retry/backoff retries cleanly.

### 2.5 Repository Diagnostic Codes (`PREMIER_E504`-`E517`, Zero Collision with `E101`-`E404`)
`E504` (async repo method), `E505` (write in `repoQuery`), `E506` (forbidden SQL/DDL/PRAGMA `user_version`), `E507` (un-contracted dynamic SQL), `E508` (unknown/ambiguous table or column), `E509` (missing `ctx.tenantId` predicate), `E510` (nested `db.transaction`), `E511` (runtime dynamic-contract violation), `E512` (migration checksum drift), `E513` (DO schema newer than host), `E514` (Drizzle/SQL schema drift), `E515` (CF DO SQLite 100-col/100-param/100KB limit), `E516` (historical Wrangler tag rewrite), `E517` (runtime signature mismatch), `W301` (`SELECT *` expansion warning).
