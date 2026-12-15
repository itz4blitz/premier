// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/check-paced.ts first.json repeat.json
// Recompute all figures offline, independently of the load generator.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const engines = ["dbos", "premier", "grouped"] as const;
type Engine = typeof engines[number];
type Request = { offsetMs: number; latencyMs: number; ackMs?: number };
type Window = {
  engine: Engine; parkMs: number; nodeCpuMs: number; walBytes: number; sqlCalls?: number; requests: Request[];
};
type Row = { rate: number; count: number; warmups: number; windows: Window[] };
const order = [...engines, "premier", "grouped", "dbos", "grouped", "dbos", "premier"];
const count = 360, timeoutMs = 30_000, groupLimit = 32;

function verifyWindow(w: Window, rate: number, label: string, seen: Set<string>) {
  const { engine, parkMs, nodeCpuMs, walBytes, sqlCalls, requests } = w;
  const dbos = engine === "dbos";
  assert.deepEqual(Object.keys(w).sort(), ["engine", "parkMs", "nodeCpuMs", "walBytes", "requests",
    ...(dbos ? [] : ["sqlCalls"])].sort(), label + " fields");
  assert.ok(Number.isFinite(parkMs) && parkMs > 0 && parkMs <= timeoutMs, label + " parking time");
  assert.ok(Number.isFinite(nodeCpuMs) && nodeCpuMs >= 0, label + " CPU time");
  assert.ok(Number.isSafeInteger(walBytes) && walBytes > 0, label + " WAL bytes");
  if (!dbos) {
    const min = 3 * (engine === "grouped" ? Math.ceil(count / groupLimit) : count);
    assert.ok(sqlCalls !== undefined && Number.isSafeInteger(sqlCalls) && sqlCalls >= min && sqlCalls <= 3 * count,
      label + " delivery SQL calls");
  }
  assert.ok(Array.isArray(requests) && requests.length === count, label + " request count");
  let previous = 0;
  const fields = dbos ? ["ackMs", "latencyMs", "offsetMs"] : ["latencyMs", "offsetMs"];
  for (const [i, r] of requests.entries()) {
    const at = label + " request " + i;
    const { offsetMs, latencyMs, ackMs } = r;
    assert.deepEqual(Object.keys(r).sort(), fields, at + " fields");
    assert.ok(Number.isFinite(offsetMs) && offsetMs >= previous && offsetMs >= i * 1000 / rate, at + " launch");
    assert.ok(Number.isFinite(latencyMs) && latencyMs > 0 && offsetMs + latencyMs <= timeoutMs, at + " completion");
    if (dbos) assert.ok(ackMs !== undefined && Number.isFinite(ackMs) && ackMs > 0 && ackMs <= latencyMs, at + " send");
    previous = offsetMs;
  }
  // Neither a different engine label nor a new ack, CPU or WAL counter makes a second series.
  const key = JSON.stringify(requests.map(r => [r.offsetMs, r.latencyMs]));
  assert.ok(!seen.has(key), label + " repeated request series");
  seen.add(key);
}

function read(file: string, seen: Set<string>) {
  const stat = statSync(file);
  assert.ok(stat.isFile() && stat.size <= 4 * 1024 * 1024, file + " expected a bounded JSON report");
  const { date, runId, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date);
  assert.match(runId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(env.smoke, false);
  assert.equal(env.verified, true);
  assert.equal(env.poolLimitPerEngine, 10);
  assert.equal(env.timeoutMs, timeoutMs);
  assert.equal(env.payloadJsonBytes, 1024);
  assert.equal(env.groupLimit, groupLimit);
  assert.equal(env.dbos, "5.7.0");
  assert.equal(env.pg, "8.23.1");
  assert.equal(env.db.fsync, "on");
  assert.equal(env.db.synchronous_commit, "on");
  assert.match(env.db.version, /^17\.\d+$/);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const digest of [env.compilerSha256, env.premierSourceSha256, env.benchmarkSha256]) {
    assert.match(digest, /^[a-f0-9]{64}$/);
  }
  for (const digest of [env.bundleHash, env.image]) assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  for (const field of ["arch", "platform", "workload", "timing", "delivery", "diagnostics", "verification"]) {
    assert.ok(typeof env[field] === "string" && env[field].trim(), file + " missing " + field);
  }
  assert.ok(Array.isArray(rows) && rows.length === 2, file + " rate count");
  const measurements: Row[] = rows;
  for (const [i, row] of measurements.entries()) {
    const { windows, ...settings } = row;
    assert.deepEqual(settings, { rate: [200, 600][i], count, warmups: 24 }, file + " paced workload");
    assert.ok(Array.isArray(windows) && windows.length === order.length, file + " window count");
    assert.deepEqual(windows.map(w => w.engine), order, file + " engine order");
    windows.forEach((w, j) => verifyWindow(w, row.rate, [file, row.rate, w.engine, j].join(" "), seen));
  }
  return { date, runId, env, measurements };
}

function percentile(data: number[], p = 50) {
  return data.toSorted((a, b) => a - b)[Math.ceil(data.length * p / 100) - 1].toFixed(2);
}

function summarize(run: string, { rate, windows }: Row, engine: Engine) {
  const selected = windows.filter(w => w.engine === engine);
  const end = count * 1000 / rate;
  const requests = selected.flatMap(w => w.requests);
  const lag = selected.flatMap(w => w.requests.map((r, i) => r.offsetMs - i * 1000 / rate));
  const scheduled = requests.map((r, i) => lag[i] + r.latencyMs);
  const finishes = selected.map(w => w.requests.map(r => r.offsetMs + r.latencyMs));
  return {
    run, rate, engine, scheduledMs: [50, 95, 99].map(p => percentile(scheduled, p)).join("/"),
    lag95: percentile(lag, 95), invoke95: percentile(requests.map(r => r.latencyMs), 95),
    ack95: engine === "dbos" ? percentile(requests.map(r => r.ackMs!), 95) : "-",
    backlog: finishes.map(f => f.filter(ms => ms > end).length).join("/"),
    drain50: percentile(finishes.map(f => Math.max(0, Math.max(...f) - end))),
    sql: engine === "dbos" ? "-" : selected.map(w => w.sqlCalls).join("/"),
    park50: percentile(selected.map(w => w.parkMs)), cpu50: percentile(selected.map(w => w.nodeCpuMs)),
    walKiB50: percentile(selected.map(w => w.walBytes / 1024)),
  };
}

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply two full paced reports");
const seen = new Set<string>();
const [first, repeat] = files.map(file => read(file, seen));
assert.notEqual(first.date, repeat.date, "Repeated timestamp");
assert.notEqual(first.runId, repeat.runId, "Repeated run ID");
assert.deepEqual(first.env, repeat.env, "Different environments or workloads");
console.log("Times in ms. Scheduled-to-result p50/p95/p99, launch lag, invocation-to-result and DBOS send ack use 1,080 requests per row.");
console.log("Backlog counts results outstanding at 360/rate seconds. Backlog and SQL show each window in order. Other diagnostics are window medians.");
console.table([first, repeat].flatMap((report, i) => report.measurements.flatMap(row =>
  engines.map(engine => summarize(i ? "repeat" : "first", row, engine)))));
