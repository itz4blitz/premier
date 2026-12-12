// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0012. Compile each bad source with a fresh strict project oracle, then
// exercise the production step barrier with code outside the compiler's view.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierUncompiledFrameError } from "../packages/core/src/index.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { loadBatchModule } from "../tests/e2e/compiler/harness.ts";

const driver = process.env.PREMIER_FUZZ_BATCH_BIN ?? join(dirname(resolveCompilerBinary()), "examples",
  process.platform === "win32" ? "fuzz_batch.exe" : "fuzz_batch");
type Result = { code?: string; diagnostics: { code: string }[] };
function compile(sources: string[]): Result[] {
  const input = sources.map(s => JSON.stringify(s)).join("\n") + "\n";
  const lines = execFileSync(driver, [], { input, encoding: "utf8", windowsHide: true, maxBuffer: 32 << 20 }).trim().split(/\r?\n/);
  assert.equal(lines.length, sources.length);
  return lines.map(line => JSON.parse(line) as Result);
}

const illegal = [
  ["E101", "await Promise.resolve(input);"],
  ["E203", "opaque(ctx);"],
  ["E204", "return this.value;"],
  ["E204", "return arguments[1];"],
  ["E211", "for await (const item of input) { return item; }"],
  ["E231", "await ctx.step('mutate', () => { input.x++; });"],
  ["E231", "try { await ctx.sleep('wait', 1); } finally { return input; }"],
  ["E240", "eval(input);"],
  ["E243", "return Date.now();"],
  ["E243", "return Math.random();"],
  ["E243", "return new Date();"],
  ["E243", "return crypto.randomUUID();"],
  ["E301", "const secret = new Request('https://example.org'); await ctx.sleep('w', 1); return secret.url;"],
  ["E301", "const body = new ReadableStream(); await ctx.sleep('w', 1); return body.locked;"],
  ["E301", "const fn = () => input; await ctx.sleep('w', 1); return fn();"],
] as const;

function workflow(seed: number, body: string): string {
  return `export const Flow = premier.durable({name:"case-${seed}"}, async (ctx, input) => { ${body} });`;
}
function rejection(seed: number): string {
  const nesting = Math.floor(seed / illegal.length);
  const body = illegal[seed % illegal.length][1].replaceAll("input", "arg" + nesting);
  const block = [
    `if (input.kind === ${nesting}) { ${body} }`,
    `try { ${body} } catch { throw new Error("failure"); }`,
    `switch (input.kind) { case ${nesting}: { ${body} } }`,
    `for (let i = 0; i < ${nesting + 1}; i++) { ${body} }`,
    `await ctx.sleep("before", ${nesting + 1}); { ${body} }`,
  ][nesting % 5];
  return workflow(seed, `const arg${nesting} = input; ${block}`);
}

const bad: string[] = [];
for (let base = 0; base < 1500; base += 75) {
  const results = compile(Array.from({length: 75}, (_, i) => rejection(base + i)));
  for (const [i, result] of results.entries()) {
    const code = "PREMIER_" + illegal[(base + i) % illegal.length][0];
    if (result.code || !result.diagnostics.some(d => d.code === code)) {
      bad.push(`seed ${base + i}: expected ${code}, got ${result.diagnostics.map(d => d.code)}\n${rejection(base + i)}`);
    }
  }
  if (bad.length) break;
}
assert.equal(bad.length, 0, bad.slice(0, 5).join("\n"));
console.log("PASS 1,500 rejected sources with expected diagnostics");

const calls = ["sleep", "step", "waitEvent", "now", "uuid", "random", "secret", "all", "race", "retry"];
const hops = [
  "", "await Promise.resolve();", "await {then(resolve: () => void) {resolve();}};",
  "await new Promise(resolve => queueMicrotask(() => resolve(null)));", "await Promise.resolve().then(() => 1);",
];
const rt = await createTestRuntime({ strictPurity: false });
try {
  for (let base = 0; base < 500; base += 50) {
    // Equivalent to a library receiving a context from untyped code at
    // runtime. The public entry point and the step are genuinely compiled.
    const results = compile(Array.from({ length: 50 }, (_, i) =>
      workflow(base + i, 'return await ctx.step("edge", async () => dependency());')));
    for (const [i, result] of results.entries()) {
      assert.ok(result.code, JSON.stringify(result.diagnostics));
      const seed = base + i;
      const method = calls[seed % calls.length];
      const access = ["leak", "Reflect.get({leak}, 'leak')", "(() => leak)()", "({leak}).leak", "[leak][0]"][Math.floor(seed / 50) % 5];
      const helper = `
        let leak: any;
        export function capture(value: unknown) { leak = value as any; }
        async function dependency() {
          ${hops[Math.floor(seed / 10) % hops.length]}
          const target = ${access};
          try {
            ${seed < 250 ? `target["${method}"]("op${seed}", 1)` : `Reflect.apply(target["${method}"], target, ["op${seed}", 1])`};
          } catch (error) { return [error.name, error.code]; }
          return null;
        }`;
      const mod = await loadBatchModule(result.code + "\n" + helper);
      const flow = mod.Flow;
      const run = await rt.start({ ...flow, step(frame, ctx, value, resumed) {
        (mod.capture as unknown as (v: unknown) => void)(ctx);
        return flow.step(frame, ctx, value, resumed);
      } }, null);
      const expected = new PremierUncompiledFrameError();
      assert.deepEqual(await run.result(), [expected.name, expected.code], `seed ${seed} allowed ${method}`);
    }
  }
} finally { rt.close(); }
console.log("PASS 500 untyped context escapes blocked by the production turn guard");
