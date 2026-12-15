// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/transition-comparison.ts [--smoke]
// Local, paired experiments only. The compact protocol handles a subset of
// workflows. This experiment is independent of the replay and SQL budget gates.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierCellRuntime, SqliteStatements, type CellStorageAdapter, type CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker, openTransitionExecution } from "../packages/runtime/src/transition-driver.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";

const smoke = process.argv.includes("--smoke");
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const compilerSha256 = sha256(resolveCompilerBinary());
const id = "transition";
const clock = { now: () => 4_100_000_000_000 };
const payload = { n: 2 };
const engines = ["full", "compact", "worker"] as const;
type Engine = typeof engines[number];
type Mode = "memory-cleared" | "node-reopen";

async function compile(effects: number) {
  const tail = effects ? Array.from({ length: effects }, (_, i) =>
    `const r${i} = await ctx.step("effect-${i}", s => effect(${i ? "r" + (i - 1) : "prior + gate.n"}, s.idempotencyKey));`
  ).join("\n") + `\nreturn r${effects - 1};` : 'return await ctx.step("pure", () => prior + gate.n);';
  const { mod, envelope, outPath } = await compileSource(`
    import { premier } from "${harnessImport("packages/core/src/index.ts")}";
    export const calls: string[] = [];
    function effect(value: number, key: string) {
      calls.push(key);
      return value + 1;
    }
    export const Chain = premier.durable({ name: "transition-${effects}" }, async ctx => {
      const prior = await ctx.step("prior", s => effect(39, s.idempotencyKey));
      const gate = await ctx.waitEvent<{ n: number }>("gate", "go");
      ${tail}
    });
  `);
  assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
  const workflow = mod.Chain;
  assert.equal(Object.keys(workflow.dispatchSteps ?? {}).length, effects || 1);
  assert.equal(Object.keys(workflow.terminalSteps ?? {}).length, effects ? 0 : 1);
  const calls = mod.calls as unknown;
  assert.ok(Array.isArray(calls));
  return { workflow, calls: calls as string[], effects, moduleSha256: sha256(outPath) };
}
type Fixture = Awaited<ReturnType<typeof compile>>;

// Separate untimed pass. total_changes detects writes through RETURNING,
// excluding a no-op DELETE and nested savepoints from the commit count.
function observe(storage: CellStorageAdapter) {
  assert.ok(storage instanceof SqliteStatements);
  const changes = storage.db.prepare("SELECT total_changes() AS n");
  const count = () => Number(changes.get()!.n);
  const stats = { sqlCalls: 0, writeCommits: 0, bootstrapWriteCommits: 0, unchangedTransactions: 0 };
  const transaction = storage.transactionSync.bind(storage);
  storage.transactionSync = <T>(fn: () => T) => {
    if (storage.db.isTransaction) return transaction(fn);
    const before = count();
    const result = transaction(fn);
    if (count() !== before) stats.writeCommits++;
    else stats.unchangedTransactions++;
    return result;
  };
  for (const method of ["get", "run", "all", "exec"] as const) {
    const query = storage[method].bind(storage);
    Object.defineProperty(storage, method, { value(sql: string, params?: unknown[]) {
      stats.sqlCalls++;
      if (storage.db.isTransaction) return query(sql, params);
      const before = count();
      const result = query(sql, params);
      if (count() !== before) stats.writeCommits++;
      return result;
    } });
  }
  return stats;
}

function full(storage: CellStorageAdapter, workflow: CompiledWorkflow) {
  const runtime = new PremierCellRuntime({ storage, clock });
  runtime.register(workflow);
  runtime.syncAlarm();
  return runtime;
}

function compact(storage: CellStorageAdapter, workflow: CompiledWorkflow) {
  return openTransitionExecution({ store: createSqliteTransitionStore(storage), workflow, id, now: clock.now });
}

function worker(storage: CellStorageAdapter, workflow: CompiledWorkflow) {
  return createTransitionWorker({ store: createSqliteTransitionStore(storage), workflows: [workflow], now: clock.now });
}

async function verify(storage: CellStorageAdapter, engine: Engine, { calls, effects, workflow }: Fixture) {
  const n = 1 + (effects || 1);
  const receipts = storage.all(engine !== "full"
    ? "SELECT step_key AS k, result FROM _premier_transition_steps ORDER BY rowid"
    : "SELECT idempotency_key AS k, result_cde AS result, runs, attempts, status FROM _premier_steps ORDER BY rowid");
  assert.equal(receipts.length, n);
  assert.equal(calls.length, 1 + effects);
  assert.equal(new Set(receipts.map(r => r.k)).size, n);
  assert.ok(receipts.every(r => typeof r.k === "string" && r.k.length > 0));
  // The pure terminal evaluator produces a receipt without a provider call.
  assert.deepEqual(receipts.slice(0, calls.length).map(r => r.k), calls);
  for (const [index, receipt] of receipts.entries()) {
    assert.equal(decode(receipt.result as Uint8Array, "STORAGE_LOCAL"), !index ? 40 : 42 + (effects ? index : 0));
  }
  if (engine !== "full") {
    const store = createSqliteTransitionStore(storage);
    const row = await store.read(id);
    assert.equal(row?.epoch, engine === "compact" ? 2 : 1, "only explicit takeover advances the epoch");
    assert.equal(row?.alarmAtMs, null);
    assert.deepEqual(decode((await store.event(id, "event-1"))!, "STORAGE_LOCAL"), payload);
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
    const snapshot = await createTransitionWorker({ store, workflows: [workflow], now: clock.now }).inspect(id);
    assert.equal(snapshot?.phase, "completed");
    assert.equal(snapshot?.result, 42 + effects);
  } else {
    assert.ok(receipts.every(r => r.status === "COMPLETED" && r.runs === 1 && r.attempts === 1));
    const events = storage.all("SELECT consumed, payload_cde FROM _premier_events");
    assert.equal(events.length, 1);
    assert.equal(events[0].consumed, 1);
    assert.deepEqual(decode(events[0].payload_cde as Uint8Array, "STORAGE_LOCAL"), payload);
    const state = full(storage, workflow).getExecutionState(id);
    assert.equal(state?.status, "COMPLETED");
    assert.equal(state.result, 42 + effects);
  }
}

let serial = 0;
async function trial(dir: string, fixture: Fixture, engine: Engine, mode: Mode, diagnostic: boolean) {
  const { workflow, calls, effects } = fixture;
  const file = join(dir, `${++serial}.sqlite`);
  const memory = mode === "memory-cleared" ? await createTestRuntime() : undefined;
  let storage = memory?.storage ?? openNodeSqliteStorage(file);
  calls.length = 0;
  try {
    if (engine === "worker") {
      const rt = worker(storage, workflow);
      assert.equal((await rt.start(id, workflow.name, {})).phase, "waiting");
    } else if (engine === "compact") {
      const rt = await compact(storage, workflow);
      assert.equal((await rt.start({})).phase, "waiting");
    } else {
      const rt = full(storage, workflow);
      rt.startExecution(id, workflow, {});
      assert.equal((await rt.driveTurn(id))?.waitKind, "WaitEvent");
    }
    assert.equal(calls.length, 1);
    if (memory) storage.exec("SELECT 1");
    else storage.close();
    const start = performance.now();
    if (!memory) storage = openNodeSqliteStorage(file);
    const stats = diagnostic ? observe(storage) : undefined;
    if (diagnostic && !memory) {
      assert.ok(storage instanceof SqliteStatements);
      assert.equal(storage.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
      assert.equal(storage.db.prepare("PRAGMA synchronous").get()?.synchronous, 2);
    }
    let elapsed: number;
    if (engine === "worker") {
      const rt = worker(storage, workflow);
      if (stats) stats.bootstrapWriteCommits = stats.writeCommits;
      const result = await rt.deliverEvent(id, "event-1", "go", payload);
      elapsed = performance.now() - start;
      assert.equal(result.phase, "completed");
      assert.equal(result.result, 42 + effects);
    } else if (engine === "compact") {
      const rt = await compact(storage, workflow);
      if (stats) stats.bootstrapWriteCommits = stats.writeCommits;
      const result = await rt.deliverEvent("event-1", "go", payload);
      elapsed = performance.now() - start;
      assert.equal(result.phase, "completed");
      assert.equal(result.result, 42 + effects);
    } else {
      const rt = full(storage, workflow);
      if (stats) stats.bootstrapWriteCommits = stats.writeCommits;
      const { woke, state } = await rt.dispatchAndDrive(id, "go", payload);
      elapsed = performance.now() - start;
      assert.ok(woke && state?.status === "COMPLETED");
      assert.equal(state.result, 42 + effects);
    }
    const counts = stats && { ...stats };
    if (!memory) {
      storage.close();
      storage = openNodeSqliteStorage(file);
    }
    await verify(storage, engine, fixture);
    return { ms: Number(elapsed.toFixed(6)), counts };
  } finally { storage.close(); }
}

const dir = mkdtempSync(join(import.meta.dirname, "..", "target", "transition-"));
const rows = [];
try {
  for (const effects of [0, 1, 3]) {
    const fixture = await compile(effects);
    for (const mode of ["memory-cleared", "node-reopen"] as const) {
      const warmups = smoke ? 0 : mode === "node-reopen" ? 8 : 16;
      const trials = smoke ? 2 : mode === "node-reopen" ? 48 : 162;
      const counts: Partial<Record<Engine, ReturnType<typeof observe>>> = {};
      const pairsMs: Record<Engine, number>[] = [];
      for (let i = -warmups - 1; i < trials; i++) {
        const pair = { full: 0, compact: 0, worker: 0 };
        const shift = (i % engines.length + engines.length) % engines.length;
        for (const engine of [...engines.slice(shift), ...engines.slice(0, shift)]) {
          const result = await trial(dir, fixture, engine, mode, i === -warmups - 1);
          if (result.counts) counts[engine] = result.counts;
          pair[engine] = result.ms;
        }
        if (i >= 0) pairsMs.push(pair);
      }
      const summary = (engine: Engine) => {
        const sorted = pairsMs.map(pair => pair[engine]).sort((a, b) => a - b);
        const at = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(4));
        return { p50Ms: at(0.5), p95Ms: at(0.95), counts: counts[engine] };
      };
      rows.push({ mode, effectsAfterWait: effects, moduleSha256: fixture.moduleSha256, trials, warmups,
        full: summary("full"), compact: summary("compact"), worker: summary("worker"), pairsMs });
    }
  }
  console.log(JSON.stringify({
    smoke, node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
    compilerSha256, priorSteps: 1, verified: true,
    timing: "Rotate full, compact, worker by one position per trial. Fresh runtime on cleared in-memory storage or WAL FULL reopen through event completion. Close and persisted verification excluded.",
    scope: "Full uses registration, alarm reconciliation and dispatchAndDrive. Compact includes schema setup and an owner claim. Worker uses the same compact protocol with registry resolution, read and conditional writes, no takeover. Both use explicit event IDs and a due index, and support a smaller language. No live wake delivery, network, external I/O in callbacks, or replay competitor.",
    counts: "Untimed pass at the adapter boundary after open. Nonempty outer SQLite commits include autocommit writes and the bootstrap subset. One exec counts as one SQL call. Memory writes are simulated.",
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
