// SPDX-License-Identifier: MIT OR Apache-2.0
// Run from the checkout root: node benchmarks/hosts.ts [--smoke | --matrix] [--ordinary]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { handle, type Engine, type Phase } from "./hosts-cell.ts";

const root = resolve(import.meta.dirname, "..");
const smoke = process.argv.includes("--smoke");
const ordinary = process.argv.includes("--ordinary");
const matrix = process.argv.includes("--matrix");
assert.ok(!(matrix && smoke), "choose either --smoke or --matrix");
const counts = smoke ? [1, 20] : matrix ? [1, 5, 10, 25, 50, 100, 250, 500, 1000, 10000] : [1, 500];
const trials = smoke ? 1 : 15;
const warmups = smoke ? 0 : 2;
const source = `
import { premier } from "${harnessImport("packages/core/src/index.ts")}";
export const Chain = premier.durable({ name: "host-chain" }, async (ctx, input: { steps: number }) => {
  let total = 0;
  for (let i = 0; i < input.steps; i++) {
    const item = await ctx.step("work", () => ({ index: i, tag: "step-" + i, checksum: (i * 2654435761) >>> 0 }));
    total = (total + item.checksum) >>> 0;
  }
  const gate = await ctx.waitEvent<{ bonus: number }>("resume", "go");
  return await ctx.step("final", () => ({ steps: input.steps, total: (total + gate.bonus) >>> 0 }));
});
`;
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const compilerBin = resolveCompilerBinary();
const normalizedCompilerBin = resolve(compilerBin);
const compilerProfile = normalizedCompilerBin.includes(`${sep}release${sep}`)
  ? "release"
  : normalizedCompilerBin.includes(`${sep}debug${sep}`)
    ? "debug"
    : "installed";
const compilerSha256 = sha256(readFileSync(compilerBin));
const { mod, srcPath, outPath, envelope } = await compileSource(source);
assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
const moduleSha256 = sha256(readFileSync(outPath));
const compiled = ordinary ? { ...mod.Chain, terminalSteps: undefined } : mod.Chain;
if (!ordinary) assert.ok(Object.keys(compiled.terminalSteps ?? {}).length, "missing final-step evaluator");
const optimizations = {
  terminalSteps: Object.keys(compiled.terminalSteps ?? {}).length > 0,
  dispatchSteps: Object.keys((compiled as { dispatchSteps?: Record<string, unknown> }).dispatchSteps ?? {}).length > 0,
  returnClears: /\breturnClears\s*:\s*(?:Object\.freeze\s*\(\s*)?\[/.test(compiled.step.toString()),
};
const native = (await import(pathToFileURL(srcPath).href)).Chain;
const quote = (path: string) => JSON.stringify(path.replaceAll("\\", "/"));
const bundle = await build({
  stdin: { resolveDir: root, contents: `
    import { createWorkerdStorageAdapter } from "./packages/runtime/src/index.ts";
    import { handle } from "./benchmarks/hosts-cell.ts";
    import { Chain } from ${quote(outPath)};
    const compiled = ${ordinary ? "{ ...Chain, terminalSteps: undefined }" : "Chain"};
    import { Chain as native } from ${quote(srcPath)};
    export class Cell {
      constructor(state) { this.state = state; }
      alarm() { throw new Error("Unexpected alarm in an untimed wait benchmark"); }
      async fetch(request) {
        return handle(createWorkerdStorageAdapter(this.state.storage), compiled, native, request);
      }
    }
    export default {
      fetch(request, env) {
        const key = new URL(request.url).pathname.slice(1);
        return env.CELLS.get(env.CELLS.idFromName(key)).fetch(request);
      }
    };
  ` },
  write: false, bundle: true, target: "esnext", platform: "neutral", format: "esm", external: ["node:*"],
});
const dir = mkdtempSync(join(root, "target", "hosts-"));
const options = {
  ...convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "hosts-worker.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_als"],
    durableObjects: { CELLS: { className: "Cell", useSQLite: true } },
  }),
  resourcePersistencePath: join(dir, "workerd"),
  logRequests: false,
};
const variants = [
  ["node", "premier"], ["workerd", "premier"], ["node", "replay"], ["workerd", "replay"],
] as const;
const samples = new Map<string, number[]>();

async function invoke(mf: Miniflare, host: "node" | "workerd", engine: Engine, phase: Phase, steps: number, trial: number) {
  const id = engine + "-" + steps + "-" + trial;
  const url = "http://bench.local/" + id;
  const init = { method: "POST", body: JSON.stringify({ engine, phase, input: { steps } }) };
  const start = performance.now();
  const storage = host === "node" ? openNodeSqliteStorage(join(dir, id + ".sqlite")) : undefined;
  try {
    const response = storage ? await handle(storage, compiled, native, new Request(url, init)) : await mf.dispatchFetch(url, init);
    const body = await response.text();
    const elapsed = performance.now() - start;
    assert.equal(response.status, 200, body.slice(0, 500));
    const value = JSON.parse(body);
    let total = 17;
    for (let i = 0; i < steps; i++) total = (total + Math.imul(i, 2654435761)) >>> 0;
    const result = { steps, total };
    if (phase === "park") assert.deepEqual(value, { receipts: steps, events: 0, status: "RUNNING" });
    if (phase === "verify") assert.deepEqual(value, { receipts: steps + 1, events: 1, status: "COMPLETED", result });
    if (phase === "resume") {
      assert.deepEqual(value, result);
      if (trial >= 0) {
        const label = [host, engine, steps].join("/");
        const row = samples.get(label) ?? [];
        row.push(elapsed);
        samples.set(label, row);
      }
    }
  } finally { storage?.close(); }
}

try {
  for (const phase of ["park", "resume", "verify"] as const) {
    const mf = new Miniflare(options);
    try {
      await mf.ready;
      for (let trial = -warmups; trial < trials; trial++) {
        const shift = (trial + warmups) % variants.length;
        const order = [...variants.slice(shift), ...variants.slice(0, shift)];
        for (const steps of trial % 2 ? [...counts].reverse() : counts) {
          for (const [host, engine] of order) await invoke(mf, host, engine, phase, steps, trial);
        }
      }
    } finally { await mf.dispose(); }
  }
  const rows = [...samples].map(([label, values]) => {
    assert.equal(values.length, trials);
    const sorted = [...values].sort((a, b) => a - b);
    const percentile = (p: number) => Number(sorted[Math.ceil(values.length * p) - 1].toFixed(4));
    return { label, p50Ms: percentile(0.5), p95Ms: percentile(0.95), samplesMs: values.map(n => Number(n.toFixed(4))) };
  });
  console.log(JSON.stringify({
    smoke,
    ordinary,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    compilerBinary: basename(compilerBin),
    compilerProfile,
    compilerSha256,
    bundleHash: compiled.bundleHash,
    moduleSha256,
    optimizations,
    trials,
    warmups,
    counts,
    verified: true,
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
