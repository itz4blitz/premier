---
title: Testing (<20 ms)
description: Deterministic crash-recovery testing on in-memory node:sqlite.
---

`@premier/testing` runs compiled workflows on Node 24's built-in `node:sqlite` (zero native builds, zero Docker, zero remote staging):

```ts
import { createTestRuntime, verifyCrashSafety } from "@premier/testing";

const rt = await createTestRuntime({
  secrets: { STRIPE_KEY: "sk_test_123" },
  mockAi: { "assess-risk": { score: 0.14, summary: "Low risk" } },
});

const handle = await rt.start(RefundAgent, { orderId: "ord_42", amountCents: 4900 });
await rt.clock.advance("6d");
await rt.simulateEviction(handle);
await rt.deliverEvent(handle, "manager-approval", { approved: true, managerId: "mgr_1" });

const result = await handle.result();
// { status: "refunded", holdId: "hold_ord_42_4900", riskScore: 0.14 }
```

### Automated Eviction-Boundary Fuzzing

Use `verifyCrashSafety` to automatically inject crashes before and after every step in a workflow and assert bit-identical output across every crash schedule:

```ts
await verifyCrashSafety({
  workflow: MultiStepFlow,
  input: { x: 5 },
  stepLabels: ["s1", "s2", "s3"],
});
```
