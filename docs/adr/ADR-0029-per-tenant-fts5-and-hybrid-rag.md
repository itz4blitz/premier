# ADR-0029: Per-Tenant Full-Text Search (`FTS5`), Hybrid Vector Retrieval & Co-Transactional Agent Memory (`premier.search`)

> **Implementation in 0.1.3.** The host module installs FTS5 triggers and quantized vectors, combines rankings and filters tenants before limiting results. The compiler lowers [`ctx.search(label, request)`](../../tests/e2e/runtime/workflow-search.test.ts) to a recorded step on a registered local index. The [compiler checks](../../tests/e2e/compiler/search.test.ts) use the migration catalog and TypeScript bindings to diagnose raw repository `MATCH`, invalid literal index definitions, missing rowid aliases, incompatible embeddings, unbounded queries and shared searches missing a tenant. Computed options, undiscovered schemas and request-time inputs are checked by the [SQLite runtime](../../packages/runtime/test/search.test.ts). Hosts supply external providers and orchestrate recovery. The public API uses `search` and `createSearch` from `@premierdev/runtime/search` and the workflow form `ctx.search(label, request)`.

- **Status:** Proposed (design)
- **Date:** 2026-12-09
- **Target:** Premier v5.3 (`premier.dev`: MIT/Apache-2.0 Rust + TypeScript compiler/runtime for Cloudflare Workers/DO SQLite & self-hosted `workerd` + `celld`)
- **Depends On:** [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md) (Isolate Memory Lease Table), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md) (`sqlparser 0.64.0` Static SQL Gate), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md) (`@premierdev/ai` Durable Agents)

## 1. Context

Multi-tenant SaaS workloads and durable AI agents on Premier require full-text search, semantic RAG retrieval, and persistent agent memory without mandating external search clusters (Algolia, Meilisearch) or dedicated vector databases. External indices introduce eventual-consistency lag, cross-tenant leakage surface, GDPR deletion drift, and behavioral divergence between Cloudflare Edge and self-hosted `premier serve` (`workerd` + `celld`).

Premier v5.3 enforces strict runtime invariants: **zero `kv_namespaces`**, **zero Cloudflare `queues`**, **zero `PRAGMA user_version`** (schema boots via synchronous `ctx.storage.kv.get("_premier:schema_watermark")`), **zero raw SQL** in durable functions (only typed synchronous `premier.repo` / `premier.search` APIs validated by `sqlparser 0.64.0`, ADR-0017), and strictly **21** core+subsystem `_premier_*` system tables. Search and agent memory must preserve every invariant while staying co-transactional inside each tenant Cell.

## 2. Decision

Introduce **`premier.search`**, a compiler-backed search and retrieval module combining co-transactional SQLite `FTS5`, two-tier quantized vector retrieval, deterministic Hybrid RRF (`k = 60`), and static query-safety enforcement.

### 2.1 Zero System-Schema Bloat & Mandatory Explicit `doc_id INTEGER PRIMARY KEY` (v5.3)

Search indexes are **user-declared, opt-in domain tables/virtual tables** compiled per Cell schema - never added to the 21 `_premier_*` system tables.
- **Explicit `INTEGER PRIMARY KEY` Invariant (`VACUUM`-Safe):** Because SQLite forbids `FOREIGN KEY`s to implicit `rowid` AND `VACUUM` silently renumbers implicit `rowid`s across delete gaps (which would corrupt both `FTS5` `content_rowid` and companion vector tables!), the compiler requires every `premier.search`-indexed table to declare an explicit **`doc_id INTEGER PRIMARY KEY`** (forbidding implicit `rowid` and `WITHOUT ROWID`; compile error if missing).
- **No `INSERT OR REPLACE`:** Already forbidden across Premier (`ADR-0017`), and additionally enforced on FTS5-indexed tables because `INSERT OR REPLACE` does not fire `AFTER DELETE` triggers without `recursive_triggers = ON` (use `INSERT ... ON CONFLICT(doc_id) DO UPDATE SET ...`).

```ts
export const memoryFts = premier.search.fts(agentMemory, {
  name: "agent_memory_fts",
  columns: ["title", "body"],
  tokenizer: "unicode61 remove_diacritics 2",
});

export const memoryVec = premier.search.vector(agentMemory, {
  name: "agent_memory_vec",
  dimensions: 768,            // 384..1536; validated on every write & query
  quantization: "int8",       // "int8" | "binary"
  tier: "local",              // "local" (chunks*dims <= 20M) | "adapter" (>20M / cross-tenant)
});
```

### 2.2 Co-Transactional SQLite `FTS5` & Explicit Column-Scoped Triggers (v5.3)

Cloudflare Durable Object SQLite natively supports `FTS5` virtual tables. For each `premier.search.fts(...)` / `vector(...)` declaration, the Rust compiler emits an external-content `FTS5` table plus synchronous triggers scoped strictly to indexed columns (`AFTER UPDATE OF title, body`) and explicit `AFTER DELETE` vector cleanup (never relying on `PRAGMA foreign_keys = ON` / `ON DELETE CASCADE`!):

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS agent_memory_fts USING fts5(
  title, body, content='agent_memory', content_rowid='doc_id',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS agent_memory_fts_ai AFTER INSERT ON agent_memory BEGIN
  INSERT INTO agent_memory_fts(rowid, title, body) VALUES (new.doc_id, new.title, new.body);
END;
CREATE TRIGGER IF NOT EXISTS agent_memory_fts_ad AFTER DELETE ON agent_memory BEGIN
  INSERT INTO agent_memory_fts(agent_memory_fts, rowid, title, body)
  VALUES ('delete', old.doc_id, old.title, old.body);
  DELETE FROM agent_memory_vec WHERE doc_id = old.doc_id;
END;
CREATE TRIGGER IF NOT EXISTS agent_memory_fts_au AFTER UPDATE OF title, body ON agent_memory BEGIN
  INSERT INTO agent_memory_fts(agent_memory_fts, rowid, title, body)
  VALUES ('delete', old.doc_id, old.title, old.body);
  INSERT INTO agent_memory_fts(rowid, title, body) VALUES (new.doc_id, new.title, new.body);
END;
```

### 2.3 Two-Tier Vector Retrieval (Local Cell + `VectorStoreAdapter`)

| Tier | Capacity & Scope | Storage & Execution | Portability & Residency |
| :--- | :--- | :--- | :--- |
| **Tier 1: Local Cell** | Per-tenant byte budget **`chunks × dims <= 20,000,000`** (e.g., `25k @ 768d` or `12.5k @ 1536d`, `$0` extra infra) | Domain SQLite `BLOB`: **int8 scalar-quantized** (`q_vec` + `inv_q_norm = 1 / ||q||`, strictly bounded cosine `[-1, 1]`, zero redundant `scale`!) or **1-bit binary**. | 100% portable between CF DO SQLite and self-hosted `premier serve`. |
| **Tier 2: External Adapter** | Cross-tenant or `chunks × dims > 20,000,000` | `VectorStoreAdapter` → **Cloudflare Vectorize** (CF Edge) or **pgvector / Qdrant** (`premier serve`), synced via monotonic-versioned `_premier_outbox`. | Mandatory `tenant_id` metadata filter + fail-closed `eu`/`fedramp` jurisdiction gate. |

```sql
-- Single-tenant Cell (or PRIMARY KEY (tenant_id, doc_id) in shared multi-tenant Cells!)
CREATE TABLE IF NOT EXISTS agent_memory_vec (
  doc_id     INTEGER PRIMARY KEY,
  q_vec      BLOB NOT NULL,   -- int8[D] scalar-quantized or packed uint32[D/32] binary vector
  inv_q_norm REAL NOT NULL    -- 1 / ||q||_2 (guarantees exact cosine in [-1, 1] without redundant scale!)
);
```

- **Keyset-Paginated Zero-Copy Scan & Exact Asymmetric Cosine Math (v5.3):**
  - Streams `512`-row pages via **keyset pagination** (`WHERE doc_id > ? ORDER BY doc_id ASC LIMIT 512`: **NEVER `OFFSET`**, which causes $O(N^2)$ `rowsRead` blowup!), reusing zero-copy `Int8Array` views over SQLite `ArrayBuffer`s (`< 1.5 MiB` working set, well inside the `8 MiB/DO` Isolate Memory Lease Table, ADR-0015).
  - Pre-normalizes the query vector once to unit `Float32Array` (`u_unit = u / ||u||`), computes asymmetric `dot(q: Int8Array, u_unit: Float32Array) * inv_q_norm` (preserving query outlier precision while keeping storage 4× smaller!), and enforces exact `q.length === query.length` (`dim`/`model_id` metadata check).
  - **Zero-Vector / `NaN` Heap Poisoning Guard:** Rejects zero-norm (`norm <= 1e-12`) or non-finite vectors at both write and query time (`PREMIER_E518`), and guards the scan loop with `if (!Number.isFinite(score)) continue;` so `NaN` can never corrupt top-K min-heap comparisons.
- **Tier 2 Monotonic Epoch/Version Sync, PITR Rewind & Fenced GDPR Purge:**
  - Every Tier-2 vector is partitioned/tagged by **`(tenant_id, cell_id, search_epoch)`** (where `search_epoch` is a monotonic counter persisted in Control Plane and never rolled back by DO SQLite PITR!) with version guard `(search_epoch, doc_version)`. On `RESTORED_PAUSED → ACTIVE` (`ADR-0025`), the Cell allocates `new_search_epoch`, serves local Tier-1 (or `503 SEARCH_REINDEXING`) while chunked local-to-Tier-2 backfill runs, schedules Control-Plane async `tier2.deleteEpoch(old_search_epoch)`, and always inner-joins Tier-2 `doc_id` hits against local SQLite `agent_memory` (dropping any orphan ghost hit!).
  - **GDPR Art. 17 Tier-2 Purge:** Never relies on the tenant DO's `_premier_outbox` (which `ctx.storage.deleteAll()` wipes!). Control Plane Shred Orchestrator enforces the 4-step fenced purge (`410 Gone` write fence → `do.enterShredFence()` + `deleteAll()` + KEK destroy → durable `tier2.deleteNamespace(tenantId)` verified `count == 0` → `ML-DSA-65` (FIPS 204) erasure receipt, `ADR-0025`). Every `VectorStoreAdapter` call filters by `tenant_id` metadata and **fails closed** on jurisdiction mismatch (`eu` / `fedramp`).

### 2.4 Hybrid BM25 + Vector Reciprocal Rank Fusion (`RRF`, `k = 60`)

`ctx.search.hybrid` runs `FTS5` BM25 and Tier 1/2 vector retrieval (`candidateLimit = min(max(limit * 3, 50), 300)` per leg) and merges 1-based ranks via deterministic Reciprocal Rank Fusion (`score(d) = 1/(k + rank_bm25(d)) + 1/(k + rank_vec(d))`, default `k = 60`, deterministic tie-break **`(rrf_score DESC, doc_id ASC)`**), returning typed `Storable` hits directly into `@premierdev/ai` (ADR-0020):

```ts
const hits = await ctx.search.hybrid(memoryFts, {
  vectorIndex: memoryVec,
  query: userInput,           // auto-sanitized; empty/punctuation-only short-circuits lexical leg to []
  embedding: queryVec,        // Float32Array validated for dim & finite non-zero norm
  limit: 20,                  // statically & dynamically capped at <= 100
  rrfK: 60,
}); // returns StorableSearchHit<AgentMemory>[]
```

### 2.5 Sanitizer Contract, Shared-Cell Tenant Isolation & Compiler Diagnostics (v5.3)

1. **Mandatory `FTS5` Sanitizer (Zero `MATCH ''` Crashes):** Extracts Unicode word tokens (`/\p{L}[\p{L}\p{N}_]*|\p{N}+/gu`), caps to `<= 32` tokens / `<= 512` chars, escapes internal `"` as `""`, wraps each token in `"..."`, and joins with explicit `OR` (or `AND` when `mode: "all"`). **If `tokens.length === 0` (empty or punctuation-only input like `"???"`), skips the SQL `MATCH` query entirely and returns `[]` for the lexical leg** so hybrid search gracefully falls back to vector retrieval without throwing `SQLITE_ERROR`.
2. **Multi-Tenant Shared-Cell Isolation (Zero Starvation/Leak):** Tier 1 defaults to single-tenant Cells (`isolation: "cell"`). In shared multi-tenant Cells, `tenant_id` MUST be an **indexed** FTS5 column with mandatory pre-`LIMIT` filter `tenant_id : "<tenant_token>" AND (<sanitized_query>)` plus defense-in-depth `JOIN ... WHERE m.tenant_id = ?`, and `agent_memory_vec` uses `PRIMARY KEY (tenant_id, doc_id)` paginated by `WHERE tenant_id = ? AND doc_id > ? ORDER BY doc_id ASC LIMIT 512`.
3. **Static Compiler Diagnostics (`sqlparser 0.64.0`, ADR-0017):**
   - **`PREMIER_E518`:** Unsanitized raw `MATCH` string, zero-norm/mismatched-dim vector, or missing explicit `doc_id INTEGER PRIMARY KEY` on an indexed table.
   - **`PREMIER_E519`:** Unbounded `FTS5`/vector query missing `LIMIT <= 100` or `tenant_id` filter, or Tier 1 index exceeding `chunks × dims <= 20,000,000`.

## 3. Consequences & Verification

- **Positive:** Per-tenant BM25 + semantic RAG runs at `$0` extra infra with identical Cloudflare & `premier serve` parity; `VACUUM`-safe `doc_id` + column-scoped triggers guarantee zero index drift; real V8 benchmark of `10,000 × 768-d` int8 asymmetric cosine scan completes in **`< 10 ms` p99** (`< 1.5 MiB` working set).
- **Verification:** Real SQLite 3.50.4 test suite executing `doc_id INTEGER PRIMARY KEY` + triggers + `VACUUM` + `FTS5 integrity-check` + keyset `EXPLAIN QUERY PLAN` (`SEARCH ... USING INTEGER PRIMARY KEY (rowid>?)`, zero temp B-tree) + adversarial empty/punctuation/operator-injection fuzzing; V8 benchmark proving `< 15 ms` p99 and zero `NaN` heap corruption; GDPR `< 60s` wipe audit confirming base system tables remain strictly 21.
