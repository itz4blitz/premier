---
title: Testing (<20 ms)
description: Fast-forward multi-week sleeps, inject isolate evictions, fuzz crash boundaries, and simulate Cloudflare DO contracts in milliseconds.
---

`@premier/testing` runs compiled workflows locally on in-memory `node:sqlite` with a virtual clock and eviction-boundary fuzzing in under 20 ms.

## Virtual Clock and Eviction Simulation

```ts title="test/refund.test.ts" {11,14-15,18}
import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "@premier/testing";
import { Refund } from "../src/generated/refund.compiled.ts";

test("times out after 7 days and rolls back Stripe hold", async () => {
  const rt = await createTestRuntime({
    secrets: { STRIPE_KEY: "sk_test_123" },
  });

  const handle = await rt.start(Refund, {
    orderId: "ord_9",
    amountCents: 2500,
  });
  await rt.simulateEviction(handle); // Destroy isolate RAM completely

  // Jump 7 days + 1 second in < 1 ms
  await rt.clock.advance("7d");
  await rt.clock.advance("1s");

  await assert.rejects(() => handle.result());
  assert.equal(rt.metrics(handle).intermediateAlarmPolls, 0);
  rt.close();
});
```

## Eviction-Boundary Fuzzing (`verifyCrashSafety`)

Runs a golden baseline, then injects an isolate crash at every `before-step:<label>` and `after-step:<label>` boundary, asserting bit-identical recovered status and output across every schedule:

```ts title="test/fuzz.test.ts" {3-9}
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

Verify single-slot `setAlarm` multiplexing, `2,048 B` attachment limits, and zero-wake WebSocket heartbeats locally:

```ts title="test/do-contract.test.ts" {4,8-9}
import { createMockCloudflareDoState } from "@premier/testing";

const doState = createMockCloudflareDoState();
doState.setWebSocketAutoResponse("ping", "pong");

const ws = doState.createMockSocket();
doState.acceptWebSocket(ws, ["room:42"]);
const woke = doState.deliverIncomingSocketMessage(ws, "ping");
// woke === false, doState.wakeCount === 0, ws.sent === ["pong"]
```
