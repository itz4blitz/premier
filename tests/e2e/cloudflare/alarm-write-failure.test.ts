// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerdStorageAdapter, PremierCellRuntime } from "../../../packages/runtime/src/index.ts";
import { load } from "../runtime/helpers.ts";
import { createWorkerdShapedState } from "./helpers.ts";

test("a transient synchronous alarm failure gets one retry", async () => {
  const state = createWorkerdShapedState();
  let calls = 0;
  const adapter = createWorkerdStorageAdapter({
    ...state.storage,
    setAlarm(at) {
      if (++calls === 1) throw new Error("transient");
      return state.storage.setAlarm(at);
    },
  });
  adapter.setAlarm(1234);
  await adapter.flushAlarms();
  assert.equal(calls, 2);
  assert.equal(state.alarmAtMs, 1234);
});

for (const mode of ["synchronous", "asynchronous"] as const) {
  test(`all flush waiters see ${mode} alarm failures until a newer write succeeds`, async (t) => {
    t.mock.method(console, "error", () => {});
    const state = createWorkerdShapedState();
    const failure = new Error("alarm unavailable");
    let offline = true;
    const fail = () => {
      if (mode === "synchronous") throw failure;
      return Promise.reject(failure);
    };
    const adapter = createWorkerdStorageAdapter({
      ...state.storage,
      setAlarm: (at) => offline ? fail() : state.storage.setAlarm(at),
      deleteAlarm: () => offline ? fail() : state.storage.deleteAlarm(),
    });
    for (const action of ["set", "delete"] as const) {
      offline = true;
      const write = () => action === "set" ? adapter.setAlarm(1234) : adapter.deleteAlarm();
      write();
      const results = await Promise.allSettled([adapter.flushAlarms(), adapter.flushAlarms()]);
      assert.deepEqual(results, [{ status: "rejected", reason: failure }, { status: "rejected", reason: failure }]);
      await assert.rejects(adapter.flushAlarms(), failure);
      assert.equal(adapter.lastAlarmError, failure);
      offline = false;
      write();
      await adapter.flushAlarms();
      assert.equal(adapter.lastAlarmError, undefined);
      assert.equal(state.alarmAtMs, action === "set" ? 1234 : null);
    }
  });
}

test("a failed recovery alarm prevents provider dispatch and a retry rewrites the cached deadline", async (t) => {
  t.mock.method(console, "error", () => {});
  const state = createWorkerdShapedState();
  const calls: Array<number | null> = [];
  let now = 1_780_000_000_000;
  let offline = true;
  const storage = createWorkerdStorageAdapter({
    ...state.storage,
    setAlarm(at) {
      if (offline) throw new Error("alarm unavailable");
      return state.storage.setAlarm(at);
    },
  });
  const { Pay } = await load(`
    export const Pay = premier.durable({ name: "pay" }, async ctx => {
      return await ctx.step("pay", () => charge());
    });
  `, { charge: () => { calls.push(state.alarmAtMs); return "paid"; } });
  const rt = new PremierCellRuntime({ storage, clock: { now: () => now }, retentionMs: 0 });
  rt.startExecution("order", Pay, {});
  await assert.rejects(rt.driveTurn("order"), /alarm unavailable/);
  assert.deepEqual(calls, []);
  assert.equal(state.alarmAtMs, null);

  // The turn's retry alarm also failed. A later request arrives when that cached alarm is due.
  now = Number(state.rows("SELECT retry_at_ms FROM _premier_executions")[0].retry_at_ms);
  offline = false;
  const result = await rt.driveTurn("order");
  assert.equal(result?.result, "paid");
  assert.equal(calls.length, 1);
  assert.ok(calls[0] !== null && calls[0] <= now + 30_000);
  await rt.flushAlarms();
  assert.equal(state.alarmAtMs, null);
});
