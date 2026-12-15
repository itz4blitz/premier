// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHttpAdapter } from "../../packages/client/src/http.ts";
import type { CompiledWorkflow } from "../../packages/runtime/src/index.ts";
import { createTransitionWorker, type TransitionStore } from "../../packages/runtime/src/transition-driver.ts";

type Action = "start" | "approve" | "read";

/** The same function can handle requests and scheduled invocations. Supply
 * the compiled Approval module, a shared durable store and application auth. */
export function createApprovalService(options: {
  store: TransitionStore;
  workflow: CompiledWorkflow;
  retainedWorkflows?: readonly CompiledWorkflow[];
  authorize: (header: string | null, action: Action) => Promise<string | null>;
  now?: () => number;
}) {
  const { store, workflow, retainedWorkflows, authorize, now } = options;
  const worker = createTransitionWorker({ store, workflows: [workflow], retainedWorkflows, now });
  const http = createHttpAdapter(async request => {
    const reply = (status: number, body: unknown) =>
      Response.json(body, { status, headers: { "cache-control": "no-store" } });
    const url = new URL(request.url);
    const match = /^\/approval\/([1-4])$/.exec(url.pathname);
    if (!match) return reply(404, { error: "route" });
    const action = request.method === "POST" ? "start" : request.method === "PUT" ? "approve"
      : request.method === "GET" ? "read" : undefined;
    if (!action) return reply(405, { error: "method" });
    const account = await authorize(request.headers.get("authorization"), action);
    if (!account || !/^[a-z0-9_-]{1,32}$/.test(account)) return reply(403, { error: "forbidden" });
    const id = "approval:" + account + ":" + match[1];
    const units = url.searchParams.get("units") ?? "";
    if (action === "approve" ? url.searchParams.size !== 1 || !/^(?:[1-9][0-9]?|100)$/.test(units) : url.search !== "") {
      return reply(400, { error: "query" });
    }
    try {
      const state = action === "start" ? await worker.start(id, workflow.name, {})
        : action === "approve" ? await worker.deliverEvent(id, "approval", "approved", { units: Number(units) })
        : await worker.inspect(id);
      return reply(200, { phase: state.phase, result: state.result });
    } catch {
      // Never turn an ambiguous store or provider failure into a second call.
      const saved = await store.read(id).catch(() => undefined);
      if (saved?.state && (action === "start" || action === "approve" &&
          await store.event(id, "approval").catch(() => undefined) !== undefined)) {
        return reply(409, { error: "Already recorded" });
      }
      return reply(503, { error: "Check the current status before retrying" });
    }
  });
  // A warm process keeps a sweep cursor inside poll(). Stateless schedulers
  // should save pollPage().next and supply it on the following invocation.
  return { ...http, poll: () => worker.poll(16), pollPage: worker.pollPage };
}
