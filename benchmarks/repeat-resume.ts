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
const missed = { p50Ms: new Set<string>(), p95Ms: new Set<string>() };
let environment: unknown;
let moduleHash: string | undefined;
let bundleHash: string | undefined;
let kind: string | undefined;
const observations = new Set<string>();
const reopenCounts = [1, 5, 500];
type Sample = { p50Ms: number; p95Ms: number; samplesMs: number[] };
function score(key: string, a: Sample, b: Sample, round: number) {
  const misses = (["p50Ms", "p95Ms"] as const).filter(p => a[p] >= b[p]);
  if (!misses.length) {
    wins.set(key, (wins.get(key) ?? 0) + 1);
    return true;
  }
  for (const metric of misses) missed[metric].add(key);
  const failures = trials.get(key) ?? [];
  failures.push("round " + (round + 1) + " " + misses.join(", "));
  trials.set(key, failures);
  return false;
}
function verifyReopen(sample: Sample) {
  assert.equal(sample.samplesMs.length, 15);
  assert.ok(sample.samplesMs.every(x => Number.isFinite(x) && x > 0));
  const sorted = sample.samplesMs.toSorted((a, b) => a - b);
  assert.equal(sample.p50Ms, sorted[7]);
  assert.equal(sample.p95Ms, sorted[14]);
}
for (const [round, file] of files.entries()) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const raw = JSON.stringify(doc.runs ?? doc.rows);
  assert.ok(!observations.has(raw), "Duplicate observations");
  observations.add(raw);
  if (doc.rows) {
    const { date, rows, wins: claimed, ...host } = doc;
    kind ??= "file-reopen";
    assert.equal(kind, "file-reopen");
    assert.ok(Number.isFinite(Date.parse(date)) && !dates.has(date), "Duplicate or missing run date");
    dates.add(date);
    assert.deepEqual([host.counts, host.warmups, host.trials, host.verified], [reopenCounts, 2, 15, true]);
    assert.match(host.timing, /^WAL FULL file reopen /);
    assert.match(host.compilerSha256, /^[a-f0-9]{64}$/);
    assert.match(host.moduleSha256, /^[a-f0-9]{64}$/);
    assert.match(host.bundleHash, /^sha256:[a-f0-9]{64}$/);
    assert.deepEqual(host.optimizations, { terminalSteps: "terminal only", dispatchSteps: true, returnClears: true });
    environment ??= host;
    assert.deepEqual(host, environment, "File host, compiler, module or workload changed");
    assert.deepEqual(rows.map((r: { driver: string; steps: number }) => [r.driver, r.steps]),
      ["terminal", "ordinary"].flatMap(driver => reopenCounts.map(n => [driver, n])));
    let passed = 0;
    for (const r of rows) {
      verifyReopen(r.worker);
      verifyReopen(r.replay);
      assert.deepEqual(r.callbackCounts, { worker: r.steps + Number(r.driver === "ordinary"), replay: r.steps + 1 });
      const win = score(r.driver + "/" + r.steps, r.worker, r.replay, round);
      assert.equal(r.win, win);
      if (win) passed++;
    }
    assert.equal(claimed, passed);
    console.log(file, passed + "/6");
    continue;
  }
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
      if (score(key, a, b, round)) passed++;
    }
  }
  console.log(file, passed + "/40");
}
const retained = [...wins.values()].filter(n => n === files.length).length;
const total = kind === "file-reopen" ? 6 : 40;
console.log(kind, retained + "/" + total + " won at p50 and p95 in every round");
console.log("Won in every round by percentile | p50", (total - missed.p50Ms.size) + "/" + total,
  "| p95", (total - missed.p95Ms.size) + "/" + total);
for (const [key, misses] of trials) console.log(key, misses.join(" | "));
if (process.argv.includes("--require-wins") && retained !== total) process.exitCode = 1;
