// SPDX-License-Identifier: MIT OR Apache-2.0
// Closures over handler variables, durable operations that are not awaited where they are created,
// caught-error identity, and the module-level edges (config name, JavaScript input, import
// rebasing, generated names, diagnostic positions, output size).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCompiler } from "../../../packages/cli/src/index.ts";
import type { CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { assertRefused, assertSameAsNative, compileSource, runCompiled, type Diagnostic } from "./harness.ts";

const W = (body: string, pre = "", config = `{ name: "w" }`) =>
  `${pre}\nexport const W = premier.durable(${config}, async (ctx, input: any) => {\n${body}\n});\n`;

const refused = async (what: string, src: string, code: string): Promise<Diagnostic> =>
  assertRefused(src, code).catch((e: Error) => {
    throw new Error(`${what}: ${e.message}`);
  });

// ---- closures ----

test("closures: a captured variable stays until the closure can no longer be called", async () => {
  const cases: Array<[string, string, unknown, unknown]> = [
    [
      "helper called in a later block",
      `const rate = input.rate;
       const price = (n: number) => n * rate;
       let total = 0;
       if (input.items.length > 0) { total = price(input.items[0]); }
       await ctx.step("x", () => 1);
       return total;`,
      { rate: 3, items: [7] },
      21,
    ],
    [
      "helper called in a loop body, result passed to a step",
      `const taxRate = input.rate;
       const withTax = (cents: number) => Math.round(cents * (1 + taxRate));
       let total = 0;
       for (const item of input.items) total += withTax(item);
       return await ctx.step("charge", () => total);`,
      { rate: 0.1, items: [1000, 500] },
      1650,
    ],
    [
      "object method reading a local",
      `const base = 10;
       const calc = { add(n: number) { return n + base; } };
       let r = 0;
       for (let i = 0; i < 2; i++) r += calc.add(i);
       await ctx.step("x", () => 1);
       return r;`,
      {},
      21,
    ],
    [
      "comparator used in one branch only",
      `const dir = input.dir;
       const items = [3, 1, 2];
       let sorted: number[];
       if (input.sort) { sorted = items.sort((a, b) => (a - b) * dir); } else { sorted = items; }
       await ctx.step("x", () => 1);
       return sorted;`,
      { dir: -1, sort: true },
      [3, 2, 1],
    ],
    [
      "closure that assigns a handler variable, kept in an object",
      `let count = 0;
       const ops = { inc: (by: number) => { count += by; } };
       ops.inc(1);
       if (input.n > 0) { ops.inc(input.n); }
       for (const k of [1, 2]) ops.inc(k);
       await ctx.step("x", () => 1);
       return count;`,
      { n: 5 },
      9,
    ],
    [
      "closure created after a checkpoint and used across branches before the next one",
      `const a = await ctx.step("a", () => input.n);
       const scale = (x: number) => x * a;
       let out = 0;
       switch (input.n) { case 2: out = scale(10); break; default: out = scale(1); }
       const b = await ctx.step("b", () => out + 1);
       return [out, b];`,
      { n: 2 },
      [20, 21],
    ],
  ];
  for (const [what, body, input, expected] of cases) {
    const native = await assertSameAsNative(W(body), input).catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
    assert.deepEqual(native.ok && native.value, expected, what);
  }
});

test("closures: one made per loop iteration sees that iteration's binding", async () => {
  const native = await assertSameAsNative(
    W(`
      const fns: Array<() => unknown> = [];
      for (let i = 0; i < 3; i++) fns.push(() => i);
      for (const x of input.items) fns.push(() => x + "!");
      for (const x of input.items) { const twice = x + x; fns.push(() => [twice, x]); }
      let w = 0;
      while (w < 2) { const at = w * 10; fns.push(() => at); w++; }
      const before = fns.map((f) => f());
      await ctx.step("x", () => 1);
      return before;`),
    { items: ["a", "b"] },
  );
  assert.deepEqual(native.ok && native.value, [0, 1, 2, "a!", "b!", ["aa", "a"], ["bb", "b"], 0, 10]);

  // A `let` of the loop body that is assigned to: every pass has its own, and a function made in
  // a pass reads and writes that one, during the pass and after the loop.
  const reassigned = await assertSameAsNative(
    W(`
      const totals: number[] = [];
      for (const order of input.orders) {
        let subtotal = 0;
        order.forEach((p: number) => { subtotal += p; });
        const fee = await ctx.step("fee", () => subtotal > 5 ? 1 : 0);
        subtotal += fee;
        totals.push(subtotal);
      }
      const later: Array<() => number> = [];
      for (const order of input.orders) {
        let subtotal = 0;
        for (const p of order) subtotal += p;
        later.push(() => subtotal);
        let seen;
        later.push(() => (seen = (seen ?? 0) + 1));
        subtotal *= 2;
      }
      const after = later.map((f) => f()).concat(later.map((f) => f()));
      await ctx.step("x", () => 1);
      return { totals, after };`),
    { orders: [[1, 2], [10]] },
  );
  assert.deepEqual(reassigned.ok && reassigned.value, { totals: [3, 11], after: [6, 1, 20, 1, 6, 2, 20, 2] });
});

test("closures: a `return` in a function made inside a `finally` block is that function's own", async () => {
  const native = await assertSameAsNative(
    W(`
      let out = 0;
      try { out = await ctx.step("a", () => 1); } finally {
        const pos = [1, -2, 3].filter((n) => { return n > 0; });
        const o = { len() { return pos.length; } };
        out += o.len();
      }
      return out;`),
    {},
  );
  assert.deepEqual(native, { ok: true, value: 3, steps: ["a"] });
});

test("closures: reassigned loop bindings and recursive arrows run like JavaScript, while forward references in a loop body are refused", async () => {
  // C7: forward references to a later binding in a loop body are refused with a clear "declared later" message.
  for (const [what, body] of [
    ["forward ref to function const", `const out: number[] = [];\n for (const x of input.orders) {\n   const run = () => twice(x) + 1;\n   const twice = (n: number) => n * 2;\n   out.push(run());\n }\n return out;`],
    ["forward ref to value const", `const out: number[] = [];\n for (const x of input.orders) {\n   const get = () => k + x;\n   const k = x * 10;\n   out.push(get());\n }\n return out;`],
  ] as const) {
    const d = await refused(what, W(body), "PREMIER_E113");
    assert.match(d.message, /declared later/, `${what}: ${d.message}`);
    assert.doesNotMatch(d.message, /changes/, `${what}: ${d.message}`);
    assert.match(d.suggested_fix ?? "", /Declare .* above|before the loop/, `${what}: ${d.suggested_fix}`);
  }

  // C2: reassigned for..of, for counter, destructured let, catch param, and recursive arrow all run identically to JS.
  const forOfKept = await assertSameAsNative(
    W(`
      const fns: Array<() => number> = [];
      for (let order of input.orders) {
        order = order * 2;
        fns.push(() => order);
      }
      return fns.map((f) => f());`),
    { orders: [1, 2, 3] },
  );
  assert.deepEqual(forOfKept.ok && forOfKept.value, [2, 4, 6]);

  const forOfInline = await assertSameAsNative(
    W(`
      const out: number[] = [];
      for (let name of input.names) {
        name = name.trim();
        out.push(input.names.filter((n: string) => n.trim() === name).length);
      }
      return out;`),
    { names: [" a ", "b", "a"] },
  );
  assert.deepEqual(forOfInline.ok && forOfInline.value, [2, 1, 2]);

  const forCounter = await assertSameAsNative(
    W(`
      const fns: Array<() => number> = [];
      const out: number[] = [];
      for (let i = 0; i < input.xs.length; i++) {
        fns.push(() => i);
        if (input.xs[i] === 0) i++;
        out.push(input.xs.filter((v: number) => v > i).length);
      }
      return [fns.map((f) => f()), out];`),
    { xs: [0, 5, 2, 1] },
  );
  assert.deepEqual(forCounter.ok && forCounter.value, [[1, 2, 3], [2, 1, 1]]);

  const destructured = await assertSameAsNative(
    W(`
      let idx = 0;
      const out: number[] = [];
      while (idx < input.rows.length) {
        let { id, qty } = input.rows[idx];
        qty *= 2;
        out.push(...[1, 2].map((m) => id + qty * m));
        idx++;
      }
      return out;`),
    { rows: [{ id: 10, qty: 3 }, { id: 20, qty: 5 }] },
  );
  assert.deepEqual(destructured.ok && destructured.value, [16, 22, 30, 40]);

  const recursive = await assertSameAsNative(
    W(`
      let n = 0;
      const saved: Array<() => number> = [];
      for (const x of input.items) {
        const fact = (k: number): number => (k <= 1 ? 1 : k * fact(k - 1));
        n += fact(x);
        saved.push(() => fact(x));
      }
      return [n, saved.map((f) => f())];`),
    { items: [3, 4] },
  );
  assert.deepEqual(recursive.ok && recursive.value, [30, [6, 24]]);

  const catchReassigned = await assertSameAsNative(
    W(`
      const out: string[] = [];
      for (const x of input.items) {
        try {
          throw new Error("e" + x);
        } catch (e: any) {
          e = e.message + "!";
          out.push(...[1].map(() => e));
        }
      }
      return out;`),
    { items: [1, 2] },
  );
  assert.deepEqual(catchReassigned.ok && catchReassigned.value, ["e1!", "e2!"]);

  const native = await assertSameAsNative(
    W(`
      const totals: number[] = [];
      let subtotal = 0;
      for (const order of input.orders) {
        subtotal = 0;
        order.forEach((p: number) => { subtotal += p; });
        totals.push(subtotal);
      }
      await ctx.step("x", () => 1);
      return totals;`),
    { orders: [[1, 2], [10]] },
  );
  assert.deepEqual(native.ok && native.value, [3, 10]);
});

// ---- durable operations that are not awaited where they are created ----

test("operations: one that is created and not awaited is refused", async () => {
  const cases: Record<string, string> = {
    "floating step": `ctx.step("send-email", () => 1);\n const r = await ctx.step("s", () => 1);\n return r;`,
    "floating mutate": `ctx.mutate("m", () => 1);\n return 1;`,
    "floating sleep": `ctx.sleep("z", "1s");\n return 1;`,
    "floating step as the last statement": `const r = await ctx.step("s", () => 1);\n ctx.step("late", () => 2);`,
    "floating step in a branch": `if (input.n > 0) { ctx.step("maybe", () => 1); }\n return 1;`,
    "void step": `void ctx.step("v", () => 1);\n return 1;`,
    "held in locals, then ctx.all": `const a = ctx.step("a", () => 1);\n const b = ctx.step("b", () => 2);\n const [x, y] = await ctx.all([a, b]);\n return x + y;`,
    "mapped into a local, then ctx.all": `const ops = input.ids.map((id: number) => ctx.step("s" + id, () => id * 2));\n return await ctx.all(ops);`,
    "pushed in a loop, then ctx.all": `const ops = [];\n for (let i = 0; i < 3; i++) ops.push(ctx.step("t" + i, () => i * 3));\n return await ctx.all(ops);`,
    "held in a local, then awaited": `const p = ctx.step("a", () => 1);\n return await ctx.sleep("z", "1s");`,
    "returned through a conditional": `return input.n > 0 ? ctx.step("a", () => 1) : ctx.step("b", () => 2);`,
    "async ctx.map callback that awaits": `return await ctx.map([1, 2], async (n: number) => { const x = await ctx.step("m", () => n * 10); return x + 1; });`,
    "async ctx.map callback that returns the operation": `return await ctx.map([1, 2], async (n: number) => ctx.step("m", () => n * 10));`,
    "async function called as a ctx.all branch": `return await ctx.all([(async () => { const a = await ctx.step("a", () => 1); return a + 1; })()]);`,
    "async function with no operation as a ctx.all branch": `return await ctx.all([(async () => 5)()]);`,
    "step awaited inside a step callback": `return await ctx.step("outer", async () => { const v = await ctx.step("inner", () => 1); return v + 1; });`,
    "step discarded inside a ctx.map callback": `return await ctx.map([1, 2], (n: number) => { ctx.step("lost", () => n); return ctx.step("kept", () => n); });`,
    "extra local op inside ctx.map callback": `return await ctx.map([1, 2], (n: number) => { const audit = ctx.step("audit" + n, () => n); return ctx.step("kept" + n, () => n); });`,
    "extra op passed to helper inside ctx.map callback": `return await ctx.map([1, 2], (n: number) => { keep(ctx.step("audit" + n, () => n)); return ctx.step("kept" + n, () => n); });`,
    "extra op inside IIFE branch of ctx.all": `return await ctx.all([(() => { const x = ctx.step("lost", () => 1); return ctx.step("a", () => 1); })(), ctx.step("b", () => 2)]);`,
    "ctx.map returning array of ops": `return await ctx.map([1, 2], (n: number) => [ctx.step("a" + n, () => n), ctx.step("b" + n, () => n)] as any);`,
    "ctx.all nested array": `return await ctx.all([[ctx.step("a", () => 1)], ctx.step("b", () => 2)] as any);`,
    "ctx.all wrapped in helper": `return await ctx.all([ctx.step("a", () => 1), keep(ctx.step("b", () => 2))]);`,
    "ctx.all given object of ops": `return await ctx.all({ a: ctx.step("a", () => 1) } as any);`,
    "ctx.all built with reduce": `return await ctx.all([1, 2].reduce((acc: any[], id) => { acc.push(ctx.step("s" + id, () => id)); return acc; }, []));`,
    "floating (ctx as any).step": `(ctx as any).step("a", () => 1); return 1;`,
    "floating ctx!.step": `ctx!.step("a", () => 1); return 1;`,
    "floating (ctx satisfies any).step": `(ctx satisfies any).step("a", () => 1); return 1;`,
    "floating (ctx.step)()": `(ctx.step)("a", () => 1); return 1;`,
    "floating ctx['step']()": `ctx["step"]("a", () => 1); return 1;`,
  };
  for (const [what, body] of Object.entries(cases)) {
    const d = await refused(what, W(body), "PREMIER_E112");
    assert.match(d.suggested_fix ?? "", /await ctx\.|ctx\.map\(|ctx\.all\(/, what);
  }
  const floating = await refused("position", W(`const r = 1;\n ctx.step("send-email", () => 1);\n return r;`), "PREMIER_E112");
  assert.deepEqual(floating.start, { line: 3, col_utf16: 1 });

  // An operation parked in the frame while a later branch argument awaits would not survive the checkpoint.
  await refused("branch built across an await", W(`return await ctx.all([ctx.step("p", () => 1), ctx.step("q" + (await ctx.step("suffix", () => "x")), () => 2)]);`), "PREMIER_E105");
});

test("operations: the rewrites the diagnostics suggest run like plain JavaScript", async () => {
  const inline = await assertSameAsNative(W(`const [x, y] = await ctx.all([ctx.step("a", () => 1), ctx.step("b", () => 2)]);\n return x + y;`), {});
  assert.deepEqual(inline, { ok: true, value: 3, steps: ["a", "b"] });
  const mapped = await assertSameAsNative(W(`return await ctx.map(input.ids, (id: number) => ctx.step("s" + id, () => id * 2));`), { ids: [1, 2, 3] });
  assert.deepEqual(mapped.ok && mapped.value, [2, 4, 6]);
  const spread = await assertSameAsNative(W(`return await ctx.all(input.ids.map((id: number) => ctx.step("s" + id, () => id * 2)));`), { ids: [1, 2, 3] });
  assert.deepEqual(spread.ok && spread.value, [2, 4, 6]);
  const picked = await assertSameAsNative(W(`return await ctx.map(input.ids, (id: number) => { if (id % 2) return ctx.step("odd", () => -id); return ctx.step("even", () => id); });`), { ids: [1, 2] });
  assert.deepEqual(picked.ok && picked.value, [-1, 2]);
});

test("operations: the fix for an await inside an array callback names a shape that compiles and runs", async () => {
  const d = await refused("await in .map", W(`return await Promise.all(input.ids.map(async (id: number) => await ctx.step("s", () => id)));`), "PREMIER_E202");
  assert.doesNotMatch(d.suggested_fix ?? "", /async/);
  assert.match(d.suggested_fix ?? "", /ctx\.map\(items, \(item\) => ctx\.step\(/);
});

// ---- caught errors ----

test("errors: thrown and caught in the body with no checkpoint in between, it is the same object", async () => {
  const pre = `class ValidationError extends Error { field: string; constructor(f: string) { super("invalid " + f); this.name = "ValidationError"; this.field = f; } }
function validate(i: any) { if (!i.id) throw new ValidationError("id"); }`;
  const cases: Array<[string, string, unknown, unknown]> = [
    [
      "built-in class",
      `let parsed: any;
       try { parsed = JSON.parse(input.raw); }
       catch (e) { if (e instanceof SyntaxError) return { invalid: true }; throw e; }
       return await ctx.step("s", () => parsed);`,
      { raw: "{not json" },
      { invalid: true },
    ],
    [
      "TypeError from a property read",
      `let v = 0;
       try { v = input.missing.deep.value; } catch (e) { if (e instanceof TypeError) v = -1; else throw e; }
       return await ctx.step("s", () => v);`,
      {},
      -1,
    ],
    [
      "module-level class thrown by a helper",
      `try { validate(input); await ctx.step("s", () => 1); }
       catch (e) { if (e instanceof ValidationError) return { invalid: e.field }; throw e; }
       return "ok";`,
      {},
      { invalid: "id" },
    ],
    [
      "own fields and identity",
      `const out: any[] = [];
       const original = Object.assign(new Error("orig"), { status: 404, details: { a: 1 } });
       try { throw original; } catch (e: any) { out.push(e === original, e.status, e.details, e.message); }
       return out;`,
      {},
      [true, 404, { a: 1 }, "orig"],
    ],
    [
      "values that are not errors",
      `const out: any[] = [];
       try { throw "plain string"; } catch (e) { out.push(typeof e, e); }
       try { throw { code: 7 }; } catch (e: any) { out.push(typeof e.code); }
       return out;`,
      {},
      ["string", "plain string", "number"],
    ],
    [
      "thrown after a step in the same try",
      `try {
         const r = await ctx.step("load", () => ({ ok: false }));
         if (!r.ok) throw new ValidationError("load");
         return "unreachable";
       } catch (e) { return [e instanceof ValidationError, (e as any).field]; }`,
      {},
      [true, "load"],
    ],
    [
      "rethrown to an outer catch, past a try with a finally",
      `const log: string[] = [];
       try {
         try { validate(input); } catch (e) { log.push("inner"); throw e; }
       } catch (e) { log.push(String(e instanceof ValidationError)); }
       try {
         try { validate(input); } catch (e) { log.push(String(e instanceof ValidationError)); } finally { log.push("finally"); }
       } catch (e) { log.push("not reached"); }
       return log;`,
      {},
      ["inner", "true", "true", "finally"],
    ],
    [
      "in a loop, with the catch reading loop variables",
      `const out: string[] = [];
       for (const raw of input.raws) {
         let kind = "ok";
         try { JSON.parse(raw); } catch (e) { kind = e instanceof SyntaxError ? "bad:" + raw.length : "other"; }
         out.push(await ctx.step("note", () => kind));
       }
       return out;`,
      { raws: ["{}", "{x", "1"] },
      ["ok", "bad:2", "ok"],
    ],
  ];
  for (const [what, body, input, expected] of cases) {
    const native = await assertSameAsNative(W(body, pre), input).catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
    assert.deepEqual(native.ok && native.value, expected, what);
  }
});

// ---- module-level edges ----

test("config: a name that is not a string literal is refused, never replaced by the export name", async () => {
  const body = `return await ctx.step("a", () => 1);`;
  const bad: Record<string, [string, string]> = {
    "a constant": [`{ name: WF_NAME }`, `const WF_NAME = "orders";`],
    "a concatenation": [`{ name: "ord" + "ers" }`, ""],
    "a config object passed by reference": [`CONFIG`, `const CONFIG = { name: "orders" };`],
    "a template with a substitution": ["{ name: `ord${1}` }", ""],
    "no name": [`{}`, ""],
    "a spread after the name": [`{ name: "orders", ...MORE }`, `const MORE = {};`],
  };
  for (const [what, [config, pre]] of Object.entries(bad)) {
    const d = await refused(what, W(body, pre, config), "PREMIER_E104");
    assert.match(d.message, /name/, what);
  }
  const good = [
    '{ name: "orders" }',
    '{ "name": "orders" }',
    "{ name: `orders` }",
    '{ ...BASE, name: "orders" }',
    '{ name: "old", name: "orders" }',
    '{ name: "orders" as const }',
    '{ name: ("orders") }',
    '{ name: "orders" } as any',
    '{ name: "orders" } satisfies { name: string }',
    '{ name: "orders" }!',
    '{ name: <string>"orders" }',
  ];
  for (const config of good) {
    const { envelope, mod } = await compileSource(W(body, `const BASE = { retries: 1 };`, config));
    assert.equal(envelope.ok, true, `${config}: ${JSON.stringify(envelope.diagnostics)}`);
    assert.equal(mod!.W.name, "orders", config);
  }
});

function compileAt(file: string, source: string | Buffer, out?: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  const res = runCompiler(["compile", file, "--json", ...(out ? ["-o", out] : [])]);
  const envelope = JSON.parse(res.stdout) as { ok: boolean; diagnostics: Diagnostic[] };
  return { ...envelope, exitCode: res.exitCode };
}

test("JavaScript input compiles to the same TypeScript module", async () => {
  const { srcPath } = await compileSource(W(`return 1;`));
  const dir = path.dirname(srcPath);
  const js = `export const W = premier.durable({ name: "W" }, async (ctx, input) => {\n  const a = await ctx.step("s", () => input.n + 1);\n  return a;\n});\n`;
  for (const ext of ["js", "mjs", "jsx"]) {
    const out = path.join(dir, `from-${ext}.compiled.ts`);
    const res = compileAt(path.join(dir, `cell.${ext}`), js, out);
    assert.equal(res.ok, true, `${ext}: ${JSON.stringify(res.diagnostics)}`);
    const check = runCompiler(["check", path.join(dir, `cell.${ext}`), "--json"]);
    assert.equal(check.exitCode, 0, `check ${ext}`);
    const mod = (await import(pathToFileURL(out).href)) as { W: CompiledWorkflow };
    assert.deepEqual(await runCompiled(mod.W, { n: 1 }, { evict: true }), { ok: true, value: 2, steps: ["s"] }, ext);
  }
  // C8: -o must end in a TypeScript extension, and JS `<...>(...)` comparisons parsed as TS type arguments are refused with PREMIER_E115.
  for (const badExt of ["out.js", "out.mjs"]) {
    const res = compileAt(path.join(dir, "cell.js"), js, path.join(dir, badExt));
    assert.equal(res.exitCode, 2, badExt);
  }
  const ambigJs = `export const W = premier.durable({ name: "W" }, async (ctx, input) => {\n  const x = input.a < input.b > (input.c);\n  return x;\n});\n`;
  const ambigRes = compileAt(path.join(dir, "ambig.js"), ambigJs, path.join(dir, "ambig.compiled.ts"));
  assert.equal(ambigRes.ok, false);
  assert.ok(ambigRes.diagnostics.some((d) => d.code === "PREMIER_E115"), JSON.stringify(ambigRes.diagnostics));
  const parenJs = `export const W = premier.durable({ name: "W" }, async (ctx, input) => {\n  const x = (input.a < input.b) > (input.c);\n  return x;\n});\n`;
  const parenOut = path.join(dir, "paren.compiled.ts");
  assert.equal(compileAt(path.join(dir, "paren.js"), parenJs, parenOut).ok, true);
});

test("import rebasing: template-literal and type-level import() are rebased, and path case does not matter on Windows", async (t) => {
  const { srcPath } = await compileSource(W(`return 1;`));
  const dir = path.join(path.dirname(srcPath), "app");
  fs.mkdirSync(path.join(dir, "src", "lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "lib", "helper.ts"), `export const named = 5;\n`);
  const source = `import { named } from "./lib/helper.ts";
type Lazy = typeof import("./lib/helper.ts");
export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
  const lazy: Lazy = await ctx.step("tpl", async () => { const m = await import(\`./lib/helper.ts\`); return { named: m.named }; });
  const dyn1 = await ctx.step("dyn1", async () => { const f = "helper"; const m = await import(\`./lib/\${f}.ts\`); return m.named; });
  const dyn2 = await ctx.step("dyn2", async () => { const f = "helper"; const m = await import("./lib/" + f + ".ts"); return m.named; });
  return named + lazy.named + dyn1 + dyn2;
});
`;
  const file = path.join(dir, "src", "cell.ts");
  const out = path.join(dir, "src", "generated", "cell.compiled.ts");
  const res = compileAt(file, source, out);
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  const text = fs.readFileSync(out, "utf8");
  assert.match(text, /typeof import\("\.\.\/lib\/helper\.ts"\)/);
  assert.match(text, /await import\("\.\.\/lib\/helper\.ts"\)/);
  assert.match(text, /await import\(`\.\.\/lib\/\$\{f\}\.ts`\)/);
  assert.match(text, /await import\("\.\.\/lib\/" \+ f \+ "\.ts"\)/);
  const mod = (await import(pathToFileURL(out).href)) as { W: CompiledWorkflow };
  assert.deepEqual(await runCompiled(mod.W, {}), { ok: true, value: 20, steps: ["tpl", "dyn1", "dyn2"] });

  if (process.platform !== "win32") return t.diagnostic("path case: Windows only");
  const flip = (p: string) => (p[0] === p[0].toLowerCase() ? p[0].toUpperCase() : p[0].toLowerCase()) + p.slice(1);
  const out2 = path.join(dir, "src", "generated", "cell2.compiled.ts");
  const res2 = compileAt(flip(file), source, out2);
  assert.equal(res2.ok, true, JSON.stringify(res2.diagnostics));
  const text2 = fs.readFileSync(out2, "utf8");
  assert.doesNotMatch(text2, /file:\/\/\//, "a drive letter in another case is the same drive");
  assert.match(text2, /from "\.\.\/lib\/helper\.ts"/);
});

test("names: locals called __proto__, prototype and constructor are ordinary variables", async () => {
  const native = await assertSameAsNative(
    W(`
      const __proto__ = "p";
      const prototype = input.n;
      let constructor = "c";
      const toString = 1, hasOwnProperty = 2, valueOf = 3;
      await ctx.step("x", () => 1);
      constructor += "!";
      const after = await ctx.step("y", () => prototype + 1);
      return [__proto__, prototype, constructor, after, toString + hasOwnProperty + valueOf];`),
    { n: 4 },
  );
  assert.deepEqual(native.ok && native.value, ["p", 4, "c!", 5, 6]);
});

test("names: an identifier the state machine uses for itself is refused, as are `arguments` and `this` in a callback", async () => {
  const reserved: Record<string, string> = {
    "module-level $ret returned": W(`return $ret;`, `const $ret = 1;`),
    "module-level $op read in a step": W(`return await ctx.step("a", () => $op + 1);`, `const $op = 1;`),
    "module-level $f": W(`return $f;`, `const $f = 1;`),
    "context parameter named $f": `export const W = premier.durable({ name: "w" }, async ($f, input: any) => { return await $f.step("a", () => 1); });`,
    "callback parameter named $f": W(`const k = 2;\n return [1, 2].map(($f) => $f * k);`),
    "arguments in a function handler": `export const W = premier.durable({ name: "w" }, async function (ctx, input: any) { return arguments.length; });`,
    "compensation parameter named $c": W(`const tag = 1;\n await ctx.step("a", { run: () => 1, compensate: ($c: any) => tag + $c });\n return 1;`),
    "compensation local named $c": W(`const tag = 1;\n await ctx.step("a", { run: () => 1, compensate: (r: any) => { const $c = 7; return tag + r + $c; } });\n return 1;`),
  };
  for (const [what, src] of Object.entries(reserved)) {
    const d = await refused(what, src, "PREMIER_E114");
    assert.match(d.suggested_fix ?? "", /[Rr]ename|parameter/, what);
  }
  // C6: private reserved-looking names in ordinary nested callbacks (except $f and compensation $c) work.
  const nestedPrivate = await assertSameAsNative(
    W(`const a = await ctx.step("a", () => { const $c = 2; const $arg = 3; return $c + $arg; });\n return [a, ...input.xs.map(($c: number) => $c * 2)];`),
    { xs: [4, 5] },
  );
  assert.deepEqual(nestedPrivate.ok && nestedPrivate.value, [5, 8, 10]);
  const d = await refused("this in a step callback", W(`return await ctx.step("a", () => typeof this);`), "PREMIER_E204");
  assert.equal(d.start.line, 2);
  // A function expression has its own `this` and `arguments`.
  const own = await compileSource(W(`return await ctx.step("a", function () { return [typeof this, arguments.length]; });`));
  assert.equal(own.envelope.ok, true, JSON.stringify(own.envelope.diagnostics));
  // Names the state machine does not declare stay the module's own, `$`-prefixed or not.
  const free = await assertSameAsNative(
    W(`try { throw $err($e + $h); } catch (e: any) { return e.message; }`, `const $err = (m: string) => new Error(m);\nconst $e = "m", $h = "n";`),
    {},
  );
  assert.deepEqual(free, { ok: true, value: "mn", steps: [] });
});

test("diagnostic positions: a byte order mark is not a column, and a lone carriage return ends a line", async () => {
  const body = `export const W = premier.durable({ name: "W" }, async ({ step }, input: any) => {\n  return 1;\n});\n`;
  const plain = await assertRefused(body, "PREMIER_E107");
  const withBom = await assertRefused("﻿" + body, "PREMIER_E107");
  assert.deepEqual(withBom.start, plain.start);

  const lines = [`export const W = premier.durable({ name: "W" }, async (ctx, input: any) => {`, `  const a = 1;`, `  const b = 2;`, `  const r = await fetch("x");`, `  return r;`, `});`, ``];
  const lf = await assertRefused(lines.join("\n"), "PREMIER_E101");
  assert.deepEqual(lf.start, { line: 3, col_utf16: 12 });
  assert.deepEqual((await assertRefused(lines.join("\r"), "PREMIER_E101")).start, lf.start);
  assert.deepEqual((await assertRefused(lines.join("\r\n"), "PREMIER_E101")).start, lf.start);
});

test("output size grows with the number of checkpoints, not with its square", async () => {
  const program = (n: number) =>
    W(`${Array.from({ length: n }, (_, i) => `  const r${i} = await ctx.step("s${i}", () => ${i});`).join("\n")}\n  return [${Array.from({ length: n }, (_, i) => `r${i}`).join(", ")}];`);
  const size = async (n: number) => fs.statSync((await compileSource(program(n))).outPath).size;
  const [small, large] = [await size(100), await size(800)];
  assert.ok(large / 800 < (small / 100) * 1.5, `bytes per step: ${Math.round(small / 100)} at 100 steps, ${Math.round(large / 800)} at 800`);

  const native = await assertSameAsNative(program(40), {});
  assert.deepEqual(native.ok && native.value, Array.from({ length: 40 }, (_, i) => i));
});

test("C1: toggling a loop variable between plain and cell changes replayPlanHash and fails inspect --diff", async () => {
  const { srcPath } = await compileSource(W(`return 1;`));
  const dir = path.dirname(srcPath);
  const v1Path = path.join(dir, "c1-v1.cell.ts");
  const v2Path = path.join(dir, "c1-v2.cell.ts");
  const v1 = W(`
    for (const item of input.items) {
      let attempts = 0;
      await ctx.sleep("nap", "1m");
      attempts += 1;
      await ctx.step("charge", () => item);
      if (attempts > 99) return attempts;
    }
    return 0;`);
  const v2 = W(`
    for (const item of input.items) {
      let attempts = 0;
      await ctx.sleep("nap", "1m");
      attempts += 1;
      await ctx.step("charge", () => item + attempts);
      if (attempts > 99) return attempts;
    }
    return 0;`);
  fs.writeFileSync(v1Path, v1);
  fs.writeFileSync(v2Path, v2);
  const i1 = JSON.parse(runCompiler(["inspect", v1Path, "--json"]).stdout);
  const i2 = JSON.parse(runCompiler(["inspect", v2Path, "--json"]).stdout);
  assert.notEqual(i1.data.functions[0].replayPlanHash, i2.data.functions[0].replayPlanHash);
  const diff = runCompiler(["inspect", v2Path, "--diff", v1Path, "--json"]);
  assert.equal(diff.exitCode, 1);
  const env = JSON.parse(diff.stdout) as { ok: boolean; diagnostics: Diagnostic[] };
  assert.equal(env.ok, false);
  assert.ok(env.diagnostics.some((d) => d.code === "PREMIER_E_VERSION_MISMATCH" && d.message.includes("attempts")), JSON.stringify(env.diagnostics));
});

test("CLI-1 & CLI-2 (binary): trailing --diff exits 2 and plain compile prints status to stderr", async () => {
  const { srcPath } = await compileSource(W(`const a = await ctx.step("a", () => 1); return a;`));
  const badDiff = runCompiler(["inspect", srcPath, "--diff"]);
  assert.equal(badDiff.exitCode, 2);
  const compiled = runCompiler(["compile", srcPath]);
  assert.equal(compiled.exitCode, 0);
  assert.doesNotMatch(compiled.stdout, /\[premier-compile/);
  assert.match(compiled.stderr, /\[premier-compile compile\] OK/);
});
