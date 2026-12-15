// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/check-load.ts first.json repeat.json
// Only reads saved PG load reports. No SDK, compiler or database required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Engine = "premier" | "dbos" | "grouped" | "ungrouped";
const compared = (engine: Engine) => engine === "grouped" || engine === "ungrouped";
type Sample = { offsetMs: number; latencyMs: number; ackMs?: number };
type Burst = {
  makespanMs: number; requestsPerSecond: number; nodeCpuMs: number; walBytes: number; requests: Sample[]; sqlCalls?: number;
};
type Row = { width: number; warmups: number; pairs: number } & Record<Engine, { bursts: Burst[] }>;
function lanes(grouped: boolean): Engine[] {
  return grouped ? ["ungrouped", "grouped"] : ["premier", "dbos"];
}
const matrix = [[1, 12, 100], [32, 4, 20], [256, 4, 20]];

function percentiles(data: number[]) {
  const sorted = data.toSorted((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(p * sorted.length / 100) - 1];
  return { p50: rank(50), p95: rank(95), p99: rank(99) };
}

function summarize(engine: Engine, bursts: Burst[]) {
  const requests = bursts.flatMap(b => b.requests);
  const totalMs = bursts.reduce((sum, b) => sum + b.makespanMs, 0);
  return {
    completed: requests.length, errors: 0, unfinished: 0,
    ...(compared(engine) && { sqlCalls: percentiles(bursts.map(b => b.sqlCalls!)) }),
    latencyMs: percentiles(requests.map(r => r.latencyMs)),
    fromReleaseMs: percentiles(requests.map(r => r.offsetMs + r.latencyMs)),
    ...(engine === "dbos" && { sendAckMs: percentiles(requests.map(r => r.ackMs!)) }),
    makespanMs: percentiles(bursts.map(b => b.makespanMs)),
    requestsPerSecond: percentiles(bursts.map(b => b.requestsPerSecond)),
    aggregateRequestsPerSecond: requests.length * 1000 / totalMs,
    nodeCpuMs: percentiles(bursts.map(b => b.nodeCpuMs)),
    walBytes: percentiles(bursts.map(b => b.walBytes)),
  };
}

function verifyBursts(engine: Engine, row: Row, label: string) {
  const { bursts, ...reported } = row[engine];
  assert.ok(Array.isArray(bursts) && bursts.length === row.pairs, label + " burst count");
  for (const [i, burst] of bursts.entries()) {
    const at = label + " burst " + i;
    const { requests, makespanMs, requestsPerSecond, walBytes, nodeCpuMs } = burst;
    assert.ok(Array.isArray(requests) && requests.length === row.width, at + " request count");
    assert.ok(Number.isSafeInteger(walBytes) && walBytes > 0, at + " WAL delta");
    assert.ok(Number.isFinite(nodeCpuMs) && nodeCpuMs >= 0, at + " CPU time");
    if (compared(engine)) {
      const maximum = 3 * row.width;
      const minimum = engine === "ungrouped" ? maximum : 3 * Math.ceil(row.width / 32);
      assert.ok(Number.isSafeInteger(burst.sqlCalls) && burst.sqlCalls! >= minimum &&
        burst.sqlCalls! <= maximum, at + " delivery SQL calls");
    } else assert.equal(burst.sqlCalls, undefined);
    let previous = 0, end = 0;
    for (const { offsetMs, latencyMs, ackMs } of requests) {
      assert.ok(Number.isFinite(offsetMs) && offsetMs >= previous, at + " launch order");
      assert.ok(Number.isFinite(latencyMs) && latencyMs > 0, at + " latency");
      if (engine === "dbos") {
        assert.ok(ackMs !== undefined && Number.isFinite(ackMs) && ackMs > 0 && ackMs <= latencyMs, at + " DBOS send");
      } else assert.equal(ackMs, undefined, at + " unexpected separate acknowledgement");
      end = Math.max(end, offsetMs + latencyMs);
      previous = offsetMs;
    }
    assert.ok(end <= 30_000, at + " timeout");
    assert.equal(makespanMs, end, at + " makespan");
    assert.equal(requestsPerSecond, row.width * 1000 / end, at + " throughput");
  }
  assert.deepEqual(reported, summarize(engine, bursts), label + " summary differs from raw measurements");
}

function read(file: string) {
  const { date, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date);
  assert.equal(env.smoke, false, "Smoke reports cannot establish a measurement");
  assert.equal(env.verified, true);
  assert.equal(env.poolLimitPerEngine, 10);
  assert.equal(env.timeoutMs, 30_000);
  assert.equal(env.payloadJsonBytes, 1024);
  assert.equal(env.db.fsync, "on");
  assert.equal(env.db.synchronous_commit, "on");
  assert.match(env.db.version, /^17\.\d+$/);
  const grouped = "groupLimit" in env;
  if (grouped) {
    assert.equal(env.groupLimit, 32);
    assert.equal(env.dbos, undefined);
    assert.match(env.workload, /Even pairs ungrouped first, odd pairs grouped first/);
    assert.match(env.diagnostics, /client\.query invocations during delivery only/);
  } else assert.equal(env.dbos, "5.7.0");
  // The original DBOS reports predate source hashes.
  if (grouped || "premierRevision" in env || "premierSourceSha256" in env) {
    assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
    assert.match(env.premierSourceSha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(env.pg, "8.23.1");
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  assert.match(env.compilerSha256, /^[a-f0-9]{64}$/);
  for (const digest of [env.bundleHash, env.image]) assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  for (const field of ["arch", "platform", "workload", "timing", "delivery", "diagnostics", "verification"]) {
    assert.ok(typeof env[field] === "string" && env[field].trim(), file + " missing " + field);
  }
  assert.ok(Array.isArray(rows));
  const measurements: Row[] = rows;
  assert.deepEqual(measurements.map(r => [r.width, r.warmups, r.pairs]), matrix, file + " load matrix");
  for (const row of measurements) {
    assert.deepEqual(Object.keys(row).sort(), ["width", "warmups", "pairs", ...lanes(grouped)].sort());
    for (const engine of lanes(grouped)) verifyBursts(engine, row, [file, row.width, engine].join(" "));
  }
  return { date, env, measurements };
}

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply two full load reports");
const [first, repeat] = files.map(file => read(file));
assert.notEqual(first.date, repeat.date, "Repeated report timestamp");
assert.deepEqual(first.env, repeat.env, "Different environments or workload");
const engines = lanes("groupLimit" in first.env);
const output = [];
const observed = new Set<string>();
for (const [i, [width]] of matrix.entries()) {
  for (const engine of engines) {
    const a = first.measurements[i][engine].bursts, b = repeat.measurements[i][engine].bursts;
    // Reject copied request series even if timestamps, burst order or CPU counters changed.
    const signature = (bursts: Burst[]) => bursts.map(burst =>
      JSON.stringify(burst.requests.map(r => [r.offsetMs, r.latencyMs, r.ackMs]))).sort().join("|");
    for (const bursts of [a, b]) {
      const key = signature(bursts);
      assert.ok(!observed.has(key), "Repeated request series for " + engine + " at width " + width);
      observed.add(key);
    }
    for (const [run, bursts] of [["first", a], ["repeat", b], ["pooled", [...a, ...b]]] as const) {
      const s = summarize(engine, [...bursts]);
      const format = (values: typeof s.latencyMs) => Object.values(values).map(n => n.toFixed(2)).join("/");
      output.push({ width, engine, run, requests: s.completed, latencyMs: format(s.latencyMs),
        makespanMs: format(s.makespanMs), burstReqPerSec: format(s.requestsPerSecond),
        aggregateReqPerSec: s.aggregateRequestsPerSecond.toFixed(2),
        ...(s.sqlCalls && { sqlCallsPerBurst: format(s.sqlCalls) }) });
    }
  }
}
console.log("Verified two full reports. Percentiles are p50/p95/p99. Pooled rows use all raw samples.");
console.table(output);
