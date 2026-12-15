// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/vercel/burst.ts [--smoke] [--full]
// Warm, already waiting executions. All three engines use their own live
// connection and distinct database. Compare the SDKs at their native settings.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decode } from "../../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { createGroupedSqliteTransitionStore } from "../../../packages/runtime/src/sqlite-group.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../../../packages/runtime/src/transition-driver.ts";
import { compileSource } from "../../../tests/e2e/compiler/harness.ts";
import { bindings, bindProvider } from "../process-provider.ts";
import { historyApprovalSource } from "../history.ts";
import { premierProvenance } from "../premier-provenance.ts";
import { build } from "./build.ts";
import { openWorkflowBurst, verifyWorkflowBurst } from "./burst-world.ts";

const smoke = process.argv.includes("--smoke");
const full = process.argv.includes("--full");
const cell = full ? await import("./burst-cell.ts") : undefined;
const provenance = full ? premierProvenance() : undefined;
const peer = full ? "full" : "grouped";
const widths = [1, 32], pairs = smoke ? 1 : 24, warmups = smoke ? 0 : 6;
const groupSize = 32, payloadJsonBytes = 1024;
const target = resolve(import.meta.dirname, "../../../target");
const sha = (path: string | URL) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (name: string): string =>
  JSON.parse(readFileSync(join(import.meta.dirname, "node_modules", name, "package.json"), "utf8")).version;
const driver = join(import.meta.dirname, "node_modules/@workflow/world-local/dist/db/index.js");
// The synchronous setting is connection-local. Check the implementation used
// to open the live writer, since a separate read connection cannot observe it.
assert.match(readFileSync(driver, "utf8"), /PRAGMA synchronous = NORMAL/);
process.env.WORKFLOW_TARGET_WORLD = "local";
const { workflowId, flow } = await build("approveHistory");
const { mod, outPath, envelope } = await compileSource(historyApprovalSource + '\nimport { provider } from "./bindings.ts";\n', bindings);
assert.ok(mod?.Approval, JSON.stringify(envelope.diagnostics));

interface Input { amount: number; note: string }
interface Receiver {
  park(ids: string[]): Promise<string[]>;
  deliver(id: string, runId: string, input: Input): Promise<unknown>;
  close(): Promise<void>;
}
interface Job { id: string; runId: string; key: string; amount: number }
const calls = new Map<number, string>(), keys = new Set<string>();
async function provider(key: string, amount: number, attempt: number) {
  assert.equal(attempt, 1);
  assert.ok(key && !key.includes("undefined") && !keys.has(key), "Duplicate or missing provider key");
  assert.ok(!calls.has(amount), "Repeated approval");
  keys.add(key);
  calls.set(amount, key);
  return amount + 1;
}
const { Approval } = await bindProvider(outPath, provider);
if (full) {
  assert.equal(Object.keys(Approval.dispatchSteps ?? {}).length, 0);
  assert.equal(Object.keys(Approval.guardedDispatchSteps ?? {}).length, 1, "Rebuild the compiler for guarded dispatch");
}
function input(amount: number): Input {
  const event = { amount, note: "" };
  event.note = "a".repeat(payloadJsonBytes - Buffer.byteLength(JSON.stringify(event)));
  assert.equal(Buffer.byteLength(JSON.stringify(event)), payloadJsonBytes);
  return event;
}
function openFile(path: string) {
  const db = openNodeSqliteStorage(path);
  assert.equal(db.get("PRAGMA journal_mode")?.journal_mode, "wal");
  assert.equal(db.get("PRAGMA synchronous")?.synchronous, 2);
  assert.equal(db.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
  return db;
}
function openPremier(path: string, grouped: boolean): Receiver {
  const db = openFile(path);
  const store = grouped ? createGroupedSqliteTransitionStore(db, groupSize) : createSqliteTransitionStore(db);
  const worker = createTransitionWorker({ store, workflows: [Approval] });
  return {
    async park(ids) {
      const waits = await Promise.all(ids.map(id => worker.start(id, Approval.name, 0)));
      for (const wait of waits) {
        assert.equal(wait.phase, "waiting");
        assert.equal(wait.event, "approval");
      }
      return ids;
    },
    async deliver(id, _, event) { return (await worker.deliverEvent(id, id, "approval", event)).result; },
    async close() { db.close(); },
  };
}
async function verifyPremier(path: string, jobs: Job[]) {
  const db = openFile(path);
  try {
    const store = createSqliteTransitionStore(db);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
    assert.equal(db.get("SELECT count(*) n FROM _premier_transition_events")?.n, jobs.length);
    assert.equal(db.get("SELECT count(*) n FROM _premier_transition_steps")?.n, jobs.length);
    for (const { id, key, amount } of jobs) {
      const state = await worker.inspect(id);
      assert.equal(state.phase, "completed");
      assert.equal(state.count, 2);
      assert.equal(state.alarmAtMs, null);
      assert.equal(state.result, amount + 1);
      const event = await store.event(id, id), receipt = await store.step(id, key);
      assert.ok(event && receipt?.result);
      assert.deepEqual(decode(event, "STORAGE_LOCAL"), input(amount));
      assert.equal(decode(receipt.result, "STORAGE_LOCAL"), state.result);
    }
  } finally { db.close(); }
}

async function measure(engine: Receiver, amounts: number[], jobs: Job[]) {
  const ids = amounts.map(() => randomUUID()), events = amounts.map(input);
  const runIds = await engine.park(ids);
  assert.equal(new Set(runIds).size, ids.length);
  assert.equal(calls.size, 0);
  const release = performance.now();
  const results = await Promise.all(ids.map(async (id, i) => {
    const start = performance.now();
    const value = await engine.deliver(id, runIds[i], events[i]);
    return { value, offsetMs: start - release, latencyMs: performance.now() - start };
  }));
  assert.equal(calls.size, ids.length);
  const requests = results.map(({ value, ...time }, i) => {
    const amount = amounts[i], key = calls.get(amount);
    assert.equal(value, amount + 1);
    assert.ok(key);
    jobs.push({ id: ids[i], runId: runIds[i], key, amount });
    return time;
  });
  calls.clear();
  return { makespanMs: Math.max(...requests.map(r => r.offsetMs + r.latencyMs)), requests };
}

function stats(values: number[]) {
  assert.ok(values.length && values.every(n => Number.isFinite(n) && n > 0));
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50: at(.50), p95: at(.95) };
}
type Burst = Awaited<ReturnType<typeof measure>>;
function summarize(timings: Burst[], width: number) {
  const bursts = timings.slice(warmups);
  assert.equal(bursts.length, pairs);
  const requests = bursts.flatMap(b => b.requests);
  assert.equal(requests.length, pairs * width);
  return {
    completed: requests.length,
    makespanMs: stats(bursts.map(b => b.makespanMs)),
    latencyMs: stats(requests.map(r => r.latencyMs)),
    fromReleaseMs: stats(requests.map(r => r.offsetMs + r.latencyMs)),
    aggregateRequestsPerSecond: requests.length * 1000 / bursts.reduce((total, b) => total + b.makespanMs, 0),
    warmupBursts: timings.slice(0, warmups), bursts,
  };
}


const orders = [
  ["premier", "peer", "workflow"], ["workflow", "peer", "premier"],
  ["peer", "workflow", "premier"], ["premier", "workflow", "peer"],
  ["workflow", "premier", "peer"], ["peer", "premier", "workflow"],
] as const;
type Engine = typeof orders[number][number];

async function run(dir: string) {
  const premier = join(dir, "premier.db"), peerFile = join(dir, peer + ".db"), workflow = join(dir, "world");
  const jobs: Record<Engine, Job[]> = { premier: [], peer: [], workflow: [] };
  const rows = [];
  const engines = {
    workflow: await openWorkflowBurst(workflow, flow, workflowId, provider),
    premier: openPremier(premier, false), peer: cell ? cell.openCellBurst(peerFile, Approval) : openPremier(peerFile, true),
  };
  try {
    let amount = 1000;
    for (const width of widths) {
      const samples: Record<Engine, Burst[]> = { premier: [], peer: [], workflow: [] };
      for (let n = 0; n < pairs + warmups; n++) {
        const inputs = Array.from({ length: width }, () => amount++);
        for (const engine of orders[n % orders.length]) {
          const deadline = Promise.withResolvers<never>();
          const timer = setTimeout(() => deadline.reject(Error(engine + " timed out at width " + width)), 30_000);
          try {
            samples[engine].push(await Promise.race([measure(engines[engine], inputs, jobs[engine]), deadline.promise]));
          } finally { clearTimeout(timer); }
        }
      }
      rows.push({ width, premier: summarize(samples.premier, width), [peer]: summarize(samples.peer, width),
        workflow: summarize(samples.workflow, width) });
      console.log("Completed width", width, "with", pairs, "measured bursts per engine");
    }
  } finally { await Promise.all(Object.values(engines).map(engine => engine.close())); }
  const expected = widths.reduce((n, w) => n + w * (pairs + warmups), 0);
  for (const batch of Object.values(jobs)) assert.equal(batch.length, expected);
  assert.equal(keys.size, expected * 3);
  await verifyPremier(premier, jobs.premier);
  if (cell) await cell.verifyCellBurst(peerFile, Approval, jobs.peer, input);
  else await verifyPremier(peerFile, jobs.peer);
  await verifyWorkflowBurst(workflow, jobs.workflow);
  assert.equal(calls.size, 0, "Unexpected provider work during verification");
  const db = new DatabaseSync(join(workflow, "world.db"), { readOnly: true });
  try { assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal"); }
  finally { db.close(); }
  return rows;
}

const dir = mkdtempSync(join(target, "burst-world-"));
try {
  const rows = await run(dir);
  const report = {
    date: new Date().toISOString(), smoke, verified: true, widths, pairs, warmups, payloadJsonBytes,
    ...(full ? { comparison: "full", ...provenance, benchmarkSha256: sha(new URL(import.meta.url)),
      cellSha256: sha(new URL("./burst-cell.ts", import.meta.url)),
      dispatchHintCount: Object.keys(Approval.dispatchSteps ?? {}).length,
      guardedDispatchHintCount: Object.keys(Approval.guardedDispatchSteps ?? {}).length } : { groupSize }),
    node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
    workflow: version("workflow"), world: version("@workflow/world-local"), builder: version("@workflow/builders"),
    compilerSha256: sha(resolveCompilerBinary()), moduleSha256: sha(outPath), bundleHash: Approval.bundleHash,
    workflowId, workflowSha256: sha(new URL("./workflow.ts", import.meta.url)), worldDriverSha256: sha(driver),
    settings: { premier: "WAL FULL", ...(full && { full: "WAL FULL" }), workflow: "WAL NORMAL" },
    workload: full ? "Warm waiting workflows. One in-process increment. Six permutations of Premier preview, full runtime and Workflow Local World. One file per engine."
      : "Warm waiting workflows. One in-process increment. Six permutations of ordinary Premier preview, grouped preview and Workflow Local World. One file per engine.",
    timing: full ? "Approval to completed result. Premier dispatchAndDrive or preview deliverEvent. Workflow resumeHook plus live returnValue. Record issue offsets and completion from common release."
      : "Invocation to completed result, including queue delays. Workflow resumeHook plus live returnValue. Premier deliverEvent. Common release through the final response for burst time.",
    verification: "Verify each provider call and unique key, then reopen all stores to check completed runs, results, events and step receipts.",
    rows,
  };
  mkdirSync(join(target, "benchmarks"), { recursive: true });
  const output = join(target, "benchmarks", "local-burst" + (full ? "-full" : "") + (smoke ? "-smoke" : "") + ".json");
  writeFileSync(output, JSON.stringify(report, null, 2).replace(
    /"requests": (\[[^\]]*\])/g, (_, data) => '"requests": ' + JSON.stringify(JSON.parse(data)),
  ) + "\n");
  console.log("Verified all three engines on reopen. Wrote", output);
} finally { rmSync(dir, { recursive: true, force: true }); }
