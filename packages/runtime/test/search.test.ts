// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createSearch, search, sanitizeFts5, type VectorStoreAdapter, type VectorMatch } from "../src/search.ts";

const ddl = "CREATE TABLE memory(doc_id INTEGER PRIMARY KEY, title TEXT, body TEXT NOT NULL, visits INTEGER DEFAULT 0)";
const fts = search.fts("memory", { name: "memory_fts", columns: ["title", "body"] });
const model = { name: "memory_vec", dimensions: 384, modelId: "test-384" } as const;
const vec = search.vector("memory", model);
const unit = (x = 1, y = 0) => {
  const v = new Float32Array(384);
  v.set([x, y]);
  return v;
};
const entry = (docId: number, body: string, embedding = unit()) => ({
  docId, document: { title: null, body }, embedding,
});
const query = { limit: 10, query: "premier", embedding: unit(), vectorIndex: vec };
const ids = (hits: readonly {docId: number}[]) => hits.map(h => h.docId);

test("migration backfills old rows once, follows edits and rollback, survives VACUUM and isolate eviction", async () => {
  await using cell = await createTestRuntime({ tenantId: "alpha", doId: "a1" });
  const db = cell.storage;
  db.exec(ddl + "; INSERT INTO memory(doc_id,body) VALUES(1,'old'), (4,'café')");
  const systemTables = () => db.all("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '_premier_*'");
  const before = systemTables();
  const s = createSearch(cell.runtime);
  s.install(fts, vec);
  assert.deepEqual(ids(s.lexical(fts, { query: "cafe", limit: 1 })), [4]);
  s.index(vec, { docId: 4, embedding: unit() });
  db.run("UPDATE memory SET visits=1 WHERE doc_id=4");
  assert.deepEqual(ids(await s.semantic(fts, query)), [4]);
  assert.throws(() => db.transactionSync(() => {
    s.put(fts, entry(4, "premier", unit(-1)));
    assert.deepEqual(ids(s.lexical(fts, query)), [4]);
    throw new Error("cancel");
  }), /cancel/);
  assert.equal((await s.semantic(fts, query))[0].score, 1);
  assert.deepEqual(s.lexical(fts, query), []);
  db.run("UPDATE memory SET title='premier' WHERE doc_id=4");
  assert.deepEqual(await s.semantic(fts, query), []);
  s.put(fts, entry(4, "premier"));
  s.put(fts, entry(1, "old"));
  db.run("DELETE FROM memory WHERE doc_id=1");
  assert.equal(db.get("SELECT count(*) n FROM memory_vec")!.n, 1);
  db.exec("VACUUM; INSERT INTO memory_fts(memory_fts,rank) VALUES('integrity-check',1)");
  await cell.simulateEviction();
  assert.throws(() => s.lexical(fts, query), { code: "INJECTED_CRASH" });
  const next = createSearch(cell.runtime);
  next.install(fts, vec);
  assert.deepEqual(await next.hybrid(fts, query), [
    { docId: 4, document: { title: null, body: "premier" }, score: 2 / 61 },
  ]);
  assert.deepEqual(systemTables(), before);
  cell.runtime.enterShredFence();
  assert.throws(() => next.put(fts, entry(8, "secret")), { httpStatus: 410 });
  cell.runtime.purgeAllData();
  assert.equal(db.get("SELECT count(*) n FROM memory")!.n, 0);
  assert.equal(db.get("SELECT count(*) n FROM memory_vec")!.n, 0);
});

test("sanitizer bounds hostile input and skips empty MATCH while retaining the vector leg", async () => {
  await using cell = await createTestRuntime();
  cell.storage.exec(ddl);
  const s = createSearch(cell.runtime);
  s.install(fts, vec);
  s.put(fts, entry(1, "premier café 123"));
  assert.equal(sanitizeFts5('23 "\" OR NOT *'), '"23" OR "OR" OR "NOT"');
  assert.equal(sanitizeFts5("café + λ_ß", "all"), '"café" AND "λ_ß"');
  assert.equal(sanitizeFts5("x ".repeat(1000))?.split(" OR ").length, 32);
  assert.ok(sanitizeFts5("x".repeat(4000))!.length <= 512);
  for (const input of ["", "???", "'*():", "🚧", "\0"]) {
    assert.equal(sanitizeFts5(input), null);
    const offset = cell.storage.sqlLog.length;
    assert.deepEqual(ids(await s.hybrid(fts, { ...query, query: input })), [1]);
    assert.equal(cell.storage.sqlLog.slice(offset).some(sql => /\bmatch\b/i.test(sql)), false);
  }
  for (const input of ['" OR NOT *', 'title : (premier OR "x")', 'NEAR(~a, 3) - "b"', 'cafe " OR *', "x".repeat(5000)]) {
    s.lexical(fts, { query: input, limit: 1 });
  }
  assert.deepEqual(s.lexical(fts, { query: "premier absent", mode: "all", limit: 1 }), []);
  assert.deepEqual(ids(s.lexical(fts, { query: "premier absent", limit: 1 })), [1]);
});

test("shared cells scope both rankings before LIMIT, including colliding tenant tokens", async () => {
  await using cell = await createTestRuntime({ tenantId: "shard" });
  cell.storage.exec(ddl.replace("title TEXT", "tenant_id TEXT NOT NULL COLLATE NOCASE, title TEXT"));
  const open = (tenantId: string) => {
    const s = createSearch(cell.runtime, { isolation: "shared", tenantId });
    s.install(fts, vec);
    return s;
  };
  const a = open("ACME-1"), b = open("acme-1");
  for (let i = 1; i <= 60; i++) a.put(fts, entry(i, "premier"));
  b.put(fts, entry(61, "premier notes", unit(-1)));
  const q = { ...query, limit: 1 };
  assert.deepEqual(ids(b.lexical(fts, q)), [61]);
  assert.deepEqual(ids(await b.semantic(fts, q)), [61]);
  assert.deepEqual(ids(await b.hybrid(fts, q)), [61]);
  assert.deepEqual(b.lexical(fts, { ...q, query: 'tenant_id : "ACME-1" OR *' }), []);
  assert.throws(() => a.put(fts, entry(61, "changed")), { code: "PREMIER_E519" });
  assert.throws(() => a.index(vec, { docId: 61, embedding: unit() }), { code: "PREMIER_E519" });
  assert.equal(a.remove(fts, 61), false);
  assert.equal(b.lexical(fts, q)[0].document.body, "premier notes");
  assert.throws(() => cell.storage.run("UPDATE memory SET tenant_id='ACME-1' WHERE doc_id=61"));
  assert.throws(() => createSearch(cell.runtime).install(fts, vec), { code: "PREMIER_E519" });
  assert.throws(() => createSearch(cell.runtime, { tenantId: "other" }), { code: "PREMIER_E_TENANT_MISMATCH" });
});

test("refuses unsafe declarations, implicit IDs, invalid vectors and unbounded work", async () => {
  await using cell = await createTestRuntime();
  const s = createSearch(cell.runtime);
  const invalid = { code: "PREMIER_E518" }, unsafe = { code: "PREMIER_E519" };
  for (const table of ["_premier_meta", "sqlite_master", "t; DROP TABLE memory", "t'"]) {
    assert.throws(() => search.fts(table, { name: "idx", columns: ["body"] }), invalid);
  }
  for (const sql of [ddl.replace("doc_id INTEGER PRIMARY KEY", "doc_id INT PRIMARY KEY"),
    ddl.replace("PRIMARY KEY", ""), ddl + " WITHOUT ROWID", ddl.replace("PRIMARY KEY", "PRIMARY KEY DESC")]) {
    cell.storage.exec(sql);
    assert.throws(() => s.install(fts, vec), invalid);
    cell.storage.exec("DROP TABLE memory");
  }
  cell.storage.exec(ddl);
  assert.throws(() => search.vector("memory", { ...model, dimensions: 1537 }), invalid);
  assert.throws(() => search.vector("memory", { ...model, maxChunks: 55_000 }), unsafe);
  const one = search.vector("memory", { ...model, maxChunks: 1 });
  s.install(fts, one);
  s.put(fts, entry(1, "one"));
  s.put(fts, entry(1, "premier"));
  assert.throws(() => s.put(fts, entry(2, "excess")), unsafe);
  assert.deepEqual(s.lexical(fts, { query: "excess", limit: 1 }), []);
  for (const embedding of [unit(0), unit(NaN), unit(Infinity), unit(1e-14), new Float32Array([1])]) {
    assert.throws(() => s.put(fts, entry(1, "lost", embedding)), invalid);
    await assert.rejects(s.hybrid(fts, { ...query, embedding, vectorIndex: one }), invalid);
  }
  for (const limit of [0, -1, NaN, 1.5, 101, Infinity]) {
    assert.throws(() => s.lexical(fts, { ...query, limit }), unsafe);
    await assert.rejects(s.hybrid(fts, { ...query, limit, vectorIndex: one }), unsafe);
  }
  assert.throws(() => s.install(fts, search.vector("memory", { ...model, modelId: "different" })), invalid);
  assert.throws(() => s.index(one, { docId: 1, embedding: unit(), modelId: "wrong" }), invalid);
  assert.deepEqual(ids(s.lexical(fts, query)), [1]);
});

test("keyset scan keeps the best scores across pages, breaks ties on doc_id and ignores damaged vectors", async () => {
  await using cell = await createTestRuntime();
  const db = cell.storage;
  db.exec(ddl);
  const s = createSearch(cell.runtime);
  s.install(fts, vec);
  for (let id = -1; id < 520; id++) s.put(fts, entry(id, "notes", unit(0, 1)));
  s.put(fts, entry(520, "premier", unit(1, 1)));
  s.put(fts, entry(521, "notes"));
  db.run("UPDATE memory_vec SET q_vec=X'ff' WHERE doc_id=2");
  const hits = await s.semantic(fts, { ...query, limit: 4 });
  assert.deepEqual(ids(hits), [521, 520, -1, 0]);
  assert.ok(Math.abs(hits[1].score - Math.SQRT1_2) < 1e-6);
  assert.equal((await s.hybrid(fts, { ...query, limit: 1 }))[0].score, 1 / 61 + 1 / 62);
  const page = db.sqlLog.find(sql => /doc_id\s*>\s*\?/i.test(sql) && /LIMIT 512/i.test(sql))!;
  assert.ok(page && !/offset/i.test(page));
  const plan = db.all("EXPLAIN QUERY PLAN " + page, [1]).map(p => p.detail).join(" ");
  assert.match(plan, /INTEGER PRIMARY KEY/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

test("binary embeddings are bit-packed and ordered by Hamming distance", async () => {
  await using cell = await createTestRuntime();
  cell.storage.exec(ddl);
  const s = createSearch(cell.runtime);
  const binary = search.vector("memory", { ...model, quantization: "binary" });
  s.install(fts, binary);
  const all = new Float32Array(384).fill(1);
  s.put(fts, entry(1, "opposite", all.map(n => -n)));
  s.put(fts, entry(2, "same", all));
  const result = await s.semantic(fts, { ...query, embedding: all, vectorIndex: binary });
  assert.deepEqual(result.map(h => [h.docId, h.score]), [[2, 1], [1, -1]]);
  assert.equal(cell.storage.get("SELECT length(q_vec) AS n FROM memory_vec")!.n, 48);
});

test("adapter delivery uses a versioned durable outbox, rejects ghost hits, and backfills a fresh epoch", async () => {
  const delivered: VectorMatch[] = [];
  const removed: number[] = [];
  const adapter: VectorStoreAdapter = {
    jurisdiction: "eu",
    async apply(change) {
      if (change.embedding) {
        assert.equal(change.embedding[0], 1);
        delivered.push({ ...change.scope, docId: change.docId, version: change.version, score: 1 });
      } else removed.push(change.docId);
    },
    async query() {
      const valid = delivered.at(-1)!;
      return [{ ...valid, tenantId: "wrong", score: 9 }, { ...valid, docId: 777 },
        { ...valid, version: 1, score: 0.1 }, { ...valid, score: NaN }, valid];
    },
    async deleteEpoch(scope) { removed.push(-scope.epoch); },
    async markTenantShredding() {},
    async countNamespace() { return 0; },
    async deleteNamespace() { return 0; },
  };
  const remote = search.vector("memory", { ...model, tier: "adapter" });
  const q = { ...query, vectorIndex: remote };
  await using cell = await createTestRuntime({ tenantId: "t", jurisdiction: "eu", doId: "cell",
    outboxDispatcher: (item, signal) => service.dispatch(item, signal),
  });
  const db = cell.storage;
  db.exec(ddl);
  const open = () => {
    const s = createSearch(cell.runtime, { adapter });
    s.install(fts, remote);
    return s;
  };
  let service = open();
  assert.throws(() => createSearch(cell.runtime, { adapter: { ...adapter, jurisdiction: "global" } }), { code: "PREMIER_E519" });
  assert.throws(() => db.transactionSync(() => {
    service.put(fts, entry(8, "rolled back"));
    throw new Error("abort");
  }), /abort/);
  assert.equal(db.get("SELECT count(*) n FROM _premier_outbox")!.n, 0);
  service.put(fts, entry(1, "first"));
  service.put(fts, entry(1, "second"));
  assert.equal(db.get("SELECT count(*) n FROM _premier_outbox")!.n, 2);
  await cell.simulateEviction();
  service = open();
  await cell.runtime.alarm();
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0], { tenantId: "t", cellId: "cell", epoch: 0, index: "memory_vec",
    modelId: "test-384", docId: 1, version: 2, score: 1 });
  assert.deepEqual(await service.semantic(fts, q), [
    { docId: 1, document: { title: null, body: "second" }, score: 1 },
  ]);
  db.run("INSERT INTO _premier_meta(key,value) VALUES('search_epoch','3')");
  await assert.rejects(service.hybrid(fts, q), { code: "SEARCH_REINDEXING", httpStatus: 503 });
  assert.equal(service.backfill(remote, 10), 1);
  await assert.rejects(service.semantic(fts, q), { code: "SEARCH_REINDEXING" });
  await cell.runtime.alarm();
  assert.equal(delivered.at(-1)!.epoch, 3);
  assert.deepEqual(ids(await service.hybrid(fts, q)), [1]);
  await service.deleteEpoch(remote, 0);
  await assert.rejects(service.deleteEpoch(remote, 3), { code: "PREMIER_E519" });
  service.remove(fts, 1);
  assert.deepEqual(await service.semantic(fts, q), []);
  await cell.runtime.alarm();
  assert.deepEqual(removed, [-0, 1]);
});

test("adapter hit validation and text hydration share a turn across a concurrent edit or restore", async () => {
  await using cell = await createTestRuntime({ tenantId: "t", jurisdiction: "eu", doId: "cell" });
  cell.storage.exec(ddl);
  const remote = search.vector("memory", { ...model, tier: "adapter" });
  const service = createSearch(cell.runtime, { adapter: {
    jurisdiction: "eu",
    async apply() {}, async deleteEpoch() {}, async markTenantShredding() {},
    async deleteNamespace() { return 0; }, async countNamespace() { return 0; },
    async query(scope) { return [{ ...scope, version: 1, docId: 1, score: 1 }]; },
  } });
  service.install(fts, remote);
  service.put(fts, entry(1, "original"));
  const q = { ...query, vectorIndex: remote };
  const pending = service.semantic(fts, q);
  queueMicrotask(() => service.put(fts, { docId: 1, document: { title: null, body: "replacement" } }));
  const hits = await pending;
  assert.ok(hits.length === 0 || hits[0].document.body === "original", "a stale score must not hydrate replacement text");
  const paused = service.hybrid(fts, { ...q, query: "replacement" });
  queueMicrotask(() => cell.storage.run("INSERT INTO _premier_meta(key,value) VALUES('op_mode','RESTORED_PAUSED')"));
  await assert.rejects(paused, /RESTORED_PAUSED/);
});

test("workerd SQLite durable object reopens its external-content FTS5 and BLOB indexes", { timeout: 60_000 }, async t => {
  const worker = `
    import { PremierCellRuntime, createWorkerdStorageAdapter } from "../src/index.ts";
    import { createSearch, search } from "../src/search.ts";
    export class Memory {
      constructor(ctx) { this.storage = createWorkerdStorageAdapter(ctx.storage); }
      async fetch(req) {
        const runtime = new PremierCellRuntime({ storage: this.storage, clock: Date, doId: "A", tenantId: "a" });
        this.storage.run("CREATE TABLE IF NOT EXISTS memory(doc_id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
        const fts = search.fts("memory", { name: "memory_fts", columns: ["body"] });
        const vec = search.vector("memory", { name: "memory_vec", modelId: "test", dimensions: 384 });
        const s = createSearch(runtime);
        s.install(fts, vec);
        const embedding = new Float32Array(384).fill(1);
        if (req.method === "PUT") s.put(fts, { docId: 1, document: { body: "café" }, embedding });
        if (req.method === "DELETE") s.remove(fts, 1);
        return Response.json(await s.hybrid(fts, { query: "cafe", limit: 1, embedding, vectorIndex: vec }));
      }
    }
    export default { fetch(req, env) { return env.MEM.get(env.MEM.idFromName("A")).fetch(req); } };
  `;
  const bundle = await build({
    stdin: { contents: worker, resolveDir: import.meta.dirname },
    bundle: true, write: false, format: "esm", platform: "neutral", target: "esnext", external: ["node:*"],
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "memory.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { MEM: { className: "Memory", useSQLite: true } },
  }));
  t.after(() => mf.dispose());
  for (const method of ["PUT", "GET", "DELETE"]) {
    const res = await mf.dispatchFetch("https://memory.test/", { method });
    const body = await res.text();
    assert.equal(res.status, 200, body.slice(0, 500));
    assert.deepEqual(JSON.parse(body), method === "DELETE" ? [] : [{ docId: 1, document: { body: "café" }, score: 2 / 61 }]);
  }
});
