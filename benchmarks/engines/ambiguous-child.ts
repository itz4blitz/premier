// SPDX-License-Identifier: MIT OR Apache-2.0
// A replacement gets the execution ID, never the previous provider key or response.
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { bindProvider } from "./process-provider.ts";
import pg from "pg";

export interface Job {
  engine: "premier" | "dbos";
  id: string;
  url: string;
  endpoint: string;
  modulePath: string;
  resume: boolean;
}

export interface Proof {
  key: string;
  result: unknown;
  receipt: unknown;
}

if (!process.send || process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Use the local ambiguous runner");
const [job] = await once(process, "message") as [Job];
const { engine, id, url, endpoint, modulePath, resume } = job;
assert.equal(new URL(url).hostname, "127.0.0.1");
assert.equal(new URL(endpoint).hostname, "127.0.0.1");

async function provider(key: string, n: number, attempt?: number) {
  assert.ok(key && !key.includes("undefined"));
  if (engine === "premier") assert.equal(attempt, resume ? 2 : 1);
  const response = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, n }),
    signal: AbortSignal.timeout(15_000), redirect: "error",
  });
  assert.equal(response.status, 200);
  return await response.json() as { value: number; receipt: string };
}

async function execute(): Promise<Proof> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  if (engine === "dbos") {
    const { DBOS } = await import("@dbos-inc/dbos-sdk");
    const increment = DBOS.registerWorkflow(async function ambiguousIncrement(n: number) {
      return DBOS.runStep(() => provider(DBOS.workflowID + ":" + DBOS.stepID, n),
        { name: "increment", retriesAllowed: false });
    });
    DBOS.setConfig({ name: "premier-ambiguous", executorID: "ambiguous-" + id, systemDatabaseUrl: url,
      systemDatabasePool: pool, logLevel: "error", enableOTLP: false });
    // Launch recovers PENDING workflows for this executor. Never start the ID a second time.
    await DBOS.launch();
    if (!resume) await DBOS.startWorkflow(increment, { workflowID: id })(41);
    const handle = DBOS.retrieveWorkflow(id);
    const result = await handle.getResult({ pollingIntervalMs: 1 });
    const status = await handle.getStatus();
    assert.equal(status?.status, "SUCCESS");
    assert.deepEqual(status.output, result);
    const steps = (await DBOS.listWorkflowSteps(id))!.filter(step => step.name === "increment");
    assert.equal(steps.length, 1);
    assert.equal(steps[0].error, null);
    await DBOS.shutdown();
    if (!pool.ending) await pool.end();
    return { key: id + ":" + steps[0].functionID, result, receipt: steps[0].output };
  }
  assert.equal(engine, "premier");
  const { createPostgresTransitionStore, createTransitionWorker } = await import("../../packages/runtime/src/transition-driver.ts");
  const { decode } = await import("../../packages/cde/src/index.ts");
  const { Increment } = await bindProvider(modulePath, provider);
  const store = await createPostgresTransitionStore(pool);
  const worker = createTransitionWorker({ store, workflows: [Increment], recoveryMs: 100 });
  async function recover() {
    const running = await worker.inspect(id);
    assert.equal(running.phase, "running");
    assert.ok(running.alarmAtMs !== null);
    const remaining = running.alarmAtMs - Date.now();
    if (remaining > 0) await delay(remaining + 1);
    const wake = (await store.due(Date.now())).find(w => w.id === id);
    assert.ok(wake);
    return worker.alarm(wake);
  }
  const done = resume ? await recover() : await worker.start(id, Increment.name, 41);
  assert.equal(done.phase, "completed");
  assert.equal(done.alarmAtMs, null);
  assert.deepEqual(await worker.inspect(id), done);
  const { rows } = await pool.query("SELECT step_key FROM _premier_transition_steps WHERE id=$1", [id]);
  assert.equal(rows.length, 1);
  const step = await store.step(id, rows[0].step_key);
  assert.ok(step?.result);
  const receipt = decode(step.result, "STORAGE_LOCAL");
  await pool.end();
  return { key: step.key, result: done.result, receipt };
}

try {
  const proof = await execute();
  process.send({ proof });
  process.disconnect?.();
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error)).replaceAll(url, "[local database]");
  process.send({ error: message }, () => process.exit(1));
}
