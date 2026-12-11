// SPDX-License-Identifier: MIT OR Apache-2.0
// create-premier - writes a small Premier project that compiles, tests and deploys as is.

import fs from "node:fs";
import path from "node:path";

// Every Premier package is released at one version, so the project asks for the version of this package.
const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };

const CELL = `import { premier } from "@premierdev/core";
import { durableGenerate } from "@premierdev/ai";
import { riskModel, stripe } from "./lib.ts";

// A refund that holds the money, waits up to a week for a manager, and releases the hold if they say no.
// Compile it with the "compile" script; the Worker and the test import the compiled module.
export interface RefundRequest {
  orderId: string;
  amountCents: number;
  reason: string;
}

export const RefundAgent = premier.durable({ name: "refund-agent" }, async (ctx, req: RefundRequest) => {
  const stripeKey = ctx.secret("STRIPE_KEY");
  const risk = await durableGenerate<{ score: number; summary: string }>(ctx, "assess-risk", {
    prompt: \`Score a refund of \${req.amountCents} cents on \${req.orderId}: \${req.reason}\`,
    provider: riskModel,
  });
  const hold = await ctx.step("hold-funds", {
    retry: { maxAttempts: 3 },
    run: ({ idempotencyKey, secret }) => stripe.hold(secret(stripeKey), req.orderId, req.amountCents, idempotencyKey),
    compensate: async (h, { secret }) => {
      await stripe.release(secret(stripeKey), h.holdId);
    },
  });
  const decision = await ctx.waitEvent<{ approved: boolean }>("await-mgr", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("Manager declined");
  await ctx.step("capture", ({ secret }) => stripe.capture(secret(stripeKey), hold.holdId));
  return { status: "refunded", holdId: hold.holdId, riskScore: risk.score };
});
`;

const LIB = `// Stand-ins, so the project runs with no accounts and no keys. Replace each with the real call.
import type { Secret } from "@premierdev/core";

/** Every hold and what became of it. The test reads this. */
export const holds = new Map<string, "held" | "captured" | "released">();

export const stripe = {
  async hold(key: Secret<string>, orderId: string, amountCents: number, idempotencyKey: string) {
    key.expose("stripe-hold"); // the API key a real request would send, with idempotencyKey as its Idempotency-Key
    const holdId = \`h_\${orderId}\`;
    holds.set(holdId, "held");
    return { holdId, amountCents, idempotencyKey };
  },
  async capture(key: Secret<string>, holdId: string) {
    key.expose("stripe-capture");
    holds.set(holdId, "captured");
    return { holdId };
  },
  async release(key: Secret<string>, holdId: string) {
    key.expose("stripe-release");
    holds.set(holdId, "released");
    return { holdId };
  },
};

/** Stands in for the model call. Premier stores what it returns, so a refund calls it once however often it resumes. */
export async function riskModel(opts: { prompt?: string }) {
  return { output: { score: 0.1, summary: \`Low risk (\${opts.prompt?.length ?? 0} characters assessed)\` }, costNanos: 120_000n };
}
`;

const WORKER = `import { createPremierCellClass, createPremierWorkerHandler, type KeyRing } from "@premierdev/runtime";
import { RefundAgent } from "./generated/refund.compiled.ts";

const rpcKeyRing = (env: Record<string, unknown>): KeyRing | undefined =>
  typeof env.PREMIER_RPC_KEY === "string" && env.PREMIER_RPC_KEY ? { activeKid: "k1", keys: { k1: env.PREMIER_RPC_KEY } } : undefined;

// The Durable Object that runs the workflow. Callers of POST /_premier/rpc must sign their requests with
// PREMIER_RPC_KEY (see signRpcRequest in @premierdev/runtime); until that secret is set, every call is answered 401.
export const RefundCell = createPremierCellClass({
  workflows: [RefundAgent],
  rpcKeyRing,
});

// The Worker: checks the signature, then forwards the request to the cell named by its x-premier-cell header.
export default createPremierWorkerHandler({ cellBindingName: "REFUND_CELL", rpcKeyRing });
`;

const TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestRuntime } from "@premierdev/testing";
import { RefundAgent } from "../src/generated/refund.compiled.ts";
import { holds } from "../src/lib.ts";

test("an approved refund is captured, even when the cell is evicted while it waits", async () => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  const refund = await rt.start(RefundAgent, { orderId: "ord_1", amountCents: 2500, reason: "Arrived late" });
  assert.equal(holds.get("h_ord_1"), "held");

  await rt.clock.advance("2d");
  await rt.simulateEviction(refund); // everything in memory is gone; the workflow continues from storage
  await rt.deliverEvent(refund, "manager-approval", { approved: true });

  assert.deepEqual(await refund.result(), { status: "refunded", holdId: "h_ord_1", riskScore: 0.1 });
  assert.equal(holds.get("h_ord_1"), "captured");
  rt.close();
});

test("a declined refund releases the hold", async () => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  const refund = await rt.start(RefundAgent, { orderId: "ord_2", amountCents: 9900, reason: "Changed my mind" });
  await rt.simulateEviction(refund);
  await rt.deliverEvent(refund, "manager-approval", { approved: false });

  await assert.rejects(() => refund.result(), /Manager declined/);
  assert.equal(holds.get("h_ord_2"), "released");
  rt.close();
});
`;

const cloudflareConfig = (name: string) => `// Cloudflare configuration (cf 1.0): "cf dev" runs the Worker locally, "cf deploy" ships it.
// Before deploying, set the two secrets it reads: cf secret put STRIPE_KEY, cf secret put PREMIER_RPC_KEY.
import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

const name = ${JSON.stringify(name)};

export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    exports: {
      RefundCell: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      REFUND_CELL: bindings.durableObject({ worker: name, exportName: "RefundCell" }),
    },
  },
});
`;

/** Write the project into `targetDir`, which must be missing or empty. Returns the files it wrote. */
export function scaffoldProject(
  targetDir: string,
  { projectName = path.basename(path.resolve(targetDir)) }: { projectName?: string } = {},
): { targetDir: string; files: string[] } {
  // The name becomes the package name and the Worker name, and both only take this form.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(projectName)) {
    throw new Error(`"${projectName}" cannot be a project name: use lowercase letters, digits and dashes, or pass --name <name>`);
  }
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    throw new Error(`${targetDir} is not empty`);
  }

  const compile = "premier compile src/refund.cell.ts -o src/generated/refund.compiled.ts";
  const pkg = {
    name: projectName,
    private: true,
    version: "0.0.0",
    type: "module",
    engines: { node: ">=24.0.0" },
    scripts: {
      check: "premier check src/refund.cell.ts",
      compile,
      // The test and the Worker import the compiled module, so both compile first: a fresh scaffold has none yet.
      test: `${compile} && node --test test/refund.test.ts`,
      typecheck: `${compile} && tsc --noEmit`,
      dev: `${compile} && cf dev`,
      deploy: `${compile} && cf deploy`,
    },
    dependencies: {
      "@premierdev/ai": `^${version}`,
      "@premierdev/core": `^${version}`,
      "@premierdev/runtime": `^${version}`,
    },
    devDependencies: {
      "@premierdev/cli": `^${version}`,
      "@premierdev/testing": `^${version}`,
      "@types/node": "^24.0.0",
      cf: "^1.0.0",
      typescript: "^5.9.3",
    },
  };

  const tsconfig = {
    compilerOptions: {
      target: "ES2024",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true,
      types: ["node"],
    },
    include: ["src", "test", "cloudflare.config.ts"],
  };

  const files: Record<string, string> = {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    ".gitignore": "node_modules/\n.dev.vars\n\n# src/generated/ is what `premier compile` writes from src/*.cell.ts; every script compiles first.\n# Commit it to review what will run, or uncomment the next line to leave it out of git.\n# src/generated/\n",
    // Without this, `pnpm install` exits 1: cf brings workerd, whose install script pnpm refuses until it is allowed.
    "pnpm-workspace.yaml": "# pnpm runs a dependency's install script only when it is allowed here. cf needs workerd's.\nallowBuilds:\n  workerd: true\n",
    "cloudflare.config.ts": cloudflareConfig(projectName),
    "tsconfig.json": JSON.stringify(tsconfig, null, 2) + "\n",
    "src/refund.cell.ts": CELL,
    "src/lib.ts": LIB,
    "src/worker.ts": WORKER,
    "test/refund.test.ts": TEST,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(targetDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(targetDir, rel), content);
  }
  return { targetDir, files: Object.keys(files) };
}
