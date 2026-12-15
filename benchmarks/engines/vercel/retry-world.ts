// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import type pg from "pg";
import { createWorld } from "@workflow/world-postgres";
import { getHookByToken, getRun, resumeHook, start, type Run } from "workflow/api";
import { setWorld } from "workflow/runtime";
import { build } from "./build.ts";
import type { RetryResult } from "./retry-workflow.ts";

async function bounded<T>(work: Promise<T>, ms: number, stage: string) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(Error("Timed out waiting for Workflow " + stage)), ms);
  try { return await Promise.race([work, timeout.promise]); }
  finally { clearTimeout(timer); }
}

export async function openWorkflowRetry(pool: pg.Pool,
  provider: (key: string, attempt: number, amount: number) => Promise<RetryResult>, backoffMs: number) {
  assert.ok(Number.isSafeInteger(backoffMs) && backoffMs >= 0);
  const { flow, workflowId } = await build("approveRetry");
  const world = createWorld({ pool, queueConcurrency: 2, applicationManagedShutdown: true });
  const runs = new Map<string, { run: Run<RetryResult>; expected?: number }>();
  const registrations = new Map<string, PromiseWithResolvers<void>>();
  Object.assign(globalThis, { retryProvider: provider });
  const create = world.events.create;
  // Observe registration while the handler can still accept the hook. A failed
  // write cannot release the sender. Leave the original SDK promise untouched.
  world.events.create = new Proxy(create, {
    apply(target, receiver, args) {
      const write = Reflect.apply(target, receiver, args);
      const event = args[1];
      if (event?.eventType === "hook_created") {
        const ready = registrations.get(event.eventData.token);
        if (ready) write.then(() => ready.resolve(), ready.reject);
      }
      return write;
    },
  });

  async function close() {
    try { await world.close?.(); }
    finally {
      world.events.create = create;
      setWorld(undefined);
      Reflect.deleteProperty(globalThis, "retryProvider");
    }
  }
  try {
    setWorld(world);
    const { POST } = await import(flow);
    world.registerHandler("__wkf_workflow_", async request => {
      const response: Response = await POST(request);
      if (!response.ok) console.error("Unexpected Workflow handler response", response.status);
      assert.ok(response.ok, "Workflow handler " + response.status);
      return response;
    });
    await world.start();
  } catch (error) {
    await close();
    throw error;
  }

  async function park(id: string) {
    assert.ok(!runs.has(id) && !registrations.has(id));
    const ready = Promise.withResolvers<void>();
    registrations.set(id, ready);
    try {
      const [run] = await bounded(Promise.all([
        start<[string, number], RetryResult>({ workflowId }, [id, backoffMs]), ready.promise,
      ]), 20_000, "registration");
      assert.equal((await getHookByToken(id)).runId, run.runId);
      runs.set(id, { run });
    } finally { registrations.delete(id); }
  }

  async function deliver(id: string, input: { amount: number; note: string }): Promise<RetryResult> {
    const entry = runs.get(id);
    assert.ok(entry && entry.expected === undefined);
    entry.expected = input.amount + 1;
    await resumeHook(id, input);
    return await bounded(entry.run.returnValue, 20_000 + backoffMs, "completion");
  }

  async function verify(id: string, key: string, receipt?: string) {
    const entry = runs.get(id);
    assert.ok(entry && entry.expected !== undefined);
    const { runId } = entry.run;
    const persisted = getRun<RetryResult>(runId);
    assert.equal(await persisted.status, "completed");
    assert.deepEqual(await persisted.returnValue, receipt === undefined ? entry.expected : { value: entry.expected, receipt });
    const events = await world.events.list({ runId });
    assert.ok(!events.hasMore);
    const hooks = events.data.filter(e => e.eventType === "hook_created");
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].eventData.token, id);
    const received = events.data.filter(e => e.eventType === "hook_received");
    assert.equal(received.length, 1);
    assert.equal(received[0].correlationId, hooks[0].correlationId);
    assert.equal(events.data.filter(e => e.eventType === "run_completed").length, 1);

    const retries = events.data.filter(e => e.eventType === "step_retrying");
    assert.equal(retries.length, 1);
    assert.equal(retries[0].correlationId, key);
    const { retryAfter, attempt } = retries[0].eventData;
    if (attempt !== undefined) assert.equal(attempt, 1);
    assert.ok(retryAfter && Number.isSafeInteger(retryAfter.getTime()));
    const starts = events.data.filter(e => e.eventType === "step_started");
    assert.deepEqual(starts.map(e => e.correlationId), [key, key]);
    const completed = events.data.filter(e => e.eventType === "step_completed");
    assert.deepEqual(completed.map(e => e.correlationId), [key]);
    const steps = await world.steps.list({ runId, pagination: { limit: 2 } });
    assert.ok(!steps.hasMore);
    assert.equal(steps.data.length, 1);
    const [step] = steps.data;
    assert.equal(step.stepId, key);
    assert.equal(step.attempt, 2);
    assert.equal(step.status, "completed");
    runs.delete(id);
    return { runId, retryAtMs: retryAfter.getTime(), receiptKey: step.stepId };
  }
  return { park, deliver, verify, close, workflowId };
}
