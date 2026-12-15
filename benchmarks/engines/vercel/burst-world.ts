// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import type { Run } from "workflow/api";

async function localWorld(dir: string, recoverActiveRuns: boolean) {
  process.env.WORKFLOW_TARGET_WORLD = "local";
  process.env.WORKFLOW_LOCAL_DATA_DIR = dir;
  // Deliver through the generated handler without probing for a dev server.
  process.env.PORT = "1";
  process.env.WORKFLOW_LOCAL_BASE_URL = "http://127.0.0.1:1";
  const { createWorld } = await import("@workflow/world-local");
  const { setWorld } = await import("workflow/runtime");
  const api = await import("workflow/api");
  const world = createWorld({ dataDir: dir, recoverActiveRuns });
  setWorld(world);
  async function close() {
    try { await world.close?.(); }
    finally { setWorld(undefined); }
  }
  return { world, api, close };
}

export async function openWorkflowBurst(dir: string, flow: string, workflowId: string,
  provider: (key: string, n: number, attempt: number) => Promise<number>) {
  const { world, api, close: closeWorld } = await localWorld(dir, true);
  const runs = new Map<string, Run<number>>();
  Object.assign(globalThis, { approvalProvider: provider });
  async function close() {
    try { await closeWorld(); }
    finally { Reflect.deleteProperty(globalThis, "approvalProvider"); }
  }
  try {
    const { POST } = await import(flow);
    world.registerHandler("__wkf_workflow_", async request => {
      const response: Response = await POST(request);
      assert.ok(response.ok, "Workflow handler " + response.status);
      return response;
    });
    assert.ok(world.start);
    await world.start();
  } catch (error) {
    await close();
    throw error;
  }

  async function park(ids: string[]): Promise<string[]> {
    const created = new Map(ids.map(id => [id, Promise.withResolvers<void>()]));
    assert.equal(created.size, ids.length);
    // Wait for the hook write to succeed while the handler can still listen.
    // Restore the SDK's own method before the caller releases the burst.
    const create = world.events.create;
    world.events.create = new Proxy(create, {
      apply(target, receiver, args) {
        const write = Reflect.apply(target, receiver, args);
        const event = args[1];
        if (event?.eventType === "hook_created") {
          const ready = created.get(event.eventData.token);
          if (ready) write.then(() => ready.resolve(), ready.reject);
        }
        return write;
      },
    });
    try {
      return await Promise.all(ids.map(async id => {
        const [run] = await Promise.all([
          api.start<[string, number], number>({ workflowId }, [id, 0]),
          created.get(id)!.promise,
        ]);
        assert.equal((await api.getHookByToken(id)).runId, run.runId);
        runs.set(id, run);
        return run.runId;
      }));
    } finally { world.events.create = create; }
  }

  async function deliver(id: string, runId: string, input: { amount: number; note: string }): Promise<number> {
    const run = runs.get(id);
    assert.ok(run && run.runId === runId);
    try {
      await api.resumeHook(id, input);
      return await run.returnValue;
    } finally { runs.delete(id); }
  }
  return { park, deliver, close };
}

export async function verifyWorkflowBurst(dir: string, jobs: { id: string; runId: string; key: string; amount: number }[]): Promise<void> {
  const { world, api, close } = await localWorld(dir, false);
  try {
    assert.ok(world.start);
    await world.start();
    for (const { id, runId, key, amount } of jobs) {
      const run = api.getRun<number>(runId);
      assert.equal(await run.status, "completed");
      assert.equal(await run.returnValue, amount + 1);
      const events = await world.events.list({ runId });
      assert.ok(!events.hasMore);
      const hooks = events.data.filter(event => event.eventType === "hook_created");
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].eventData.token, id);
      const received = events.data.filter(event => event.eventType === "hook_received");
      assert.equal(received.length, 1);
      assert.equal(received[0].correlationId, hooks[0].correlationId);
      assert.equal(events.data.filter(event => event.eventType === "run_completed").length, 1);
      const steps = await world.steps.list({ runId, pagination: { limit: 2 } });
      assert.ok(!steps.hasMore);
      assert.equal(steps.data.length, 1);
      const [step] = steps.data;
      assert.equal(step.stepId, key);
      assert.equal(step.status, "completed");
      assert.equal(step.attempt, 1);
    }
  } finally { await close(); }
}
