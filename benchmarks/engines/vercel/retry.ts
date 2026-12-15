// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/vercel/retry.ts [--smoke]
// Both engines own the retry. A shared loopback service rejects request one
// before any effect. No execution ID or retry token is sent to the scheduler.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import pg from "pg";
import { decode } from "../../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";
import {
  createPostgresTransitionStore, createTransitionWorker, type TransitionAlarm, type TransitionSnapshot,
} from "../../../packages/runtime/src/transition-driver.ts";
import { startTransitionScheduler } from "../../../packages/runtime/src/transition-scheduler.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { withPostgres } from "../local-pg.ts";
import { premierProvenance } from "../premier-provenance.ts";
import { openWorkflowRetry } from "./retry-world.ts";

const smoke = process.argv.includes("--smoke");
const warmups = smoke ? 0 : 10, trials = smoke ? 2 : 100;
const backoffMs = 1000, intervalMs = 1000, maxAttempts = 2;
const input = { amount: 41, note: "a".repeat(1000) };
const provenance = premierProvenance();
const sha = (...files: string[]) => {
  const hash = createHash("sha256");
  for (const file of files) hash.update(readFileSync(file));
  return hash.digest("hex");
};
const version = (name: string): string =>
  JSON.parse(readFileSync(new URL("./node_modules/" + name + "/package.json", import.meta.url), "utf8")).version;

// The first read retains the original monotonic timing boundary. The wall
// sample can have happened anywhere before the second monotonic read.
function stamp() {
  const beforeMs = performance.now();
  const wallMs = Date.now();
  const afterMs = performance.now();
  return { beforeMs, wallMs, afterMs, widthMs: afterMs - beforeMs };
}
type Stamp = ReturnType<typeof stamp>;
function fresh() {
  return { id: randomUUID(), requests: [] as { key: string; attempt: number; status: number; arrival: Stamp }[],
    effects: new Map<string, number>(), rejected: undefined as Stamp | undefined };
}
let trial = fresh();
await using http = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/increment");
    const { key, attempt, amount } = JSON.parse((await buffer(req)).toString());
    assert.ok(typeof key === "string" && key.length && !key.includes("undefined"));
    assert.equal(amount, input.amount);
    const status = trial.requests.length ? 200 : 503;
    trial.requests.push({ key, attempt, status, arrival: stamp() });
    if (status === 503) return void res.writeHead(503).end();
    if (!trial.effects.has(key)) trial.effects.set(key, amount + 1);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(trial.effects.get(key)));
  } catch { res.writeHead(400).end(); }
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const address = http.address();
assert.ok(address && typeof address !== "string");
const endpoint = "http://127.0.0.1:" + address.port + "/increment";
async function increment(key: string, attempt: number, amount: number) {
  const response = await fetch(endpoint, {
    method: "POST", body: JSON.stringify({ key, attempt, amount }), headers: { "content-type": "application/json" },
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const body = await response.text();
  if (response.status === 503) {
    assert.equal(trial.effects.size, 0);
    trial.rejected = stamp();
    throw Error("Provider temporarily unavailable");
  }
  assert.equal(response.status, 200);
  return JSON.parse(body) as number;
}
const { Approval } = await load(`
  export const Approval = premier.durable({name: "pg-rejected"}, async ctx => {
    const event = await ctx.waitEvent("approval");
    return await ctx.step("effect", {
      run: s => increment(s.idempotencyKey, s.attempt, event.amount),
      retry: { maxAttempts: ${maxAttempts}, backoffMs: ${backoffMs} },
    });
  });
`, { increment });

process.env.WORKFLOW_TARGET_WORLD = "@workflow/world-postgres";

const report = await withPostgres(async (url, image) => {
  execFileSync(process.execPath, [join(import.meta.dirname, "node_modules/@workflow/world-postgres/bin/setup.js")], {
    cwd: import.meta.dirname, env: { ...process.env, WORKFLOW_POSTGRES_URL: url }, windowsHide: true,
  });
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    const store = await createPostgresTransitionStore(pool);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    const workflow = await openWorkflowRetry(pool, increment, backoffMs);
    type Completion = { wake: TransitionAlarm; state: TransitionSnapshot };
    let active: PromiseWithResolvers<Completion> | undefined;
    const errors: unknown[] = [];
    const scheduler = startTransitionScheduler({
      worker, intervalMs,
      onResult(wake, state) {
        if (!active) errors.push(Error("Unexpected Premier alarm"));
        active?.resolve({ wake, state });
      },
      onError(error) { errors.push(error); active?.reject(error); },
    });

    async function run(engine: "premier" | "workflow") {
      trial = fresh();
      const { id } = trial;
      let runId: string, retryAtMs: number, result: number, receiptKey: string;
      const premier = engine === "premier";
      if (premier) {
        const wait = await worker.start(id, Approval.name, {});
        assert.equal(wait.phase, "waiting");
        active = Promise.withResolvers<Completion>();
      } else await workflow.park(id);
      const start = performance.now();
      let completion: Completion | undefined;
      let pending: TransitionSnapshot | undefined;
      if (premier) {
        pending = await worker.deliverEvent(id, id, "approval", input);
        scheduler.notify(pending);
        completion = await active!.promise;
        result = completion.state.result as number;
      } else result = await workflow.deliver(id, input);
      const completed = stamp();
      const elapsedMs = completed.beforeMs - start;
      active = undefined;
      assert.equal(result, 42);
      const { requests, effects, rejected } = trial;
      assert.ok(rejected);
      const rejectedMs = rejected.wallMs;
      const { key } = requests[0];
      assert.deepEqual(requests.map(r => [r.key, r.attempt, r.status]), [[key, 1, 503], [key, 2, 200]]);
      assert.deepEqual([...effects], [[key, 42]]);
      if (premier) {
        assert.equal(pending!.phase, "running");
        assert.equal(pending!.version, 3);
        assert.deepEqual(completion!.wake, { id, token: pending!.version, atMs: pending!.alarmAtMs });
        assert.equal(completion!.state.phase, "completed");
        assert.equal(completion!.state.alarmAtMs, null);
        assert.deepEqual(await worker.inspect(id), completion!.state);
        assert.deepEqual(decode((await store.event(id, id))!, "STORAGE_LOCAL"), input);
        const step = await store.step(id, key);
        assert.equal(decode(step!.result!, "STORAGE_LOCAL"), result);
        receiptKey = step!.key;
        runId = id;
        retryAtMs = completion!.wake.atMs;
      } else {
        ({ runId, retryAtMs, receiptKey } = await workflow.verify(id, key));
      }
      assert.equal(receiptKey, key);
      assert.ok(rejectedMs > 0 && retryAtMs >= rejectedMs + backoffMs);
      const first = requests[0].arrival, second = requests[1].arrival;
      assert.ok(second.wallMs >= retryAtMs, "Early retry");
      return { id, runId, key, retryKey: requests[1].key, receiptKey, result, effects: effects.size,
        attempts: requests.map(r => r.attempt), statuses: requests.map(r => r.status), elapsedMs,
        requestGapMs: second.beforeMs - first.beforeMs, rejectedMs, retryAtMs,
        secondMs: second.wallMs, completedMs: completed.wallMs,
        clocks: { startMs: start, first, rejected, second, completed } };
    }
    async function bounded(engine: "premier" | "workflow") {
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => timeout.reject(Error(engine + " trial timed out")), 30_000);
      try { return await Promise.race([run(engine), timeout.promise]); }
      catch (error) {
        console.error("Aborted", engine, "after HTTP statuses", trial.requests.map(r => r.status));
        const history = await pool.query("SELECT type, created_at FROM workflow.workflow_events ORDER BY created_at DESC LIMIT 12");
        console.error(history.rows);
        throw error;
      }
      finally { clearTimeout(timer); }
    }
    try {
      const pairs = [];
      for (let i = -warmups; i < trials; i++) {
        if (i % 10 === 0) console.log("Starting pair", i);
        const first = i % 2 ? "premier" : "workflow";
        const a = await bounded(first), b = await bounded(i % 2 ? "workflow" : "premier");
        if (i >= 0) pairs.push({ first, workflow: i % 2 ? b : a, premier: i % 2 ? a : b });
      }
      assert.deepEqual(errors, []);
      return { date: new Date().toISOString(), runId: randomUUID(), node: process.version, platform: process.platform,
        arch: process.arch, ...provenance, db, image, workflow: version("workflow"), core: version("@workflow/core"),
        world: version("@workflow/world-postgres"), builder: version("@workflow/builders"), pg: version("pg"),
        workflowId: workflow.workflowId, bundleHash: Approval.bundleHash, compilerSha256: sha(resolveCompilerBinary()),
        workflowSha256: sha(join(import.meta.dirname, "retry-workflow.ts")),
        benchmarkSha256: sha(import.meta.filename, join(import.meta.dirname, "retry-world.ts"), join(import.meta.dirname, "build.ts")),
        clockFormat: "bracketed-v1", smoke, warmups, trials, backoffMs, intervalMs, maxAttempts, queueConcurrency: 2,
        payloadJsonBytes: Buffer.byteLength(JSON.stringify(input)), pairs };
    } finally {
      await scheduler.stop();
      await workflow.close();
    }
  } finally { if (!pool.ending) await pool.end(); }
});
mkdirSync("target/benchmarks", { recursive: true });
const output = "target/benchmarks/vercel-retry" + (smoke ? "-smoke" : "") + ".json";
writeFileSync(output, JSON.stringify(report) + "\n");
console.log(trials, "HTTP retry pairs verified in", output);
