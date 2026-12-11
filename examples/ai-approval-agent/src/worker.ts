// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare Worker and Durable Object (SQLite) entrypoint for `examples/ai-approval-agent`.
// Run with `cf dev`, deploy with `cf deploy` (see `cloudflare.config.ts`).

import {
  createPremierCellClass,
  createPremierWorkerHandler,
  type CloudflareDoStateLike,
  type KeyRing,
} from "../../../packages/runtime/src/index.ts";
import { RefundAgent } from "./generated/refund.compiled.ts";
import { demoLog } from "./lib.ts";

/** The key RPC callers sign with (`cf secret put PREMIER_RPC_KEY`). Without it every RPC call is answered 401. */
const rpcKeyRing = (env: Record<string, unknown>): KeyRing | undefined =>
  typeof env.PREMIER_RPC_KEY === "string" && env.PREMIER_RPC_KEY ? { activeKid: "k1", keys: { k1: env.PREMIER_RPC_KEY } } : undefined;

/**
 * The cell: runs `RefundAgent` on the Durable Object's SQLite storage, wakes every sleep and timeout from the one
 * alarm, and serves `POST /_premier/rpc` to callers that sign with `PREMIER_RPC_KEY`.
 */
const Cell = createPremierCellClass({
  workflows: [RefundAgent],
  secretNames: ["STRIPE_KEY"],
  rpcKeyRing,
});

/** The Durable Object class (`exports.durableObject({ storage: "sqlite" })`): the cell, plus the `/api/refund/*` routes of the demo page. */
export class RefundCell {
  readonly #state: CloudflareDoStateLike;
  readonly #env: Record<string, unknown>;
  #cell: InstanceType<typeof Cell>;

  constructor(state: CloudflareDoStateLike, env: Record<string, unknown> = {}) {
    this.#state = state;
    this.#env = { STRIPE_KEY: "sk_test_premier_live_demo_99", ...env };
    this.#cell = new Cell(state, this.#env);
  }

  alarm(): Promise<void> {
    return this.#cell.alarm();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // The demo routes below are open on purpose (the public demo page calls them); real callers use the signed RPC route.
    if (url.pathname === "/_premier/rpc") return this.#cell.fetch(request);
    const runtime = this.#cell.runtime;
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });

    try {
      if (url.pathname === "/api/refund/start" && request.method === "POST") {
        const body = (await request.json()) as {
          executionId?: string;
          orderId?: string;
          amountCents?: number;
          reason?: string;
        };
        const orderId = body.orderId || `ord_${Math.floor(Math.random() * 9000 + 1000)}`;
        const executionId = body.executionId || `exec_${orderId}_${Date.now().toString(36)}`;
        const amountCents = Number(body.amountCents ?? 4900);
        const reason = body.reason || "Package arrived damaged";
        demoLog.length = 0;

        runtime.startExecution(executionId, RefundAgent, {
          orderId,
          amountCents,
          reason,
        });
        const state = await runtime.driveTurn(executionId);
        // The alarm a sleep or timeout needs is written to the platform asynchronously: wait for it before answering.
        await runtime.flushAlarms();
        if (state?.waitKind === "WaitEvent") {
          demoLog.push({
            at: new Date().toISOString(),
            kind: "wait",
            detail: `Hibernated at PC=${state.pc} awaiting "manager-approval"`,
          });
        }
        return json({ executionId, state, steps: this.#steps(executionId), log: [...demoLog] });
      }

      if (url.pathname === "/api/refund/evict" && request.method === "POST") {
        const { executionId } = (await request.json()) as { executionId: string };
        // A new cell on the same storage is what an eviction leaves behind: everything in memory is gone.
        this.#cell = new Cell(this.#state, this.#env);
        const state = this.#cell.runtime.getExecutionState(executionId);
        demoLog.push({
          at: new Date().toISOString(),
          kind: "evict",
          detail: `Isolate evicted & cold-reloaded from DO SQLite (PC=${state?.pc}, 0 replayed steps)`,
        });
        return json({ executionId, evicted: true, state, steps: this.#steps(executionId), log: [...demoLog] });
      }

      if (url.pathname === "/api/refund/decide" && request.method === "POST") {
        const { executionId, approved, managerId = "mgr_justin" } = (await request.json()) as {
          executionId: string;
          approved: boolean;
          managerId?: string;
        };
        runtime.deliverEvent(executionId, "manager-approval", { approved: Boolean(approved), managerId });
        const state = await runtime.driveTurn(executionId);
        // The alarm a sleep or timeout needs is written to the platform asynchronously: wait for it before answering.
        await runtime.flushAlarms();
        demoLog.push({
          at: new Date().toISOString(),
          kind: approved ? "complete" : "rollback",
          detail: approved
            ? `Resumed at PC=${state?.pc} -> COMPLETED (status=refunded)`
            : `Manager declined -> Saga LIFO unwind completed (status=${state?.status})`,
        });
        return json({ executionId, state, steps: this.#steps(executionId), log: [...demoLog] });
      }

      if (url.pathname === "/api/refund/state" && request.method === "GET") {
        const executionId = url.searchParams.get("id") ?? "";
        const state = runtime.getExecutionState(executionId);
        if (!state) return json({ error: "Execution not found" }, 404);
        return json({ executionId, state, steps: this.#steps(executionId), log: [...demoLog] });
      }

      return json({ error: "Not Found" }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  #steps(executionId: string) {
    return this.#cell.storage.all(
      `SELECT step_key, status, attempts FROM _premier_steps WHERE execution_id = ?`,
      [executionId],
    );
  }
}

// With the key ring the handler checks a POST /_premier/rpc request's signature and size itself, so a caller without
// the key never reaches (and so never creates) a Durable Object. Only a signed POST RPC request names its cell; the
// open demo routes all share the one "demo" cell.
const cells = createPremierWorkerHandler({
  cellBindingName: "REFUND_CELL",
  rpcKeyRing,
  allowUnauthenticatedPaths: true,
  resolveCellKey: (request) =>
    (request.method === "POST" && new URL(request.url).pathname === "/_premier/rpc" && request.headers.get("x-premier-cell")) || "demo",
});

export default {
  async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/_premier/rpc" || pathname.startsWith("/api/refund/")) return cells.fetch(request, env);
    const assets = env.ASSETS as { fetch(req: Request): Promise<Response> } | undefined;
    if (assets) return assets.fetch(request);
    return new Response("Not Found", { status: 404 });
  },
};
