// SPDX-License-Identifier: MIT OR Apache-2.0
// Premier's side of the comparison. tests/e2e/runtime/guarded-dispatch.test.ts compiles the approval too.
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

export const source = historyApprovalSource + `
  export const Steps = premier.durable({name: "pg-steps"}, async (ctx, count) => {
    let n = 0;
    for (let i = 0; i < count; i++) {
      const value = await ctx.step("effect", s => provider(s.idempotencyKey, n));
      n = value;
    }
    return n;
  });
  import { provider } from "./bindings.ts";
`;

// Compiled modules may not read globals, so each process hands its provider to this sibling module.
export const bindings = `
  export let provider: (key: string, n: number, attempt?: number) => Promise<number>;
  export function bind(fn: typeof provider) { provider = fn; }
`;
