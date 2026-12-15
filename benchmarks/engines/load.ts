// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/load.ts [--smoke] [--grouped | --paced]
// Fixed bursts or scheduled arrivals. The two pools have equal limits. The DBOS
// listener, polling limiter and background jobs keep their normal behavior.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { premierProvenance } from "./premier-provenance.ts";
import pg from "pg";
import { decode } from "../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { createPostgresTransitionStore, createTransitionWorker } from "../../packages/runtime/src/transition-driver.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { withPostgres } from "./local-pg.ts";

const grouped = process.argv.includes("--grouped");
const paced = process.argv.includes("--paced");
assert.ok(!(paced && grouped), "--paced includes both Premier stores");
const limit = 32;
const provenance = premierProvenance();
if (!grouped && (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY)) throw Error("Run in a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const widths = [1, 32, 256];
const max = 10, timeoutMs = 30_000, payloadJsonBytes = 1024;
const topic = "approval";
const order = grouped ? ["ungrouped", "grouped"] as const : ["dbos", "premier"] as const;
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
  assert.ok(DBOS && approve);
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

// The two Premier lanes run without importing or launching the DBOS SDK.
const DBOS = grouped ? undefined : (await import("@dbos-inc/dbos-sdk")).DBOS;
const approve = DBOS?.registerWorkflow(async function approveBurst() {
  assert.ok(DBOS);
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

type Counter = { calls: number };

// Advance an absolute arrival schedule even if every earlier call is still
// queued. A late timer issues all overdue requests without resetting the clock.
function scheduled<T>(jobs: Receiver[], rate: number, start: number, send: (job: Receiver) => Promise<T>) {
  return new Promise<T[]>((resolve, reject) => {
    const pending: Promise<T>[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    function launch() {
      while (pending.length < jobs.length) {
        const left = pending.length * 1000 / rate - (performance.now() - start);
        if (left > 0) {
          timer = setTimeout(launch, Math.ceil(left));
          return;
        }
        const next = send(jobs[pending.length]);
        next.catch(error => { clearTimeout(timer); reject(error); });
        pending.push(next);
      }
      resolve(Promise.all(pending));
    }
    launch();
  });
}
async function measure(pool: pg.Pool, jobs: Receiver[], inputs: Input[], counter?: Counter, rate?: number) {
  assert.equal(calls.size, 0);
  const before = await wal(pool);
  const callsAtRelease = counter?.calls ?? 0;
  const cpu = process.cpuUsage();
  const release = performance.now();
  const send = async (job: Receiver) => {
    const start = performance.now();
    const { result, ackAt } = await job.deliver();
    const end = performance.now();
    return { result, offsetMs: start - release, latencyMs: end - start,
      ...(ackAt !== undefined && { ackMs: ackAt - start }) };
  };
  const results = rate ? await scheduled(jobs, rate, release, send) : await Promise.all(jobs.map(send));
  const usage = process.cpuUsage(cpu);
  const sqlCalls = counter && counter.calls - callsAtRelease;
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
    ...(sqlCalls !== undefined && { sqlCalls }),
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
  if (grouped) {
    for (const { sqlCalls } of bursts) {
      // One state read, one intent and one receipt per approval. A group can
      // cover at most 'limit' IDs per query. Never assume groups fill.
      const floor = 3 * (engine === "ungrouped" ? width : Math.ceil(width / limit));
      assert.ok(sqlCalls !== undefined && Number.isSafeInteger(sqlCalls) && sqlCalls >= floor && sqlCalls <= 3 * width);
    }
  }
  return {
    completed: requests.length, errors: 0, unfinished: 0,
    ...(grouped && { sqlCalls: stats(bursts.map(b => b.sqlCalls!)) }),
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

async function makeLane(pool: pg.Pool, batch: boolean) {
  const counter = { calls: 0 };
  const track = grouped || paced;
  const client = track ? {
    query(sql: string, values: unknown[]) {
      counter.calls++;
      return pool.query(sql, values);
    },
  } : pool;
  const store = batch
    ? await (await import("../../packages/runtime/src/postgres-group.ts")).createGroupedPostgresTransitionStore(client, { limit })
    : await createPostgresTransitionStore(client);
  const worker = createTransitionWorker({ store, workflows: [Approval] });
  // In the grouped comparison both lanes park and verify through the
  // ordinary store on their own pool. Only delivery changes.
  const control = track ? await createPostgresTransitionStore(pool, { initializeSchema: false }) : store;
  const observer = track ? createTransitionWorker({ store: control, workflows: [Approval] }) : worker;
  return { worker, observer, store: control, counter: track ? counter : undefined };
}

const report = await withPostgres(async (url, image) => {
  const config = { connectionString: url, max, connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs };
  const primary = new pg.Pool(config), baseline = new pg.Pool(config);
  const third = paced ? new pg.Pool(config) : undefined;
  DBOS?.setConfig({ name: "premier-burst", systemDatabaseUrl: url, systemDatabasePool: baseline,
    logLevel: "error", enableOTLP: false });
  try {
    const { rows: [db] } = await primary.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    const main = await makeLane(primary, grouped);
    const ungrouped = grouped ? await makeLane(baseline, false) : undefined;
    const combined = third && await makeLane(third, true);
    if (DBOS) await bounded("DBOS launch", DBOS.launch());
    async function park(engine: Engine, inputs: Input[]): Promise<Receiver[]> {
      const ids = inputs.map(() => randomUUID());
      if (engine === "dbos") {
        assert.ok(DBOS);
        const handles = await parkDbos(baseline, ids);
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
      const { worker, store, observer } = engine === "ungrouped" ? ungrouped! : engine === "grouped" && combined ? combined : main;
      return Promise.all(ids.map(async (id, i): Promise<Receiver> => {
        const wait = await observer.start(id, Approval.name, null);
        assert.equal(wait.phase, "waiting");
        assert.equal(wait.event, topic);
        return {
          async deliver() {
            const done = await worker.deliverEvent(id, id, topic, inputs[i]);
            return { result: done.result };
          },
          async verify(key) {
            const done = await observer.inspect(id);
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
    function approvals(width: number) {
      return Array.from({ length: width }, (_, i) => {
        const input = { amount: 1000 + i, note: "" };
        input.note = "a".repeat(payloadJsonBytes - Buffer.byteLength(JSON.stringify(input)));
        assert.equal(Buffer.byteLength(JSON.stringify(input)), payloadJsonBytes);
        return input;
      });
    }
    function environment() {
      return { date: new Date().toISOString(), smoke, verified: true, node: process.version, platform: process.platform,
        arch: process.arch, db, image, ...provenance, pg: version("pg"),
        bundleHash: Approval.bundleHash, compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
        payloadJsonBytes, timeoutMs, poolLimitPerEngine: max,
        verification: "Any error or unfinished request aborts the run. Verify persisted input, output, provider key and exactly one call per request.",
      };
    }
    if (paced) {
      const lanes = ["dbos", "premier", "grouped"] as const;
      const rows = [];
      for (const rate of [200, 600]) {
        const count = smoke ? 12 : 360, warmups = smoke ? 3 : 24;
        async function window(engine: typeof lanes[number], n: number) {
          calls.clear();
          const inputs = approvals(n);
          const lane = engine === "grouped" ? combined : engine === "premier" ? main : undefined;
          const pool = engine === "dbos" ? baseline : engine === "grouped" ? third! : primary;
          const before = performance.now();
          const jobs = await bounded(engine + " parking", park(engine, inputs));
          const parkMs = performance.now() - before;
          const { requests, sqlCalls, walBytes, nodeCpuMs } = await bounded(engine + " arrivals and verification",
            measure(pool, jobs, inputs, lane?.counter, rate));
          return { engine, parkMs, requests, sqlCalls, walBytes, nodeCpuMs };
        }
        for (const engine of lanes) await window(engine, warmups);
        const windows = [];
        // Each engine runs first, middle and last once at each offered rate.
        for (let i = 0; i < lanes.length; i++) {
          for (let j = 0; j < lanes.length; j++) windows.push(await window(lanes[(i + j) % lanes.length], count));
        }
        rows.push({ rate, count, warmups, windows });
        console.log("Verified", windows.length, "windows of", count, "approvals at", rate, "per second");
      }
      return { ...environment(), runId: randomUUID(), dbos: version("@dbos-inc/dbos-sdk"), groupLimit: limit,
        benchmarkSha256: createHash("sha256").update(readFileSync(import.meta.filename)).digest("hex"),
        workload: "Fixed arrival schedule with one local increment per approval at an active wait. Rotate three engines.",
        timing: "Offsets from window release. Schedule i at i * 1000 / rate ms. Include lateness and pool queueing.",
        delivery: "DBOS send to live handle result. Premier inline approval through completion. Separate equal pools.",
        diagnostics: "CPU and cluster WAL deltas include background work. Premier SQL counts cover only delivery.",
        rows };
    }
    const rows = [];
    for (const width of widths) {
      const pairs = smoke ? 1 : width === 1 ? 100 : 20;
      const warmups = smoke ? 0 : width === 1 ? 12 : 4;
      const inputs = approvals(width);
      const samples: Record<Engine, Burst[]> = { dbos: [], premier: [], grouped: [], ungrouped: [] };
      for (let i = -warmups; i < pairs; i++) {
        for (const engine of i % 2 ? [...order].reverse() : order) {
          calls.clear();
          const label = [engine, width, i].join("-");
          const jobs = await bounded(label + " parking", park(engine, inputs));
          const first = engine === order[0];
          const burst = await bounded(label + " delivery and verification",
            measure(first ? baseline : primary, jobs, inputs, first ? ungrouped?.counter : main.counter));
          if (i >= 0) samples[engine].push(burst);
        }
      }
      rows.push({ width, warmups, pairs, ...Object.fromEntries(order.map(engine =>
        [engine, summarize(samples[engine], width, engine)])) });
      console.log("Verified width", width, "with", pairs, "paired bursts");
    }
    return { ...environment(),
      ...(grouped ? { groupLimit: limit } : { dbos: version("@dbos-inc/dbos-sdk") }),
      workload: "Fixed bursts of warm approvals, one in-process increment each. Fresh IDs. " +
        (grouped ? "Even pairs ungrouped first, odd pairs grouped first." : "Even pairs DBOS first, odd pairs Premier first."),
      timing: "Caller invocation to completed result including pool queueing. Offset from common burst release. Makespan ends at last result.",
      delivery: grouped ? "Same compiled workflow and shared PostgreSQL schema, separate equal pools. Both park and verify ungrouped. Compare deliverEvent through completion with and without grouping."
        : "DBOS send plus live handle getResult, separate send ack. Premier preview deliverEvent through inline completion at an active wait.",
      diagnostics: "Node process CPU and cluster WAL insertion delta per burst include background work. Verification and parking excluded." +
        (grouped ? " SQL calls count store client.query invocations during delivery only." : ""),
      rows };
  } finally {
    if (DBOS) await bounded("DBOS shutdown", DBOS.shutdown());
    await bounded("Pool shutdown", Promise.all([primary, baseline, ...(third ? [third] : [])].filter(p => !p.ending).map(p => p.end())));
  }
});
mkdirSync("target/benchmarks", { recursive: true });
const output = "target/benchmarks/pg-load" + (paced ? "-paced" : grouped ? "-grouped" : "") + (smoke ? "-smoke" : "") + ".json";
// Keep raw, full-precision observations on one line per burst.
writeFileSync(output, JSON.stringify(report, null, 2).replace(
  /"requests": (\[[^\]]*\])/g, (_, data) => '"requests": ' + JSON.stringify(JSON.parse(data)),
) + "\n");
console.log("Wrote", output);
