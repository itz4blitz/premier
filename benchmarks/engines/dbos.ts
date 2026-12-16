// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { DBOS, type WorkflowHandle } from "@dbos-inc/dbos-sdk";
import { observeWait } from "./dbos-wait.ts";
import { approval, type Engine, type OpenOptions } from "./engine.ts";

declare function provider(key: string, n: number): Promise<number>;

const effect = (n: number) => DBOS.runStep(() => provider(`${DBOS.workflowID}:${DBOS.stepID}`, n), { name: "effect" });

const steps = DBOS.registerWorkflow(async function steps(count: number) {
  let n = 0;
  for (let i = 0; i < count; i++) n = await effect(n);
  return n;
});

const approve = DBOS.registerWorkflow(async function approve(prior: number) {
  let n = 0;
  for (let i = 0; i < prior; i++) n = await effect(n);
  const event = await DBOS.recv<typeof approval>("approval", { timeoutSeconds: 3600 });
  assert.ok(event);
  return await effect(n + event.amount);
});

export async function open({ pool, url, resume }: OpenOptions): Promise<Engine> {
  const ready = observeWait(pool), handles = new Map<string, WorkflowHandle<number>>();
  DBOS.setConfig({ name: "engine-comparison", systemDatabaseUrl: url, systemDatabasePool: pool, logLevel: "error", enableOTLP: false });
  // launch() recovers what the previous process left. Wait until that execution is receiving again.
  await (resume ? ready(resume, () => DBOS.launch()) : DBOS.launch());
  return {
    async run(id, count) {
      return await (await DBOS.startWorkflow(steps, { workflowID: id })(count)).getResult();
    },
    async park(id, prior) {
      handles.set(id, await ready(id, () => DBOS.startWorkflow(approve, { workflowID: id })(prior)));
    },
    async approve(id) {
      await DBOS.send(id, approval, "approval");
      // A handle from another process polls, once a second by default. 1 ms keeps that wait out of the result.
      return await (handles.get(id) ?? DBOS.retrieveWorkflow<number>(id)).getResult({ pollingIntervalMs: 1 });
    },
    completed: async id => (await DBOS.getWorkflowStatus(id))?.status === "SUCCESS",
    released: async () => {},
    close: () => DBOS.shutdown(),
  };
}
