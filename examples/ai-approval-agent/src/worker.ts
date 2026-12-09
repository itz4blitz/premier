// SPDX-License-Identifier: MIT OR Apache-2.0
// Production Cloudflare Workers + Durable Object (SQLite) entrypoint for `examples/ai-approval-agent`
// Deploy with `cf dev` / `cf deploy` using `cloudflare.config.ts` (`cf` 1.0 GA).

import {
  PremierCellRuntime,
  createWorkerdStorageAdapter,
  type CompiledWorkflow,
  type DoStorageAdapter,
  type WorkerdDoStorageLike,
} from "../../../packages/runtime/src/index.ts";
import { RefundAgent } from "./generated/refund.compiled.ts";
import { demoLog, refundRepo, stripe } from "./lib.ts";

interface DoState {
  storage: WorkerdDoStorageLike;
  blockConcurrencyWhile<T>(fn: () => Promise<T> | T): Promise<T>;
}

/**
 * Cloudflare Durable Object Cell backed by SQLite (`exports.durableObject({ storage: "sqlite" })`).
 * Runs the Rust-compiled replay-free `RefundAgent` state machine with $0 idle hibernation.
 */
export class RefundCell {
  readonly #storage: DoStorageAdapter;
  readonly #secrets: Record<string, string>;
  #runtime: PremierCellRuntime;

  constructor(state: DoState, env: Record<string, unknown> = {}) {
    this.#storage = createWorkerdStorageAdapter(state.storage);
    this.#secrets = {
      STRIPE_KEY: typeof env.STRIPE_KEY === "string" ? env.STRIPE_KEY : "sk_test_premier_live_demo_99",
    };
    this.#runtime = this.#bootRuntime();
  }

  #bootRuntime(): PremierCellRuntime {
    const rt = new PremierCellRuntime({
      storage: this.#storage,
      clock: { now: () => Date.now() },
      secrets: this.#secrets,
      handlers: {
        "step-comp:hold-funds": (h, ctx) => {
          const hold = h as { holdId: string };
          const sec = (ctx as { secret: (ref: { $tag: 40965; payload: string }) => unknown }).secret({
            $tag: 40965,
            payload: "STRIPE_KEY",
          });
          return stripe.release(sec as never, hold.holdId);
        },
        "onRollback:audit-rollback": (arg, ctx) => refundRepo.record(arg, ctx),
      },
      mockAi: {
        "assess-risk": (opts: unknown) => {
          const prompt = String((opts as { prompt?: string })?.prompt ?? "");
          const highValue = /\$([5-9]\d\d|\d{4,})/.test(prompt);
          const score = highValue ? 0.68 : 0.14;
          const summary = highValue
            ? "Elevated amount — manager verification recommended"
            : "Low fraud risk — normal damaged-item refund";
          demoLog.push({
            at: new Date().toISOString(),
            kind: "ai",
            detail: `durableGenerate("assess-risk") -> score=${score} ($0.00012 settled in _premier_ai_ledger)`,
          });
          return { score, summary };
        },
      },
    });
    rt.register(RefundAgent as unknown as CompiledWorkflow);
    return rt;
  }

  async alarm(): Promise<void> {
    const waiting = this.#storage.all(
      `SELECT execution_id FROM _premier_fibers WHERE status = 'WAITING' AND wake_at_ms IS NOT NULL AND wake_at_ms <= ?`,
      [Date.now()],
    );
    for (const row of waiting) {
      await this.#runtime.driveTurn(String(row.execution_id));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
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

        this.#runtime.startExecution(executionId, RefundAgent as unknown as CompiledWorkflow, {
          orderId,
          amountCents,
          reason,
        });
        const state = await this.#runtime.driveTurn(executionId);
        if (state?.waitKind === "WaitEvent") {
          demoLog.push({
            at: new Date().toISOString(),
            kind: "wait",
            detail: `Hibernated at PC=${state.pc} awaiting "manager-approval" ($0.00 idle billing)`,
          });
        }
        return json({ executionId, state, steps: this.#steps(executionId), log: [...demoLog] });
      }

      if (url.pathname === "/api/refund/evict" && request.method === "POST") {
        const { executionId } = (await request.json()) as { executionId: string };
        // Cold-boot a brand new PremierCellRuntime from SQLite — simulates Cloudflare DO eviction!
        this.#runtime = this.#bootRuntime();
        const state = this.#runtime.getExecutionState(executionId);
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
        this.#runtime.deliverEvent(executionId, "manager-approval", { approved: Boolean(approved), managerId });
        const state = await this.#runtime.driveTurn(executionId);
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
        const state = this.#runtime.getExecutionState(executionId);
        if (!state) return json({ error: "Execution not found" }, 404);
        return json({ executionId, state, steps: this.#steps(executionId), log: [...demoLog] });
      }

      return json({ error: "Not Found" }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  #steps(executionId: string) {
    return this.#storage.all(
      `SELECT step_key, status, attempts FROM _premier_steps WHERE execution_id = ?`,
      [executionId],
    );
  }
}

export default {
  async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/refund/")) {
      const ns = env.REFUND_CELL as {
        idFromName(name: string): unknown;
        get(id: unknown): { fetch(req: Request): Promise<Response> };
      };
      const cellKey = request.headers.get("x-premier-cell") ?? "demo";
      return ns.get(ns.idFromName(cellKey)).fetch(request);
    }
    const assets = env.ASSETS as { fetch(req: Request): Promise<Response> } | undefined;
    if (assets) return assets.fetch(request);
    return new Response("Not Found", { status: 404 });
  },
};
