// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createInMemoryBlobStore, type PremierLifecycleEvent } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load, STORED } from "./helpers.ts";

for (const kind of ["root", "child"]) {
  test(`${kind} step journals the refund before a spill breaker unwinds, even across eviction`, async () => {
    const log: unknown[] = [];
    const events: PremierLifecycleEvent[] = [];
    const charge = `ctx.step("charge", {
      run: () => { log.push("charged"); return "x".repeat(4096); },
      compensate: (receipt, c) => { log.push({ receipt, refund: c.resultUnavailable }); },
    })`;
    const { pay } = await load(`
      export const pay = premier.durable({ name: "pay" }, async (ctx) => {
        await ${kind === "root" ? charge : `ctx.all([${charge}])`};
      });
    `, { log });
    const rt = await createTestRuntime({
      gated: STORED, // the failure and its refund are stored in one commit before the crash
      blobStore: createInMemoryBlobStore(),
      spilloverThresholdBytes: 512,
      compressCheckpoints: false,
      maxSpilledBytesPerExecution: 1024,
      lifecycleEvents: "all",
      onLifecycleEvent: (event) => events.push(event),
    });
    rt.setCrashHook("after-step:charge", crash);
    const h = await rt.start(pay, {});
    assert.deepEqual(log, ["charged"]);
    assert.equal(rt.storage.get("SELECT status FROM _premier_steps")?.status, "FAILED");
    const undo = rt.storage.get("SELECT status, no_result FROM _premier_compensations");
    assert.equal(undo?.status, "PENDING");
    assert.equal(undo.no_result, 1);

    await rt.simulateEviction(h);
    assert.equal(h.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_SPILL");
    assert.deepEqual(log, ["charged", { receipt: undefined, refund: true }]);
    assert.equal(rt.storage.get("SELECT status FROM _premier_compensations")?.status, "EXECUTED");
    assert.equal(events.filter((e) => e.type === "dead_letter" && e.reason === "circuit_breaker_spill").length, 1);
    assert.deepEqual(events.filter((e) => e.type === "step_end").map((e) => e.status), ["error"]);
    rt.close();
  });
}
