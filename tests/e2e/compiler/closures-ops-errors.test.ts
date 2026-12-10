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

test("closures: one that captures a reassigned loop variable is refused, and the suggested rewrite runs", async () => {
  const d = await refused(
    "loop variable assigned to in the body",
    W(`
      const fns: Array<() => number> = [];
      for (let order of input.orders) {
        order = order * 2;
        fns.push(() => order);
      }
      return fns.length;`),
    "PREMIER_E113",
  );
  assert.match(d.message, /order/);
  assert.equal(d.start.line, 6, "points at the closure");
  assert.match(d.suggested_fix ?? "", /before the loop/);
  const copied = await assertSameAsNative(
    W(`
      const fns: Array<() => number> = [];
      for (const order of input.orders) {
        const doubled = order * 2;
        fns.push(() => doubled);
      }
      return fns.map((f) => f());`),
    { orders: [1, 2] },
  );
  assert.deepEqual(copied.ok && copied.value, [2, 4]);
  await refused("loop counter changed in the body", W(`const f: any[] = [];\n for (let i = 0; i < 4; i++) { f.push(() => i); if (input.skip) i++; }\n return f.length;`), "PREMIER_E113");
  await refused("closure that calls itself", W(`let n = 0;\n for (const x of input.items) { const fact = (k: number): number => (k <= 1 ? 1 : k * fact(k - 1)); n += fact(x); }\n return n;`), "PREMIER_E113");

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
  const good = ['{ name: "orders" }', '{ "name": "orders" }', "{ name: `orders` }", '{ ...BASE, name: "orders" }', '{ name: "old", name: "orders" }'];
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
  return named + lazy.named;
});
`;
  const file = path.join(dir, "src", "cell.ts");
  const out = path.join(dir, "src", "generated", "cell.compiled.ts");
  const res = compileAt(file, source, out);
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  const text = fs.readFileSync(out, "utf8");
  assert.match(text, /typeof import\("\.\.\/lib\/helper\.ts"\)/);
  assert.match(text, /await import\("\.\.\/lib\/helper\.ts"\)/);
  const mod = (await import(pathToFileURL(out).href)) as { W: CompiledWorkflow };
  assert.deepEqual(await runCompiled(mod.W, {}), { ok: true, value: 10, steps: ["tpl"] });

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
  };
  for (const [what, src] of Object.entries(reserved)) {
    const d = await refused(what, src, "PREMIER_E114");
    assert.match(d.suggested_fix ?? "", /[Rr]ename|parameter/, what);
  }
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
