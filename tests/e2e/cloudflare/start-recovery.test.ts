// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPremierCellClass } from "../../../packages/runtime/src/index.ts";
import { load } from "../runtime/helpers.ts";
import { createWorkerdShapedState, rpc } from "./helpers.ts";

test("a detached losing charge is recovered while the winning workflow waits indefinitely", async () => {
  const state = createWorkerdShapedState();
  let now = 1_780_000_000_000;
  const refunds: boolean[] = [];
  const { Sale } = await load(`
    export const Sale = premier.durable({ name: "sale" }, async ctx => {
      await ctx.race([
        ctx.step("fast", () => "win"),
        ctx.step("charge", {
          run: () => charge(),
          compensateOnAmbiguousTimeout: true,
          compensate: (_, undo) => refund(undo.resultUnavailable),
        }),
      ]);
      return await ctx.waitEvent("approval", "approval");
    });
  `, {
    charge: () => new Promise(() => {}),
    refund: (missing: boolean) => { refunds.push(missing); },
  });
  const Cell = createPremierCellClass({
    workflows: [Sale], clock: { now: () => now }, dangerouslyAllowUnauthenticatedRpc: true, retentionMs: 0,
  });
  const first = new Cell(state, {});
  await first.fetch(rpc([{ id: 1, method: "premier.start", args: { workflow: "sale", executionId: "order" }, idempotencyKey: "start" }]));
  assert.equal(first.runtime.getExecutionState("order")?.waitKind, "WaitEvent");
  assert.deepEqual(refunds, []);
  const deadline = state.alarmAtMs;
  assert.ok(deadline !== null && deadline > now && deadline <= now + 60_000, "losing charge keeps a recovery wake");
  first.runtime.syncAlarm();
  await first.runtime.flushAlarms();
  assert.equal(state.alarmAtMs, deadline, "recalculating after the root returns preserves the active charge's deadline");
  now = deadline;
  state.alarmAtMs = null;
  const cold = new Cell(state, {});
  await cold.alarm();
  assert.deepEqual(refunds, [true]);
  assert.equal(cold.runtime.getExecutionState("order")?.waitKind, "WaitEvent");
  assert.equal(state.alarmAtMs, null);
  await new Cell(state, {}).alarm();
  assert.deepEqual(refunds, [true]);
});

for (const parked of [true, false]) {
  test(`a detached refund keeps a wake across concurrent turns and eviction with a ${parked ? "waiting" : "completed"} root`,
    { timeout: 15_000 }, async () => {
      const state = createWorkerdShapedState();
      let now = 1_780_000_000_000;
      const charged = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      const replayed = Promise.withResolvers<void>();
      const refunds: string[] = [];
      const { Sale, Other } = await load(`
        export const Sale = premier.durable({ name: "sale" }, async ctx => {
          await ctx.race([
            ctx.step("fast", () => "win"),
            ctx.step("charge", {
              run: () => charge(),
              compensateOnAmbiguousTimeout: true,
              compensate: (receipt, undo) => refund(receipt, undo.idempotencyKey),
            }),
          ]);
          ${parked ? 'return await ctx.waitEvent("approval", "approval");' : 'return "done";'}
        });
        export const Other = premier.durable({ name: "other" }, async ctx => "ok");
      `, {
        charge: () => charged.promise,
        refund: (receipt: string, key: string) => {
          refunds.push(receipt + ":" + key);
          started.resolve();
          if (refunds.length === 2) replayed.resolve();
          if (refunds.length <= 2) return new Promise(() => {}); // First attempt and first recovery are both interrupted.
        },
      });
      const Cell = createPremierCellClass({
        workflows: [Sale, Other], clock: { now: () => now }, dangerouslyAllowUnauthenticatedRpc: true, retentionMs: 0,
      });
      const first = new Cell(state, {});
      const start = (workflow: string) => first.fetch(rpc([{
        id: 1, method: "premier.start", args: { workflow, executionId: workflow }, idempotencyKey: "start-" + workflow,
      }]));
      await start("sale");
      assert.equal(first.runtime.getExecutionState("sale")?.status, parked ? "RUNNING" : "COMPLETED");
      charged.resolve("paid");
      await started.promise;
      await start("other");
      const deadline = state.alarmAtMs;
      assert.ok(deadline !== null && deadline > now && deadline <= now + 30_000, "the other turn must not erase the refund wake");
      now += 500;
      first.runtime.syncAlarm();
      await first.runtime.flushAlarms();
      assert.equal(state.alarmAtMs, deadline, "recalculation cannot postpone the outstanding refund");
      now = deadline;
      state.alarmAtMs = null;
      const second = new Cell(state, {});
      void second.alarm();
      await replayed.promise;
      second.runtime.syncAlarm();
      await second.runtime.flushAlarms();
      const retryDeadline = state.alarmAtMs as number | null;
      assert.ok(retryDeadline !== null && retryDeadline > now && retryDeadline <= now + 30_000, "cold replay also needs a wake");
      now = retryDeadline;
      state.alarmAtMs = null;
      await new Cell(state, {}).alarm();
      assert.equal(refunds.length, 3);
      assert.match(refunds[0], /^paid:/);
      assert.equal(refunds[1], refunds[0], "cold recovery reuses the original refund key and receipt");
      assert.equal(refunds[2], refunds[0]);
      assert.equal(state.alarmAtMs, null);
      await new Cell(state, {}).alarm();
      assert.equal(refunds.length, 3);
    });
}

test("a start arms recovery before provider I/O, survives recalculation and wakes after eviction without another RPC", async () => {
  const state = createWorkerdShapedState();
  let now = 1_780_000_000_000;
  const keys: string[] = [];
  const dispatched = Promise.withResolvers<number | null>();
  const { Pay, Nap } = await load(`
    export const Pay = premier.durable({name:"pay"}, async ctx => {
      const receipt = await ctx.step("charge", ({idempotencyKey}) => charge(idempotencyKey));
      await ctx.sleep("settle", "1h");
      return receipt;
    });
    export const Nap = premier.durable({name:"nap"}, async ctx => { await ctx.sleep("short", "1s"); });
  `, {
    charge: (key: string) => {
      keys.push(key);
      if (keys.length > 1) return "paid";
      dispatched.resolve(state.alarmAtMs);
      return new Promise(() => {}); // This isolate is lost before the provider replies.
    },
  });
  const Cell = createPremierCellClass({
    workflows: [Pay, Nap], clock: { now: () => now }, dangerouslyAllowUnauthenticatedRpc: true, retentionMs: 0,
  });
  const first = new Cell(state, {});
  const start = (workflow: string) => first.fetch(rpc([{
    id: 1, method: "premier.start", args: { workflow, executionId: workflow }, idempotencyKey: `start-${workflow}`,
  }]));
  const setAlarm = state.storage.setAlarm;
  state.storage.setAlarm = async at => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await setAlarm(at);
  };
  void start("pay");
  const recovery = await dispatched.promise;
  assert.ok(recovery !== null && recovery > now && recovery <= now + 60_000, "alarm must be durable before dispatch");
  now += 500;
  first.runtime.syncAlarm();
  await first.runtime.flushAlarms();
  assert.equal(state.alarmAtMs, recovery, "recalculation cannot postpone recovery");
  await start("nap");
  assert.equal(state.alarmAtMs, now + 1000, "a sooner wake takes priority");
  now += 1000;
  await first.runtime.driveTurn("nap");
  await first.runtime.flushAlarms();
  assert.equal(state.alarmAtMs, recovery, "another turn cannot erase the recovery alarm");

  now = recovery;
  state.alarmAtMs = null;
  const next = new Cell(state, {});
  await next.alarm();
  assert.equal(keys.length, 2);
  assert.equal(keys[1], keys[0]);
  assert.equal(state.alarmAtMs, now + 3_600_000, "the checkpoint replaces the recovery alarm");
  now += 3_600_000;
  state.alarmAtMs = null;
  await next.alarm();
  assert.equal(next.runtime.getExecutionState("pay")?.result, "paid");
  assert.equal(state.alarmAtMs, null);
});
