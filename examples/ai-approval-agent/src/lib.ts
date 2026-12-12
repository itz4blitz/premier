// SPDX-License-Identifier: MIT OR Apache-2.0
// Deterministic Stripe & Repository adapters used by the Durable AI Refund Agent Hero Demo

import type { Secret } from "../../../packages/core/src/index.ts";
import type { DoStorageAdapter } from "../../../packages/runtime/src/index.ts";

export interface DemoActivityEvent {
  at: string;
  kind: "ai" | "step" | "wait" | "evict" | "rollback" | "mutate" | "complete";
  detail: string;
}

export const demoLog: DemoActivityEvent[] = [];

/** Stands in for the model call so the demo needs no API key: scores by the amount in the prompt. Replace it with a real provider call. */
export async function riskModel(opts: { prompt?: string }) {
  const highValue = /\$([5-9]\d\d|\d{4,})/.test(opts.prompt ?? "");
  const score = highValue ? 0.68 : 0.14;
  const summary = highValue ? "Elevated amount - manager verification recommended" : "Low fraud risk - normal damaged-item refund";
  demoLog.push({ at: new Date().toISOString(), kind: "ai", detail: `durableGenerate("assess-risk") -> score=${score}` });
  return { output: { score, summary }, costNanos: 120_000n };
}

export const stripe = {
  // This local adapter can reconstruct its own identifier even if the step result was lost.
  holdId(orderId: string, amountCents: number) {
    return `hold_${orderId}_${amountCents}`;
  },
  async hold(secretKey: Secret<string>, orderId: string, amountCents: number, idempotencyKey?: string) {
    // Secret<string> is revealed strictly inside ctx.step and never persisted to SQLite!
    secretKey.expose("stripe-hold");
    const holdId = stripe.holdId(orderId, amountCents);
    demoLog.push({
      at: new Date().toISOString(),
      kind: "step",
      detail: `stripe.hold(${orderId}, $${(amountCents / 100).toFixed(2)}, key=${idempotencyKey?.slice(-18) ?? "auto"}) -> ${holdId}`,
    });
    return { holdId, amountCents, status: "held" };
  },
  async capture(secretKey: Secret<string>, holdId: string, idempotencyKey: string) {
    secretKey.expose("stripe-capture");
    demoLog.push({
      at: new Date().toISOString(),
      kind: "step",
      detail: `stripe.capture(${holdId}, key=${idempotencyKey.slice(-18)}) -> captured`,
    });
    return { holdId, captured: true };
  },
  async release(secretKey: Secret<string>, holdId: string, idempotencyKey: string) {
    secretKey.expose("stripe-release");
    demoLog.push({
      at: new Date().toISOString(),
      kind: "rollback",
      detail: `SAGA LIFO COMPENSATE: stripe.release(${holdId}, key=${idempotencyKey.slice(-18)}) -> funds released`,
    });
    return { holdId, released: true };
  },
};

export const refundRepo = {
  record(first: unknown, second: unknown) {
    // Handles both `ctx.mutate(fn, args)` -> (storage, args) and `onRollback(fn, args)` -> (args, { storage })
    const isMutateOrder = first != null && typeof first === "object" && "exec" in first && typeof (first as DoStorageAdapter).exec === "function";
    const storage = (isMutateOrder
      ? first
      : second && typeof second === "object" && "storage" in second
        ? (second as { storage: DoStorageAdapter }).storage
        : second) as DoStorageAdapter | undefined;
    const rec = (isMutateOrder ? second : first) as { id: string; status: string; reason: string };
    if (storage && typeof storage.exec === "function") {
      storage.exec(
        `CREATE TABLE IF NOT EXISTS demo_refund_audit (tx_id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT NOT NULL)`,
      );
      storage.run(
        `INSERT OR REPLACE INTO demo_refund_audit (tx_id, status, reason) VALUES (?, ?, ?)`,
        [rec.id, rec.status, rec.reason],
      );
    }
    demoLog.push({
      at: new Date().toISOString(),
      kind: rec.status === "rolled_back" ? "rollback" : "mutate",
      detail: `SQLite audit committed: tx=${rec.id.slice(0, 8)} status=${rec.status}`,
    });
    return { recorded: true, status: rec.status };
  },
};
