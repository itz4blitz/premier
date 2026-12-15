// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-guarded-comparison.ts first.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Series = {
  p50Ms: number; p95Ms: number; samplesMs: number[];
  counts: { writeCommits: number; sql: number; autocommitWrites: number };
};
type Row = {
  mode: string; moduleSha256: string; steps: number; trials: number; warmups: number;
  verifiedCallsAndUniqueKeysPerTrial: number; enabled: Series; disabled: Series;
};

const samples = new Set<string>();
const modules = new Set<string>();
function verify(series: Series, count: number, commits: number) {
  assert.equal(series.samplesMs.length, count);
  const sorted = series.samplesMs.toSorted((a, b) => a - b);
  assert.ok(sorted.every(t => Number.isFinite(t) && t > 0));
  const fingerprint = JSON.stringify(sorted);
  assert.ok(!samples.has(fingerprint), "Duplicate samples");
  samples.add(fingerprint);
  assert.equal(series.p50Ms, Number(sorted[count / 2 - 1].toFixed(4)));
  assert.equal(series.p95Ms, Number(sorted[Math.ceil(count * .95) - 1].toFixed(4)));
  assert.equal(series.counts.writeCommits, commits);
  assert.equal(series.counts.autocommitWrites, 0);
  assert.ok(Number.isSafeInteger(series.counts.sql) && series.counts.sql > 0);
}

function read(path: string, index: number) {
  const { date, reverse, timing, rows, ...env } = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(new Date(date).toISOString(), date);
  assert.equal(env.smoke, false);
  assert.equal(reverse, index === 1);
  assert.match(timing, reverse ? /Even pairs disabled first/ : /Even pairs enabled first/);
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const hash of [env.compilerSha256, env.premierSourceSha256]) assert.match(hash, /^[a-f0-9]{64}$/);
  const results = rows as Row[];
  assert.deepEqual(results.map(row => row.mode), ["memory-reused", "memory-cleared", "node-reopen"]);
  for (const row of results) {
    const file = row.mode === "node-reopen";
    assert.match(row.moduleSha256, /^[a-f0-9]{64}$/);
    modules.add(row.moduleSha256);
    assert.deepEqual([row.steps, row.verifiedCallsAndUniqueKeysPerTrial, row.warmups, row.trials],
      [1, 1, file ? 8 : 16, file ? 48 : 160]);
    verify(row.enabled, row.trials, 2);
    verify(row.disabled, row.trials, 4);
  }
  return { date, env, results };
}
const paths = process.argv.slice(2);
assert.equal(paths.length, 2);
const [first, repeat] = paths.map(read);
assert.notEqual(first.date, repeat.date);
assert.deepEqual(first.env, repeat.env);
assert.equal(modules.size, 1);
console.table([first, repeat].flatMap(({ results }, i) => results.map(({ mode, enabled, disabled, trials }) => ({
  round: i + 1, mode, trials,
  onMs: [enabled.p50Ms, enabled.p95Ms].join("/"),
  offMs: [disabled.p50Ms, disabled.p95Ms].join("/"),
  fasterPairs: enabled.samplesMs.filter((t, k) => t < disabled.samplesMs[k]).length,
  bothLower: enabled.p50Ms < disabled.p50Ms && enabled.p95Ms < disabled.p95Ms,
}))));
