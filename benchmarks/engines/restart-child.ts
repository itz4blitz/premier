// SPDX-License-Identifier: MIT OR Apache-2.0
// Child of restart.ts. Each process either parks a workflow or resumes it.
import assert from "node:assert/strict";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { observeWait } from "./dbos-wait.ts";
import { checkPriorSteps } from "./history.ts";

export interface Job {
  engine: "premier" | "dbos";
  url: string;
  modulePath: string;
  id: string;
  priorSteps: number;
  resume: boolean;
  fastQueue: boolean;
}

if (!process.send || process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Use the local restart runner");
const [job] = await once(process, "message") as [Job];
const { engine, url, modulePath, id, priorSteps, resume } = job;
assert.equal(new URL(url).hostname, "127.0.0.1");
const pool = new pg.Pool({ connectionString: url, max: 10 });
const input = { amount: 41, note: "a".repeat(1000) };
const effects = new Map<string, number>();
let calls = 0;
async function provider(key: string, n: number, attempt = 1) {
  assert.ok(key && !key.includes("undefined"));
  assert.equal(attempt, 1);
  assert.ok(!effects.has(key), "Repeated provider key");
  calls++;
  effects.set(key, n + 1);
  return n + 1;
}

// Tell the parent only when the receiver has reached its wait. The first
// process is forcibly terminated here without running shutdown handlers.
async function atWait() {
  checkPriorSteps(resume ? 0 : priorSteps, calls, effects);
  const approval = once(process, "message");
  process.send!({ kind: "ready", keys: [...effects.keys()] });
  const [command] = await approval;
  assert.ok(resume && command === "approve");
  return performance.now();
}

async function returned(start: number, result: unknown): Promise<string[]> {
  const approvalMs = performance.now() - start;
  const verification = once(process, "message");
  process.send!({ kind: "result", result, approvalMs });
  assert.equal(result, priorSteps + input.amount + 1);
  assert.equal(calls, 1);
  assert.equal([...effects.values()][0], result);
  // The replacement receives no history from the parent during measurement.
  const [keys] = await verification;
  assert.ok(Array.isArray(keys) && keys.length === priorSteps);
  assert.ok(keys.every(k => !effects.has(k)), "Provider key repeated across restart");
  return keys;
}

if (engine === "dbos") {
  const { DBOS } = await import("@dbos-inc/dbos-sdk");
  const ready = observeWait(pool);
  const approve = DBOS.registerWorkflow(async function approveHistory(depth: number) {
    let n = 0;
    for (let i = 0; i < depth; i++) {
      n = await DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n), { name: "effect", retriesAllowed: false });
    }
    const event = await DBOS.recv<typeof input>("approval", { timeoutSeconds: 60 });
    assert.ok(event);
    n += event.amount;
    return DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n), { name: "effect", retriesAllowed: false });
  });
  DBOS.setConfig({ name: "premier-restart", executorID: "restart-test", systemDatabaseUrl: url,
    systemDatabasePool: pool, logLevel: "error", enableOTLP: false });
  // Launch starts DBOS recovery. Subscribe before it can re-enter recv.
  await ready(id, async () => {
    await DBOS.launch();
    if (!resume) {
      // Recovery retains a workflow's named queue. Let launch discover it
      // from PostgreSQL on the replacement, without rewriting its settings.
      const queue = job.fastQueue ? await DBOS.registerQueue("approval", { minPollingIntervalMs: 10 }) : undefined;
      await DBOS.startWorkflow(approve, { workflowID: id, queueName: queue?.name })(priorSteps);
    }
  });
  const handle = DBOS.retrieveWorkflow<number>(id);
  const start = await atWait();
  await DBOS.send(id, input, "approval", id);
  const result = await handle.getResult({ pollingIntervalMs: 1 });
  const priorKeys = await returned(start, result);
  const status = await handle.getStatus();
  assert.equal(status?.status, "SUCCESS");
  if (job.fastQueue) assert.equal(status?.queueName, "approval");
  assert.equal(status?.output, result);
  const history = (await DBOS.listWorkflowSteps(id))!;
  assert.deepEqual(history.filter(s => s.name === "DBOS.recv").map(s => s.output), [input]);
  const steps = history.filter(s => s.name === "effect");
  assert.deepEqual(steps.map(s => id + ":" + s.functionID), [...priorKeys, ...effects.keys()]);
  assert.deepEqual(steps.map(s => s.output), [...priorKeys.map((_, i) => i + 1), result]);
  await DBOS.shutdown();
} else {
  assert.equal(engine, "premier");
  const { createPostgresTransitionStore, createTransitionWorker } = await import("../../packages/runtime/src/transition-driver.ts");
  Object.assign(globalThis, { __premier_restart: { provider } });
  const { Approval } = await import(pathToFileURL(modulePath).href);
  const store = await createPostgresTransitionStore(pool);
  const worker = createTransitionWorker({ store, workflows: [Approval] });
  const parked = resume ? await worker.inspect(id) : await worker.start(id, Approval.name, priorSteps);
  assert.equal(parked.phase, "waiting");
  assert.equal(parked.event, "approval");
  const start = await atWait();
  const done = await worker.deliverEvent(id, id, "approval", input);
  const priorKeys = await returned(start, done.result);
  assert.equal(done.phase, "completed");
  assert.deepEqual(await worker.inspect(id), done);
  const { decode } = await import("../../packages/cde/src/index.ts");
  assert.deepEqual(decode((await store.event(id, id))!, "STORAGE_LOCAL"), input);
  const keys = [...priorKeys, ...effects.keys()];
  for (const [i, key] of keys.entries()) {
    const step = await store.step(id, key);
    assert.deepEqual(decode(step!.result!, "STORAGE_LOCAL"), i === priorSteps ? done.result : i + 1);
  }
}
if (!pool.ending) await pool.end();
process.send!({ kind: "verified" });
process.disconnect?.();
