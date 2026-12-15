// SPDX-License-Identifier: MIT OR Apache-2.0
// Keep full cells, the preview worker and native replay on the exact same fixture.
import { harnessImport } from "../tests/e2e/compiler/harness.ts";

export const source = `
import { premier } from "${harnessImport("packages/core/src/index.ts")}";
export const Chain = premier.durable({ name: "host-chain" }, async (ctx, input: { steps: number }) => {
  let total = 0;
  for (let i = 0; i < input.steps; i++) {
    const item = await ctx.step("work", () => ({ index: i, tag: "step-" + i, checksum: (i * 2654435761) >>> 0 }));
    total = (total + item.checksum) >>> 0;
  }
  const gate = await ctx.waitEvent<{ bonus: number }>("resume", "go");
  return await ctx.step("final", () => ({ steps: input.steps, total: (total + gate.bonus) >>> 0 }));
});
`;
