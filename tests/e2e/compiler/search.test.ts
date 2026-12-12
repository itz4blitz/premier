// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0029. Invoke the shipped check command, including project imports and
// migration SQL, without executing the host's index setup.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { runCompiler } from "../../../packages/cli/src/index.ts";

const target = resolve(import.meta.dirname, "../../../target");
mkdirSync(target, { recursive: true });
const folder = mkdtempSync(resolve(target, "search-static-"));
test.after(() => rmSync(folder, { recursive: true, force: true }));

interface Diagnostic { code: string; message: string; start: { line: number; col_utf16: number } }
function check(source: string): Diagnostic[] {
  const path = resolve(folder, "source.ts");
  // The CLI checks compilable modules. Host-only snippets need an entrypoint.
  if (!source.includes("premier.durable(")) {
    if (!source.includes('from "@premierdev/core"')) source += '\nimport { premier } from "@premierdev/core";';
    source += '\nexport const noop = premier.durable({ name: "probe" }, async (ctx) => { await ctx.sleep("probe", "1s"); });';
  }
  writeFileSync(path, source);
  const run = runCompiler(["check", path, "--json"]);
  const result = JSON.parse(run.stdout);
  assert.ok(Array.isArray(result.diagnostics), run.stderr);
  return result.diagnostics;
}

const host = 'import { search as idx, createSearch as open } from "@premierdev/runtime/search";\n';
const durable = (options: string) => `
  import { premier } from "@premierdev/core";
  const MAX = 101;
  export const flow = premier.durable({ name: "search-demo" }, async (cell, input) => {
    return await cell.search("find", ${options});
  });`;

function expectError(source: string, code: string, message: RegExp) {
  const diagnostics = check(source);
  const d = diagnostics.find(d => d.code === code && message.test(d.message));
  assert.ok(d, JSON.stringify({ code, diagnostics }));
  assert.ok(d.start.line >= 0 && d.start.col_utf16 >= 0);
}

test("workflow search binds the real context, rejects literal bounds and defers dynamic values", () => {
  for (const limit of ["", ", limit: MAX", ", limit: -1", ", limit: 2.5", ", limit: 0"]) {
    expectError(durable(`{ index: "notes", query: input.text${limit} }`), "PREMIER_E519", /limit/);
  }
  expectError(durable('{ index: "notes", embedding: [3, 1], limit: 1 }'), "PREMIER_E518", /length/);
  expectError(durable(`{ index: "notes", embedding: [${Array(384).fill(0)}], limit: 2 }`), "PREMIER_E518", /nonzero/);
  expectError(durable(`{ index: "notes", embedding: [Infinity,${Array(383).fill(1)}], limit: 2 }`), "PREMIER_E518", /finite/);
  for (const request of [
    '{ index: "notes", query: input.q, limit: 100 }',
    '{ index: "notes", query: input.q, limit: input.n }',
    '{ index: "notes", query: input.q, ...input.bounds }',
    "input.request",
  ]) {
    assert.deepEqual(check(durable(request)), []);
  }
});

test("index definitions verify the migrated rowid alias, renamed TEXT columns and FTS options", () => {
  const migration = (ddl: string) => `import { premier } from "@premierdev/core";
    export const schema = premier.migrations.define([{version: 1, name: "init", sql: "${ddl}"}]);`;
  const fts = 'export const fts = idx.fts("notes", { name: "notes_fts", columns: ["title"] });';
  for (const definition of [
    "CREATE TABLE notes(title TEXT)", "CREATE TABLE notes(doc_id INT PRIMARY KEY,title TEXT)",
    "CREATE TABLE notes(doc_id INTEGER PRIMARY KEY,title TEXT) WITHOUT ROWID",
    "CREATE TABLE notes(doc_id INTEGER,title TEXT,PRIMARY KEY(doc_id,title))",
  ]) {
    expectError(host + migration(definition) + fts, "PREMIER_E518", /doc_id INTEGER PRIMARY KEY/);
  }
  expectError(host + migration("CREATE TABLE notes(doc_id INTEGER PRIMARY KEY,title INTEGER)") + fts, "PREMIER_E518", /TEXT/);
  expectError(host + fts.replace('["title"]', '["title","title"]'), "PREMIER_E518", /unique/);
  assert.deepEqual(check(host + migration("CREATE TABLE notes(doc_id INTEGER,title TEXT,PRIMARY KEY(doc_id))") + fts), []);
  writeFileSync(resolve(folder, "schema.ts"), migration(
    "CREATE TABLE old(id INTEGER PRIMARY KEY,body TEXT); ALTER TABLE old RENAME TO notes; ALTER TABLE notes RENAME COLUMN id TO doc_id; ALTER TABLE notes RENAME COLUMN body TO title",
  ));
  const imported = host + 'import "./schema.ts";';
  assert.deepEqual(check(imported + fts), []);
  expectError(imported + fts.replace('["title"]', '["body"]'), "PREMIER_E518", /TEXT/);
});

test("vector limits, dimensions, models and tenant scope track imported symbols through const bindings", () => {
  const setup = host + `
    const lookup = open(runtime, { isolation: "shared", tenantId: "org" });
    const v = idx.vector("notes", { name: "notes_vec", modelId: "text", dimensions: 384, maxChunks: 52083 });
  `;
  assert.deepEqual(check(setup), []);
  expectError(setup.replace("384", "383"), "PREMIER_E518", /dimensions/);
  expectError(setup.replace("52083", "52084"), "PREMIER_E519", /maxChunks/);
  assert.deepEqual(check(setup.replace("52083", '9999999, tier: "adapter"')), []);
  expectError(setup.replace(', tenantId: "org"', ""), "PREMIER_E519", /tenantId/);
  expectError(setup + 'lookup.lexical(fts, { query: "cat" });', "PREMIER_E519", /limit/);
  expectError(setup + 'lookup.index(v, { docId: 1, embedding: new Float32Array(384) });', "PREMIER_E518", /zero/);
  expectError(setup + `lookup.index(v, { docId: 1, embedding: new Float32Array([${Array(385).fill(1)}]) });`, "PREMIER_E518", /length/);
  expectError(setup + 'lookup.hybrid(fts, { query:"x", limit:1, vectorIndex:v, modelId:"other", embedding:input });', "PREMIER_E518", /model/);
  const namespace = 'import * as runtimeSearch from "@premierdev/runtime/search";';
  expectError(namespace + 'runtimeSearch.search.vector("notes", {name:"vec", modelId:"test", dimensions: 3000});', "PREMIER_E518", /dimensions/);
  assert.deepEqual(check(host + 'function other(idx: any) { idx.vector("notes", { dimensions: 2 }); }'), []);
  assert.deepEqual(check('const cell = { search(...args: unknown[]) {} }; cell.search("x", {limit: 101});'), []);
});

test("repository SQL AST rejects raw MATCH syntax without flagging strings containing MATCH", () => {
  const repo = (where: string) => `
    import { premier, sql } from "@premierdev/core";
    export const notes = premier.repo("notes", {
      queries: {
        find(ctx) { return ctx.sql.all(sql\`SELECT title FROM notes WHERE ${where}\`); }
      }
    });`;
  expectError(repo("title MATCH 'news'"), "PREMIER_E518", /MATCH/);
  assert.ok(!check(repo("title = 'a MATCH b'")).some(d => d.code === "PREMIER_E518"));
});
