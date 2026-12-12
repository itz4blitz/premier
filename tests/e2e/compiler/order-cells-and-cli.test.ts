// SPDX-License-Identifier: MIT OR Apache-2.0
// Loop-cell compensation captures, evaluation order around `await` in object literals, symbol-based
// recognition of `ctx`, refused `using` / `continueAsNew` positions, and CLI surface checks.

import test from "node:test";
import assert from "node:assert/strict";
import { assertRefused, assertSameAsNative, compileSource } from "./harness.ts";
import { runCompiler } from "../../../packages/cli/src/index.ts";

const W = (body: string, pre = "") => `${pre}\nexport const W = premier.durable({ name: "w" }, async (ctx, input: any) => {\n${body}\n});\n`;

test("loop cell: a compensation that captures a per-iteration cell reads it after dead-slot cleanup", async () => {
  // `n` is a cell (a closure reads it and the loop body writes it); its last other read is in an
  // earlier block, so the slot used to be deleted before the compensation descriptor read `$f.s.n.v`.
  const out = await assertSameAsNative(
    W(`
      const out = [];
      for (const x of input.xs) {
        let n = x;
        out.push([1].map(() => n)[0]);
        n += 1;
        if (x > 100) out.push(0);
        await ctx.step("a" + x, { run: () => x, compensate: () => n + 1 });
      }
      return out;`),
    { xs: [1, 2, 3] },
    { evict: true },
  );
  assert.deepEqual(out, { ok: true, value: [1, 2, 3], steps: ["a1", "a2", "a3"] });
});

test("evaluation order: a shorthand property is read before a later operand reassigns it", async () => {
  const out = await assertSameAsNative(W(`let a = 1;\n const o = { a, b: (a = 2) + (await ctx.step("s", () => 3)) };\n return [o, a];`), {});
  assert.deepEqual(out.ok && out.value, [{ a: 1, b: 5 }, 2]);
});

test("evaluation order: a method's computed key runs before a later await, and may await itself", async () => {
  const out = await assertSameAsNative(
    W(`let i = 0;
      // Objects with methods are not kept across a suspend (a function cannot be checkpointed).
      const p = Object.entries({ [String(++i)]() { return 1; }, b: await ctx.step("t", () => i) }).map(([k, v]) => [k, typeof v]);
      const q = Object.keys({ [await ctx.step("k", () => "key")]() { return 2; } });
      return [p, q];`),
    {},
  );
  assert.deepEqual(out.ok && out.value, [[["1", "function"], ["b", "number"]], ["key"]]);
});

test("evaluation order: arguments that can replace the called method across an await are refused", async () => {
  await assertRefused(W(`const o: any = { m: (x: number) => x };\n return o.m(((o.m = (y: number) => -y), await ctx.step("s", () => 1)));`), "PREMIER_E105");
  const push = await assertSameAsNative(W(`const xs: number[] = [];\n xs.push(await ctx.step("s", () => 7));\n return xs;`), {});
  assert.deepEqual(push.ok && push.value, [7]);
});

test("symbols: a callback parameter or block local named ctx is not the durable context", async () => {
  const out = await assertSameAsNative(
    W(`
      const a = input.xs.map((ctx: any) => ctx.step);
      let b = 0;
      { const ctx = { sleep: (n: number) => n + 1 }; b = ctx.sleep(1); }
      const c = await ctx.step("real", () => 2);
      return [a, b, c];`),
    { xs: [{ step: "s1" }, { step: "s2" }] },
  );
  assert.deepEqual(out, { ok: true, value: [["s1", "s2"], 2, 2], steps: ["real"] });
});

test("refusals: using, continueAsNew in finally or in a group", async () => {
  const d = await assertRefused(W(`using r = input.res;\n return 1;`), "PREMIER_E104");
  assert.match(d.suggested_fix ?? "", /finally|onRollback/);
  await assertRefused(W(`await using r = input.res;\n return 1;`), "PREMIER_E104");
  await assertRefused(W(`try { await ctx.step("a", () => 1); } finally { await ctx.continueAsNew(input); }\n return 1;`), "PREMIER_E231");
  await assertRefused(W(`return await ctx.all([ctx.step("a", () => 1), ctx.continueAsNew(input)]);`), "PREMIER_E110");
});

test("local types inside a handler are kept for the code that names them", async () => {
  const out = await assertSameAsNative(W(`type Row = { id: number };\n interface Tag { t: string }\n const r: Row = await ctx.step("s", (): Row => ({ id: 1 }));\n const t: Tag = { t: "x" };\n return [r, t];`), {});
  assert.deepEqual(out.ok && out.value, [{ id: 1 }, { t: "x" }]);
});

test("cli: compile --json carries a source map; lock-verify refuses unknown options", async () => {
  const { srcPath } = await compileSource(W(`return await ctx.step("s", () => 1);`));
  const res = runCompiler(["compile", srcPath, "--json"]);
  const env = JSON.parse(res.stdout);
  assert.equal(env.ok, true);
  assert.deepEqual(Object.keys(env.data).sort(), ["dependencies", "file", "functions", "jsCode", "outPath", "sourceMap"]);
  assert.deepEqual(env.data.dependencies, [], "an import-free module has no dependency paths");
  const map = JSON.parse(env.data.sourceMap);
  assert.equal(map.version, 3);
  assert.match(map.mappings, /^[A-Za-z0-9+/;,]*$/);

  const lock = runCompiler(["lock-verify", srcPath, "--bogus", "--json"]);
  assert.equal(lock.exitCode, 2);
  assert.equal(JSON.parse(lock.stdout).diagnostics[0].code, "CLI");
});
