// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const dir = resolve(import.meta.dirname, "../../../benchmarks/engines/vercel");
const files = [1, 2].map(n => join(dir, "pg-retry-" + n + ".json"));
function check(paths: string[]) {
  const result = spawnSync(process.execPath, [join(dir, "check-retry.ts"), ...paths], { encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

test("both historical retry clock discrepancies remain visible and fail the check", () => {
  const result = check(files);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed cross-clock checks/);
  const gaps = Array.from(result.stderr.matchAll(/gapDiffMs: ([\d.]+)/g), match => Number(match[1]).toFixed(3));
  assert.deepEqual(gaps, ["2.536", "1.901"]);
});

test("bracketed retry clocks diagnose uncertainty without discounting any strict failure", t => {
  const scratch = mkdtempSync(join(tmpdir(), "premier-retry-clock-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const paths = files.map((_, i) => join(scratch, "fixture-" + i + ".json"));
  // Synthetic times on independent copies retain the two engines' ID and key conventions.
  const reports = files.map((file, round) => {
    const report = JSON.parse(readFileSync(file, "utf8"));
    report.clockFormat = "bracketed-v1";
    let time = 0;
    for (const pair of report.pairs) {
      for (const engine of [pair.first, pair.first === "workflow" ? "premier" : "workflow"]) {
        const elapsedMs = 1010 + round * 2 + Number(engine === "workflow");
        const stamp = (ms: number) => ({ beforeMs: time + ms, afterMs: time + ms, widthMs: 0, wallMs: 1_800_000_000_000 + time + ms });
        const clocks = { startMs: time, first: stamp(1), rejected: stamp(2), second: stamp(1002), completed: stamp(elapsedMs) };
        Object.assign(pair[engine], { clocks, elapsedMs, requestGapMs: 1001, rejectedMs: clocks.rejected.wallMs,
          retryAtMs: clocks.second.wallMs, secondMs: clocks.second.wallMs, completedMs: clocks.completed.wallMs });
        time += 2000;
      }
    }
    return report;
  });
  function run() {
    reports.forEach((r, i) => writeFileSync(paths[i], JSON.stringify(r)));
    return check(paths);
  }
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  const a = reports[0].pairs[0].workflow, b = reports[1].pairs[0].premier;
  for (const sample of [a, b]) {
    sample.secondMs += 3;
    sample.clocks.second.wallMs = sample.secondMs;
  }
  a.clocks.second.afterMs += 3;
  a.clocks.second.widthMs = 3;
  const mismatch = run();
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stdout, /at pair 1 premier second/);
  assert.doesNotMatch(mismatch.stdout, /at pair 1 workflow second/);
  assert.equal(mismatch.stderr.match(/gapDiffMs/g)?.length, 2);
  assert.match(mismatch.stderr, /consistent with read uncertainty/);
  assert.match(mismatch.stderr, /skew beyond read bounds/);
  a.clocks.second.widthMs = 0;
  assert.match(run().stderr, /Incorrect clock bracket width/);
  a.clocks.second.afterMs = a.clocks.second.beforeMs - 1;
  assert.match(run().stderr, /Unordered monotonic brackets/);
  delete a.clocks;
  assert.match(run().stderr, /Missing or overlapping clock brackets/);
});
