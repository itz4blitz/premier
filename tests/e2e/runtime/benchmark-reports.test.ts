// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

const benchmarks = resolve(import.meta.dirname, "../../../benchmarks");

function checker(t: TestContext, script: string, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), "premier-verify-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const first = join(benchmarks, prefix + "-1.json");
  const repeat = join(benchmarks, prefix + "-2.json");
  const copy = join(dir, "copy.json");
  function check(file: string, strict: boolean) {
    const args = [join(benchmarks, script), ...(strict ? ["--require-wins"] : []), first, file];
    const result = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  }
  const valid = check(repeat, false);
  assert.equal(valid.status, 0, valid.stderr);
  return {
    strict: () => check(repeat, true),
    reject(edit: (report: ReturnType<typeof JSON.parse>) => void) {
      const report = JSON.parse(readFileSync(repeat, "utf8"));
      edit(report);
      writeFileSync(copy, JSON.stringify(report));
      const result = check(copy, false);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /AssertionError/);
    },
  };
}

test("the file gate validates raw timings, callback counts and wins across both reports", t => {
  const gate = checker(t, "repeat-resume.ts", "reopen-guard");
  const strict = gate.strict();
  assert.equal(strict.status, 1, "the recorded rounds include losses");
  assert.match(strict.stdout, /file-reopen \d\/6 won/);
  gate.reject(r => { r.rows[0].worker.p95Ms += 1; });
  gate.reject(r => { r.rows[1].callbackCounts.worker++; });
  gate.reject(r => { r.rows[0].win = !r.rows[0].win; });
  gate.reject(r => { r.rows.pop(); });
  gate.reject(r => { r.rows = JSON.parse(readFileSync(join(benchmarks, "reopen-guard-1.json"), "utf8")).rows; });
});

test("paired host reports distinguish combined results from resume and parking", t => {
  const gate = checker(t, "check-idle-pairs.ts", "idle-pairs");
  const strict = gate.strict();
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /active 9\/9 lower/);
  assert.match(strict.stdout, /resume 8\/9 lower/);
  gate.reject(r => { r.rows[0].candidate.active.samplesMs[0] += 1; });
  gate.reject(r => { r.baselineRuntimeSha256 = r.candidateRuntimeSha256; });
});

test("a wait cache delivery win cannot hide extra SQL or an active p95 loss", t => {
  const gate = checker(t, "engines/check-wait-cache.ts", "engines/wait-cache");
  const strict = gate.strict();
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /delivery in 4\/4 cases and active time in 3\/4/);
  gate.reject(r => { r.rows[0].candidate.delivery.queries++; });
  gate.reject(r => { r.rows[0].baseline.active.p95Ms = 0; });
});

test("winning every median cannot pass a gate with different p95 misses in each round", t => {
  const gate = checker(t, "repeat-resume.ts", "linux-transition-matrix");
  const strict = gate.strict();
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /transition-worker 37\/40 won/);
  assert.match(strict.stdout, /p50 40\/40 \| p95 37\/40/);
  gate.reject(r => { r.environment.precompiled.manifestSha256 = "a".repeat(64); });
  gate.reject(r => { r.moduleSha256 = "b".repeat(64); });
});

test("a local Workflows comparison requires the same delivery mode and raw completion times", t => {
  const gate = checker(t, "engines/check-pairs.ts", "engines/workerd-ordinary");
  gate.reject(r => { r.terminalSteps = true; });
  gate.reject(r => { r.rows[1].cloudflare.samplesMs.pop(); });
  gate.reject(r => { r.rows[0].premier.p50Ms++; });
  gate.reject(r => { r.rows[0].cloudflareAdmission.samplesMs[0] = -1; });
});

test("checkpoint comparisons reject changes in durability and source identity", t => {
  const gate = checker(t, "engines/check-pairs.ts", "engines/pg-checkpoint");
  gate.reject(r => { r.db.synchronous_commit = "off"; });
  gate.reject(r => { r.afterSha256 = r.beforeSha256; });
  gate.reject(r => { r.rows[0].size = 1024; });
});

test("cell reports require opposite starting orders, all loads and valid paired differences", t => {
  const gate = checker(t, "check-cells.ts", "cells");
  gate.reject(r => { r.reverse = false; });
  gate.reject(r => { r.rows[0].medianSavings += 1; });
  gate.reject(r => { r.rows[2].load = "empty"; });
  gate.reject(r => { r.rows[4].samples[1].pop(); });
  gate.reject(r => { r.rows[5].after.p95 += 1; });
});

for (const peer of ["pg-active", "vercel/pg-active"]) {
  test(peer + " pairs align steps before the wait with approval and completion times", t => {
    const gate = checker(t, "engines/check-pairs.ts", "engines/" + peer);
    gate.reject(r => { delete r.rows[0].toWait; });
    gate.reject(r => { r.rows[0].active.premier.samplesMs.reverse(); });
    gate.reject(r => { r.rows[1].toWait.premier.p95Ms++; });
    gate.reject(r => {
      for (const row of r.rows) {
        delete row.active;
        delete row.toWait;
      }
    });
  });
}

test("combined starts still require a durable intent and a commit per effect", t => {
  const gate = checker(t, "check-start-comparison.ts", "start-eager");
  gate.reject(r => { r.rows[1].current.counts.writeCommits--; });
  gate.reject(r => { r.rows[0].baseline.counts.separateMemoryAlarms++; });
  gate.reject(r => { r.rows[5].verifiedCallsAndUniqueKeysPerTrial--; });
});

test("retry hint reports account for independent charges and receipt writes in the control", t => {
  const gate = checker(t, "check-start-comparison.ts", "retry-start");
  gate.reject(r => { r.rows[0].baseline.counts.writeCommits--; });
  gate.reject(r => { r.rows[5].current.counts.writeOperations++; });
  gate.reject(r => { r.baseline = "split-start"; });
});

test("the sparse cell experiment includes setup, park and resume observations", t => {
  const gate = checker(t, "check-sparse-cells.ts", "sparse-cells");
  gate.reject(r => { r.rows[1].proof.active.samplesMs.reverse(); });
  gate.reject(r => { r.rows[2].original.park.samplesMs.pop(); });
  gate.reject(r => { r.rows[3].proof.setup.p50Ms++; });
});

test("direct dispatch compares identical builds with opposite starting order and matched active intervals", t => {
  const gate = checker(t, "check-direct-dispatch.ts", "direct-dispatch");
  assert.equal(gate.strict().status, 1, "recorded rounds include missed percentiles");
  gate.reject(r => { r.firstMeasured = "baseline"; });
  gate.reject(r => { r.rows[2].waitPc++; });
  gate.reject(r => { r.rows[3].moduleSha256 = r.rows[2].moduleSha256; });
  gate.reject(r => { r.rows[4].candidate.resume.samplesMs.reverse(); });
  gate.reject(r => { r.rows[5].baseline.active.p95Ms++; });
});
