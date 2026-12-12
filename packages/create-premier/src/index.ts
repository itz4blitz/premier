// SPDX-License-Identifier: MIT OR Apache-2.0
// create-premier - writes a small Premier project that compiles, tests and deploys as is.

import fs from "node:fs";
import path from "node:path";

// Every Premier package is released at one version, so the project asks for the version of this package.
const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };

const CELL = `import { premier } from "@premierdev/core";
import { durableGenerate } from "@premierdev/ai";
import { riskModel, stripe } from "./lib.ts";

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
  // Rollback can look up a lost receipt by this key.
  const holdKey = "hold:" + req.orderId + ":" + ctx.uuid();
  const hold = await ctx.step("hold-funds", {
    idempotencyKey: holdKey,
    retry: { maxAttempts: 3 },
    run: ({ idempotencyKey, secret }) => stripe.hold(secret(stripeKey), req.orderId, req.amountCents, idempotencyKey),
    compensate: async (receipt, { idempotencyKey, resultUnavailable, secret }) => {
      const key = secret(stripeKey);
      const holdId = resultUnavailable || !receipt ? await stripe.findHoldId(key, holdKey) : receipt.holdId;
      await stripe.release(key, holdId, idempotencyKey);
    },
  });
  const decision = await ctx.waitEvent<{ approved: boolean }>("await-mgr", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("Manager declined");
  await ctx.step("capture", ({ idempotencyKey, secret }) => stripe.capture(secret(stripeKey), hold.holdId, idempotencyKey));
  return { status: "refunded", holdId: hold.holdId, riskScore: risk.score };
});
`;

const LIB = `import type { Secret } from "@premierdev/core";

// Demo only. In production the provider must persist receipts and deduplicate writes.
type HoldState = "held" | "captured" | "released";
export const holds = new Map<string, HoldState>();
const requests = new Map<string, { holdId: string; state: HoldState; amountCents?: number }>();

function record(idempotencyKey: string, holdId: string, state: HoldState, amountCents?: number) {
  const prior = requests.get(idempotencyKey);
  if (prior) {
    if (prior.holdId !== holdId || prior.state !== state || prior.amountCents !== amountCents) {
      throw new Error("Idempotency key reused for a different request");
    }
    return;
  }
  if (state === "held" ? holds.has(holdId) : holds.get(holdId) !== "held") {
    throw new Error("Invalid payment transition");
  }
  requests.set(idempotencyKey, { holdId, state, amountCents });
  holds.set(holdId, state);
}

export const stripe = {
  async hold(key: Secret<string>, orderId: string, amountCents: number, idempotencyKey: string) {
    key.expose("stripe-hold");
    const holdId = \`h_\${orderId}\`;
    record(idempotencyKey, holdId, "held", amountCents);
    return { holdId, amountCents, idempotencyKey };
  },
  async findHoldId(key: Secret<string>, holdKey: string) {
    key.expose("stripe-lookup");
    const receipt = requests.get(holdKey);
    if (receipt?.state !== "held") throw new Error("Cannot confirm the original hold");
    return receipt.holdId;
  },
  async capture(key: Secret<string>, holdId: string, idempotencyKey: string) {
    key.expose("stripe-capture");
    record(idempotencyKey, holdId, "captured");
    return { holdId };
  },
  async release(key: Secret<string>, holdId: string, idempotencyKey: string) {
    key.expose("stripe-release");
    record(idempotencyKey, holdId, "released");
    return { holdId };
  },
};

// Local model stub.
export async function riskModel(opts: { prompt?: string }) {
  return { output: { score: 0.1, summary: \`Low risk (\${opts.prompt?.length ?? 0} characters assessed)\` }, costNanos: 120_000n };
}
`;

const WORKER = `import { createPremierCellClass, createPremierWorkerHandler, type KeyRing } from "@premierdev/runtime";
import { RefundAgent } from "../.premier/generated/RefundCell.compiled.ts";

const rpcKeyRing = (env: Record<string, unknown>): KeyRing | undefined =>
  typeof env.PREMIER_RPC_KEY === "string" && env.PREMIER_RPC_KEY ? { activeKid: "k1", keys: { k1: env.PREMIER_RPC_KEY } } : undefined;

// Sign RPC with PREMIER_RPC_KEY. Missing keys return 401.
export const RefundCell = createPremierCellClass({
  workflows: [RefundAgent],
  rpcKeyRing,
});

export default createPremierWorkerHandler({ cellBindingName: "REFUND_CELL", rpcKeyRing });
`;

const TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestRuntime } from "@premierdev/testing";
import { RefundAgent } from "../.premier/generated/RefundCell.compiled.ts";
import { holds, stripe } from "../src/lib.ts";

test("capture after eviction", async () => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  const refund = await rt.start(RefundAgent, { orderId: "ord_1", amountCents: 2500, reason: "Arrived late" }, { executionId: "refund:ord_1" });
  assert.equal(holds.get("h_ord_1"), "held");

  await rt.clock.advance("2d");
  await rt.simulateEviction(refund);
  await rt.deliverEvent(refund, "manager-approval", { approved: true });

  assert.deepEqual(await refund.result(), { status: "refunded", holdId: "h_ord_1", riskScore: 0.1 });
  assert.equal(holds.get("h_ord_1"), "captured");
  rt.close();
});

test("release on decline", async () => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  const refund = await rt.start(RefundAgent, { orderId: "ord_2", amountCents: 9900, reason: "Changed my mind" }, { executionId: "refund:ord_2" });
  await rt.simulateEviction(refund);
  await rt.deliverEvent(refund, "manager-approval", { approved: false });

  await assert.rejects(() => refund.result(), /Manager declined/);
  assert.equal(holds.get("h_ord_2"), "released");
  rt.close();
});

test("release after receipt loss and eviction", async (t) => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  t.after(() => rt.close());
  const hold = stripe.hold;
  t.mock.method(stripe, "hold", async (...args: Parameters<typeof hold>) => ({
    ...await hold(...args),
    readReceipt: () => "functions cannot be checkpointed",
  }));
  rt.setCrashHook("after-step:hold-funds", () => {
    throw Object.assign(new Error("evicted"), { code: "INJECTED_CRASH" });
  });
  const refund = await rt.start(RefundAgent, { orderId: "ord_3", amountCents: 500, reason: "Damaged" }, { executionId: "refund:ord_3" });
  assert.equal(holds.get("h_ord_3"), "held");
  await rt.simulateEviction(refund);
  await assert.rejects(() => refund.result(), /cannot be checkpointed/);
  assert.equal(holds.get("h_ord_3"), "released");
});
`;

const premierConfig = (name: string) => `import type { PremierConfig } from "@premierdev/cli";

export default {
  appId: ${JSON.stringify(name)},
  entrypoint: "./src/worker.ts",
  cells: [{ className: "RefundCell", binding: "REFUND_CELL", entry: "./src/refund.cell.ts" }],
} satisfies PremierConfig;
`;

const CLOUDFLARE_CONFIG = `// Edit premier.config.ts and run premier build. Set STRIPE_KEY and PREMIER_RPC_KEY in .dev.vars locally.
export { default } from "./.premier/generated/cloudflare.config.ts";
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

  const build = "premier build";
  const pkg = {
    name: projectName,
    private: true,
    version: "0.0.0",
    type: "module",
    engines: { node: ">=24.0.0" },
    scripts: {
      check: "premier check src/refund.cell.ts",
      compile: build,
      build,
      doctor: "premier doctor",
      // The test and the Worker import the compiled module, so both compile first: a fresh scaffold has none yet.
      test: `${build} && node --test test/refund.test.ts`,
      typecheck: `${build} && tsc --noEmit`,
      dev: `${build} && cf dev`,
      deploy: `${build} && cf deploy`,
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
    include: ["src", "test", "cloudflare.config.ts", "premier.config.ts"],
  };

  const files: Record<string, string> = {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    ".gitignore": "node_modules/\n.dev.vars\n.cloudflare/\n.premier/generated/\n",
    // Without this, `pnpm install` exits 1: cf brings workerd, whose install script pnpm refuses until it is allowed.
    "pnpm-workspace.yaml": "# pnpm runs a dependency's install script only when it is allowed here. cf needs workerd's.\nallowBuilds:\n  workerd: true\n",
    "premier.config.ts": premierConfig(projectName),
    "cloudflare.config.ts": CLOUDFLARE_CONFIG,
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
