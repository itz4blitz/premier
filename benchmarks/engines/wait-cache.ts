// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/wait-cache.ts [--smoke] [--reverse] > report.json
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { decode } from "../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { createPostgresTransitionStore, type TransitionStore } from "../../packages/runtime/src/transition-driver.ts";
import { createVersionedWorker } from "../../packages/runtime/src/transition-waits.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { activeTime, checkPriorSteps, historyApprovalSource, historyCases } from "./history.ts";
import { withPostgres } from "./local-pg.ts";
import { premierProvenance } from "./premier-provenance.ts";

const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const pairs = smoke ? 2 : 48, warmups = smoke ? 0 : 4, cacheBytes = 65_536;
const arms = ["baseline", "candidate"] as const;
type Arm = typeof arms[number];
const input = { amount: 41, note: "a".repeat(1000) };
const effects = new Map<string, number>();
let calls = 0;
const { Approval } = await load(historyApprovalSource, {
  async provider(key: string, value: number, attempt: number) {
    assert.equal(attempt, 1);
    calls++;
    if (!effects.has(key)) effects.set(key, value + 1);
    return effects.get(key)!;
  },
});
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const provenance = { ...premierProvenance(), scriptSha256: hash(import.meta.filename),
  compilerSha256: hash(resolveCompilerBinary()), bundleHash: Approval.bundleHash, replayPlanHash: Approval.replayPlanHash,
  pgVersion: JSON.parse(readFileSync(new URL("./node_modules/pg/package.json", import.meta.url), "utf8")).version };
const ms = (start: number) => Number((performance.now() - start).toFixed(6));
function summary(samplesMs: number[]) {
  assert.equal(samplesMs.length, pairs);
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * pairs) - 1];
  return { p50Ms: at(.5), p95Ms: at(.95), samplesMs };
}

const report = await withPostgres(async (url, image) => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.deepEqual([db.fsync, db.synchronous_commit], ["on", "on"]);
    const counts = () => ({ reads: 0, commits: 0, queries: 0 });
    let counter = counts(), delayMs = 0, delayedMs = 0;
    const raw = await createPostgresTransitionStore({
      query(sql, values) { counter.queries++; return pool.query(sql, values); },
    });
    // Sequential requests share a single connection. Record observed timer time
    // separately because a platform timer may overshoot the requested delay.
    async function pause() {
      const start = performance.now();
      await delay(delayMs);
      delayedMs += performance.now() - start;
    }
    const store: TransitionStore = {
      ...raw,
      read(id) {
        counter.reads++;
        return delayMs ? pause().then(() => raw.read(id)) : raw.read(id);
      },
      commit(change) {
        counter.commits++;
        return delayMs ? pause().then(() => raw.commit(change)) : raw.commit(change);
      },
    };
    const workers = {
      baseline: createVersionedWorker({ store, workflows: [Approval] }),
      candidate: createVersionedWorker({ store, workflows: [Approval], waitCacheBytes: cacheBytes }),
    };
    async function trial(arm: Arm, priorSteps: number, simulatedMs: number) {
      const worker = workers[arm], id = randomUUID();
      effects.clear();
      calls = 0;
      counter = counts();
      const start = performance.now();
      const wait = await worker.start(id, Approval.name, priorSteps);
      const toWait = ms(start), park = counter;
      assert.deepEqual(park, { reads: 0, commits: priorSteps + 1, queries: priorSteps + 1 });
      assert.deepEqual([wait.phase, wait.event, wait.version, wait.alarmAtMs], ["waiting", "approval", priorSteps + 1, null]);
      checkPriorSteps(priorSteps, calls, effects);

      counter = counts();
      delayedMs = 0;
      delayMs = simulatedMs;
      const submit = performance.now();
      const done = await worker.deliverEventAt(id, wait.version, id, "approval", input);
      const delivery = ms(submit), wake = counter;
      delayMs = 0;
      counter = counts();
      const reads = arm === "baseline" ? 1 : 0;
      assert.deepEqual(wake, { reads, commits: 2, queries: reads + 2 });
      const expected = input.amount + priorSteps + 1;
      assert.deepEqual([done.phase, done.version, done.count, done.result, done.alarmAtMs],
        ["completed", wait.version + 2, priorSteps + 2, expected, null]);
      assert.equal(calls, priorSteps + 1);
      assert.equal(effects.size, calls);

      // Bypass both workers for verification. No intervening read warms delivery.
      const persisted = await raw.read(id);
      assert.ok(persisted?.state);
      assert.deepEqual([persisted.version, persisted.alarmAtMs], [done.version, null]);
      const head = decode(persisted.state, "STORAGE_LOCAL") as { scope: string; phase: string; count: number; result: number };
      assert.ok(head.scope);
      assert.deepEqual([head.phase, head.count, head.result], [done.phase, done.count, expected]);
      const { rows: events } = await pool.query("SELECT event_id, payload FROM _premier_transition_events WHERE id=$1", [id]);
      assert.deepEqual(events.map(e => [e.event_id, decode(e.payload, "STORAGE_LOCAL")]), [[id, input]]);
      const { rows: steps } = await pool.query("SELECT step_key, result FROM _premier_transition_steps WHERE id=$1", [id]);
      assert.equal(steps.length, calls);
      assert.deepEqual([...effects.keys()], Array.from({ length: calls }, (_, i) => head.scope + ":" + (i < priorSteps ? i + 1 : i + 2)));
      for (const step of steps) {
        assert.ok(effects.has(step.step_key));
        assert.equal(decode(step.result, "STORAGE_LOCAL"), effects.get(step.step_key));
      }
      return { toWait, delivery, park, wake, timerMs: Number(delayedMs.toFixed(6)) };
    }

    const rows = [];
    for (const simulatedMs of [0, 5]) for (const { priorSteps } of historyCases) {
      const samples: Record<Arm, Awaited<ReturnType<typeof trial>>[]> = { baseline: [], candidate: [] };
      for (let i = -warmups; i < pairs; i++) {
        for (const arm of (i + Number(reverse)) % 2 ? arms.toReversed() : arms) {
          const sample = await trial(arm, priorSteps, simulatedMs);
          if (i >= 0) samples[arm].push(sample);
        }
      }
      function result(arm: Arm) {
        const records = samples[arm];
        const park = records.map(s => s.toWait), delivery = records.map(s => s.delivery);
        return { toWait: { ...summary(park), ...records[0].park }, delivery: { ...summary(delivery), ...records[0].wake },
          active: summary(activeTime(park, delivery)), timer: summary(records.map(s => s.timerMs)) };
      }
      rows.push({ delayMs: simulatedMs, priorSteps, baseline: result("baseline"), candidate: result("candidate") });
    }
    return { date: new Date().toISOString(), ...provenance, node: process.version, platform: process.platform, arch: process.arch,
      db, image, pairs, warmups, smoke, reverse, firstMeasured: reverse ? "candidate" : "baseline",
      cacheBytes, payloadJsonBytes: Buffer.byteLength(JSON.stringify(input)), verified: true,
      workload: "Warm PostgreSQL on loopback, one connection, in-process provider. Same worker parks and delivers each versioned approval.",
      timing: "toWait measures start through parking. delivery measures deliverEventAt through returned result. active sums both per trial. " +
        "delayMs is a simulated timer before each delivery read or commit only. timer measures total observed delay per delivery.",
      rows };
  } finally { await pool.end(); }
});
console.log(JSON.stringify(report, null, 2));
