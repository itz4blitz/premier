// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-group.ts benchmarks/sqlite-group-1.json benchmarks/sqlite-group-2.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const widths = [1, 8, 32, 128], pairs = 20, warmups = 4, groupSize = 32;
type Burst = { makespanMs: number; requests: { offsetMs: number; latencyMs: number }[] };
type Row = { width: number } & Record<"baseline" | "grouped", { bursts: Burst[]; warmupBursts: Burst[] }>;
const seen = new Set<string>();

function percentiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(sorted.length * p / 100) - 1];
  return { p50: rank(50), p95: rank(95) };
}

function verify(row: Row, mode: "baseline" | "grouped", file: string) {
  const label = [file, mode, row.width].join(" ");
  const { warmupBursts, bursts, ...reported } = row[mode];
  assert.ok(Array.isArray(warmupBursts) && warmupBursts.length === warmups, label + " warmups");
  assert.ok(Array.isArray(bursts) && bursts.length === pairs, label + " measured pairs");
  for (const [i, { requests, makespanMs }] of [...warmupBursts, ...bursts].entries()) {
    const at = label + " burst " + i;
    assert.ok(Array.isArray(requests) && requests.length === row.width, at + " width");
    let lastStart = 0, end = 0;
    for (const { offsetMs, latencyMs } of requests) {
      assert.ok(Number.isFinite(offsetMs) && offsetMs >= lastStart, at + " issue order");
      assert.ok(Number.isFinite(latencyMs) && latencyMs > 0, at + " duration");
      lastStart = offsetMs;
      end = Math.max(end, offsetMs + latencyMs);
    }
    assert.ok(Number.isFinite(end) && end === makespanMs, at + " last completion");
  }
  // A copied series is still a duplicate if the date or burst order changed.
  const signature = bursts.map(b => JSON.stringify(b.requests.map(r => [r.offsetMs, r.latencyMs]))).sort().join("|");
  assert.ok(!seen.has(signature), label + " repeats an earlier request series");
  seen.add(signature);
  const requests = bursts.flatMap(b => b.requests);
  const elapsed = bursts.reduce((ms, b) => ms + b.makespanMs, 0);
  const summary = {
    diagnostic: { outerWriteCommits: 2 * Math.ceil(row.width / (mode === "grouped" ? groupSize : 1)), providerChecks: row.width },
    completed: pairs * row.width,
    makespanMs: percentiles(bursts.map(b => b.makespanMs)),
    latencyMs: percentiles(requests.map(r => r.latencyMs)),
    fromReleaseMs: percentiles(requests.map(r => r.offsetMs + r.latencyMs)),
    aggregateRequestsPerSecond: requests.length * 1000 / elapsed,
  };
  assert.deepEqual(reported, summary, label + " summary or diagnostic mismatch");
  return summary;
}

function read(file: string) {
  const { date, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date);
  assert.deepEqual([env.verified, env.smoke, env.pairs, env.warmups, env.groupSize], [true, false, pairs, warmups, groupSize]);
  assert.deepEqual([env.journalMode, env.synchronous, env.lockingMode], ["wal", "FULL", "exclusive"]);
  assert.deepEqual(env.widths, widths);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  assert.match(env.sqlite, /^\d+\.\d+\.\d+$/);
  for (const hash of [env.compilerSha256, env.moduleSha256]) assert.match(hash, /^[a-f0-9]{64}$/);
  assert.match(env.bundleHash, /^sha256:[a-f0-9]{64}$/);
  for (const key of ["platform", "osRelease", "arch", "cpu", "compilerBinary", "workload", "order", "timing", "diagnostics", "verification"]) {
    assert.ok(typeof env[key] === "string" && env[key].trim(), file + " missing " + key);
  }
  assert.ok(Array.isArray(rows));
  const matrix: Row[] = rows;
  assert.deepEqual(matrix.map(row => row.width), widths);
  return { date, env, results: matrix.map(row => ({
    width: row.width, baseline: verify(row, "baseline", file), grouped: verify(row, "grouped", file),
  })) };
}

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply two full SQLite group commit reports");
const rounds = files.map(read);
assert.notEqual(rounds[0].date, rounds[1].date, "Repeated report timestamp");
assert.deepEqual(rounds[0].env, rounds[1].env, "Environment, compiler or workload changed");
const fmt = (s: { p50: number; p95: number }) => s.p50.toFixed(2) + "/" + s.p95.toFixed(2);
console.log("SQLite WAL FULL, baseline → grouped. Times are p50/p95 in ms. Rate change uses aggregate completions per second.");
console.table(rounds.flatMap(({ results }, i) => results.map(({ width, baseline: a, grouped: b }) => {
  const base = a.aggregateRequestsPerSecond, grouped = b.aggregateRequestsPerSecond;
  return {
    round: i + 1, width,
    commits: a.diagnostic.outerWriteCommits + " → " + b.diagnostic.outerWriteCommits,
    requestMs: fmt(a.latencyMs) + " → " + fmt(b.latencyMs),
    burstMs: fmt(a.makespanMs) + " → " + fmt(b.makespanMs),
    perSecond: base.toFixed(1) + " → " + grouped.toFixed(1),
    rateChange: (grouped >= base ? "+" : "") + ((grouped / base - 1) * 100).toFixed(1) + "%",
  };
})));
