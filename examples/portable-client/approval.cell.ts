// SPDX-License-Identifier: MIT OR Apache-2.0
import { premier } from "../../packages/core/src/index.ts";

export const Approval = premier.durable({ name: "approval" }, async ctx => {
  const event = await ctx.waitEvent<{ units: number }>("approval", "approved");
  const quote = await ctx.step("price", () => ({ cents: event.units * 125 }));
  await ctx.sleep("cooling-off", "1m");
  return quote;
});
