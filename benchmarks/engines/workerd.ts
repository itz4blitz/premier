// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/workerd.ts [--smoke] [--ordinary]
// Local simulation only. Each phase starts workerd on the same temporary
// directory. Each timed request addresses a different, previously parked ID.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { compileSource } from "../../tests/e2e/compiler/harness.ts";
import { source } from "../host-workflow.ts";
import { worker } from "./workerd-cell.ts";

const smoke = process.argv.includes("--smoke");
const ordinary = process.argv.includes("--ordinary");
const pairs = smoke ? 1 : 100, warmups = smoke ? 0 : 12;
const counts = smoke ? [1, 16] : [1, 5, 16];
const engines = ["premier", "cloudflare"] as const;
type Engine = typeof engines[number];
type Phase = "park" | "waiting" | "resume" | "verify";
const root = resolve(import.meta.dirname, "../..");
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const compilerSha256 = sha(resolveCompilerBinary());
const { srcPath, outPath, mod, envelope } = await compileSource(source);
assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
assert.ok(Object.keys(mod.Chain.terminalSteps ?? {}).length, "missing final-step evaluator");
const bundle = await build({
  stdin: { contents: worker, resolveDir: root },
  alias: { "compiled-chain": outPath, "native-chain": srcPath },
  define: { ORDINARY: String(ordinary) },
  bundle: true, write: false, platform: "neutral", format: "esm", target: "esnext",
  external: ["node:*", "cloudflare:workers"],
});
const dir = mkdtempSync(join(root, "target", "workerd-engines-"));
const options = {
  ...convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "workerd-engines.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_als"],
    durableObjects: { CELLS: { className: "Cell", useSQLite: true } },
    workflows: { CHAIN: { name: "chain", className: "CloudChain" } },
  }),
  resourcePersistencePath: dir,
  logRequests: false,
};

const cursors = new Map<string, number>();
const samples = counts.map(priorSteps => ({
  priorSteps, premier: [] as number[], cloudflare: [] as number[], cloudflareAdmission: [] as number[],
}));
async function invoke(mf: Miniflare, phase: Phase, row: typeof samples[number], trial: number, engine: Engine) {
  const steps = row.priorSteps;
  const id = [engine, steps, trial + warmups].join("-");
  const url = "http://bench.local/" + id;
  const cursor = cursors.get(id);
  const init = phase === "waiting" ? { method: "GET" } : {
    method: "POST", body: JSON.stringify({ engine, phase, input: { steps }, cursor }),
  };
  const request = { ...init, headers: { "accept-encoding": "identity" }, signal: AbortSignal.timeout(60_000) };
  const start = performance.now();
  const response = await mf.dispatchFetch(url, request);
  const body = await response.text();
  const ms = performance.now() - start;
  assert.equal(response.status, 200, id + " " + phase + " " + body.slice(0, 500));
  const value = JSON.parse(body);
  if (phase !== "resume" && engine === "cloudflare") {
    assert.ok(Number.isSafeInteger(value.cursor) && value.cursor >= 0);
    if (phase === "park") cursors.set(id, value.cursor);
    else assert.equal(value.cursor, cursor, "Persisted wait changed");
    delete value.cursor;
  }
  if (phase === "park" || phase === "waiting") {
    assert.deepEqual(value, { receipts: steps, events: 0, status: "RUNNING" });
    return;
  }
  let total = 17;
  for (let i = 0; i < steps; i++) total = (total + Math.imul(i, 2654435761)) >>> 0;
  const result = { steps, total };
  if (phase === "verify") {
    assert.deepEqual(value, { receipts: steps + 1, events: 1, status: "COMPLETED", result });
    return;
  }
  assert.deepEqual(value, result);
  if (trial >= 0) {
    row[engine].push(ms);
    if (engine === "cloudflare") {
      const admission = response.headers.get("x-cloudflare-admission-ms");
      assert.ok(admission && Number.isFinite(Number(admission)) && Number(admission) >= 0);
      row.cloudflareAdmission.push(Number(admission));
    }
  }
}

function stats(samplesMs: number[], coarse = false) {
  assert.equal(samplesMs.length, pairs);
  assert.ok(samplesMs.every(ms => Number.isFinite(ms) && (coarse ? ms >= 0 : ms > 0)));
  const sorted = samplesMs.toSorted((a, b) => a - b);
  return { p50Ms: sorted[Math.ceil(pairs * .5) - 1], p95Ms: sorted[Math.ceil(pairs * .95) - 1], samplesMs };
}

try {
  for (const phase of ["park", "waiting", "resume", "verify"] as const) {
    const mf = new Miniflare(options);
    try {
      await mf.ready;
      for (let i = -warmups; i < pairs; i++) {
        for (const row of i % 2 ? [...samples].reverse() : samples) {
          for (const engine of i % 2 ? [...engines].reverse() : engines) await invoke(mf, phase, row, i, engine);
        }
      }
    } finally { await mf.dispose(); }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }

const miniflare = JSON.parse(readFileSync(join(root, "node_modules/miniflare/package.json"), "utf8"));
const output = join(root, "target/benchmarks", "workerd-engines" + (ordinary ? "-ordinary" : "") + (smoke ? "-smoke" : "") + ".json");
mkdirSync(join(root, "target/benchmarks"), { recursive: true });
writeFileSync(output, JSON.stringify({
  date: new Date().toISOString(), smoke, ordinary, verified: true, pairs, warmups,
  command: "node benchmarks/engines/workerd.ts" + (smoke ? " --smoke" : "") + (ordinary ? " --ordinary" : ""),
  node: process.version, platform: process.platform, arch: process.arch,
  miniflare: miniflare.version, workerd: miniflare.dependencies.workerd,
  compilerSha256, moduleSha256: sha(outPath), bundleHash: mod.Chain.bundleHash,
  terminalSteps: !ordinary,
  environment: "Local simulation. Full Premier cell on a SQLite Durable Object vs Cloudflare Workflows in Miniflare.",
  timing: "First request per ID after workerd restart through response.text(). Identity encoding, alternating pair order. Startup excluded.",
  completion: "Premier dispatchAndDrive returns inline. Cloudflare get, sendEvent and subscribe from saved wait cursor through workflow_completed.",
  cloudflareAdmission: "Coarse Worker clock from get through sendEvent, excluding transport to the caller. No separate Premier acknowledgement.",
  verification: "Park, restart to check persisted wait, restart to resume, restart to check receipts, event count and output.",
  rows: samples.map(row => ({ priorSteps: row.priorSteps, premier: stats(row.premier),
    cloudflare: stats(row.cloudflare), cloudflareAdmission: stats(row.cloudflareAdmission, true) })),
}, null, 2) + "\n");
console.log("Local workerd engine " + (smoke ? "smoke " : "") + "checks passed. " + output);
