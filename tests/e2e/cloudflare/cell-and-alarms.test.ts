// SPDX-License-Identifier: MIT OR Apache-2.0
// createPremierCellClass on the real Durable Object storage shape, and the single alarm shared by every execution in a cell.

import test from "node:test";
import assert from "node:assert/strict";
import { createPremierCellClass } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load } from "../runtime/helpers.ts";
import { createWorkerdShapedState, fireAlarms, rpc } from "./helpers.ts";

const HOUR = 3_600_000;

async function sleepers(woke: string[]) {
  return await load(
    `export const Sleeper = premier.durable({ name: "cf-sleeper" }, async (ctx, req) => {
      await ctx.sleep("nap", req.ms);
      await ctx.step("woke", () => log.woke(req.id));
      return { id: req.id };
    });
    export const Charge = premier.durable({ name: "cf-charge" }, async (ctx, req) => {
      const c = await ctx.step("charge", () => log.woke("charge:" + req.id));
      await ctx.step("ship", () => log.woke("ship:" + req.id));
      return { charged: c };
    });`,
    { log: { woke: (id: string) => woke.push(id) } },
  );
}

async function call(cell: { fetch(r: Request): Promise<Response> }, method: string, args: unknown) {
  const res = await cell.fetch(rpc([{ id: 1, method, args }]));
  assert.equal(res.status, 200, await res.clone().text());
  const [item] = (await res.json()) as Array<{ ok: boolean; result?: any; error?: { code?: string; message: string } }>;
  assert.equal(item.ok, true, JSON.stringify(item.error));
  return item.result;
}

test("F4: the cell class constructs on a storage object with exactly the real Durable Object API and runs a workflow", async () => {
  const woke: string[] = [];
  const mod = await sleepers(woke);
  const state = createWorkerdShapedState();
  const Cell = createPremierCellClass({ workflows: [mod.Charge], dangerouslyAllowUnauthenticatedRpc: true });
  const cell = new Cell(state, {});

  const st = await call(cell, "premier.start", { executionId: "e1", workflow: "cf-charge", input: { id: "o1" } });
  assert.equal(st.status, "COMPLETED");
  assert.deepEqual(woke, ["charge:o1", "ship:o1"]);
  assert.equal(state.rows(`SELECT status FROM _premier_steps`).length, 2);

  // A second instance over the same storage is a cold start: it reads what the first one wrote.
  const again = new Cell(state, {});
  assert.deepEqual((await call(again, "premier.status", { executionId: "e1" })).result, { charged: 1 });
});

test("F5/M2: executions sleeping different durations in one cell all wake, in order, also when one starts in between", async () => {
  for (const order of [["a", "b"], ["b", "a"]] as const) {
    const woke: string[] = [];
    const mod = await sleepers(woke);
    const state = createWorkerdShapedState();
    const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
    const t0 = clock.nowMs;
    const Cell = createPremierCellClass({ workflows: [mod.Sleeper], clock: { now: () => clock.nowMs }, dangerouslyAllowUnauthenticatedRpc: true });
    const cell = new Cell(state, {});
    const ms = { a: 2 * HOUR, b: 1 * HOUR };

    for (const id of order) await call(cell, "premier.start", { executionId: id, workflow: "cf-sleeper", input: { id, ms: ms[id] } });
    assert.equal(state.alarmAtMs, t0 + HOUR, `the one alarm is the earliest wake (started ${order.join(" then ")})`);

    // 30 minutes in, a third execution starts with the shortest sleep of all.
    assert.deepEqual(await fireAlarms(state, cell, clock, t0 + HOUR / 2), []);
    await call(cell, "premier.start", { executionId: "c", workflow: "cf-sleeper", input: { id: "c", ms: HOUR / 6 } });
    assert.equal(state.alarmAtMs, t0 + HOUR / 2 + HOUR / 6);

    const fired = await fireAlarms(state, cell, clock, t0 + 3 * HOUR);
    assert.deepEqual(woke, ["c", "b", "a"]);
    assert.deepEqual(fired, [t0 + HOUR / 2 + HOUR / 6, t0 + HOUR, t0 + 2 * HOUR], "one alarm per wake, each at its own time");
    for (const id of ["a", "b", "c"]) assert.equal((await call(cell, "premier.status", { executionId: id })).status, "COMPLETED");
  }
});

test("F5/M2: the test runtime's alarm has the same single slot, and its clock wakes every sleeper in order", async () => {
  const woke: string[] = [];
  const mod = await sleepers(woke);
  const rt = await createTestRuntime();
  const t0 = rt.clock.now();

  // The slot itself: the last call wins, as on a Durable Object.
  rt.storage.setAlarm(t0 + 5);
  rt.storage.setAlarm(t0 + 9);
  assert.equal(rt.storage.alarmAtMs, t0 + 9);
  rt.storage.alarmAtMs = null;

  const a = await rt.start(mod.Sleeper, { id: "a", ms: 2 * HOUR });
  const b = await rt.start(mod.Sleeper, { id: "b", ms: HOUR });
  assert.equal(rt.storage.alarmAtMs, t0 + HOUR);
  await rt.clock.advance("30m");
  const c = await rt.start(mod.Sleeper, { id: "c", ms: HOUR / 6 });
  assert.equal(rt.storage.alarmAtMs, t0 + HOUR / 2 + HOUR / 6);
  await rt.clock.advance("3h");
  assert.deepEqual(woke, ["c", "b", "a"]);
  for (const h of [a, b, c]) assert.equal(h.status()?.status, "COMPLETED");
  rt.close();
});

test("alarm: an execution that cannot be driven does not stop the others, and is tried again later", async () => {
  const woke: string[] = [];
  const mod = await sleepers(woke);
  const state = createWorkerdShapedState();
  const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
  const t0 = clock.nowMs;
  const opts = { clock: { now: () => clock.nowMs }, dangerouslyAllowUnauthenticatedRpc: true };
  const first = new (createPremierCellClass({ ...opts, workflows: [mod.Sleeper, mod.Charge] }))(state, {});
  await call(first, "premier.start", { executionId: "a", workflow: "cf-sleeper", input: { id: "a", ms: HOUR } });
  await call(first, "premier.start", { executionId: "b", workflow: "cf-sleeper", input: { id: "b", ms: HOUR } });
  // Storage refuses the write that starts a's next step, so a's turn throws.
  const exec = state.storage.sql.exec;
  state.storage.sql.exec = (query: string, ...bindings: unknown[]) => {
    if (bindings[0] === "a" && /INSERT(?: OR IGNORE)? INTO _premier_steps/.test(query)) throw new Error("disk I/O error");
    return exec(query, ...bindings);
  };

  const errors: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const cell = new (createPremierCellClass({ ...opts, workflows: [mod.Sleeper] }))(state, {});
    const fired = await fireAlarms(state, cell, clock, t0 + HOUR);
    assert.deepEqual(woke, ["b"], "b woke although a, due at the same time, threw");
    assert.deepEqual(fired, [t0 + HOUR]);
    assert.equal(errors.length, 1, "the failure is reported");
    assert.equal(state.alarmAtMs, t0 + HOUR + 60_000, "a is retried later, not in a tight loop");
  } finally {
    console.error = realError;
  }
});

test("alarm: a turn an eviction cut off is picked up at the next cold start, without running a committed step again", async () => {
  const woke: string[] = [];
  const mod = await sleepers(woke);
  const state = createWorkerdShapedState();
  const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
  const Cell = createPremierCellClass({ workflows: [mod.Charge], clock: { now: () => clock.nowMs }, dangerouslyAllowUnauthenticatedRpc: true });
  const dying = new Cell(state, {});
  dying.runtime.setCrashHook("after-step:charge", crash);
  const res = await dying.fetch(rpc([{ id: 1, method: "premier.start", args: { executionId: "e", workflow: "cf-charge", input: { id: "o" } } }]));
  assert.equal(((await res.json()) as Array<{ ok: boolean }>)[0].ok, false);
  assert.deepEqual(woke, ["charge:o"]);
  const recovery = state.alarmAtMs;
  assert.ok(recovery !== null && recovery <= clock.nowMs + 60_000, "the committed step keeps its recovery alarm");
  clock.nowMs = recovery;

  const cell = new Cell(state, {});
  assert.equal(state.alarmAtMs, clock.nowMs, "the cold start asks for an alarm now");
  await fireAlarms(state, cell, clock, clock.nowMs);
  assert.deepEqual(woke, ["charge:o", "ship:o"]);
  assert.equal((await call(cell, "premier.status", { executionId: "e" })).status, "COMPLETED");
  assert.equal(state.alarmAtMs, clock.nowMs + 30 * 24 * 60 * 60 * 1000 + 1, "only the 30-day retention GC alarm remains");
  await fireAlarms(state, cell, clock, state.alarmAtMs!);
  assert.equal(state.alarmAtMs, null, "once retention prunes the terminal execution, no alarm remains");
});
