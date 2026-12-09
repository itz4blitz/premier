---
title: Quickstart
description: Scaffold a durable TypeScript app, run sub-20ms crash tests locally, and deploy to Cloudflare Workers and Durable Objects with cf 1.0.
---

Get from an empty folder to a compiled, crash-tested durable workflow running on Cloudflare Workers and Durable Objects in under a minute.

## 1. Scaffold a Project

```bash
npx create-premier my-app
cd my-app
pnpm install
```

Or clone the reference repository directly from GitHub (`https://github.com/itz4blitz/premier`).

## 2. Write a Durable Workflow

Write normal TypeScript inside a `.cell.ts` file. No `"use server"` directives, no decorators, and no external workflow engine.

```ts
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
      run: async () => {
        const key = await stripeKey.reveal();
        return chargeHold(key, input.orderId, input.amountCents);
      },
      compensate: async (h) => {
        const key = await stripeKey.reveal();
        await releaseHold(key, h.id);
      },
    });

    // Hibernates the Durable Object at $0 idle while waiting up to 7 days
    const decision = await ctx.waitEvent<{ approved: boolean }>("approval", {
      timeout: "7d",
    });

    if (!decision.approved) {
      throw new Error("Manager declined refund");
    }

    await ctx.step("capture", async () => {
      const key = await stripeKey.reveal();
      return captureHold(key, hold.id);
    });

    return { ok: true, holdId: hold.id };
  },
);
```

## 3. Compile and Inspect

Premier's Rust compiler lowers `refund` into a flat `switch ($f.$pc)` state machine, runs backward liveness analysis to delete dead slots before persisting, and rejects secret leaks (`PREMIER_E301`) or non-deterministic calls (`PREMIER_E243`) at compile time.

```bash
cargo run -q -p premier_cli -- compile src/refund.cell.ts
```

You can also inspect compiled output live in the [Playground](/playground).

## 4. Test Crash Recovery in Under 20 ms

Run your workflow locally on in-memory `node:sqlite` with a virtual clock and simulated Durable Object evictions:

```ts
import { createTestRuntime } from "@premier/testing";

const rt = createTestRuntime({
  secrets: { STRIPE_KEY: "sk_test_123" },
});

const handle = await rt.start(refund, { orderId: "ord_1", amountCents: 4200 });
rt.evict(); // Destroy the in-memory Cell completely

await rt.sendEvent(handle.executionId, "approval", { approved: true });
const result = await rt.awaitResult(handle.executionId);
// result === { ok: true, holdId: "..." }
// "hold" ran exactly once across the eviction.
```

## 5. Deploy With Cloudflare `cf 1.0`

Premier targets Cloudflare's `cf 1.0` CLI and typed `cloudflare.config.ts`:

```bash
npx cf dev
npx cf deploy
```

Read [Deploy with cf 1.0](/docs/deploy) for the full `cloudflare.config.ts` configuration, or read [Explained Simply](/docs/explained-simply) for a plain-English walkthrough.
