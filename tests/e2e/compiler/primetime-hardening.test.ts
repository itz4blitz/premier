// SPDX-License-Identifier: MIT OR Apache-2.0
// Regressions from the compiler hardening pass: TypeScript inside callbacks, the durable config and
// its I/O types, what counts as step code, method objects, wrapped operations, iteration, secret
// leaks, indirect nondeterminism and storage aliases.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { assertSameAsNative, compileSource, runCompiled, runNative, type Diagnostic } from "./harness.ts";

const W = (body: string, pre = "", config = `{ name: "w" }`) =>
  `${pre}\nexport const W = premier.durable(${config}, async (ctx, input: any) => {\n${body}\n});\n`;

const codesOf = async (src: string): Promise<string[]> => {
  const { envelope } = await compileSource(src);
  return (envelope.diagnostics as Diagnostic[]).map((d) => d.code);
};

test("TypeScript in a callback is kept and stripped assertions leave valid tokens", async () => {
  const src = W(`const n = await ctx.step("a", () => (input.n as number) + 1);
    const neg = n-<number>-n;
    const text = 1!.toString();
    const plus = n+<number>+n;
    return { n, neg, text, plus };`);
  const { envelope, mod, outPath } = await compileSource(src);
  assert.equal(envelope.ok, true, JSON.stringify(envelope.diagnostics));
  assert.ok(fs.readFileSync(outPath, "utf8").includes("($f.s.input.n as number) + 1"));
  const out = await runCompiled(mod!.W, { n: 2 });
  assert.deepEqual(out, { ok: true, value: { n: 3, neg: 6, text: "1", plus: 6 }, steps: ["a"] });
});

test("extra config keys reach the compiled workflow, unknown ones are refused, and the I/O types are kept", async () => {
  const src = W(`return await ctx.step("a", () => input.n * 2);`, "const BASE = { jurisdiction: \"eu\" as const };", `{ ...BASE, name: "w" }`);
  const { envelope, mod, outPath } = await compileSource(src.replace("input: any", "input: { n: number }"));
  assert.equal(envelope.ok, true, JSON.stringify(envelope.diagnostics));
  assert.deepEqual({ ...(mod!.W as unknown as { config: object }).config }, { jurisdiction: "eu", name: "w" });
  assert.match(fs.readFileSync(outPath, "utf8"), /\$io: undefined as \{ readonly input: \{ n: number \}; readonly output: /);

  assert.deepEqual(await codesOf(W(`return 1;`, "", `{ name: "w", retries: 3 }`)), ["PREMIER_E104"]);
});

test("only callbacks are step code: a nondeterministic or awaited label is reported, never an internal error", async () => {
  const label = await codesOf(W(`return await ctx.step(String(Date.now()), () => 1);`));
  assert.ok(label.includes("PREMIER_E243"), JSON.stringify(label));
  const awaited = await codesOf(W(`return await ctx.step(await fetch("https://x.test"), () => 1);`));
  assert.ok(awaited.some((c) => c === "PREMIER_E101" || c === "PREMIER_E221"), JSON.stringify(awaited));
  for (const codes of [label, awaited]) assert.ok(!codes.includes("PREMIER_E109"), JSON.stringify(codes));
});

test("an object with methods or accessors cannot be held across a checkpoint", async () => {
  for (const obj of ["{ m() { return x; } }", "{ get v() { return x; } }"]) {
    const codes = await codesOf(W(`const x = input.a; const o = ${obj}; await ctx.step("a", () => 1); return o;`));
    assert.ok(codes.includes("PREMIER_E301"), `${obj}: ${JSON.stringify(codes)}`);
  }
});

test("wrapped operations, rollback captures and iteration behave as they do natively", async () => {
  await assertSameAsNative(
    W(`const r = await (ctx.step("a", () => 1) as Promise<number>);
       const q = await (ctx.step("b", () => 2))!;
       return r + q;`),
    {},
  );
  // A rollback closure reads its captures by reference, so it sees the assignment made in the same call.
  const seen: unknown[] = [];
  (globalThis as { __premier_seen?: unknown[] }).__premier_seen = seen;
  const src = W(
    `let x = input.a;
     ctx.onRollback("r", () => { undo(x); }, (x = 2, await ctx.step("a", () => 1)));
     await ctx.step("boom", () => { throw new Error("boom"); });
     return 1;`,
    "function undo(v: unknown) { (globalThis as any).__premier_seen.push(v); }",
  );
  const { mod } = await compileSource(src);
  await runNative(src, { a: 1 });
  await runCompiled(mod!.W, { a: 1 });
  assert.deepEqual(seen, [2, 2]);

  // An array-like is not iterable: both runs fail instead of the compiled one quietly iterating it.
  const iter = W(`let s = 0; for (const v of input.o) { s += await ctx.step("a", () => v); } return s;`);
  const native = await runNative(iter, { o: { 0: 1, length: 1 } });
  const { mod: m2 } = await compileSource(iter);
  const compiled = await runCompiled(m2!.W, { o: { 0: 1, length: 1 } });
  assert.equal(native.ok, false);
  assert.equal(compiled.ok, false);
});

test("indirect nondeterminism, destructuring writes and storage aliases are refused", async () => {
  const pre = "let outer = 0;";
  for (const [body, code] of [
    [`const x = (0, eval)("1"); return x;`, "PREMIER_E240"],
    ["const x = Math.random.call(null); return x;", "PREMIER_E243"],
    ["const x = Reflect.apply(Math.random, null, []); return x;", "PREMIER_E243"],
    ["const d = new Date(undefined); return d.getTime();", "PREMIER_E243"],
    ["([outer] = [1]); return 1;", "PREMIER_E202"],
    [`let n = 0; await ctx.step("s", () => { ({ n } = { n: 2 }); return 1; }); return n;`, "PREMIER_E231"],
    [`const s = ctx.storage; return s.sql.exec("select 1");`, "PREMIER_E303"],
  ]) {
    const codes = await codesOf(W(body, pre));
    assert.ok(codes.includes(code), `${body}: ${JSON.stringify(codes)}`);
  }
});

test("a secret carried out of a step through text or a wrapper is refused; passing it on is fine", async () => {
  const step = (body: string) =>
    W(`const k = ctx.secret("K");
       return await ctx.step("s", async ({ secret }) => { const s = secret(k); ${body} });`);
  for (const leak of ["return `Bearer ${s}`;", "return String(s);", "return s.toString();"]) {
    assert.ok((await codesOf(step(leak))).includes("PREMIER_E301"), leak);
  }
  assert.deepEqual(await codesOf(step("return s.expose().length;")), []);
});
