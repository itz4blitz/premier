// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/wake-comparison.ts [--validation | --queue | --captures | --growth | --cells [--reverse]] [--promises] [--smoke] > report.json
// Diagnostic before/after pairs at one prior step. Replay has its own gates.
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { computeMigrationChainChecksum, defineAppMigrations } from "../packages/core/src/index.ts";
import { runCompiler } from "../packages/cli/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";
import type { TransitionStore } from "../packages/runtime/src/transition.ts";
import type { WorkflowHandle } from "../packages/testing/src/index.ts";

const cells = process.argv.includes("--cells");
const reverse = process.argv.includes("--reverse");
const validation = process.argv.includes("--validation");
const queue = process.argv.includes("--queue");
const growth = process.argv.includes("--growth");
const captures = growth || process.argv.includes("--captures");
assert.ok([validation, queue, captures, cells].filter(Boolean).length <= 1, "Choose one baseline");
const base = cells ? "8c83d27" : growth ? "65363d4" : captures ? "dde1ec9" : queue ? "31271a7" : validation ? "a584438" : "ab5664f";
const smoke = process.argv.includes("--smoke");
// Count promise initializations in a separate process from latency runs.
// Enabling async hooks changes scheduling overhead, so never report its times.
const countPromises = process.argv.includes("--promises");
let promises = 0;
const counter = countPromises ? createHook({ init(_id, type) { if (type === "PROMISE") promises++; } }) : undefined;
const repo = resolve(import.meta.dirname, "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 4e6 });
const previous = (path: string) => git("cat-file", "blob", base + ":" + path);
const sources = new Map([...(cells ? ["core/src/repo", "core/src/repo-bridge", "core/src/index", "runtime/src/repo", "runtime/src/schema"] : []),
  "testing/src/index", "runtime/src/index", "runtime/src/transition-driver",
  "runtime/src/transition", "runtime/src/transition-record", "runtime/src/transition-validation",
  "runtime/src/transition-sqlite-write", "runtime/src/dynamo-transitions", "cde/src/index"].map(name => {
  const path = "packages/" + name + ".ts";
  return [pathToFileURL(join(repo, path)).href, previous(path)];
}));
async function load() {
  const testing = await import("../packages/testing/src/index.ts");
  const runtime = await import("../packages/runtime/src/index.ts");
  const storage = await import("../packages/runtime/src/node-sqlite.ts");
  const worker = await import("../packages/runtime/src/transition-driver.ts");
  const core = await import("../packages/core/src/index.ts");
  return { ...testing, ...runtime, ...storage, ...worker, checksum: core.computeMigrationChainChecksum };
}
const current = await load();
const seen = new Set<string>();
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    return sources.has(r.url) ? { ...r, url: r.url + "?prior" } : r;
  },
  load(url, context, next) {
    if (!url.endsWith("?prior")) return next(url, context);
    const path = url.split("?")[0];
    const source = sources.get(path);
    assert.ok(source);
    seen.add(path);
    return { shortCircuit: true, format: "module-typescript", source };
  },
});
const prior = await load().finally(() => hooks.deregister());
assert.equal(seen.size, sources.size);
if (cells) assert.notEqual(prior.checksum, current.checksum);
assert.notEqual(prior.PremierCellRuntime, current.PremierCellRuntime);
assert.notEqual(prior.createTransitionWorker, current.createTransitionWorker);

// Pin the exact historical fixture and emitted bytes. Never time a replacement
// compiler plan against the old data under the same label.
async function fixture() {
  const source = previous("benchmarks/run.ts").match(/const STEP_CHAIN_SOURCE = `([^`]+)`;/)?.[1];
  assert.ok(source);
  const scope = join(root, "node_modules", "@premierdev");
  mkdirSync(scope, { recursive: true });
  symlinkSync(join(repo, "packages", "core"), join(scope, "core"), "junction");
  const input = join(root, "step-chain.ts"), output = join(root, "step-chain.compiled.ts");
  writeFileSync(input, source);
  const result = runCompiler(["compile", input, "--json", "-o", output]);
  assert.equal(result.exitCode, 0, result.stdout);
  const stepChainSha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
  assert.equal(stepChainSha256, JSON.parse(previous("benchmarks/transition-grouped-1.json")).moduleSha256);
  const chain: CompiledWorkflow = (await import(pathToFileURL(output).href)).StepChain;
  assert.ok(Object.keys(chain.terminalSteps ?? {}).length);
  return { chain, stepChainSha256 };
}

const clock = { now: () => 1000 }, id = "exec_1", payload = { bonus: 42 };
const check = { steps: 1, total: 42 };
let serial = 0;

// Keep migrations and background leases out of the measured interval. The miss
// control primes a different chain immediately before the measured reboot.
const history = (suffix: string) => defineAppMigrations(Array.from({ length: 64 }, (_, i) => ({
  version: i + 1, name: "migration_" + suffix + i,
  sql: "CREATE TABLE IF NOT EXISTS app_items(id INTEGER PRIMARY KEY)",
})));
const migrations = cells ? history("a") : [];
const other = cells ? history("b") : [];
if (cells) assert.notEqual(computeMigrationChainChecksum(migrations), computeMigrationChainChecksum(other));
type CellLoad = "empty" | "leases" | "history" | "miss";
function background(build: typeof current, load: CellLoad) {
  const memoryLeaseTable = new build.IsolateMemoryLeaseTable();
  // Hold the handles across all pairs. Finalizers must never reclaim live leases.
  const held = Array.from({ length: load === "leases" ? 512 : 0 }, (_, i) => {
    const release = memoryLeaseTable.acquireLease("other_" + i, 1, 1024, clock.now());
    assert.ok(release);
    return release;
  });
  return { load, held, options: { memoryLeaseTable, migrations: load === "history" || load === "miss" ? migrations : undefined } };
}
async function run(build: typeof current, driver: string, cache: string, workflow: CompiledWorkflow, input: { steps: number; note?: Uint8Array }, cell?: ReturnType<typeof background>) {
  const { createTestRuntime, PremierCellRuntime, openNodeSqliteStorage, createSqliteTransitionStore, createTransitionWorker } = build;
  const path = join(root, "cell-" + (++serial) + ".sqlite");
  const file = cache === "reopen";
  const rt = file ? undefined : await createTestRuntime(cell && { ...cell.options, clockStartMs: clock.now() });
  let latest: InstanceType<typeof PremierCellRuntime> | undefined;
  let storage = file ? openNodeSqliteStorage(path) : rt!.storage;
  try {
    const boot = () => {
      const engine = new PremierCellRuntime({ storage, clock, ...cell?.options });
      latest = engine;
      engine.register(workflow);
      engine.syncAlarm();
      return engine;
    };
    let store: TransitionStore | undefined, handle: WorkflowHandle | undefined;
    const worker = () => createTransitionWorker({ store: store!, workflows: [workflow], now: clock.now });
    if (driver === "worker") {
      store = createSqliteTransitionStore(storage);
      assert.equal((await worker().start(id, workflow.name, input)).phase, "waiting");
    } else if (file) {
      const engine = boot();
      engine.startExecution(id, workflow, input);
      assert.equal((await engine.driveTurn(id))?.waitKind, "WaitEvent");
    } else {
      handle = await rt!.start(workflow, input, { executionId: id });
      assert.equal(handle.status()?.waitKind, "WaitEvent");
    }
    if (input.note) {
      const sql = driver === "worker" ? "SELECT length(state) AS n FROM _premier_transition_state"
        : "SELECT length(slots_cde) AS n FROM _premier_fibers";
      assert.ok(Number(storage.get(sql)!.n) >= input.note.length, "missing live capture");
    }
    if (cell?.options.migrations) assert.equal((rt?.runtime ?? latest)!.lastAppSchemaTier, 2);
    if (cell?.load === "miss") build.checksum(other);
    if (cache === "cleared") storage.exec("SELECT 1");
    if (file) storage.close();
    promises = 0;
    counter?.enable();
    const start = performance.now();
    if (file) storage = openNodeSqliteStorage(path);
    let result: unknown;
    if (driver === "worker") {
      if (file) store = createSqliteTransitionStore(storage);
      result = (await worker().deliverEvent(id, "evt", "go", payload)).result;
    } else if (file) {
      result = (await boot().dispatchAndDrive(id, "go", payload)).state?.result;
    } else {
      await rt!.simulateEviction(handle);
      await rt!.deliverEvent(handle!, "go", payload);
    }
    const elapsed = countPromises ? promises : (performance.now() - start) * 1000;
    counter?.disable();
    assert.deepEqual(handle ? await handle.result() : result, check);
    if (driver === "worker") {
      assert.deepEqual((await worker().inspect(id)).result, check);
      assert.ok(await store!.event(id, "evt"));
      assert.equal(storage.get("SELECT COUNT(*) n FROM _premier_transition_steps WHERE result IS NOT NULL")!.n, 2);
    } else {
      assert.equal(storage.get("SELECT COUNT(*) n FROM _premier_steps WHERE status='COMPLETED' AND runs=1 AND attempts=1")!.n, 2);
    }
    if (cell) {
      const { held, options } = cell;
      assert.equal(options.memoryLeaseTable.totalBytes(), 1024 * held.length);
      assert.equal((rt?.runtime ?? latest)!.lastAppSchemaTier, options.migrations ? 1 : 0);
      if (file) {
        storage.close();
        storage = openNodeSqliteStorage(path);
        assert.equal(storage.getAlarm(), null);
        assert.equal(storage.get("PRAGMA synchronous")!.synchronous, 2);
        assert.equal(storage.get("PRAGMA journal_mode")!.journal_mode, "wal");
      } else assert.equal(rt!.storage.alarmAtMs, null);
      assert.equal(storage.get("SELECT count(*) n FROM _premier_schema_migrations WHERE scope='app'")!.n, options.migrations?.length ?? 0);
      assert.equal(storage.get("SELECT count(*) n FROM _premier_events WHERE consumed=1")!.n, 1);
      assert.equal(storage.get("SELECT status FROM _premier_executions")!.status, "COMPLETED");
    }
    return elapsed;
  } finally {
    counter?.disable();
    if (rt) rt.close();
    else storage.close();
  }
}

function percentile(samples: number[], p: number) {
  return +samples.toSorted((a, b) => a - b)[Math.ceil(p * samples.length) - 1].toFixed(2);
}
mkdirSync(join(repo, "target"), { recursive: true });
const root = mkdtempSync(join(repo, "target", "paired-"));
try {
  const { chain, stepChainSha256 } = await fixture();
  const ordinary = { ...chain, terminalSteps: undefined };
  type Latency = { p50: number; p95: number };
  const rows: { driver: string; cache: string; terminal: boolean; captureBytes?: number; load?: CellLoad; trials: number; warmups: number;
    before: Latency; after: Latency; medianSavings: number }[] = [];
  const report = { base, revision: git("rev-parse", "--short", "HEAD").trim(), date: new Date().toISOString(),
    node: process.version, sqlite: process.versions.sqlite, stepChainSha256, ...(cells && { reverse, liveLeases: 512, historyLength: migrations.length }), units: countPromises ? "PROMISE initializations" : "microseconds", smoke, rows };
  for (const cache of ["reused", "cleared", "reopen"]) {
    for (const driver of validation ? ["worker"] : cells ? ["full"] : ["full", "worker"]) {
      const cases: { terminal: boolean; captureBytes: number; load?: CellLoad }[] = cells
        ? (["empty", "leases", "history", "miss"] as const).flatMap(load =>
            (load === "empty" ? [true, false] : [false]).map(terminal => ({ load, terminal, captureBytes: 0 })))
        : captures
        ? [0, 1024, 65536].map(captureBytes => ({ terminal: false, captureBytes }))
        : [true, false].map(terminal => ({ terminal, captureBytes: 0 }));
      for (const { terminal, captureBytes, load } of cases) {
        const contexts = load ? [background(prior, load), background(current, load)] : undefined;
        // Keep the historical workflow and result. The extra bytes travel
        // inside req, which remains live across the wait and final callback.
        const input = captureBytes ? { steps: 1, note: new Uint8Array(captureBytes).fill(42) } : { steps: 1 };
        const trials = smoke ? 2 : countPromises ? 8 : cache === "reopen" ? 64 : cells ? 128 : 256;
        const warmups = smoke ? 0 : trials / 8;
        const samples: number[][] = [[], []];
        for (let i = -warmups; i < trials; i++) {
          for (const index of (i + Number(reverse)) % 2 ? [1, 0] : [0, 1]) {
            const t = await run(index ? current : prior, driver, cache, terminal ? chain : ordinary, input, contexts?.[index]);
            if (i >= 0) samples[index].push(t);
          }
        }
        for (const context of contexts ?? []) for (const release of context.held) release();
        const [before, after] = samples.map(a => ({ p50: percentile(a, .5), p95: percentile(a, .95) }));
        const medianSavings = percentile(samples[0].map((v, i) => v - samples[1][i]), .5);
        rows.push({ driver, cache, terminal, trials, warmups, before, after, medianSavings,
          ...(captures && { captureBytes, samples }), ...(cells && { load, samples }) });
      }
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
