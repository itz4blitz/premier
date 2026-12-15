// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { createTransitionWorker, type TransitionStore } from "../../packages/runtime/src/transition-driver.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { createInbox } from "./inbox.ts";

// Exercise the same compiled receiver and early-delivery sequence on each store.
export async function inboxConformance(executions: TransitionStore, queue: TransitionStore) {
  const calls: number[] = [];
  const { Early } = await load(`
    export const Early = premier.durable({name: "early"}, async ctx => {
      await ctx.waitEvent("open");
      const a = await ctx.waitEvent("first", "approval");
      const b = await ctx.waitEvent("second", "approval");
      return await ctx.step("record", () => record(a.amount * 10 + b.amount));
    });
  `, { record(n: number) { calls.push(n); return n; } });
  const now = () => 1000;
  const boot = () => {
    const worker = createTransitionWorker({ store: executions, workflows: [Early], now });
    const inbox = createInbox({ executions, queue, worker, now });
    return { inbox, worker };
  };
  const id = "early";
  const { inbox, worker } = boot();
  await assert.rejects(inbox.send("missing", "a", "approval", { amount: 1 }));
  const parked = await worker.start(id, Early.name, {});
  const payload = { amount: 4 };
  const pending = inbox.send(id, "a", "approval", payload);
  payload.amount = 99;
  assert.equal(await pending, "accepted");
  assert.equal(await inbox.send(id, "a", "approval", { amount: 4 }), "duplicate");
  await assert.rejects(inbox.send(id, "a", "approval", payload));
  await assert.rejects(inbox.send(id, "a", "open", { amount: 4 }));
  assert.equal(await inbox.send(id, "b", "approval", { amount: 2 }), "accepted");
  assert.equal(await inbox.pump(id), "deferred");
  assert.deepEqual(await worker.inspect(id), parked);
  assert.equal(await executions.event(id, "a"), undefined);
  assert.equal(await inbox.send(id, "gate", "open", {}), "accepted");
  for (const key of ["gate", "a", "b"]) {
    assert.equal(await boot().inbox.pump(id), "delivered");
    assert.ok(await executions.event(id, key));
  }
  assert.equal((await boot().worker.inspect(id)).result, 42);
  assert.deepEqual(calls, [42]);
  assert.equal(await boot().inbox.send(id, "a", "approval", { amount: 4 }), "duplicate");
  await assert.rejects(inbox.send(id, "c", "approval", { amount: 3 }));
  assert.equal(await boot().inbox.pump(id), "empty");
  assert.equal((await queue.read(id))?.alarmAtMs, null);
}
