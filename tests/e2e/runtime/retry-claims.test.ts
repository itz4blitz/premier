// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

const prefixes = {
  start: "",
  event: 'const value = await ctx.waitEvent("gate", "go");',
  step: 'const value = await ctx.step("prior", () => prior());',
};

for (const site of ["start", "event", "step"] as const) {
  for (const scenario of ["after intent", "before receipt", "retry", "exhaust"] as const) {
    test(`literal retry at ${site} preserves the claim and charge (${scenario})`, async t => {
      const rt = await createTestRuntime({ clockStartMs: 1000 });
      t.after(() => rt.close());
      const { storage, clock } = rt;
      const calls: [string, number, number][] = [];
      let priorCalls = 0;
      const { Job } = await load(`
        export const Job = premier.durable({ name: "retry-claim" }, async (ctx, input) => {
          ${prefixes[site]}
          return await ctx.step("charge", {
            run: s => charge(s.idempotencyKey, s.attempt, ${site === "start" ? "input" : "value"}),
            retry: { maxAttempts: 2, backoffMs: 1000 }
          });
        });
      `, {
        prior() { priorCalls++; return 40; },
        charge(key: string, attempt: number, value: number) {
          assert.equal(storage.txDepth, 0);
          calls.push([key, attempt, clock.now()]);
          if (scenario !== "before receipt" && (attempt === 1 || scenario === "exhaust")) throw Error("declined");
          return value + 2;
        },
      });
      if (site === "start") assert.equal(Job.firstStep?.label, "charge");
      else assert.deepEqual(Object.values(Job.dispatchSteps ?? {}).map(s => s.label), ["charge"]);
      assert.equal(Job.ordinaryTailV1, undefined);
      assert.equal(Job.terminalSteps, undefined);
      assert.equal(Job.guardedDispatchSteps, undefined);
      if (site === "event") {
        assert.equal((await rt.runtime.startAndDrive("job", Job, {}))?.waitKind, "WaitEvent");
        await rt.simulateEviction();
      }

      const steps = () => storage.all("SELECT status, attempts, idempotency_key FROM _premier_steps ORDER BY rowid");
      const state = () => rt.runtime.getExecutionState("job")!;
      const checkBilling = () => {
        const n = site === "start" ? 1 : 2;
        const row = storage.get("SELECT total_steps, bill_steps_delta FROM _premier_executions")!;
        assert.deepEqual([row.total_steps, row.bill_steps_delta], [n, n]);
      };
      // Step hooks disable prepared dispatch. Cut the first root/event commit
      // or the prior receipt commit, before a separate claim could run.
      const interrupted = scenario === "after intent" || scenario === "before receipt";
      if (interrupted) {
        const tx = storage.transactionSync.bind(storage);
        const stop = () => { storage.transactionSync = tx; crash(); };
        storage.transactionSync = <T>(body: () => T) => {
          if (!storage.txDepth && scenario === "before receipt" && calls.length) stop();
          const result = tx(body);
          if (!storage.txDepth && scenario === "after intent" && (site !== "step" || steps()[0]?.status === "COMPLETED")) stop();
          return result;
        };
      }
      const drive = site === "event" ? rt.runtime.dispatchAndDrive("job", "go", 40)
        : rt.runtime.startAndDrive("job", Job, 40);
      if (interrupted) await assert.rejects(drive, isCrash);
      else await drive;
      const rows = steps();
      assert.equal(rows.length, site === "step" ? 2 : 1);
      const intent = rows.at(-1)!;
      const key = intent.idempotency_key;
      assert.ok(typeof key === "string" && key);
      assert.deepEqual([intent.status, intent.attempts], ["RUNNING", interrupted ? 0 : 1]);
      if (site === "event") assert.deepEqual(storage.all("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
      if (site === "step") assert.equal(rows[0].status, "COMPLETED");
      checkBilling();
      if (interrupted) {
        assert.equal(state().waitKind, "Retry");
        assert.notEqual(storage.alarmAtMs, null);
        assert.deepEqual(calls, scenario === "after intent" ? [] : [[key, 1, 1000]]);
        await rt.simulateEviction();
      }
      if (scenario !== "before receipt") {
        assert.deepEqual([state().waitKind, state().wakeAtMs, storage.alarmAtMs], ["Retry", 2000, 2000]);
        assert.equal(steps().at(-1)?.attempts, 1);
        await rt.simulateEviction();
        await clock.advance(999);
        assert.deepEqual(calls, [[key, 1, 1000]]);
        await clock.advance(1);
      }
      const exhausted = scenario === "exhaust", replay = scenario === "before receipt";
      assert.equal(state().status, exhausted ? "FAILED" : "COMPLETED");
      if (exhausted) assert.equal(state().error?.message, "declined");
      else assert.equal(state().result, 42);
      assert.equal(storage.alarmAtMs, null);
      await rt.simulateEviction();
      await clock.advance(5000);
      assert.deepEqual(calls, [[key, 1, 1000], [key, replay ? 1 : 2, replay ? 1000 : 2000]]);
      assert.equal(priorCalls, site === "step" ? 1 : 0);
      const final = steps().at(-1)!;
      assert.deepEqual([final.status, final.idempotency_key, final.attempts], [state().status, key, replay ? 1 : 2]);
      checkBilling();
    });
  }
}
