// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/load.ts [--smoke]
// One fixed burst at a time. The two pools have equal limits. The DBOS
// listener, polling limiter and background jobs keep their normal behavior.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DBOS } from "@dbos-inc/dbos-sdk";
import pg from "pg";
import { decode } from "../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { createPostgresTransitionStore, createTransitionWorker } from "../../packages/runtime/src/transition-driver.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { withPostgres } from "./local-pg.ts";

if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Run in a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const widths = [1, 32, 256];
const max = 10, timeoutMs = 30_000, payloadJsonBytes = 1024;
const topic = "approval";
const order = ["dbos", "premier"] as const;
type Engine = typeof order[number];
type Input = { amount: number; note: string };
const version = (name: string): string => JSON.parse(readFileSync(new URL("./node_modules/" + name +
  "/package.json", import.meta.url), "utf8")).version;

async function bounded<T>(label: string, work: Promise<T>) {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(Error(label + " exceeded " + timeoutMs + "ms")), timeoutMs);
  try { return await Promise.race([work, deadline.promise]); }
  finally { clearTimeout(timer); }
}

// Concurrent equivalent of dbos-wait.ts. In SDK 5.7.0 the receive callback
// is registered before this query. Observe all empty reads and remove the
// instrumentation before the first send. Fail closed on a changed SDK query.
async function parkDbos(pool: pg.Pool, ids: string[]) {
  const pending = new Set(ids);
  const ready = Promise.withResolvers<void>();
  const query = pool.query;
  pool.query = function (...args: unknown[]) {
    const promise = Reflect.apply(query, pool, args);
    const [sql, params] = args;
    if (typeof sql === "string" && sql.startsWith('SELECT topic FROM "dbos".notifications ') &&
        Array.isArray(params) && params[0] === topic && pending.has(params[1])) {
      const id = params[1];
      promise.then(({ rows }: pg.QueryResult) => {
        if (!rows.length && pending.delete(id) && !pending.size) setImmediate(ready.resolve);
      }, ready.reject);
    }
    return promise;
  };
  try {
    const handles = Promise.all(ids.map(workflowID => DBOS.startWorkflow(approve, { workflowID })()));
    return (await Promise.all([handles, ready.promise]))[0];
  } finally { pool.query = query; }
}

// Amounts identify individual requests even if results arrive out of order.
// Check the observed key against the persisted receipt for that execution.
const keys = new Set<string>();
const calls = new Map<number, string>();
async function provider(key: string, amount: number, attempt = 1) {
  assert.ok(key && !key.includes("undefined"));
  assert.equal(attempt, 1);
  assert.ok(!keys.has(key) && !calls.has(amount), "Repeated provider call or key");
  keys.add(key);
  calls.set(amount, key);
  return amount + 1;
}

const approve = DBOS.registerWorkflow(async function approveBurst() {
  const event = await DBOS.recv<Input>(topic, { timeoutSeconds: 90 });
  assert.ok(event);
  return DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, event.amount),
    { name: "effect", retriesAllowed: false });
});
const { Approval } = await load(`
  export const Approval = premier.durable({name: "pg-burst"}, async (ctx) => {
    const event = await ctx.waitEvent("approval");
    return await ctx.step("effect", s => provider(s.idempotencyKey, event.amount, s.attempt));
  });
`, { provider });

interface Receiver {
  deliver(): Promise<{ result: unknown; ackAt?: number }>;
  verify(key: string): Promise<void>;
}

// The snapshot queries and receipt reads stay outside the timed interval.
// This WAL counter includes background activity throughout the fresh cluster.
async function wal(pool: pg.Pool) {
  const { rows } = await pool.query("SELECT pg_current_wal_insert_lsn() - '0/0'::pg_lsn AS bytes");
  return BigInt(rows[0].bytes);
}

async function measure(pool: pg.Pool, jobs: Receiver[], inputs: Input[]) {
  assert.equal(calls.size, 0);
  const before = await wal(pool);
  const cpu = process.cpuUsage();
  const release = performance.now();
  const results = await Promise.all(jobs.map(async job => {
    const start = performance.now();
    const { result, ackAt } = await job.deliver();
    const end = performance.now();
    return { result, offsetMs: start - release, latencyMs: end - start,
      ...(ackAt !== undefined && { ackMs: ackAt - start }) };
  }));
  const usage = process.cpuUsage(cpu);
  const walBytes = Number(await wal(pool) - before);
  const makespanMs = Math.max(...results.map(r => r.offsetMs + r.latencyMs));
  assert.equal(calls.size, jobs.length);
  await Promise.all(jobs.map(async (job, i) => {
    const { amount } = inputs[i];
    const { result, latencyMs, ackMs } = results[i];
    assert.equal(result, amount + 1);
    if (ackMs !== undefined) assert.ok(ackMs > 0 && ackMs <= latencyMs);
    const key = calls.get(amount);
    assert.ok(key);
    await job.verify(key);
  }));
  return {
    makespanMs, requestsPerSecond: jobs.length * 1000 / makespanMs,
    nodeCpuMs: (usage.user + usage.system) / 1000, walBytes,
    requests: results.map(({ result, ...timing }) => timing),
  };
}

type Burst = Awaited<ReturnType<typeof measure>>;
function stats(values: number[]) {
  assert.ok(values.length && values.every(value => Number.isFinite(value) && value >= 0));
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * sorted.length) - 1];
  return { p50: at(.50), p95: at(.95), p99: at(.99) };
}
function summarize(bursts: Burst[], width: number, engine: Engine) {
  const requests = bursts.flatMap(b => b.requests);
  assert.equal(requests.length, width * bursts.length);
  assert.ok(requests.every(r => (r.ackMs !== undefined) === (engine === "dbos")));
  return {
    completed: requests.length, errors: 0, unfinished: 0,
    latencyMs: stats(requests.map(r => r.latencyMs)),
    fromReleaseMs: stats(requests.map(r => r.offsetMs + r.latencyMs)),
    ...(engine === "dbos" && { sendAckMs: stats(requests.map(r => r.ackMs!)) }),
    makespanMs: stats(bursts.map(b => b.makespanMs)),
    requestsPerSecond: stats(bursts.map(b => b.requestsPerSecond)),
    aggregateRequestsPerSecond: requests.length * 1000 / bursts.reduce((sum, b) => sum + b.makespanMs, 0),
    nodeCpuMs: stats(bursts.map(b => b.nodeCpuMs)), walBytes: stats(bursts.map(b => b.walBytes)),
    bursts,
  };
}

const report = await withPostgres(async (url, image) => {
  const config = { connectionString: url, max, connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs };
  const pools = { dbos: new pg.Pool(config), premier: new pg.Pool(config) };
  DBOS.setConfig({ name: "premier-burst", systemDatabaseUrl: url, systemDatabasePool: pools.dbos,
    logLevel: "error", enableOTLP: false });
  try {
    const { rows: [db] } = await pools.premier.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    const store = await createPostgresTransitionStore(pools.premier);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    await bounded("DBOS launch", DBOS.launch());
    async function park(engine: Engine, inputs: Input[]): Promise<Receiver[]> {
      const ids = inputs.map(() => randomUUID());
      if (engine === "dbos") {
        const handles = await parkDbos(pools.dbos, ids);
        return ids.map((id, i) => ({
          async deliver() {
            await DBOS.send(id, inputs[i], topic, id);
            const ackAt = performance.now();
            return { result: await handles[i].getResult(), ackAt };
          },
          async verify(key) {
            const status = await handles[i].getStatus();
            assert.equal(status?.status, "SUCCESS");
            assert.equal(status.output, inputs[i].amount + 1);
            const steps = (await DBOS.listWorkflowSteps(id))!;
            assert.deepEqual(steps.filter(s => s.name === "DBOS.recv").map(s => s.output), [inputs[i]]);
            const effects = steps.filter(s => s.name === "effect");
            assert.equal(effects.length, 1);
            assert.equal(key, id + ":" + effects[0].functionID);
            assert.equal(effects[0].output, status.output);
          },
        }));
      }
      return Promise.all(ids.map(async (id, i): Promise<Receiver> => {
        const wait = await worker.start(id, Approval.name, null);
        assert.equal(wait.phase, "waiting");
        assert.equal(wait.event, topic);
        return {
          async deliver() {
            const done = await worker.deliverEvent(id, id, topic, inputs[i]);
            return { result: done.result };
          },
          async verify(key) {
            const done = await worker.inspect(id);
            assert.equal(done.phase, "completed");
            assert.equal(done.count, 2);
            assert.equal(done.result, inputs[i].amount + 1);
            assert.deepEqual(decode((await store.event(id, id))!, "STORAGE_LOCAL"), inputs[i]);
            const receipt = await store.step(id, key);
            assert.ok(receipt?.result);
            assert.equal(decode(receipt.result, "STORAGE_LOCAL"), done.result);
          },
        };
      }));
    }
    const rows = [];
    for (const width of widths) {
      const pairs = smoke ? 1 : width === 1 ? 100 : 20;
      const warmups = smoke ? 0 : width === 1 ? 12 : 4;
      const inputs = Array.from({ length: width }, (_, i) => {
        const input = { amount: 1000 + i, note: "" };
        input.note = "a".repeat(payloadJsonBytes - Buffer.byteLength(JSON.stringify(input)));
        assert.equal(Buffer.byteLength(JSON.stringify(input)), payloadJsonBytes);
        return input;
      });
      const samples: Record<Engine, Burst[]> = { dbos: [], premier: [] };
      for (let i = -warmups; i < pairs; i++) {
        for (const engine of i % 2 ? [...order].reverse() : order) {
          calls.clear();
          const label = [engine, width, i].join("-");
          const jobs = await bounded(label + " parking", park(engine, inputs));
          const burst = await bounded(label + " delivery and verification", measure(pools[engine], jobs, inputs));
          if (i >= 0) samples[engine].push(burst);
        }
      }
      rows.push({ width, warmups, pairs, premier: summarize(samples.premier, width, "premier"),
        dbos: summarize(samples.dbos, width, "dbos") });
      console.log("Verified width", width, "with", pairs, "paired bursts");
    }
    return { date: new Date().toISOString(), smoke, verified: true, node: process.version, platform: process.platform,
      arch: process.arch, db, image, dbos: version("@dbos-inc/dbos-sdk"), pg: version("pg"),
      bundleHash: Approval.bundleHash, compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
      payloadJsonBytes, timeoutMs, poolLimitPerEngine: max,
      workload: "Fixed bursts of warm approvals, one in-process increment each. Fresh IDs. Even pairs DBOS first, odd pairs Premier first.",
      timing: "Caller invocation to completed result including pool queueing. Offset from common burst release. Makespan ends at last result.",
      delivery: "DBOS send plus live handle getResult, separate send ack. Premier preview deliverEvent through inline completion at an active wait.",
      diagnostics: "Node process CPU and cluster WAL insertion delta per burst include background work. Verification and parking excluded.",
      verification: "Any error or unfinished request aborts the run. Verify persisted input, output, provider key and exactly one call per request.",
      rows };
  } finally {
    await bounded("DBOS shutdown", DBOS.shutdown());
    await bounded("Pool shutdown", Promise.all(Object.values(pools).filter(p => !p.ending).map(p => p.end())));
  }
});
mkdirSync("target/benchmarks", { recursive: true });
const output = "target/benchmarks/pg-load" + (smoke ? "-smoke" : "") + ".json";
// Keep raw, full-precision observations on one line per burst.
writeFileSync(output, JSON.stringify(report, null, 2).replace(
  /"requests": (\[[^\]]*\])/g, (_, data) => '"requests": ' + JSON.stringify(JSON.parse(data)),
) + "\n");
console.log("Wrote", output);
