// SPDX-License-Identifier: MIT OR Apache-2.0
// Run from repo root with node benchmarks/engines/approval.ts [--smoke].
// Time a warm SDK call through its completed response, never just the enqueue.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DBOS } from "@dbos-inc/dbos-sdk";
import pg from "pg";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { createPostgresTransitionStore, createTransitionWorker } from "../../packages/runtime/src/transition-driver.ts";
import { withPostgres } from "./local-pg.ts";

const smoke = process.argv.includes("--smoke");
const pairs = smoke ? 2 : 100;
const warmups = smoke ? 0 : 12;
const topic = "approval";
const input = { amount: 41, note: "a".repeat(1000) };
const effects = new Map<string, number>();
let calls = 0;
async function provider(key: string, value: number) {
  assert.ok(key && !key.includes("undefined"));
  calls++;
  if (!effects.has(key)) effects.set(key, value + 1);
  return effects.get(key)!;
}

// Keep the pre-approval workload identical. Both engines execute real steps
// sequentially, using the durable key provided by their respective SDK.
const approve = DBOS.registerWorkflow(async function approve(count: number) {
  const event = await DBOS.recv<typeof input>(topic, { timeoutSeconds: 60 });
  assert.ok(event);
  let n = event.amount;
  for (let i = 0; i < count; i++) {
    n = await DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n),
      { name: "effect", retriesAllowed: false });
  }
  return n;
});
const { Approval } = await load(`
  export const Approval = premier.durable({name: "pg-approval"}, async (ctx, count) => {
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
        args[0].includes(".notifications") && Array.isArray(args[1]) && args[1].includes(p.id)) {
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
    await DBOS.launch();
    const engine = {
      async dbos(id: string, count: number) {
        const handle = await ready(id, () => DBOS.startWorkflow(approve, { workflowID: id })(count));
        const start = performance.now();
        await DBOS.send(id, input, topic, id);
        const result = await handle.getResult();
        const dt = ms(start);
        assert.equal(result, input.amount + count);
        assert.equal((await handle.getStatus())?.status, "SUCCESS");
        const steps = (await DBOS.listWorkflowSteps(id))!.filter(s => s.name === "effect");
        assert.equal(steps.length, count);
        for (const step of steps) {
          const key = id + ":" + step.functionID;
          assert.ok(!step.error && effects.has(key));
          assert.equal(step.output, effects.get(key));
        }
        return dt;
      },
      async premier(id: string, count: number) {
        const wait = await worker.start(id, Approval.name, count);
        assert.equal(wait.phase, "waiting");
        const start = performance.now();
        const done = await worker.deliverEvent(id, id, topic, input);
        const dt = ms(start);
        assert.equal(done.result, input.amount + count);
        assert.equal(done.phase, "completed");
        assert.deepEqual(await worker.inspect(id), done);
        assert.ok(await store.event(id, id));
        for (const key of effects.keys()) assert.ok((await store.step(id, key))?.result);
        return dt;
      },
    };
    const rows = [];
    for (const count of [1, 3]) {
      const samples: Record<keyof typeof engine, number[]> = { dbos: [], premier: [] };
      for (let i = -warmups; i < pairs; i++) {
        for (const name of i % 2 ? ["premier", "dbos"] as const : ["dbos", "premier"] as const) {
          effects.clear();
          calls = 0;
          const elapsed = await engine[name](randomUUID(), count);
          assert.equal(calls, count);
          assert.equal(effects.size, count);
          if (i >= 0) samples[name].push(elapsed);
        }
      }
      rows.push({ count, dbos: stats(samples.dbos), premier: stats(samples.premier) });
    }
    return { date: new Date().toISOString(), node: process.version, db, image,
      dbos: version("@dbos-inc/dbos-sdk"), pg: version("pg"), bundleHash: Approval.bundleHash,
      compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
      workload: "Warm approval through completed result, local provider, one active workflow, shared pool",
      payloadJsonBytes: Buffer.byteLength(JSON.stringify(input)), warmups, pairs, rows };
  } finally {
    await DBOS.shutdown();
    if (!pool.ending) await pool.end();
  }
});
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/pg-approval" + (smoke ? "-smoke" : "") + ".json", JSON.stringify(report, null, 2) + "\n");
for (const r of report.rows) console.log(r.count, "steps, p50/p95 ms", { dbos: [r.dbos.p50Ms, r.dbos.p95Ms], premier: [r.premier.p50Ms, r.premier.p95Ms] });
