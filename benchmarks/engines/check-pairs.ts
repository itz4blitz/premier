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
type Row = Pair<Samples | Restart> & {
  count: number; priorSteps?: number; firstSendAck?: Pair<Samples>;
  toWait?: Pair<Samples>; active?: Pair<Samples>;
};

const files = process.argv.slice(2);
assert.ok(files.length >= 2, "Supply at least two measurements of one workload against the same comparison");
const dates = new Set<string>();
const seen = new Set<string>();
const retryKeys = new Set<string>(), retryRuns = new Set<string>();
const lossIds = new Set<string>(), receipts = new Set<string>();
const polledIds = new Set<string>();
type Poll = {
  id: string; version: number; attempts: number; deadlineMs: number;
  cutoffs: number[]; observedMs: number; rejectedMs: number;
};
type RejectedTrial = {
  elapsedMs: number; requestGapMs: number; key: string; attempts: number[];
  statuses: (number | null)[]; effects: number; wakeLatenessMs?: number;
  receipt?: [string, number]; effect?: number; retryKey?: string; poll?: Poll;
  loss?: {
    id: string; code: string; retryKey: string; firstReceipt: string; retryReceipt: string;
    receipt: { value: number; receipt: string };
    provider: { key: string; amount: number; value: number; receipt: string; requests: number };
    startMs: number; firstReceivedMs: number; committedMs: number; droppedMs: number;
    failedMs: number; retryReceivedMs: number; replayedMs: number;
  };
};

function verifyLoss(t: RejectedTrial, engine: "dbos" | "premier") {
  const loss = t.loss;
  assert.ok(loss);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(loss.id, uuid);
  assert.match(loss.firstReceipt, uuid);
  assert.ok(!lossIds.has(loss.id) && !receipts.has(loss.firstReceipt));
  lossIds.add(loss.id);
  receipts.add(loss.firstReceipt);
  if (engine === "dbos") assert.ok(t.key.startsWith(loss.id + ":"));
  assert.equal(loss.retryKey, t.key);
  assert.equal(loss.retryReceipt, loss.firstReceipt);
  assert.deepEqual(loss.receipt, { value: 42, receipt: loss.firstReceipt });
  assert.deepEqual(loss.provider, { key: t.key, amount: 41, value: 42, receipt: loss.firstReceipt, requests: 2 });
  assert.ok(loss.code === "UND_ERR_SOCKET" || loss.code === "ECONNRESET");
  const times = [loss.startMs, loss.firstReceivedMs, loss.committedMs, loss.droppedMs, loss.failedMs,
    loss.retryReceivedMs, loss.replayedMs];
  assert.ok(times.every((ms, i) => Number.isFinite(ms) && ms > 0 && (!i || ms >= times[i - 1])),
    "Expected provider commit, socket drop, observed failure and replay in order");
  assert.equal(t.requestGapMs, loss.retryReceivedMs - loss.firstReceivedMs);
  assert.ok(loss.replayedMs - loss.startMs <= t.elapsedMs);
}

function verifyPoll(t: RejectedTrial, backoffMs: number, pollMs?: number) {
  const p = t.poll;
  assert.ok(p && typeof p.id === "string" && p.id.length && !polledIds.has(p.id));
  polledIds.add(p.id);
  assert.ok(Number.isSafeInteger(p.version) && p.version > 0);
  assert.ok(Array.isArray(p.cutoffs) && p.cutoffs.length > 0);
  assert.equal(p.attempts, p.cutoffs.length);
  for (const ms of [p.rejectedMs, p.deadlineMs, p.observedMs, ...p.cutoffs]) {
    assert.ok(Number.isSafeInteger(ms) && ms > 0);
  }
  assert.ok(p.deadlineMs - p.rejectedMs >= backoffMs);
  for (const [i, cutoff] of p.cutoffs.entries()) {
    const previous: number = i ? p.cutoffs[i - 1] : p.rejectedMs;
    // A notification can start the first scan immediately. Fixed polling
    // waits for the next clock tick even after an empty page.
    const earliest = pollMs === undefined ? previous + (i ? 1 : 0) : previous - previous % pollMs + pollMs;
    assert.ok(cutoff >= earliest, "Repeated or premature polling tick");
    assert.equal(cutoff >= p.deadlineMs, i === p.cutoffs.length - 1, "Only the last page can be due");
  }
  assert.ok(p.observedMs >= p.cutoffs.at(-1)!);
  assert.equal(t.wakeLatenessMs, p.observedMs - p.deadlineMs);
  assert.ok(p.observedMs - p.rejectedMs <= t.elapsedMs + 1, "Discovery must fall inside the timed approval");
}

let reference: unknown;
const totals = new Map<string, { faster: number; tied: number; samples: number; wins: number }>();

function verify(s: Summary, times: number[], pairs: number, coarse = false) {
  assert.equal(times.length, pairs);
  assert.ok(times.every(ms => Number.isFinite(ms) && (coarse ? ms >= 0 : ms > 0)));
  const sorted = times.toSorted((a, b) => a - b);
  assert.equal(s.p50Ms, sorted[Math.ceil(pairs * .50) - 1]);
  assert.equal(s.p95Ms, sorted[Math.ceil(pairs * .95) - 1]);
}

for (const file of files) {
  const { date, rows, ...environment } = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Number.isFinite(Date.parse(date)) && !dates.has(date), "Missing or repeated report date");
  dates.add(date);
  const { db, warmups, payloadJsonBytes, compilerSha256, bundleHash } = environment;
  // Historical pairs lack both fields. The full environment comparison below
  // also rejects mixing such reports with a new pair or changing either value.
  if ("premierRevision" in environment || "premierSourceSha256" in environment) {
    assert.match(environment.premierRevision, /^[a-f0-9]{40}$/);
    assert.match(environment.premierSourceSha256, /^[a-f0-9]{64}$/);
  }
  const pairs = environment.beforeSha256 ? environment.trials : environment.pairs;
  const raw = JSON.stringify(environment.overdueMs !== undefined ? [environment.premier, environment.dbos]
    : environment.retry ? environment.results : rows);
  assert.ok(!seen.has(raw), "Same observations submitted twice");
  seen.add(raw);
  function report(name: string, a: Summary, b: Summary, left: number[], right: number[], count = pairs) {
    verify(a, left, count);
    verify(b, right, count);
    const totalsForRow = totals.get(name) ?? { faster: 0, tied: 0, samples: 0, wins: 0 };
    const faster = left.filter((ms, i) => ms < right[i]).length;
    totalsForRow.faster += faster;
    totalsForRow.tied += left.filter((ms, i) => ms === right[i]).length;
    totalsForRow.samples += count;
    totalsForRow.wins += Number(a.p50Ms < b.p50Ms && a.p95Ms < b.p95Ms);
    totals.set(name, totalsForRow);
    return faster;
  }

  if (environment.pgVersion && rows?.[0]?.attach) {
    assert.deepEqual([environment.smoke, environment.verified, pairs, warmups, db.fsync, db.synchronous_commit],
      [false, true, 100, 12, "on", "on"]);
    assert.ok(environment.premierRevision && environment.premierSourceSha256);
    reference ??= environment;
    assert.deepEqual(environment, reference, "PostgreSQL attachment environment changed");
    const samples = rows as { connection: string; setup: Samples & { calls: number }; attach: Samples & { calls: number } }[];
    assert.deepEqual(samples.map(r => r.connection), ["reused", "new"]);
    for (const r of samples) {
      assert.deepEqual([r.setup.calls, r.attach.calls], [5, 1]);
      report("PostgreSQL attach " + r.connection, r.attach, r.setup, r.attach.samplesMs, r.setup.samplesMs);
    }
    continue;
  }

  if (environment.overdueMs !== undefined) {
    const { premier, dbos, ...metadata } = environment;
    assert.deepEqual([metadata.smoke, metadata.verified, pairs, warmups, metadata.delayMs, metadata.overdueMs,
      db.fsync, db.synchronous_commit], [false, true, 20, 2, 500, 100, "on", "on"]);
    assert.match(bundleHash, /^sha256:[a-f0-9]{64}$/);
    for (const hash of [compilerSha256, metadata.moduleSha256, metadata.childSha256, metadata.premierSourceSha256]) {
      assert.match(hash, /^[a-f0-9]{64}$/);
    }
    assert.ok(metadata.dbosVersion && metadata.premierRevision);
    assert.ok(["timer, 10 ms minimum poll", "default internal recovery queue"].includes(metadata.dbosQueue));
    reference ??= metadata;
    assert.deepEqual(reference, metadata, "Timer, recovery queue, SDK or environment changed");
    const times = (s: { trials: {lateAtForkMs: number; forkToEffectMs: number}[] }) => s.trials.map(t => {
      assert.ok(Number.isSafeInteger(t.lateAtForkMs) && t.lateAtForkMs >= metadata.overdueMs);
      return t.forkToEffectMs;
    });
    const left = times(premier), right = times(dbos);
    for (const series of [left, right]) {
      const key = JSON.stringify(series);
      assert.ok(!seen.has(key), "Timer observations repeated");
      seen.add(key);
    }
    report("overdue timer " + metadata.dbosQueue, premier, dbos, left, right);
    continue;
  }

  if (environment.retry) {
    const { results, runId, pid, ...metadata } = environment;
    assert.ok(runId && !retryRuns.has(runId) && Number.isInteger(pid) && pid > 0);
    retryRuns.add(runId);
    assert.match(compilerSha256, /^[a-f0-9]{64}$/);
    assert.match(metadata.benchmarkSha256, /^[a-f0-9]{64}$/);
    assert.match(bundleHash, /^sha256:[a-f0-9]{64}$/);
    assert.ok(metadata.premierSourceSha256 && metadata.dbos);
    // Pinned independently from the runner so a changed schedule fails
    // even when the same change appears in both reports.
    const mixed = "first503At" in metadata;
    const lost = metadata.lostResponse === true;
    const rejected = [28, 137, 262, 319, 488, 555, 606, 779, 864, 927];
    const polled = "pollMs" in metadata.retry;
    const scheduled = "intervalMs" in metadata.retry;
    const discovery = scheduled || polled;
    if (lost) assert.ok(!mixed && !discovery);
    const { pollMs } = metadata.retry;
    if (scheduled) assert.ok(!mixed && !polled);
    if (polled) assert.ok(!mixed && (pollMs === 5 || pollMs === 25));
    if (mixed) assert.deepEqual(metadata.first503At, rejected);
    assert.deepEqual(metadata.retry, {
      maxAttempts: 2, backoffMs: 10, dbos: "in-process retry timer",
      premier: scheduled ? "notified worker pollPage with periodic recovery"
        : polled ? "fresh worker pollPage on fixed clock ticks" : "direct persisted alarm on deadline",
      ...(scheduled && { intervalMs: 1000 }),
      ...(polled && { pollMs }),
    });
    assert.deepEqual([metadata.smoke, metadata.verified, pairs, warmups, payloadJsonBytes,
      db.fsync, db.synchronous_commit],
      [false, true, mixed ? 1000 : discovery ? 100 : 50, mixed ? 12 : discovery ? 10 : 6, 1023, "on", "on"]);
    reference ??= metadata;
    assert.deepEqual(metadata, reference, "Retry policy, SDK or environment changed");
    function times(engine: "premier" | "dbos") {
      const samples = results[engine].samples as RejectedTrial[];
      const elapsed = samples.map((t, i) => {
        const retry = !mixed || rejected.includes(i);
        assert.deepEqual([t.attempts, t.statuses, t.effects],
          retry ? [[1, 2], [lost ? null : 503, 200], 1] : [[1], [200], 1]);
        assert.ok(typeof t.key === "string" && t.key && !retryKeys.has(t.key));
        retryKeys.add(t.key);
        if (lost) verifyLoss(t, engine);
        else assert.equal(t.loss, undefined);
        if (discovery && engine === "premier") verifyPoll(t, metadata.retry.backoffMs, pollMs);
        else assert.equal(t.poll, undefined);
        if (mixed || discovery) {
          assert.deepEqual(t.receipt, [t.key, 42]);
          assert.equal(t.effect, 42);
          assert.equal(t.retryKey, retry ? t.key : undefined);
        }
        // Arrival-to-arrival time includes both HTTP legs. Allow a millisecond
        // for the integer wall clock used by the persisted retry deadline.
        if (retry) assert.ok(Number.isFinite(t.requestGapMs) &&
          t.requestGapMs >= metadata.retry.backoffMs - 1 && t.requestGapMs < t.elapsedMs);
        else assert.equal(t.requestGapMs, undefined);
        if (engine === "premier" && retry) assert.ok(Number.isSafeInteger(t.wakeLatenessMs) && t.wakeLatenessMs! >= 0);
        else assert.equal(t.wakeLatenessMs, undefined);
        return t.elapsedMs;
      });
      if (mixed) {
        const requests = samples.reduce((n, t) => n + t.statuses.length, 0);
        assert.equal(requests, 1010);
        assert.equal(results[engine].requests, requests);
      }
      if (mixed || discovery || lost) {
        const series = JSON.stringify(elapsed);
        assert.ok(!seen.has(series), "Retry latency series repeated");
        seen.add(series);
      }
      return elapsed;
    }
    const left = times("premier"), right = times("dbos");
    if (lost) {
      let end = 0;
      for (let i = 0; i < pairs; i++) {
        for (const engine of i % 2 ? ["premier", "dbos"] : ["dbos", "premier"]) {
          const sample: RejectedTrial = results[engine].samples[i];
          assert.ok(sample.loss!.startMs >= end, "Lost-response pairs overlapped or ran out of order");
          end = sample.loss!.startMs + sample.elapsedMs;
        }
      }
    }
    const label = lost ? "dbos lost response after provider commit"
      : scheduled ? "dbos known rejection, notified scheduler with 1000 ms recovery"
      : polled ? "dbos known rejection, " + pollMs + " ms poll" : mixed ? "dbos mixed" : "dbos known rejection";
    report(label, results.premier, results.dbos, left, right);
    if (discovery) {
      const samples = results.premier.samples as RejectedTrial[];
      const lag = samples.map(t => t.wakeLatenessMs!).sort((a, b) => a - b);
      const scans = samples.reduce((n, t) => n + t.poll!.attempts, 0);
      console.log(file, "discovery lag p50/p95 ms", lag[Math.ceil(.5 * pairs) - 1], lag[Math.ceil(.95 * pairs) - 1],
        "scans", scans, "faster", left.filter((ms, i) => ms < right[i]).length + "/" + pairs);
    }
    if (mixed) {
      for (const group of ["immediate", "retried"]) {
        const select = (_: number, i: number) => rejected.includes(i) === (group === "retried");
        report("dbos mixed " + group, results.premier[group], results.dbos[group],
          left.filter(select), right.filter(select), group === "retried" ? 10 : 990);
      }
    }
    continue;
  }
  if (environment.miniflare || environment.beforeSha256) {
    reference ??= environment;
    assert.deepEqual(reference, environment, "Workload, platform, compiler or engine changed");
    if (environment.miniflare) {
      assert.deepEqual([pairs, warmups, environment.verified, environment.smoke], [100, 12, true, false]);
      assert.ok(environment.workerd && typeof environment.ordinary === "boolean");
      assert.equal(environment.terminalSteps, !environment.ordinary);
      assert.match(compilerSha256, /^[a-f0-9]{64}$/);
      assert.match(environment.moduleSha256, /^[a-f0-9]{64}$/);
      assert.match(bundleHash, /^sha256:[a-f0-9]{64}$/);
      const samples = rows as { priorSteps: number; premier: Samples; cloudflare: Samples; cloudflareAdmission: Samples }[];
      assert.deepEqual(samples.map(r => r.priorSteps), [1, 5, 16]);
      for (const r of samples) {
        // Only end-to-end results share a clock. Admission is informational.
        verify(r.cloudflareAdmission, r.cloudflareAdmission.samplesMs, pairs, true);
        const mode = environment.ordinary ? "ordinary" : "terminal";
        report("local Workflows " + mode + " " + r.priorSteps + " prior", r.premier, r.cloudflare,
          r.premier.samplesMs, r.cloudflare.samplesMs);
      }
    } else {
      assert.deepEqual([pairs, warmups, db.fsync, db.synchronous_commit], [250, 25, "on", "on"]);
      assert.match(environment.beforeSha256, /^[a-f0-9]{64}$/);
      assert.match(environment.afterSha256, /^[a-f0-9]{64}$/);
      assert.notEqual(environment.beforeSha256, environment.afterSha256);
      const samples = rows as { size: number; before: Samples; after: Samples }[];
      assert.deepEqual(samples.map(r => r.size), [512, 4096]);
      for (const r of samples) {
        report((environment.workload ?? "checkpoint") + " vs " + environment.baseline + " " + r.size + " B", r.after, r.before,
          r.after.samplesMs, r.before.samplesMs);
      }
    }
    continue;
  }
  if (environment.worldDriverSha256) {
    assert.equal(db, undefined);
    assert.equal(environment.dbos, undefined);
    assert.deepEqual([environment.smoke, environment.verified, environment.world], [false, true, "5.6.6"]);
    assert.match(environment.sqlite, /^3\.\d+\.\d+$/);
    assert.match(environment.workload, /WAL FULL .*WAL NORMAL/);
    for (const sha of [environment.worldDriverSha256, environment.workflowSha256, environment.moduleSha256, environment.childSha256]) {
      assert.match(sha, /^[a-f0-9]{64}$/);
    }
  } else {
    assert.equal(db.fsync, "on");
    assert.equal(db.synchronous_commit, "on");
  }
  assert.equal(payloadJsonBytes, 1023);
  assert.match(compilerSha256, /^[a-f0-9]{64}$/);
  assert.match(bundleHash, /^sha256:[a-f0-9]{64}$/);
  const peer = environment.dbos ? "dbos" : "vercel";
  assert.ok(environment.dbos || environment.workflow);
  const restart = !!environment.childSha256;
  assert.deepEqual([pairs, warmups], restart ? [20, 2] : [100, 12], "Smoke and full runs are distinct");
  const layout = (rows as Row[]).map(r => [r.priorSteps, r.count, !!r.firstSendAck]);
  if (environment.worldDriverSha256) assert.deepEqual(layout, [[0, 1, false], [16, 1, false]]);
  const queued = !!rows[0]?.firstSendAck;
  assert.deepEqual(layout, rows[0]?.priorSteps === undefined
    ? [[undefined, 1, queued], [undefined, 3, queued]] : [[0, 1, false], [16, 1, false]]);
  const phases = (rows as Row[]).some(r => "toWait" in r || "active" in r);
  assert.equal(phases, typeof environment.historyTiming === "string", "Missing history phase data or timing description");
  if (phases) assert.ok(!restart && rows[0].priorSteps !== undefined, "Active phases require a warm history run");
  reference ??= { environment, layout, phases };
  assert.deepEqual({ environment, layout, phases }, reference, "Workload, phases, Premier revision or source, SDK, compiler or database changed");

  for (const r of rows as Row[]) {
    const label = peer + " " + (r.priorSteps === undefined ? "" : r.priorSteps + " prior ") + r.count + " after";
    const a = r.premier, b = r[peer];
    assert.ok(b && !r[peer === "vercel" ? "dbos" : "vercel"]);
    if (restart) {
      assert.ok("trials" in a && "trials" in b);
      for (const trial of [...a.trials, ...b.trials]) {
        assert.ok(trial.totalMs >= trial.readyMs + trial.approvalMs, "Overlapping restart intervals");
      }
      for (const key of ["ready", "approval", "total"] as const) {
        const interval = `${key}Ms` as const;
        report(`${label} ${key}`, a[key], b[key], a.trials.map(t => t[interval]), b.trials.map(t => t[interval]));
      }
    } else {
      assert.ok("samplesMs" in a && "samplesMs" in b);
      if (phases) {
        const { toWait, active } = r;
        assert.ok(toWait && active, "Every history row must include both toWait and active");
        const waitPeer = toWait[peer], activePeer = active[peer];
        const other = peer === "vercel" ? "dbos" : "vercel";
        assert.ok(toWait.premier && active.premier && waitPeer && activePeer && !(other in toWait) && !(other in active),
          "History phases must match the result engines");
        const phase = (name: string, x: Samples, y: Samples) => {
          const faster = report(label + " " + name, x, y, x.samplesMs, y.samplesMs);
          console.log(file, label, name, "p50/p95 ms", "premier", x.p50Ms, x.p95Ms, peer, y.p50Ms, y.p95Ms,
            "Premier faster in", faster + "/" + pairs, "pairs");
        };
        // Sum the two intervals of each trial, never the percentiles.
        for (const [wait, result, total] of [[toWait.premier, a, active.premier], [waitPeer, b, activePeer]]) {
          for (const [i, ms] of total.samplesMs.entries()) {
            const before = wait.samplesMs[i], after = result.samplesMs[i];
            assert.ok(ms >= before && ms >= after && Math.abs(ms - (before + after)) <= 0.00001,
              "Active latency must equal toWait plus result for each trial");
          }
        }
        phase("toWait", toWait.premier, waitPeer);
        phase("result", a, b);
        phase("active", active.premier, activePeer);
      } else {
        report(label + " result", a, b, a.samplesMs, b.samplesMs);
      }
      if (r.firstSendAck) {
        const x = r.firstSendAck.premier, y = r.firstSendAck[peer];
        assert.ok(y);
        assert.ok(x.samplesMs.every((v, i) => v <= a.samplesMs[i]) && y.samplesMs.every((v, i) => v <= b.samplesMs[i]));
        report(label + " first ack", x, y, x.samplesMs, y.samplesMs);
      }
    }
  }
}
for (const [label, t] of totals) {
  console.log(label, "Premier faster in", t.faster + "/" + t.samples, "pairs,", t.tied, "ties, led at both p50 and p95 in", t.wins + "/" + files.length, "runs");
}
