// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/vercel/local.ts [--smoke]
// Local SDK restart paths with native SQLite settings. Different synchronous
// modes make this unsuitable for comparing equal power-loss guarantees.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";
import { compileSource } from "../../../tests/e2e/compiler/harness.ts";
import { bindings } from "../process-provider.ts";
import { historyApprovalSource, historyCases } from "../history.ts";
import { build } from "./build.ts";
import type { Job } from "./local-child.ts";

const smoke = process.argv.includes("--smoke");
const pairs = smoke ? 1 : 20, warmups = smoke ? 0 : 2;
const timeoutMs = 30_000;
const target = resolve(import.meta.dirname, "../../../target");
const child = new URL("./local-child.ts", import.meta.url);
const sha = (path: string | URL) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (name: string): string =>
  JSON.parse(readFileSync(join(import.meta.dirname, "node_modules", name, "package.json"), "utf8")).version;

// synchronous belongs to the SDK's own connection. Reading it on a separate
// verification connection would report the verifier's settings instead.
const driver = join(import.meta.dirname, "node_modules/@workflow/world-local/dist/db/index.js");
assert.match(readFileSync(driver, "utf8"), /PRAGMA synchronous = NORMAL/, "Recheck Local World durability settings");
process.env.WORKFLOW_TARGET_WORLD = "local";
const { workflowId, flow } = await build("approveHistory");
const { mod, outPath, envelope } = await compileSource(historyApprovalSource + '\nimport { provider } from "./bindings.ts";\n', bindings);
assert.ok(mod?.Approval, JSON.stringify(envelope.diagnostics));

type Times = { readyMs: number; approvalMs: number; totalMs: number };
type Outcome = { runId: string; keys: string[]; times?: Times };
type Message = { kind: "parked"; keys: string[]; runId: string } | { kind: "ready" } |
  { kind: "result"; result: number; key: string; approvalMs: number } | { kind: "verified" };
function launch(job: Job): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const label = job.engine + " " + job.phase;
    const start = performance.now();
    const worker = fork(child, [], { cwd: import.meta.dirname, stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
    let readyMs: number | undefined, outcome: Outcome | undefined, failure: unknown;
    const stop = (error: unknown) => {
      failure ??= error;
      if (worker.exitCode === null && !worker.killed) worker.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(Error(label + " timed out")), timeoutMs);
    worker.on("error", stop);
    worker.on("message", (m: Message) => {
      const elapsed = performance.now() - start;
      try {
        assert.ok(!outcome);
        if (m.kind === "parked") {
          assert.equal(job.phase, "park");
          assert.ok(m.runId && m.keys.length === job.priorSteps);
          outcome = { runId: m.runId, keys: m.keys };
          assert.ok(worker.kill("SIGKILL"));
        } else if (m.kind === "ready") {
          assert.ok(job.phase === "resume" && readyMs === undefined);
          readyMs = elapsed;
          worker.send("approve");
        } else if (m.kind === "result") {
          assert.ok(job.phase === "resume" && job.runId && readyMs !== undefined);
          assert.ok(m.approvalMs > 0 && elapsed >= readyMs + m.approvalMs);
          assert.equal(m.result, job.priorSteps + 42);
          outcome = { runId: job.runId, keys: [m.key], times: { readyMs, approvalMs: m.approvalMs, totalMs: elapsed } };
        } else {
          assert.ok(m.kind === "verified" && job.phase === "verify" && job.runId && job.keys);
          outcome = { runId: job.runId, keys: job.keys };
        }
      } catch (error) { stop(error); }
    });
    worker.once("close", (code, signal) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (!outcome || (job.phase === "park" ? !worker.killed || (!signal && code === 0) : code !== 0)) {
        reject(Error(label + " exited unexpectedly (" + code + ", " + signal + ")"));
      } else resolve(outcome);
    });
    worker.send(job);
  });
}

async function trial(engine: Job["engine"], priorSteps: number) {
  const dir = mkdtempSync(join(target, "local-restart-"));
  const job = { engine, priorSteps, id: randomUUID(), dir, modulePath: outPath, workflowId, flow };
  try {
    const parked = await launch({ ...job, phase: "park" });
    const file = join(dir, engine === "premier" ? "premier.db" : "world.db");
    assert.ok(statSync(file).size > 0);
    // No keys, prior results or workflow state pass to the replacement.
    const resumed = await launch({ ...job, phase: "resume", runId: parked.runId });
    const keys = [...parked.keys, ...resumed.keys];
    assert.equal(new Set(keys).size, priorSteps + 1, "Provider key reused across restart");
    await launch({ ...job, phase: "verify", runId: parked.runId, keys });
    const db = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal"); }
    finally { db.close(); }
    assert.ok(resumed.times);
    return resumed.times;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function summarize(trials: Times[]) {
  assert.equal(trials.length, pairs);
  function interval(key: keyof Times) {
    const sorted = trials.map(t => t[key]).sort((a, b) => a - b);
    return { p50Ms: sorted[Math.ceil(pairs * .5) - 1], p95Ms: sorted[Math.ceil(pairs * .95) - 1] };
  }
  return { ready: interval("readyMs"), approval: interval("approvalMs"), total: interval("totalMs"), trials };
}

const order = ["vercel", "premier"] as const;
const rows = [];
for (const { priorSteps, count } of historyCases) {
  const samples: Record<Job["engine"], Times[]> = { premier: [], vercel: [] };
  for (let i = -warmups; i < pairs; i++) {
    for (const engine of i % 2 ? order.toReversed() : order) {
      const times = await trial(engine, priorSteps);
      if (i >= 0) samples[engine].push(times);
    }
  }
  rows.push({ priorSteps, count, premier: summarize(samples.premier), vercel: summarize(samples.vercel) });
  console.log("Verified", pairs, "local restart pairs at", priorSteps, "prior steps");
}

const report = {
  date: new Date().toISOString(), smoke, verified: true, pairs, warmups, timeoutMs,
  node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
  workflow: version("workflow"), world: version("@workflow/world-local"), builder: version("@workflow/builders"),
  compilerSha256: sha(resolveCompilerBinary()), moduleSha256: sha(outPath), bundleHash: mod.Approval.bundleHash,
  workflowId, workflowSha256: sha(new URL("./workflow.ts", import.meta.url)), childSha256: sha(child),
  worldDriverSha256: sha(driver), payloadJsonBytes: Buffer.byteLength(JSON.stringify({ amount: 41, note: "a".repeat(1000) })),
  workload: "Local process restart only. Premier preview SQLite WAL FULL exclusive vs Workflow Local World SQLite WAL NORMAL. Different power-loss guarantees.",
  recovery: "Kill after active wait or committed hook, await exit, then fork a replacement. Local World re-enqueues active runs on start. One workflow per directory.",
  timing: "Ready and total include fork and IPC. Approval inside the replacement starts after checking the saved wait or hook, through deliverEvent or resumeHook and run.returnValue.",
  verification: "A third process checks the completed result, provider keys, receipts and single event. No provider calls before approval in the replacement or while verifying.",
  rows,
};
mkdirSync(join(target, "benchmarks"), { recursive: true });
const output = join(target, "benchmarks", "local-restart" + (smoke ? "-smoke" : "") + ".json");
writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log("Wrote", output);
