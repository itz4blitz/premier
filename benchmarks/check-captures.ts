// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-captures.ts [--growth] first.json repeat.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Sample = { p50: number; p95: number };
type Row = {
  driver: string; cache: string; captureBytes: number; terminal: boolean; trials: number; warmups: number;
  samples: [number[], number[]]; before: Sample; after: Sample; medianSavings: number;
};
const files = process.argv.slice(2);
const growth = files[0] === "--growth";
if (growth) files.shift();
assert.equal(files.length, 2, "Supply two independent reports");
const phases = ["reused", "cleared", "reopen"].flatMap(cache =>
  ["full", "worker"].flatMap(driver => [0, 1024, 65536].map(n => [cache, driver, n])));
const observations = new Set<string>();
const dates = new Set<string>();
let environment: unknown;

function percentile(samples: number[], p: number) {
  const sorted = samples.toSorted((a, b) => a - b);
  return +sorted[Math.ceil(p * sorted.length) - 1].toFixed(2);
}

const rounds = files.map(file => {
  const { date, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(new Date(date).toISOString(), date);
  assert.ok(!dates.has(date), "Repeated date");
  dates.add(date);
  assert.equal(env.smoke, false);
  assert.equal(env.units, "microseconds");
  assert.equal(env.base, growth ? "65363d4" : "dde1ec9");
  assert.match(env.revision, /^[a-f0-9]{7,40}$/);
  assert.notEqual(env.base, env.revision);
  assert.match(env.node, /^v\d+\.\d+\.\d+$/);
  assert.match(env.sqlite, /^\d+\.\d+\.\d+$/);
  assert.match(env.stepChainSha256, /^[a-f0-9]{64}$/);
  environment ??= env;
  assert.deepEqual(env, environment, "Different host, compiler output or revision");
  const measured: Row[] = rows;
  assert.deepEqual(measured.map(r => [r.cache, r.driver, r.captureBytes]), phases);
  for (const r of measured) {
    const trials = r.cache === "reopen" ? 64 : 256;
    assert.deepEqual([r.terminal, r.trials, r.warmups, r.samples.length], [false, trials, trials / 8, 2]);
    for (const [i, times] of r.samples.entries()) {
      assert.equal(times.length, trials);
      assert.ok(times.every(t => Number.isFinite(t) && t > 0));
      const fingerprint = JSON.stringify(times.toSorted((a, b) => a - b));
      assert.ok(!observations.has(fingerprint), "Repeated latency series");
      observations.add(fingerprint);
      assert.deepEqual(i ? r.after : r.before, { p50: percentile(times, .50), p95: percentile(times, .95) });
    }
    assert.equal(r.medianSavings, percentile(r.samples[0].map((t, i) => t - r.samples[1][i]), .50));
  }
  return measured;
});

console.log("Times in microseconds, before and after at p50 / p95. Paired savings are the median old minus new.");
const format = (a: Sample) => a.p50 + "/" + a.p95;
console.table(rounds[0].map(({ driver, cache, captureBytes }, i) => {
  const [first, second] = rounds.map(run => run[i]);
  return { driver, cache, captureBytes, old1: format(first.before), new1: format(first.after),
    old2: format(second.before), new2: format(second.after), saved1: first.medianSavings, saved2: second.medianSavings };
}));
