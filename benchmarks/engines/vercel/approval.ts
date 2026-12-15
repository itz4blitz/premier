// SPDX-License-Identifier: MIT OR Apache-2.0
// Run from the checkout root with node benchmarks/engines/vercel/approval.ts [--smoke] [--in-process] [--phases] [--http-effect] [--history].
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { createWorld } from "@workflow/world-postgres";
import { setWorld } from "workflow/runtime";
import { start, resumeHook, getHookByToken } from "workflow/api";
import pg from "pg";
import { withPostgres } from "../local-pg.ts";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";
import { createPostgresTransitionStore, createTransitionWorker } from "../../../packages/runtime/src/transition-driver.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { build } from "./build.ts";
import { serveEffects } from "../http-effect.ts";
import { activeTime, checkPriorSteps, historyApprovalSource, historyCases, historyTiming } from "../history.ts";
import { premierProvenance } from "../premier-provenance.ts";

const provenance = premierProvenance();
const smoke = process.argv.includes("--smoke");
const direct = process.argv.includes("--in-process");
const phases = process.argv.includes("--phases");
const withHistory = process.argv.includes("--history");
// A second slot lets Postgres World offer live subscriptions while another
// delivery holds the first slot. Each engine still runs one workflow at a time.
const queueConcurrency = direct ? 2 : 1;
const pairs = smoke ? 1 : 100;
const warmups = smoke ? 0 : 12;
const input = { amount: 41, note: "a".repeat(1000) };
const effects = new Map<string, number>();
await using http = process.argv.includes("--http-effect") ? await serveEffects(effects) : null;
let calls = 0;
async function provider(key: string, n: number, attempt: number) {
  assert.ok(key);
  assert.equal(attempt, 1);
  calls++;
  if (http) return http.invoke(key, n);
  if (!effects.has(key)) effects.set(key, n + 1);
  return effects.get(key)!;
}
Object.assign(globalThis, { approvalProvider: provider });
const { Approval } = await load(withHistory ? historyApprovalSource : `
  export const Approval = premier.durable({name: "pg-approval"}, async (ctx, count) => {
    const event = await ctx.waitEvent("approval");
    let n = event.amount;
    for (let i = 0; i < count; i++) {
      const value = await ctx.step("effect", s => provider(s.idempotencyKey, n, s.attempt));
      n = value;
    }
    return n;
  });
`, { provider });

function stats(samplesMs: number[]) {
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50Ms: at(0.5), p95Ms: at(0.95), samplesMs };
}
const version = (pkg: string): string => JSON.parse(readFileSync(new URL("./node_modules/" + pkg + "/package.json", import.meta.url), "utf8")).version;
const elapsed = (since: number, until = performance.now()) => Number((until - since).toFixed(6));
function observeRun(id: string) {
  return { id, first: Promise.withResolvers<number>(), completed: Promise.withResolvers<number>() };
}
// Keep the original promise in the SDK's path. A failed write cannot serve
// as the observation, even if a retry eventually succeeds.
function observeSuccess(write: Promise<unknown>, mark: PromiseWithResolvers<number>) {
  void write.then(() => mark.resolve(performance.now()), () => {});
}
async function bounded<T>(promise: Promise<T>) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Timed out waiting for Workflow")), 20_000);
  try { return await Promise.race([promise, timeout.promise]); }
  finally { clearTimeout(timer); }
}

process.env.WORKFLOW_TARGET_WORLD = "@workflow/world-postgres";
const bundles = await build(withHistory ? "approveHistory" : "approve");
const report = await withPostgres(async (url, image) => {
  execFileSync(process.execPath, [join(import.meta.dirname, "node_modules/@workflow/world-postgres/bin/setup.js")], {
    cwd: import.meta.dirname, env: { ...process.env, WORKFLOW_POSTGRES_URL: url }, windowsHide: true,
  });
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const world = createWorld({ pool, queueConcurrency, applicationManagedShutdown: true });
  let latch: PromiseWithResolvers<void> | undefined;
  let token: string | undefined;
  let registered: PromiseWithResolvers<void> | undefined;
  let workflowRun: (ReturnType<typeof observeRun> & { enqueue: PromiseWithResolvers<number> }) | undefined;
  let premierRun: ReturnType<typeof observeRun> | undefined;
  if (direct || phases || withHistory) {
    // A live handler can keep its slot for five seconds AFTER registration.
    // Observe the committed hook write and confirm it via getHookByToken
    // without forcing that live subscription to expire before the approval.
    world.events.create = new Proxy(world.events.create, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        const event = args[1];
        if ((direct || withHistory) && latch && event?.eventType === "hook_created" && event.eventData.token === token) {
          const ready = latch;
          result.then(() => {
            if (direct) ready.resolve();
            else registered = ready;
          }, ready.reject);
        }
        if (workflowRun && args[0] === workflowRun.id) {
          if (event?.eventType === "hook_received") observeSuccess(result, workflowRun.first);
          if (event?.eventType === "run_completed") observeSuccess(result, workflowRun.completed);
        }
        return result;
      },
    });
  }
  if (phases) {
    // Match the hook wake, excluding startup and any later orchestrator jobs.
    world.queue = new Proxy(world.queue, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        const message = args[1];
        if (workflowRun && message?.runId === workflowRun.id && message.hookResumeTiming) {
          observeSuccess(result, workflowRun.enqueue);
        }
        return result;
      },
    });
  }
  setWorld(world);
  const { POST } = await import(bundles.flow);
  if (direct) world.registerHandler("__wkf_workflow_", async req => {
    const registration = latch;
    try {
      const response: Response = await POST(req);
      assert.ok(response.ok, "Workflow handler " + response.status);
      return response;
    } catch (e) {
      registration?.reject(e);
      throw e;
    }
  });
  let httpRequests = 0;
  const server = createServer(async (req, res) => {
    httpRequests++;
    const registration = latch;
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/.well-known/workflow/v1/flow");
      const response: Response = await POST(new Request(process.env.WORKFLOW_LOCAL_BASE_URL! + req.url, {
        method: "POST", headers: req.headers as Record<string, string>, body: new Uint8Array(await buffer(req)),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
      assert.ok(response.ok, "Workflow HTTP " + response.status);
      // Earlier HTTP deliveries can finish pre-approval steps. Wait for
      // the successful response from the delivery that registered the hook.
      if (!withHistory || registration === registered) registration?.resolve();
    } catch (e) {
      if (!res.headersSent) res.writeHead(500).end();
      registration?.reject(e);
      console.error(e);
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    process.env.PORT = String(addr.port);
    process.env.WORKFLOW_LOCAL_BASE_URL = "http://127.0.0.1:" + addr.port;
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    const store = await createPostgresTransitionStore(pool);
    if (phases) {
      const commit = store.commit.bind(store);
      store.commit = change => {
        const result = commit(change);
        if (premierRun && change.id === premierRun.id) {
          if (change.eventId === premierRun.id && change.intent) observeSuccess(result, premierRun.first);
          if (change.receipt && !change.intent && change.alarmAtMs === null) observeSuccess(result, premierRun.completed);
        }
        return result;
      };
    }
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    await world.start();
    const engine = {
      async vercel(id: string, count: number, priorSteps: number) {
        token = id;
        latch = Promise.withResolvers<void>();
        const launch = withHistory ? performance.now() : 0;
        const [run] = await bounded(Promise.all([
          start({ workflowId: bundles.workflowId }, [id, withHistory ? priorSteps : count]), latch.promise,
        ]));
        const toWait = withHistory ? elapsed(launch) : 0;
        latch = undefined;
        token = undefined;
        assert.equal((await getHookByToken(id)).runId, run.runId);
        if (withHistory) checkPriorSteps(priorSteps, calls, effects);
        if (phases) workflowRun = { ...observeRun(run.runId), enqueue: Promise.withResolvers<number>() };
        const since = performance.now();
        await resumeHook(id, input);
        const acknowledged = phases ? performance.now() : undefined;
        const result = await bounded(run.returnValue);
        const dt = elapsed(since);
        assert.equal(result, priorSteps + input.amount + count);
        assert.equal(await run.status, "completed");
        const events = await pool.query("SELECT id FROM workflow.workflow_events WHERE run_id=$1 AND type='hook_received'", [run.runId]);
        assert.equal(events.rowCount, 1);
        const { rows } = await pool.query("SELECT step_id, status, attempt FROM workflow.workflow_steps WHERE run_id = $1", [run.runId]);
        assert.equal(rows.length, priorSteps + count);
        for (const row of rows) {
          assert.equal(row.status, "completed");
          assert.equal(row.attempt, 1);
          assert.ok(effects.has(row.step_id));
        }
        return { dt, since, toWait, acknowledged };
      },
      async premier(id: string, count: number, priorSteps: number) {
        const launch = withHistory ? performance.now() : 0;
        const wait = await worker.start(id, Approval.name, withHistory ? priorSteps : count);
        const toWait = withHistory ? elapsed(launch) : 0;
        assert.equal(wait.phase, "waiting");
        assert.equal(wait.event, "approval");
        if (withHistory) checkPriorSteps(priorSteps, calls, effects);
        if (phases) premierRun = observeRun(id);
        const since = performance.now();
        const done = await worker.deliverEvent(id, id, "approval", input);
        const dt = elapsed(since);
        assert.equal(done.result, priorSteps + input.amount + count);
        assert.equal(done.phase, "completed");
        assert.deepEqual(await worker.inspect(id), done);
        assert.ok(await store.event(id, id));
        for (const key of effects.keys()) assert.ok((await store.step(id, key))?.result);
        return { dt, since, toWait, acknowledged: undefined };
      },
    };
    const rows = [];
    const cases = withHistory ? historyCases : [1, 3].map(count => ({ priorSteps: 0, count }));
    for (const { priorSteps, count } of cases) {
      const samples: Record<keyof typeof engine, number[]> = { vercel: [], premier: [] };
      const readyTimes: Record<keyof typeof engine, number[]> = { vercel: [], premier: [] };
      const observed = { hookReceived: [] as number[], enqueue: [] as number[], resumeHook: [] as number[],
        runCompleted: [] as number[], eventAndIntent: [] as number[], finalReceipt: [] as number[] };
      for (let i = -warmups; i < pairs; i++) {
        for (const name of i % 2 ? ["premier", "vercel"] as const : ["vercel", "premier"] as const) {
          effects.clear();
          calls = 0;
          const { dt, since, toWait, acknowledged } = await engine[name](randomUUID(), count, priorSteps);
          if (withHistory && i >= 0) readyTimes[name].push(toWait);
          assert.equal(calls, priorSteps + count);
          http?.check(priorSteps + count);
          assert.equal(effects.size, priorSteps + count);
          if (withHistory) assert.equal([...effects.values()].at(-1), priorSteps + input.amount + count);
          if (i >= 0) samples[name].push(dt);
          // Await observers only after the caller has its result. Notifications
          // and write acknowledgments can arrive on different connections.
          if (phases && name === "vercel") {
            assert.ok(workflowRun && acknowledged !== undefined);
            const { first, enqueue, completed } = workflowRun;
            const [event, queued, terminal] = await bounded(Promise.all([first.promise, enqueue.promise, completed.promise]));
            if (i >= 0) {
              observed.hookReceived.push(elapsed(since, event));
              observed.enqueue.push(elapsed(since, queued));
              observed.resumeHook.push(elapsed(since, acknowledged));
              observed.runCompleted.push(elapsed(since, terminal));
            }
            workflowRun = undefined;
          } else if (phases) {
            assert.ok(premierRun);
            const { first, completed } = premierRun;
            const [event, terminal] = await bounded(Promise.all([first.promise, completed.promise]));
            if (i >= 0) {
              observed.eventAndIntent.push(elapsed(since, event));
              observed.finalReceipt.push(elapsed(since, terminal));
            }
            premierRun = undefined;
          }
        }
      }
      rows.push({ ...(withHistory && {
        priorSteps,
        toWait: { vercel: stats(readyTimes.vercel), premier: stats(readyTimes.premier) },
        active: {
          vercel: stats(activeTime(readyTimes.vercel, samples.vercel)),
          premier: stats(activeTime(readyTimes.premier, samples.premier)),
        },
      }), count, vercel: stats(samples.vercel), premier: stats(samples.premier),
        ...(phases && { phases: {
          vercel: { hookReceivedCommit: stats(observed.hookReceived), hookWakeEnqueued: stats(observed.enqueue),
            resumeHookReturned: stats(observed.resumeHook), completionCommit: stats(observed.runCompleted) },
          premier: { eventAndIntentCommit: stats(observed.eventAndIntent), completionCommit: stats(observed.finalReceipt) },
        } }) });
    }
    if (direct) assert.equal(httpRequests, 0, "in-process queue delivery fell back to HTTP");
    else assert.ok(httpRequests > 0);
    return { date: new Date().toISOString(), node: process.version, db, image, ...provenance,
      core: version("@workflow/core"), world: version("@workflow/world-postgres"), builder: version("@workflow/builders"),
      workflow: version("workflow"), pg: version("pg"), bundleHash: Approval.bundleHash, workflowId: bundles.workflowId,
      workflowSha256: createHash("sha256").update(readFileSync(join(import.meta.dirname, "workflow.ts"))).digest("hex"),
      compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
      workload: "Warm SDK approval to returned result, shared pool. Workflow uses Graphile Worker and " +
        (direct ? "an in-process handler" : "loopback HTTP") + ". Premier runs inline." +
        (withHistory ? " Both engines complete priorSteps increments from zero and park at approval. " +
          "After approval, both add the amount to the running total and perform one increment." : ""),
      ...(phases && {
        phaseTiming: "Cumulative ms from approval submission. The same samplesMs index identifies a pair across all " +
          "series within a row. Top-level vercel and premier times end at the caller-visible result. Commit and queue " +
          "times mark successful storage or queue promise resolution in Node. Premier resumes inline without a queue. " +
          "Completion is the run_completed write or the final receipt and completed state in the same commit.",
      }),
      ...(withHistory && { historyTiming }),
      provider: http?.description ?? { transport: "in-process" },
      queueConcurrency, payloadJsonBytes: Buffer.byteLength(JSON.stringify(input)), warmups, pairs, rows };
  } finally {
    await world.close?.();
    server.close();
    if (!pool.ending) await pool.end();
  }
});
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/vercel-approval" + (direct ? "-direct" : "") + (withHistory ? "-history" : "") + (phases ? "-phases" : "") +
  (http ? "-http-effect" : "") + (smoke ? "-smoke" : "") + ".json", JSON.stringify(report, null, 2) + "\n");
for (const r of report.rows) console.log(withHistory ? `${r.priorSteps} prior, ${r.count}` : r.count,
  "steps, p50/p95 ms", { vercel: [r.vercel.p50Ms, r.vercel.p95Ms], premier: [r.premier.p50Ms, r.premier.p95Ms] });
