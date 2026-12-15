// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/cell-batch.ts [--smoke] [--reverse]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierCellRuntime, type CellStorageAdapter } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource } from "../tests/e2e/compiler/harness.ts";
import { observe, summary } from "./dispatch-metrics.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";
import { source } from "./host-workflow.ts";

const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const output = resolve(import.meta.dirname, "../target/benchmarks");
const suffix = smoke ? (reverse ? "smoke-reverse" : "smoke") : reverse ? "2" : "1";
const report = join(output, "cell-batch-" + suffix + ".json");
const { mod, envelope, outPath } = await compileSource(source);
assert.ok(mod?.Chain.terminalSteps && mod.Chain.dispatchSteps, JSON.stringify(envelope.diagnostics));
const chain = mod.Chain;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const provenance = {
  ...premierProvenance(), scriptSha256: sha(import.meta.filename), compilerSha256: sha(resolveCompilerBinary()),
  moduleSha256: sha(outPath), bundleHash: chain.bundleHash, replayPlanHash: chain.replayPlanHash,
  node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
};
const clock = { now: () => 4_100_000_000_000 };
const expected = (i: number) => ({ steps: 0, total: 42 + i });

function checkFile(db: CellStorageAdapter) {
  assert.equal(db.get("PRAGMA journal_mode")?.journal_mode, "wal");
  assert.equal(db.get("PRAGMA synchronous")?.synchronous, 2);
  assert.equal(db.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
}

function verify(db: CellStorageAdapter, n: number) {
  const read = (bytes: unknown) => decode(bytes as Uint8Array, "STORAGE_LOCAL");
  for (const table of ["executions", "steps", "events"]) {
    assert.equal(db.get("SELECT count(*) n FROM _premier_" + table)?.n, n);
  }
  const rows = db.all(`SELECT e.execution_id, e.result_cde, s.result_cde AS receipt, s.idempotency_key, v.payload_cde
    FROM _premier_executions e JOIN _premier_steps s USING(execution_id) JOIN _premier_events v USING(execution_id)
    WHERE e.status='COMPLETED' AND e.total_steps=2 AND e.wake_count=2 AND e.bill_steps_delta=2 AND e.bill_turns_delta=2
      AND s.status='COMPLETED' AND s.runs=1 AND s.attempts=1 AND v.event_key='go' AND v.consumed=1`);
  const byId = new Map(rows.map(r => [r.execution_id, r]));
  assert.equal(new Set(rows.map(r => r.idempotency_key)).size, n);
  for (let i = 0; i < n; i++) {
    const row = byId.get("a" + i);
    assert.ok(row && typeof row.idempotency_key === "string" && row.idempotency_key.length);
    assert.deepEqual(read(row.payload_cde), { bonus: 42 + i });
    assert.deepEqual(read(row.result_cde), expected(i));
    assert.deepEqual(read(row.receipt), expected(i));
  }
}

mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "cell-batch-"));
let serial = 0;
async function trial(file: boolean, ordinary: boolean, group: boolean, n: number, diagnostic = false) {
  const path = join(dir, ++serial + ".sqlite");
  const memory = file ? undefined : await createTestRuntime({ clockStartMs: clock.now() });
  let disk = file ? openNodeSqliteStorage(path) : undefined;
  const storage = disk ?? memory!.storage;
  const workflow = ordinary ? { ...chain, terminalSteps: undefined } : chain;
  try {
    const cell = new PremierCellRuntime({ storage, clock });
    cell.register(workflow);
    cell.syncAlarm();
    const events = Array.from({ length: n }, (_, i) => ({ executionId: "a" + i, eventName: "go", payload: { bonus: 42 + i } }));
    for (const { executionId } of events) {
      const wait = await cell.startAndDrive(executionId, workflow, { steps: 0 });
      assert.ok(wait && wait.waitKind === "WaitEvent" && wait.wakeAtMs === null);
      assert.equal((ordinary ? workflow.dispatchSteps : workflow.terminalSteps)?.[wait.pc]?.label, "final");
    }
    // Count changed transactions only in separate, untimed bursts.
    const stats = diagnostic ? observe(storage) : undefined;
    const start = diagnostic ? 0 : performance.now();
    const results = group ? await cell.dispatchWaitingBatch(events) : await Promise.allSettled(events.map(e =>
      cell.dispatchAndDrive(e.executionId, e.eventName, e.payload).then(r => r.state)));
    const elapsed = diagnostic ? 0 : performance.now() - start;
    const writes = stats?.writeCommits;
    assert.equal(results.length, n);
    for (const [i, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      assert.equal(result.value?.executionId, events[i].executionId);
      assert.equal(result.value?.status, "COMPLETED");
      assert.deepEqual(result.value.result, expected(i));
    }
    if (disk) {
      checkFile(disk);
      disk.close();
      disk = openNodeSqliteStorage(path);
      checkFile(disk);
      assert.equal(disk.getAlarm(), null);
    } else assert.equal(memory!.storage.alarmAtMs, null);
    verify(disk ?? storage, n);
    return { elapsed, writes };
  } finally { disk?.close(); memory?.close(); }
}

const rows = [];
try {
  for (const file of [true, false]) for (const ordinary of [false, true]) for (const n of [4, 16]) {
    const trials = smoke ? 2 : file ? 32 : 64, warmups = smoke ? 0 : 5;
    const times: [number[], number[]] = [[], []], writes: number[] = [];
    for (const group of [false, true]) writes.push((await trial(file, ordinary, group, n, true)).writes!);
    assert.equal(writes[0] - writes[1], n - 1);
    for (let i = -warmups; i < trials; i++) {
      for (const arm of (i + Number(reverse)) % 2 ? [1, 0] : [0, 1]) {
        const { elapsed } = await trial(file, ordinary, arm === 1, n);
        if (i >= 0) times[arm].push(elapsed);
      }
    }
    const [one, group] = times.map(summary);
    const wins = times[1].filter((ms, i) => ms < times[0][i]).length;
    rows.push({ file, ordinary, n, trials, warmups, one, group, writes, wins });
    console.log(file ? "WAL FULL" : "memory", ordinary ? "ordinary" : "terminal", n, writes.join("/"),
      one.p50Ms, group.p50Ms, one.p95Ms, group.p95Ms, wins + "/" + trials);
  }
  writeFileSync(report, JSON.stringify({
    date: new Date().toISOString(), ...provenance, smoke, reverse, firstMeasured: reverse ? "group" : "one",
    timing: "Burst wall time from dispatch through all settlements on a live cell. Parking, write diagnostics, reopen and verification are untimed.",
    comparison: "One concurrent dispatchAndDrive per event vs dispatchWaitingBatch. Chain has zero prior steps. Ordinary disables terminalSteps. Writes are [one, group].",
    rows,
  }, null, 2) + "\n");
  console.log(report);
} finally { rmSync(dir, { recursive: true, force: true }); }
