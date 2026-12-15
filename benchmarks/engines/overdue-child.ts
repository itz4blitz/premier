// SPDX-License-Identifier: MIT OR Apache-2.0
// A replacement must find the overdue timer before the parent gives it any identifiers.
import assert from "node:assert/strict";
import { on, once } from "node:events";
import { pathToFileURL } from "node:url";
import pg from "pg";

export interface Job {
  engine: "premier" | "dbos";
  url: string;
  modulePath: string;
  id?: string;
  delayMs: number;
  fastQueue: boolean;
}

if (!process.send || process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Use the local overdue runner");
const [{ engine, url, modulePath, id, delayMs, fastQueue }] = await once(process, "message") as [Job];
assert.equal(new URL(url).hostname, "127.0.0.1");
const pool = new pg.Pool({ connectionString: url, max: 10 });
const proof = Promise.withResolvers<{ id: string; priorKey: string }>();
let calls = 0;
let key = "";

async function provider(k: string, n: number, attempt?: number) {
  assert.equal(++calls, 1, "Unexpected provider call");
  assert.ok(k && !k.includes("undefined"));
  if (engine === "premier") assert.equal(attempt, 1);
  key = k;
  if (id !== undefined) {
    assert.equal(n, 0);
    return 1;
  }
  assert.equal(n, 1);
  const reply = once(process, "message");
  process.send!({ kind: "effect", key });
  const [message] = await reply;
  assert.ok(message.id && message.priorKey);
  assert.notEqual(key, message.priorKey);
  proof.resolve(message);
  return 2;
}

async function parked(due: number): Promise<never> {
  assert.equal(calls, 1);
  assert.ok(Number.isSafeInteger(due) && due > Date.now(), "Timer expired before parking");
  const disconnected = once(process, "disconnect");
  process.send!({ kind: "parked", due, key });
  await disconnected;
  throw Error("Parent disconnected without killing the parked executor");
}

if (engine === "dbos") {
  const { DBOS } = await import("@dbos-inc/dbos-sdk");
  const timer = DBOS.registerWorkflow(async function timer(ms: number) {
    const n = await DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, 0),
      { name: "before", retriesAllowed: false });
    await DBOS.sleep(ms);
    return DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n),
      { name: "after", retriesAllowed: false });
  });
  DBOS.setConfig({ name: "premier-overdue", executorID: "overdue-test", systemDatabaseUrl: url,
    systemDatabasePool: pool, logLevel: "error", enableOTLP: false });
  await DBOS.launch();
  if (id !== undefined) {
    // DBOS commits the deadline before sleeping and releases its connection.
    // Observe pool releases on the parking process only. A separate client
    // checks visibility without recursively generating release events.
    const queue = fastQueue ? await DBOS.registerQueue("timer", { minPollingIntervalMs: 10 }) : undefined;
    const observer = new pg.Client({ connectionString: url });
    await observer.connect();
    const releases = on(pool, "release");
    await DBOS.startWorkflow(timer, { workflowID: id, queueName: queue?.name })(delayMs);
    for await (const _ of releases) {
      const row = await observer.query(`SELECT 1 FROM dbos.operation_outputs
        WHERE workflow_uuid=$1 AND function_name='DBOS.sleep'`, [id]);
      if (row.rowCount) break;
    }
    await observer.end();
    const history = (await DBOS.listWorkflowSteps(id))!;
    assert.deepEqual(history.map(s => s.name), ["before", "DBOS.sleep"]);
    assert.ok(history.every(s => !s.error));
    assert.equal(history[0].output, 1);
    assert.equal(key, id + ":" + history[0].functionID);
    const due = history[1].output;
    assert.ok(typeof due === "number");
    assert.equal(history[1].completedAtEpochMs, due);
    await parked(due);
  }
  const recovered = await proof.promise;
  const handle = DBOS.retrieveWorkflow<number>(recovered.id);
  assert.equal(await handle.getResult({ pollingIntervalMs: 1 }), 2);
  const status = await handle.getStatus();
  assert.equal(status?.status, "SUCCESS");
  assert.equal(status.output, 2);
  if (fastQueue) assert.equal(status.queueName, "timer");
  const history = (await DBOS.listWorkflowSteps(recovered.id))!;
  assert.deepEqual(history.map(s => s.name), ["before", "DBOS.sleep", "after"]);
  assert.ok(history.every(s => !s.error));
  const [before, sleep, after] = history;
  assert.equal(recovered.priorKey, recovered.id + ":" + before.functionID);
  assert.equal(key, recovered.id + ":" + after.functionID);
  assert.deepEqual([before.output, after.output], [1, 2]);
  assert.ok(typeof sleep.output === "number" && sleep.output <= Date.now());
  assert.equal(sleep.completedAtEpochMs, sleep.output);
  assert.ok(after.startedAtEpochMs! >= sleep.output);
  await DBOS.shutdown();
} else {
  assert.equal(engine, "premier");
  const { createPostgresTransitionStore, createTransitionWorker } = await import("../../packages/runtime/src/transition-driver.ts");
  Object.assign(globalThis, { __premier_timer: { provider } });
  const { Timer } = await import(pathToFileURL(modulePath).href);
  const store = await createPostgresTransitionStore(pool);
  const worker = createTransitionWorker({ store, workflows: [Timer] });
  async function receipt(run: string, k: string, value: number) {
    const { decode } = await import("../../packages/cde/src/index.ts");
    const step = await store.step(run, k);
    assert.ok(step?.result);
    assert.equal(decode(step.result, "STORAGE_LOCAL"), value);
  }
  if (id !== undefined) {
    const state = await worker.start(id, Timer.name, delayMs);
    assert.equal(state.phase, "sleeping");
    assert.deepEqual(await worker.inspect(id), state);
    assert.ok(state.alarmAtMs !== null);
    await receipt(id, key, 1);
    await parked(state.alarmAtMs);
  }
  const outcomes = await worker.poll();
  assert.equal(outcomes.length, 1);
  const [{ wake, outcome }] = outcomes;
  if (outcome.status === "rejected") throw outcome.reason;
  const recovered = await proof.promise;
  assert.equal(wake.id, recovered.id);
  const done = outcome.value;
  assert.equal(done.phase, "completed");
  assert.equal(done.result, 2);
  assert.equal(done.alarmAtMs, null);
  assert.deepEqual(await worker.inspect(recovered.id), done);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
  await receipt(recovered.id, recovered.priorKey, 1);
  await receipt(recovered.id, key, 2);
}
assert.equal(calls, 1);
if (!pool.ending) await pool.end();
process.send({ kind: "verified" });
process.disconnect?.();
