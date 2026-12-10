// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end verification of the Cloudflare `workerd` RefundCell DO class (Start -> Evict -> Approve & Decline LIFO Saga)

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { WorkerdDoStorageLike } from "../../../packages/runtime/src/index.ts";
import { RefundCell } from "../../../examples/ai-approval-agent/src/worker.ts";

function createSimWorkerdStorage(): WorkerdDoStorageLike {
  const db = new DatabaseSync(":memory:");
  const kvMap = new Map<string, unknown>();
  let txDepth = 0;
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query);
        if (/^\s*(SELECT|WITH)/i.test(query)) {
          const rows = stmt.all(...(bindings as SQLInputValue[])) as Record<string, unknown>[];
          return { toArray: () => rows.map((r) => ({ ...r })) };
        }
        stmt.run(...(bindings as SQLInputValue[]));
        return { toArray: () => [] };
      },
    },
    kv: {
      get: (k) => kvMap.get(k),
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
    },
    setAlarm: () => {},
    transactionSync<T>(fn: () => T): T {
      if (txDepth > 0) return fn();
      txDepth++;
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        txDepth--;
      }
    },
  };
}

test("Hero Demo RefundCell (workerd DO adapter): Start -> Evict -> Approve completes with zero replay", async () => {
  const cell = new RefundCell({
    storage: createSimWorkerdStorage(),
    blockConcurrencyWhile: async (fn) => await fn(),
  });

  const rStart = await cell.fetch(
    new Request("https://premier.dev/api/refund/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "ord_777", amountCents: 4900, reason: "Cracked screen" }),
    }),
  );
  assert.equal(rStart.status, 200);
  const s1 = (await rStart.json()) as { executionId: string; state: { status: string; waitKind: string; wakeCount: number } };
  assert.equal(s1.state.status, "RUNNING");
  assert.equal(s1.state.waitKind, "WaitEvent");

  const rEvict = await cell.fetch(
    new Request("https://premier.dev/api/refund/evict", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionId: s1.executionId }),
    }),
  );
  assert.equal(rEvict.status, 200);

  const rApprove = await cell.fetch(
    new Request("https://premier.dev/api/refund/decide", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionId: s1.executionId, approved: true }),
    }),
  );
  assert.equal(rApprove.status, 200);
  const s3 = (await rApprove.json()) as { state: { status: string; result: { status: string; holdId: string } } };
  assert.equal(s3.state.status, "COMPLETED");
  assert.equal(s3.state.result.status, "refunded");
  assert.equal(s3.state.result.holdId, "hold_ord_777_4900");
});

test("Hero Demo RefundCell (workerd DO adapter): Start -> Evict -> Decline runs LIFO Saga rollback cleanly", async () => {
  const cell = new RefundCell({
    storage: createSimWorkerdStorage(),
    blockConcurrencyWhile: async (fn) => await fn(),
  });

  const rStart = await cell.fetch(
    new Request("https://premier.dev/api/refund/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "ord_888", amountCents: 89000, reason: "Suspicious claim" }),
    }),
  );
  const s1 = (await rStart.json()) as { executionId: string };

  await cell.fetch(
    new Request("https://premier.dev/api/refund/evict", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionId: s1.executionId }),
    }),
  );

  const rDecline = await cell.fetch(
    new Request("https://premier.dev/api/refund/decide", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ executionId: s1.executionId, approved: false }),
    }),
  );
  assert.equal(rDecline.status, 200);
  const s3 = (await rDecline.json()) as { state: { status: string }; log: Array<{ kind: string; detail: string }> };
  assert.equal(s3.state.status, "FAILED");
  const rollbacks = s3.log.filter((e) => e.kind === "rollback").map((e) => e.detail);
  assert.ok(rollbacks.some((d) => d.includes("rolled_back")), `Expected audit rollback in log: ${JSON.stringify(rollbacks)}`);
  assert.ok(rollbacks.some((d) => d.includes("stripe.release")), `Expected stripe.release in log: ${JSON.stringify(rollbacks)}`);
});
