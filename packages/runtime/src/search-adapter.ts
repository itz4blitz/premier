// SPDX-License-Identifier: MIT OR Apache-2.0
import type { PremierCellRuntime } from "./index.ts";
import type { OutboxRecord } from "./flow-control.ts";
import type { Tier2SearchPurgeTarget } from "./dr.ts";
import type { Jurisdiction } from "./spillover.ts";
import { invalid, unsafe, type VectorIndex } from "./search-schema.ts";
import { order, unpack, type Rank } from "./search-vector.ts";

export interface VectorScope {
  readonly tenantId: string;
  readonly cellId: string;
  readonly index: string;
  readonly modelId: string;
  readonly epoch: number;
}

export interface VectorMatch extends VectorScope, Rank {
  readonly version: number;
}

export interface VectorChange {
  readonly scope: VectorScope;
  readonly docId: number;
  readonly version: number;
  /** null is a versioned tombstone. */
  readonly embedding: Float32Array | null;
}

/**
 * Providers must filter on every scope field, conditionally apply only newer versions
 * (including deletes), and durably reject writes after a namespace or epoch is fenced.
 */
export interface VectorStoreAdapter extends Tier2SearchPurgeTarget {
  readonly jurisdiction: Jurisdiction;
  apply(change: VectorChange, signal?: AbortSignal): Promise<void>;
  query(scope: VectorScope, unit: Float32Array, limit: number): Promise<readonly VectorMatch[]>;
  deleteEpoch(scope: VectorScope): Promise<void>;
  markTenantShredding(tenantId: string): Promise<void> | void;
}

interface Progress {
  epoch: number;
  after: number | null;
  state: "scanning" | "draining" | "active";
}

function reindexing(): never {
  throw Object.assign(new Error("SEARCH_REINDEXING: external index is rebuilding"), {
    code: "SEARCH_REINDEXING", httpStatus: 503, retryable: true,
  });
}

export function connectAdapter(runtime: PremierCellRuntime, adapter: VectorStoreAdapter, tenantId: string, shared: boolean) {
  const db = runtime.storage;
  const filter = shared ? "tenant_id=? AND " : "";
  const params = shared ? [tenantId] : [];
  const indexes = new Map<string, VectorIndex>();

  function guard() {
    runtime.assertOperational();
    if (adapter.jurisdiction !== runtime.jurisdiction) unsafe("Search adapter jurisdiction mismatch");
  }
  guard();

  function scope(vec: VectorIndex, epoch = runtime.searchEpoch): VectorScope {
    return Object.freeze({ tenantId, cellId: runtime.doId, index: vec.name, modelId: vec.modelId, epoch });
  }
  const target = (s: VectorScope) => "premier.search:" + JSON.stringify([s.tenantId, s.cellId, s.index, s.epoch]);
  const progressKey = (vec: VectorIndex) => "search.backfill:" + JSON.stringify([tenantId, vec.name]);
  function progress(vec: VectorIndex): Progress | undefined {
    const row = db.get("SELECT value FROM _premier_meta WHERE key=?", [progressKey(vec)]);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  function save(vec: VectorIndex, p: Progress) {
    db.run("INSERT INTO _premier_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [progressKey(vec), JSON.stringify(p)]);
  }
  function enqueue(vec: VectorIndex, docId: number, version: number, deleted: boolean) {
    guard();
    const s = scope(vec);
    const targetRef = target(s);
    runtime.outbox.enqueueInTx(runtime.doId, {
      targetKind: "event", targetRef,
      idempotencyKey: `${targetRef}:${docId}:${version}`,
      // Store only coordinates. Resolve the vector from durable state at delivery.
      payload: { index: vec.name, epoch: s.epoch, version, docId, deleted },
    });
  }
  function rowFor(vec: VectorIndex, id: number) {
    return db.get(`SELECT q_vec,inv_q_norm,doc_version FROM "${vec.name}" WHERE ${filter}doc_id=?`, [...params, id]);
  }
  return {
    install(vec: VectorIndex) {
      guard();
      if (!progress(vec)) save(vec, { epoch: runtime.searchEpoch, after: null, state: "active" });
      indexes.set(vec.name, vec);
    },
    allocate(vec: VectorIndex) {
      // A per-index sequence survives delete/recreate. The restore epoch fences a rewound sequence.
      const key = "search.sequence:" + vec.name;
      const version = Number(db.get("SELECT value FROM _premier_meta WHERE key=?", [key])?.value ?? 0) + 1;
      if (!Number.isSafeInteger(version) || version < 1) invalid("Invalid search version");
      db.run("INSERT INTO _premier_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [key, String(version)]);
      return version;
    },
    enqueue,
    async dispatch(item: OutboxRecord, signal?: AbortSignal) {
      guard();
      const data = item.payload as { index: string; epoch: number; docId: number; version: number; deleted: boolean };
      const vec = indexes.get(data?.index);
      if (!vec || item.targetKind !== "event" || !Number.isSafeInteger(data.epoch) || data.epoch < 0 ||
          !Number.isSafeInteger(data.docId) || !Number.isSafeInteger(data.version) || data.version < 1 ||
          typeof data.deleted !== "boolean" || item.targetRef !== target(scope(vec, data.epoch)) ||
          item.idempotencyKey !== `${item.targetRef}:${data.docId}:${data.version}`) unsafe("Invalid vector delivery");
      if (data.epoch !== runtime.searchEpoch) return;
      const row = rowFor(vec, data.docId);
      if (data.deleted ? !!row : row?.doc_version !== data.version) return;
      await adapter.apply({
        scope: scope(vec), docId: data.docId, version: data.version, embedding: row ? unpack(vec, row) : null,
      }, signal);
    },
    backfill(vec: VectorIndex, limit: number): number {
      guard();
      const epoch = runtime.searchEpoch;
      const count = db.transactionSync(() => {
        let p = progress(vec);
        if (!p || p.epoch !== epoch) p = { epoch, after: null, state: "scanning" };
        if (p.state !== "scanning") return 0;
        const rows = db.all(`SELECT doc_id,doc_version FROM "${vec.name}" WHERE ${filter}doc_id > ? ORDER BY doc_id LIMIT ?`,
          [...params, p.after ?? -Infinity, limit + 1]);
        for (const row of rows.slice(0, limit)) {
          p.after = Number(row.doc_id);
          enqueue(vec, p.after, Number(row.doc_version), false);
        }
        if (rows.length <= limit) p.state = "draining";
        save(vec, p);
        return Math.min(rows.length, limit);
      });
      runtime.syncAlarm();
      return count;
    },
    async prepareQuery(vec: VectorIndex, unit: Float32Array, limit: number) {
      guard();
      const s = scope(vec);
      const p = progress(vec);
      if (!p || p.epoch !== s.epoch || p.state === "scanning") reindexing();
      if (p.state === "draining") {
        if (db.get("SELECT 1 FROM _premier_outbox WHERE target_ref=? LIMIT 1", [target(s)])) reindexing();
        save(vec, { ...p, state: "active" });
      }
      const hits = await adapter.query(s, unit, limit);
      // Resolve versions in the caller's synchronous hydration turn. Returning checked IDs
      // across an await would let an edit or restore substitute content under a stale score.
      return () => {
        guard();
        if (runtime.searchEpoch !== s.epoch) reindexing();
        const matches = new Map<number, Rank>();
        for (const hit of hits.slice(0, limit)) {
          if (hit.tenantId !== s.tenantId || hit.cellId !== s.cellId || hit.index !== s.index || hit.epoch !== s.epoch ||
              hit.modelId !== s.modelId || !Number.isSafeInteger(hit.docId) || !Number.isFinite(hit.score) ||
              !Number.isSafeInteger(hit.version) || matches.has(hit.docId)) continue;
          const local = db.get(`SELECT doc_version FROM "${vec.name}" WHERE ${filter}doc_id=?`, [...params, hit.docId]);
          if (local?.doc_version === hit.version) matches.set(hit.docId, { docId: hit.docId, score: hit.score });
        }
        return [...matches.values()].sort(order);
      };
    },
    async deleteEpoch(vec: VectorIndex, epoch: number) {
      guard();
      if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch >= runtime.searchEpoch) unsafe("Only retired epochs can be deleted");
      await adapter.deleteEpoch(scope(vec, epoch));
    },
  };
}
