// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-dispatch-revisions.ts first.json repeat.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Series = {
  samplesMs: number[]; p50Ms: number; p95Ms: number;
  counts: { sql: number; writeCommits: number; readOnlyTransactions: number; autocommitWrites: number; savepoints: number };
};
type Row = {
  mode: string; steps: number; moduleSha256: string; warmups: number; trials: number;
  verifiedCallsAndUniqueKeysPerTrial: number; current: Series; baseline: Series;
};
const series = new Set<string>();
const us = (ms: number) => (ms * 1000).toFixed(1);
function verify(s: Series, trials: number, commits: number) {
  const sorted = s.samplesMs.toSorted((a,b) => a - b);
  assert.equal(sorted.length, trials);
  assert.ok(sorted.every(n => n > 0 && Number.isFinite(n)));
  const fingerprint = JSON.stringify(sorted);
  assert.ok(!series.has(fingerprint), "Repeated series");
  series.add(fingerprint);
  assert.equal(s.p50Ms, Number(sorted[trials / 2 - 1].toFixed(4)));
  assert.equal(s.p95Ms, Number(sorted[Math.ceil(0.95 * trials) - 1].toFixed(4)));
  assert.equal(s.counts.writeCommits, commits);
  assert.ok(Number.isSafeInteger(s.counts.sql) && s.counts.sql > 0);
  return us(s.p50Ms) + "/" + us(s.p95Ms);
}

function read(path: string) {
  const { date, rows, ...env } = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(env.smoke, false);
  assert.equal(env.baseline, "c1f85cf8e0c411deb02a7b0377426f565ad5d250");
  assert.match(env.current, /^[a-f0-9]{40}$/);
  assert.notEqual(env.current, env.baseline);
  assert.match(env.runtimeSha256, /^[a-f0-9]{64}$/);
  assert.match(env.compilerSha256, /^[a-f0-9]{64}$/);
  assert.equal(new Date(date).toISOString(), date);
  const data: Row[] = rows;
  assert.equal(data.length, 9);
  const summaries = data.map(({ current, baseline, ...row }, i) => {
    const { mode, steps, trials, warmups } = row;
    assert.equal(mode, ["memory-reused", "memory-cleared", "node-reopen"][i % 3]);
    assert.equal(steps, [1, 3, 8][Math.floor(i / 3)]);
    assert.equal(row.verifiedCallsAndUniqueKeysPerTrial, steps);
    assert.match(row.moduleSha256, /^[a-f0-9]{64}$/);
    assert.equal(row.moduleSha256, data[i - i % 3].moduleSha256);
    assert.deepEqual([trials, warmups], mode === "node-reopen" ? [48, 8] : [160, 16]);
    const old = verify(baseline, trials, steps + 1);
    const now = verify(current, trials, steps + 1);
    assert.deepEqual(baseline.counts, { ...current.counts, sql: current.counts.sql + steps - 1 });
    const faster = current.samplesMs.filter((n, i) => n < baseline.samplesMs[i]).length;
    return { mode, steps, old, now, faster, trials, sql: baseline.counts.sql + " → " + current.counts.sql };
  });
  return { date, config: { env, rows: data.map(({ current, baseline, ...row }) => row) }, summaries };
}
const files = process.argv.slice(2);
assert.equal(files.length, 2);
const [a, b] = files.map(read);
assert.notEqual(a.date, b.date);
assert.deepEqual(a.config, b.config);
console.log("Full runtime p50/p95 in µs. Faster counts individual pairs won by the new code.");
for (const x of [a, b]) console.table(x.summaries);
