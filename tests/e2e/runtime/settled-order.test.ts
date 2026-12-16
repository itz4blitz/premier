// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load, STORED } from "./helpers.ts";

test("a persisted retry failure wins a race against a sibling sleep that expires during eviction", async t => {
  const rt = await createTestRuntime({ gated: STORED }); // the group's failure is the row that was persisted
  t.after(() => rt.close());
  let calls = 0;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "settled-order" }, async ctx => {
      await ctx.race([
        ctx.retry({ maxAttempts: 1, backoffMs: 0 }, () => ctx.all([
          ctx.step("charge", () => decline()),
          ctx.sleep("backoff", "5s"),
        ])),
        ctx.sleep("timeout", "1s"),
      ]);
      return "timeout";
    });
  `, { decline() { calls++; throw new Error("declined"); } });

  // Interrupt after the nested failure commits but before its parent records a winner.
  const { storage } = rt;
  const tx = storage.transactionSync.bind(storage);
  let interrupted = false;
  storage.transactionSync = <T>(fn: () => T) => {
    const value = tx(fn);
    if (!storage.txDepth && storage.get("SELECT 1 FROM _premier_fibers WHERE wait_kind='Retry' AND status='FAILED'")) {
      storage.transactionSync = tx;
      interrupted = true;
      crash();
    }
    return value;
  };
  const job = await rt.start(Job, {});
  assert.ok(interrupted);
  assert.equal(storage.get("SELECT 1 FROM _premier_steps WHERE fiber_id='root'"), undefined);
  assert.equal(storage.get("SELECT wake_at_ms FROM _premier_fibers WHERE wait_kind='Sleep'")?.wake_at_ms, rt.clock.now() + 1000);
  await rt.clock.advance("2s");
  await rt.simulateEviction(job);

  assert.equal(calls, 1);
  assert.equal(job.status()?.status, "FAILED");
  assert.match(job.status()?.error?.message ?? "", /declined/);
});
