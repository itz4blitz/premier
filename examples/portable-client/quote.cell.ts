// SPDX-License-Identifier: MIT OR Apache-2.0
import { premier } from "../../packages/core/src/index.ts";

// Compile and register this once on the durable host. The HTTP functions only call it.
export const Quote = premier.durable({ name: "quote" }, async (ctx, input: { units: number }) => {
  return await ctx.step("price", () => ({ cents: input.units * 125 }));
});
