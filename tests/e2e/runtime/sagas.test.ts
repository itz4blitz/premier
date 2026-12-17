// SPDX-License-Identifier: MIT OR Apache-2.0
// Sagas across a cold start: compensations are compiled code plus stored captures, and a rollback is a
// persisted state that an eviction at any point resumes and never turns back into forward progress.

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import type { CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { assertRefused } from "../compiler/harness.ts";
import { crash, isCrash, load, STORED } from "./helpers.ts";

type Rt = Awaited<ReturnType<typeof createTestRuntime>>;
const comps = (rt: Rt) => rt.storage.all(`SELECT label, status FROM _premier_compensations ORDER BY comp_seq`).map((r) => `${r.label}=${r.status}`);
const steps = (rt: Rt) => rt.storage.all(`SELECT step_key, status FROM _premier_steps`).map((r) => `${String(r.step_key).split(":").pop()}=${r.status}`).sort();

test("F3 (probe B): inline compensate and onRollback closures run after a cold start, with the values they captured", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Pay = premier.durable({ name: "saga-b" }, async (ctx, req) => {
      const order = req.order;
      let note = "n/a";
      const c = await ctx.step("charge", {
        run: () => { log.push("CHARGE:" + order); return { id: "ch_" + order }; },
        compensate: (ch) => { log.push("REFUND:" + ch.id + ":" + order); },
      });
      note = "charged " + c.id;
      ctx.onRollback("audit", (a) => { log.push("AUDIT:" + a.why + ":" + note); }, { why: "rollback" });
      await ctx.sleep("settle", "1h");
      await ctx.step("ship", () => { throw new Error("no stock"); });
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Pay, { order: "A" });
  await rt.simulateEviction(h); // the isolate that ran the charge is gone
  await rt.clock.advance("1h");
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.message, "no stock");
  assert.deepEqual(log, ["CHARGE:A", "AUDIT:rollback:charged ch_A", "REFUND:ch_A:A"]);
  assert.deepEqual(comps(rt), ["compensate:charge=EXECUTED", "onRollback:audit=EXECUTED"]);
  rt.close();
});

test("F3: a captured value is the one the variable held when the step ran, not a later one", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Snap = premier.durable({ name: "saga-snap" }, async (ctx) => {
      let tag = "first";
      await ctx.step("a", { run: () => 1, compensate: () => { log.push("undo-a:" + tag); } });
      tag = "second";
      await ctx.step("b", { run: () => 2, compensate: () => { log.push("undo-b:" + tag); } });
      tag = "third";
      await ctx.step("boom", () => { throw new Error("x"); });
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  await rt.start(mod.Snap, {});
  assert.deepEqual(log, ["undo-b:second", "undo-a:first"]);
  rt.close();
});

test("F3: every way to write a compensation is lifted, and two steps that share a label get their own handler ids", async () => {
  const log: string[] = [];
  const api = { undo: (what: string, r: unknown) => log.push(`undo:${what}:${JSON.stringify(r)}`) };
  const mod = await load(
    `const release = (r: number, c: { idempotencyKey: string }) => { log.push("release:" + r + ":" + typeof c.idempotencyKey); };
    export const Forms = premier.durable({ name: "saga-forms" }, async (ctx, input: { id: string }) => {
      const { id } = input;
      const tag = "t-" + id;
      await ctx.step("param", { run: () => 1, compensate: (r: number) => { api.undo(input.id + "/" + tag, r); } });
      await ctx.step("ref", { run: () => 2, compensate: release });
      await ctx.step("none", { run: () => 3, compensate: undefined });
      await ctx.step("fn", { run: () => 4, compensate: function (r) { const tag = "own"; api.undo(tag, r); } });
      for (const tag of ["x", "y"]) {
        await ctx.step("same", { run: () => tag, compensate: (r) => { api.undo("loop-" + tag, r); } });
      }
      await ctx.step("same", { run: () => 9, compensate: () => { api.undo("second-site", id); } });
      throw new Error("stop");
    });`,
    { log, api },
  );
  assert.deepEqual(Object.keys(mod.Forms.compensations ?? {}), ["compensate:param", "compensate:ref", "compensate:fn", "compensate:same", "compensate:same#2"]);
  const rt = await createTestRuntime();
  rt.setCrashHook("after-step:same", crash);
  const h = await rt.start(mod.Forms, { id: "i1" });
  await rt.simulateEviction(h);
  assert.equal(h.status()?.error?.message, "stop");
  assert.deepEqual(log, ['undo:second-site:"i1"', 'undo:loop-y:"y"', 'undo:loop-x:"x"', "undo:own:4", "release:2:string", "undo:i1/t-i1:1"]);
  rt.close();
});

test("M1: two executions of one workflow in one cell each compensate with their own captured values", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Order = premier.durable({ name: "saga-m1" }, async (ctx, req) => {
      await ctx.step("charge", { run: () => { log.push("charge:" + req.order); }, compensate: () => { log.push("refund:" + req.order); } });
      const d = await ctx.waitEvent("w", "go");
      if (!d.ok) throw new Error("declined");
      return "done";
    });`,
    { log },
  );
  for (const evict of [false, true]) {
    log.length = 0;
    const rt = await createTestRuntime();
    const a = await rt.start(mod.Order, { order: "ORDER-A" });
    const b = await rt.start(mod.Order, { order: "ORDER-B" });
    if (evict) await rt.simulateEviction(a);
    await rt.deliverEvent(a, "go", { ok: false });
    assert.deepEqual(log, ["charge:ORDER-A", "charge:ORDER-B", "refund:ORDER-A"], `evict=${evict}`);
    assert.equal(a.status()?.status, "FAILED");
    assert.equal(b.status()?.status, "RUNNING");
    await rt.deliverEvent(b, "go", { ok: true });
    assert.equal(b.status()?.result, "done");
    assert.deepEqual(log, ["charge:ORDER-A", "charge:ORDER-B", "refund:ORDER-A"]);
    rt.close();
  }
});

test("F3: a step in a loop compensates each iteration with that iteration's value, also from inside ctx.map", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Reserve = premier.durable({ name: "saga-loop" }, async (ctx, req) => {
      for (const item of req.items) {
        await ctx.step("reserve", { run: () => { log.push("reserve:" + item); }, compensate: () => { log.push("release:" + item); } });
      }
      await ctx.map(req.extra, (x, i) => ctx.step("extra", { run: () => x * 2, compensate: (doubled) => { log.push("drop:" + x + ":" + doubled + ":" + i); } }), { concurrency: 1 });
      await ctx.sleep("hold", "1d");
      throw new Error("abandoned");
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Reserve, { items: ["a", "b", "c"], extra: [5, 6] });
  await rt.simulateEviction(h);
  await rt.clock.advance("1d");
  assert.equal(h.status()?.status, "FAILED");
  assert.deepEqual(log, ["reserve:a", "reserve:b", "reserve:c", "drop:6:12:1", "drop:5:10:0", "release:c", "release:b", "release:a"]);
  rt.close();
});

test("F2 (probe C): a crash after each compensation resumes the rollback; nothing runs twice and the workflow never goes forward", async () => {
  const log: string[] = [];
  let cCalls = 0;
  const api = { c: () => { log.push(`run:C#${++cCalls}`); if (cCalls === 1) throw new Error("C failed"); return "c"; } };
  const mod = await load(
    `export const Saga = premier.durable({ name: "saga-c" }, async (ctx) => {
      await ctx.step("A", { run: () => { log.push("run:A"); }, compensate: () => { log.push("compensate:A"); } });
      await ctx.step("B", { run: () => { log.push("run:B"); }, compensate: () => { log.push("compensate:B"); } });
      await ctx.step("C", () => api.c());
      return "DONE";
    });`,
    { log, api },
  );
  const rt = await createTestRuntime({ gated: STORED }); // an undo that is stored as done never runs twice
  rt.setCrashHook("after-comp:compensate:B", crash);
  const h = await rt.start(mod.Saga, {});
  assert.deepEqual(log, ["run:A", "run:B", "run:C#1", "compensate:B"]);
  rt.setCrashHook("after-comp:compensate:A", crash);
  await rt.simulateEviction(h);
  assert.deepEqual(log, ["run:A", "run:B", "run:C#1", "compensate:B", "compensate:A"]);
  assert.equal(h.status()?.status, "RUNNING", "the crash hit before the failure was final");
  await rt.simulateEviction(h);
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.message, "C failed");
  assert.equal(h.status()?.result, undefined);
  assert.deepEqual(log, ["run:A", "run:B", "run:C#1", "compensate:B", "compensate:A"]);
  assert.deepEqual(comps(rt), ["compensate:A=EXECUTED", "compensate:B=EXECUTED"]);
  rt.close();
});

test("F2: a rollback that a wait timeout started is not undone by an eviction and a late event", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Hold = premier.durable({ name: "saga-timeout" }, async (ctx) => {
      await ctx.step("A", { run: () => { log.push("run:A"); }, compensate: "undoA" });
      await ctx.step("B", { run: () => { log.push("run:B"); }, compensate: "undoB" });
      await ctx.waitEvent("approve", "go", { timeout: "1h" });
      return "DONE";
    });`,
    { log },
  );
  // Handlers registered by name when the runtime is built are there after a cold start too.
  const handlers = { undoA: () => void log.push("undo:A"), undoB: () => void log.push("undo:B") };
  const rt = await createTestRuntime({ gated: STORED, handlers }); // an undo that is stored as done never runs twice
  const h = await rt.start(mod.Hold, {});
  rt.setCrashHook("after-comp:compensate:B", crash);
  await assert.rejects(() => rt.clock.advance("1h"), isCrash);
  assert.deepEqual(log, ["run:A", "run:B", "undo:B"]);
  await rt.simulateEviction(h);
  await rt.deliverEvent(h, "go", {});
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.code, "PREMIER_E_WAIT_TIMEOUT");
  assert.deepEqual(log, ["run:A", "run:B", "undo:B", "undo:A"]);
  rt.close();
});

test("F2 (probe D): a compensation that throws, or whose handler is gone, is recorded FAILED; the rest still run and the execution ends FAILED naming them", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Saga = premier.durable({ name: "saga-d" }, async (ctx) => {
      await ctx.step("A", { run: () => 1, compensate: () => { log.push("compensate:A"); } });
      await ctx.step("B", { run: () => 2, compensate: () => { log.push("compensate:B"); throw new Error("refund API down"); } });
      await ctx.step("N", { run: () => 3, compensate: "not-registered" });
      await ctx.step("C", () => { log.push("run:C"); throw new Error("C failed"); });
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Saga, {}); // does not reject
  const st = h.status();
  assert.equal(st?.status, "FAILED");
  assert.equal(st?.error?.code, "PREMIER_E_COMPENSATION_FAILED");
  assert.match(st?.error?.message ?? "", /compensate:N/);
  assert.match(st?.error?.message ?? "", /compensate:B/);
  assert.equal((st?.error?.cause as { message?: string })?.message, "C failed");
  // B's failure may be transient, so it runs up to maxCompensationAttempts (3); N's missing handler is not retried.
  const expected = ["run:C", "compensate:B", "compensate:B", "compensate:B", "compensate:A"];
  assert.deepEqual(log, expected);
  assert.deepEqual(comps(rt), ["compensate:A=EXECUTED", "compensate:B=FAILED", "compensate:N=FAILED"]);
  assert.deepEqual(rt.storage.all(`SELECT label, attempts FROM _premier_compensations ORDER BY comp_seq`).map((r) => `${r.label}:${r.attempts}`), [
    "compensate:A:1",
    "compensate:B:3",
    "compensate:N:1",
  ]);
  await rt.runtime.driveTurn(h.executionId);
  await rt.simulateEviction(h);
  assert.deepEqual(log, expected, "a finished rollback is not run again");
  rt.close();
});

test("F10 (probe E): ctx.onRollback registers once however often its block is re-entered", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Once = premier.durable({ name: "saga-e" }, async (ctx) => {
      for (const n of [1, 2]) ctx.onRollback("undo", (a) => { log.push("UNDO:" + a + ":" + n); }, "x");
      await ctx.step("s1", () => 1);
      await ctx.step("s2", () => { throw new Error("late failure"); });
    });`,
    { log },
  );
  const rt = await createTestRuntime();
  rt.setCrashHook("before-step:s1", crash);
  const h = await rt.start(mod.Once, {});
  await rt.simulateEviction(h);
  assert.equal(h.status()?.status, "FAILED");
  assert.deepEqual(log, ["UNDO:x:2", "UNDO:x:1"]);
  assert.deepEqual(comps(rt), ["onRollback:undo=EXECUTED", "onRollback:undo=EXECUTED"]);
  rt.close();
});

test("F6 (probe F): compensations of ctx.all branches are stored when each step commits, so a crash inside the group loses none", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Fan = premier.durable({ name: "saga-f" }, async (ctx) => {
      await ctx.all([
        ctx.step("a", { run: () => { log.push("run:a"); }, compensate: () => { log.push("undo:a"); } }),
        ctx.step("b", { run: async () => { await delay(5); log.push("run:b"); }, compensate: () => { log.push("undo:b"); } }),
      ]);
      await ctx.step("later", () => { throw new Error("later failed"); });
    });`,
    { log, delay },
  );
  const rt = await createTestRuntime({ gated: STORED }); // the compensation is stored with the result: both are there
  rt.setCrashHook("after-step:a", crash);
  const h = await rt.start(mod.Fan, {});
  await delay(20); // the test's "dead" isolate still finishes b; a real crash may or may not
  await rt.simulateEviction(h);
  assert.equal(h.status()?.status, "FAILED");
  assert.deepEqual(log.filter((l) => l.startsWith("run:")).sort(), ["run:a", "run:b"]);
  assert.deepEqual(log.filter((l) => l.startsWith("undo:")), ["undo:b", "undo:a"], "branch order, last first");
  assert.deepEqual(comps(rt).sort(), ["compensate:a=EXECUTED", "compensate:b=EXECUTED"]);
  rt.close();
});

test("F6 (probe G): a branch whose step finishes after a sibling failed is recorded and compensated", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Fan = premier.durable({ name: "saga-g" }, async (ctx) => {
      await ctx.all([
        ctx.step("charge", { run: async () => { await delay(20); log.push("CHARGED"); return { id: "ch_1" }; }, compensate: (c) => { log.push("REFUNDED:" + c.id); } }),
        ctx.step("bad", () => { throw new Error("bad"); }),
      ]);
    });`,
    { log, delay },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Fan, {});
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.message, "bad");
  assert.deepEqual(log, ["CHARGED", "REFUNDED:ch_1"]);
  assert.deepEqual(steps(rt), ["bad=FAILED", "charge=COMPLETED"]);
  assert.deepEqual(comps(rt), ["compensate:charge=EXECUTED"]);
  rt.close();
});

test("F6: a ctx.race loser that finishes anyway is compensated at once, also when the cell is evicted before it could be", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Race = premier.durable({ name: "saga-race" }, async (ctx) => {
      const winner = await ctx.race([
        ctx.step("fast", { run: () => "fast", compensate: () => { log.push("undo:fast"); } }),
        ctx.step("slow", { run: async () => { await delay(20); log.push("SLOW-CHARGED"); return "slow"; }, compensate: () => { log.push("undo:slow"); } }),
      ]);
      await ctx.step("after", () => { log.push("after:" + winner); });
      return winner;
    });`,
    { log, delay },
  );
  for (const crashPoint of [null, "after-step:slow", "after-comp:compensate:slow"]) {
    log.length = 0;
    const rt = await createTestRuntime({ gated: STORED }); // the loser's result is stored before the crash
    if (crashPoint) rt.setCrashHook(crashPoint, crash);
    const h = await rt.start(mod.Race, {});
    await delay(30);
    if (crashPoint) await rt.simulateEviction(h);
    assert.equal(h.status()?.status, "COMPLETED", String(crashPoint));
    assert.equal(h.status()?.result, "fast");
    assert.deepEqual(log, ["SLOW-CHARGED", "undo:slow", "after:fast"], String(crashPoint));
    assert.deepEqual(comps(rt).sort(), ["compensate:fast=PENDING", "compensate:slow=EXECUTED"]);
    rt.close();
  }
});

test("F6: ctx.continueAsNew inside ctx.all/allSettled/race/any/map/retry is refused (PREMIER_E110), while durable waits in branches work via child fibers", async () => {
  for (const group of [
    `ctx.all([ctx.continueAsNew({}), ctx.step("s", () => 1)])`,
    `ctx.allSettled([ctx.continueAsNew({}), ctx.step("s", () => 1)])`,
    `ctx.race([ctx.step("s", () => 1), ctx.continueAsNew({})])`,
    `ctx.any([ctx.step("s", () => 1), ctx.continueAsNew({})])`,
    `ctx.map([1], () => ctx.continueAsNew({}))`,
    `ctx.retry({ maxAttempts: 2 }, () => ctx.continueAsNew({}))`,
  ]) {
    const d = await assertRefused(`export const W = premier.durable({ name: "w" }, async (ctx) => { return await ${group}; });`, "PREMIER_E110");
    assert.match(d.message, /ctx\.continueAsNew/);
  }
  let ran = 0;
  const hand: CompiledWorkflow = {
    $kind: "premier.compiled", name: "hand-wait-in-branch", bundleHash: "sha256:hand", inputSlot: null, exTable: [], meta: {},
    step(f, c) {
      const ctx = c as { all(ops: unknown[]): never; sleep(l: string, d: string): unknown; step(l: string, fn: () => unknown): unknown };
      if (f.$pc !== 0) return { kind: "RETURN", value: f.s.r };
      f.$pc = 1;
      f.$resSlot = "r";
      return { kind: "SUSPEND", op: ctx.all([ctx.sleep("nap", "1h"), ctx.step("s", () => ++ran)]) };
    },
  };
  const rt = await createTestRuntime();
  const h = await rt.start(hand, {});
  assert.equal(h.status()?.status, "RUNNING");
  assert.equal(h.status()?.waitKind, "Join", "root fiber parked in durable Join waiting on branch sleep");
  assert.equal(ran, 1);
  await rt.clock.advance("1h");
  assert.equal(h.status()?.status, "COMPLETED");
  assert.deepEqual(h.status()?.result, [undefined, 1]);
  assert.equal(ran, 1, "completed step inside branch never re-runs on Join wake");
  rt.close();
});

test("M5: a sleep inside finally parks during an unwind, survives a cold start, and the failure still surfaces after it", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Cool = premier.durable({ name: "saga-m5" }, async (ctx) => {
      await ctx.step("charge", { run: () => 1, compensate: () => { log.push("refund"); } });
      try {
        try {
          await ctx.step("a", () => { throw new Error("boom"); });
        } finally {
          await ctx.sleep("cooldown", "1h");
          await ctx.step("inner-cleanup", () => { log.push("inner-cleanup"); });
        }
      } finally {
        await ctx.step("outer-cleanup", () => { log.push("outer-cleanup"); });
      }
      return "end";
    });`,
    { log },
  );
  for (const evict of [false, true]) {
    log.length = 0;
    const rt = await createTestRuntime({ gated: STORED }); // the cleanup step is stored before the crash
    const h = await rt.start(mod.Cool, {});
    assert.equal(h.status()?.status, "RUNNING", `evict=${evict}`);
    assert.equal(h.status()?.waitKind, "Sleep");
    assert.deepEqual(log, [], "nothing after the sleep ran yet");
    if (evict) {
      await rt.simulateEviction(h);
      rt.setCrashHook("after-step:inner-cleanup", crash);
      await assert.rejects(() => rt.clock.advance("1h"), isCrash);
      await rt.simulateEviction(h);
    } else {
      await rt.clock.advance("1h");
    }
    assert.equal(h.status()?.status, "FAILED", `evict=${evict}`);
    assert.equal(h.status()?.error?.message, "boom");
    assert.deepEqual(log, ["inner-cleanup", "outer-cleanup", "refund"], `evict=${evict}`);
    rt.close();
  }
});

test("M5: a finally block that runs during an unwind can catch its own errors, retry with backoff, and be cancelled", async () => {
  const log: string[] = [];
  let tries = 0;
  const api = { flaky: () => { if (++tries < 2) throw new Error("flaky"); log.push("flaky-ok"); } };
  const mod = await load(
    `export const Fin = premier.durable({ name: "saga-fin" }, async (ctx) => {
      try {
        await ctx.step("a", () => { throw new Error("boom"); });
      } finally {
        try {
          await ctx.step("inner", () => { throw new Error("inner"); });
        } catch (e) {
          await ctx.step("note", () => { log.push("caught:" + e.message); });
        }
        await ctx.step("flaky", { run: () => api.flaky(), retry: { maxAttempts: 3, backoffMs: 60000 } });
        await ctx.sleep("nap", "1h");
        log.push("after-nap");
      }
    });`,
    { log, api },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Fin, {});
  assert.equal(h.status()?.waitKind, "Retry");
  await rt.simulateEviction(h);
  await rt.clock.advance("1m");
  assert.deepEqual(log, ["caught:inner", "flaky-ok"]);
  assert.equal(h.status()?.waitKind, "Sleep");
  await rt.cancel(h);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["caught:inner", "flaky-ok"], "cancelling leaves the finally that was already running");
  rt.close();
});

test("M5: an exception entering catch or finally is checkpointed with only the slots that block still reads", async () => {
  const log: string[] = [];
  const api = { open: () => ({ close() {} }), use: () => { throw new Error("use failed"); } };
  const mod = await load(
    `export const Prune = premier.durable({ name: "saga-prune" }, async (ctx) => {
      try {
        const sock = api.open();
        api.use(sock);
      } catch (e) {
        await ctx.step("note", () => { log.push("caught:" + e.message); });
      }
      try {
        const sock = api.open();
        api.use(sock);
      } finally {
        await ctx.step("cleanup", () => { log.push("cleanup"); });
      }
    });`,
    { log, api },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Prune, {});
  assert.deepEqual(log, ["caught:use failed", "cleanup"]);
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.message, "use failed");
  rt.close();

  const held = await assertRefused(
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const done = () => 1;
      try { api.risky(); } finally { done(); }
      await ctx.step("x", () => 1);
    });`,
    "PREMIER_E301",
  );
  assert.match(held.message, /`finally` block/);
});

test("a function-valued compensate that reaches the runtime uncompiled is refused before the step runs", async () => {
  let ran = 0;
  const hand = (name: string, call: (ctx: { step(l: string, o: unknown): unknown; onRollback(l: string, f: unknown): void }) => unknown): CompiledWorkflow => ({
    $kind: "premier.compiled", name, bundleHash: "sha256:hand", inputSlot: null, exTable: [], meta: {},
    step(f, c) {
      if (f.$pc !== 0) return { kind: "RETURN", value: "done" };
      f.$pc = 1;
      return { kind: "SUSPEND", op: call(c as never) as never };
    },
  });
  const rt = await createTestRuntime();
  const viaStep = await rt.start(hand("hand-comp", (ctx) => ctx.step("x", { run: () => ++ran, compensate: () => {} })), {});
  const viaRollback = await rt.start(hand("hand-rb", (ctx) => { ctx.onRollback("r", () => {}); return ctx.step("y", () => ++ran); }), {});
  for (const h of [viaStep, viaRollback]) {
    assert.equal(h.status()?.status, "FAILED");
    assert.equal(h.status()?.error?.code, "PREMIER_E_UNCOMPILED_COMPENSATION");
  }
  assert.equal(ran, 0);
  assert.deepEqual(comps(rt), []);
  rt.close();
});

test("the compiler refuses a compensation it cannot lift: a capture no checkpoint can store, a use of ctx, a write to a captured variable", async () => {
  const wrap = (body: string) => `export const W = premier.durable({ name: "w" }, async (ctx) => { ${body} });`;
  const closure = await assertRefused(wrap(`const undo = () => 1; await ctx.step("x", { run: () => 1, compensate: () => undo() });`), "PREMIER_E301");
  assert.match(closure.message, /undo/);
  await assertRefused(wrap(`const undo = () => 1; ctx.onRollback("r", () => undo()); await ctx.step("x", () => 1);`), "PREMIER_E301");
  await assertRefused(wrap(`await ctx.step("x", { run: () => 1, compensate: () => ctx.uuid() });`), "PREMIER_E111");
  await assertRefused(wrap(`let n = 0; await ctx.step("x", { run: () => 1, compensate: () => { n = 1; } }); return n;`), "PREMIER_E111");
  await assertRefused(wrap(`let n = 0; ctx.onRollback("r", () => { n++; }); await ctx.step("x", () => 1); return n;`), "PREMIER_E111");
  await assertRefused(wrap(`await ctx.step("x", { run: () => 1, compensate(r) { return r; } });`), "PREMIER_E111");
  await assertRefused(wrap(`await ctx.step("x", { run: () => 1, compensate: Math.random() > 2 ? () => {} : "named" });`), "PREMIER_E111");
});
