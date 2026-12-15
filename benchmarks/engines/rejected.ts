// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/rejected.ts [--smoke]
// Warm receivers, one known rejection. This does not model a lost response or crash.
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
import { createPostgresTransitionStore, createTransitionWorker } from "../../packages/runtime/src/transition-driver.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { observeWait } from "./dbos-wait.ts";
import { withPostgres } from "./local-pg.ts";
import { premierProvenance } from "./premier-provenance.ts";

if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Run in a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const pairs = smoke ? 2 : 50, warmups = smoke ? 0 : 6;
const backoffMs = 10, maxAttempts = 2;
const input = { amount: 41, note: "a".repeat(1000) };
const topic = "approval";
const provenance = premierProvenance();
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (name: string): string =>
  JSON.parse(readFileSync(new URL("./node_modules/" + name + "/package.json", import.meta.url), "utf8")).version;

// One active trial. A key change must fail even if the second request succeeds.
function fresh() {
  return { requests: [] as { key: string; attempt: number; status: number; receivedMs: number }[],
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
    const status = trial.requests.length === 0 ? 503 : 200;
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
  const response = await fetch(endpoint, {
    method: "POST", body: JSON.stringify({ key, attempt, amount }), headers: { "content-type": "application/json" },
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const body = await response.text();
  if (response.status === 503) {
    assert.equal(trial.effects.size, 0);
    trial.rejectedAt = Date.now();
    throw Error("Provider temporarily unavailable");
  }
  assert.equal(response.status, 200);
  return JSON.parse(body) as number;
}

// DBOS 5.7.0 sleeps for intervalSeconds * 1000 inside its live executor.
// Premier persists a retry deadline. Its local host delivers that alarm directly.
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

function verify(key: string, elapsedMs: number) {
  assert.equal(trial.callbacks, 2);
  assert.ok(trial.rejectedAt > 0);
  assert.deepEqual(trial.requests.map(r => [r.key, r.attempt, r.status]), [[key, 1, 503], [key, 2, 200]]);
  assert.deepEqual([...trial.effects], [[key, 42]]);
  const requestGapMs = trial.requests[1].receivedMs - trial.requests[0].receivedMs;
  return { elapsedMs, requestGapMs, key, attempts: [1, 2], statuses: [503, 200], effects: trial.effects.size };
}
function stats(samples: ReturnType<typeof verify>[]) {
  const sorted = samples.map(s => s.elapsedMs).sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50Ms: at(.5), p95Ms: at(.95), samples };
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
    const store = await createPostgresTransitionStore(pool);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    await DBOS.launch();

    async function dbos(id: string) {
      const handle = await ready(id, () => DBOS.startWorkflow(approve, { workflowID: id })());
      const start = performance.now();
      await DBOS.send(id, input, topic, id);
      const result = await handle.getResult();
      const elapsedMs = performance.now() - start;
      assert.equal(result, 42);
      const status = await handle.getStatus();
      assert.equal(status?.status, "SUCCESS");
      assert.equal(status?.output, result);
      const history = (await DBOS.listWorkflowSteps(id))!;
      assert.deepEqual(history.filter(s => s.name === "DBOS.recv").map(s => s.output), [input]);
      const steps = history.filter(s => s.name === "effect");
      assert.equal(steps.length, 1);
      assert.ok(!steps[0].error);
      assert.equal(steps[0].output, result);
      return verify(id + ":" + steps[0].functionID, elapsedMs);
    }
    async function premier(id: string) {
      const wait = await worker.start(id, Approval.name, {});
      assert.equal(wait.phase, "waiting");
      assert.equal(wait.event, topic);
      const start = performance.now();
      const pending = await worker.deliverEvent(id, id, topic, input);
      const atMs = pending.alarmAtMs;
      assert.ok(pending.phase === "running" && atMs !== null && trial.rejectedAt > 0);
      assert.ok(atMs >= trial.rejectedAt + backoffMs);
      // A timer may resolve a little early. Recheck the same clock as the worker.
      let wakeMs = Date.now();
      while (wakeMs < atMs) {
        await delay(atMs - wakeMs);
        wakeMs = Date.now();
      }
      const done = await worker.alarm({ id, atMs, token: pending.version });
      const elapsedMs = performance.now() - start;
      assert.equal(done.phase, "completed");
      assert.equal(done.result, 42);
      assert.equal(done.alarmAtMs, null);
      assert.equal(done.count, pending.count);
      assert.deepEqual(await worker.inspect(id), done);
      const event = await store.event(id, id);
      assert.ok(event);
      assert.deepEqual(decode(event, "STORAGE_LOCAL"), input);
      const { rows } = await pool.query("SELECT step_key, result FROM _premier_transition_steps WHERE id=$1", [id]);
      assert.equal(rows.length, 1);
      assert.equal(decode(rows[0].result, "STORAGE_LOCAL"), done.result);
      return { ...verify(rows[0].step_key, elapsedMs), wakeLatenessMs: wakeMs - atMs };
    }

    const engines = { dbos, premier };
    const samples: Record<keyof typeof engines, ReturnType<typeof verify>[]> = { dbos: [], premier: [] };
    for (let i = -warmups; i < pairs; i++) {
      for (const engine of i % 2 ? ["premier", "dbos"] as const : ["dbos", "premier"] as const) {
        trial = fresh();
        try {
          const sample = await engines[engine](randomUUID());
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
      workload: "Warm approval to result. One loopback POST returns 503 before any effect, the retry increments once. DBOS first on even pairs.",
      retry: { maxAttempts, backoffMs, premier: "direct persisted alarm on deadline", dbos: "in-process retry timer" },
      results: { dbos: stats(samples.dbos), premier: stats(samples.premier) } };
  } finally {
    await DBOS.shutdown();
    if (!pool.ending) await pool.end();
  }
});
mkdirSync("target/benchmarks", { recursive: true });
const path = "target/benchmarks/pg-rejected" + (smoke ? "-smoke" : "") + ".json";
writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
for (const [engine, result] of Object.entries(report.results)) {
  console.log(engine, "approval through retry p50/p95 ms", result.p50Ms, result.p95Ms);
}
console.log("Verified", pairs, "pairs in", path);
