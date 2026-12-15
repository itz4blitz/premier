// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-sparse-cells.ts first.json reverse.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summary } from "./dispatch-metrics.ts";

type Arm = Record<"park" | "resume" | "active" | "setup", ReturnType<typeof summary>>;
type Row = { cache: string; terminal: boolean; warmups: number; trials: number; original: Arm; proof: Arm };
assert.equal(process.argv.length, 4);
const seen = new Set<string>();
let setup: unknown;
for (const [i, file] of process.argv.slice(2).entries()) {
  const { date, reverse, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(reverse, i === 1);
  assert.equal(env.smoke, false);
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  for (const k of ["moduleSha256", "runtimeSha256", "scriptSha256", "compilerSha256"]) {
    assert.match(env[k], /^[0-9a-f]{64}$/);
  }
  setup ??= env;
  assert.deepEqual(env, setup);
  assert.equal(rows.length, 6);
  for (const [j, r] of (rows as Row[]).entries()) {
    assert.equal(r.cache, ["reused", "cleared", "reopen"][j >> 1]);
    assert.equal(r.terminal, !(j % 2));
    assert.deepEqual([r.warmups, r.trials], r.cache === "reopen" ? [8, 48] : [16, 160]);
    for (const arm of [r.original, r.proof]) {
      for (const field of ["setup", "park", "resume", "active"] as const) {
        const values = arm[field].samplesMs;
        assert.equal(values.length, r.trials);
        assert.ok(values.every(t => Number.isFinite(t) && (field === "setup" ? t >= 0 : t > 0)));
        assert.deepEqual(arm[field], summary(values));
        if (field === "setup") continue;
        const raw = JSON.stringify(values);
        assert.ok(!seen.has(raw), "Duplicate observations");
        seen.add(raw);
      }
      assert.deepEqual(arm.active.samplesMs, arm.park.samplesMs.map((x, n) => x + arm.resume.samplesMs[n]));
    }
    const latency = (arm: Arm) => [arm.resume.p50Ms, arm.resume.p95Ms].map(ms => Math.round(ms * 1000)).join("/");
    console.log(i + 1, r.cache, r.terminal ? "pure" : "ordinary", "p50/p95 µs", latency(r.original), "→", latency(r.proof));
  }
}
