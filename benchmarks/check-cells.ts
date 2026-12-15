// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-cells.ts first.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Summary = { p50: number; p95: number };
type Row = {
  cache: string; terminal: boolean; load: string; driver: string;
  trials: number; warmups: number; before: Summary; after: Summary;
  medianSavings: number; samples: [number[], number[]];
};
const percentile = (s: number[], p: number) =>
  +s.toSorted((a, b) => a - b)[Math.ceil(p * s.length) - 1].toFixed(2);

const files = process.argv.slice(2);
assert.equal(files.length, 2, "Supply first and reverse-order cell reports");
const seen = new Set<string>();
const wins = new Map<string, number>();
let environment: unknown;

for (const [round, file] of files.entries()) {
  const { date, rows, reverse, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(reverse, round === 1);
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  assert.deepEqual([env.smoke, env.liveLeases, env.historyLength, env.units], [false, 512, 64, "microseconds"]);
  assert.match(env.stepChainSha256, /^[0-9a-f]{64}$/);
  assert.equal(env.base, "8c83d27");
  assert.ok(env.revision && env.revision !== env.base && env.node && env.sqlite);
  environment ??= env;
  assert.deepEqual(env, environment, "Compiler output, revision or host changed");
  const remaining = new Set(["reused", "cleared", "reopen"].flatMap(cache =>
    ["pure", "empty", "leases", "history", "miss"].map(mode => cache + "/" + mode)));
  for (const r of rows as Row[]) {
    assert.equal(r.driver, "full");
    assert.equal(typeof r.terminal, "boolean");
    if (r.terminal) assert.equal(r.load, "empty");
    else assert.notEqual(r.load, "pure");
    const key = r.cache + "/" + (r.terminal ? "pure" : r.load);
    assert.ok(remaining.delete(key), "Unexpected or duplicate case " + key);
    assert.equal(r.trials, r.cache === "reopen" ? 64 : 128);
    assert.equal(r.warmups, r.trials / 8);
    assert.equal(r.samples.length, 2);
    for (const [i, values] of r.samples.entries()) {
      const raw = JSON.stringify(values);
      assert.ok(!seen.has(raw), "Repeated samples");
      seen.add(raw);
      assert.equal(values.length, r.trials);
      assert.ok(values.every(ms => Number.isFinite(ms) && ms > 0));
      assert.deepEqual(i ? r.after : r.before, { p50: percentile(values, .5), p95: percentile(values, .95) });
    }
    const savings = r.samples[0].map((x, i) => x - r.samples[1][i]);
    assert.equal(r.medianSavings, percentile(savings, .5));
    const won = r.after.p50 < r.before.p50 && r.after.p95 < r.before.p95;
    wins.set(key, (wins.get(key) ?? 0) + Number(won));
    console.log(key, "round", round + 1, "p50/p95 µs", r.before.p50, r.before.p95, "→", r.after.p50, r.after.p95,
      "paired median saving", r.medianSavings, "faster in", savings.filter(s => s > 0).length + "/" + r.trials);
  }
  assert.equal(remaining.size, 0, "Incomplete cell report");
}
console.log("Lower p50 and p95 in both rounds", [...wins].filter(([, n]) => n === 2).map(([key]) => key));
