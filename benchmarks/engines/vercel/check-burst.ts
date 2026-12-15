// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/vercel/check-burst.ts <first.json> <second.json>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const defaults = ["premier", "grouped", "workflow"] as const;
const cells = ["premier", "full", "workflow"] as const;
const widths = [1, 32], pairs = 24, warmups = 6;
type Engine = typeof defaults[number] | typeof cells[number];
type Burst = { makespanMs: number; requests: { offsetMs: number; latencyMs: number }[] };
type Row = { width: number } & Record<Engine, { warmupBursts: Burst[]; bursts: Burst[] }>;
const seen = new Set<string>();

function percentiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(sorted.length * p / 100) - 1];
  return { p50: rank(50), p95: rank(95) };
}

function verify(row: Row, engine: Engine, file: string) {
  const label = [file, engine, row.width].join(" ");
  const { warmupBursts, bursts, ...reported } = row[engine];
  assert.ok(Array.isArray(warmupBursts) && warmupBursts.length === warmups, label + " warmups");
  assert.ok(Array.isArray(bursts) && bursts.length === pairs, label + " measured bursts");
  for (const [i, { requests, makespanMs }] of [...warmupBursts, ...bursts].entries()) {
    const at = label + " burst " + i;
    assert.ok(Array.isArray(requests) && requests.length === row.width, at + " width");
    let start = 0, end = 0;
    for (const { offsetMs, latencyMs } of requests) {
      assert.ok(Number.isFinite(offsetMs) && offsetMs >= start, at + " issue order");
      assert.ok(Number.isFinite(latencyMs) && latencyMs > 0, at + " duration");
      start = offsetMs;
      end = Math.max(end, offsetMs + latencyMs);
    }
    assert.ok(Number.isFinite(end) && end === makespanMs, at + " last completion");
  }
  // Changing the date or reordering bursts cannot make a copied series independent.
  for (const series of [warmupBursts, bursts]) {
    const signature = series.map(b => JSON.stringify(b.requests.map(r => [r.offsetMs, r.latencyMs]))).sort().join("|");
    assert.ok(!seen.has(signature), label + " repeats an earlier request series");
    seen.add(signature);
  }
  const requests = bursts.flatMap(b => b.requests);
  const elapsed = bursts.reduce((ms, b) => ms + b.makespanMs, 0);
  const summary = {
    completed: pairs * row.width,
    makespanMs: percentiles(bursts.map(b => b.makespanMs)),
    latencyMs: percentiles(requests.map(r => r.latencyMs)),
    fromReleaseMs: percentiles(requests.map(r => r.offsetMs + r.latencyMs)),
    aggregateRequestsPerSecond: requests.length * 1000 / elapsed,
  };
  assert.deepEqual(reported, summary, label + " summary mismatch");
  return { width: row.width, engine, ...summary, bursts };
}

function read(file: string) {
  const { date, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date);
  assert.deepEqual([env.verified, env.smoke, env.pairs, env.warmups, env.payloadJsonBytes],
    [true, false, pairs, warmups, 1024]);
  assert.deepEqual(env.widths, widths);
  const full = env.comparison === "full";
  const engines = full ? cells : defaults;
  if (full) {
    assert.equal(env.groupSize, undefined);
    assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
    assert.match(env.premierSourceSha256, /^[a-f0-9]{64}$/);
    assert.match(env.benchmarkSha256, /^[a-f0-9]{64}$/);
    assert.match(env.cellSha256, /^[a-f0-9]{64}$/);
    assert.equal(env.dispatchHintCount, 0, "The update precludes unconditional dispatch");
    if (env.guardedDispatchHintCount !== undefined) {
      assert.equal(env.guardedDispatchHintCount, 1, "Expected a checked numeric accumulator");
    }
  } else {
    assert.equal(env.comparison, undefined);
    assert.equal(env.groupSize, 32);
  }
  assert.deepEqual(env.settings, { premier: "WAL FULL", ...(full && { full: "WAL FULL" }), workflow: "WAL NORMAL" });
  assert.deepEqual([env.workflow, env.world, env.builder], ["5.10.1", "5.6.6", "5.2.2"]);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  assert.match(env.sqlite, /^\d+\.\d+\.\d+$/);
  for (const hash of [env.compilerSha256, env.moduleSha256, env.workflowSha256, env.worldDriverSha256]) {
    assert.match(hash, /^[a-f0-9]{64}$/);
  }
  assert.match(env.bundleHash, /^sha256:[a-f0-9]{64}$/);
  for (const key of ["platform", "arch", "workflowId", "workload", "timing", "verification"]) {
    assert.ok(typeof env[key] === "string" && env[key].trim(), file + " missing " + key);
  }
  assert.ok(Array.isArray(rows));
  const matrix: Row[] = rows;
  assert.deepEqual(matrix.map(row => row.width), widths);
  for (const row of matrix) assert.deepEqual(Object.keys(row).sort(), ["width", ...engines].sort());
  return { date, env, results: matrix.flatMap(row => engines.map(engine => verify(row, engine, file))) };
}

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply two full local burst reports");
const rounds = files.map(read);
assert.notEqual(rounds[0].date, rounds[1].date, "Repeated report timestamp");
assert.deepEqual(rounds[0].env, rounds[1].env, "Environment, compiler or workload changed");
const fmt = (s: { p50: number; p95: number }) => s.p50.toFixed(2) + "/" + s.p95.toFixed(2);
console.log("Premier uses WAL FULL. Workflow uses WAL NORMAL. Times are p50/p95 in ms.");
console.table(rounds.flatMap(({ results }, i) => results.map(r => ({
  round: i + 1, width: r.width, engine: r.engine, completed: r.completed,
  fasterThanWorkflow: r.engine === "workflow" ? "—" : r.bursts.filter((burst, index) =>
    burst.makespanMs < results.find(other => other.engine === "workflow" && other.width === r.width)!.bursts[index].makespanMs
  ).length + "/" + pairs,
  requestMs: fmt(r.latencyMs), fromReleaseMs: fmt(r.fromReleaseMs), burstMs: fmt(r.makespanMs), perSecond: r.aggregateRequestsPerSecond.toFixed(1),
}))));
