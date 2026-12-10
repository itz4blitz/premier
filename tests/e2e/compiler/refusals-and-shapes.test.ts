// SPDX-License-Identifier: MIT OR Apache-2.0
// The compiler either lowers a construct so it runs like plain JavaScript, or refuses it with a
// diagnostic and a non-zero exit. It never succeeds with a durable function missing or half-lowered.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runCompiler } from "../../../packages/cli/src/index.ts";
import { assertRefused, assertSameAsNative, compileSource, runCompiled, runNative, type Diagnostic } from "./harness.ts";

const handler = (body: string, params = "ctx, input: { n: number }") =>
  `export const W = premier.durable({ name: "w" }, async (${params}) => {\n${body}\n});\n`;

function runCli(command: string, file: string, ...extra: string[]) {
  const res = runCompiler([command, file, "--json", ...extra]);
  const envelope = JSON.parse(res.stdout) as { ok: boolean; data: { functions?: unknown[] } | null; diagnostics: Diagnostic[] };
  return { ...envelope, exitCode: res.exitCode };
}

// ---- parse errors and durable declarations that are not compiled ----

test("syntax error: compile, inspect and check all fail and say where", async () => {
  const src = `export const A = premier.durable({ name: "a" }, async (ctx) => {\n  const x = ;\n  return x;\n});\n`;
  const d = await assertRefused(src, "PREMIER_E103");
  assert.deepEqual(d.start, { line: 1, col_utf16: 12 }, "zero-based position of the offending token");

  const { srcPath } = await compileSource(src);
  for (const command of ["inspect", "check"]) {
    const res = runCli(command, srcPath);
    assert.equal(res.ok, false, command);
    assert.equal(res.exitCode, 1, command);
    assert.equal(res.diagnostics[0].code, "PREMIER_E103", command);
  }
  const human = runCompiler(["compile", srcPath]);
  assert.equal(human.exitCode, 1);
  assert.match(human.stderr ?? "", /\b2:13: .*PREMIER_E103/, "plain output gives line:column counted from one");
});

test("handler shapes: function expression, expression-bodied arrow, no parameters, defaults and patterns", async () => {
  const shapes: Array<[string, unknown, unknown]> = [
    [`export const W = premier.durable({ name: "w" }, async function (ctx, input: { n: number }) {
        const a = await ctx.step("a", () => input.n + 1);
        return a * 2;
      });`, { n: 2 }, 6],
    [`export const W = premier.durable({ name: "w" }, async (ctx, input: { n: number }) => ctx.step("a", () => input.n + 1));`, { n: 2 }, 3],
    [`export const W = premier.durable({ name: "w" }, async (ctx, input: { n: number }) => (await ctx.step("a", () => input.n)) + 10);`, { n: 2 }, 12],
    [`export const W = premier.durable({ name: "w" }, async () => "no-params");`, undefined, "no-params"],
    [`export const W = premier.durable({ name: "w" }, async (ctx, { a, b = 5 }: { a: number; b?: number }) => {
        const s = await ctx.step("sum", () => a + b);
        return { s, a, b };
      });`, { a: 1 }, { s: 6, a: 1, b: 5 }],
    [`export const W = premier.durable({ name: "w" }, async (ctx, input: { n: number } = { n: 41 }) => {
        return (await ctx.step("inc", () => input.n + 1));
      });`, undefined, 42],
  ];
  for (const [src, input, expected] of shapes) {
    const native = await assertSameAsNative(src, input);
    assert.deepEqual(native.ok && native.value, expected, src);
  }
});

test("a durable that is not exported stays module-private and usable by later statements", async () => {
  const src = `
    const Inner = premier.durable({ name: "inner" }, async (ctx, input: { n: number }) => {
      return await ctx.step("a", () => input.n * 3);
    });
    export { Inner as Renamed };
    export const names = Object.keys({ Inner });
  `;
  const { envelope, mod } = await compileSource(src);
  assert.equal(envelope.ok, true, JSON.stringify(envelope.diagnostics));
  assert.deepEqual(Object.keys(mod!).sort(), ["Renamed", "names"]);
  const native = await runNative(src, { n: 2 }, { exportName: "Renamed" });
  assert.deepEqual(await runCompiled(mod!.Renamed, { n: 2 }, { evict: true }), native);
  assert.deepEqual(native, { ok: true, value: 6, steps: ["a"] });
});

test("every premier.durable use that is not compiled is refused, as is a file with none", async () => {
  const body = `{ name: "w" }, async (ctx) => { return await ctx.step("a", () => 1); }`;
  const refused: Record<string, string> = {
    "export default": `export default premier.durable(${body});`,
    "aliased premier": `const p = premier;\nexport const W = p.durable(${body});`,
    "aliased durable": `const d = premier.durable;\nexport const W = d(${body});`,
    "renamed import": `import { premier as p } from "./lib.ts";\nexport const W = p.durable(${body});`,
    "computed member": `export const W = premier["durable"](${body});`,
    "durable.fn": `export const W = premier.durable.fn(${body});`,
    "inside another expression": `export const registry = { w: premier.durable(${body}) };`,
    "handler passed by reference": `const h = async (ctx: any) => 1;\nexport const W = premier.durable({ name: "w" }, h);`,
    "generator handler": `export const W = premier.durable({ name: "w" }, async function* (ctx: any) { yield 1; });`,
    "rest parameters": `export const W = premier.durable({ name: "w" }, async (ctx: any, ...rest: unknown[]) => rest.length);`,
    "destructured declaration": `export const { step } = premier.durable(${body});`,
    "inside a function": `export function make() { return premier.durable(${body}); }`,
    "no durable at all": `export const answer = 42;`,
  };
  for (const [what, src] of Object.entries(refused)) {
    const d = await assertRefused(src, "PREMIER_E104").catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
    assert.ok(d.message.length > 0, what);
  }
});

test("inspect fails on a file it cannot compile, and --diff fails on a missing file", async () => {
  const none = await compileSource(`export const answer = 42;`);
  const res = runCli("inspect", none.srcPath);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.diagnostics[0].code, "PREMIER_E104");

  const good = await compileSource(handler(`return await ctx.step("a", () => input.n);`));
  const missing = path.join(path.dirname(good.srcPath), "does-not-exist.ts");
  const diff = runCli("inspect", good.srcPath, "--diff", missing);
  assert.equal(diff.ok, false);
  assert.equal(diff.exitCode, 2);
  assert.match(diff.diagnostics[0].message, /does-not-exist\.ts/);
  assert.equal(runCli("inspect", good.srcPath, "--diff", good.srcPath).ok, true);
});

// ---- statements and bindings inside a handler ----

test("declarations the state machine cannot hold are refused instead of dropped", async () => {
  const cases: Record<string, string> = {
    "nested function": `function twice(x: number) { return x * 2; }\n  return twice(await ctx.step("a", () => input.n));`,
    class: `class Box { constructor(public v: number) {} }\n  return new Box(await ctx.step("a", () => input.n)).v;`,
    enum: `enum Mode { A, B }\n  return Mode.B + (await ctx.step("a", () => input.n));`,
    "for..of into a member": `const box = { x: 0 }; let sum = 0;\n  for (box.x of [1, 2]) sum += await ctx.step("a" + box.x, () => box.x);\n  return sum;`,
  };
  for (const [what, body] of Object.entries(cases)) {
    const d = await assertRefused(handler(body), "PREMIER_E106").catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
    assert.equal(d.start.line, what.startsWith("for") ? 2 : 1, `${what}: points at the statement`);
  }
});

test("catch with a destructuring pattern binds from the caught error", async () => {
  const native = await assertSameAsNative(
    handler(`
      try {
        await ctx.step("fail", () => { throw Object.assign(new Error("boom"), { code: "E_BOOM" }); });
        return "unreachable";
      } catch ({ message, code = "none", missing = input.n }) {
        const after = await ctx.step("report", () => message + "/" + code);
        return { after, missing };
      }
    `),
    { n: 3 },
  );
  assert.deepEqual(native, { ok: true, value: { after: "boom/E_BOOM", missing: 3 }, steps: ["fail", "report"] });
});

test("for..of evaluates its iterable once", async () => {
  const native = await assertSameAsNative(
    `function batch(state: { calls: number }) { state.calls++; return new Set(["a", "b", "c"]); }
     export const W = premier.durable({ name: "w" }, async (ctx, input: { n: number }) => {
       const state = { calls: 0 };
       const seen: string[] = [];
       for (const item of batch(state)) {
         seen.push(await ctx.step("s-" + item, () => item.toUpperCase()));
       }
       let last = "";
       for (last of seen) await ctx.step("t-" + last, () => last);
       return { calls: state.calls, seen, last };
     });`,
    { n: 0 },
  );
  assert.deepEqual(native, {
    ok: true,
    value: { calls: 1, seen: ["A", "B", "C"], last: "C" },
    steps: ["s-a", "s-b", "s-c", "t-A", "t-B", "t-C"],
  });
});

test("user identifiers that look like generated slot names keep their own values", async () => {
  const native = await assertSameAsNative(
    handler(`
      const e = "outer";
      const e$1 = "user";
      const $__t_1 = "mine";
      const $__log_2 = "also-mine";
      let inner = "";
      { const e = "inner"; inner = await ctx.step("a", () => e); }
      const list = [e, await ctx.step("b", () => input.n), (await ctx.step("c", () => null)) ?? "dflt"];
      return { e, e$1, $__t_1, $__log_2, inner, list };
    `),
    { n: 7 },
  );
  assert.deepEqual(native.ok && native.value, {
    e: "outer",
    e$1: "user",
    $__t_1: "mine",
    $__log_2: "also-mine",
    inner: "inner",
    list: ["outer", 7, "dflt"],
  });
});

// ---- the context parameter ----

test("the context parameter works under any name", async () => {
  const native = await assertSameAsNative(
    handler(
      `
      const ctx = { step: "not the context" };
      const a = await c.step("a", () => input.n + 1);
      await c.sleep("nap", "1s");
      const t0 = await c.now();
      const [x, y] = await c.all([c.step("x", () => a * 2), c.step("y", () => ctx.step)]);
      const decision = await c.waitEvent("wait", "go");
      return { a, x, y, decision, later: (await c.now()) >= t0, id: typeof c.uuid() };
    `,
      "c, input: { n: number }",
    ),
    { n: 1 },
    { events: { go: { approved: true } } },
  );
  assert.deepEqual(native.ok && native.value, { a: 2, x: 4, y: "not the context", decision: { approved: true }, later: true, id: "string" });
});

test("a destructured context parameter is refused, and the message says so", async () => {
  const d = await assertRefused(handler(`return await step("a", () => input.n);`, "{ step }, input: { n: number }"), "PREMIER_E107");
  assert.match(d.message, /destructur/i);
  assert.equal(d.start.line, 0);
});

// ---- deep nesting ----

test("deep nesting: what fits compiles and runs, what does not is a diagnostic, never a crash", async () => {
  // 1,500 nested blocks overflowed the compiler's main-thread stack before it ran on a big one.
  const depth = 1500;
  const nested = handler(`let v = 0;\n${"{".repeat(depth)} v = await ctx.step("a", () => input.n); ${"}".repeat(depth)}\n  return v + 1;`);
  // Only the compiled module is loaded: it is flat, while the source itself would overflow
  // Node's own parser stack on a small one, which is not what this checks.
  const { envelope, mod } = await compileSource(nested);
  assert.equal(envelope.ok, true, JSON.stringify(envelope.diagnostics));
  for (const evict of [false, true]) {
    assert.deepEqual(await runCompiled(mod!.W!, { n: 9 }, { evict }), { ok: true, value: 10, steps: ["a"] });
  }

  const tooDeep: Record<string, string> = {
    brackets: handler(`return ${"[".repeat(100_000)}input.n${"]".repeat(100_000)};`),
    blocks: handler(`${"{".repeat(50_000)} input.n; ${"}".repeat(50_000)}\n  return 1;`),
    "operator chain": handler(`return ${Array(30_000).fill("input.n").join(" + ")};`),
    "else-if ladder": handler(`if (input.n === 0) return 0;\n${Array.from({ length: 5_000 }, (_, i) => `  else if (input.n === ${i + 1}) return ${i + 1};`).join("\n")}\n  return -1;`),
    "unary chain": handler(`return ${"!".repeat(30_000)}input.n;`),
  };
  for (const [what, src] of Object.entries(tooDeep)) {
    const d = await assertRefused(src, "PREMIER_E108").catch((e: Error) => {
      throw new Error(`${what}: ${e.message}`);
    });
    assert.match(d.message, /nested/, what);
    const { srcPath } = await compileSource(src);
    for (const command of ["check", "inspect"]) {
      const res = runCli(command, srcPath);
      assert.equal(res.exitCode, 1, `${what}: ${command}`);
      assert.equal(res.diagnostics[0].code, "PREMIER_E108", `${what}: ${command}`);
    }
    fs.rmSync(srcPath);
  }
});
