// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/check-wait-cache.ts [--require-wins] forward.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activeTime } from "./history.ts";

type Summary = { samplesMs: number[]; p50Ms: number; p95Ms: number };
type Phase = Summary & { reads: number; commits: number; queries: number };
type Arm = { toWait: Phase; delivery: Phase; active: Summary; timer: Summary };
type Row = { delayMs: number; priorSteps: number; baseline: Arm; candidate: Arm };
const files = process.argv.slice(2).filter(p => p !== "--require-wins");
assert.equal(files.length, 2, "Pass a forward report followed by a reverse report");
const pairs = 48;
const seen = new Set<string>();

function verify({ samplesMs, p50Ms, p95Ms }: Summary, zero = false) {
  assert.equal(samplesMs.length, pairs);
  assert.ok(samplesMs.every(t => Number.isFinite(t) && (zero ? t === 0 : t > 0)));
  const sorted = samplesMs.toSorted((a, b) => a - b);
  assert.equal(p50Ms, sorted[Math.ceil(pairs * .5) - 1]);
  assert.equal(p95Ms, sorted[Math.ceil(pairs * .95) - 1]);
  if (!zero) {
    const key = JSON.stringify(samplesMs);
    assert.ok(!seen.has(key), "Repeated observations");
    seen.add(key);
  }
}

let environment: unknown;
const rounds = files.map((file, index) => {
  const { date, reverse, firstMeasured, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  assert.equal(reverse, index === 1);
  assert.equal(firstMeasured, reverse ? "candidate" : "baseline");
  assert.deepEqual([env.smoke, env.verified, env.pairs, env.warmups, env.cacheBytes, env.payloadJsonBytes],
    [false, true, pairs, 4, 65_536, 1_023]);
  assert.deepEqual([env.db.fsync, env.db.synchronous_commit], ["on", "on"]);
  assert.match(env.db.version, /^17\.\d+/);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  assert.match(env.pgVersion, /^\d+\.\d+\.\d+$/);
  for (const field of ["platform", "arch", "workload", "timing"]) assert.match(env[field], /\S/);
  assert.match(env.premierRevision, /^[0-9a-f]{40}$/);
  for (const field of ["scriptSha256", "compilerSha256", "premierSourceSha256"]) assert.match(env[field], /^[0-9a-f]{64}$/);
  for (const field of ["image", "bundleHash"]) assert.match(env[field], /^sha256:[0-9a-f]{64}$/);
  assert.match(env.replayPlanHash, /^rplan:[0-9a-f]{32}$/);
  environment ??= env;
  assert.deepEqual(env, environment, "Build, host, database or workload changed");
  const data: Row[] = rows;
  assert.deepEqual(data.map(r => [r.delayMs, r.priorSteps]), [[0, 0], [0, 16], [5, 0], [5, 16]]);
  for (const row of data) {
    for (const arm of ["baseline", "candidate"] as const) {
      const { toWait, delivery, active, timer } = row[arm];
      const writes = row.priorSteps + 1;
      assert.deepEqual([toWait.reads, toWait.commits, toWait.queries], [0, writes, writes]);
      assert.deepEqual([delivery.reads, delivery.commits, delivery.queries], arm === "baseline" ? [1, 2, 3] : [0, 2, 2]);
      verify(toWait);
      verify(delivery);
      verify(active);
      verify(timer, row.delayMs === 0);
      assert.ok(timer.samplesMs.every((t, i) => t <= delivery.samplesMs[i]), "Timer outside delivery");
      assert.deepEqual(active.samplesMs, activeTime(toWait.samplesMs, delivery.samplesMs));
    }
  }
  return data;
});

const format = (s: Summary) => s.p50Ms.toFixed(3) + " / " + s.p95Ms.toFixed(3);
const scores = { delivery: 0, active: 0 };
console.log("Baseline to cached worker, p50 / p95 in ms. Delay is simulated per delivery store call.");
console.table(rounds[0].flatMap(({ delayMs, priorSteps }, i) => (["delivery", "active"] as const).map(phase => {
  const values = rounds.map(r => r[i]);
  const both = values.every(({ baseline: a, candidate: b }) =>
    b[phase].p50Ms < a[phase].p50Ms && b[phase].p95Ms < a[phase].p95Ms);
  scores[phase] += Number(both);
  const [forward, reverse] = values.map(r => format(r.baseline[phase]) + " → " + format(r.candidate[phase]));
  const faster = values.reduce((n, r) => n + r.candidate[phase].samplesMs.filter(
    (ms, j) => ms < r.baseline[phase].samplesMs[j]).length, 0);
  return { delayMs, priorSteps, phase, forward, reverse, faster: faster + "/" + 2 * pairs, both };
})));
console.log("Parking overhead in ms, cached minus baseline p50 / p95. Positive means slower.");
console.table(rounds[0].map(({ delayMs, priorSteps }, i) => {
  const [forward, reverse] = rounds.map(r => {
    const { baseline: a, candidate: b } = r[i];
    return (b.toWait.p50Ms - a.toWait.p50Ms).toFixed(4) + " / " + (b.toWait.p95Ms - a.toWait.p95Ms).toFixed(4);
  });
  return { delayMs, priorSteps, forward, reverse };
}));
console.log(`Lower p50 and p95 twice for delivery in ${scores.delivery}/4 cases and active time in ${scores.active}/4.`);
if (process.argv.includes("--require-wins") && (scores.delivery !== 4 || scores.active !== 4)) process.exitCode = 1;
