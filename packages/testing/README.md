# @premierdev/testing

Run compiled Premier workflows on in-memory SQLite with a virtual clock, real checkpoints and one-shot faults. Requires Node 24 or newer.

```ts
import { runScenario } from "@premierdev/testing";
import { RefundAgent } from "../.premier/generated/RefundCell.compiled.ts";

await runScenario({
  workflow: RefundAgent,
  input: { orderId: "ord_7", amountCents: 2500, reason: "Late" },
  runtime: { secrets: { STRIPE_KEY: "test" } },
  arrange({ faults }) {
    faults.crashOnce("after-step:hold-funds");
  },
  async act(run) {
    run.expectWaiting("WaitEvent", "await-mgr");
    await run.advance("7d");
  },
  expect: { failure: { code: "PREMIER_E_WAIT_TIMEOUT" }, compensations: ["compensate:hold-funds"] },
});
```

Build the [refund starter](https://premier.dev/docs/quickstart/) first. Scenarios run your step callbacks, so use test adapters for external services. Each scenario closes its database after checking the outcome and returns a trace of the execution.

Use `verifyCrashSafety` to replay every selected checkpoint visit, or `createTestRuntime` for fine control over multiple executions, cold starts, queued events and frame upgrades. See the [testing guide](https://premier.dev/docs/testing/).

Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.
