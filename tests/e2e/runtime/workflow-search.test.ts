// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./helpers.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { createSearch, search, workflowSearch } from "../../../packages/runtime/src/search.ts";

test("workflow search pins results across eviction, uses only registered indexes and reopens on cold start", async t => {
  const { Flow } = await load(`export const Flow = premier.durable({ name: "notes" }, async (ctx, input) => {
    const first = await ctx.search("initial", { index: input.index, query: "billing", limit: 2 });
    await ctx.waitEvent("refresh");
    const last = await ctx.search("current", { index: input.index, query: "billing", limit: 2 });
    return [first[0].document.body, last[0].document.body];
  });`);
  const notes = search.fts("notes", { name: "notes_fts", columns: ["body"] });
  const rt = await createTestRuntime({ tenantId: "store", workflowSearch: workflowSearch({ billing: { text: notes } }) });
  t.after(() => rt.close());
  rt.storage.exec("CREATE TABLE notes (doc_id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const s = createSearch(rt.runtime);
  s.install(notes);
  s.put(notes, { docId: 1, document: { body: "Billing March" } });
  const run = await rt.start(Flow, { index: "billing" });
  s.put(notes, { docId: 1, document: { body: "Billing April" } });
  await rt.simulateEviction(run);
  await rt.deliverEvent(run, "refresh", {});
  assert.deepEqual(await run.result(), ["Billing March", "Billing April"]);
  const denied = await rt.start(Flow, { index: "constructor" });
  await assert.rejects(denied.result(), /index|PREMIER_E518/i);
});

test("hybrid search validates embeddings and never accepts an unbounded query", async t => {
  const { Flow } = await load(`export const Flow = premier.durable({ name: "hybrid" }, async (ctx, input) => {
    return await ctx.search("notes", {
      index: "memory", query: input.q, embedding: input.embedding, modelId: "faq", limit: input.n,
    });
  });`);
  const text = search.fts("memory", { name: "memory_fts", columns: ["body"] });
  const vector = search.vector("memory", { name: "memory_vec", modelId: "faq", dimensions: 384 });
  const rt = await createTestRuntime({ tenantId: "one", workflowSearch: workflowSearch({ memory: { text, vector } }) });
  t.after(() => rt.close());
  rt.storage.exec("CREATE TABLE memory(doc_id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const s = createSearch(rt.runtime);
  s.install(text, vector);
  const embedding = new Float32Array(384);
  embedding[0] = 1;
  s.put(text, { docId: 14, document: { body: "Renewal" }, embedding });
  const found = await rt.start(Flow, { q: "Renewal", embedding: Array.from(embedding), n: 1 });
  assert.equal((await found.result() as {docId: number}[])[0].docId, 14);
  const invalid = await rt.start(Flow, { q: "Renewal", embedding: Array.from(embedding), n: 9999 });
  await assert.rejects(invalid.result(), /limit|PREMIER_E519/i);
});
