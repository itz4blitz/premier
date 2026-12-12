// SPDX-License-Identifier: MIT OR Apache-2.0
// Compile-only regression. The normal step result is present, but its compensation can lose the receipt.
import type { DurableContext, DurablePromise } from "../src/index.ts";

declare const ctx: DurableContext;
const completed: DurablePromise<{ holdId: string }> = ctx.step("hold", {
  run: async () => ({ holdId: "h1" }),
  compensate(receipt, context) {
    // @ts-expect-error A successful provider call can return an uncheckpointable receipt.
    receipt.holdId;
    if (context.resultUnavailable || receipt === undefined) return;
    return receipt.holdId.toUpperCase();
  },
});
void completed;
