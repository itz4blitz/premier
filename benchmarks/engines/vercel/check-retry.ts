// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/vercel/check-retry.ts first.json repeat.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const engines = ["premier", "workflow"] as const;
type Engine = typeof engines[number];
type Stamp = { beforeMs: number; wallMs: number; afterMs: number; widthMs: number };
type Clocks = { startMs: number; first: Stamp; rejected: Stamp; second: Stamp; completed: Stamp };
type Sample = {
  id: string; runId: string; key: string; retryKey: string; receiptKey: string;
  attempts: number[]; statuses: (number | null)[]; effects: number; result: number | { value: number; receipt: string };
  loss?: {
    committedMs: number; droppedMs: number; replayedMs: number; code: string; firstReceipt: string; retryReceipt: string;
    provider: { key: string; amount: number; value: number; receipt: string; requests: number };
  };
  elapsedMs: number; requestGapMs: number; rejectedMs: number; retryAtMs: number; secondMs: number; completedMs: number;
  clocks?: Clocks;
};
type Pair = { first: Engine } & Record<Engine, Sample>;

const trials = 100, backoffMs = 1000;
const ids = new Set<string>(), keys = new Set<string>(), series = new Set<string>();
const receipts = new Set<string>();
function unique(seen: Set<string>, value: string, label: string) {
  assert.ok(typeof value === "string" && value.trim() && !seen.has(value), "Missing or repeated " + label);
  seen.add(value);
}

type Previous = { wall: number; monotonic: number };
function verifyClocks(sample: Sample, previous: Previous) {
  const c = sample.clocks;
  assert.ok(c && Number.isFinite(c.startMs) && c.startMs >= previous.monotonic, "Missing or overlapping clock brackets");
  let wall = previous.wall, monotonic = c.startMs;
  for (const stamp of [c.first, c.rejected, c.second, c.completed]) {
    assert.ok(stamp && Number.isSafeInteger(stamp.wallMs) && stamp.wallMs > 0 && stamp.wallMs >= wall, "Unordered wall stamps");
    assert.ok(Number.isFinite(stamp.beforeMs) && Number.isFinite(stamp.afterMs) &&
      monotonic <= stamp.beforeMs && stamp.beforeMs <= stamp.afterMs, "Unordered monotonic brackets");
    assert.equal(stamp.widthMs, stamp.afterMs - stamp.beforeMs, "Incorrect clock bracket width");
    wall = stamp.wallMs;
    monotonic = stamp.afterMs;
  }
  assert.deepEqual([c.rejected.wallMs, c.second.wallMs, c.completed.wallMs],
    [sample.rejectedMs, sample.secondMs, sample.completedMs], "Wall stamps disagree with trial");
  assert.equal(c.second.beforeMs - c.first.beforeMs, sample.requestGapMs, "HTTP gap disagrees with clock brackets");
  assert.equal(c.completed.beforeMs - c.startMs, sample.elapsedMs, "Elapsed time disagrees with clock brackets");
}

// Compare the same two events for diagnosis. The strict historical gates
// below use wider monotonic intervals and remain independent of this result.
function diagnose(from: Stamp, to: Stamp) {
  const wallMs = to.wallMs - from.wallMs;
  const minMs = to.beforeMs - from.afterMs, maxMs = to.afterMs - from.beforeMs;
  const outsideMs = Math.max(0, wallMs - maxMs, minMs - wallMs);
  return { wallMs, minMs, maxMs, outsideMs,
    diagnosis: outsideMs > 1 ? "skew beyond read bounds" : "consistent with read uncertainty" };
}

// For each reading there is a range of possible offsets between clocks.
// A wall timestamp rounded down to a millisecond was sampled between the
// two monotonic timestamps. Intersect these ranges in observation order.
// An empty intersection rules out a single offset for the current segment.
// This diagnostic does not change either the raw samples or the strict test.
function reportClockOffsets(pairs: Pair[]) {
  const origin = pairs[0].premier.clocks!.first.wallMs;
  let low = -Infinity, high = Infinity;
  const changes: string[] = [];
  for (const [i, pair] of pairs.entries()) {
    for (const engine of [pair.first, pair.first === "workflow" ? "premier" : "workflow"] as const) {
      const clocks = pair[engine].clocks!;
      for (const event of ["first", "rejected", "second", "completed"] as const) {
        const stamp = clocks[event];
        const wall = stamp.wallMs - origin;
        const min = wall - stamp.afterMs, max = wall + 1 - stamp.beforeMs;
        if (min >= high || max <= low) {
          changes.push((stamp.beforeMs / 1000).toFixed(3) + "s at pair " + (i + 1) + " " + engine + " " + event);
          low = -Infinity;
          high = Infinity;
        }
        low = Math.max(low, min);
        high = Math.min(high, max);
      }
    }
  }
  console.log("First readings incompatible with the preceding clock offset", changes);
}

// Collect every cross-clock mismatch before exiting nonzero so a failed
// check cannot hide the other engine, the second run or any outliers.
const mismatches: { id: string; engine: Engine; gapDiffMs: number; completionDiffMs: number;
  gap?: ReturnType<typeof diagnose>; completion?: ReturnType<typeof diagnose> }[] = [];
function verify(engine: Engine, sample: Sample, previous: Previous, bracketed: boolean, lost: boolean) {
  const { id, runId, key, retryKey, receiptKey, attempts, statuses, effects, result,
    elapsedMs, requestGapMs, rejectedMs, retryAtMs, secondMs, completedMs } = sample;
  unique(ids, id, "execution ID");
  if (engine === "premier") assert.equal(runId, id);
  else unique(ids, runId, "Workflow run ID");
  unique(keys, key, "provider key");
  assert.deepEqual([retryKey, receiptKey, attempts, statuses, effects], [key, key, [1, 2], [lost ? null : 503, 200], 1]);
  for (const t of [rejectedMs, retryAtMs, secondMs, completedMs]) assert.ok(Number.isSafeInteger(t) && t > 0);
  assert.ok(previous.wall <= rejectedMs && rejectedMs + backoffMs <= retryAtMs, "Overlapping trial or short backoff");
  assert.ok(retryAtMs <= secondMs && secondMs <= completedMs, "Early retry or completion");
  assert.ok(Number.isFinite(elapsedMs) && Number.isFinite(requestGapMs) && requestGapMs > 0 && requestGapMs <= elapsedMs);
  if (bracketed) verifyClocks(sample, previous);
  else assert.equal(sample.clocks, undefined, "Clock brackets require a format marker");
  if (lost) {
    const { loss, clocks } = sample;
    assert.ok(loss && clocks);
    assert.match(loss.firstReceipt, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    unique(receipts, loss.firstReceipt, "provider receipt");
    assert.equal(loss.retryReceipt, loss.firstReceipt);
    assert.deepEqual(loss.provider, { key, amount: 41, value: 42, receipt: loss.firstReceipt, requests: 2 });
    assert.deepEqual(result, { value: 42, receipt: loss.firstReceipt });
    assert.ok(loss.code === "UND_ERR_SOCKET" || loss.code === "ECONNRESET");
    assert.ok([loss.committedMs, loss.droppedMs, loss.replayedMs].every(Number.isFinite));
    assert.ok(clocks.first.afterMs <= loss.committedMs && loss.committedMs <= loss.droppedMs &&
      loss.droppedMs <= clocks.rejected.beforeMs && clocks.second.afterMs <= loss.replayedMs &&
      loss.replayedMs <= clocks.completed.beforeMs, "Provider commit, socket drop or replay out of order");
  } else {
    assert.equal(sample.loss, undefined);
    assert.equal(result, 42);
  }
  // The first request arrives before the failure is observed. Allow 1 ms
  // for clock granularity only when comparing wall and monotonic durations.
  const gapDiffMs = secondMs - rejectedMs - requestGapMs;
  const completionDiffMs = completedMs - rejectedMs - elapsedMs;
  const c = sample.clocks;
  if (gapDiffMs > 1 || completionDiffMs > 1) mismatches.push({ id, engine, gapDiffMs, completionDiffMs,
    ...(c && gapDiffMs > 1 && { gap: diagnose(c.rejected, c.second) }),
    ...(c && completionDiffMs > 1 && { completion: diagnose(c.rejected, c.completed) }) });
  return { wall: completedMs, monotonic: c?.completed.afterMs ?? 0 };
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
  const bracketed = env.clockFormat !== undefined;
  if (bracketed) assert.equal(env.clockFormat, "bracketed-v1", "Unknown clock format");
  const lost = env.lostResponse === true;
  if (lost) assert.ok(bracketed);
  let previous = { wall: 0, monotonic: 0 };
  for (const [i, pair] of measured.entries()) {
    const first = i % 2 ? "premier" : "workflow";
    assert.equal(pair.first, first);
    previous = verify(first, pair[first], previous, bracketed, lost);
    const second = first === "premier" ? "workflow" : "premier";
    previous = verify(second, pair[second], previous, bracketed, lost);
  }
  if (bracketed) reportClockOffsets(measured);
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
if (first.env.lostResponse) console.log("Lost response after provider commit, two requests per effect.");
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
