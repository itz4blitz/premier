// SPDX-License-Identifier: MIT OR Apache-2.0
// One process per phase. Load just the selected engine in the child.
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { bindProvider } from "../process-provider.ts";
import { checkPriorSteps } from "../history.ts";

export interface Job {
  engine: "premier" | "vercel";
  phase: "park" | "resume" | "verify";
  dir: string;
  id: string;
  priorSteps: number;
  modulePath: string;
  workflowId: string;
  flow: string;
  runId?: string;
  keys?: string[];
}

if (!process.send) throw Error("Use local.ts");
const [job] = await once(process, "message") as [Job];
const { id, dir, phase, priorSteps } = job;
const input = { amount: 41, note: "a".repeat(1000) };
const expected = priorSteps + input.amount + 1;
const effects = new Map<string, number>();
async function provider(key: string, n: number, attempt: number) {
  assert.ok(key && !key.includes("undefined"));
  assert.equal(attempt, 1);
  assert.ok(!effects.has(key), "Duplicate provider call");
  effects.set(key, n + 1);
  return n + 1;
}

async function parked(runId: string) {
  checkPriorSteps(priorSteps, effects.size, effects);
  process.send!({ kind: "parked", runId, keys: [...effects.keys()] });
  // The parent kills this process without giving either engine a clean close.
  await once(process, "disconnect");
  throw Error("Parent disconnected before terminating parked worker");
}

async function resume(deliver: () => Promise<unknown>) {
  assert.equal(effects.size, 0);
  const command = once(process, "message");
  process.send!({ kind: "ready" });
  const [message] = await command;
  assert.equal(message, "approve");
  const start = performance.now();
  const result = await deliver();
  const approvalMs = performance.now() - start;
  assert.equal(result, expected);
  assert.deepEqual([...effects.values()], [expected], "Expected only the final call after restart");
  process.send!({ kind: "result", approvalMs, result, key: [...effects.keys()][0] });
}

async function premier() {
  const { openNodeSqliteStorage } = await import("../../../packages/runtime/src/node-sqlite.ts");
  const { createSqliteTransitionStore, createTransitionWorker } =
    await import("../../../packages/runtime/src/transition-driver.ts");
  const { Approval } = await bindProvider(job.modulePath, provider);
  const storage = openNodeSqliteStorage(join(dir, "premier.db"));
  try {
    const store = createSqliteTransitionStore(storage);
    const worker = createTransitionWorker({ store, workflows: [Approval] });
    if (phase === "verify") {
      assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
      assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(storage.get("PRAGMA locking_mode")?.locking_mode, "exclusive");
      const done = await worker.inspect(id);
      assert.equal(done.phase, "completed");
      assert.equal(done.result, expected);
      assert.equal(done.count, priorSteps + 2);
      assert.equal(done.alarmAtMs, null);
      const { decode } = await import("../../../packages/cde/src/index.ts");
      assert.deepEqual(decode((await store.event(id, id))!, "STORAGE_LOCAL"), input);
      assert.equal(storage.get("SELECT count(*) n FROM _premier_transition_events")?.n, 1);
      assert.equal(storage.get("SELECT count(*) n FROM _premier_transition_steps")?.n, priorSteps + 1);
      for (const [index, key] of job.keys!.entries()) {
        const receipt = await store.step(id, key);
        assert.ok(receipt?.result);
        assert.equal(decode(receipt.result, "STORAGE_LOCAL"), index === priorSteps ? expected : index + 1);
      }
      return;
    }
    const wait = phase === "park" ? await worker.start(id, Approval.name, priorSteps) : await worker.inspect(id);
    assert.equal(wait.phase, "waiting");
    assert.equal(wait.event, "approval");
    if (phase === "park") return await parked(id);
    await resume(async () => (await worker.deliverEvent(id, id, "approval", input)).result);
  } finally { storage.close(); }
}

async function vercel() {
  process.env.WORKFLOW_TARGET_WORLD = "local";
  process.env.WORKFLOW_LOCAL_DATA_DIR = dir;
  // The queue is served in-process. Supply a fixed loopback URL so the
  // SDK never has to discover a development server during startup.
  process.env.PORT = "1";
  process.env.WORKFLOW_LOCAL_BASE_URL = "http://127.0.0.1:1";
  Object.assign(globalThis, { approvalProvider: provider });
  const { createWorld } = await import("@workflow/world-local");
  const { setWorld } = await import("workflow/runtime");
  const { start, resumeHook, getHookByToken, getRun } = await import("workflow/api");
  const world = createWorld({ dataDir: dir, recoverActiveRuns: phase !== "verify" });
  setWorld(world);
  try {
    const { POST } = await import(job.flow);
    const created = Promise.withResolvers<void>();
    if (phase === "park") {
      // Observe only the successful hook commit, as in the in-process PG runner.
      world.events.create = new Proxy(world.events.create, {
        apply(target, receiver, args) {
          const write = Reflect.apply(target, receiver, args);
          if (args[1]?.eventType === "hook_created" && args[1].eventData.token === id) {
            write.then(() => created.resolve(), created.reject);
          }
          return write;
        },
      });
    }
    world.registerHandler("__wkf_workflow_", async request => {
      const response: Response = await POST(request);
      assert.ok(response.ok, "Workflow handler " + response.status);
      return response;
    });
    assert.ok(world.start);
    await world.start();
    if (phase === "park") {
      const [run] = await Promise.all([start({ workflowId: job.workflowId }, [id, priorSteps]), created.promise]);
      assert.equal((await getHookByToken(id)).runId, run.runId);
      return await parked(run.runId);
    }
    const runId = job.runId!;
    const run = getRun<number>(runId);
    if (phase === "resume") {
      assert.equal((await getHookByToken(id)).runId, runId);
      await resume(async () => {
        await resumeHook(id, input);
        return run.returnValue;
      });
      return;
    }
    // No recovery on this third open. Check what the previous process committed.
    assert.equal(await run.status, "completed");
    assert.equal(await run.returnValue, expected);
    const events = await world.events.list({ runId });
    assert.ok(!events.hasMore);
    for (const type of ["hook_created", "hook_received", "run_completed"]) {
      assert.equal(events.data.filter(event => event.eventType === type).length, 1, type);
    }
    const steps = await world.steps.list({ runId, pagination: { limit: priorSteps + 2 } });
    assert.ok(!steps.hasMore);
    assert.deepEqual(steps.data.map(step => step.stepId).sort(), job.keys!.toSorted());
    for (const step of steps.data) {
      assert.equal(step.status, "completed");
      assert.equal(step.attempt, 1);
    }
  } finally { await world.close?.(); }
}

if (job.engine === "vercel") await vercel();
else await premier();
if (phase === "verify") {
  assert.equal(effects.size, 0);
  process.send({ kind: "verified" });
}
process.disconnect?.();
