// SPDX-License-Identifier: MIT OR Apache-2.0
// Bundled once with the two forms of host-workflow.ts. The Cloudflare API
// is provided by workerd, so this module only runs inside the local Worker.
export const worker = String.raw`
  import { WorkflowEntrypoint } from "cloudflare:workers";
  import { createWorkerdStorageAdapter } from "./packages/runtime/src/index.ts";
  import { handle } from "./benchmarks/hosts-cell.ts";
  import { Chain as compiled } from "compiled-chain";
  import { Chain as native } from "native-chain";
  const Chain = ORDINARY ? { ...compiled, terminalSteps: undefined } : compiled;

  export class Cell {
    constructor(state) { this.state = state; }
    alarm() { throw Error("Unexpected alarm"); }
    async fetch(request) {
      const storage = createWorkerdStorageAdapter(this.state.storage);
      if (request.method === "GET") {
        const row = storage.get("SELECT status, wait_kind, wait_event FROM _premier_fibers " +
          "WHERE execution_id='example' AND fiber_id='root'");
        if (row?.status !== "WAITING" || row.wait_kind !== "WaitEvent" || row.wait_event !== "go")
          throw Error("Missing persisted Premier wait");
        const receipts = storage.get("SELECT count(*) n FROM _premier_steps WHERE status='COMPLETED'").n;
        const events = storage.get("SELECT count(*) n FROM _premier_events").n;
        return Response.json({ receipts, events, status: "RUNNING" });
      }
      return handle(storage, Chain, native, request);
    }
  }

  export class CloudChain extends WorkflowEntrypoint {
    run(event, step) {
      return native.handler({
        step: (label, callback) => step.do(label, async () => callback()),
        waitEvent: async (label, type) => (await step.waitForEvent(label, { type })).payload,
      }, event.payload);
    }
  }

  const terminal = ["workflow_completed", "workflow_errored", "workflow_terminated"];
  // The local engine can still report running while waiting. Observe the
  // durable wait_started event, then read it again after a fresh process.
  async function history(instance, parked) {
    using stream = await instance.subscribe({
      filter: ["attempt_started", "step_completed", "wait_started", "wait_completed", ...terminal],
    });
    let receipts = 0, attempts = 0, events = 0, cursor;
    while (true) {
      const { done, value } = await stream.next();
      if (done) throw Error("Unexpected end of workflow history");
      if (value.type === "attempt_started") attempts++;
      else if (value.type === "step_completed") receipts++;
      else if (value.type === "wait_started") {
        if (cursor !== undefined || value.eventType !== "go") throw Error("Unexpected event wait");
        cursor = value.eventId;
        if (parked) break;
      } else if (value.type === "wait_completed") events++;
      else if (value.type === "workflow_completed" && !parked) break;
      else throw Error(JSON.stringify(value));
    }
    const { status, output } = await instance.status();
    if (cursor === undefined || attempts !== receipts ||
        !(parked ? ["running", "waiting"].includes(status) && output == null : status === "complete"))
      throw Error(JSON.stringify({ status, attempts, receipts, cursor }));
    return Response.json({ receipts, events, cursor, status: parked ? "RUNNING" : "COMPLETED",
      result: parked ? undefined : output });
  }

  export default {
    async fetch(request, env) {
      const id = new URL(request.url).pathname.slice(1);
      if (id.startsWith("premier-")) return env.CELLS.get(env.CELLS.idFromName(id)).fetch(request);
      if (request.method === "GET") return history(await env.CHAIN.get(id), true);
      const { phase, input, cursor } = await request.json();
      if (phase === "park") return history(await env.CHAIN.create({ id, params: input }), true);
      const start = performance.now();
      const instance = await env.CHAIN.get(id);
      if (phase === "verify") return history(instance, false);
      await instance.sendEvent({ type: "go", payload: { bonus: 17 } });
      // Measure lookup and admission on the Worker clock. Neither response
      // headers nor completion subscription latency is a send acknowledgement.
      const admission = performance.now() - start;
      using stream = await instance.subscribe({ cursor, filter: terminal });
      const { value } = await stream.next();
      if (value?.type !== "workflow_completed") throw Error(JSON.stringify(value));
      return Response.json(value.output, { headers: { "x-cloudflare-admission-ms": String(admission) } });
    }
  };
`;
