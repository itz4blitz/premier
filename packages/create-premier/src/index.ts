// SPDX-License-Identifier: MIT OR Apache-2.0
// create-premier - writes a small Premier project that compiles, tests and deploys as is.

import fs from "node:fs";
import path from "node:path";

// The starter shares the generator's Premier version and Node range, including the cf CLI's requirements.
const { version, engines } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as {
  version: string;
  engines: { node: string };
};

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
  const risk: { score: number; summary: string } = await durableGenerate<{ score: number; summary: string }>(ctx, "assess-risk", {
    prompt: \`Score a refund of \${req.amountCents} cents on \${req.orderId}: \${req.reason}\`,
    provider: riskModel,
  });
  // Rollback can look up a lost receipt by this key.
  const holdKey: string = "hold:" + req.orderId + ":" + ctx.uuid();
  const hold: { holdId: string } = await ctx.step("hold-funds", {
    idempotencyKey: holdKey,
    retry: { maxAttempts: 3 },
    compensateOnAmbiguousTimeout: true,
    run: async ({ idempotencyKey, secret }) => {
      const held: { holdId: string } = await stripe.hold(secret(stripeKey), req.orderId, req.amountCents, idempotencyKey);
      return held;
    },
    compensate: async (receipt, { idempotencyKey, resultUnavailable, secret }) => {
      const key = secret(stripeKey);
      const holdId = resultUnavailable || !receipt ? await stripe.findHoldId(key, holdKey) : receipt.holdId;
      await stripe.release(key, holdId, idempotencyKey);
    },
  });
  const decision = await ctx.waitEvent<{ approved: boolean }>("await-mgr", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("Manager declined");
  await ctx.step("capture", async ({ idempotencyKey, secret }) => {
    await stripe.capture(secret(stripeKey), hold.holdId, idempotencyKey);
  });
  return { status: "refunded", holdId: hold.holdId, riskScore: risk.score };
});
`;

const LIB = `import type { Secret } from "@premierdev/core";

// Stateless demo. Real providers must persist receipts, deduplicate writes,
// reject key conflicts and confirm the hold before release.
const demoHoldId = (holdKey: string) => "h_" + holdKey;

export const stripe = {
  async hold(key: Secret<string>, orderId: string, amountCents: number, idempotencyKey: string) {
    key.expose("stripe-hold");
    return { holdId: demoHoldId(idempotencyKey), orderId, amountCents, idempotencyKey };
  },
  async findHoldId(key: Secret<string>, holdKey: string) {
    key.expose("stripe-lookup");
    return demoHoldId(holdKey);
  },
  async capture(key: Secret<string>, holdId: string, idempotencyKey: string) {
    key.expose("stripe-capture");
    return { holdId, idempotencyKey, status: "captured" };
  },
  async release(key: Secret<string>, holdId: string, idempotencyKey: string) {
    key.expose("stripe-release");
    return { holdId, idempotencyKey, status: "released" };
  },
};

export async function riskModel(opts: { prompt?: string }) {
  return { output: { score: 0.1, summary: \`Low risk (\${opts.prompt?.length ?? 0} characters assessed)\` }, costNanos: 120_000n };
}
`;

const WORKER = `import { createPremierCellClass, createPremierWorkerHandler, PRODUCTION_CIRCUIT_BREAKERS, type KeyRing } from "@premierdev/runtime";
import { RefundAgent } from "../.premier/generated/RefundCell.compiled.ts";

const rpcKeyRing = (env: Record<string, unknown>): KeyRing | undefined =>
  typeof env.PREMIER_RPC_KEY === "string" && env.PREMIER_RPC_KEY ? { activeKid: "k1", keys: { k1: env.PREMIER_RPC_KEY } } : undefined;

// Unsigned calls return 401.
export const RefundCell = createPremierCellClass({
  ...PRODUCTION_CIRCUIT_BREAKERS,
  secretNames: ["STRIPE_KEY"],
  workflows: [RefundAgent],
  rpcKeyRing,
});

export default createPremierWorkerHandler({ cellBindingName: "REFUND_CELL", rpcKeyRing });
`;

const TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestRuntime } from "@premierdev/testing";
import { RefundAgent } from "../.premier/generated/RefundCell.compiled.ts";
import { stripe } from "../src/lib.ts";

test("capture after eviction", async (t) => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  t.after(() => rt.close());
  const hold = t.mock.method(stripe, "hold");
  const capture = t.mock.method(stripe, "capture");
  const refund = await rt.start(RefundAgent, { orderId: "ord_1", amountCents: 2500, reason: "Arrived late" }, { executionId: "refund:ord_1" });
  assert.equal(capture.mock.callCount(), 0);

  await rt.clock.advance("2d");
  await rt.simulateEviction(refund);
  await rt.deliverEvent(refund, "manager-approval", { approved: true });

  assert.equal(hold.mock.callCount(), 1);
  const holdId = "h_" + hold.mock.calls[0].arguments[3];
  assert.deepEqual(await refund.result(), { status: "refunded", holdId, riskScore: 0.1 });
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(capture.mock.calls[0].arguments[1], holdId);
});

test("release on decline", async (t) => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  t.after(() => rt.close());
  const hold = t.mock.method(stripe, "hold");
  const release = t.mock.method(stripe, "release");
  const capture = t.mock.method(stripe, "capture");
  const refund = await rt.start(RefundAgent, { orderId: "ord_2", amountCents: 9900, reason: "Changed my mind" }, { executionId: "refund:ord_2" });
  await rt.simulateEviction(refund);
  await rt.deliverEvent(refund, "manager-approval", { approved: false });

  await assert.rejects(() => refund.result(), /Manager declined/);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(release.mock.calls[0].arguments[1], "h_" + hold.mock.calls[0].arguments[3]);
});

test("release after receipt loss and eviction", async (t) => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  t.after(() => rt.close());
  const hold = stripe.hold;
  const lookup = t.mock.method(stripe, "findHoldId");
  const release = t.mock.method(stripe, "release");
  const placed = t.mock.method(stripe, "hold", async (...args: Parameters<typeof hold>) => ({
    ...await hold(...args),
    readReceipt: () => "functions cannot be checkpointed",
  }));
  rt.setCrashHook("after-step:hold-funds", () => {
    throw Object.assign(new Error("evicted"), { code: "INJECTED_CRASH" });
  });
  const refund = await rt.start(RefundAgent, { orderId: "ord_3", amountCents: 500, reason: "Damaged" }, { executionId: "refund:ord_3" });
  assert.equal(release.mock.callCount(), 0);
  await rt.simulateEviction(refund);
  await assert.rejects(() => refund.result(), /cannot be checkpointed/);
  const holdKey = placed.mock.calls[0].arguments[3];
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(lookup.mock.calls[0].arguments[1], holdKey);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(release.mock.calls[0].arguments[1], "h_" + holdKey);
  assert.notEqual(release.mock.calls[0].arguments[2], holdKey);
});

test("reconcile an ambiguous hold when all three provider responses time out", async (t) => {
  const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_example" } });
  t.after(() => rt.close());
  const original = stripe.hold;
  const placed = t.mock.method(stripe, "hold", async (...args: Parameters<typeof original>) => {
    await original(...args);
    throw Object.assign(new Error("reply lost"), { code: "ETIMEDOUT" });
  });
  const lookup = t.mock.method(stripe, "findHoldId");
  const release = t.mock.method(stripe, "release");
  const refund = await rt.start(RefundAgent, { orderId: "ord_4", amountCents: 900, reason: "Delayed" });
  await assert.rejects(() => refund.result(), /reply lost/);
  assert.equal(placed.mock.callCount(), 3);
  const key = placed.mock.calls[0].arguments[3];
  assert.ok(placed.mock.calls.every(call => call.arguments[3] === key));
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(lookup.mock.calls[0].arguments[1], key);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(release.mock.calls[0].arguments[1], "h_" + key);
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
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectName)) {
    throw new Error(`"${projectName}" cannot be a project name: use up to 63 lowercase letters, digits and dashes, or pass --name <name>`);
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
    engines: { node: engines.node },
    scripts: {
      check: "premier check src/refund.cell.ts",
      compile: build,
      build,
      doctor: "premier doctor",
      // The test and the Worker import the compiled module, so both compile first: a fresh scaffold has none yet.
      test: `${build} && node --test test/refund.test.ts`,
      typecheck: `${build} && tsc --noEmit`,
      dev: `${build} && cf dev`,
      "deploy:first": `${build} --deployment-lock init && cf deploy`,
      deploy: `${build} --deployment-lock check && cf deploy`,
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
      wrangler: "^4.172.1",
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
    "pnpm-workspace.yaml": "# Allow the native binaries used by Cloudflare's build and dev server.\nallowBuilds:\n  esbuild: true\n  workerd: true\n",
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
