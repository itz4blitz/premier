// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createWorld } from "@workflow/world-postgres";
import { getHookByToken, getRun, resumeHook, start } from "workflow/api";
import { setWorld } from "workflow/runtime";
import { approval, type Engine, type OpenOptions } from "../engine.ts";

export async function open({ pool, concurrency, built: { workflow: built } }: OpenOptions): Promise<Engine> {
  // The World starts its workers once the app's HTTP server listens on PORT. Nothing may be delivered there.
  const server = createServer(() => { throw new Error("a Workflow delivery fell back to HTTP"); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.PORT = String((server.address() as AddressInfo).port);
  const world = createWorld({ pool, queueConcurrency: concurrency, applicationManagedShutdown: true });
  setWorld(world);
  const { POST } = await import(built.flow);
  // Deliver inside the process. The default is a loopback HTTP request per delivery.
  world.registerHandler("__wkf_workflow_", async request => {
    const response: Response = await POST(request);
    assert.ok(response.ok, `Workflow handler ${response.status}`);
    return response;
  });
  await world.start();
  // Workflow recommends this option for most workflows and publishes its own benchmarks with it on.
  const options = { allowSpeculativeDecisions: true };
  const runs = new Map<string, string>(); // the SDK chooses run IDs
  return {
    async run(id, count) {
      const run = await start<[number], number>({ workflowId: built.steps }, [count], options);
      runs.set(id, run.runId);
      return await run.returnValue;
    },
    async park(id, prior) {
      await start<[string, number], number>({ workflowId: built.approval }, [id, prior], options);
      for (;;) {
        const hook = await getHookByToken(id).catch(error => { if (error?.name !== "HookNotFoundError") throw error; });
        if (hook) break;
        await delay(2);
      }
    },
    async approve(id) {
      const { runId } = await resumeHook(id, approval);
      runs.set(id, runId);
      return await getRun<number>(runId).returnValue;
    },
    completed: async id => await getRun(runs.get(id)!).status === "completed",
    async released() {
      // A delivery that parked keeps its job for five seconds, in case the hook is resumed at once.
      while ((await pool.query("SELECT 1 FROM graphile_worker.jobs WHERE locked_at IS NOT NULL")).rowCount) await delay(20);
    },
    async close() {
      await world.close?.();
      server.close();
    },
  };
}
