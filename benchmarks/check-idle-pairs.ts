// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-idle-pairs.ts [--require-wins] first.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summary } from "./dispatch-metrics.ts";

const fields = ["park", "resume", "active"] as const;
type Arm = Record<typeof fields[number], ReturnType<typeof summary>>;
type Row = {
  cache: string; peer: string; trials: number; warmups: number; waitPc: number;
  baseline: Arm; candidate: Arm;
};
const files = process.argv.slice(2).filter(p => p !== "--require-wins");
assert.equal(files.length, 2, "Provide the forward and reverse reports in order");
const seen = new Set<string>();
let environment: unknown;
const rounds = files.map((file, round) => {
  const { date, reverse, firstMeasured, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(env.smoke, false, "Smoke reports cannot establish wins");
  assert.equal(reverse, round === 1);
  assert.equal(firstMeasured, reverse ? "candidate" : "baseline");
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  assert.equal(env.baselineRevision, "0c2849126a9422eaebb52716e890823d95f1d5b9");
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const key of ["premierSourceSha256", "baselineRuntimeSha256", "candidateRuntimeSha256", "scriptSha256",
    "compilerSha256", "moduleSha256", "peerModuleSha256"]) assert.match(env[key], /^[a-f0-9]{64}$/);
  assert.notEqual(env.baselineRuntimeSha256, env.candidateRuntimeSha256);
  assert.notEqual(env.moduleSha256, env.peerModuleSha256);
  assert.match(env.bundleHash, /^sha256:[a-f0-9]{64}$/);
  assert.match(env.replayPlanHash, /^rplan:[a-f0-9]{32}$/);
  for (const key of ["node", "sqlite", "platform", "arch"]) assert.match(env[key], /\S/);
  assert.equal(env.timing, "Resume includes WAL FULL reopen when applicable, new runtime, registration, syncAlarm and dispatchAndDrive. Active adds target start through park. Peer setup, cache clearing, verification and second reopen are outside timing.");
  assert.equal(env.comparison, "Only runtime/src/index.ts varies. Both arms run the same compiled host Chain with terminalSteps disabled and one prior step.");
  environment ??= env;
  assert.deepEqual(env, environment, "Build, workload or host changed");

  const data: Row[] = rows;
  assert.equal(data.length, 9);
  for (const [i, row] of data.entries()) {
    const { cache, peer, trials, warmups, waitPc, baseline, candidate } = row;
    assert.equal(cache, ["reused", "cleared", "reopen"][Math.floor(i / 3)]);
    assert.equal(peer, ["none", "untimed", "timed"][i % 3]);
    assert.equal(waitPc, 6, "Expected the host Chain's final step after the go event");
    assert.deepEqual([warmups, trials], cache === "reopen" ? [8, 48] : [16, 128]);
    for (const arm of [baseline, candidate]) {
      for (const field of fields) {
        const xs = arm[field].samplesMs;
        assert.equal(xs.length, trials);
        assert.ok(xs.every(t => Number.isFinite(t) && t > 0));
        assert.deepEqual(arm[field], summary(xs));
        const raw = JSON.stringify(xs);
        assert.ok(!seen.has(raw), "Repeated observations");
        seen.add(raw);
      }
      assert.deepEqual(arm.active.samplesMs, arm.park.samplesMs.map((t, j) => t + arm.resume.samplesMs[j]));
    }
  }
  return data;
});

// Score only after both reports pass validation. A tie at either percentile
// misses the strict gate. Keep mixed results separate from regressions.
for (const field of fields) {
  let wins = 0, losses = 0;
  const misses = [];
  for (const [i, { cache, peer }] of rounds[0].entries()) {
    const results = rounds.map((rows, round) => {
      const { baseline, candidate, trials } = rows[i];
      const a = baseline[field], b = candidate[field];
      const faster = b.samplesMs.filter((t, j) => t < a.samplesMs[j]).length;
      const result = b.p50Ms < a.p50Ms && b.p95Ms < a.p95Ms ? "win" :
        b.p50Ms > a.p50Ms && b.p95Ms > a.p95Ms ? "loss" : "mixed/tied";
      console.log(round + 1, cache, peer, field, "p50/p95 ms", a.p50Ms + "/" + a.p95Ms, "→",
        b.p50Ms + "/" + b.p95Ms, result, faster + "/" + trials, "faster pairs");
      return result;
    });
    if (results.every(r => r === "win")) wins++;
    else misses.push(cache + "/" + peer);
    if (results.every(r => r === "loss")) losses++;
  }
  console.log(field, wins + "/9 lower p50 and p95 twice,", losses + "/9 higher twice,",
    9 - wins - losses + "/9 mixed or tied. Misses", misses.join(", ") || "none");
  if (process.argv.includes("--require-wins") && misses.length) process.exitCode = 1;
}
