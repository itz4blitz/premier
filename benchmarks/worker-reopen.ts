// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/worker-reopen.ts [--require-wins | --smoke]
// The Node half of hosts.ts with the portable worker and the original replay handler.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage, type NodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../packages/runtime/src/transition-driver.ts";
import { loadArtifacts } from "./resume-artifacts.ts";
import { compileSource, writeModule } from "../tests/e2e/compiler/harness.ts";
import { source } from "./host-workflow.ts";
import { handle, type Input, type Phase } from "./hosts-cell.ts";

const smoke = process.argv.includes("--smoke");
assert.ok(!smoke || !process.argv.includes("--require-wins"), "a smoke test cannot establish a win");
const counts = smoke ? [1, 5] : [1, 5, 500], warmups = smoke ? 0 : 2, trials = smoke ? 1 : 15;
const drivers = ["terminal", "ordinary"] as const;
const engines = ["worker", "replay"] as const;
type Driver = typeof drivers[number];
type Engine = typeof engines[number];
type Native = Parameters<typeof handle>[2];
const id = "example", event = { bonus: 17 };
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const artifacts = loadArtifacts();
const compiler = artifacts?.compilerBinary ?? resolveCompilerBinary();
const compilerSha256 = artifacts?.compilerSha256 ?? sha(compiler);
async function loadChain() {
  if (!artifacts) {
    const { mod, srcPath, outPath, envelope } = await compileSource(source);
    assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
    return { chain: mod.Chain, srcPath, outPath };
  }
  const prepared = artifacts.read("host", source);
  const srcPath = writeModule(source, { "source.compiled.ts": prepared.code });
  const outPath = resolve(srcPath, "../source.compiled.ts");
  const chain: CompiledWorkflow = (await import(pathToFileURL(outPath).href)).Chain;
  assert.equal(chain.bundleHash, prepared.bundleHash);
  return { chain, srcPath, outPath };
}
const { chain, srcPath, outPath } = await loadChain();
const native: Native = (await import(pathToFileURL(srcPath).href)).Chain;
const workflows = { terminal: chain, ordinary: { ...chain, terminalSteps: undefined } };
assert.ok(Object.keys(chain.terminalSteps ?? {}).length, "missing pure evaluator");
const moduleSha256 = sha(outPath);

// Wrap only a separate untimed sample. Count callback executions, including
// checking that prior effects are skipped and the pure tail has no provider.
type Call = { label: string; key?: string };
function observe(ctx: unknown, calls: Call[]) {
  type Body = (s?: { idempotencyKey: string }) => unknown;
  const inner = ctx as { step(label: string, run: Body): unknown };
  return { ...inner, step: (label: string, run: Body) => inner.step(label, s => {
    calls.push({ label, key: s?.idempotencyKey });
    return run(s);
  }) };
}

async function workerRequest(storage: NodeSqliteStorage, wf: CompiledWorkflow, request: Request) {
  const { phase, input }: { phase: Phase; input: Input } = await request.json();
  const store = createSqliteTransitionStore(storage);
  const worker = createTransitionWorker({ store, workflows: [wf], now: () => 4_100_000_000_000 });
  if (phase === "resume") {
    const state = await worker.deliverEvent(id, "event-1", "go", event);
    if (state.phase !== "completed") throw new Error("Worker failed to resume");
    return Response.json(state.result);
  }
  const state = phase === "park" ? await worker.start(id, wf.name, input) : await worker.inspect(id);
  assert.equal(state.phase, phase === "park" ? "waiting" : "completed");
  if (phase === "park") assert.equal(state.event, "go");
  const receipts = storage.get("SELECT count(*) n FROM _premier_transition_steps WHERE result IS NOT NULL")?.n;
  const events = storage.get("SELECT count(*) n FROM _premier_transition_events")?.n;
  return Response.json({ receipts, events, status: state.phase === "waiting" ? "RUNNING" : "COMPLETED", result: state.result });
}

function expected(steps: number) {
  let total = event.bonus;
  for (let i = 0; i < steps; i++) total = (total + Math.imul(i, 2654435761)) >>> 0;
  return { steps, total };
}

const scopes = new Map<string, string>();
async function verifyWorker(db: NodeSqliteStorage, file: string, driver: Driver, phase: Phase, steps: number, calls?: Call[]) {
  const parked = phase === "park";
  const store = createSqliteTransitionStore(db);
  const row = await store.read(id);
  assert.ok(row?.state);
  assert.equal(row.epoch, 1);
  assert.equal(row.version, steps + 1 + (parked ? 0 : driver === "terminal" ? 1 : 2));
  assert.equal(row.alarmAtMs, null);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
  const head = decode(row.state, "STORAGE_LOCAL") as { scope: string; count: number; phase: string; result?: unknown };
  assert.equal(head.phase, parked ? "waiting" : "completed");
  assert.equal(head.count, steps + (parked ? 1 : 2));
  assert.ok(typeof head.scope === "string" && head.scope.length > 0);
  if (parked) scopes.set(file, head.scope);
  else {
    assert.equal(head.scope, scopes.get(file));
    assert.deepEqual(head.result, expected(steps));
    assert.deepEqual(decode((await store.event(id, "event-1"))!, "STORAGE_LOCAL"), event);
  }
  assert.equal(db.get("SELECT count(*) n FROM _premier_transition_events")?.n, Number(!parked));
  const receipts = db.all("SELECT step_key, result FROM _premier_transition_steps WHERE id=? ORDER BY rowid", [id]);
  assert.equal(receipts.length, steps + Number(!parked));
  for (const [i, receipt] of receipts.entries()) {
    // The wait consumes one operation number, but never writes a step receipt.
    assert.equal(receipt.step_key, head.scope + ":" + (i === steps ? i + 2 : i + 1));
    assert.deepEqual(decode(receipt.result as Uint8Array, "STORAGE_LOCAL"),
      i === steps ? expected(steps) : { index: i, tag: "step-" + i, checksum: Math.imul(i, 2654435761) >>> 0 });
  }
  if (calls) assert.deepEqual(calls.map(c => c.key), receipts.slice(0, calls.length).map(r => r.step_key));
}

const output = resolve(import.meta.dirname, "../target/benchmarks/worker-reopen" + (smoke ? "-smoke" : "") + ".json");
mkdirSync(resolve(import.meta.dirname, "../target/benchmarks"), { recursive: true });
const dir = mkdtempSync(join(import.meta.dirname, "../target/worker-reopen-"));
const observed = new Map<string, Call[]>();
const samples = new Map<string, number[]>();
async function invoke(driver: Driver, engine: Engine, phase: Phase, steps: number, trial: number) {
  const label = [driver, engine, steps].join("-");
  const file = join(dir, label + "-" + trial + ".sqlite");
  if (trial < -warmups && phase === "park") observed.set(label, []);
  const calls = trial < -warmups ? observed.get(label) : undefined;
  const base = workflows[driver];
  // Only the untimed diagnostic trial wraps callbacks. Replacing the
  // switch would invalidate its compiler proof, so observe the evaluator
  // itself on the terminal resume. All timed trials use base unchanged.
  let wf: CompiledWorkflow = base;
  let evaluations = 0;
  if (calls && engine === "worker") {
    if (driver === "terminal" && phase === "resume") {
      wf = { ...base, terminalSteps: Object.fromEntries(Object.entries(base.terminalSteps!).map(([pc, tail]) =>
        [pc, { ...tail, run(slots: Record<string, unknown>) { evaluations++; return tail.run(slots); } }])) };
    } else {
      wf = { ...base, step: (frame, ctx, val, has) => base.step(frame, observe(ctx, calls), val, has) };
    }
  }
  const replay: Native = calls ? { handler: (ctx, input) => native.handler(observe(ctx, calls), input) } : native;
  const url = "http://bench.local/" + label + "-" + trial;
  const init = { method: "POST", body: JSON.stringify({ engine, phase, input: { steps } }) };
  const start = performance.now();
  const db = openNodeSqliteStorage(file);
  try {
    const request = new Request(url, init);
    const response = engine === "worker" ? await workerRequest(db, wf, request) : await handle(db, wf, replay, request);
    const body = await response.text();
    const ms = performance.now() - start;
    assert.equal(response.status, 200, body.slice(0, 500));
    assert.equal(db.get("PRAGMA journal_mode")?.journal_mode, "wal");
    assert.equal(db.get("PRAGMA synchronous")?.synchronous, 2);
    assert.equal(db.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
    assert.equal(db.getAlarm(), null);
    const value = JSON.parse(body);
    if (phase === "park") assert.deepEqual(value, { receipts: steps, events: 0, status: "RUNNING" });
    if (phase === "verify") assert.deepEqual(value, { receipts: steps + 1, events: 1, status: "COMPLETED", result: expected(steps) });
    if (phase === "resume") {
      assert.deepEqual(value, expected(steps));
      if (trial >= 0) {
        const times = samples.get(label) ?? [];
        times.push(ms);
        samples.set(label, times);
      }
    }
    if (calls) {
      assert.equal(evaluations, Number(engine === "worker" && driver === "terminal" && phase === "resume"));
      const tail = phase !== "park" && (engine === "replay" || driver === "ordinary");
      assert.deepEqual(calls.map(c => c.label), Array(steps).fill("work").concat(tail ? ["final"] : []));
    }
    if (engine === "worker" && phase !== "resume") await verifyWorker(db, file, driver, phase, steps, calls);
  } finally { db.close(); }
}

function stats(label: string) {
  const values = samples.get(label)!;
  assert.equal(values.length, trials);
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(trials * p) - 1];
  return { p50Ms: at(0.5), p95Ms: at(0.95), samplesMs: values };
}

try {
  for (const phase of ["park", "resume", "verify"] as const) {
    for (let i = -warmups - 1; i < trials; i++) {
      for (const steps of i % 2 ? [...counts].reverse() : counts) {
        for (const driver of i % 2 ? [...drivers].reverse() : drivers) {
          for (const engine of i % 2 ? [...engines].reverse() : engines) await invoke(driver, engine, phase, steps, i);
        }
      }
    }
  }
  const rows = drivers.flatMap(driver => counts.map(steps => {
    const worker = stats([driver, "worker", steps].join("-"));
    const replay = stats([driver, "replay", steps].join("-"));
    const callbackCounts = Object.fromEntries(engines.map(engine =>
      [engine, observed.get([driver, engine, steps].join("-"))!.length]));
    return { driver, steps, worker, replay, callbackCounts,
      win: worker.p50Ms < replay.p50Ms && worker.p95Ms < replay.p95Ms };
  }));
  const wins = rows.filter(r => r.win).length;
  const profile = resolve(compiler).split(sep).at(-2);
  writeFileSync(output, JSON.stringify({
    date: new Date().toISOString(), node: process.version, sqlite: process.versions.sqlite,
    platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
    compilerBinary: basename(compiler), precompiled: artifacts?.precompiled,
    compilerProfile: artifacts?.compilerProfile ?? (profile === "debug" || profile === "release" ? profile : "installed"),
    compilerSha256, moduleSha256, bundleHash: chain.bundleHash,
    optimizations: { terminalSteps: "terminal only", dispatchSteps: !!Object.keys(chain.dispatchSteps ?? {}).length,
      returnClears: /\breturnClears\s*:/.test(chain.step.toString()) },
    timing: "WAL FULL file reopen through response.text(). Distinct file per sample. Close and checks excluded.",
    control: "hosts-cell.ts replay. Same compiled worker module with terminalSteps removed for ordinary delivery.",
    verification: "Park and second reopen verify durable results. Separate diagnostic pair counts callback invocations.",
    verified: true, counts, warmups, trials, wins, rows,
  }, null, 2) + "\n");
  console.log(smoke ? "Worker restart checks passed" : `Worker won ${wins}/${rows.length} at both p50 and p95. ${output}`);
  if (process.argv.includes("--require-wins") && wins !== rows.length) process.exitCode = 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
