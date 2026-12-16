// SPDX-License-Identifier: MIT OR Apache-2.0
import { premier } from "@premierdev/core";

export const approval = premier.durable(
  { name: "approval" },
  async (ctx, order: { id: string }) => {
    const requestedAt = await ctx.now();
    const decision = await ctx.waitEvent<{ approved: boolean }>(
      "review", "manager-approval", { timeout: "7d" },
    );
    return { orderId: order.id, requestedAt, approved: decision.approved };
  },
);
