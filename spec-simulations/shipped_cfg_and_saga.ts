// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: real TypeScript through the native compiler, run on the runtime (the same path as tests/e2e).
import assert from "node:assert/strict";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { crash, load } from "../tests/e2e/runtime/helpers.ts";

// 1. A step that committed is not run again after a crash, and every retry of one step carries the same idempotency key.
{
  const log: string[] = [];
  const mod = await load(
    `export const Flow = premier.durable({ name: "sim-cfg" }, async (ctx) => {
      let total = 0;
      for (let i = 0; i < 2; i++) total += await ctx.step("charge", () => { log.push("charge:" + i); return i + 1; });
      await ctx.step("flaky", { retry: { maxAttempts: 3 }, run: ({ idempotencyKey, attempt }) => {
        log.push("key:" + idempotencyKey);
        if (attempt < 3) throw new Error("try again");
      } });
      return total;
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  rt.setCrashHook("after-step:charge", crash);
  const h = await rt.start(mod.Flow, {});
  await rt.simulateEviction(h);
  assert.equal(await h.result(), 3);
  assert.deepEqual(log.filter((l) => l.startsWith("charge:")), ["charge:0", "charge:1"]);
  const keys = log.filter((l) => l.startsWith("key:"));
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1, "three attempts, one idempotency key");
  rt.close();
  console.log("PASS [1/4]: each loop iteration's step ran once across a crash; 3 retry attempts shared one idempotency key");
}

// 2. Cancel is not an exception user code can catch: catch is skipped, finally runs, compensations run newest first.
{
  const log: string[] = [];
  const mod = await load(
    `export const Flow = premier.durable({ name: "sim-cancel" }, async (ctx) => {
      try {
        await ctx.step("a", { run: () => 1, compensate: () => { log.push("undo:a"); } });
        await ctx.step("b", { run: () => 2, compensate: () => { log.push("undo:b"); } });
        await ctx.sleep("wait", "1h");
      } catch (e) {
        log.push("catch");
      } finally {
        log.push("finally");
      }
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Flow, {});
  await rt.cancel(h);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["finally", "undo:b", "undo:a"]);
  rt.close();
  console.log("PASS [2/4]: cancel skipped catch, ran finally, then compensations newest first");
}

// 3. Compensations of ctx.all branches unwind in branch order, last first, after a later failure.
{
  const log: string[] = [];
  const mod = await load(
    `export const Flow = premier.durable({ name: "sim-all" }, async (ctx) => {
      await ctx.step("first", { run: () => 0, compensate: () => { log.push("undo:first"); } });
      await ctx.all([
        ctx.step("a", { run: () => 1, compensate: () => { log.push("undo:a"); } }),
        ctx.step("b", { run: () => 2, compensate: () => { log.push("undo:b"); } }),
        ctx.step("c", { run: () => 3, compensate: () => { log.push("undo:c"); } }),
      ]);
      await ctx.step("boom", () => { throw new Error("later failed"); });
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Flow, {});
  assert.equal(h.status()?.status, "FAILED");
  assert.deepEqual(log, ["undo:c", "undo:b", "undo:a", "undo:first"]);
  rt.close();
  console.log(`PASS [3/4]: fan-out unwind order ${JSON.stringify(log)}`);
}

// 4. continueAsNew with a compensation still pending is an error, not a silent drop of the compensation.
{
  const log: string[] = [];
  const mod = await load(
    `export const Flow = premier.durable({ name: "sim-can" }, async (ctx) => {
      ctx.onRollback("hold", () => { log.push("undo:hold"); });
      await ctx.continueAsNew({});
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Flow, {});
  await assert.rejects(() => h.result(), (e: unknown) => (e as { code?: string }).code === "PREMIER_E_PENDING_COMPENSATIONS");
  rt.close();
  console.log("PASS [4/4]: continueAsNew with a pending compensation fails with PREMIER_E_PENDING_COMPENSATIONS");
}

console.log("ALL shipped control-flow and saga checks passed");
