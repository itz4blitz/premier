// SPDX-License-Identifier: MIT OR Apache-2.0
// The example worker inside real workerd (through miniflare): a SQLite Durable Object, a real alarm, signed RPC over HTTP.

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createPremierClient, PremierRpcError } from "../../../packages/client/src/index.ts";
import { signRpcRequest } from "../../../packages/runtime/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RPC_KEY = "workerd-smoke-hmac-key-0123456789";

test("workerd: the example cell starts a workflow, runs a step, takes an event over RPC, sleeps until a real alarm and returns a result", { timeout: 120_000 }, async () => {
  // The worker as it would be deployed: one ES module, with only the node: built-ins left to the runtime.
  const bundle = await build({
    entryPoints: [path.join(ROOT, "examples", "ai-approval-agent", "src", "worker.ts")],
    bundle: true,
    format: "esm",
    target: "esnext",
    platform: "neutral",
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
      // The same date and flags the example's cloudflare.config.ts deploys with.
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_als"],
      durableObjects: { REFUND_CELL: { className: "RefundCell", useSQLite: true } },
      bindings: { PREMIER_RPC_KEY: RPC_KEY, STRIPE_KEY: "sk_test_workerd_smoke_123" },
    }),
  );
  try {
    const cellId = "smoke";
    const client = createPremierClient({
      baseUrl: "http://example.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, init as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: RPC_KEY, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId }),
    });
    type State = { status: string; waitKind: string | null; wakeAtMs: number | null; wakeCount: number; result?: { status: string; holdId: string; riskScore: number } };
    const executionId = "refund:ord_wd";

    // Start: runs the AI assessment and the hold-funds step, then parks waiting for the manager.
    const started = await client.call<State>("premier.start", [
      { executionId, workflow: "refund-agent", input: { orderId: "ord_wd", amountCents: 4900, reason: "Cracked screen", coolingOffMs: 1500 } },
    ]);
    assert.deepEqual([started.status, started.waitKind], ["RUNNING", "WaitEvent"]);

    // The cell refuses a caller without the key, and one who signed for a different cell.
    const res = await mf.dispatchFetch("http://example.local/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-premier-cell": cellId },
      body: JSON.stringify([{ id: 1, method: "premier.deliverEvent", args: { executionId, eventName: "manager-approval", payload: { approved: true } } }]),
    });
    assert.equal(res.status, 401);
    await res.arrayBuffer();
    const wrongCell = createPremierClient({
      baseUrl: "http://example.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-premier-cell": cellId } } as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: RPC_KEY, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId: "another-cell" }),
    });
    await assert.rejects(
      () => wrongCell.call("premier.status", [{ executionId }]),
      (e: unknown) => e instanceof PremierRpcError && e.status === 401 && e.code === "PREMIER_E_RPC_AUTH_SIG",
    );

    // The approval arrives over RPC; the workflow moves on to its cooling-off sleep.
    const approvedAt = Date.now();
    const approved = await client.call<State>("premier.deliverEvent", [
      { executionId, eventName: "manager-approval", payload: { approved: true, managerId: "mgr_wd" } },
    ]);
    assert.deepEqual([approved.status, approved.waitKind], ["RUNNING", "Sleep"]);
    assert.ok(approved.wakeAtMs! >= approvedAt + 1000, "the sleep is ahead of us");

    // Nothing but the Durable Object's own alarm can finish it: status reads do not drive the workflow.
    let state = approved;
    const deadline = Date.now() + 30_000;
    while (state.status === "RUNNING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      state = await client.call<State>("premier.status", [{ executionId }]);
    }
    assert.equal(state.status, "COMPLETED");
    assert.ok(Date.now() >= approved.wakeAtMs!, "it did not finish before the sleep was over");
    assert.equal(state.wakeCount, 3, "three turns: start, event, alarm");
    assert.deepEqual([state.result?.status, state.result?.holdId], ["refunded", "hold_ord_wd_4900"]);
    assert.equal(typeof state.result?.riskScore, "number");
  } finally {
    await mf.dispose();
  }
});
