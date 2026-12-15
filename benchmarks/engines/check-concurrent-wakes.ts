// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/check-concurrent-wakes.ts [--startup] first.json repeat.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TransitionAlarm, TransitionSnapshot } from "../../packages/runtime/src/transition-driver.ts";

type Sample = {
  fastEffectMs: number; fastResultMs: number; drainMs: number; pageReads: number; pages: string[][];
  effects: { id: string; key: string; attempt: number; elapsedMs: number }[];
  results: { wake: TransitionAlarm; state: TransitionSnapshot; elapsedMs: number }[];
};
type Pair = Record<typeof arms[number], Sample> & { first: string };
type Lane = { store: string; pageSize: number; pairs: Pair[] };

const unique = new Set<string>();
function once(s: string) {
  assert.ok(s && !unique.has(s), "Missing or repeated run, execution or key");
  unique.add(s);
}
function check(sample: Sample, size: number) {
  const { effects, results, pages, fastEffectMs, fastResultMs, drainMs } = sample;
  assert.equal(pages.length, sample.pageReads);
  assert.ok(pages.every(page => page.length <= size));
  const ids = pages.flat();
  assert.equal(ids.length, 2);
  assert.equal(ids[0].slice(-2), "-a");
  assert.equal(ids[1], ids[0].slice(0, -2) + "-b");
  assert.equal(effects.length, 2);
  assert.equal(results.length, 2);
  for (const id of ids) {
    once(id);
    const effect = effects.find(e => e.id === id);
    const result = results.find(r => r.wake.id === id);
    assert.ok(effect && result);
    once(effect.key);
    assert.ok(effect.key.endsWith(":2"));
    assert.equal(effect.attempt, 1);
    assert.deepEqual(result.wake, { id, token: 1, atMs: 0 });
    assert.deepEqual(result.state, { phase: "completed", count: 2, version: 3, alarmAtMs: null, result: id });
    assert.ok(0 < effect.elapsedMs && effect.elapsedMs <= result.elapsedMs && result.elapsedMs <= drainMs);
    if (id === ids[1]) {
      assert.equal(effect.elapsedMs, fastEffectMs);
      assert.equal(result.elapsedMs, fastResultMs);
    }
  }
  assert.ok(Number.isFinite(drainMs));
  assert.equal(results[1].elapsedMs, drainMs);
}

const paths = process.argv.slice(2);
const startup = paths[0] === "--startup";
if (startup) paths.shift();
assert.equal(paths.length, 2, "Supply two independent runs");
const arms = startup ? ["timer", "immediate"] as const : ["default", "concurrent"] as const;
let environment: unknown;
const rows = [];
for (const [i, path] of paths.entries()) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  const { date, runId, lanes, ...env } = report;
  assert.equal(new Date(date).toISOString(), date);
  once(date);
  once(runId);
  environment ??= env;
  assert.deepEqual(environment, env);
  assert.deepEqual([env.smoke, env.intervalMs, env.slowMs, env.concurrency, env.warmups, env.trials,
    env.db.fsync, env.db.synchronous_commit], [false, 1000, 30, 2, 6, 60, "on", "on"]);
  assert.equal(env.schedulerBaseline, startup ? "199b659" : undefined);
  assert.match(env.premierRevision, /^[0-9a-f]{40}$/);
  for (const digest of [env.premierSourceSha256, env.compilerSha256, env.benchmarkSha256]) {
    assert.match(digest, /^[0-9a-f]{64}$/);
  }
  assert.deepEqual(lanes.map((l: Lane) => [l.store, l.pageSize]),
    [["sqlite", 1], ["sqlite", 2], ["postgres", 1], ["postgres", 2]]);
  for (const { store, pageSize, pairs } of lanes as Lane[]) {
    assert.equal(pairs.length, env.trials);
    for (const [j, pair] of pairs.entries()) {
      assert.equal(pair.first, arms[j % 2]);
      for (const arm of arms) check(pair[arm], pageSize);
    }
    for (const arm of arms) {
      function stats(key: "fastEffectMs" | "fastResultMs" | "drainMs" | "pageReads") {
        const a = pairs.map(p => p[arm][key]).sort((x, y) => x - y);
        return [.5, .95].map(q => a[Math.ceil(q * a.length) - 1].toFixed(2)).join("/");
      }
      rows.push({ round: i + 1, store, pageSize, arm, effect: stats("fastEffectMs"),
        observed: stats("fastResultMs"), drain: stats("drainMs"), pages: stats("pageReads") });
    }
  }
}
console.log("Nearest-rank p50/p95. Times in milliseconds. Drain ends at the second result callback.");
console.table(rows);
