---
title: Quickstart
description: Scaffold a durable TypeScript project, run sub-20ms crash tests locally, and deploy to Cloudflare with cf 1.0.
---

Go from an empty folder to a compiled, crash-tested durable workflow on Cloudflare Workers and Durable Objects.

## 1. Scaffold a Project

```bash title="terminal"
npx create-premier my-app
cd my-app
pnpm install
```

Or clone the monorepo at `https://github.com/itz4blitz/premier` to run the Rust compiler and examples from source.

## 2. Write a Durable Workflow

Write standard TypeScript in a `.cell.ts` file. Highlighted lines mark the secret boundary, automatic rollback, and `$0` idle hibernation:

```ts title="src/refund.cell.ts" {11,14-16,19}
import { premier, type DurableContext } from "@premier/core";

export interface RefundInput {
  orderId: string;
  amountCents: number;
}

export const refund = premier.durable(
  { name: "refund" },
  async (ctx: DurableContext, input: RefundInput) => {
    const stripeKey = ctx.secret("STRIPE_KEY");

    const hold = await ctx.step("hold", {
      run: async () => chargeHold(await stripeKey.reveal(), input.orderId, input.amountCents),
      compensate: async (h) => releaseHold(await stripeKey.reveal(), h.id),
    });

    // Hibernates the Durable Object at $0 idle while waiting up to 7 days
    const decision = await ctx.waitEvent<{ approved: boolean }>("approval", { timeout: "7d" });
    if (!decision.approved) throw new Error("Manager declined refund");

    await ctx.step("capture", async () => captureHold(await stripeKey.reveal(), hold.id));
    return { ok: true, holdId: hold.id };
  },
);
```

## 3. Compile

`@premier/vite` compiles `.cell.ts` modules automatically during Vite builds, or call `@premier/cli` directly:

```ts title="scripts/build.ts"
import { compileFile } from "@premier/cli";

const result = compileFile("src/refund.cell.ts", "src/generated/refund.compiled.ts");
```

The Rust compiler (`premier-compile`) lowers `refund` into a replay-free `switch ($f.$pc)` state machine, deletes dead slots before persisting, and rejects secret leaks (`PREMIER_E301`) or non-deterministic globals (`PREMIER_E243`). Try it live in the [Playground](/playground).

## 4. Test Crash Recovery Locally (<20 ms)

Run the compiled workflow on in-memory `node:sqlite` and wipe isolate RAM mid-flight:

```ts title="test/refund.test.ts" {7-9}
import { createTestRuntime } from "@premier/testing";
import { Refund } from "../src/generated/refund.compiled.ts";

const rt = await createTestRuntime({ secrets: { STRIPE_KEY: "sk_test_123" } });

const handle = await rt.start(Refund, { orderId: "ord_1", amountCents: 4200 });
await rt.simulateEviction(handle); // Destroy isolate RAM completely
await rt.deliverEvent(handle, "approval", { approved: true });
const out = await handle.result();
// "hold" ran exactly once across the eviction.
rt.close();
```

## 5. Deploy With Cloudflare `cf 1.0`

```bash title="terminal"
npx cf dev
npx cf deploy
```

Next: [Durable Workflows](/docs/workflows), [Deploy with cf 1.0](/docs/deploy), or [Explained Simply](/docs/explained-simply).
