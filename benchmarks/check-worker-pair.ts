// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-worker-pair.ts same-1.json same-2.json pair-1.json pair-2.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summary } from "./dispatch-metrics.ts";

type Arm = { resume: ReturnType<typeof summary> };
type Row = { baseline: Arm; candidate: Arm; stateBytes: number; trials: number; warmups: number;
  cache: string; captureBytes: number };

const files = process.argv.slice(2).filter(p => p !== "--require-wins");
assert.equal(files.length, 4, "Pass two same-source controls then two timed comparisons");
const seen = new Set<string>();
const stateSizes = new Map<number, number>();
const rows: Row[][] = [];
let environment: unknown;
let prior: string | undefined;
for (const [round, file] of files.entries()) {
  const { date, sameSource, reverse, firstMeasured, rows: data, baselineWorkerSha256, baselineRevision,
    comparison, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  assert.equal(env.smoke, false);
  assert.equal(sameSource, round < 2);
  assert.equal(reverse, round % 2 === 1);
  assert.equal(firstMeasured, reverse ? "candidate" : "baseline");
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const key of ["candidateWorkerSha256", "premierSourceSha256", "moduleSha256", "compilerSha256", "scriptSha256"]) {
    assert.match(env[key], /^[a-f0-9]{64}$/);
  }
  assert.match(baselineWorkerSha256, /^[a-f0-9]{64}$/);
  assert.equal(baselineWorkerSha256 === env.candidateWorkerSha256, sameSource);
  if (sameSource) assert.equal(baselineRevision, env.premierRevision);
  else {
    assert.match(baselineRevision, /^67a0038[a-f0-9]{33}$/);
    prior ??= baselineWorkerSha256;
    assert.equal(baselineWorkerSha256, prior);
  }
  assert.ok(comparison.startsWith(sameSource ? "HEAD parks" : "67a0038 parks"));
  environment ??= env;
  assert.deepEqual(env, environment, "Build, workload or host changed");
  assert.equal(data.length, 6);
  for (const [i, row] of (data as Row[]).entries()) {
    assert.equal(row.cache, ["reused", "cleared", "reopen"][i >> 1]);
    assert.equal(row.captureBytes, i % 2 ? 65_536 : 0);
    assert.ok(Number.isSafeInteger(row.stateBytes) && row.stateBytes > row.captureBytes);
    if (!stateSizes.has(row.captureBytes)) stateSizes.set(row.captureBytes, row.stateBytes);
    assert.equal(row.stateBytes, stateSizes.get(row.captureBytes));
    assert.deepEqual([row.trials, row.warmups], row.cache === "reopen" ? [48, 8] : [160, 16]);
    for (const { resume } of [row.baseline, row.candidate]) {
      const xs = resume.samplesMs;
      assert.equal(xs.length, row.trials);
      assert.ok(xs.every(t => Number.isFinite(t) && t > 0));
      assert.deepEqual(resume, summary(xs));
      const raw = JSON.stringify(xs);
      assert.ok(!seen.has(raw), "Repeated observations");
      seen.add(raw);
    }
  }
  rows.push(data);
}

function delta(r: Row) {
  return (100 * (r.candidate.resume.p50Ms / r.baseline.resume.p50Ms - 1)).toFixed(1) + "%";
}
let wins = 0;
const table = rows[0].map(({ cache, captureBytes }, i) => {
  const [a, b, c, d] = rows.map(r => r[i]);
  const both = [c, d].every(({ baseline: x, candidate: y }) =>
    y.resume.p50Ms < x.resume.p50Ms && y.resume.p95Ms < x.resume.p95Ms);
  wins += Number(both);
  const pairs = [c, d].reduce((acc, r) => acc + r.candidate.resume.samplesMs.filter(
    (ms, j) => ms < r.baseline.resume.samplesMs[j]).length, 0);
  return { cache, captureBytes, sameMedian: [delta(a), delta(b)].join(" / "),
    candidateMedian: [delta(c), delta(d)].join(" / "), pairs: pairs + "/" + 2 * c.trials, both };
});
console.table(table);
console.log(wins + "/6 faster at both percentiles twice");
if (process.argv.includes("--require-wins") && wins !== 6) process.exitCode = 1;
