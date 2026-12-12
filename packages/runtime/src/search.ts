// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0029. Host-side, tenant-bound search over an existing SQLite domain table.
import type { PremierCellRuntime } from "./index.ts";
import type { OutboxDispatcher } from "./flow-control.ts";
import { connectAdapter, type VectorStoreAdapter } from "./search-adapter.ts";
import { installSchema, invalid, sanitizeFts5, unsafe, type FtsIndex, type VectorIndex } from "./search-schema.ts";
import { fuse, normalize, quantize, scan, type Rank } from "./search-vector.ts";

export { search, sanitizeFts5, type FtsIndex, type VectorIndex } from "./search-schema.ts";
export type { VectorScope, VectorStoreAdapter, VectorChange, VectorMatch } from "./search-adapter.ts";

export interface StorableSearchHit<C extends string = string> extends Rank {
  document: Record<C, string | null>;
}

export interface TextQuery {
  query: string;
  mode?: "any" | "all";
  limit: number;
}

export interface Embedding {
  embedding: Float32Array;
  modelId?: string;
}

export interface VectorQuery extends Embedding {
  vectorIndex: VectorIndex;
  limit: number;
}

export type HybridQuery = TextQuery & VectorQuery & { rrfK?: number };

export interface SearchOptions {
  /** Required for shared cells. Resolve this identity during host authentication. */
  tenantId?: string;
  isolation?: "cell" | "shared";
  adapter?: VectorStoreAdapter;
}

export interface TenantSearch {
  /** Install once per isolate after application migrations. Reopening validates the schema. */
  install(fts: FtsIndex, vector?: VectorIndex): void;
  /** Upsert the indexed text and optional embedding together. Omitting an embedding invalidates the old one. */
  put<C extends string>(fts: FtsIndex<C>, input: {
    docId: number; document: Record<NoInfer<C>, string | null>;
    embedding?: Float32Array; modelId?: string;
  }): void;
  /** Attach a vector to an existing document. */
  index(vector: VectorIndex, input: Embedding & { docId: number }): void;
  remove(fts: FtsIndex, docId: number): boolean;
  lexical<C extends string>(fts: FtsIndex<C>, query: TextQuery): StorableSearchHit<C>[];
  semantic<C extends string>(fts: FtsIndex<C>, query: VectorQuery): Promise<StorableSearchHit<C>[]>;
  hybrid<C extends string>(fts: FtsIndex<C>, query: HybridQuery): Promise<StorableSearchHit<C>[]>;
  /** Route events with targetRef prefixed by premier.search: here. */
  dispatch: OutboxDispatcher;
  /** Queue one keyset page of the restored local mirror. Returns the number queued. */
  backfill(vector: VectorIndex, limit?: number): number;
  deleteEpoch(vector: VectorIndex, epoch: number): Promise<void>;
}

function checkedLimit(n: number) {
  if (!Number.isInteger(n) || n < 1 || n > 100) unsafe("Search limit must be an integer in 1..100");
  return n;
}

function checkId(docId: number) {
  if (!Number.isSafeInteger(docId)) invalid("docId must be a safe integer");
}

export function createSearch(runtime: PremierCellRuntime, options: SearchOptions = {}): TenantSearch {
  const { isolation = "cell" } = options;
  const shared = isolation === "shared";
  const tenantId = shared ? options.tenantId : options.tenantId ?? runtime.tenantId;
  if ((!shared && isolation !== "cell") || typeof tenantId !== "string" || !tenantId ||
      tenantId.includes("\0") || tenantId.length > 512 || (shared && !sanitizeFts5(tenantId))) {
    unsafe("Missing or invalid search tenant");
  }
  const db = runtime.storage;
  const tenant = shared ? tenantId : undefined;
  const where = tenant ? "tenant_id COLLATE BINARY=? AND " : "";
  const params = tenant ? [tenant] : [];
  const pairs = new Map<FtsIndex, VectorIndex | undefined>();
  const vectors = new Set<VectorIndex>();
  const remote = options.adapter && connectAdapter(runtime, options.adapter, tenantId, shared);
  function guard() {
    runtime.assertOperational();
    if (!shared) runtime.assertCallerTenant(tenantId!);
  }
  guard();

  function installed(fts: FtsIndex) {
    guard();
    if (!pairs.has(fts)) invalid("Install this search index first");
    return pairs.get(fts);
  }

  function external(vec: VectorIndex) {
    guard();
    if (!remote || !vectors.has(vec) || vec.tier !== "adapter") unsafe("Expected an installed adapter index");
    return remote;
  }

  function exists(table: string, id: number) {
    return !!db.get(`SELECT 1 FROM "${table}" WHERE ${where}doc_id=?`, [...params, id]);
  }

  function writeVector(vec: VectorIndex, docId: number, unit: Float32Array | null) {
    const adapter = vec.tier === "adapter" ? external(vec) : undefined;
    const version = adapter?.allocate(vec) ?? 1;
    if (unit) {
      if (vec.maxChunks < Number.MAX_SAFE_INTEGER && !exists(vec.name, docId)) {
        const count = db.get(`SELECT COUNT(*) AS n FROM "${vec.name}"${tenant ? " WHERE tenant_id=?" : ""}`, params);
        if (Number(count?.n) >= vec.maxChunks) unsafe("Tenant vector capacity exceeded");
      }
      const { bytes, inverse } = quantize(vec, unit);
      const keys = tenant ? "tenant_id,doc_id" : "doc_id";
      db.run(`INSERT INTO "${vec.name}"(${keys},q_vec,inv_q_norm,doc_version) VALUES(${tenant ? "?," : ""}?,?,?,?)
        ON CONFLICT(${keys}) DO UPDATE SET q_vec=excluded.q_vec,inv_q_norm=excluded.inv_q_norm,doc_version=excluded.doc_version`,
        [...params, docId, bytes, inverse, version]);
    }
    adapter?.enqueue(vec, docId, version, !unit);
  }

  function textRanks(fts: FtsIndex, query: TextQuery, limit: number): Rank[] {
    const terms = sanitizeFts5(query.query, query.mode);
    if (!terms) return [];
    const name = `"${fts.name}"`;
    // Exclude the tenant column from user terms. Exact equality remains mandatory
    // because unicode61 folds case and punctuation when matching tenant phrases.
    const match = tenant
      ? `tenant_id : "${tenant.replaceAll('"', '""')}" AND { ${fts.columns.join(" ")} } : (${terms})`
      : terms;
    return db.all(`SELECT m.doc_id,-bm25(${name}${tenant ? ",0" : ""}) AS score FROM ${name}
      JOIN "${fts.table}" AS m ON m.doc_id=${name}.rowid
      WHERE ${name} MATCH ? ${tenant ? "AND m.tenant_id COLLATE BINARY=?" : ""}
      ORDER BY score DESC,m.doc_id ASC LIMIT ?`, [match, ...params, limit])
      .map(row => ({ docId: Number(row.doc_id), score: Number(row.score) }));
  }

  function hydrate<C extends string>(fts: FtsIndex<C>, ranks: Rank[], limit: number): StorableSearchHit<C>[] {
    const rows = new Map<number, Record<C, string | null>>();
    const columns = fts.columns.map(c => `"${c}"`);
    // The workerd bound-parameter cap is 100. Reserve one for a shared tenant.
    const winners = ranks.slice(0, limit);
    for (let offset = 0; offset < winners.length; offset += 99) {
      const ids = winners.slice(offset, offset + 99).map(r => r.docId);
      const page = db.all(`SELECT doc_id,${columns} FROM "${fts.table}" WHERE ${where}doc_id IN (${ids.map(() => "?")})`,
        [...params, ...ids]);
      for (const row of page) {
        const document = {} as Record<C, string | null>;
        for (const c of fts.columns) {
          const value = row[c];
          if (value !== null && typeof value !== "string") invalid("Expected indexed text");
          document[c] = value;
        }
        rows.set(Number(row.doc_id), document);
      }
    }
    const hits: StorableSearchHit<C>[] = [];
    for (const rank of winners) {
      const document = rows.get(rank.docId);
      if (document) hits.push({ ...rank, document });
    }
    return hits;
  }

  async function retrieve<C extends string>(fts: FtsIndex<C>, query: VectorQuery, hybrid?: HybridQuery) {
    const vec = installed(fts);
    if (!vec || vec !== query.vectorIndex) invalid("Wrong vector index");
    const limit = checkedLimit(query.limit);
    const k = hybrid?.rrfK ?? 60;
    if (!Number.isSafeInteger(k) || k < 1) invalid("Expected a positive RRF constant");
    const candidates = hybrid ? Math.min(300, Math.max(limit * 3, 50)) : limit;
    const unit = normalize(vec, query.embedding, query.modelId);
    const collect = vec.tier === "adapter" ? await external(vec).prepareQuery(vec, unit, candidates) : undefined;
    const ranks = collect ? collect() : scan(db, vec, tenant, unit, candidates);
    return hydrate(fts, hybrid ? fuse(textRanks(fts, hybrid, candidates), ranks, k) : ranks, limit);
  }

  return {
    install(fts, vec) {
      guard();
      db.transactionSync(() => {
        installSchema(db, fts, vec, shared);
        if (vec?.tier === "adapter") {
          if (!remote) unsafe("Missing search adapter");
          remote.install(vec);
        }
      });
      pairs.set(fts, vec);
      if (vec) vectors.add(vec);
    },
    put(fts, input) {
      const vec = installed(fts);
      const { docId, document, embedding, modelId } = input;
      checkId(docId);
      if (embedding !== undefined && !vec) invalid("Install a vector index before writing an embedding");
      const unit = vec && embedding !== undefined ? normalize(vec, embedding, modelId) : null;
      const columns = fts.columns.map(c => `"${c}"`);
      const values = fts.columns.map(c => {
        const value = document[c];
        if (value !== null && typeof value !== "string") invalid(`Expected text for ${c}`);
        return value;
      });
      db.transactionSync(() => {
        if (tenant && existsOtherTenant(fts.table, docId)) unsafe("Document ID is unavailable");
        db.run(`INSERT INTO "${fts.table}" (${tenant ? "tenant_id," : ""}doc_id,${columns})
          VALUES(${tenant ? "?," : ""}?,${columns.map(() => "?")})
          ON CONFLICT(doc_id) DO UPDATE SET ${columns.map(c => c + "=excluded." + c)}
          ${tenant ? "WHERE tenant_id COLLATE BINARY=excluded.tenant_id" : ""}`, [...params, docId, ...values]);
        if (vec && (unit || vec.tier === "adapter")) writeVector(vec, docId, unit);
      });
      if (vec?.tier === "adapter") runtime.syncAlarm();
    },
    index(vec, { docId, embedding, modelId }) {
      guard();
      checkId(docId);
      if (!vectors.has(vec)) invalid("Install this vector index first");
      const unit = normalize(vec, embedding, modelId);
      db.transactionSync(() => {
        if (!exists(vec.table, docId)) unsafe("Missing tenant document");
        writeVector(vec, docId, unit);
      });
      if (vec.tier === "adapter") runtime.syncAlarm();
    },
    remove(fts, docId) {
      const vec = installed(fts);
      checkId(docId);
      const removed = db.transactionSync(() => {
        if (!exists(fts.table, docId)) return false;
        db.run(`DELETE FROM "${fts.table}" WHERE ${where}doc_id=?`, [...params, docId]);
        if (vec?.tier === "adapter") writeVector(vec, docId, null);
        return true;
      });
      if (removed && vec?.tier === "adapter") runtime.syncAlarm();
      return removed;
    },
    lexical(fts, query) {
      installed(fts);
      const limit = checkedLimit(query.limit);
      return hydrate(fts, textRanks(fts, query, limit), limit);
    },
    semantic: (fts, query) => retrieve(fts, query),
    hybrid: (fts, query) => retrieve(fts, query, query),
    dispatch(item, signal) {
      if (!remote) unsafe("Missing search adapter");
      return remote.dispatch(item, signal);
    },
    backfill: (vec, limit = 100) => external(vec).backfill(vec, checkedLimit(limit)),
    deleteEpoch: async (vec, epoch) => external(vec).deleteEpoch(vec, epoch),
  };

  function existsOtherTenant(table: string, docId: number) {
    return db.get(`SELECT 1 FROM "${table}" WHERE doc_id=? AND tenant_id COLLATE BINARY<>?`, [docId, tenant]);
  }
}

export type WorkflowSearch = (
  runtime: PremierCellRuntime,
  request: import("@premierdev/core").WorkflowSearchRequest,
) => Promise<StorableSearchHit[]>;

/** Allowlist named read-only search indexes for a tenant-bound workflow cell. */
export function workflowSearch(
  declarations: Readonly<Record<string, { text: FtsIndex; vector?: VectorIndex }>>,
): WorkflowSearch {
  const available = new Map(Object.entries(declarations).map(([name, { text, vector }]) => [name, { text, vector }]));
  const opened = new WeakMap<PremierCellRuntime, TenantSearch>();
  return async (runtime, request) => {
    const index = available.get(request?.index);
    if (!index) invalid("Unknown workflow search index");
    const { text, vector } = index;
    const { query, embedding, modelId, mode } = request;
    const limit = checkedLimit(request.limit);
    if (mode !== undefined && mode !== "all" && mode !== "any") invalid("Invalid search mode");
    if (query !== undefined && typeof query !== "string") invalid("Invalid search text");
    if (embedding === undefined && (query === undefined || modelId !== undefined)) invalid("Expected a search query");
    let service = opened.get(runtime);
    if (!service) {
      service = createSearch(runtime);
      for (const pair of available.values()) service.install(pair.text, pair.vector);
      opened.set(runtime, service);
    }
    if (embedding === undefined) return service.lexical(text, { query: query!, mode, limit });
    if (!vector) invalid("This index does not accept embeddings");
    if (!Array.isArray(embedding) || embedding.length !== vector.dimensions || !embedding.every(Number.isFinite))
      invalid("Expected a finite embedding matching the registered dimensions");
    const options = { embedding: new Float32Array(embedding), vectorIndex: vector, limit, modelId };
    return query === undefined
      ? service.semantic(text, options)
      : service.hybrid(text, { ...options, mode, query });
  };
}
