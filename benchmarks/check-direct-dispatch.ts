// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-direct-dispatch.ts [--require-wins] first.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summary } from "./dispatch-metrics.ts";

type Arm = Record<"park" | "resume" | "active", ReturnType<typeof summary>>;
type Row = {
  cache: string; fixture: string; payloadBytes: number; waitPc: number;
  trials: number; warmups: number; bundleHash: string; moduleSha256: string;
  baseline: Arm; candidate: Arm;
};
const files = process.argv.slice(2).filter(p => p !== "--require-wins");
assert.equal(files.length, 2, "Provide two rounds with opposite order");
const seen = new Set<string>();
const identities = new Map<string, unknown>();
const misses = { resume: new Set<string>(), active: new Set<string>() };
let platform: unknown;
for (const [index, file] of files.entries()) {
  const { date, reverse, firstMeasured, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(reverse, index === 1);
  assert.equal(firstMeasured, reverse ? "candidate" : "baseline");
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  assert.equal(env.smoke, false);
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const field of ["premierSourceSha256", "compilerSha256", "scriptSha256", "providerSha256", "runtimeSha256"]) {
    assert.match(env[field], /^[a-f0-9]{64}$/);
  }
  platform ??= env;
  assert.deepEqual(env, platform, "Both arms need the same artifacts and host");
  assert.equal(rows.length, 6);
  for (const [i, row] of (rows as Row[]).entries()) {
    const { fixture, cache, waitPc, payloadBytes, bundleHash, moduleSha256, warmups, trials, baseline, candidate } = row;
    assert.equal(cache, ["reused", "cleared", "reopen"][i >> 1]);
    assert.deepEqual([fixture, payloadBytes], i % 2 ? ["provider", 1024] : ["chain", 12]);
    assert.deepEqual([warmups, trials], cache === "reopen" ? [8, 48] : [16, 160]);
    assert.ok(Number.isSafeInteger(waitPc) && waitPc > 0);
    assert.match(bundleHash, /^sha256:[a-f0-9]{64}$/);
    assert.match(moduleSha256, /^[a-f0-9]{64}$/);
    const identity = { bundleHash, moduleSha256, waitPc };
    if (!identities.has(fixture)) identities.set(fixture, identity);
    assert.deepEqual(identity, identities.get(fixture));
    for (const arm of [baseline, candidate]) {
      for (const key of ["park", "resume", "active"] as const) {
        const xs = arm[key].samplesMs;
        assert.equal(xs.length, trials);
        assert.ok(xs.every(t => t > 0 && Number.isFinite(t)));
        assert.deepEqual(arm[key], summary(xs));
        const raw = JSON.stringify(xs);
        assert.ok(!seen.has(raw), "Repeated series");
        seen.add(raw);
      }
      assert.deepEqual(arm.active.samplesMs, arm.park.samplesMs.map((t, j) => t + arm.resume.samplesMs[j]));
    }
    for (const field of ["resume", "active"] as const) {
      const a = baseline[field], b = candidate[field];
      const pairWins = b.samplesMs.filter((v, j) => v < a.samplesMs[j]).length;
      if (a.p50Ms <= b.p50Ms || a.p95Ms <= b.p95Ms) misses[field].add(cache + "/" + fixture);
      console.log(index + 1, cache, fixture, field, a.p50Ms + "/" + a.p95Ms, "→",
        b.p50Ms + "/" + b.p95Ms, "ms", pairWins + "/" + trials, "pairs");
    }
  }
}
for (const [key, losses] of Object.entries(misses)) {
  console.log(key, 6 - losses.size + "/6 lower p50 and p95 twice", [...losses].join(", "));
}
if (process.argv.includes("--require-wins") && misses.resume.size) process.exitCode = 1;
