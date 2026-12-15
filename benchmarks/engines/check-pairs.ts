// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/check-pairs.ts first.json repeat.json [...]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Summary = { p50Ms: number; p95Ms: number };
type Samples = Summary & { samplesMs: number[] };
type Restart = {
  ready: Summary; approval: Summary; total: Summary;
  trials: { readyMs: number; approvalMs: number; totalMs: number }[];
};
type Pair<T> = { premier: T; dbos?: T; vercel?: T };
type Row = Pair<Samples | Restart> & { count: number; priorSteps?: number; firstSendAck?: Pair<Samples> };

const files = process.argv.slice(2);
assert.ok(files.length >= 2, "Supply at least two measurements of one workload against the same SDK");
const dates = new Set<string>();
const seen = new Set<string>();
let reference: unknown;
const totals = new Map<string, { faster: number; tied: number; samples: number; wins: number }>();

function verify(s: Summary, times: number[], pairs: number) {
  assert.equal(times.length, pairs);
  assert.ok(times.every(ms => Number.isFinite(ms) && ms > 0));
  const sorted = times.toSorted((a, b) => a - b);
  assert.equal(s.p50Ms, sorted[Math.ceil(pairs * .50) - 1]);
  assert.equal(s.p95Ms, sorted[Math.ceil(pairs * .95) - 1]);
}

for (const file of files) {
  const { date, rows, ...environment } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Number.isFinite(Date.parse(date)) && !dates.has(date), "Missing or repeated report date");
  dates.add(date);
  const { db, pairs, warmups, payloadJsonBytes, compilerSha256, bundleHash } = environment;
  assert.equal(db.fsync, "on");
  assert.equal(db.synchronous_commit, "on");
  assert.equal(payloadJsonBytes, 1023);
  assert.match(compilerSha256, /^[a-f0-9]{64}$/);
  assert.match(bundleHash, /^sha256:[a-f0-9]{64}$/);
  const peer = environment.dbos ? "dbos" : "vercel";
  assert.ok(environment.dbos || environment.workflow);
  const restart = !!environment.childSha256;
  assert.deepEqual([pairs, warmups], restart ? [20, 2] : [100, 12], "Smoke and full runs are distinct");
  const layout = (rows as Row[]).map(r => [r.priorSteps, r.count, !!r.firstSendAck]);
  const queued = !!rows[0]?.firstSendAck;
  assert.deepEqual(layout, rows[0]?.priorSteps === undefined
    ? [[undefined, 1, queued], [undefined, 3, queued]] : [[0, 1, false], [16, 1, false]]);
  reference ??= { environment, layout };
  assert.deepEqual({ environment, layout }, reference, "Workload, SDK, compiler or database changed");
  const raw = JSON.stringify(rows);
  assert.ok(!seen.has(raw), "Same observations submitted twice");
  seen.add(raw);

  for (const r of rows as Row[]) {
    const label = peer + " " + (r.priorSteps === undefined ? "" : r.priorSteps + " prior ") + r.count + " after";
    function report(metric: string, a: Summary, b: Summary, left: number[], right: number[]) {
      verify(a, left, pairs);
      verify(b, right, pairs);
      const name = label + " " + metric;
      const totalsForRow = totals.get(name) ?? { faster: 0, tied: 0, samples: 0, wins: 0 };
      totalsForRow.faster += left.filter((ms, i) => ms < right[i]).length;
      totalsForRow.tied += left.filter((ms, i) => ms === right[i]).length;
      totalsForRow.samples += pairs;
      totalsForRow.wins += Number(a.p50Ms < b.p50Ms && a.p95Ms < b.p95Ms);
      totals.set(name, totalsForRow);
    }
    const a = r.premier, b = r[peer];
    assert.ok(b && !r[peer === "vercel" ? "dbos" : "vercel"]);
    if (restart) {
      assert.ok("trials" in a && "trials" in b);
      for (const trial of [...a.trials, ...b.trials]) {
        assert.ok(trial.totalMs >= trial.readyMs + trial.approvalMs, "Overlapping restart intervals");
      }
      for (const key of ["ready", "approval", "total"] as const) {
        const interval = `${key}Ms` as const;
        report(key, a[key], b[key], a.trials.map(t => t[interval]), b.trials.map(t => t[interval]));
      }
    } else {
      assert.ok("samplesMs" in a && "samplesMs" in b);
      report("result", a, b, a.samplesMs, b.samplesMs);
      if (r.firstSendAck) {
        const x = r.firstSendAck.premier, y = r.firstSendAck[peer];
        assert.ok(y);
        assert.ok(x.samplesMs.every((v, i) => v <= a.samplesMs[i]) && y.samplesMs.every((v, i) => v <= b.samplesMs[i]));
        report("first ack", x, y, x.samplesMs, y.samplesMs);
      }
    }
  }
}
for (const [label, t] of totals) {
  console.log(label, "Premier faster in", t.faster + "/" + t.samples, "pairs,", t.tied, "ties, led at both p50 and p95 in", t.wins + "/" + files.length, "runs");
}
