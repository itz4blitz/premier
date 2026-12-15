// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/rejected.ts [--smoke] [--mixed | --poll-ms=5 | --poll-ms=25 | --scheduled | --lost-response]
// Warm receivers. Only --lost-response applies the effect before the first request fails.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { DBOS } from "@dbos-inc/dbos-sdk";
import pg from "pg";
import { decode } from "../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import {
  createPostgresTransitionStore, createTransitionWorker, type TransitionAlarm, type TransitionSnapshot,
} from "../../packages/runtime/src/transition-driver.ts";
import { startTransitionScheduler } from "../../packages/runtime/src/transition-scheduler.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { observeWait } from "./dbos-wait.ts";
import { withPostgres } from "./local-pg.ts";
import { premierProvenance } from "./premier-provenance.ts";

if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Run in a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const mixed = process.argv.includes("--mixed");
const scheduled = process.argv.includes("--scheduled");
const lostResponse = process.argv.includes("--lost-response");
const intervalMs = 1000;
const pollArgs = process.argv.slice(2).filter(arg => arg.startsWith("--poll"));
assert.ok(Number(mixed) + Number(scheduled) + Number(lostResponse) + pollArgs.length <= 1 &&
  (!pollArgs.length || /^--poll-ms=(5|25)$/.test(pollArgs[0])),
  "Use one of --mixed, --poll-ms=5, --poll-ms=25, --scheduled or --lost-response");
const pollMs = pollArgs.length ? Number(pollArgs[0].split("=")[1]) : 0;
const discovery = scheduled || pollMs > 0;
const pairs = mixed ? (smoke ? 4 : 1000) : (smoke ? 2 : discovery ? 100 : 50);
const warmups = smoke ? 0 : mixed ? 12 : discovery ? 10 : 6;
// One fixed rejection per hundred approvals. Alternate parity to balance
// which engine runs first. Retries do not consume the next pair's slot.
const first503At = smoke ? [1, 2] : [28, 137, 262, 319, 488, 555, 606, 779, 864, 927];
const reject = (i: number) => !mixed || (i < 0 ? i === -11 || i === -6 : first503At.includes(i));
const backoffMs = 10, maxAttempts = 2;
const input = { amount: 41, note: "a".repeat(1000) };
const topic = "approval";
const provenance = premierProvenance();
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (name: string): string =>
  JSON.parse(readFileSync(new URL("./node_modules/" + name + "/package.json", import.meta.url), "utf8")).version;

// A separate connection on the same local PostgreSQL cluster. Only the
// provider key deduplicates. A retry updates the request count alone.
let receiver: pg.Pool | undefined;
type Receipt = { value: number; receipt: string };
function fresh(rejectFirst = true, id = "") {
  return { rejectFirst, requests: [] as { key: string; attempt: number; status: number | null; receivedMs: number }[],
    loss: lostResponse ? { id, startMs: 0, committedMs: 0, droppedMs: 0, failedMs: 0, replayedMs: 0, code: "",
      firstReceipt: "", retryReceipt: "" } : undefined,
    effects: new Map<string, number>(), rejectedAt: 0, callbacks: 0 };
}
let trial = fresh();
await using http = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/increment");
    const { key, attempt, amount } = JSON.parse((await buffer(req)).toString());
    assert.ok(typeof key === "string" && key.length && !key.includes("undefined"));
    assert.equal(amount, input.amount);
    const { loss } = trial;
    if (loss) {
      const first = trial.requests.length === 0;
      trial.requests.push({ key, attempt, status: first ? null : 200, receivedMs: performance.now() });
      const { rows: [effect] } = await receiver!.query(`INSERT INTO receiver.effects AS e (key, execution, amount, value)
        VALUES ($1, $2, $3, $3::int + 1)
        ON CONFLICT (key) DO UPDATE SET requests = e.requests + 1
        WHERE e.execution = excluded.execution AND e.amount = excluded.amount
        RETURNING value, receipt, requests`, [key, loss.id, amount]);
      // The autocommit has completed before a socket is dropped or a reply is sent.
      assert.equal(effect.requests, first ? 1 : 2);
      trial.effects.set(key, effect.value);
      if (first) {
        loss.committedMs = performance.now();
        loss.firstReceipt = effect.receipt;
        assert.ok(!res.headersSent && !res.destroyed);
        res.destroy();
        loss.droppedMs = performance.now();
        return;
      }
      loss.replayedMs = performance.now();
      loss.retryReceipt = effect.receipt;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        value: effect.value, receipt: effect.receipt,
      }));
      return;
    }
    const status = trial.rejectFirst && trial.requests.length === 0 ? 503 : 200;
    trial.requests.push({ key, attempt, status, receivedMs: performance.now() });
    if (status === 503) {
      res.writeHead(503).end();
      return;
    }
    if (!trial.effects.has(key)) trial.effects.set(key, amount + 1);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(trial.effects.get(key)));
  } catch {
    res.writeHead(400).end();
  }
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const address = http.address();
assert.ok(address && typeof address !== "string");
const endpoint = "http://127.0.0.1:" + address.port + "/increment";
async function increment(key: string, attempt: number | undefined, amount: number) {
  trial.callbacks++;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST", body: JSON.stringify({ key, attempt, amount }), headers: { "content-type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    const code = error instanceof Error && (error.cause as { code?: string } | undefined)?.code;
    if (trial.loss?.droppedMs && attempt === 1 && (code === "UND_ERR_SOCKET" || code === "ECONNRESET")) {
      trial.loss.failedMs = performance.now();
      trial.loss.code = code;
      trial.rejectedAt = Date.now();
    }
    throw error;
  }
  const body = await response.text();
  if (response.status === 503) {
    assert.equal(trial.effects.size, 0);
    trial.rejectedAt = Date.now();
    throw Error("Provider temporarily unavailable");
  }
  assert.equal(response.status, 200);
  return JSON.parse(body) as number | Receipt;
}

// DBOS 5.7.0 sleeps for intervalSeconds * 1000 inside its live executor.
// Premier persists a retry deadline. The default mode delivers it directly.
const approve = DBOS.registerWorkflow(async function approve() {
  const event = await DBOS.recv<typeof input>(topic, { timeoutSeconds: 60 });
  assert.ok(event);
  return await DBOS.runStep(() => increment(DBOS.workflowID + ":" + DBOS.stepID,
    DBOS.stepStatus?.currentAttempt, event.amount), {
    name: "effect", retriesAllowed: true, maxAttempts, intervalSeconds: backoffMs / 1000, backoffRate: 1,
  });
});
const { Approval } = await load(`
  export const Approval = premier.durable({name: "pg-rejected"}, async ctx => {
    const event = await ctx.waitEvent("approval");
    return await ctx.step("effect", {
      run: s => increment(s.idempotencyKey, s.attempt, event.amount),
      retry: { maxAttempts: ${maxAttempts}, backoffMs: ${backoffMs} },
    });
  });
`, { increment });

function verify(key: string, receipt: unknown, elapsedMs: number) {
  const retry = trial.rejectFirst;
  const { loss } = trial;
  assert.equal(trial.callbacks, retry ? 2 : 1);
  assert.equal(trial.rejectedAt > 0, retry);
  assert.deepEqual(trial.requests.map(r => [r.key, r.attempt, r.status]),
    retry ? [[key, 1, loss ? null : 503], [key, 2, 200]] : [[key, 1, 200]]);
  assert.deepEqual([...trial.effects], [[key, 42]]);
  if (loss) {
    assert.ok(loss.firstReceipt && loss.firstReceipt === loss.retryReceipt);
    assert.deepEqual(receipt, { value: 42, receipt: loss.firstReceipt });
    assert.ok(loss.startMs <= trial.requests[0].receivedMs && trial.requests[0].receivedMs <= loss.committedMs &&
      loss.committedMs <= loss.droppedMs && loss.droppedMs <= loss.failedMs && loss.failedMs <= trial.requests[1].receivedMs &&
      trial.requests[1].receivedMs <= loss.replayedMs && loss.replayedMs - loss.startMs <= elapsedMs);
  } else assert.equal(receipt, 42);
  const requestGapMs = retry ? trial.requests[1].receivedMs - trial.requests[0].receivedMs : undefined;
  return { elapsedMs, requestGapMs, key: trial.requests[0].key,
    attempts: trial.requests.map(r => r.attempt), statuses: trial.requests.map(r => r.status),
    effects: trial.effects.size, ...(loss && { loss: { ...loss, firstReceivedMs: trial.requests[0].receivedMs,
      retryReceivedMs: trial.requests[1].receivedMs, retryKey: trial.requests[1].key, receipt } }),
    ...((mixed || discovery) && { receipt: [key, receipt], effect: trial.effects.get(key),
      retryKey: trial.requests[1]?.key }) };
}
type Sample = ReturnType<typeof verify>;
function summary(samples: Sample[]) {
  const sorted = samples.map(s => s.elapsedMs).sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50Ms: at(.5), p95Ms: at(.95) };
}
function stats(samples: Sample[]) {
  if (!mixed) return { ...summary(samples), samples };
  assert.equal(samples.length, pairs);
  assert.equal(new Set(samples.map(s => s.key)).size, pairs);
  const immediate = samples.filter(s => s.attempts.length === 1);
  const retried = samples.filter(s => s.attempts.length === 2);
  assert.equal(retried.length, first503At.length);
  assert.equal(immediate.length, pairs - first503At.length);
  return { ...summary(samples), immediate: summary(immediate), retried: summary(retried),
    requests: samples.reduce((n, s) => n + s.attempts.length, 0), samples };
}

// Both modes discover the alarm in PostgreSQL. Only the notified scheduler
// receives the snapshot, after the initial delivery has committed its retry.
async function discover(store: Awaited<ReturnType<typeof createPostgresTransitionStore>>, pending?: TransitionSnapshot) {
  const cutoffs: number[] = [];
  let observedMs = 0;
  const instrumented = {
    ...store,
    async duePage(nowMs: number, limit: number, cursor?: string) {
      cutoffs.push(nowMs);
      const page = await store.duePage!(nowMs, limit, cursor);
      observedMs = Date.now();
      return page;
    },
  };
  function found(wake: TransitionAlarm, done: TransitionSnapshot) {
    const poll = { id: wake.id, version: wake.token, attempts: cutoffs.length, deadlineMs: wake.atMs,
      rejectedMs: trial.rejectedAt, cutoffs, observedMs };
    return { done, poll };
  }
  if (pending) {
    const completion = Promise.withResolvers<ReturnType<typeof found>>();
    const scheduler = startTransitionScheduler({
      worker: createTransitionWorker({ store: instrumented, workflows: [Approval] }),
      intervalMs,
      onResult(wake, state) { completion.resolve(found(wake, state)); },
      onError(error) { completion.reject(error); },
    });
    const timer = setTimeout(() => completion.reject(Error("No scheduled retry within five seconds")), 5000);
    try {
      scheduler.notify(pending);
      return await completion.promise;
    } finally {
      clearTimeout(timer);
      await scheduler.stop();
    }
  }
  // The fixed-interval comparison gets no hints. Each scan starts a fresh
  // worker at the next wall-clock tick, including missed ticks in latency.
  const timeout = performance.now() + 5000;
  while (performance.now() < timeout) {
    const now = Date.now();
    const tick = now + pollMs - now % pollMs;
    let left = tick - now;
    do { await delay(left); left = tick - Date.now(); } while (left > 0);
    const scheduler = createTransitionWorker({ store: instrumented, workflows: [Approval] });
    const { outcomes, next } = await scheduler.pollPage();
    assert.equal(next, undefined);
    if (!outcomes.length) continue;
    assert.equal(outcomes.length, 1);
    const [{ wake, outcome }] = outcomes;
    if (outcome.status === "rejected") throw outcome.reason;
    return found(wake, outcome.value);
  }
  throw Error("No retry found within five seconds");
}

const report = await withPostgres(async (url, image) => {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const ready = observeWait(pool);
  DBOS.setConfig({ name: "premier-rejected", systemDatabaseUrl: url, systemDatabasePool: pool,
    logLevel: "error", enableOTLP: false });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    if (lostResponse) {
      receiver = new pg.Pool({ connectionString: url, max: 1 });
      await receiver.query(`CREATE SCHEMA receiver;
        CREATE TABLE receiver.effects (key TEXT PRIMARY KEY, execution UUID NOT NULL, amount INT NOT NULL,
          value INT NOT NULL, receipt UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(), requests INT NOT NULL DEFAULT 1)`);
    }
    const store = await createPostgresTransitionStore(pool);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    await DBOS.launch();

    async function dbos(id: string) {
      const handle = await ready(id, () => DBOS.startWorkflow(approve, { workflowID: id })());
      const start = performance.now();
      if (trial.loss) trial.loss.startMs = start;
      await DBOS.send(id, input, topic, id);
      const result = await handle.getResult();
      const elapsedMs = performance.now() - start;
      assert.deepEqual(result, trial.loss ? { value: 42, receipt: trial.loss.firstReceipt } : 42);
      const status = await handle.getStatus();
      assert.equal(status?.status, "SUCCESS");
      assert.deepEqual(status?.output, result);
      const history = (await DBOS.listWorkflowSteps(id))!;
      assert.deepEqual(history.filter(s => s.name === "DBOS.recv").map(s => s.output), [input]);
      const steps = history.filter(s => s.name === "effect");
      assert.equal(steps.length, 1);
      assert.ok(!steps[0].error);
      assert.deepEqual(steps[0].output, result);
      return verify(id + ":" + steps[0].functionID, steps[0].output, elapsedMs);
    }
    async function premier(id: string) {
      const wait = await worker.start(id, Approval.name, {});
      assert.equal(wait.phase, "waiting");
      assert.equal(wait.event, topic);
      const start = performance.now();
      if (trial.loss) trial.loss.startMs = start;
      const pending = await worker.deliverEvent(id, id, topic, input);
      let done = pending, wakeLatenessMs: number | undefined;
      let poll: Awaited<ReturnType<typeof discover>>["poll"] | undefined;
      if (discovery) {
        const found = await discover(store, scheduled ? pending : undefined);
        done = found.done;
        poll = found.poll;
        wakeLatenessMs = poll.observedMs - poll.deadlineMs;
      } else if (trial.rejectFirst) {
        const atMs = pending.alarmAtMs;
        assert.ok(pending.phase === "running" && atMs !== null && trial.rejectedAt > 0);
        assert.ok(atMs >= trial.rejectedAt + backoffMs);
        // Deliver directly at the durable deadline. This excludes scheduler polling.
        let wakeMs = Date.now();
        while (wakeMs < atMs) {
          await delay(atMs - wakeMs);
          wakeMs = Date.now();
        }
        done = await worker.alarm({ id, atMs, token: pending.version });
        wakeLatenessMs = wakeMs - atMs;
      }
      const elapsedMs = performance.now() - start;
      if (poll) {
        assert.equal(pending.phase, "running");
        assert.equal(poll.id, id);
        assert.equal(poll.version, pending.version);
        assert.equal(poll.deadlineMs, pending.alarmAtMs);
        assert.ok(poll.deadlineMs >= poll.rejectedMs + backoffMs);
        assert.ok(poll.cutoffs.at(-1)! >= poll.deadlineMs && poll.observedMs >= poll.cutoffs.at(-1)!);
        assert.ok(poll.cutoffs.slice(0, -1).every(c => c < poll.deadlineMs));
      }
      assert.equal(done.phase, "completed");
      assert.deepEqual(done.result, trial.loss ? { value: 42, receipt: trial.loss.firstReceipt } : 42);
      assert.equal(done.alarmAtMs, null);
      assert.equal(done.count, pending.count);
      assert.deepEqual(await worker.inspect(id), done);
      const event = await store.event(id, id);
      assert.ok(event);
      assert.deepEqual(decode(event, "STORAGE_LOCAL"), input);
      const { rows } = await pool.query("SELECT step_key, result FROM _premier_transition_steps WHERE id=$1", [id]);
      assert.equal(rows.length, 1);
      const receipt = decode(rows[0].result, "STORAGE_LOCAL");
      assert.deepEqual(receipt, done.result);
      return { ...verify(rows[0].step_key, receipt, elapsedMs), wakeLatenessMs, poll };
    }

    const engines = { dbos, premier };
    const samples: Record<keyof typeof engines, ReturnType<typeof verify>[]> = { dbos: [], premier: [] };
    for (let i = -warmups; i < pairs; i++) {
      for (const engine of i % 2 ? ["premier", "dbos"] as const : ["dbos", "premier"] as const) {
        const id = randomUUID();
        trial = fresh(reject(i), id);
        try {
          const sample = await engines[engine](id);
          if (sample.loss) {
            const { rows } = await receiver!.query(
              "SELECT key, amount, value, receipt, requests FROM receiver.effects WHERE execution=$1", [id]);
            assert.deepEqual(rows, [{ key: sample.key, amount: 41, value: 42, receipt: sample.loss.firstReceipt, requests: 2 }]);
            Object.assign(sample.loss, { provider: rows[0] });
          }
          if (i >= 0) samples[engine].push(sample);
        } catch (cause) {
          throw new Error(`${engine} pair ${i} failed after ${trial.callbacks} callbacks and ${trial.effects.size} effects`, { cause });
        }
      }
    }
    return { date: new Date().toISOString(), runId: randomUUID(), pid: process.pid, node: process.version,
      platform: process.platform, arch: process.arch, ...provenance, compilerSha256: sha(resolveCompilerBinary()),
      benchmarkSha256: sha(import.meta.filename), db, image, dbos: version("@dbos-inc/dbos-sdk"), pg: version("pg"),
      bundleHash: Approval.bundleHash, smoke, warmups, pairs, verified: true, payloadJsonBytes: Buffer.byteLength(JSON.stringify(input)),
      ...(mixed && { first503At }),
      ...(lostResponse && { lostResponse: true }),
      workload: lostResponse
        ? "Warm approval to result. The receiver commits on a separate PostgreSQL connection, drops the socket, and returns the same receipt on retry. DBOS first on even pairs."
        : mixed ? "Warm approval to result. First POST fails before any effect on the listed zero-based pair indices. DBOS first on even pairs."
          : "Warm approval to result. One loopback POST returns 503 before any effect, the retry increments once. DBOS first on even pairs.",
      retry: { maxAttempts, backoffMs, ...(pollMs && { pollMs }), ...(scheduled && { intervalMs }),
        premier: scheduled ? "notified worker pollPage with periodic recovery"
          : pollMs ? "fresh worker pollPage on fixed clock ticks" : "direct persisted alarm on deadline",
        dbos: "in-process retry timer" },
      results: { dbos: stats(samples.dbos), premier: stats(samples.premier) } };
  } finally {
    if (receiver) await receiver.end();
    await DBOS.shutdown();
    if (!pool.ending) await pool.end();
  }
});
mkdirSync("target/benchmarks", { recursive: true });
const suffix = lostResponse ? "-lost-response" : scheduled ? "-scheduled" : mixed ? "-mixed" : pollMs ? "-poll-" + pollMs : "";
const path = "target/benchmarks/pg-rejected" + suffix + (smoke ? "-smoke" : "") + ".json";
writeFileSync(path, JSON.stringify(report, null, mixed || discovery ? undefined : 2) + "\n");
for (const [engine, result] of Object.entries(report.results)) {
  console.log(engine, "approval to result p50/p95 ms", result.p50Ms, result.p95Ms);
  if ("immediate" in result) console.log(engine, result.requests, "POSTs, immediate", result.immediate, "retried", result.retried);
}
console.log("Verified", pairs, "pairs in", path);
