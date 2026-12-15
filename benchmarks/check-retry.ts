// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-retry.ts first.json second.json [...]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Series = { samples: number[]; p50: number; p95: number };
type Comparison = { prior: Series; current: Series; pairedSavings: number };
type Row = { cache: string; size: number; decode: Comparison; retry: Comparison };

const files = process.argv.slice(2);
assert.ok(files.length >= 2, "Supply at least two independent retry-recovery reports");
const dates = new Set<number>(), series = new Set<string>();
const wins = new Map<string, number>();
let expected: unknown;

function percentile(a: number[], p: number): number {
  return a.toSorted((x, y) => x - y)[Math.ceil(p * a.length) - 1];
}

for (const path of files) {
  const { rows, date, ...info } = JSON.parse(readFileSync(path, "utf8"));
  const when = Date.parse(date);
  assert.ok(Number.isFinite(when) && !dates.has(when), "Missing or repeated measurement date");
  dates.add(when);
  assert.deepEqual([info.verified, info.smoke, info.units, info.pairs, info.warmups, info.reps],
    [true, false, "microseconds", 400, 50, 64]);
  for (const key of ["compilerSha256", "moduleSha256"]) assert.match(info[key], /^[a-f0-9]{64}$/);
  assert.match(info.bundleHash, /^sha256:[a-f0-9]{64}$/);
  for (const key of ["base", "revision"]) assert.match(info[key], /^[a-f0-9]{7,40}$/);
  assert.notEqual(info.base, info.revision);
  for (const key of ["node", "sqlite", "arch", "platform", "workload", "timing"]) assert.ok(info[key]);
  assert.deepEqual(rows.map((r: Row) => r.cache), ["reused", "cleared"]);
  const size = rows[0].size;
  assert.ok(Number.isInteger(size) && size > 4 && size <= 512 && size === rows[1].size);
  expected ??= { info, size };
  assert.deepEqual({ info, size }, expected, "Environment, workflow or revisions changed");

  for (const row of rows as Row[]) {
    for (const key of ["decode", "retry"] as const) {
      const { prior, current, pairedSavings } = row[key];
      for (const { samples, p50, p95 } of [prior, current]) {
        assert.equal(samples.length, info.pairs);
        assert.ok(samples.every(v => Number.isFinite(v) && v > 0));
        const fingerprint = JSON.stringify(samples);
        assert.ok(!series.has(fingerprint), "Copied sample series");
        series.add(fingerprint);
        assert.equal(p50, percentile(samples, .5));
        assert.equal(p95, percentile(samples, .95));
      }
      const savings = prior.samples.map((v, i) => v - current.samples[i]);
      assert.equal(pairedSavings, percentile(savings, .5));
      const label = row.cache + " " + key;
      const faster = current.p50 < prior.p50 && current.p95 < prior.p95;
      wins.set(label, (wins.get(label) ?? 0) + Number(faster));
      console.log(path, label, "paired median saved", pairedSavings.toFixed(2), "µs");
    }
  }
}
for (const [label, n] of wins) console.log(label, "lower p50 and p95 in", n + "/" + files.length, "rounds");
