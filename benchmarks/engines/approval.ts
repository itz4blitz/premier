// SPDX-License-Identifier: MIT OR Apache-2.0
// Run from repo root with node benchmarks/engines/approval.ts [--smoke] [--http-effect | --queued | --history].
// Time a warm SDK call through its completed response, never just the enqueue.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DBOS } from "@dbos-inc/dbos-sdk";
import pg from "pg";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { decode } from "../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { createPostgresTransitionStore, createTransitionWorker } from "../../packages/runtime/src/transition-driver.ts";
import { withPostgres } from "./local-pg.ts";
import { serveEffects } from "./http-effect.ts";
import { checkPriorSteps, historyApprovalSource, historyCases } from "./history.ts";

const smoke = process.argv.includes("--smoke");
const queued = process.argv.includes("--queued");
const withHistory = process.argv.includes("--history");
if (withHistory && (queued || process.argv.includes("--http-effect"))) throw Error("--history requires local effects and a single approval");
if (queued && process.argv.includes("--http-effect")) throw Error("Choose either --queued or --http-effect");
const pairs = smoke ? 2 : 100;
const warmups = smoke ? 0 : 12;
const topic = "approval";
const input = { amount: 41, note: "a".repeat(1000) };
const effects = new Map<string, number>();
await using http = process.argv.includes("--http-effect") ? await serveEffects(effects) : null;
let calls = 0;
async function provider(key: string, value: number) {
  assert.ok(key && !key.includes("undefined"));
  calls++;
  if (http) return http.invoke(key, value);
  if (!effects.has(key)) effects.set(key, value + 1);
  return effects.get(key)!;
}

// Keep the pre-approval workload identical. Both engines execute real steps
// sequentially, using the durable key provided by their respective SDK.
const approve = DBOS.registerWorkflow(withHistory ? async function approveHistory(priorSteps: number) {
  let n = 0;
  for (let i = 0; i < priorSteps; i++) {
    n = await DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n),
      { name: "effect", retriesAllowed: false });
  }
  const event = await DBOS.recv<typeof input>(topic, { timeoutSeconds: 60 });
  assert.ok(event);
  n += event.amount;
  return await DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n),
    { name: "effect", retriesAllowed: false });
} : async function approve(count: number) {
  if (queued) assert.equal(await DBOS.recv<boolean>("release", { timeoutSeconds: 60 }), true);
  const event = await DBOS.recv<typeof input>(topic, { timeoutSeconds: 60 });
  assert.ok(event);
  let n = event.amount;
  for (let i = 0; i < count; i++) {
    n = await DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n),
      { name: "effect", retriesAllowed: false });
  }
  return n;
});
const { Approval } = await load(withHistory ? historyApprovalSource : `
  export const Approval = premier.durable({name: "pg-approval"}, async (ctx, count) => {${queued ? '\n    await ctx.waitEvent("release");' : ""}
    const event = await ctx.waitEvent("approval");
    let n = event.amount;
    for (let i = 0; i < count; i++) {
      const value = await ctx.step("effect", s => provider(s.idempotencyKey, n));
      n = value;
    }
    return n;
  });
`, { provider });

// The open-source SDK keeps a warm receiver in PENDING. A returned handle
// alone is insufficient evidence of parking. Observe the empty queue check
// in DBOS 5.7.0 after listener registration, outside the measured interval.
// Fail if the SDK changes this query instead of timing a premature signal.
function observeWait(pool: pg.Pool) {
  let pending: (PromiseWithResolvers<void> & { id: string }) | undefined;
  const query = pool.query;
  pool.query = function (...args: unknown[]) {
    const promise = Reflect.apply(query, pool, args);
    const p = pending;
    if (p && typeof args[0] === "string" && args[0].startsWith("SELECT topic FROM") &&
        args[0].includes(".notifications") && Array.isArray(args[1]) && args[1].includes(p.id) &&
        (!queued || args[1][0] === "release")) {
      promise.then((result: pg.QueryResult) => {
        if (result.rows.length === 0) setImmediate(p.resolve);
      }, p.reject);
    }
    return promise;
  };
  return async <T>(id: string, start: () => Promise<T>) => {
    const latch = Promise.withResolvers<void>();
    pending = { id, ...latch };
    const timeout = setTimeout(() => latch.reject(Error("Missing DBOS receiver readiness observation")), 10000);
    try { return (await Promise.all([start(), latch.promise]))[0]; }
    finally { pending = undefined; clearTimeout(timeout); }
  };
}

function stats(samplesMs: number[]) {
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50Ms: at(0.5), p95Ms: at(0.95), samplesMs };
}
const ms = (start: number) => Number((performance.now() - start).toFixed(6));
const version = (pkg: string): string => JSON.parse(readFileSync(new URL("./node_modules/" + pkg + "/package.json", import.meta.url), "utf8")).version;
if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Run in a local DBOS environment");

const report = await withPostgres(async (url, image) => {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const queuePool = queued ? new pg.Pool({ connectionString: url, max: 1, options: "-c search_path=premier_inbox" }) : undefined;
  const ready = observeWait(pool);
  DBOS.setConfig({ name: "premier-comparison", systemDatabaseUrl: url, systemDatabasePool: pool,
    logLevel: "error", enableOTLP: false });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    const store = await createPostgresTransitionStore(pool);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    if (queuePool) {
      await pool.query("CREATE SCHEMA premier_inbox");
      assert.equal((await queuePool.query("SELECT current_schema() AS name")).rows[0].name, "premier_inbox");
    }
    const inbox = queuePool && (await import("../../examples/portable-inbox/inbox.ts")).createInbox({
      queue: await createPostgresTransitionStore(queuePool), executions: store, worker,
    });
    await DBOS.launch();
    const engine = {
      async dbos(id: string, count: number, priorSteps: number) {
        const handle = await ready(id, () => DBOS.startWorkflow(approve, { workflowID: id })(withHistory ? priorSteps : count));
        if (withHistory) checkPriorSteps(priorSteps, calls, effects);
        const start = performance.now();
        await DBOS.send(id, input, topic, id);
        const firstSend = queued ? ms(start) : undefined;
        if (queued) {
          await DBOS.send(id, input, topic, id);
          await DBOS.send(id, true, "release", id + "-release");
        }
        const result = await handle.getResult();
        const dt = ms(start);
        assert.equal(result, input.amount + priorSteps + count);
        const status = await handle.getStatus();
        assert.equal(status?.status, "SUCCESS");
        const history = (await DBOS.listWorkflowSteps(id))!;
        if (withHistory) {
          assert.equal(status?.output, result);
          assert.deepEqual(history.filter(s => s.name === "DBOS.recv").map(s => s.output), [input]);
        }
        if (queued) {
          assert.equal(status?.output, result);
          assert.deepEqual(history.filter(s => s.name === "DBOS.recv").map(s => s.output), [true, input]);
          // DBOS 5.7.0 keeps consumed rows and scopes the key to its destination.
          // Check all messages so a stranded duplicate also fails the trial.
          const { rows } = await pool.query(`SELECT topic, message_uuid, consumed FROM dbos.notifications
            WHERE destination_uuid=$1 ORDER BY topic`, [id]);
          assert.deepEqual(rows, [
            { topic, message_uuid: id + "::" + id, consumed: true },
            { topic: "release", message_uuid: id + "-release::" + id, consumed: true },
          ]);
        }
        const steps = history.filter(s => s.name === "effect");
        assert.equal(steps.length, priorSteps + count);
        for (const step of steps) {
          const key = id + ":" + step.functionID;
          assert.ok(!step.error && effects.has(key));
          assert.equal(step.output, effects.get(key));
        }
        return { dt, firstSend };
      },
      async premier(id: string, count: number, priorSteps: number) {
        const wait = await worker.start(id, Approval.name, withHistory ? priorSteps : count);
        assert.equal(wait.phase, "waiting");
        if (withHistory) {
          assert.equal(wait.event, topic);
          checkPriorSteps(priorSteps, calls, effects);
        }
        if (inbox) assert.equal(wait.event, "release");
        const start = performance.now();
        let firstSend: number | undefined;
        let deliveries: string[] | undefined;
        if (inbox) {
          const accepted = await inbox.send(id, id, topic, input);
          firstSend = ms(start);
          const duplicate = await inbox.send(id, id, topic, input);
          const release = await inbox.send(id, id + "-release", "release", true);
          deliveries = [accepted, duplicate, release, await inbox.pump(id), await inbox.pump(id)];
        }
        const done = inbox ? await worker.inspect(id) : await worker.deliverEvent(id, id, topic, input);
        const dt = ms(start);
        assert.equal(done.result, input.amount + priorSteps + count);
        assert.equal(done.phase, "completed");
        assert.deepEqual(await worker.inspect(id), done);
        const event = await store.event(id, id);
        assert.ok(event);
        if (withHistory) {
          assert.equal(done.count, priorSteps + 1 + count);
          assert.deepEqual(decode(event, "STORAGE_LOCAL"), input);
        }
        if (inbox) {
          assert.deepEqual(deliveries, ["accepted", "duplicate", "accepted", "delivered", "delivered"]);
          assert.equal(done.count, count + 2);
          assert.deepEqual(decode(event, "STORAGE_LOCAL"), input);
          const release = await store.event(id, id + "-release");
          assert.ok(release);
          assert.equal(decode(release, "STORAGE_LOCAL"), true);
          assert.equal(await inbox.pump(id), "empty");
        }
        for (const [key, expected] of effects) {
          const result = (await store.step(id, key))?.result;
          assert.ok(result);
          if (inbox || withHistory) assert.equal(decode(result, "STORAGE_LOCAL"), expected);
        }
        return { dt, firstSend };
      },
    };
    const rows = [];
    const cases = withHistory ? historyCases : [1, 3].map(count => ({ priorSteps: 0, count }));
    for (const { priorSteps, count } of cases) {
      const samples: Record<keyof typeof engine, number[]> = { dbos: [], premier: [] };
      const acknowledgments: Record<keyof typeof engine, number[]> = { dbos: [], premier: [] };
      for (let i = -warmups; i < pairs; i++) {
        for (const name of i % 2 ? ["premier", "dbos"] as const : ["dbos", "premier"] as const) {
          effects.clear();
          calls = 0;
          const { dt, firstSend } = await engine[name](randomUUID(), count, priorSteps);
          assert.equal(calls, priorSteps + count);
          http?.check(count);
          assert.equal(effects.size, priorSteps + count);
          if (i >= 0) {
            samples[name].push(dt);
            if (queued) {
              assert.ok(firstSend !== undefined && firstSend <= dt);
              acknowledgments[name].push(firstSend);
            }
          }
        }
      }
      rows.push({ ...(withHistory && { priorSteps }), count, dbos: stats(samples.dbos), premier: stats(samples.premier),
        ...(queued && { firstSendAck: { dbos: stats(acknowledgments.dbos), premier: stats(acknowledgments.premier) } }) });
    }
    return { date: new Date().toISOString(), node: process.version, db, image,
      dbos: version("@dbos-inc/dbos-sdk"), pg: version("pg"), bundleHash: Approval.bundleHash,
      compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
      workload: withHistory
        ? "Warm approval after priorSteps sequential increments, retaining a scalar total. One increment after approval. " +
          "Timing starts at approval and ends at the returned result. DBOS receiver stays live. One workflow, shared pool."
        : queued
        ? "Warm release wait, early approval sent twice with one ID, then release through completed result. " +
          "Premier uses a separate inbox pool and schema on the same database, two inline pumps and inspect. " +
          "First send acknowledgment and caller-visible completion share a start time and paired sample indices."
        : "Warm approval through completed result, local provider, one active workflow, shared pool",
      provider: http?.description ?? { transport: "in-process" },
      payloadJsonBytes: Buffer.byteLength(JSON.stringify(input)), warmups, pairs, rows };
  } finally {
    await queuePool?.end();
    await DBOS.shutdown();
    if (!pool.ending) await pool.end();
  }
});
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/pg-approval" + (http ? "-http-effect" : queued ? "-queued" : withHistory ? "-history" : "") +
  (smoke ? "-smoke" : "") + ".json", JSON.stringify(report, null, 2) + "\n");
for (const r of report.rows) console.log(withHistory ? r.priorSteps + " prior, " + r.count : r.count, "steps, p50/p95 ms", { dbos: [r.dbos.p50Ms, r.dbos.p95Ms], premier: [r.premier.p50Ms, r.premier.p95Ms] });
