// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load } from "./helpers.ts";

for (const kind of ["race", "any"] as const) {
  test(`a recovered ${kind} cannot ship after the losing refund exhausts its attempts`, async (t) => {
    const events: string[] = [];
    const group = `ctx.${kind}([
      ctx.step("fast", () => "win"),
      ctx.step("charge", { run: () => charge(), compensate: receipt => refund(receipt) }),
    ])`;
    const { Order } = await load(`
      export const Order = premier.durable({ name: "order" }, async ctx => {
        await ${kind === "race" ? group : `ctx.all([${group}])`};
        await ctx.step("ship", () => ship());
      });
    `, {
      charge: async () => { events.push("charged"); return "paid"; },
      refund: (receipt: string) => { events.push("refund:" + receipt); crash(); },
      ship: () => events.push("shipped"),
    });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const handle = await rt.start(Order, {});
    const undo = () => rt.storage.get("SELECT status FROM _premier_compensations")?.status;
    for (let run = 1; run < 10; run++) {
      assert.equal(undo(), "LOSER");
      await rt.simulateEviction(handle);
    }
    assert.equal(undo(), "LOSER");
    // The host crashes once more as soon as the undo is given up, before the race can replay.
    rt.setCrashHook("after-comp:compensate:charge", crash);
    await rt.simulateEviction(handle);
    assert.equal(undo(), "FAILED");
    assert.equal(handle.status()?.status, "RUNNING");
    await rt.simulateEviction(handle);
    assert.deepEqual(events, ["charged", ...Array(10).fill("refund:paid")]);
    assert.equal(handle.status()?.status, "FAILED");
    assert.equal(handle.status()?.error?.code, "PREMIER_E_COMPENSATION_FAILED");
  });
}

test("a late race loser can supply its receipt before its provisional undo runs", { timeout: 30_000 }, async (t) => {
  const response = Promise.withResolvers<string>();
  const refunded = Promise.withResolvers<void>();
  const events: string[] = [];
  const { Race } = await load(`
    export const Race = premier.durable({name:"race"}, async ctx => {
      return await ctx.race([
        ctx.step("fast", () => "win"),
        ctx.step("charge", {
          run: () => charge(),
          compensateOnAmbiguousTimeout: true,
          compensate: receipt => refund(receipt),
        }),
      ]);
    });
  `, {
    charge: () => response.promise,
    refund: (receipt: string | undefined) => { events.push("refund:" + receipt); refunded.resolve(); },
  });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const handle = await rt.start(Race, {});
  assert.equal(await handle.result(), "win");
  events.push("charged");
  response.resolve("paid");
  await refunded.promise;
  await rt.runtime.driveTurn(handle.executionId);
  assert.deepEqual(events, ["charged", "refund:paid"]);
});

for (const branch of [false, true]) {
  for (const scenario of ["cancel-in-backoff", "retry-rejected", "retry-succeeded", "lost-receipt", "pre-dispatch", "rejected"] as const) {
    test(`${branch ? "child" : "root"} ambiguous compensation across eviction: ${scenario}`, async (t) => {
      const calls: { ref: string; key: string }[] = [];
      const refunds: { ref: string; receipt: string | undefined; missing: boolean }[] = [];
      const step = `ctx.step("charge", {
        run: ({ idempotencyKey }) => pay(ref, idempotencyKey),
        compensateOnAmbiguousTimeout: true,
        compensate: (receipt, undo) => refund(ref, receipt, !!undo.resultUnavailable),
        retry: { maxAttempts: 2, backoffMs: 30_000 },
      })`;
      const { Book } = await load(`
        export const Book = premier.durable({name:"book"}, async ctx => {
          const ref = ctx.uuid();
          await ${branch ? `ctx.all([${step}])` : step};
          throw new Error("order cancelled");
        });
      `, {
        pay: (ref: string, key: string) => {
          calls.push({ ref, key });
          if (scenario === "rejected") throw new Error("declined");
          if (calls.length === 1 && scenario !== "lost-receipt") {
            throw Object.assign(new Error("charge accepted, reply lost"), { code: "ETIMEDOUT" });
          }
          if (scenario === "retry-rejected") throw new Error("reconciliation unavailable");
          return "paid";
        },
        refund: (ref: string, receipt: string | undefined, missing: boolean) => refunds.push({ ref, receipt, missing }),
      });
      const rt = await createTestRuntime();
      t.after(() => rt.close());
      if (scenario === "lost-receipt") rt.setCrashHook("after-run:charge", crash);
      if (scenario === "pre-dispatch") rt.setCrashHook("before-step:charge", crash);
      const handle = await rt.start(Book, {});
      const cancel = scenario === "cancel-in-backoff" || scenario === "lost-receipt" || scenario === "pre-dispatch";
      if (cancel) rt.runtime.requestCancel(handle.executionId);
      await rt.runtime.flushAlarms(); // a host flushes before it answers a cancel
      await rt.simulateEviction(handle);
      await rt.clock.advance("1m");
      assert.equal(handle.status()?.status, cancel ? "CANCELLED" : "FAILED");
      assert.equal(calls.length, scenario === "pre-dispatch" ? 0 : cancel ? 1 : 2);
      if (calls.length === 2) assert.deepEqual(calls[1], calls[0]);
      const recovered = scenario === "retry-succeeded";
      assert.deepEqual(refunds, scenario === "pre-dispatch" || scenario === "rejected" ? [] : [{
        ref: calls[0]!.ref, receipt: recovered ? "paid" : undefined, missing: !recovered,
      }]);
    });
  }
}
