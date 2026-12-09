// SPDX-License-Identifier: MIT OR Apache-2.0
// create-premier — Zero-dependency 60-second TTFD project scaffolder (<= 6 kB gzip)

import fs from "node:fs";
import path from "node:path";

export function scaffoldProject(
  targetDir: string,
  { projectName = path.basename(targetDir) }: { projectName?: string } = {},
): { targetDir: string; files: string[] } {
  fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "test"), { recursive: true });

  const pkg = {
    name: projectName,
    private: true,
    type: "module",
    scripts: {
      dev: "cf dev",
      deploy: "cf deploy",
      check: "premier check src/refund.cell.ts --json",
      build: "premier compile src/refund.cell.ts -o dist/refund.cell.ts",
      test: "node --test test/refund.test.ts",
    },
  };

  const cfConfig = `// Cloudflare CLI (cf 1.0 GA) typed configuration
import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./dist/refund.cell.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: ${JSON.stringify(projectName)},
    entrypoint,
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_als"],
    exports: {
      RefundAgentCell: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      REFUND_AGENT: bindings.durableObject({
        worker: ${JSON.stringify(projectName)},
        exportName: "RefundAgentCell",
      }),
    },
  },
});
`;

  const cellSrc = `import { premier } from "@premier/core";
import { durableGenerate } from "@premier/ai";

export const RefundAgent = premier.durable({ name: "refund-agent" }, async (ctx, req) => {
  const txId = ctx.uuid();
  const stripeKey = ctx.secret("STRIPE_KEY");
  const risk = await durableGenerate(ctx, "assess-risk", {
    model: "claude-sonnet-4-5",
    prompt: \`Score refund $\${req.amountCents / 100} on \${req.orderId}: \${req.reason}\`,
  });
  const hold = await ctx.step("hold-funds", {
    retry: { maxAttempts: 3 },
    run: ({ idempotencyKey, secret }) => stripe.hold(secret(stripeKey), req.orderId, req.amountCents, idempotencyKey),
    compensate: (h, { secret }) => stripe.release(secret(stripeKey), h.holdId),
  });
  const decision = await ctx.waitEvent("await-mgr", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("Manager declined");
  await ctx.step("capture", ({ secret }) => stripe.capture(secret(stripeKey), hold.holdId));
  return { status: "refunded", txId, holdId: hold.holdId, riskScore: risk.score };
});
`;

  fs.writeFileSync(path.join(targetDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  fs.writeFileSync(path.join(targetDir, "cloudflare.config.ts"), cfConfig);
  fs.writeFileSync(path.join(targetDir, "src", "refund.cell.ts"), cellSrc);
  return { targetDir, files: ["package.json", "cloudflare.config.ts", "src/refund.cell.ts"] };
}
