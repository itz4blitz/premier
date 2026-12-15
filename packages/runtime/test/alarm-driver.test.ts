// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { startCellAlarms } from "../src/alarm-driver.ts";

test("alarm delivery follows replacements, retries and drains without overlap", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let due: number | null = 20_000;
  let calls = 0;
  let errors = 0;
  const gate = Promise.withResolvers<void>();
  const driver = startCellAlarms({
    getAlarm: () => due,
    async deliver() {
      if (++calls === 1) throw new Error("temporary failure");
      await gate.promise;
      due = null;
    },
    onError: () => { errors++; },
  });
  due = 1100;
  driver.refresh();
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await tick(100);
  assert.equal(errors, 1);
  driver.refresh();
  await tick(999);
  assert.equal(calls, 1);
  await tick(1);
  driver.refresh();
  await tick(20_000);
  assert.equal(calls, 2);
  const drained = driver.stop();
  gate.resolve();
  await drained;
  assert.equal(due, null);
  due = 0;
  driver.refresh();
  await tick(100);
  assert.equal(calls, 2);
});
