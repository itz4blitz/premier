// SPDX-License-Identifier: MIT OR Apache-2.0
// Names are resolved by binding, the purity/Storable/Secret lints see through simple rewrites,
// constant SQL in ctx.mutate callbacks is validated, and `check` reports what `compile` reports.

import test from "node:test";
import assert from "node:assert/strict";
import { runCompiler } from "../../../packages/cli/src/index.ts";
import { assertRefused, assertSameAsNative, compileSource, runCompiled, type Diagnostic } from "./harness.ts";

const handler = (body: string, pre = "") => `${pre}\nexport const W = premier.durable({ name: "w" }, async (ctx, req) => {\n${body}\n});\n`;

async function refusedEach(code: string, cases: Record<string, string>): Promise<Record<string, Diagnostic>> {
  const out: Record<string, Diagnostic> = {};
  for (const [what, src] of Object.entries(cases)) {
    out[what] = await assertRefused(src, code).catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
  }
  return out;
}

// ---- a callback's own bindings ----

test("bindings: a step callback's locals, parameters and catch parameter are its own, whatever the handler calls its variables", async () => {
  const out = await assertSameAsNative(
    handler(`
      const res = await ctx.step("load", () => { const res = { value: 41 }; return res.value + 1; });
      let total = 100;
      const sum = await ctx.step("sum", () => [1, 2, 3].reduce(function (total, n) { return total + n; }, 0));
      const err = "outer-err";
      const msg = await ctx.step("catch", () => { try { throw new Error("inner"); } catch (err) { return err.message; } });
      const id = 7;
      const obj = await ctx.step("shorthand", () => { const id = 9; return { id }; });
      const item = "outer-item";
      const loop = await ctx.step("loop", () => { const seen = []; for (const item of [1, 2]) seen.push(item); return seen; });
      function unused() {}
      return { res, total, sum, err, msg, id, obj, item, loop };`.replace("function unused() {}", "")),
    {},
  );
  assert.deepEqual(out, {
    ok: true,
    value: { res: 42, total: 100, sum: 6, err: "outer-err", msg: "inner", id: 7, obj: { id: 9 }, item: "outer-item", loop: [1, 2] },
    steps: ["load", "sum", "catch", "shorthand", "loop"],
  });
});

test("bindings: callbacks outside steps keep their own names too, and still read the handler's variables", async () => {
  const out = await assertSameAsNative(
    handler(`
      const n = 10;
      const base = await ctx.step("base", () => 1);
      const doubled = req.items.map(function (n) { return n * 2 + base; });
      const named = req.items.map(function base(x) { return typeof base; });
      const nested = req.items.map((x) => { const base = x + n; return base; });
      return { n, base, doubled, named, nested };`),
    { items: [1, 2] },
  );
  assert.deepEqual(out, { ok: true, value: { n: 10, base: 1, doubled: [3, 5], named: ["function", "function"], nested: [11, 12] }, steps: ["base"] });
});

// ---- lints: purity, Storable, Secret ----

test("lints: ambient time and randomness are found through aliases, computed keys and global prefixes", async () => {
  const found = await refusedEach("PREMIER_E243", {
    "object alias": handler(`const M = Math; return M.random();`),
    "computed key": handler(`return Math["random"]();`),
    "template key": handler("return Date[`now`]();"),
    "globalThis prefix": handler(`return globalThis.Math.random();`),
    "self prefix": handler(`return self.Date.now();`),
    "alias of a prefixed global": handler(`const g = globalThis; const D = g.Date; return D.now();`),
    "module-level alias": handler(`return rnd();`, `const rnd = Math.random;`),
    "Date() called as a function": handler(`return Date();`),
    "new on a prefixed Date": handler(`return new globalThis.Date().getTime();`),
  });
  assert.match(found["object alias"].message, /Math\.random/);
  await refusedEach("PREMIER_E221", {
    "globalThis.fetch": handler(`return globalThis.fetch("https://example.com").then(() => 1);`),
    "fetch alias": handler(`const f = fetch; return f("https://example.com").then(() => 1);`),
    "prefixed timer": handler(`globalThis.setTimeout(() => {}, 1); return 1;`),
  });
  await refusedEach("PREMIER_E240", { "prefixed eval": handler(`return globalThis.eval("1");`) });

  // A handler's own binding that merely shares a global's name is not the global.
  const own = await assertSameAsNative(
    handler(`const v = await ctx.step("a", () => 1); const Math = { random: () => 4 }; const Date = { now: () => 5 }; return Math.random() + Date.now() + v;`),
    {},
  );
  assert.deepEqual(own, { ok: true, value: 10, steps: ["a"] });
});

test("lints: a Secret, an exposed secret or another non-Storable value held across a suspension is found however it is bound", async () => {
  const found = await refusedEach("PREMIER_E301", {
    "used in a loop before the sleep": handler(`
      const s = new Secret("sk");
      let n = 0;
      for (const id of req.ids) { n = n + s.expose().length; await ctx.sleep("pause", "1s"); }
      return n;`),
    "exposed, then wrapped in an expression": handler(`const k = "" + new Secret("sk").expose(); await ctx.sleep("w", "1m"); return k.length;`),
    "exposed inside a template": handler("const s = new Secret(\"sk\"); const k = `Bearer ${s.expose()}`; await ctx.sleep(\"w\", \"1m\"); return k.length;"),
    "assigned, not declared": handler(`let s; s = new Secret("sk"); await ctx.sleep("w", "1m"); return s.expose().length;`),
    "inside an object literal": handler(`const o = { s: new Secret("sk") }; await ctx.sleep("w", "1m"); return o.s.expose().length;`),
    "namespaced constructor": handler(`const s = new lib.Secret("sk"); await ctx.sleep("w", "1m"); return s.expose().length;`),
    "closure inside an array": handler(`const fns = [() => 1]; await ctx.sleep("w", "1m"); return fns[0]();`),
    "an inner block reuses the name": handler(`
      const s = new Secret("sk");
      if (req.flag) { const s = 1; req.n = s; }
      await ctx.sleep("w", "1m");
      return s.expose().length;`),
  });
  assert.match(found["an inner block reuses the name"].message, /`s`/);

  // The inner binding of the same name is the storable one here, and the Secret is gone by the sleep.
  const fine = await compileSource(
    handler(`
      const n = await ctx.step("len", ({ secret }) => { const s = new Secret("sk"); return s.expose().length; });
      if (req.flag) { const s = new Secret("sk"); req.n = s.expose().length; }
      const s = 1;
      await ctx.sleep("w", "1m");
      return s + n;`),
  );
  assert.equal(fine.envelope.ok, true, JSON.stringify(fine.envelope.diagnostics));
});

// ---- SQL in ctx.mutate callbacks ----

const mutate = (sqlCall: string) => handler(`await ctx.mutate("m", (storage) => { ${sqlCall}; }); return 1;`);

test("sql: constant SQL passed to the storage of a ctx.mutate callback is validated at compile time", async () => {
  const e506 = await refusedEach("PREMIER_E506", {
    pragma: mutate(`storage.exec("PRAGMA user_version = 42")`),
    attach: mutate(`storage.run("ATTACH DATABASE ':memory:' AS aux")`),
    "two statements": mutate(`storage.run("DELETE FROM refunds; DROP TABLE refunds")`),
    "drop table": mutate(`storage.exec("DROP TABLE refunds")`),
    "pragma table function": mutate(`storage.all("SELECT * FROM pragma_table_list")`),
    "constant template literal": mutate("storage.get(`PRAGMA writable_schema = ON`)"),
    "function expression callback": handler(`await ctx.mutate("m", function (db, args) { db.run("VACUUM"); }, {}); return 1;`),
    "callback declared in the same file": handler(`await ctx.mutate("m", wipe); return 1;`, `function wipe(storage: any) { storage.exec("PRAGMA foreign_keys = OFF"); }`),
    "method of an object in the same file": handler(`await ctx.mutate("m", repo.wipe); return 1;`, `const repo = { wipe(storage: any) { storage.exec("VACUUM"); }, other: (s: any) => s.run("VACUUM") };`),
  });
  assert.match(e506.pragma.message, /PRAGMA/);
  assert.deepEqual(e506.pragma.start, { line: 2, col_utf16: 51 }, "points at the SQL text");
  const e303 = await refusedEach("PREMIER_E303", {
    "write to an internal table": mutate(`storage.run("UPDATE _premier_steps SET status = 'COMPLETED'")`),
    "quoted internal table": mutate(`storage.all('SELECT * FROM main."_PREMIER_executions"')`),
    "sqlite schema": mutate(`storage.all("SELECT name FROM sqlite_master")`),
  });
  assert.match(e303["write to an internal table"].message, /_premier_steps/);
});

test("sql: ordinary statements pass and run; SQL that is not a constant is not checked", async () => {
  const ok = await compileSource(
    handler(
      `
      await ctx.mutate("ddl", (storage) => {
        storage.exec("CREATE TABLE IF NOT EXISTS refunds (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)");
        storage.exec(\`CREATE INDEX IF NOT EXISTS idx_refunds_amount ON refunds(amount)\`);
      });
      await ctx.mutate("write", (storage, r) => {
        storage.run("INSERT OR REPLACE INTO refunds (id, amount) VALUES (?, ?)", [r.id, r.amount]);
        storage.run("INSERT INTO refunds (id, amount) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET amount = excluded.amount", [r.id, r.amount + 1]);
        storage.run("UPDATE refunds SET amount = amount + 1 WHERE id = ?", [r.id]);
        storage.kv.put("premier", "DROP TABLE refunds");
      }, req);
      return await ctx.mutate("read", (storage) => storage.get("SELECT amount FROM refunds WHERE id = ?", ["r1"]));`,
    ),
  );
  assert.equal(ok.envelope.ok, true, JSON.stringify(ok.envelope.diagnostics));
  assert.deepEqual(await runCompiled(ok.mod!.W, { id: "r1", amount: 5 }, { evict: true }), { ok: true, value: { amount: 7 }, steps: [] });

  // Documented gap: only string literals and templates without substitutions are checked.
  for (const dynamic of [
    "storage.exec(req.sql)",
    "storage.exec(`PRAGMA ${req.name}`)",
    `storage.exec("PRAGMA " + req.name)`,
    `const q = "PRAGMA user_version = 1"; storage.exec(q)`,
  ]) {
    const res = await compileSource(mutate(dynamic));
    assert.equal(res.envelope.ok, true, `${dynamic}: ${JSON.stringify(res.envelope.diagnostics)}`);
  }
});

// ---- check reports what compile reports ----

test("check: every diagnostic compile gives, check gives too", async () => {
  const cases: Record<string, string> = {
    E104: `export default premier.durable({ name: "w" }, async (ctx) => 1);`,
    "E104 (no durable)": `export const answer = 42;`,
    E105: handler(`const o = { v: 1 }; o.v ||= await ctx.step("a", () => 2); return o.v;`),
    E106: handler(`function helper() { return 1; } return helper();`),
    E107: `export const W = premier.durable({ name: "w" }, async ({ step }) => { return await step("a", () => 1); });`,
    E301: handler(`const fmt = () => 1; for (const id of req.ids) { req.n = fmt(); await ctx.sleep("p", "1s"); } return 1;`),
    E506: mutate(`storage.exec("PRAGMA user_version = 1")`),
    E243: handler(`return globalThis.Math.random();`),
    clean: handler(`return await ctx.step("a", () => 1);`),
  };
  for (const [what, src] of Object.entries(cases)) {
    const compiled = await compileSource(src);
    const res = runCompiler(["check", compiled.srcPath, "--json"]);
    const check = JSON.parse(res.stdout) as { ok: boolean; diagnostics: Diagnostic[] };
    const codes = (ds: unknown) => (ds as Diagnostic[]).map((d) => d.code).sort();
    assert.deepEqual(codes(check.diagnostics), codes(compiled.envelope.diagnostics), what);
    assert.equal(check.ok, compiled.envelope.ok, what);
    assert.equal(res.exitCode, compiled.exitCode, what);
    if (what !== "clean") assert.equal(check.ok, false, `${what} must be refused`);
  }
});
