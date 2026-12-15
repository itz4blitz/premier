// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/check-notifications.ts first.json repeat.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Sample = {
  id: string; key: string; retryKey: string; elapsedMs: number; rejectedMs: number;
  deadlineMs: number; cutoffMs: number; observedMs: number; completedMs: number;
  version: number; attempts: number[]; effects: number; result: number; receipt: number; scans: number;
};
type Pair = { phaseMs: number; first: string; notify: Sample; poll: Sample };
type Lane = { store: string; pairs: Pair[] };

const trials = 100, intervalMs = 25, backoffMs = 10;
const ids = new Set<string>(), keys = new Set<string>(), series = new Set<string>();
function unique(seen: Set<string>, value: string, label: string) {
  assert.ok(typeof value === "string" && value.trim() && !seen.has(value), "Missing or repeated " + label);
  seen.add(value);
}

function verify(s: Sample) {
  unique(ids, s.id, "execution ID");
  unique(keys, s.key, "effect key");
  assert.equal(s.retryKey, s.key);
  assert.deepEqual([s.version, s.attempts, s.effects, s.result, s.receipt], [3, [1, 2], 1, 42, 42]);
  assert.ok(Number.isSafeInteger(s.scans) && s.scans >= 1);
  assert.ok(Number.isFinite(s.elapsedMs) && s.elapsedMs > 0);
  const { rejectedMs, deadlineMs, cutoffMs, observedMs, completedMs } = s;
  for (const ms of [rejectedMs, deadlineMs, cutoffMs, observedMs, completedMs]) {
    assert.ok(Number.isSafeInteger(ms) && ms > 0);
  }
  assert.ok(deadlineMs >= rejectedMs + backoffMs && cutoffMs >= deadlineMs);
  assert.ok(observedMs >= cutoffMs && completedMs >= observedMs);
  assert.ok(completedMs - rejectedMs <= s.elapsedMs + 1, "Retry outside measured time");
}

function read(file: string) {
  const { date, runId, lanes, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date);
  assert.match(runId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual([env.trials, env.warmups, env.smoke, env.intervalMs, env.backoffMs,
    env.db.fsync, env.db.synchronous_commit], [trials, 10, false, intervalMs, backoffMs, "on", "on"]);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  for (const value of [env.platform, env.arch, env.db.version, env.sqlite]) {
    assert.ok(typeof value === "string" && value.trim());
  }
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const hash of [env.premierSourceSha256, env.compilerSha256, env.benchmarkSha256]) assert.match(hash, /^[a-f0-9]{64}$/);
  for (const hash of [env.bundleHash, env.image]) assert.match(hash, /^sha256:[a-f0-9]{64}$/);
  assert.ok(Array.isArray(lanes));
  const measured: Lane[] = lanes;
  assert.deepEqual(measured.map(l => l.store), ["sqlite", "postgres"]);
  for (const { pairs } of measured) {
    assert.ok(Array.isArray(pairs) && pairs.length === trials);
    let completed = 0;
    for (const [i, pair] of pairs.entries()) {
      assert.deepEqual([pair.phaseMs, pair.first], [i * 7 % intervalMs, i % 2 ? "notify" : "poll"]);
      verify(pair.notify);
      verify(pair.poll);
      const [a, b] = pair.first === "notify" ? [pair.notify, pair.poll] : [pair.poll, pair.notify];
      assert.ok(completed <= a.rejectedMs && a.completedMs <= b.rejectedMs, "Samples out of order");
      completed = b.completedMs;
    }
    for (const mode of ["notify", "poll"] as const) {
      unique(series, JSON.stringify(pairs.map(p => p[mode].elapsedMs)), "latency series");
    }
  }
  return { date, runId, env, lanes: measured };
}

function percentiles(times: number[]) {
  times.sort((a, b) => a - b);
  return [0.5, 0.95].map(q => times[Math.ceil(times.length * q) - 1].toFixed(2)).join("/");
}

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply the first and repeat reports");
const [first, repeat] = files.map(read);
assert.notEqual(first.date, repeat.date);
assert.notEqual(first.runId, repeat.runId);
assert.deepEqual(first.env, repeat.env, "Workload or environment changed");
console.log("Times are p50/p95 in ms. Faster counts paired completions. Lag starts at the retry deadline.");
console.table([first, repeat].flatMap(({ lanes }, i) => lanes.flatMap(({ store, pairs }) =>
  (["notify", "poll"] as const).map(mode => {
    const samples = pairs.map(p => p[mode]);
    const other = mode === "notify" ? "poll" : "notify";
    return {
      run: i ? "repeat" : "first", store, mode,
      elapsed: percentiles(samples.map(s => s.elapsedMs)),
      lag: percentiles(samples.map(s => s.observedMs - s.deadlineMs)),
      faster: pairs.filter(p => p[mode].elapsedMs < p[other].elapsedMs).length,
      scans: samples.reduce((n, s) => n + s.scans, 0),
    };
  }))));
