---
title: Testing (<20 ms)
description: Fast-forward multi-week sleeps, inject isolate evictions, and fuzz every crash boundary locally on in-memory node:sqlite.
---

`@premier/testing` runs compiled workflows locally on in-memory `node:sqlite` with a deterministic virtual clock and automated eviction-boundary fuzzing in under 20 ms.

## Virtual Clock and Eviction Simulation

Advance 7-day sleeps and simulate hard Durable Object evictions with zero real-time waits:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "@premier/testing";
import { Refund } from "../src/generated/refund.compiled.ts";

test("times out after 7 days and rolls back Stripe hold", async () => {
  const rt = await createTestRuntime({
    secrets: { STRIPE_KEY: "sk_test_123" },
  });

  const handle = await rt.start(Refund, { orderId: "ord_9", amountCents: 2500 });
  await rt.simulateEviction(handle); // Wipe isolate RAM completely

  // Jump 7 days + 1 second in < 1 ms
  await rt.clock.advance("7d");
  await rt.clock.advance("1s");

  await assert.rejects(() => handle.result());
  assert.equal(rt.metrics(handle).intermediateAlarmPolls, 0);
  rt.close();
});
```

## Eviction-Boundary Fuzzing (`verifyCrashSafety`)

`verifyCrashSafety` runs a golden baseline, then injects an isolate crash at every `before-step:<label>` and `after-step:<label>` boundary, proving the recovered status and output match bit-for-bit across every crash schedule:

```ts
import { verifyCrashSafety } from "@premier/testing";

const report = await verifyCrashSafety({
  workflow: Checkout,
  input: { orderId: "ord_42", amountCents: 5000 },
  stepLabels: ["charge-hold", "reserve-sku", "capture"],
  secrets: { STRIPE_KEY: "sk_test_123" },
  onResetSideEffects: () => mockLedger.reset(),
});
// report.schedulesTested === 6 (before + after every step)
```

## Cloudflare DO Contract Simulator (`createMockCloudflareDoState`)

Test your Worker and Durable Object wrapper (`createPremierCellClass`, `createPremierWorkerHandler`, `SingleAlarmMultiplexer`) locally against Cloudflare's exact contracts:

- Single-slot `setAlarm` overwrite semantics
- Hibernatable WebSocket `setWebSocketAutoResponse("ping", "pong")` (`wakeCount === 0` on pings)
- `2,048 B` attachment limit enforcement and `?afterSeq=N` reconnect replay
