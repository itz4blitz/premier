// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createPremierCellClass } from "../src/index.ts";
import { createWorkerdShapedState } from "../../../tests/e2e/cloudflare/helpers.ts";

test("independent pumps share the cell alarm, including after a cold wake", async () => {
  const state = createWorkerdShapedState();
  let now = 1_800_000_000_000;
  const calls: string[] = [];
  const Cell = createPremierCellClass({
    clock: { now: () => now }, workflows: [], retentionMs: 0,
    alarmServices(runtime) {
      return ["b", "a"].map(name => ({
        nextDueMs: () => (runtime.storage.kv.get(name) as number | undefined) ?? null,
        async pump() {
          calls.push(name);
          runtime.storage.kv.delete(name);
          return 1;
        },
      }));
    },
  });
  const first = new Cell(state, {});
  first.runtime.storage.kv.put("b", now + 20);
  first.runtime.storage.kv.put("a", now + 10);
  first.runtime.syncAlarm();
  await first.runtime.flushAlarms();
  assert.equal(state.alarmAtMs, now + 10);
  now += 10;
  await new Cell(state, {}).alarm();
  assert.deepEqual(calls, ["a"]);
  assert.equal(state.alarmAtMs, now + 10);
  now += 10;
  await new Cell(state, {}).alarm();
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(state.alarmAtMs, null);
});

test("a failing alarm service cannot suppress another one or leave a busy loop", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  let n = 0;
  const now = rt.runtime.clock.now();
  const remove = rt.runtime.registerAlarmService({ nextDueMs: () => now, async pump() { throw new Error("offline"); } });
  rt.runtime.registerAlarmService({ nextDueMs: () => n === 0 ? now : null, async pump() { return ++n; } });
  assert.equal(await rt.runtime.alarm(), 1);
  assert.equal(n, 1);
  assert.ok(Number(rt.storage.alarmAtMs) > now);
  remove();
  assert.equal(rt.storage.alarmAtMs, null);
});
