// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/vercel/check-retry.ts first.json repeat.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const engines = ["premier", "workflow"] as const;
type Engine = typeof engines[number];
type Sample = {
  id: string; runId: string; key: string; retryKey: string; receiptKey: string;
  attempts: number[]; statuses: number[]; effects: number; result: number;
  elapsedMs: number; requestGapMs: number; rejectedMs: number; retryAtMs: number; secondMs: number; completedMs: number;
};
type Pair = { first: Engine } & Record<Engine, Sample>;

const trials = 100, backoffMs = 1000;
const ids = new Set<string>(), keys = new Set<string>(), series = new Set<string>();
function unique(seen: Set<string>, value: string, label: string) {
  assert.ok(typeof value === "string" && value.trim() && !seen.has(value), "Missing or repeated " + label);
  seen.add(value);
}

// Collect every cross-clock mismatch before exiting nonzero so a failed
// check cannot hide the other engine, the second run or any outliers.
const mismatches: { id: string; engine: Engine; gapDiffMs: number; completionDiffMs: number }[] = [];
function verify(engine: Engine, sample: Sample, previous: number) {
  const { id, runId, key, retryKey, receiptKey, attempts, statuses, effects, result,
    elapsedMs, requestGapMs, rejectedMs, retryAtMs, secondMs, completedMs } = sample;
  unique(ids, id, "execution ID");
  if (engine === "premier") assert.equal(runId, id);
  else unique(ids, runId, "Workflow run ID");
  unique(keys, key, "provider key");
  assert.deepEqual([retryKey, receiptKey, attempts, statuses, effects, result], [key, key, [1, 2], [503, 200], 1, 42]);
  for (const t of [rejectedMs, retryAtMs, secondMs, completedMs]) assert.ok(Number.isSafeInteger(t) && t > 0);
  assert.ok(previous <= rejectedMs && rejectedMs + backoffMs <= retryAtMs, "Overlapping trial or short backoff");
  assert.ok(retryAtMs <= secondMs && secondMs <= completedMs, "Early retry or completion");
  assert.ok(Number.isFinite(elapsedMs) && Number.isFinite(requestGapMs) && requestGapMs > 0 && requestGapMs <= elapsedMs);
  // The first request arrives before the rejection is consumed. Allow 1 ms
  // for clock granularity only when comparing wall and monotonic durations.
  const gapDiffMs = secondMs - rejectedMs - requestGapMs;
  const completionDiffMs = completedMs - rejectedMs - elapsedMs;
  if (gapDiffMs > 1 || completionDiffMs > 1) mismatches.push({ id, engine, gapDiffMs, completionDiffMs });
  return completedMs;
}

function read(file: string) {
  const { date, runId, pairs, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof date === "string" && Number.isFinite(Date.parse(date)) && new Date(date).toISOString() === date);
  assert.match(runId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  unique(ids, runId, "benchmark run ID");
  assert.deepEqual([env.smoke, env.warmups, env.trials, env.queueConcurrency, env.backoffMs, env.maxAttempts,
    env.intervalMs, env.payloadJsonBytes, env.db.fsync, env.db.synchronous_commit],
    [false, 10, trials, 2, backoffMs, 2, 1000, 1023, "on", "on"]);
  assert.deepEqual([env.workflow, env.core, env.world, env.builder, env.pg],
    ["5.10.1", "5.10.1", "5.6.3", "5.2.2", "8.23.1"]);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  for (const field of [env.platform, env.arch, env.db.version, env.workflowId]) assert.ok(typeof field === "string" && field.trim());
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const hash of [env.premierSourceSha256, env.compilerSha256, env.benchmarkSha256, env.workflowSha256]) {
    assert.match(hash, /^[a-f0-9]{64}$/);
  }
  for (const hash of [env.bundleHash, env.image]) assert.match(hash, /^sha256:[a-f0-9]{64}$/);
  assert.ok(Array.isArray(pairs) && pairs.length === trials);
  const measured: Pair[] = pairs;
  let previous = 0;
  for (const [i, pair] of measured.entries()) {
    const first = i % 2 ? "premier" : "workflow";
    assert.equal(pair.first, first);
    previous = verify(first, pair[first], previous);
    const second = first === "premier" ? "workflow" : "premier";
    previous = verify(second, pair[second], previous);
  }
  for (const name of engines) unique(series, JSON.stringify(measured.map(p => p[name].elapsedMs).sort()), "latency series");
  return { date, env, pairs: measured };
}

function percentiles(values: number[]) {
  values.sort((a, b) => a - b);
  return [0.5, 0.95].map(q => values[Math.ceil(values.length * q) - 1].toFixed(2)).join("/");
}

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply the first and repeat reports");
const [first, repeat] = files.map(read);
assert.notEqual(first.date, repeat.date);
assert.deepEqual(first.env, repeat.env, "Workload or environment changed");
console.log("Times are p50/p95 in ms. Faster counts paired completions.");
console.table([first, repeat].flatMap(({ pairs }, i) => engines.map(engine => {
  const other = engine === "premier" ? "workflow" : "premier";
  return {
    round: i ? "repeat" : "first", engine,
    elapsed: percentiles(pairs.map(p => p[engine].elapsedMs)),
    gap: percentiles(pairs.map(p => p[engine].requestGapMs)),
    faster: pairs.filter(p => p[engine].elapsedMs < p[other].elapsedMs).length,
    ties: pairs.filter(p => p[engine].elapsedMs === p[other].elapsedMs).length,
  };
})));
if (mismatches.length) {
  console.error("Failed cross-clock checks (1 ms tolerance)", mismatches);
  process.exitCode = 1;
}
