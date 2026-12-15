// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";

// Use the same compiled workflow for every history depth and both peer SDKs.
// Only a running total has to survive the wait, never an array of prior outputs.
export const historyCases = [{ priorSteps: 0, count: 1 }, { priorSteps: 16, count: 1 }];
export const historyApprovalSource = `
  export const Approval = premier.durable({name: "pg-approval-history"}, async (ctx, priorSteps) => {
    let n = 0;
    for (let i = 0; i < priorSteps; i++) {
      const value = await ctx.step("effect", s => provider(s.idempotencyKey, n, s.attempt));
      n = value;
    }
    const event = await ctx.waitEvent("approval");
    n = n + event.amount;
    const result = await ctx.step("effect", s => provider(s.idempotencyKey, n, s.attempt));
    return result;
  });
`;

// The total callback count and unique outputs are checked again after timing.
export function checkPriorSteps(priorSteps: number, calls: number, effects: Map<string, number>) {
  assert.equal(calls, priorSteps);
  assert.deepEqual([...effects.values()], Array.from({ length: priorSteps }, (_, i) => i + 1));
}
