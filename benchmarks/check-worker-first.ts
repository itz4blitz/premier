// SPDX-License-Identifier: MIT OR Apache-2.0
// Recompute both percentiles and paired wins from two opposite-order runs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summary } from "./dispatch-metrics.ts";

type Row = {
  file: boolean; size: number; pairs: number; warmups: number; faster: number;
  prior: ReturnType<typeof summary>; certified: ReturnType<typeof summary>;
};
const seen = new Set<string>();
function load(path: string, reverse: boolean) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(data.smoke, false);
  assert.equal(data.reverse, reverse);
  const rows: Row[] = data.rows;
  assert.equal(rows.length, 6);
  for (const key of ["premierSourceSha256", "compilerSha256", "moduleSha256", "scriptSha256"]) {
    assert.match(data.environment[key], /^[0-9a-f]{64}$/);
  }
  for (const [i, row] of rows.entries()) {
    const file = i >= 3;
    assert.deepEqual([row.file, row.size, row.pairs, row.warmups],
      [file, [0, 65536, 262144][i % 3], file ? 64 : 192, file ? 8 : 24]);
    for (const arm of [row.prior, row.certified]) {
      const v = arm.samplesMs;
      assert.equal(v.length, row.pairs);
      assert.ok(v.every(n => Number.isFinite(n) && n > 0));
      assert.deepEqual(arm, summary(v));
      const fingerprint = JSON.stringify(v.toSorted((a, b) => a - b));
      assert.ok(!seen.has(fingerprint), "Reused sample series");
      seen.add(fingerprint);
    }
    assert.equal(row.faster, row.certified.samplesMs.filter((v, j) => v < row.prior.samplesMs[j]).length);
  }
  return { rows, environment: data.environment };
}

assert.equal(process.argv.length, 4, "Supply one forward and one reverse report");
const a = load(process.argv[2], false);
const b = load(process.argv[3], true);
assert.deepEqual(a.environment, b.environment);
for (const [i, r] of a.rows.entries()) {
  const rows = [r, b.rows[i]];
  const won = (q: "p50Ms" | "p95Ms") => rows.every(s => s.certified[q] < s.prior[q]);
  console.log(r.file ? "WAL FULL" : "memory", r.size, "faster pairs", r.faster + b.rows[i].faster,
    "/", 2 * r.pairs, "lower p50 twice", won("p50Ms"), "lower p95 twice", won("p95Ms"));
}
