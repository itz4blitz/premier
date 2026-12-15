// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/check-intent-cost.ts intent-cost-1.json intent-cost-2.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summary, type observe } from "./dispatch-metrics.ts";

const engines = ["replay", "intent", "worker"] as const;
type Engine = typeof engines[number];
type Arm = ReturnType<typeof summary> & { diagnostics: ReturnType<typeof observe> };
type Row = { steps: number } & Record<Engine, Arm>;
const files = process.argv.slice(2);
assert.equal(files.length, 2, "Pass the forward and reverse reports in order");
const trials = 48;
const seen = new Set<string>();
let environment: unknown;
const rounds = files.map((file, index) => {
  const { date, reverse, rows, ...env } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Number.isFinite(Date.parse(date)) && !seen.has(date));
  seen.add(date);
  assert.equal(reverse, index === 1);
  assert.deepEqual([env.smoke, env.trials, env.warmups], [false, trials, 6]);
  assert.match(env.premierRevision, /^[a-f0-9]{40}$/);
  for (const key of ["premierSourceSha256", "moduleSha256", "compilerSha256", "scriptSha256", "replaySha256", "intentSha256"]) {
    assert.match(env[key], /^[a-f0-9]{64}$/);
  }
  for (const key of ["node", "sqlite", "platform", "arch"]) assert.match(env[key], /\S/);
  assert.equal(env.timing, "WAL FULL reopen through response.text(), per-trial file. Close, checks and observed transactions excluded.");
  assert.equal(env.drivers, "Original one-commit replay, replay with an intent and ordinary portable worker. No network I/O.");
  environment ??= env;
  assert.deepEqual(env, environment, "Build, workload or host changed");
  const data: Row[] = rows;
  assert.deepEqual(data.map(r => r.steps), [1, 5, 500]);
  for (const row of data) {
    assert.deepEqual(Object.keys(row).sort(), ["intent", "replay", "steps", "worker"]);
    for (const engine of engines) {
      const { diagnostics, ...result } = row[engine];
      assert.deepEqual(diagnostics, {
        sql: { replay: 5, intent: 6, worker: 7 }[engine], writeCommits: engine === "replay" ? 1 : 2,
        readOnlyTransactions: 0, autocommitWrites: 0, savepoints: 0,
      });
      const xs = result.samplesMs;
      assert.equal(xs.length, trials);
      assert.ok(xs.every(t => Number.isFinite(t) && t > 0));
      assert.deepEqual(result, summary(xs));
      const raw = JSON.stringify(xs);
      assert.ok(!seen.has(raw), "Repeated observations");
      seen.add(raw);
    }
  }
  return data;
});

console.log("Diagnostic only. A win requires lower p50 and p95 in both rounds. Times in milliseconds.");
console.table(rounds[0].flatMap(({ steps }, i) => engines.map(engine => {
  const [first, reverse] = rounds.map(rows => rows[i][engine]);
  const wins = engines.filter(other => other !== engine && rounds.every(rows => {
    const row = rows[i];
    return row[engine].p50Ms < row[other].p50Ms && row[engine].p95Ms < row[other].p95Ms;
  }));
  return { steps, engine, commits: first.diagnostics.writeCommits, p50: first.p50Ms, p95: first.p95Ms,
    reverseP50: reverse.p50Ms, reverseP95: reverse.p95Ms, winsAgainst: wins.join(", ") || "-" };
})));
