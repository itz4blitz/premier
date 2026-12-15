// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/repeat-resume.ts [--require-wins] first.json repeat.json [...]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const files = process.argv.slice(2).filter(arg => arg !== "--require-wins");
assert.ok(files.length >= 2, "Supply at least two independent matrices from the same driver");
const counts = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 10000];
const expected = ["terminal/reused", "terminal/cleared", "ordinary/reused", "ordinary/cleared"];
const dates = new Set<string>();
const wins = new Map<string, number>();
const trials = new Map<string, string[]>();
let environment: unknown;
let moduleHash: string | undefined;
let bundleHash: string | undefined;
let kind: string | undefined;
for (const [round, file] of files.entries()) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const { date, ...host } = doc.environment;
  assert.ok(Number.isFinite(Date.parse(date)) && !dates.has(date), "Duplicate or missing run date");
  dates.add(date);
  assert.match(host.compilerSha256, /^[a-f0-9]{64}$/);
  environment ??= host;
  assert.deepEqual(host, environment, "Host or compiler changed");
  const engine = doc.engine ?? "full";
  assert.ok(["full", "transition-worker"].includes(engine));
  kind ??= engine;
  assert.equal(engine, kind);
  assert.deepEqual(doc.runs.map((r: { driver: string; cache: string }) => r.driver + "/" + r.cache), expected);
  let passed = 0;
  for (const run of doc.runs) {
    assert.equal(run.warmupTrials ?? doc.warmupTrials, 5);
    assert.equal(run.measuredTrials ?? doc.measuredTrials, 35);
    assert.deepEqual(run.optimizations, { terminalSteps: run.driver === "terminal", dispatchSteps: true, returnClears: true });
    const hash = run.moduleSha256 ?? doc.moduleSha256;
    const bundle = run.bundleHash ?? doc.bundleHash;
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.match(bundle, /^sha256:[a-f0-9]{64}$/);
    moduleHash ??= hash;
    bundleHash ??= bundle;
    assert.equal(hash, moduleHash);
    assert.equal(bundle, bundleHash);
    assert.deepEqual(run.rows.map((r: { steps: number }) => r.steps), counts);
    for (const row of run.rows) {
      const key = [run.driver, run.cache, row.steps].join("/");
      const a = kind === "full" ? row.premier : row.worker;
      const b = row.replayBaseline;
      for (const sample of [a, b]) {
        assert.equal(sample.trials, 35);
        assert.ok(Number.isFinite(sample.p50Ms) && sample.p50Ms > 0 &&
          Number.isFinite(sample.p95Ms) && sample.p95Ms >= sample.p50Ms);
      }
      const misses = ["p50Ms", "p95Ms"].filter(p => a[p] >= b[p]);
      if (!misses.length) {
        passed++;
        wins.set(key, (wins.get(key) ?? 0) + 1);
      } else {
        const missed = trials.get(key) ?? [];
        missed.push("round " + (round + 1) + " " + misses.join(", "));
        trials.set(key, missed);
      }
    }
  }
  console.log(file, passed + "/40");
}
const retained = [...wins.values()].filter(n => n === files.length).length;
console.log(kind, retained + "/40 won at p50 and p95 in every round");
for (const [key, misses] of trials) console.log(key, misses.join(" | "));
if (process.argv.includes("--require-wins") && retained !== 40) process.exitCode = 1;
