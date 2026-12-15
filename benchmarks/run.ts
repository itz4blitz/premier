// SPDX-License-Identifier: MIT OR Apache-2.0
// Reproducible benchmark suite for Premier:
//   1. Cold-eviction resume latency (Premier compiled state machine vs in-process SQLite event-sourced replay baseline)
//   2. Checkpoint frame byte size with exact backward-liveness pruning (_premier_fibers.slots_cde vs unpruned frame vs replay history)
//   3. Build-time deploy-safety detection (`premier inspect --diff` vs runtime nondeterminism crash on replay)
//
// Run: node benchmarks/run.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectFile, resolveCompilerBinary, runCompiler, type CompilerEnvelope } from "../packages/cli/src/index.ts";
import { decode as decodeCde } from "../packages/cde/src/index.ts";
import type { DurableContext } from "../packages/core/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";

import { artifact, loadArtifacts } from "./resume-artifacts.ts";

const artifacts = loadArtifacts();
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const STEP_COUNTS = [10, 50, 100, 250, 500] as const;
const RESUME_COUNTS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 10000] as const;

// ---------------------------------------------------------------------------
// Statistics helpers
// ---------------------------------------------------------------------------

interface LatencyStats {
  trials: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  meanMs: number;
  maxMs: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarize(samples: readonly number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const round = (n: number) => Number(n.toFixed(4));
  return {
    trials: sorted.length,
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    meanMs: round(sum / sorted.length),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
  };
}

function fmtMs(ms: number): string {
  return `${ms.toFixed(3)} ms`;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

// ---------------------------------------------------------------------------
// Workspace compiler & module loading helpers
// ---------------------------------------------------------------------------

function prepareWorkspaceDir(baseDir: string): void {
  const scope = path.join(baseDir, "node_modules", "@premierdev");
  fs.mkdirSync(scope, { recursive: true });
  const linkPath = path.join(scope, "core");
  if (!fs.existsSync(linkPath)) {
    fs.symlinkSync(path.join(ROOT, "packages", "core"), linkPath, "junction");
  }
}

interface UncompiledDurable<I, O> {
  $kind: "premier.durable";
  config: { name: string };
  handler: (ctx: DurableContext, input: I) => Promise<O>;
}

interface WorkflowOptimizations {
  terminalSteps: boolean;
  dispatchSteps: boolean;
  returnClears: boolean;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function sha256File(filePath: string): string {
  return sha256Hex(fs.readFileSync(filePath));
}

function compilerProfileOf(compilerBin: string): "release" | "debug" | "installed" {
  const normalized = path.resolve(compilerBin);
  return normalized.includes(`${path.sep}release${path.sep}`)
    ? "release"
    : normalized.includes(`${path.sep}debug${path.sep}`)
      ? "debug"
      : "installed";
}

function inspectOptimizations(workflow: CompiledWorkflow): WorkflowOptimizations {
  const dispatchSteps = (workflow as { dispatchSteps?: Record<string, unknown> }).dispatchSteps;
  return {
    terminalSteps: Object.keys(workflow.terminalSteps ?? {}).length > 0,
    dispatchSteps: Object.keys(dispatchSteps ?? {}).length > 0,
    returnClears: /\breturnClears\s*:\s*(?:Object\.freeze\s*\(\s*)?\[/.test(workflow.step.toString()),
  };
}

async function compileAndLoadWorkflow<I = unknown, O = unknown>(
  workDir: string,
  name: string,
  tsSource: string,
  exportName: string,
  compilerBin: string,
): Promise<{
  srcPath: string;
  outPath: string;
  compiledCode: string;
  moduleSha256: string;
  compiled: CompiledWorkflow;
  uncompiled: UncompiledDurable<I, O>;
  compileMs: number;
}> {
  const srcPath = path.join(workDir, `${name}.ts`);
  const outPath = path.join(workDir, `${name}.compiled.ts`);
  fs.writeFileSync(srcPath, tsSource, "utf8");

  const prepared = artifacts?.read("step", tsSource);
  let compileMs = 0;
  if (prepared) {
    fs.writeFileSync(outPath, prepared.code);
  } else {
    const t0 = performance.now();
    const res = runCompiler(["compile", srcPath, "--json", "-o", outPath], compilerBin);
    compileMs = performance.now() - t0;
    const env = JSON.parse(res.stdout) as CompilerEnvelope;
    if (!env.ok || res.exitCode !== 0) {
      throw new Error(`premier-compile failed for ${name}: ${JSON.stringify(env.diagnostics)}`);
    }
  }

  const compiledBytes = fs.readFileSync(outPath);
  const compiledCode = compiledBytes.toString("utf8");
  const moduleSha256 = sha256Hex(compiledBytes);
  const compiledMod = (await import(pathToFileURL(outPath).href)) as Record<string, CompiledWorkflow>;
  const uncompiledMod = (await import(pathToFileURL(srcPath).href)) as Record<string, UncompiledDurable<I, O>>;
  const compiled = compiledMod[exportName];
  const uncompiled = uncompiledMod[exportName];
  assert.ok(compiled && compiled.$kind === "premier.compiled", `missing compiled export ${exportName}`);
  assert.ok(uncompiled && uncompiled.$kind === "premier.durable", `missing uncompiled export ${exportName}`);
  if (prepared) assert.equal(compiled.bundleHash, prepared.bundleHash);
  return { srcPath, outPath, compiledCode, moduleSha256, compiled, uncompiled, compileMs };
}

// ---------------------------------------------------------------------------
// Reference Event-Sourced Replay Engine (in-process node:sqlite baseline)
//
// Local control for measuring the cost of replaying step history.
// Real SDK comparisons and their workload boundaries live under engines/.
//   - Every completed step result and delivered event is appended to an ordered
//     history log in SQLite (`_replay_history`).
//   - On cold wake, the engine creates a fresh instance with empty memory, loads
//     all N history rows from SQLite, and re-executes the exact same TypeScript
//     workflow function from line 1, verifying determinism and deserializing each
//     historical step result until it reaches the next unexecuted step.
//   - Uses local node:sqlite. No third-party engine, worker queue or network participates.
// ---------------------------------------------------------------------------

class ParkSignal extends Error {
  readonly eventName: string;
  constructor(eventName: string) {
    super(`PARK:${eventName}`);
    this.eventName = eventName;
  }
}

class NondeterminismError extends Error {
  readonly code = "REPLAY_NONDETERMINISM";
  constructor(message: string) {
    super(message);
    this.name = "NondeterminismError";
  }
}

interface ReplayHistoryRow {
  seq: number;
  kind: string;
  label: string;
  payload_json: string;
}

class SqliteReplayEngine {
  readonly db: DatabaseSync;
  historyRowsReadOnLastWake = 0;

  constructor(db?: DatabaseSync) {
    this.db = db ?? new DatabaseSync(":memory:");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _replay_executions (
        execution_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL,
        result_json TEXT,
        waiting_event TEXT
      );
      CREATE TABLE IF NOT EXISTS _replay_history (
        execution_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (execution_id, seq)
      );
      CREATE TABLE IF NOT EXISTS _replay_inbox (
        execution_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  /** Simulate cold eviction: return a brand-new engine bound to the same SQLite database with zero in-memory state. */
  coldClone(): SqliteReplayEngine {
    return new SqliteReplayEngine(this.db);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async start<I, O>(executionId: string, wf: UncompiledDurable<I, O>, input: I): Promise<{ status: string; result?: O }> {
    this.tx(() => {
      this.db
        .prepare(`INSERT INTO _replay_executions (execution_id, status, input_json) VALUES (?, 'RUNNING', ?)`)
        .run(executionId, JSON.stringify(input));
    });
    return await this.runTurn(executionId, wf);
  }

  async deliverEvent<I, O>(
    executionId: string,
    wf: UncompiledDurable<I, O>,
    eventName: string,
    payload: unknown,
  ): Promise<{ status: string; result?: O }> {
    this.tx(() => {
      this.db
        .prepare(`INSERT INTO _replay_inbox (execution_id, event_name, payload_json, consumed) VALUES (?, ?, ?, 0)`)
        .run(executionId, eventName, JSON.stringify(payload));
    });
    return await this.runTurn(executionId, wf);
  }

  historyStats(executionId: string): { rows: number; bytes: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS rows, COALESCE(SUM(length(CAST(payload_json AS BLOB))), 0) AS bytes
         FROM _replay_history WHERE execution_id = ?`,
      )
      .get(executionId) as { rows: number; bytes: number };
    return { rows: Number(row.rows), bytes: Number(row.bytes) };
  }

  private async runTurn<I, O>(executionId: string, wf: UncompiledDurable<I, O>): Promise<{ status: string; result?: O }> {
    const execRow = this.db
      .prepare(`SELECT input_json FROM _replay_executions WHERE execution_id = ?`)
      .get(executionId) as { input_json: string };
    const input = JSON.parse(execRow.input_json) as I;

    const history = this.db
      .prepare(`SELECT seq, kind, label, payload_json FROM _replay_history WHERE execution_id = ? ORDER BY seq ASC`)
      .all(executionId) as unknown as ReplayHistoryRow[];
    this.historyRowsReadOnLastWake = history.length;

    let cursor = 0;
    let nextSeq = history.length;
    const db = this.db;
    const tx = <T>(fn: () => T) => this.tx(fn);

    const replayCtx = {
      step: async <T>(label: string, fnOrOpts: ((s: unknown) => Promise<T> | T) | { run: (s: unknown) => Promise<T> | T }): Promise<T> => {
        if (cursor < history.length) {
          const entry = history[cursor++]!;
          if (entry.kind !== "step" || entry.label !== label) {
            throw new NondeterminismError(
              `Replay nondeterminism at history seq ${entry.seq}: recorded ${entry.kind}("${entry.label}"), ` +
                `but workflow code executed step("${label}")`,
            );
          }
          return JSON.parse(entry.payload_json) as T;
        }
        const run = typeof fnOrOpts === "function" ? fnOrOpts : fnOrOpts.run;
        const val = await run({
          idempotencyKey: `replay:${executionId}:${nextSeq}:${label}`,
          attempt: 1,
          signal: new AbortController().signal,
          secret: (r: unknown) => r,
        });
        const encoded = JSON.stringify(val);
        const seq = nextSeq++;
        tx(() => {
          db.prepare(
            `INSERT INTO _replay_history (execution_id, seq, kind, label, payload_json) VALUES (?, ?, 'step', ?, ?)`,
          ).run(executionId, seq, label, encoded);
        });
        return val;
      },
      waitEvent: async <T>(label: string, eventName: string): Promise<T> => {
        if (cursor < history.length) {
          const entry = history[cursor++]!;
          if (entry.kind !== "event" || entry.label !== `${label}:${eventName}`) {
            throw new NondeterminismError(
              `Replay nondeterminism at history seq ${entry.seq}: recorded ${entry.kind}("${entry.label}"), ` +
                `but workflow code executed waitEvent("${label}", "${eventName}")`,
            );
          }
          return JSON.parse(entry.payload_json) as T;
        }
        const inboxRow = db
          .prepare(
            `SELECT rowid, payload_json FROM _replay_inbox
             WHERE execution_id = ? AND event_name = ? AND consumed = 0
             ORDER BY rowid ASC LIMIT 1`,
          )
          .get(executionId, eventName) as { rowid: number; payload_json: string } | undefined;
        if (!inboxRow) {
          tx(() => {
            db.prepare(`UPDATE _replay_executions SET status = 'WAITING', waiting_event = ? WHERE execution_id = ?`).run(
              eventName,
              executionId,
            );
          });
          throw new ParkSignal(eventName);
        }
        const seq = nextSeq++;
        tx(() => {
          db.prepare(`UPDATE _replay_inbox SET consumed = 1 WHERE rowid = ?`).run(inboxRow.rowid);
          db.prepare(
            `INSERT INTO _replay_history (execution_id, seq, kind, label, payload_json) VALUES (?, ?, 'event', ?, ?)`,
          ).run(executionId, seq, `${label}:${eventName}`, inboxRow.payload_json);
        });
        return JSON.parse(inboxRow.payload_json) as T;
      },
    } as unknown as DurableContext;

    try {
      const result = await wf.handler(replayCtx, input);
      this.tx(() => {
        this.db
          .prepare(`UPDATE _replay_executions SET status = 'COMPLETED', waiting_event = NULL, result_json = ? WHERE execution_id = ?`)
          .run(JSON.stringify(result), executionId);
      });
      return { status: "COMPLETED", result };
    } catch (err) {
      if (err instanceof ParkSignal) {
        return { status: "WAITING" };
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

// ---------------------------------------------------------------------------
// Benchmark 1: Cold-Eviction Resume Latency (10, 50, 100, 250, 500 steps)
// ---------------------------------------------------------------------------

const STEP_CHAIN_SOURCE = `
import { premier } from "@premierdev/core";

export const StepChain = premier.durable(
  { name: "bench-step-chain" },
  async (ctx, req: { steps: number }) => {
    let acc = 0;
    for (let i = 0; i < req.steps; i++) {
      const r = await ctx.step("work", () => ({
        index: i,
        tag: "step-" + i,
        checksum: (i * 2654435761) >>> 0,
      }));
      acc = (acc + r.checksum) >>> 0;
    }
    const gate = await ctx.waitEvent<{ bonus: number }>("resume-gate", "go");
    const finalRes = await ctx.step("final", () => ({
      steps: req.steps,
      total: (acc + gate.bonus) >>> 0,
    }));
    return finalRes;
  },
);
`;

interface ResumeBenchmarkRow {
  steps: number;
  premier: LatencyStats & { frameBytesAtPark: number; sqlQueriesOnResume: number };
  replayBaseline: LatencyStats & { historyRowsReadOnResume: number; historyBytesAtPark: number };
  speedupP50: number;
  speedupP95: number;
}

type ResumeControl = { driver: "terminal" | "ordinary"; cache: "reused" | "cleared" };

// Measure the public scheduler, including the recovery probe. Each fixture
// clones a compiled workflow's parked rows outside the measured interval.
async function profileScheduler(workDir: string, compilerBin: string) {
  const { compiled } = await compileAndLoadWorkflow<{ steps: number }>(
    workDir, "step-chain", STEP_CHAIN_SOURCE, "StepChain", compilerBin,
  );
  const rows = [];
  for (const copies of [100, 5000]) {
    const rt = await createTestRuntime();
    try {
      const h = await rt.start(compiled, { steps: 1 }, { executionId: "source" });
      assert.equal(h.status()?.waitKind, "WaitEvent");
      for (const table of ["_premier_executions", "_premier_fibers"]) {
        const columns = rt.storage.db.prepare(`PRAGMA table_info(${table})`).all()
          .map(r => r.name === "execution_id" ? "'copy'||x" : r.name);
        rt.storage.exec(`WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<${copies})
          INSERT INTO ${table} SELECT ${columns.join(",")} FROM ${table},seq WHERE execution_id='source'`);
        assert.equal(rt.storage.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n, copies + 1);
      }
      const now = rt.clock.now();
      for (const mode of ["parked", "timed", "retry"]) {
        if (mode === "timed") rt.storage.run("UPDATE _premier_fibers SET wake_at_ms=?", [now + 5000]);
        if (mode === "retry") rt.storage.run("UPDATE _premier_executions SET retry_at_ms=?", [now + 6000]);
        const samples = [];
        for (let i = -20; i < 200; i++) {
          const start = performance.now();
          rt.runtime.syncAlarm();
          const ms = performance.now() - start;
          assert.equal(rt.storage.alarmAtMs, mode === "parked" ? null : now + (mode === "timed" ? 5000 : 6000));
          if (i >= 0) samples.push(ms);
        }
        rows.push({ executions: copies + 1, mode, ...summarize(samples) });
      }
    } finally {
      rt.close();
    }
  }
  return rows;
}

// Diagnostic only. Keep instrumentation out of runBenchmark1 and the strict gate.
// Measure actual SQLite prepares, including transaction control inside the adapter.
async function profileResume(workDir: string, compilerBin: string) {
  const { compiled, moduleSha256 } = await compileAndLoadWorkflow<{ steps: number }, { steps: number; total: number }>(
    workDir, "step-chain", STEP_CHAIN_SOURCE, "StepChain", compilerBin,
  );
  assert.ok(compiled.terminalSteps);
  const warmups = 20;
  const trials = 100;
  const runs = [];
  for (const driver of ["terminal", "ordinary"] as const) {
    const workflow = driver === "ordinary" ? { ...compiled, terminalSteps: undefined } : compiled;
    const optimizations = inspectOptimizations(workflow);
    for (const cache of ["reused", "cleared"] as const) {
      const phases = { eviction: [] as number[], dispatchAndDrive: [] as number[], prepare: [] as number[], total: [] as number[] };
      const sqlCalls: number[] = [];
      const bySql = new Map<string, number[]>();
      for (let i = -warmups; i < trials; i++) {
        const rt = await createTestRuntime({ maxStepsPerTurn: 20_010 });
        try {
          const h = await rt.start(workflow, { steps: 1 });
          assert.equal(h.status()?.waitKind, "WaitEvent");
          if (cache === "cleared") rt.storage.exec("SELECT 1");
          const db = rt.storage.db;
          const prepare = db.prepare.bind(db);
          const timings: [string, number][] = [];
          db.prepare = (sql: string) => {
            const start = performance.now();
            const stmt = prepare(sql);
            timings.push([sql, performance.now() - start]);
            return stmt;
          };
          // Use runBenchmark1's public delivery path. Splitting admission from
          // driving the turn would bypass the fused ordinary dispatch.
          const sqlBefore = rt.storage.sqlLog.length;
          const start = performance.now();
          await rt.simulateEviction(h);
          const evicted = performance.now();
          const woke = await rt.deliverEvent(h, "go", { bonus: 42 });
          const end = performance.now();
          const sqlAfter = rt.storage.sqlLog.length;
          db.prepare = prepare;
          assert.equal(woke, true);
          assert.equal(h.status()?.status, "COMPLETED");
          assert.deepEqual(await h.result(), { steps: 1, total: 42 });
          assert.equal(rt.storage.get("SELECT count(*) AS n FROM _premier_steps WHERE runs=1 AND attempts=1")?.n, 2);
          assert.equal(rt.storage.get("SELECT count(*) AS n FROM _premier_events WHERE consumed=1")?.n, 1);
          if (i < 0) continue;
          sqlCalls.push(sqlAfter - sqlBefore);
          phases.eviction.push(evicted - start);
          phases.dispatchAndDrive.push(end - evicted);
          phases.total.push(end - start);
          phases.prepare.push(timings.reduce((n, [, ms]) => n + ms, 0));
          for (const [sql, ms] of timings) {
            if (!bySql.has(sql)) bySql.set(sql, []);
            bySql.get(sql)!.push(ms);
          }
        } finally { rt.close(); }
      }
      const summary = Object.fromEntries(Object.entries(phases).map(([key, values]) => [key, summarize(values)]));
      const statements = [...bySql].map(([sql, times]) => ({ sql, ...summarize(times) })).sort((a, b) => b.p50Ms - a.p50Ms);
      const sqlQueriesOnResume = { min: Math.min(...sqlCalls), max: Math.max(...sqlCalls) };
      console.log(driver, cache, "one prior step, SQL calls", sqlQueriesOnResume, "median µs (prepare overlaps both phases)");
      console.table(Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, Math.round(value.p50Ms * 1000)])));
      runs.push({ driver, cache, optimizations, sqlQueriesOnResume, summary, statements });
    }
  }
  return { warmups, trials, steps: 1, bundleHash: compiled.bundleHash, moduleSha256, runs };
}

async function runBenchmark1(workDir: string, compilerBin: string, control?: ResumeControl): Promise<{
  warmupTrials: number;
  measuredTrials: number;
  compileMs: number | null;
  bundleHash: string;
  moduleSha256: string;
  optimizations: WorkflowOptimizations;
  rows: ResumeBenchmarkRow[];
}> {
  const sqlCheck = process.argv.includes("--check-resume-sql");
  const WARMUP = sqlCheck ? 0 : 5;
  const TRIALS = sqlCheck ? 1 : 35;

  const { compiled, uncompiled, compileMs, moduleSha256 } = await compileAndLoadWorkflow<{ steps: number }, { steps: number; total: number }>(
    workDir,
    "step-chain",
    STEP_CHAIN_SOURCE,
    "StepChain",
    compilerBin,
  );

  // Keep the same compiled program, checkpoint, inputs and delivery API. Omitting
  // the optional evaluator routes the final step through the general driver.
  if (control) assert.ok(compiled.terminalSteps, "the step chain must have a terminal evaluator");
  const workflow = control?.driver === "ordinary" ? { ...compiled, terminalSteps: undefined } : compiled;
  const optimizations = inspectOptimizations(workflow);
  const rows: ResumeBenchmarkRow[] = [];

  const extended = process.argv.includes("--resume-matrix");
  for (const steps of extended ? RESUME_COUNTS : STEP_COUNTS) {
    const premierSamples: number[] = [];
    const replaySamples: number[] = [];
    let frameBytesAtPark = 0;
    let sqlQueriesOnResume = 0;
    let historyRowsReadOnResume = 0;
    let historyBytesAtPark = 0;

    for (let t = 0; t < WARMUP + TRIALS; t++) {
      // --- Premier (shipped compiler + runtime + simulateEviction) ---
      const rt = await createTestRuntime(extended ? { maxStepsPerTurn: 20_010 } : {});
      const h = await rt.start(workflow, { steps });
      assert.equal(h.status()?.waitKind, "WaitEvent");

      if (t === WARMUP) {
        const fibRow = rt.storage.get(
          `SELECT length(slots_cde) AS bytes FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
          [h.executionId],
        );
        frameBytesAtPark = Number(fibRow?.bytes ?? 0);
      }

      // exec invalidates the adapter's prepared statements without changing any rows.
      if (control?.cache === "cleared") rt.storage.exec("SELECT 1");
      const sqlBefore = rt.storage.sqlLog.length;
      const pStart = performance.now();
      await rt.simulateEviction(h);
      await rt.deliverEvent(h, "go", { bonus: 42 });
      const pElapsed = performance.now() - pStart;
      const sqlAfter = rt.storage.sqlLog.length;

      const pResult = await h.result<{ steps: number; total: number }>();
      if (control) {
        assert.equal(rt.storage.get("SELECT COUNT(*) AS n FROM _premier_events WHERE consumed = 1")?.n, 1);
        assert.equal(rt.storage.get("SELECT COUNT(*) AS n FROM _premier_steps WHERE runs = 1 AND attempts = 1")?.n, steps + 1);
      }
      rt.close();

      // --- Event-Sourced Replay Baseline (in-process SQLite reference model) ---
      const replay = new SqliteReplayEngine();
      const parked = await replay.start("exec_1", uncompiled, { steps });
      assert.equal(parked.status, "WAITING");

      if (t === WARMUP) {
        historyBytesAtPark = replay.historyStats("exec_1").bytes;
      }

      const rStart = performance.now();
      const coldReplay = replay.coldClone();
      const done = await coldReplay.deliverEvent("exec_1", uncompiled, "go", { bonus: 42 });
      const rElapsed = performance.now() - rStart;

      assert.equal(done.status, "COMPLETED");
      assert.deepEqual(done.result, pResult, `Premier and replay results must match at N=${steps}`);

      if (t === WARMUP) {
        sqlQueriesOnResume = sqlAfter - sqlBefore;
        historyRowsReadOnResume = coldReplay.historyRowsReadOnLastWake;
      }
      replay.close();

      if (t >= WARMUP) {
        premierSamples.push(pElapsed);
        replaySamples.push(rElapsed);
      }
    }

    const pStats = summarize(premierSamples);
    const rStats = summarize(replaySamples);
    rows.push({
      steps,
      premier: { ...pStats, frameBytesAtPark, sqlQueriesOnResume },
      replayBaseline: { ...rStats, historyRowsReadOnResume, historyBytesAtPark },
      speedupP50: Number((rStats.p50Ms / pStats.p50Ms).toFixed(2)),
      speedupP95: Number((rStats.p95Ms / pStats.p95Ms).toFixed(2)),
    });
  }

  return {
    warmupTrials: WARMUP,
    measuredTrials: TRIALS,
    compileMs: artifacts ? null : Number(compileMs.toFixed(2)),
    bundleHash: workflow.bundleHash,
    moduleSha256,
    optimizations,
    rows,
  };
}

// Isolate the hints on a fixed module. Every variant passes through the same
// wrapper. Keep provider calls enabled except in the explicit pure control.
async function transitionHints(workDir: string, compilerBin: string) {
  const { createSqliteTransitionStore, createTransitionWorker } = await import("../packages/runtime/src/transition-driver.ts");
  const { compiled, moduleSha256 } = await compileAndLoadWorkflow(workDir, "step-chain", STEP_CHAIN_SOURCE, "StepChain", compilerBin);
  assert.deepEqual(inspectOptimizations(compiled), { terminalSteps: true, dispatchSteps: true, returnClears: true });
  const variants = ["neither", "dispatch", "return", "both", "pure"] as const;
  const warmups = 40, trials = 320;
  const lanes = variants.map(name => {
    const dispatch = name !== "return" && name !== "neither";
    const fold = name !== "dispatch" && name !== "neither";
    const workflow: CompiledWorkflow = {
      ...compiled,
      terminalSteps: name === "pure" ? compiled.terminalSteps : undefined,
      dispatchSteps: dispatch ? compiled.dispatchSteps : undefined,
      step(...args) {
        const result = compiled.step(...args);
        if (!fold) result.returnClears = undefined;
        return result;
      },
    };
    return { name, workflow, samples: [] as number[] };
  });
  for (let i = -warmups; i < trials; i++) {
    const offset = (i + warmups) % lanes.length;
    for (const lane of [...lanes.slice(offset), ...lanes.slice(0, offset)]) {
      const rt = await createTestRuntime();
      try {
        const store = createSqliteTransitionStore(rt.storage);
        const boot = () => createTransitionWorker({ store, workflows: [lane.workflow] });
        const id = "exec_1";
        const wait = await boot().start(id, compiled.name, { steps: 1 });
        assert.equal(wait.phase, "waiting");
        rt.storage.exec("SELECT 1");
        const start = performance.now();
        const result = await boot().deliverEvent(id, "evt", "go", { bonus: 42 });
        const elapsed = performance.now() - start;
        assert.equal(result.version - wait.version, lane.name === "pure" ? 1 : 2);
        assert.deepEqual(result.result, { steps: 1, total: 42 });
        assert.deepEqual(await boot().inspect(id), result);
        assert.ok(await store.event(id, "evt"));
        assert.equal(rt.storage.get("SELECT COUNT(*) n FROM _premier_transition_steps WHERE result IS NOT NULL")?.n, 2);
        if (i >= 0) lane.samples.push(elapsed);
      } finally { rt.close(); }
    }
  }
  const rows = lanes.map(({ name, samples }) => ({
    name, ...summarize(samples), samplesMs: samples.map(x => Number(x.toFixed(6))),
  }));
  console.table(rows.map(({ name, p50Ms, p95Ms }) => ({ name, p50Ms, p95Ms })));
  return { moduleSha256, bundleHash: compiled.bundleHash, warmups, trials,
    timing: "Rotating groups, 1 prior step, cleared SQLite, fresh worker on open store. Pure control alone bypasses ordinary dispatch.", rows };
}

// Separate experiment. A new worker uses the already-open store after parking.
// This cannot replace the full runtime's resume gate or its SQL assertions.
async function transitionMatrix(workDir: string, compilerBin: string, smoke: boolean) {
  const { createSqliteTransitionStore, createTransitionWorker } = await import("../packages/runtime/src/transition-driver.ts");
  const { compiled, uncompiled, moduleSha256 } = await compileAndLoadWorkflow<{ steps: number }, { steps: number; total: number }>(
    workDir, "step-chain", STEP_CHAIN_SOURCE, "StepChain", compilerBin,
  );
  assert.ok(compiled.terminalSteps);
  const warmupTrials = smoke ? 0 : 5, measuredTrials = smoke ? 1 : 35;
  const runs = [];
  for (const driver of ["terminal", "ordinary"] as const) {
    const workflow = driver === "ordinary" ? { ...compiled, terminalSteps: undefined } : compiled;
    for (const cache of ["reused", "cleared"] as const) {
      const rows = [];
      for (const steps of smoke ? [1] : RESUME_COUNTS) {
        const workerSamples: number[] = [], replaySamples: number[] = [];
        let sqlQueriesOnResume = 0;
        for (let trial = -warmupTrials; trial < measuredTrials; trial++) {
          const rt = await createTestRuntime();
          const store = createSqliteTransitionStore(rt.storage);
          const boot = () => createTransitionWorker({ store, workflows: [workflow] });
          const id = "exec_1";
          assert.equal((await boot().start(id, workflow.name, { steps })).phase, "waiting");
          if (cache === "cleared") rt.storage.exec("SELECT 1");
          const before = rt.storage.sqlLog.length;
          const start = performance.now();
          const result = await boot().deliverEvent(id, "evt", "go", { bonus: 42 });
          const elapsed = performance.now() - start;
          sqlQueriesOnResume = rt.storage.sqlLog.length - before;
          assert.equal(result.phase, "completed");
          assert.equal(result.alarmAtMs, null);
          assert.deepEqual((await boot().inspect(id)).result, result.result);
          assert.deepEqual(decodeCde((await store.event(id, "evt"))!, "STORAGE_LOCAL"), { bonus: 42 });
          assert.equal(rt.storage.get("SELECT COUNT(*) n FROM _premier_transition_steps WHERE result IS NOT NULL")?.n, steps + 1);
          rt.close();
          const replay = new SqliteReplayEngine();
          assert.equal((await replay.start(id, uncompiled, { steps })).status, "WAITING");
          const replayStart = performance.now();
          const done = await replay.coldClone().deliverEvent(id, uncompiled, "go", { bonus: 42 });
          const replayElapsed = performance.now() - replayStart;
          assert.equal(done.status, "COMPLETED");
          assert.deepEqual(done.result, result.result);
          replay.close();
          if (trial >= 0) {
            workerSamples.push(elapsed);
            replaySamples.push(replayElapsed);
          }
        }
        rows.push({ steps, worker: { ...summarize(workerSamples), sqlQueriesOnResume }, replayBaseline: summarize(replaySamples) });
      }
      runs.push({ driver, cache, optimizations: inspectOptimizations(workflow), rows });
      console.log(driver, cache, rows.filter(({ worker: w, replayBaseline: r }) =>
        w.p50Ms < r.p50Ms && w.p95Ms < r.p95Ms).length, "of", rows.length);
    }
  }
  return { engine: "transition-worker", timing: "New worker on open store through event delivery vs coldClone replay",
    bundleHash: compiled.bundleHash, moduleSha256, warmupTrials, measuredTrials, runs };
}

// ---------------------------------------------------------------------------
// Benchmark 2: Checkpoint Frame Byte Size with Exact Backward-Liveness Pruning
// ---------------------------------------------------------------------------

function generateDeadPayloadWorkflowSource(steps: number, payloadBytes = 2048): string {
  const lines: string[] = [
    `import { premier } from "@premierdev/core";`,
    `const PAYLOAD_BYTES = ${payloadBytes};`,
    `export const DeadPayloadPipeline = premier.durable({ name: "bench-liveness-${steps}" }, async (ctx) => {`,
    `  let digest = 0;`,
  ];
  for (let i = 0; i < steps; i++) {
    lines.push(
      `  const tmp_${i} = await ctx.step("s_${i}", () => ({ id: ${i}, blob: "${String.fromCharCode(97 + (i % 26))}".repeat(PAYLOAD_BYTES) }));`,
    );
    lines.push(`  digest = (digest + tmp_${i}.blob.length + tmp_${i}.id) >>> 0;`);
  }
  lines.push(`  const gate = await ctx.waitEvent<{ extra: number }>("park", "go");`);
  lines.push(`  return { steps: ${steps}, digest: digest + gate.extra };`);
  lines.push(`});`);
  return lines.join("\n") + "\n";
}

interface LivenessBenchmarkRow {
  steps: number;
  payloadBytesPerStep: number;
  compileMs: number;
  bundleHash: string;
  moduleSha256: string;
  optimizations: WorkflowOptimizations;
  deadDeletesEmitted: number;
  premierPrunedFrameBytes: number;
  premierLiveSlotsAtPark: string[];
  unprunedFrameBytes: number;
  replayHistoryBytes: number;
  premierStepReceiptsOnDiskBytes: number;
  frameReductionVsUnpruned: number;
  frameReductionVsReplayHistory: number;
}

async function runBenchmark2(workDir: string, compilerBin: string): Promise<{
  payloadBytesPerStep: number;
  rows: LivenessBenchmarkRow[];
}> {
  const PAYLOAD_BYTES = 2048;
  const rows: LivenessBenchmarkRow[] = [];

  for (const steps of STEP_COUNTS) {
    const src = generateDeadPayloadWorkflowSource(steps, PAYLOAD_BYTES);
    const { compiled, uncompiled, compiledCode, moduleSha256, compileMs } = await compileAndLoadWorkflow<
      Record<string, never>,
      { steps: number; digest: number }
    >(workDir, `liveness-${steps}`, src, "DeadPayloadPipeline", compilerBin);

    // Verify premier_lower emitted `delete $f.s.tmp_<k>;` for dead locals
    const deleteMatches = compiledCode.match(/delete \$f\.s\.tmp_\d+;/g) ?? [];
    assert.ok(
      deleteMatches.length >= steps,
      `expected at least ${steps} liveness deletes for tmp_*, got ${deleteMatches.length}`,
    );

    // 1) Premier with backward-liveness pruning (shipped output untouched)
    const rtPruned = await createTestRuntime();
    const hPruned = await rtPruned.start(compiled, {});
    assert.equal(hPruned.status()?.waitKind, "WaitEvent");
    const prunedRow = rtPruned.storage.get(
      `SELECT length(slots_cde) AS bytes, slots_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
      [hPruned.executionId],
    ) as { bytes: number; slots_cde: Uint8Array };
    const stepReceiptsRow = rtPruned.storage.get(
      `SELECT COALESCE(SUM(length(result_cde)), 0) AS bytes FROM _premier_steps WHERE execution_id = ?`,
      [hPruned.executionId],
    ) as { bytes: number };
    const decodedPrunedSlots = decodeCde(prunedRow.slots_cde, "STORAGE_LOCAL") as Record<string, unknown>;
    const liveSlotNames = Object.keys(decodedPrunedSlots).sort();

    // Verify pruned workflow finishes cleanly after eviction
    await rtPruned.simulateEviction(hPruned);
    await rtPruned.deliverEvent(hPruned, "go", { extra: 7 });
    const prunedResult = await hPruned.result<{ steps: number; digest: number }>();
    rtPruned.close();

    // 2) Same compiled state machine with `delete $f.s.<dead>;` stripped (unpruned frame)
    const unprunedPath = path.join(workDir, `liveness-${steps}.unpruned.ts`);
    const unprunedCode = compiledCode.replace(/^\s*delete \$f\.s\.[^;]+;\s*$/gm, "/* liveness pruning disabled */");
    fs.writeFileSync(unprunedPath, unprunedCode, "utf8");
    const unprunedMod = (await import(pathToFileURL(unprunedPath).href)) as Record<string, CompiledWorkflow>;
    const unprunedWf = unprunedMod.DeadPayloadPipeline!;

    const rtUnpruned = await createTestRuntime();
    const hUnpruned = await rtUnpruned.start(unprunedWf, {});
    assert.equal(hUnpruned.status()?.waitKind, "WaitEvent");
    const unprunedRow = rtUnpruned.storage.get(
      `SELECT length(slots_cde) AS bytes FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
      [hUnpruned.executionId],
    ) as { bytes: number };
    rtUnpruned.close();

    // 3) Event-sourced replay history log byte size (must retain every step result for replay)
    const replay = new SqliteReplayEngine();
    const parked = await replay.start("exec_liveness", uncompiled, {});
    assert.equal(parked.status, "WAITING");
    const replayHist = replay.historyStats("exec_liveness");
    const replayDone = await replay.coldClone().deliverEvent("exec_liveness", uncompiled, "go", { extra: 7 });
    assert.deepEqual(replayDone.result, prunedResult);
    replay.close();

    const prunedBytes = Number(prunedRow.bytes);
    const unprunedBytes = Number(unprunedRow.bytes);
    const replayBytes = replayHist.bytes;

    rows.push({
      steps,
      payloadBytesPerStep: PAYLOAD_BYTES,
      compileMs: Number(compileMs.toFixed(2)),
      bundleHash: compiled.bundleHash,
      moduleSha256,
      optimizations: inspectOptimizations(compiled),
      deadDeletesEmitted: deleteMatches.length,
      premierPrunedFrameBytes: prunedBytes,
      premierLiveSlotsAtPark: liveSlotNames,
      unprunedFrameBytes: unprunedBytes,
      replayHistoryBytes: replayBytes,
      premierStepReceiptsOnDiskBytes: Number(stepReceiptsRow.bytes),
      frameReductionVsUnpruned: Number((unprunedBytes / prunedBytes).toFixed(1)),
      frameReductionVsReplayHistory: Number((replayBytes / prunedBytes).toFixed(1)),
    });
  }

  return { payloadBytesPerStep: PAYLOAD_BYTES, rows };
}

// ---------------------------------------------------------------------------
// Benchmark 3: Build-Time Deploy-Safety Detection (`premier inspect --diff`)
// ---------------------------------------------------------------------------

const ORDER_V1 = `
import { premier } from "@premierdev/core";

export const OrderFlow = premier.durable(
  { name: "order-flow" },
  async (ctx, req: { orderId: string; amount: number }) => {
    const hold = await ctx.step("reserve-inventory", () => ({ holdId: "h-" + req.orderId }));
    const score = await ctx.step("fraud-check", () => ({ ok: req.amount < 10_000 }));
    const approval = await ctx.waitEvent<{ approved: boolean }>("manager-gate", "approval");
    const receipt = await ctx.step("capture-payment", () => ({
      holdId: hold.holdId,
      fraudOk: score.ok,
      approved: approval.approved,
    }));
    return receipt;
  },
);
`;

const ORDER_V2_COMPATIBLE = `
import { premier } from "@premierdev/core";

export const OrderFlow = premier.durable(
  { name: "order-flow" },
  async (ctx, req: { orderId: string; amount: number }) => {
    const hold = await ctx.step("reserve-inventory", () => ({ holdId: "hold-v2-" + req.orderId }));
    const score = await ctx.step("fraud-check", () => ({ ok: req.amount < 25_000 }));
    const approval = await ctx.waitEvent<{ approved: boolean }>("manager-gate", "approval");
    const receipt = await ctx.step("capture-payment", () => ({
      holdId: hold.holdId,
      fraudOk: score.ok,
      approved: approval.approved,
    }));
    return receipt;
  },
);
`;

const ORDER_V2_REMOVED = `
import { premier } from "@premierdev/core";

export const OrderFlow = premier.durable(
  { name: "order-flow" },
  async (ctx, req: { orderId: string; amount: number }) => {
    const hold = await ctx.step("reserve-inventory", () => ({ holdId: "h-" + req.orderId }));
    const approval = await ctx.waitEvent<{ approved: boolean }>("manager-gate", "approval");
    const receipt = await ctx.step("capture-payment", () => ({
      holdId: hold.holdId,
      fraudOk: true,
      approved: approval.approved,
    }));
    return receipt;
  },
);
`;

const ORDER_V2_REORDERED = `
import { premier } from "@premierdev/core";

export const OrderFlow = premier.durable(
  { name: "order-flow" },
  async (ctx, req: { orderId: string; amount: number }) => {
    const score = await ctx.step("fraud-check", () => ({ ok: req.amount < 10_000 }));
    const hold = await ctx.step("reserve-inventory", () => ({ holdId: "h-" + req.orderId }));
    const approval = await ctx.waitEvent<{ approved: boolean }>("manager-gate", "approval");
    const receipt = await ctx.step("capture-payment", () => ({
      holdId: hold.holdId,
      fraudOk: score.ok,
      approved: approval.approved,
    }));
    return receipt;
  },
);
`;

interface DeployDiffScenarioResult {
  scenario: string;
  checkpoints: number;
  expectedBreaking: boolean;
  exitCode: number;
  evolutionClass: string;
  diagnosticCode: string | null;
  changes: string[];
  cliWallClock: LatencyStats;
  compilerInternal: LatencyStats;
}

async function runBenchmark3(workDir: string, compilerBin: string): Promise<{
  warmupTrials: number;
  measuredTrials: number;
  scenarios: DeployDiffScenarioResult[];
  replayRuntimeContrast: {
    scenario: string;
    detectedAtBuildTime: boolean;
    runtimeErrorCode: string;
    runtimeErrorMessage: string;
  };
}> {
  const WARMUP = 3;
  const TRIALS = 25;

  const write = (name: string, content: string): string => {
    const p = path.join(workDir, name);
    fs.writeFileSync(p, content, "utf8");
    return p;
  };

  const v1Path = write("order-v1.ts", ORDER_V1);
  const compatPath = write("order-v2-compat.ts", ORDER_V2_COMPATIBLE);
  const removedPath = write("order-v2-removed.ts", ORDER_V2_REMOVED);
  const reorderedPath = write("order-v2-reordered.ts", ORDER_V2_REORDERED);

  // Also test a 100-checkpoint workflow with a removed checkpoint in the middle
  const largeV1 = generateDeadPayloadWorkflowSource(100, 64);
  const largeV2Lines = largeV1.split("\n").filter((l) => !l.includes(`"s_50"`) && !l.includes(`tmp_50`));
  const largeV1Path = write("large-100-v1.ts", largeV1);
  const largeV2Path = write("large-100-v2-removed.ts", largeV2Lines.join("\n"));

  const cases: Array<{
    scenario: string;
    checkpoints: number;
    oldPath: string;
    newPath: string;
    expectedBreaking: boolean;
  }> = [
    {
      scenario: "compatible edit (step body change, 4 checkpoints)",
      checkpoints: 4,
      oldPath: v1Path,
      newPath: compatPath,
      expectedBreaking: false,
    },
    {
      scenario: "breaking edit: removed checkpoint (4 -> 3 checkpoints)",
      checkpoints: 4,
      oldPath: v1Path,
      newPath: removedPath,
      expectedBreaking: true,
    },
    {
      scenario: "breaking edit: reordered checkpoints (4 checkpoints)",
      checkpoints: 4,
      oldPath: v1Path,
      newPath: reorderedPath,
      expectedBreaking: true,
    },
    {
      scenario: "breaking edit: removed checkpoint in 100-step workflow",
      checkpoints: 100,
      oldPath: largeV1Path,
      newPath: largeV2Path,
      expectedBreaking: true,
    },
  ];

  type DiffEntry = { durableName: string; evolutionClass: string; breaking: boolean; changes: string[] };
  const scenarios: DeployDiffScenarioResult[] = [];

  for (const c of cases) {
    const cliSamples: number[] = [];
    const internalSamples: number[] = [];
    let lastEnv: CompilerEnvelope | null = null;

    // Also verify plain CLI exit code (non-JSON mode) once
    const plain = runCompiler(["inspect", c.newPath, "--diff", c.oldPath], compilerBin);
    assert.equal(plain.exitCode, c.expectedBreaking ? 1 : 0, `plain CLI exitCode mismatch for ${c.scenario}`);

    for (let t = 0; t < WARMUP + TRIALS; t++) {
      const t0 = performance.now();
      const env = inspectFile(c.newPath, c.oldPath);
      const elapsed = performance.now() - t0;

      assert.equal(env.exitCode, c.expectedBreaking ? 1 : 0, `inspectFile exitCode mismatch for ${c.scenario}`);
      assert.equal(env.ok, !c.expectedBreaking);
      lastEnv = env;

      if (t >= WARMUP) {
        cliSamples.push(elapsed);
        internalSamples.push(Number(env.durationMs ?? 0));
      }
    }

    const diff = (lastEnv!.data.diff as DiffEntry[])[0]!;
    assert.equal(diff.breaking, c.expectedBreaking);
    const diag = lastEnv!.diagnostics[0] ?? null;

    scenarios.push({
      scenario: c.scenario,
      checkpoints: c.checkpoints,
      expectedBreaking: c.expectedBreaking,
      exitCode: lastEnv!.exitCode,
      evolutionClass: diff.evolutionClass,
      diagnosticCode: diag?.code ?? null,
      changes: diff.changes,
      cliWallClock: summarize(cliSamples),
      compilerInternal: summarize(internalSamples),
    });
  }

  // Contrast: on the event-sourced replay baseline, the breaking edit passes TypeScript compilation
  // with zero errors and only fails at runtime when a parked workflow wakes up.
  const v1Mod = (await import(pathToFileURL(v1Path).href)) as { OrderFlow: UncompiledDurable<{ orderId: string; amount: number }, unknown> };
  const v2RemovedMod = (await import(pathToFileURL(removedPath).href)) as {
    OrderFlow: UncompiledDurable<{ orderId: string; amount: number }, unknown>;
  };

  const replay = new SqliteReplayEngine();
  const parked = await replay.start("ord_parked", v1Mod.OrderFlow, { orderId: "o-100", amount: 500 });
  assert.equal(parked.status, "WAITING");

  let caughtCode = "";
  let caughtMsg = "";
  try {
    await replay.coldClone().deliverEvent("ord_parked", v2RemovedMod.OrderFlow, "approval", { approved: true });
    assert.fail("expected replay engine to throw NondeterminismError on removed step");
  } catch (err) {
    assert.ok(err instanceof NondeterminismError, `unexpected error: ${String(err)}`);
    caughtCode = err.code;
    caughtMsg = err.message;
  } finally {
    replay.close();
  }

  return {
    warmupTrials: WARMUP,
    measuredTrials: TRIALS,
    scenarios,
    replayRuntimeContrast: {
      scenario: "OrderFlow v1 parked -> deploy v2 (removed fraud-check) -> deliver approval event",
      detectedAtBuildTime: false,
      runtimeErrorCode: caughtCode,
      runtimeErrorMessage: caughtMsg,
    },
  };
}

// ---------------------------------------------------------------------------
// Main runner & pretty-printer
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (artifacts) {
    assert.ok(["--resume-matrix", "--check-resume-sql", "--transition-smoke", "--transition-matrix"]
      .includes(process.argv[2]), "Precompiled artifacts only support the resume matrices and their checks");
  }
  const compilerBin = artifacts?.compilerBinary ?? resolveCompilerBinary();
  const compilerProfile = artifacts?.compilerProfile ?? compilerProfileOf(compilerBin);
  const compilerSha256 = artifacts?.compilerSha256 ?? sha256File(compilerBin);
  const cpus = os.cpus();
  const envInfo = {
    date: new Date().toISOString(),
    nodeVersion: process.version,
    os: `${os.type()} ${os.release()} (${os.platform()}/${os.arch()})`,
    cpuModel: cpus[0]?.model?.trim() ?? "unknown",
    cpuCores: cpus.length,
    compilerBinary: path.basename(compilerBin),
    compilerProfile,
    compilerSha256,
    precompiled: artifacts?.precompiled,
  };

  console.log("Premier Reproducible Benchmark Suite");
  console.log("====================================");
  console.log(`Node:     ${envInfo.nodeVersion}`);
  console.log(`OS:       ${envInfo.os}`);
  console.log(`CPU:      ${envInfo.cpuModel} (${envInfo.cpuCores} logical cores)`);
  console.log(`Compiler: ${envInfo.compilerBinary} (${envInfo.compilerProfile} build, sha256:${envInfo.compilerSha256})`);
  console.log("");

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-bench-"));
  prepareWorkspaceDir(workDir);

  try {
    if (process.argv.includes("--prepare-resume")) {
      assert.equal(process.argv.length, 3);
      const step = await compileAndLoadWorkflow(workDir, "step-chain", STEP_CHAIN_SOURCE, "StepChain", compilerBin);
      const { source } = await import("./host-workflow.ts");
      const { compileSource } = await import("../tests/e2e/compiler/harness.ts");
      const host = await compileSource(source);
      assert.ok(host.mod?.Chain, JSON.stringify(host.envelope.diagnostics));
      const out = path.join(ROOT, "target", "benchmarks", "resume-artifacts.json");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({
        format: 1, buildPlatform: process.platform + "/" + process.arch,
        compilerBinary: envInfo.compilerBinary, compilerProfile, compilerSha256,
        step: artifact(STEP_CHAIN_SOURCE, step.compiledCode, step.compiled.bundleHash),
        host: artifact(source, fs.readFileSync(host.outPath, "utf8"), host.mod.Chain.bundleHash),
      }) + "\n");
      console.log("Wrote", path.relative(ROOT, out));
      return;
    }
    const matrix = process.argv.includes("--resume-matrix");
    const sqlCheck = process.argv.includes("--check-resume-sql");
    if (process.argv.includes("--transition-hints")) {
      if (process.argv.length !== 3) throw new Error("Run the compiler hint experiment separately");
      const report = await transitionHints(workDir, compilerBin);
      const out = path.join(ROOT, "target", "benchmarks", "transition-hints.json");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({ environment: envInfo, ...report }, null, 2) + "\n");
      return;
    }
    if (process.argv.includes("--transition-matrix") || process.argv.includes("--transition-smoke")) {
      if (process.argv.length !== 3) throw new Error("Run the compact worker experiment separately");
      const smoke = process.argv.includes("--transition-smoke");
      const report = await transitionMatrix(workDir, compilerBin, smoke);
      const out = path.join(ROOT, "target", "benchmarks", smoke ? "transition-smoke.json" : "transition-matrix.json");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({ environment: envInfo, ...report }, null, 2) + "\n");
      return;
    }
    if (process.argv.includes("--profile-scheduler")) {
      if (process.argv.length !== 3) throw new Error("Run --profile-scheduler separately");
      console.table(await profileScheduler(workDir, compilerBin));
      return;
    }
    if (process.argv.includes("--profile-resume")) {
      if (matrix || sqlCheck || process.argv.includes("--require-wins") || process.argv.includes("--resume-controls")) {
        throw new Error("Run --profile-resume separately from latency and SQL checks");
      }
      const report = await profileResume(workDir, compilerBin);
      const out = path.join(ROOT, "target", "benchmarks", "resume-profile.json");
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({ environment: envInfo, ...report }, null, 2) + "\n");
      return;
    }
    if (sqlCheck && (matrix || process.argv.includes("--require-wins"))) {
      throw new Error("Run the SQL budget check separately from latency measurements");
    }
    if (matrix || sqlCheck || process.argv.includes("--resume-controls") || process.argv.includes("--require-wins")) {
      const runs = [];
      for (const driver of ["terminal", "ordinary"] as const) {
        for (const cache of ["reused", "cleared"] as const) {
          const run = await runBenchmark1(workDir, compilerBin, { driver, cache });
          if (sqlCheck) {
            const budget = driver === "terminal" ? 8 : 14;
            for (const { steps, premier } of run.rows) {
              assert.ok(premier.sqlQueriesOnResume <= budget,
                `${driver}/${cache}/${steps} used ${premier.sqlQueriesOnResume} SQL calls on resume, budget ${budget}`);
            }
            console.log(`${driver}/${cache} passed the ${budget}-call resume budget`);
            runs.push({ driver, cache, budget, ...run });
            continue;
          }
          runs.push({ driver, cache, ...run });
          console.log(driver, cache);
          console.table(run.rows.map(({ steps, premier, replayBaseline }) => ({
            steps, p50Ms: premier.p50Ms, p95Ms: premier.p95Ms, p99Ms: premier.p99Ms,
            sqlCalls: premier.sqlQueriesOnResume, replayP50Ms: replayBaseline.p50Ms,
          })));
        }
      }
      const out = path.join(
        ROOT,
        "target",
        "benchmarks",
        sqlCheck ? "resume-sql.json" : matrix ? "resume-matrix.json" : "resume-controls.json",
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({ environment: envInfo, runs }, null, 2) + "\n");
      console.log(`Wrote ${path.relative(ROOT, out)}`);
      if (sqlCheck) return;
      if (process.argv.includes("--require-wins")) {
        const losses = runs.flatMap(({driver, cache, rows}) => rows
          .filter(r => r.premier.p50Ms >= r.replayBaseline.p50Ms || r.premier.p95Ms >= r.replayBaseline.p95Ms)
          .map(r => `${driver}/${cache}/${r.steps}`));
        assert.deepEqual(losses, [], "Premier must beat replay at both p50 and p95");
      }
      return;
    }
    // Benchmark 1
    console.log("1. Cold-Eviction Resume Latency (Premier vs Local SQLite Event-Sourced Replay)");
    console.log("   The replay control runs the uncompiled workflow on local node:sqlite.");
    console.log("   For real SDK comparisons, see benchmarks/engines/README.md.");
    const b1 = await runBenchmark1(workDir, compilerBin);
    console.log("");
    console.log(
      "   Steps | Premier p50 | Premier p95 | Premier p99 | Replay p50  | Replay p95  | Replay p99  | Speedup (p50) | Replay rows read",
    );
    console.log(
      "   ------|-------------|-------------|-------------|-------------|-------------|-------------|---------------|-----------------",
    );
    for (const r of b1.rows) {
      console.log(
        `   ${String(r.steps).padStart(5)} | ${fmtMs(r.premier.p50Ms).padStart(11)} | ${fmtMs(r.premier.p95Ms).padStart(11)} | ${fmtMs(r.premier.p99Ms).padStart(11)} | ${fmtMs(r.replayBaseline.p50Ms).padStart(11)} | ${fmtMs(r.replayBaseline.p95Ms).padStart(11)} | ${fmtMs(r.replayBaseline.p99Ms).padStart(11)} | ${(r.speedupP50.toFixed(2) + "x").padStart(13)} | ${String(r.replayBaseline.historyRowsReadOnResume).padStart(16)}`,
      );
    }
    console.log("");

    // Benchmark 2
    console.log("2. Checkpoint Frame Byte Size with Exact Backward-Liveness Pruning (~2 KiB temporary payload/step)");
    console.log("   Measures SQLite `_premier_fibers.slots_cde` (loaded on every wake) vs unpruned frame vs replay history log.");
    console.log("   Note: Premier also stores per-step idempotency receipts in `_premier_steps` on disk, which are NOT read on resume.");
    const b2 = await runBenchmark2(workDir, compilerBin);
    console.log("");
    console.log(
      "   Steps | Live slots | Premier slots_cde | Unpruned slots_cde | Replay history | Reduction vs unpruned | Reduction vs replay",
    );
    console.log(
      "   ------|------------|-------------------|--------------------|----------------|-----------------------|--------------------",
    );
    for (const r of b2.rows) {
      console.log(
        `   ${String(r.steps).padStart(5)} | ${r.premierLiveSlotsAtPark.join(",").padStart(10)} | ${fmtBytes(r.premierPrunedFrameBytes).padStart(17)} | ${fmtBytes(r.unprunedFrameBytes).padStart(18)} | ${fmtBytes(r.replayHistoryBytes).padStart(14)} | ${(r.frameReductionVsUnpruned.toFixed(1) + "x").padStart(21)} | ${(r.frameReductionVsReplayHistory.toFixed(1) + "x").padStart(19)}`,
      );
    }
    console.log("");

    // Benchmark 3
    console.log("3. Build-Time Deploy-Safety Detection (`premier inspect --diff`)");
    const b3 = await runBenchmark3(workDir, compilerBin);
    console.log("");
    console.log("   Scenario                                              | Exit | CLI p50    | CLI p95    | Compiler p50 | Classification");
    console.log("   ------------------------------------------------------|------|------------|------------|--------------|----------------------------------");
    for (const s of b3.scenarios) {
      console.log(
        `   ${s.scenario.padEnd(53)} | ${String(s.exitCode).padStart(4)} | ${fmtMs(s.cliWallClock.p50Ms).padStart(10)} | ${fmtMs(s.cliWallClock.p95Ms).padStart(10)} | ${fmtMs(s.compilerInternal.p50Ms).padStart(12)} | ${s.evolutionClass}`,
      );
    }
    console.log("");
    console.log(`   Replay baseline contrast (${b3.replayRuntimeContrast.scenario}):`);
    console.log(`     Detected at build time: ${b3.replayRuntimeContrast.detectedAtBuildTime}`);
    console.log(`     Runtime failure on wake: [${b3.replayRuntimeContrast.runtimeErrorCode}] ${b3.replayRuntimeContrast.runtimeErrorMessage}`);
    console.log("");

    const results = {
      schemaVersion: "1.0",
      environment: envInfo,
      methodology: {
        replayBaselineNote:
          "The local replay control runs the same uncompiled TypeScript workflow on node:sqlite and reloads its history on wake. It measures history traversal without a third-party SDK, queue or network.",
        frameColumnNote:
          "The frame column counts CDE-encoded live slots in _premier_fibers.slots_cde. The runtime also checks execution state and pending work. It stores step receipts in _premier_steps and can resume without traversing every earlier receipt.",
      },
      benchmarks: {
        coldEvictionResumeLatency: b1,
        checkpointFrameLivenessPruning: b2,
        buildTimeDeploySafety: b3,
      },
    };

    const outFile = path.join(HERE, "results.json");
    fs.writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n", "utf8");
    console.log(`Wrote ${path.relative(ROOT, outFile)}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
