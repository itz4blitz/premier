// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

test("a cold alarm recovers blocked IDs in bounded pages even if the first page stays blocked", async t => {
  const { prior, current } = await load(`
    export const prior = premier.durable({ name: "prior" }, async ctx => 1);
    export const current = premier.durable({ name: "current" }, async ctx => 2);
  `);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  for (let i = 0; i < 75; i++) {
    rt.runtime.startExecution("exec-" + String(i).padStart(3, "0"), i < 40 ? prior : current, {});
  }
  rt.storage.run("UPDATE _premier_executions SET status='BLOCKED'");
  const reopen = () => {
    const runtime = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock, maxConcurrentAlarmTurns: 4 });
    runtime.registerVersion(current);
    return runtime;
  };
  let cold = reopen();
  const seen: number[] = [];
  const all = rt.storage.all.bind(rt.storage);
  rt.storage.all = (sql, params) => {
    const rows = all(sql, params);
    if (sql.includes("status = 'BLOCKED'") && sql.includes("status = 'LOSER'")) seen.push(rows.length);
    return rows;
  };
  assert.equal(await cold.alarm(), 32);
  assert.equal(rt.storage.alarmAtMs, rt.clock.now(), "next page must re-arm even when no plan was loaded");
  cold = reopen();
  assert.equal(await cold.alarm(), 32);
  cold = reopen();
  assert.equal(await cold.alarm(), 11);
  assert.equal(await cold.alarm(), 0);
  assert.equal(rt.storage.alarmAtMs, null);
  assert.equal(Math.max(...seen), 32);
  assert.equal(rt.storage.get("SELECT count(*) AS n FROM _premier_executions WHERE status='COMPLETED'")?.n, 35);
  cold = reopen();
  cold.registerVersion(prior);
  assert.equal(await cold.alarm(), 32);
  assert.equal(await cold.alarm(), 8);
  assert.equal(rt.storage.get("SELECT count(*) AS n FROM _premier_executions WHERE status='COMPLETED'")?.n, 75);
});

for (const count of [32, 36]) {
  test(`a later eviction recovers a lower-ID race loser after a page of ${count} blocked orders`, async t => {
    let refunds = 0;
    const { prior, order } = await load(`
      export const prior = premier.durable({ name: "prior" }, async ctx => 1);
      export const order = premier.durable({ name: "order" }, async ctx => {
        await ctx.race([
          ctx.step("winner", () => true),
          ctx.step("hold", {
            run: () => charge(),
            compensateOnAmbiguousTimeout: true,
            compensate: () => refund(),
          }),
        ]);
        await ctx.waitEvent("park", "manager");
      });
    `, { charge: () => new Promise(() => {}), refund: () => { refunds++; } });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    for (let i = 0; i < count; i++) rt.runtime.startExecution("z-" + i, prior, {});
    rt.storage.run("UPDATE _premier_executions SET status='BLOCKED'");
    const reopen = () => {
      const runtime = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
      runtime.registerVersion(order);
      return runtime;
    };
    const cold = reopen();
    assert.equal(await cold.alarm(), 32);
    assert.equal(rt.storage.kv.get("_premier:alarm_recovery_cursor") === undefined, count === 32);
    cold.startExecution("a-order", order, {});
    assert.equal((await cold.driveTurn("a-order"))?.waitKind, "WaitEvent");
    assert.equal(rt.storage.get("SELECT status FROM _premier_compensations")?.status, "LOSER");
    const recovered = reopen();
    await recovered.alarm();
    assert.equal(refunds, 1);
    assert.equal(rt.storage.get("SELECT status FROM _premier_compensations")?.status, "EXECUTED");
    await recovered.alarm();
    assert.equal(refunds, 1);
    assert.equal(rt.storage.kv.get("_premier:alarm_recovery_cursor"), undefined);
  });
}
