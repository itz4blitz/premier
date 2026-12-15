// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/group-commit.ts [--smoke]
// Compare concurrent approvals on one SQLite connection per burst. The
// transaction observer and provider-side SQL checks run only in diagnostics.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { basename, join, resolve } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { openNodeSqliteStorage, type NodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createGroupedSqliteTransitionStore } from "../packages/runtime/src/sqlite-group.ts";
import { SqliteStatements } from "../packages/runtime/src/sqlite-statements.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../packages/runtime/src/transition-driver.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";

const smoke = process.argv.includes("--smoke");
const widths = [1, 8, 32, 128], groupSize = 32;
const pairs = smoke ? 2 : 20, warmups = smoke ? 1 : 4;
const modes = ["baseline", "grouped"] as const;
type Mode = typeof modes[number];
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const compiler = resolveCompilerBinary(), compilerSha256 = sha(compiler);
const { mod, envelope, outPath } = await compileSource(`
  import { premier } from "${harnessImport("packages/core/src/index.ts")}";
  export const calls: { key: string; amount: number; attempt: number }[] = [];
  export const probe: { check?: (key: string) => void } = {};
  async function provider(key: string, amount: number, attempt: number) {
    probe.check?.(key);
    calls.push({ key, amount, attempt });
    return amount + 1;
  }
  export const Approval = premier.durable({ name: "sqlite-approval" }, async ctx => {
    const event = await ctx.waitEvent<{ amount: number }>("gate", "approval");
    return await ctx.step("effect", s => provider(s.idempotencyKey, event.amount, s.attempt));
  });
`);
assert.ok(mod?.Approval, JSON.stringify(envelope.diagnostics));
const workflow = mod.Approval;
assert.equal(workflow.terminalSteps, undefined, "approval must run an ordinary provider");
assert.equal(Object.keys(workflow.dispatchSteps ?? {}).length, 1);
const calls = mod.calls as unknown as { key: string; amount: number; attempt: number }[];
const probe = mod.probe as unknown as { check?: (key: string) => void };
const moduleSha256 = sha(outPath);
const target = resolve(import.meta.dirname, "../target");
const output = join(target, "benchmarks", "group-commit" + (smoke ? "-smoke" : "") + ".json");
mkdirSync(join(target, "benchmarks"), { recursive: true });

type Job = { id: string; event: { amount: number }; key: string };
function checkSettings(db: NodeSqliteStorage) {
  assert.equal(db.get("PRAGMA journal_mode")?.journal_mode, "wal");
  assert.equal(db.get("PRAGMA synchronous")?.synchronous, 2);
  assert.equal(db.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
}

async function park(file: string, width: number) {
  const db = openNodeSqliteStorage(file);
  try {
    checkSettings(db);
    const store = createSqliteTransitionStore(db);
    const worker = createTransitionWorker({ store, workflows: [workflow] });
    const jobs: Job[] = [];
    for (let i = 0; i < width; i++) {
      const id = randomUUID();
      const wait = await worker.start(id, workflow.name, null);
      assert.equal(wait.phase, "waiting");
      assert.equal(wait.event, "approval");
      assert.equal(wait.version, 1);
      const row = await store.read(id);
      assert.ok(row?.state);
      const head = decode(row.state, "STORAGE_LOCAL") as { scope: string; count: number };
      assert.ok(typeof head.scope === "string" && head.scope.length);
      assert.equal(head.count, 1);
      jobs.push({ id, event: { amount: 1000 + i }, key: head.scope + ":2" });
    }
    assert.equal(calls.length, 0);
    assert.equal(new Set(jobs.map(job => job.key)).size, width);
    return jobs;
  } finally { db.close(); }
}

function observe(db: NodeSqliteStorage, jobs: Job[]) {
  assert.ok(db instanceof SqliteStatements);
  const changes = db.db.prepare("SELECT total_changes() AS n");
  const transaction = db.transactionSync.bind(db);
  const counts = { outerWriteCommits: 0, providerChecks: 0 };
  db.transactionSync = <T>(fn: () => T) => {
    if (db.db.isTransaction) return transaction(fn);
    const before = changes.get()!.n;
    const result = transaction(fn);
    if (changes.get()!.n !== before) counts.outerWriteCommits++;
    return result;
  };
  const ids = new Map(jobs.map(job => [job.key, job.id]));
  probe.check = key => {
    assert.equal(db.db.isTransaction, false, "provider ran inside a transaction");
    const id = ids.get(key);
    assert.ok(id);
    const intent = db.get("SELECT result FROM _premier_transition_steps WHERE id=? AND step_key=?", [id, key]);
    assert.equal(intent?.result, null, "expected a committed pending intent before the provider");
    counts.providerChecks++;
  };
  return counts;
}

async function verify(file: string, jobs: Job[]) {
  const db = openNodeSqliteStorage(file);
  try {
    checkSettings(db);
    // Reopen both variants with the ordinary store, with no queued writes.
    const store = createSqliteTransitionStore(db);
    const worker = createTransitionWorker({ store, workflows: [workflow] });
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
    assert.equal(db.get("SELECT count(*) n FROM _premier_transition_steps")?.n, jobs.length);
    assert.equal(db.get("SELECT count(*) n FROM _premier_transition_events")?.n, jobs.length);
    assert.equal(calls.length, jobs.length);
    const byKey = new Map(calls.map(call => [call.key, call]));
    for (const { id, key, event } of jobs) {
      assert.deepEqual(byKey.get(key), { key, amount: event.amount, attempt: 1 });
      const state = await worker.inspect(id);
      assert.equal(state.phase, "completed");
      assert.equal(state.count, 2);
      assert.equal(state.version, 3);
      assert.equal(state.alarmAtMs, null);
      assert.equal(state.result, event.amount + 1);
      const row = await store.read(id);
      assert.ok(row?.state);
      const head = decode(row.state, "STORAGE_LOCAL") as { scope: string; count: number };
      assert.equal(head.scope + ":" + head.count, key);
      const payload = await store.event(id, "approved");
      const receipt = await store.step(id, key);
      assert.ok(payload && receipt?.result);
      assert.deepEqual(decode(payload, "STORAGE_LOCAL"), event);
      assert.equal(decode(receipt.result, "STORAGE_LOCAL"), state.result);
    }
  } finally { db.close(); }
}

async function deliver(file: string, jobs: Job[], mode: Mode, diagnostic: boolean) {
  const db = openNodeSqliteStorage(file);
  try {
    checkSettings(db);
    const counts = diagnostic ? observe(db, jobs) : undefined;
    const store = mode === "baseline" ? createSqliteTransitionStore(db) : createGroupedSqliteTransitionStore(db, groupSize);
    const worker = createTransitionWorker({ store, workflows: [workflow] });
    if (counts) counts.outerWriteCommits = 0;
    const start = diagnostic ? 0 : performance.now();
    const results = await Promise.allSettled(jobs.map(async ({ id, event }) => {
      const issued = diagnostic ? 0 : performance.now();
      const state = await worker.deliverEvent(id, "approved", "approval", event);
      const end = diagnostic ? 0 : performance.now();
      return { state, offsetMs: issued - start, latencyMs: end - issued };
    }));
    const requests = results.map((result, i) => {
      if (result.status === "rejected") throw result.reason;
      const { state, offsetMs, latencyMs } = result.value;
      assert.equal(state.phase, "completed");
      assert.equal(state.result, jobs[i].event.amount + 1);
      return { offsetMs, latencyMs };
    });
    if (counts) {
      assert.equal(counts.providerChecks, jobs.length);
      assert.equal(counts.outerWriteCommits, 2 * Math.ceil(jobs.length / (mode === "baseline" ? 1 : groupSize)));
    }
    return { counts, makespanMs: Math.max(...requests.map(r => r.offsetMs + r.latencyMs)), requests };
  } finally {
    delete probe.check;
    db.close();
  }
}

function stats(values: number[]) {
  assert.ok(values.length && values.every(n => Number.isFinite(n) && n > 0));
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50: at(.50), p95: at(.95) };
}
type Burst = Awaited<ReturnType<typeof deliver>>;
function summarize(samples: Burst[], width: number) {
  const [diagnostic, ...timings] = samples;
  const bursts = timings.slice(warmups);
  assert.equal(bursts.length, pairs);
  const requests = bursts.flatMap(b => b.requests);
  assert.equal(requests.length, pairs * width);
  return {
    diagnostic: diagnostic.counts, completed: requests.length,
    makespanMs: stats(bursts.map(b => b.makespanMs)),
    latencyMs: stats(requests.map(r => r.latencyMs)),
    fromReleaseMs: stats(requests.map(r => r.offsetMs + r.latencyMs)),
    aggregateRequestsPerSecond: requests.length * 1000 / bursts.reduce((total, b) => total + b.makespanMs, 0),
    warmupBursts: timings.slice(0, warmups), bursts,
  };
}

const dir = mkdtempSync(join(target, "group-commit-"));
try {
  const rows = [];
  for (const width of widths) {
    const samples: Record<Mode, Burst[]> = { baseline: [], grouped: [] };
    for (let i = -warmups - 1; i < pairs; i++) {
      for (const mode of i % 2 ? [...modes].reverse() : modes) {
        calls.length = 0;
        const file = join(dir, [width, i, mode].join("-") + ".sqlite");
        const jobs = await park(file, width);
        const burst = await deliver(file, jobs, mode, i < -warmups);
        await verify(file, jobs);
        samples[mode].push(burst);
      }
    }
    rows.push({ width, baseline: summarize(samples.baseline, width), grouped: summarize(samples.grouped, width) });
    console.log("Verified width", width, "with", pairs, "paired bursts");
  }
  const report = {
    date: new Date().toISOString(), verified: true, smoke, widths, warmups, pairs, groupSize,
    node: process.version, sqlite: process.versions.sqlite, platform: process.platform, osRelease: release(),
    arch: process.arch, cpu: cpus()[0]?.model, compilerBinary: basename(compiler),
    compilerSha256, moduleSha256, bundleHash: workflow.bundleHash,
    journalMode: "wal", synchronous: "FULL", lockingMode: "exclusive",
    workload: "One fresh file per burst. Distinct IDs parked on the ordinary store. One in-process increment per approval.",
    order: "Zero-based even pairs run baseline first. Odd pairs run grouped first.",
    timing: "One open connection. Caller start to completed result, offsets from common release, makespan to last result. Parking, reopen, setup, close and verification excluded.",
    diagnostics: "Separate untimed burst counts outer write commits and checks the pending intent outside any transaction at each provider call.",
    verification: "Reopen with ordinary store. Check each original scope-derived key, callback, event, receipt, result, version and disarmed deadline.",
    rows,
  };
  writeFileSync(output, JSON.stringify(report, null, 2).replace(
    /"requests": (\[[^\]]*\])/g, (_, data) => '"requests": ' + JSON.stringify(JSON.parse(data)),
  ) + "\n");
  console.log("Wrote", output);
} finally { rmSync(dir, { recursive: true, force: true }); }
