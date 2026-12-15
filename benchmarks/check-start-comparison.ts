// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-start-comparison.ts first.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Sample = {
  samplesMs: number[]; p50Ms: number; p95Ms: number;
  counts: { writeOperations: number; writeCommits: number; separateMemoryAlarms: number; sql: number };
};
type Row = {
  mode: string; steps: number; trials: number; warmups: number; moduleSha256: string;
  bundleHash: string; verifiedCallsAndUniqueKeysPerTrial: number; current: Sample; baseline: Sample;
};
const series = new Set<string>();
function verify(sample: Sample, n: number, commits: number, alarms: number) {
  const sorted = sample.samplesMs.toSorted((a, b) => a - b);
  assert.equal(sorted.length, n);
  assert.ok(sorted.every(t => Number.isFinite(t) && t > 0));
  const fingerprint = JSON.stringify(sorted);
  assert.ok(!series.has(fingerprint), "Duplicate measurement");
  series.add(fingerprint);
  assert.equal(sample.p50Ms, Number(sorted[n / 2 - 1].toFixed(4)));
  assert.equal(sample.p95Ms, Number(sorted[Math.ceil(n * .95) - 1].toFixed(4)));
  assert.equal(sample.counts.writeCommits, commits);
  assert.equal(sample.counts.separateMemoryAlarms, alarms);
  assert.equal(sample.counts.writeOperations, commits + alarms);
  assert.ok(Number.isSafeInteger(sample.counts.sql) && sample.counts.sql > 0);
}

function read(path: string, reverseOrder: boolean) {
  const { date, rows, reverse, firstMeasured, ...environment } = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(new Date(date).toISOString(), date);
  assert.equal(reverse, reverseOrder);
  assert.equal(firstMeasured, reverseOrder ? "baseline" : "current");
  assert.equal(environment.smoke, false);
  const eager = environment.baseline === "split-start";
  const retry = environment.baseline === "retry-no-hints";
  if (retry) assert.match(environment.timing, /^Both call startAndDrive on the same module with literal retry options\./);
  if (!eager && !retry) assert.equal(environment.baseline, "68578706c5e9b2a3874dcb18500792a3294d4525");
  assert.match(environment.current, /^[a-f0-9]{40}$/);
  assert.notEqual(environment.current, environment.baseline);
  assert.match(environment.compilerSha256, /^[a-f0-9]{64}$/);
  assert.match(environment.runtimeSha256, /^[a-f0-9]{64}$/);
  const data: Row[] = rows;
  assert.equal(data.length, 6);
  const settings = data.map(({ current, baseline, ...row }, i) => {
    const disk = i % 2 === 1;
    const { steps, trials } = row;
    assert.equal(row.mode, disk ? "node-file" : "memory");
    assert.equal(steps, [1, 3, 8][Math.floor(i / 2)]);
    assert.equal(row.verifiedCallsAndUniqueKeysPerTrial, steps);
    assert.deepEqual([trials, row.warmups], disk ? [64, 8] : [160, 16]);
    assert.match(row.moduleSha256, /^[a-f0-9]{64}$/);
    assert.match(row.bundleHash, /^sha256:[a-f0-9]{64}$/);
    assert.equal(row.moduleSha256, data[i - i % 2].moduleSha256);
    assert.equal(row.bundleHash, data[i - i % 2].bundleHash);
    if (retry) {
      verify(baseline, trials, 4 * steps + 2, 0);
      verify(current, trials, steps + 1, 0);
      return { ...row, oldCounts: baseline.counts, newCounts: current.counts };
    }
    if (eager) {
      verify(baseline, trials, steps + 3, 0);
      verify(current, trials, steps + 1, 0);
      return { ...row, oldCounts: baseline.counts, newCounts: current.counts };
    }
    verify(baseline, trials, 2 * steps + (disk ? 3 : 2), disk ? 0 : 1);
    verify(current, trials, steps + 3, 0);
    // The initial experiment read the deadline only during start. The
    // rollback fix also checks it on the first turn, after the host commits.
    const reads = environment.current.startsWith("253e447") ? 1 : 2;
    assert.equal(baseline.counts.sql - current.counts.sql, steps - 1 - (disk ? reads : 0));
    return { ...row, oldCounts: baseline.counts, newCounts: current.counts };
  });
  return { date, setup: { ...environment, settings }, data };
}
assert.equal(process.argv.length, 4, "Provide the two reports in measurement order");
const a = read(process.argv[2], false), b = read(process.argv[3], true);
assert.notEqual(a.date, b.date);
assert.deepEqual(a.setup, b.setup, "Workload, build, operator counts or environment changed");
console.table(a.data.map(({ mode, steps, trials }, i) => {
  const results = [a.data[i], b.data[i]];
  const wins = results.map(r => r.current.samplesMs.filter((t, j) => t < r.baseline.samplesMs[j]).length);
  const improved = (stat: "p50Ms" | "p95Ms") => results.every(r => r.current[stat] < r.baseline[stat]);
  return { mode, steps, trials, fasterFirst: wins[0], fasterRepeat: wins[1],
    lowerP50Twice: improved("p50Ms"), lowerP95Twice: improved("p95Ms") };
}));
