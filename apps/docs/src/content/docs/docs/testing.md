---
title: Testing (<20 ms)
description: Test multi-week sleeps, human approvals, and every possible crash or eviction boundary locally in milliseconds using @premier/testing.
---

Waiting real minutes for retries or spinning up Docker Compose to test a workflow slows down iteration. `@premier/testing` runs your compiled workflows locally on in-memory `node:sqlite` with a deterministic virtual clock and automated crash-boundary fuzzing in under 20 ms.

## Fast-Forward Virtual Clock

Advance 7-day sleeps and alarm timeouts instantly with zero real-time waiting:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "@premier/testing";
import { refund } from "../src/generated/refund.compiled.ts";

test("times out after 7 days and rolls back Stripe hold", async () => {
  const released: string[] = [];
  const rt = createTestRuntime({
    secrets: { STRIPE_KEY: "sk_test_123" },
  });

  const handle = await rt.start(refund, { orderId: "ord_9", amountCents: 2500 });
  rt.evict(); // Wipe isolate RAM completely

  // Jump 7 days + 1 second in < 1 ms
  await rt.advanceTime("7d");
  await rt.advanceTime("1s");

  await assert.rejects(() => rt.awaitResult(handle.executionId));
  assert.equal(released.length, 1);
});
```

## Eviction-Boundary Fuzzing (`verifyCrashSafety`)

Inspired by FoundationDB's deterministic simulation testing, `verifyCrashSafety` discovers every suspension point in your workflow, systematically injects a hard Durable Object eviction at **every single boundary**, and proves the final output and database state are bit-identical to an uninterrupted run:

```ts
import { verifyCrashSafety } from "@premier/testing";

await verifyCrashSafety({
  workflow: refund,
  input: { orderId: "ord_42", amountCents: 5000 },
  onSuspended: async (rt, execId, pc) => {
    if (pc === 1) {
      await rt.sendEvent(execId, "approval", { approved: true });
    }
  },
});
```

## Mock Cloudflare Durable Object State

When testing your Worker and Durable Object wrapper (`createPremierCellClass`, `createPremierWorkerHandler`, `SingleAlarmMultiplexer`, and Hibernatable WebSockets), use `createMockCloudflareDoState()` to verify:

- Zero isolate wakeups on `setWebSocketAutoResponse("ping", "pong")` heartbeats
- `?afterSeq=N` WebSocket gap replay
- Alarm multiplexing across retries, sleeps, and cron schedules
- Cold-boot recovery directly from SQLite storage
