// SPDX-License-Identifier: MIT OR Apache-2.0
// Unwinding: a failure or cancellation on its way out stays pending through whatever its finally blocks do,
// and a cancellation starts from where the workflow really is, not from its last checkpoint.

import test from "node:test";
import assert from "node:assert/strict";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { assertSameAsNative } from "../compiler/harness.ts";
import { crash, load } from "./helpers.ts";

const wrap = (body: string): string => `export const W = premier.durable({ name: "unwind" }, async (ctx) => {
  const log: string[] = [];
  ${body}
});`;

// What the finally block of a failing try does with an error of its own.
const INNER = `try { try { await ctx.step("b", () => { throw new Error("B"); }); } finally { log.push(await ctx.step("f", () => "f")); } }
      catch (e) { log.push("caught " + e.message); }`;

test("runtime R1: a throw pending over a finally survives that finally catching its own error through an inner try/finally", async () => {
  const shapes: Record<string, string> = {
    "the reported shape": `try { await ctx.step("a", () => { throw new Error("A"); }); } finally { ${INNER} } return log;`,
    "synchronous throws only": `try { throw new Error("A"); } finally { try { try { throw new Error("B"); } finally { log.push("f"); } } catch (e) { log.push("caught " + e.message); } log.push(await ctx.step("t", () => "t")); } return log;`,
    "under an outer catch": `try { try { await ctx.step("a", () => { throw new Error("A"); }); } finally { ${INNER} } log.push("must not run"); } catch (o) { log.push("outer " + o.message); } return log;`,
    "three unwinds deep": `try { await ctx.step("a", () => { throw new Error("A"); }); } finally {
      try { try { throw new Error("B"); } finally { ${INNER.replaceAll('"b"', '"c"').replaceAll('"f"', '"g"').replaceAll('"B"', '"C"')} } } catch (e2) { log.push("caught2 " + e2.message); }
    } return log;`,
    "the inner error is not caught and replaces the outer one": `try { await ctx.step("a", () => { throw new Error("A"); }); } finally { try { await ctx.step("b", () => { throw new Error("B"); }); } finally { log.push(await ctx.step("f", () => "f")); } } return log;`,
    "a pending return through the same shape": `try { return "returned"; } finally { ${INNER} } return log;`,
    "a caught throw leaves nothing behind for a later return through the same finally": `for (const i of [1, 2]) { try { try { if (i === 1) throw new Error("A"); return "returned " + i; } finally { log.push(await ctx.step("f", () => "f")); } } catch (e) { log.push("caught " + e.message); } } return log;`,
  };
  for (const [name, body] of Object.entries(shapes)) {
    await assert.doesNotReject(assertSameAsNative(wrap(body), {}), name);
  }
});

const SAGA = `export const Pay = premier.durable({ name: "unwind-saga" }, async (ctx, req) => {
  await ctx.step("reserve", { run: () => { fx("reserve"); return 1; }, compensate: () => { fx("UNDO-reserve"); } });
  try {
    if (req.cancel) await ctx.sleep("hold", "1h");
    else await ctx.step("charge", () => { fx("charge"); throw new Error("card declined"); });
  } finally {
    try {
      try { await ctx.step("notify", () => { fx("notify"); throw new Error("smtp down"); }); }
      finally { await ctx.step("audit", () => { fx("audit"); }); }
    } catch (e) { fx("ignored"); }
  }
  await ctx.step("ship", () => { fx("SHIP"); });
  return "shipped";
});`;

test("runtime R1: the saga form fails with the declined charge and rolls back, at every crash point of the finally", async () => {
  const log: string[] = [];
  const mod = await load(SAGA, { fx: (s: string) => void log.push(s) });
  for (const point of [null, "after-step:charge", "after-step:notify", "before-step:audit", "after-step:audit"]) {
    log.length = 0;
    const rt = await createTestRuntime();
    if (point) rt.setCrashHook(point, crash);
    const h = await rt.start(mod.Pay, {});
    if (point) await rt.simulateEviction(h);
    assert.deepEqual([h.status()?.status, h.status()?.error?.message], ["FAILED", "card declined"], String(point));
    assert.ok(!log.includes("SHIP"), `${point}: nothing after the try runs`);
    assert.deepEqual(log.filter((l) => l === "UNDO-reserve"), ["UNDO-reserve"], `${point}: the compensation runs once`);
    rt.close();
  }
});

test("runtime R1: a cancellation is not swallowed by a finally that catches its own error through an inner try/finally", async () => {
  const log: string[] = [];
  const mod = await load(SAGA, { fx: (s: string) => void log.push(s) });
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Pay, { cancel: true });
  await rt.cancel(h);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["reserve", "notify", "audit", "ignored", "UNDO-reserve"]);
  rt.close();
});

const BACKOFF = `export const Job = premier.durable({ name: "unwind-backoff" }, async (ctx, req) => {
  await ctx.step("acquire", { run: () => { fx("acquire"); }, compensate: () => { fx("UNDO-acquire"); } });
  try {
    fx("try entered");
    await ctx.step("call", { retry: { maxAttempts: 5, backoffMs: 60000 }, run: (s) => { fx("call#" + s.attempt); if (req.fail) throw new Error("upstream down"); } });
    await ctx.sleep("settle", "1h");
  } finally {
    await ctx.step("release", () => { fx("release"); });
  }
  return "done";
});`;

test("runtime R3: cancelling during a step's retry backoff runs the finally around that step", async () => {
  const log: string[] = [];
  const mod = await load(BACKOFF, { fx: (s: string) => void log.push(s) });
  for (const viaAlarm of [false, true]) {
    log.length = 0;
    const rt = await createTestRuntime();
    const h = await rt.start(mod.Job, { fail: true });
    assert.equal(h.status()?.waitKind, "Retry");
    if (viaAlarm) {
      rt.runtime.requestCancel(h.executionId);
      await rt.simulateEviction(h);
    } else {
      await rt.cancel(h);
    }
    assert.equal(h.status()?.status, "CANCELLED");
    assert.deepEqual(log.filter((l) => l !== "try entered"), ["acquire", "call#1", "release", "UNDO-acquire"]);
    rt.close();
  }
});

test("runtime R3: cancelling after a turn was cut inside a step runs the finally around that step", async () => {
  const log: string[] = [];
  const mod = await load(BACKOFF, { fx: (s: string) => void log.push(s) });
  for (const point of ["after-step:call", "after-run:call", "before-step:call"]) {
    log.length = 0;
    const rt = await createTestRuntime();
    rt.setCrashHook(point, crash);
    const h = await rt.start(mod.Job, { fail: false });
    rt.runtime.requestCancel(h.executionId);
    await rt.runtime.flushAlarms(); // a host flushes before it answers a cancel
    await rt.simulateEviction(h);
    assert.equal(h.status()?.status, "CANCELLED", point);
    assert.deepEqual(log.filter((l) => l !== "try entered").slice(-2), ["release", "UNDO-acquire"], point);
    assert.equal(log.filter((l) => l.startsWith("call#")).length, point === "before-step:call" ? 0 : 1, `${point}: the cut-off step is not run again for a cancel`);
    rt.close();
  }
});

test("runtime R3: a cancel while parked on a sleep or an event still unwinds from the wait, and one before the first turn ends CANCELLED", async () => {
  const log: string[] = [];
  const mod = await load(BACKOFF, { fx: (s: string) => void log.push(s) });
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Job, { fail: false });
  assert.equal(h.status()?.waitKind, "Sleep");
  await rt.cancel(h);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log.filter((l) => l !== "try entered"), ["acquire", "call#1", "release", "UNDO-acquire"]);

  log.length = 0;
  rt.runtime.startExecution("never-driven", mod.Job, { fail: false });
  rt.runtime.requestCancel("never-driven");
  await rt.runtime.driveTurn("never-driven");
  assert.equal(rt.runtime.getExecutionState("never-driven")?.status, "CANCELLED");
  assert.deepEqual(log, [], "nothing of the workflow ran");
  rt.close();
});

test("RT3-1: cancel during the last step of a try block or at a cut entering finally still runs the finally", async () => {
  const log: string[] = [];
  let onWork: (() => void) | null = null;
  const mod = await load(
    `export const OneStepTry = premier.durable({ name: "rt3-1" }, async (ctx) => {
      await ctx.step("lock", { run: () => { fx("lock"); return "L"; }, compensate: () => { fx("UNDO-lock"); } });
      try {
        await ctx.step("work", () => { fx("work"); hook(); });
      } finally {
        await ctx.step("release", () => { fx("release"); });
        await ctx.step("release-2", () => { fx("release-2"); });
      }
      return "done";
    });`,
    { fx: (s: string) => void log.push(s), hook: () => onWork?.() },
  );

  // Case A: cancel requested while the last step of the try block is running.
  const rt1 = await createTestRuntime();
  onWork = () => rt1.runtime.requestCancel("exec-a");
  const h1 = await rt1.start(mod.OneStepTry, {}, { executionId: "exec-a" });
  assert.equal(h1.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["lock", "work", "release", "release-2", "UNDO-lock"]);
  rt1.close();

  // Case B: turn cut at before-step:release, then cancel before cold start.
  log.length = 0;
  onWork = null;
  const rt2 = await createTestRuntime();
  rt2.setCrashHook("before-step:release", crash);
  const h2 = await rt2.start(mod.OneStepTry, {}, { executionId: "exec-b" });
  rt2.runtime.requestCancel(h2.executionId);
  await rt2.runtime.flushAlarms(); // a host flushes before it answers a cancel
  await rt2.simulateEviction(h2);
  assert.equal(h2.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["lock", "work", "release", "release-2", "UNDO-lock"]);
  rt2.close();
});

test("RT3-2: cancel requested while a step is running is not lost when that step fails under a catch", async () => {
  const log: string[] = [];
  let onFail: (() => void) | null = null;
  const mod = await load(
    `export const CaughtFail = premier.durable({ name: "rt3-2" }, async (ctx) => {
      await ctx.step("lock", { run: () => { fx("lock"); return 1; }, compensate: () => { fx("UNDO-lock"); } });
      try {
        await ctx.step("work", () => { fx("work"); hook(); throw new Error("boom"); });
      } catch {
        fx("caught");
      }
      await ctx.step("after", () => { fx("after"); });
      return "done";
    });`,
    { fx: (s: string) => void log.push(s), hook: () => onFail?.() },
  );
  const rt = await createTestRuntime();
  onFail = () => rt.runtime.requestCancel("exec-rt3-2");
  const h = await rt.start(mod.CaughtFail, {}, { executionId: "exec-rt3-2" });
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["lock", "work", "UNDO-lock"]);
  rt.close();
});

test("RT3-3: a throw escaping a cancellation's finally block cannot be swallowed by an outer catch", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const OuterCatch = premier.durable({ name: "rt3-3" }, async (ctx) => {
      await ctx.step("reserve", { run: () => { fx("reserve"); return 1; }, compensate: () => { fx("UNDO-reserve"); } });
      try {
        try {
          try {
            await ctx.sleep("nap", "1h");
          } finally {
            await ctx.step("release", () => { fx("release"); throw new Error("release failed"); });
          }
        } finally {
          await ctx.step("outer-fin", () => { fx("outer-fin"); });
        }
      } catch {
        fx("outer-catch");
      }
      await ctx.step("ship", () => { fx("ship"); });
      return "shipped";
    });`,
    { fx: (s: string) => void log.push(s) },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.OuterCatch, {});
  await rt.cancel(h);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["reserve", "release", "outer-fin", "UNDO-reserve"]);
  rt.close();
});

test("RT3-4: a duplicate cancel while a cancellation's finally is parked leaves that finally alone", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const DupCancel = premier.durable({ name: "rt3-4" }, async (ctx) => {
      await ctx.step("acquire", { run: () => { fx("acquire"); return 1; }, compensate: () => { fx("UNDO-acquire"); } });
      try {
        await ctx.sleep("nap", "1h");
      } finally {
        await ctx.step("close-1", () => { fx("close-1"); });
        await ctx.sleep("fin-nap", "10m");
        await ctx.step("close-2", () => { fx("close-2"); });
      }
      return "done";
    });`,
    { fx: (s: string) => void log.push(s) },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.DupCancel, {});
  await rt.cancel(h);
  assert.equal(h.status()?.status, "RUNNING");
  assert.equal(h.status()?.waitKind, "Sleep");
  // Second cancel while the first cancel's finally is sleeping must not cut close-2 short.
  await rt.cancel(h);
  assert.equal(h.status()?.status, "RUNNING");
  await rt.clock.advance("10m");
  assert.equal(h.status()?.status, "CANCELLED");
  assert.deepEqual(log, ["acquire", "close-1", "close-2", "UNDO-acquire"]);
  rt.close();
});
