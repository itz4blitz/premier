---
title: Quickstart
description: Scaffold, crash-test in <20 ms, and deploy to Cloudflare with cf 1.0 in under 60 seconds.
---

### 1. Create a project

```bash
npx create-premier my-agent
cd my-agent
```

This generates `src/refund.cell.ts`, a `<20 ms` in-memory SQLite crash test, and a Cloudflare `cf` 1.0 GA `cloudflare.config.ts`.

### 2. Write a durable workflow

```ts
import { premier } from "@premier/core";

export const RefundAgent = premier.durable({ name: "refund-agent" }, async (ctx, req) => {
  const hold = await ctx.step("hold-funds", {
    retry: { maxAttempts: 3 },
    run: ({ idempotencyKey }) => stripe.hold(req.orderId, req.amountCents, idempotencyKey),
    compensate: (h) => stripe.release(h.holdId),
  });

  const decision = await ctx.waitEvent("await-mgr", "manager-approval", { timeout: "7d" });
  if (!decision.approved) throw new Error("Manager declined");

  await ctx.step("capture", () => stripe.capture(hold.holdId));
  return { status: "refunded", holdId: hold.holdId };
});
```

### 3. Crash-test in `<20 ms`

```bash
node --test test/refund.test.ts
```

`@premier/testing` runs your compiled state machine on Node 24's built-in `node:sqlite` with a virtual clock (`clock.advance("6d")`) and isolate eviction (`simulateEviction(handle)`).

### 4. Deploy to Cloudflare (`cf` 1.0 GA)

```bash
cf dev      # local workerd + Durable Objects (SQLite)
cf deploy   # live Workers + DO SQLite deployment
```
