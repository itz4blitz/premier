// SPDX-License-Identifier: MIT OR Apache-2.0
// Hero Demo App - Durable AI Refund Agent (V0_1_IMPLEMENTATION_BLUEPRINT §4.1)

import { premier } from "@premierdev/core";
import { durableGenerate } from "@premierdev/ai";
import { refundRepo, riskModel, stripe } from "./lib.ts";

export interface RefundRequest {
  orderId: string;
  amountCents: number;
  reason: string;
  coolingOffMs?: number;
}

export const RefundAgent = premier.durable(
  {
    name: "refund-agent",
  },
  async (ctx, req: RefundRequest) => {
    const txId = ctx.uuid();
    const stripeKey = ctx.secret("STRIPE_KEY");
    const risk = await durableGenerate(ctx, "assess-risk", {
      model: "claude-sonnet-4-5",
      prompt: `Score refund $${req.amountCents / 100} on ${req.orderId}: ${req.reason}`,
      provider: riskModel,
    });
    const hold = await ctx.step("hold-funds", {
      retry: { maxAttempts: 3 },
      run: ({ idempotencyKey, secret }) =>
        stripe.hold(secret(stripeKey), req.orderId, req.amountCents, idempotencyKey),
      compensate: (h, { secret, idempotencyKey }) =>
        stripe.release(secret(stripeKey), h?.holdId ?? stripe.holdId(req.orderId, req.amountCents), idempotencyKey),
    });
    ctx.onRollback("audit-rollback", refundRepo.record, {
      id: txId,
      status: "rolled_back",
      reason: risk.summary,
    });
    const decision = await ctx.waitEvent<{ approved: boolean }>("await-mgr", "manager-approval", { timeout: "7d" });
    if (!decision.approved) throw new Error("Manager declined");
    // Optional pause between approval and capture: the cell sleeps, and its alarm wakes it.
    if (req.coolingOffMs) await ctx.sleep("cooling-off", req.coolingOffMs);
    await ctx.step("capture", ({ secret, idempotencyKey }) => stripe.capture(secret(stripeKey), hold.holdId, idempotencyKey));
    await ctx.mutate("audit-refund", refundRepo.record, {
      id: txId,
      status: "refunded",
      reason: risk.summary,
    });
    return { status: "refunded" as const, txId, holdId: hold.holdId, riskScore: risk.score };
  },
);
