// SPDX-License-Identifier: MIT OR Apache-2.0
// Diagnostic only. Keep worker-reopen.ts and the original one-commit replay unchanged.
// node benchmarks/intent-cost.ts [--smoke] [--reverse] > report.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { openNodeSqliteStorage, type NodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../packages/runtime/src/transition-driver.ts";
import { compileSource } from "../tests/e2e/compiler/harness.ts";
import { observe, summary } from "./dispatch-metrics.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";
import { source } from "./host-workflow.ts";
import { handle, type Phase } from "./hosts-cell.ts";
import { replayWithIntent } from "./intent-replay.ts";

const { mod, srcPath, outPath, envelope } = await compileSource(source);
assert.ok(mod?.Chain.terminalSteps, JSON.stringify(envelope.diagnostics));
const native: Parameters<typeof handle>[2] = (await import(pathToFileURL(srcPath).href)).Chain;
const wf = { ...mod.Chain, terminalSteps: undefined };
const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const here = import.meta.dirname;
const provenance = { ...premierProvenance(), node: process.version, sqlite: process.versions.sqlite,
  platform: process.platform, arch: process.arch, moduleSha256: sha(outPath), compilerSha256: sha(resolveCompilerBinary()),
  scriptSha256: sha(import.meta.filename), replaySha256: sha(join(here, "hosts-cell.ts")),
  intentSha256: sha(join(here, "intent-replay.ts")) };
const id = "example", now = () => 4_100_000_000_000;
const engines = ["replay", "intent", "worker"] as const;
type Engine = typeof engines[number];
const workerFor = (db: NodeSqliteStorage) =>
  createTransitionWorker({ store: createSqliteTransitionStore(db), workflows: [wf], now });

async function workerRequest(db: NodeSqliteStorage, request: Request) {
  const { phase, input } = await request.json() as { phase: Phase; input: { steps: number } };
  const worker = workerFor(db);
  if (phase === "resume") {
    const state = await worker.deliverEvent(id, "event-1", "go", { bonus: 17 });
    if (state.phase !== "completed") throw new Error("Worker failed to resume");
    return Response.json(state.result);
  }
  const parked = phase === "park";
  const state = parked ? await worker.start(id, wf.name, input) : await worker.inspect(id);
  assert.equal(state.phase, parked ? "waiting" : "completed");
  assert.equal(state.alarmAtMs, null);
  const receipts = db.get("SELECT count(*) AS n FROM _premier_transition_steps WHERE result IS NOT NULL")?.n;
  const events = db.get("SELECT count(*) AS n FROM _premier_transition_events")?.n;
  return Response.json({ receipts, events, status: parked ? "RUNNING" : "COMPLETED", result: state.result });
}

function expected(steps: number) {
  let total = 17;
  for (let i = 0; i < steps; i++) total = (total + Math.imul(i, 2654435761)) >>> 0;
  return { steps, total };
}

function requestInit(phase: Phase, steps: number) {
  return { method: "POST", body: JSON.stringify({ engine: "replay", phase, input: { steps } }) };
}
const url = "http://bench.local/approval";
const dir = mkdtempSync(join(here, "../target/intent-cost-"));
const trials = smoke ? 1 : 48, warmups = smoke ? 0 : 6;
const counts = smoke ? [1, 5] : [1, 5, 500];
const series = new Map<string, number[]>();
const diagnostics = new Map<string, ReturnType<typeof observe>>();
async function run(engine: Engine, steps: number, phase: Phase, i: number) {
  const key = engine + steps;
  const path = join(dir, key + "-" + i + ".sqlite");
  const init = requestInit(phase, steps);
  const t = performance.now();
  const db = openNodeSqliteStorage(path);
  try {
    const diagnostic = phase === "resume" && i < -warmups ? observe(db) : undefined;
    const req = new Request(url, init);
    const response = engine === "worker" ? await workerRequest(db, req) :
      engine === "intent" ? await replayWithIntent(db, native, req) : await handle(db, wf, native, req);
    const body = await response.text();
    const elapsed = performance.now() - t;
    assert.equal(response.status, 200);
    if (diagnostic) {
      assert.equal(diagnostic.writeCommits, engine === "replay" ? 1 : 2);
      assert.equal(diagnostic.autocommitWrites, 0);
      diagnostics.set(key, { ...diagnostic });
    }
    assert.equal(db.get("PRAGMA journal_mode")?.journal_mode, "wal");
    assert.equal(db.get("PRAGMA synchronous")?.synchronous, 2);
    assert.equal(db.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
    assert.equal(db.getAlarm(), null);
    const result = JSON.parse(body);
    if (phase === "park") assert.deepEqual(result, { receipts: steps, events: 0, status: "RUNNING" });
    else if (phase === "verify") assert.deepEqual(result,
      { receipts: steps + 1, events: 1, status: "COMPLETED", result: expected(steps) });
    else {
      assert.deepEqual(result, expected(steps));
      if (i >= 0) {
        const values = series.get(key) ?? [];
        values.push(elapsed);
        series.set(key, values);
      }
    }
  } finally { db.close(); }
}

try {
  // Interleave the three engines. Each occupies every position equally
  // often over 48 triples. Park all files before measuring any reopen.
  for (const phase of ["park", "resume", "verify"] as const) {
    for (let i = -warmups - 1; i < trials; i++) {
      for (const steps of (i % 2 ? counts.toReversed() : counts)) {
        for (let j = 0; j < engines.length; j++) {
          const offset = (j + i % 3 + 3) % 3;
          await run(engines[reverse ? 2 - offset : offset], steps, phase, i);
        }
      }
    }
  }
  const rows = counts.map(steps => ({ steps, ...Object.fromEntries(engines.map(name => {
    const samples = series.get(name + steps)!;
    assert.equal(samples.length, trials);
    return [name, { ...summary(samples), diagnostics: diagnostics.get(name + steps) }];
  })) }));
  console.log(JSON.stringify({ ...provenance, date: new Date().toISOString(), smoke, reverse, trials, warmups,
    timing: "WAL FULL reopen through response.text(), per-trial file. Close, checks and observed transactions excluded.",
    drivers: "Original one-commit replay, replay with an intent and ordinary portable worker. No network I/O.",
    rows }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
