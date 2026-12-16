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

test("a wait cache delivery win cannot hide extra SQL or an active p95 loss", t => {
  const gate = checker(t, "engines/check-wait-cache.ts", "engines/wait-cache");
  const strict = gate.strict();
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /delivery in 4\/4 cases and active time in 3\/4/);
  gate.reject(r => { r.rows[0].candidate.delivery.queries++; });
  gate.reject(r => { r.rows[0].baseline.active.p95Ms = 0; });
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
