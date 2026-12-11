// SPDX-License-Identifier: MIT OR Apache-2.0
// Runtime hardening regressions: durableGenerate budget/ALS/secrets/refund, non-blocking ctx.race & nested ctx.all
// replay, ctx.map sync throw safety, continueAsNew storage cleanup & op support, deliverEvent safety, nested try/finally.

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { DurableOp, PremierUncompiledFrameError } from "../../../packages/core/src/index.ts";
import { durableGenerate } from "../../../packages/ai/src/index.ts";
import type { CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load } from "./helpers.ts";

test("durableGenerate: rejects negative maxCostNanos and negative reported costNanos with PREMIER_E_AI_BUDGET_INVALID", async () => {
  const negReport = async () => ({ output: "free?", costNanos: -500n });
  const mod = await load(
    `export const NegMax = premier.durable({ name: "rt-ai-neg-max" }, async (ctx) => {
      return await durableGenerate(ctx, "bad", { maxCostNanos: -1n, provider: async () => ({ output: "x", costNanos: 1n }) });
    });
    export const NegCost = premier.durable({ name: "rt-ai-neg-cost" }, async (ctx) => {
      try {
        await durableGenerate(ctx, "bad-cost", { maxCostNanos: 600n, provider: negReport });
      } catch (e) {
        return { code: e.code };
      }
      return { code: null };
    });`,
    { durableGenerate, negReport },
  );

  const rt1 = await createTestRuntime({ maxBudgetNanos: 1000n });
  const h1 = await rt1.start(mod.NegMax, {});
  assert.equal(h1.status()?.status, "FAILED");
  assert.equal(h1.status()?.error?.code, "PREMIER_E_AI_BUDGET_INVALID");
  rt1.close();

  const rt2 = await createTestRuntime({ maxBudgetNanos: 1000n });
  const h2 = await rt2.start(mod.NegCost, {});
  assert.equal(h2.status()?.status, "COMPLETED");
  assert.deepEqual(h2.status()?.result, { code: "PREMIER_E_AI_BUDGET_INVALID" });
  // Negative reported cost must NOT shrink committed spend: worstCaseNanos stays reserved as AMBIGUOUS_ESTIMATE.
  const rows = rt2.storage.all(`SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger`);
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ status: "AMBIGUOUS_ESTIMATE", reserved_nanos: "600", settled_nanos: "600" }]);
  rt2.close();
});

test("durableGenerate: runs provider inside stepBarrierALS with secret/signal, scrubs secrets on throw, and forbids returning Secret<T>", async () => {
  let sawSignal = false;
  let caughtBarrier = false;
  const mod = await load(
    `export const SecretScrub = premier.durable({ name: "rt-ai-scrub" }, async (ctx) => {
      const keyRef = ctx.secret("OPENAI_KEY");
      return await durableGenerate(ctx, "call", {
        maxCostNanos: 100n,
        provider: async ({ secret, signal }) => {
          state.sawSignal = signal instanceof AbortSignal;
          const s = secret(keyRef).expose();
          throw new Error("Upstream rejected key " + s);
        },
      });
    });
    export const ReturnSecret = premier.durable({ name: "rt-ai-ret-secret" }, async (ctx) => {
      const keyRef = ctx.secret("OPENAI_KEY");
      return await durableGenerate(ctx, "leak", {
        maxCostNanos: 100n,
        provider: async ({ secret }) => ({ output: secret(keyRef), costNanos: 10n }),
      });
    });`,
    {
      durableGenerate,
      state: {
        set sawSignal(v: boolean) { sawSignal = v; },
      },
    },
  );

  const rt1 = await createTestRuntime({ secrets: { OPENAI_KEY: "sk-top-secret-999" } });
  const h1 = await rt1.start(mod.SecretScrub, {});
  assert.equal(sawSignal, true);
  assert.equal(h1.status()?.status, "FAILED");
  assert.ok(!String(h1.status()?.error?.message).includes("sk-top-secret-999"), "secret must be scrubbed from error message");
  assert.match(String(h1.status()?.error?.message), /\[REDACTED:Secret\]/);

  // Layer-2 runtime defense-in-depth: even if a provider bypasses static E203/E102 and invokes `ctx.step(...)`
  // inside `durableGenerate`, `stepBarrierALS` throws `PremierUncompiledFrameError`.
  const barrierWf = {
    $kind: "premier.compiled" as const,
    name: "rt-ai-barrier",
    bundleHash: "hash-rt-ai-barrier",
    replayPlanHash: "rplan:rt-ai-barrier",
    inputSlot: "in",
    exTable: [],
    meta: {},
    step(frame: { $pc: number }, ctx: { step: (l: string, fn: () => number) => unknown }) {
      if (frame.$pc === 0) {
        frame.$pc = 1;
        return {
          kind: "SUSPEND" as const,
          op: durableGenerate(ctx as never, "barrier", {
            maxCostNanos: 100n,
            provider: async () => {
              try {
                ctx.step("nested", () => 1);
              } catch (e) {
                if (e instanceof PremierUncompiledFrameError) caughtBarrier = true;
              }
              return { output: "ok", costNanos: 10n };
            },
          }),
        };
      }
      return { kind: "RETURN" as const, value: "ok" };
    },
  };
  await rt1.start(barrierWf as never, {});
  assert.equal(caughtBarrier, true);
  rt1.close();

  const rt2 = await createTestRuntime({ secrets: { OPENAI_KEY: "sk-top-secret-999" } });
  const h2 = await rt2.start(mod.ReturnSecret, {});
  assert.equal(h2.status()?.status, "FAILED");
  assert.match(String(h2.status()?.error?.message), /PREMIER_E301/);
  rt2.close();
});

test("durableGenerate: missing mockAi/provider refunds ledger reservation (0n) instead of debiting AMBIGUOUS_ESTIMATE", async () => {
  const mod = await load(
    `export const NoProvider = premier.durable({ name: "rt-ai-refund" }, async (ctx) => {
      try {
        await durableGenerate(ctx, "missing", { maxCostNanos: 900n });
      } catch {
        // After local pre-flight error refunded its 900n, a 900n call still fits inside a 1000n cap.
        return await durableGenerate(ctx, "ok", { maxCostNanos: 900n });
      }
      return "unexpected";
    });`,
    { durableGenerate },
  );

  const rt = await createTestRuntime({ maxBudgetNanos: 1000n, mockAi: { ok: "worked" } });
  const h = await rt.start(mod.NoProvider, {});
  assert.equal(h.status()?.status, "COMPLETED");
  assert.equal(h.status()?.result, "worked");
  const rows = rt.storage.all(`SELECT label, status, settled_nanos FROM _premier_ai_ledger ORDER BY created_at_ms, entry_id`);
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { label: "missing", status: "REFUNDED", settled_nanos: "0" },
      { label: "ok", status: "AMBIGUOUS_ESTIMATE", settled_nanos: "900" },
    ],
  );
  rt.close();
});

test("ctx.race: does not block on a hung/uncooperative loser and aborts its signal", async () => {
  let loserAborted = false;
  const mod = await load(
    `export const FastVsHung = premier.durable({ name: "rt-race-hung" }, async (ctx) => {
      return await ctx.race([
        ctx.step("fast", () => "winner"),
        ctx.step("hung", ({ signal }) => {
          signal.addEventListener("abort", () => { flag.aborted = true; });
          return new Promise(() => {});
        }),
      ]);
    });`,
    { flag: { set aborted(v: boolean) { loserAborted = v; } } },
  );

  const rt = await createTestRuntime();
  const t0 = Date.now();
  const h = await rt.start(mod.FastVsHung, {});
  const elapsed = Date.now() - t0;
  assert.equal(h.status()?.status, "COMPLETED");
  assert.equal(h.status()?.result, "winner");
  assert.equal(loserAborted, true);
  assert.ok(elapsed < 1000, `ctx.race should not block on hung loser (took ${elapsed}ms)`);
  rt.close();
});

test("ctx.race nested inside ctx.all preserves winner compensation order across crash replay", async () => {
  const undoOrder: string[] = [];
  const mod = await load(
    `export const Nested = premier.durable({ name: "rt-race-in-all" }, async (ctx) => {
      await ctx.all([
        ctx.race([
          ctx.step("r0", {
            run: () => "win0",
            compensate: () => { undoOrder.push("undo:r0"); },
          }),
          ctx.step("r1", async ({ signal }) => {
            await delay(30);
            if (signal.aborted) throw new Error("aborted");
            return "lose1";
          }),
        ]),
        ctx.step("sibling", {
          run: async () => { await delay(10); return "sib"; },
          compensate: () => { undoOrder.push("undo:sibling"); },
        }),
      ]);
      throw new Error("trigger rollback");
    });`,
    { undoOrder, delay },
  );

  const rt = await createTestRuntime();
  // Crash right after sibling commits, BEFORE outer ctx.all orders branch compensations.
  rt.setCrashHook("after-step:sibling", crash);
  const h = await rt.start(mod.Nested, {});
  assert.equal(h.status()?.status, "RUNNING");
  await rt.simulateEviction(h);
  assert.equal(h.status()?.status, "FAILED");
  // Deterministic LIFO branch order: branch 1 (sibling) unwinds before branch 0 (race winner r0).
  assert.deepEqual(undoOrder, ["undo:sibling", "undo:r0"]);
  rt.close();
});

test("ctx.map: sync callback throw or non-DurableOp return aborts siblings and is caught by workflow try/catch", async () => {
  let abortedSiblings = 0;
  const mod = await load(
    `export const MapSyncThrow = premier.durable({ name: "rt-map-sync-throw" }, async (ctx) => {
      try {
        return await ctx.map([0, 1, 2], (x) => {
          if (x === 1) throw new Error("sync-boom");
          return ctx.step("item-" + x, async ({ signal }) => {
            await delay(20);
            if (signal.aborted) state.aborted();
            return x;
          });
        }, { concurrency: 2 });
      } catch (e) {
        return { caught: e.message };
      }
    });
    export const MapBadReturn = premier.durable({ name: "rt-map-bad-ret" }, async (ctx) => {
      try {
        return await ctx.map([0], () => "not-a-durable-op");
      } catch (e) {
        return { caught: e.message };
      }
    });`,
    { delay, state: { aborted: () => { abortedSiblings++; } } },
  );

  const rt = await createTestRuntime();
  const h1 = await rt.start(mod.MapSyncThrow, {});
  assert.equal(h1.status()?.status, "COMPLETED");
  assert.deepEqual(h1.status()?.result, { caught: "sync-boom" });
  assert.ok(abortedSiblings >= 1, "sibling worker should have received abort signal");

  const h2 = await rt.start(mod.MapBadReturn, {});
  assert.equal(h2.status()?.status, "COMPLETED");
  assert.match(String((h2.status()?.result as { caught: string }).caught), /PREMIER_E_OP_NOT_AWAITED|durable operation/i);
  rt.close();
});

test("continueAsNew: deletes prior-generation rows across all 5 tables, clears unwind_cde, and works via #handleSuspendOp", async () => {
  const mod = await load(
    `export const Looper = premier.durable({ name: "rt-can-clean" }, async (ctx, req) => {
      if (req.gen >= 2) return { gen: req.gen };
      await ctx.step("s", () => "v" + req.gen);
      await durableGenerate(ctx, "ai", { maxCostNanos: 100n });
      await ctx.continueAsNew({ gen: req.gen + 1 });
    });`,
    { durableGenerate },
  );

  const rt = await createTestRuntime({ mockAi: { ai: "ok" } });
  const h = await rt.start(mod.Looper, { gen: 1 });
  assert.equal(h.status()?.status, "COMPLETED");
  assert.equal(h.status()?.activeGeneration, 2);
  // ADR-0020 True O(1) continueAsNew defers prior-generation deletion to background chunk reaping (alarm / reapGenerationsChunk).
  await rt.runtime.reapGenerationsChunk();
  // Prior generation rows in steps, events, compensations, ai_ledger, timers were deleted after chunk reaping!
  assert.equal(rt.storage.all(`SELECT * FROM _premier_steps WHERE execution_id = ?`, [h.executionId]).length, 0);
  assert.equal(rt.storage.all(`SELECT * FROM _premier_events WHERE execution_id = ?`, [h.executionId]).length, 0);
  assert.equal(rt.storage.all(`SELECT * FROM _premier_compensations WHERE execution_id = ?`, [h.executionId]).length, 0);
  // AI spend is rolled up into one row, so continueAsNew cannot reset the execution's budget.
  assert.deepEqual(
    rt.storage.all(`SELECT label, status, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`, [h.executionId]).map((r) => ({ ...r })),
    [{ label: "__prior_generations__", status: "SETTLED", settled_nanos: "100" }],
  );
  assert.equal(rt.storage.all(`SELECT * FROM _premier_timers WHERE execution_id = ?`, [h.executionId]).length, 0);
  assert.equal(
    rt.storage.get(`SELECT unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [h.executionId])?.unwind_cde,
    null,
  );
  rt.close();

  // Also test continueAsNew reached via SUSPEND -> #handleSuspendOp
  const handCan: CompiledWorkflow = {
    $kind: "premier.compiled",
    name: "hand-can-suspend",
    bundleHash: "sha256:hand-can",
    inputSlot: "n",
    exTable: [],
    meta: {},
    step(frame, _ctx) {
      const n = Number(frame.s.n ?? 0);
      if (n >= 2) return { kind: "RETURN", value: { reached: n } };
      frame.$pc = 1;
      return { kind: "SUSPEND", op: new DurableOp("continueAsNew", { nextInput: n + 1 }) };
    },
  };
  const rt2 = await createTestRuntime();
  const h2 = await rt2.start(handCan, 0);
  assert.equal(h2.status()?.status, "COMPLETED");
  assert.equal(h2.status()?.activeGeneration, 3);
  assert.deepEqual(h2.status()?.result, { reached: 2 });
  rt2.close();
});

test("deliverEvent: ignores terminal executions without orphan rows and never overwrites CANCELLING/COMPENSATING fibers", async () => {
  const mod = await load(
    `export const Quick = premier.durable({ name: "rt-ev-quick" }, async () => "done");
    export const Waiter = premier.durable({ name: "rt-ev-wait" }, async (ctx) => {
      return await ctx.waitEvent("w", "go");
    });`,
  );

  const rt = await createTestRuntime();
  const hDone = await rt.start(mod.Quick, {});
  assert.equal(hDone.status()?.status, "COMPLETED");
  const wokeTerminal = rt.runtime.deliverEvent(hDone.executionId, "late", { x: 1 });
  assert.equal(wokeTerminal, false);
  assert.equal(rt.storage.all(`SELECT * FROM _premier_events WHERE execution_id = ?`, [hDone.executionId]).length, 0);

  const hWait = await rt.start(mod.Waiter, {});
  assert.equal(hWait.status()?.waitKind, "WaitEvent");
  rt.runtime.requestCancel(hWait.executionId);
  assert.equal(
    rt.storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [hWait.executionId])?.status,
    "CANCELLING",
  );
  // Delivering the waited event while CANCELLING must NOT flip the fiber back to READY!
  const wokeCancelling = rt.runtime.deliverEvent(hWait.executionId, "go", { ok: true });
  assert.equal(wokeCancelling, false);
  assert.equal(
    rt.storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [hWait.executionId])?.status,
    "CANCELLING",
  );
  await rt.runtime.driveTurn(hWait.executionId);
  assert.equal(hWait.status()?.status, "CANCELLED");
  rt.close();
});

test("nested try/finally: END_FINALLY with legacy $comp return or jump runs enclosing outer finally before completing", async () => {
  const trace: string[] = [];
  // Inner try [1..2] finally [3..4) after 4, inside outer try [0..4] finally [5..6) after 6.
  const nestedReturnWf: CompiledWorkflow = {
    $kind: "premier.compiled",
    name: "hand-nested-finally-ret",
    bundleHash: "sha256:nf-ret",
    inputSlot: null,
    exTable: [
      { try_start_pc: 1, try_end_pc: 2, catch_pc: null, catch_slot: null, finally_pc: 3, after_finally_pc: 4 },
      { try_start_pc: 0, try_end_pc: 4, catch_pc: null, catch_slot: null, finally_pc: 5, after_finally_pc: 6 },
    ],
    meta: {},
    step(frame) {
      if (frame.$pc === 0) {
        trace.push("outer-try");
        frame.$pc = 1;
        return { kind: "SUSPEND", op: new DurableOp("now", {}) };
      }
      if (frame.$pc === 1) {
        trace.push("inner-try-return");
        frame.$comp = { t: 1, v: "returned-value" };
        frame.$pc = 3;
        return { kind: "SUSPEND", op: new DurableOp("now", {}) };
      }
      if (frame.$pc === 3) {
        trace.push("inner-finally");
        return { kind: "END_FINALLY" };
      }
      if (frame.$pc === 5) {
        trace.push("outer-finally");
        return { kind: "END_FINALLY" };
      }
      return { kind: "RETURN", value: "fallthrough" };
    },
  };

  const rt1 = await createTestRuntime();
  const h1 = await rt1.start(nestedReturnWf, {});
  assert.equal(h1.status()?.status, "COMPLETED");
  assert.equal(h1.status()?.result, "returned-value");
  assert.deepEqual(trace, ["outer-try", "inner-try-return", "inner-finally", "outer-finally"]);
  rt1.close();

  // Also test legacy break/continue jump (comp.t === 2) escaping outer try to PC 6
  const traceJump: string[] = [];
  const nestedJumpWf: CompiledWorkflow = {
    ...nestedReturnWf,
    name: "hand-nested-finally-jump",
    bundleHash: "sha256:nf-jump",
    step(frame) {
      if (frame.$pc === 0) {
        traceJump.push("outer-try");
        frame.$pc = 1;
        return { kind: "SUSPEND", op: new DurableOp("now", {}) };
      }
      if (frame.$pc === 1) {
        traceJump.push("inner-try-break");
        frame.$comp = { t: 2, target: 6 };
        frame.$pc = 3;
        return { kind: "SUSPEND", op: new DurableOp("now", {}) };
      }
      if (frame.$pc === 3) {
        traceJump.push("inner-finally");
        return { kind: "END_FINALLY" };
      }
      if (frame.$pc === 5) {
        traceJump.push("outer-finally");
        return { kind: "END_FINALLY" };
      }
      if (frame.$pc === 6) {
        traceJump.push("after-outer");
        return { kind: "RETURN", value: "broke-out" };
      }
      return { kind: "RETURN", value: "unexpected" };
    },
  };

  const rt2 = await createTestRuntime();
  const h2 = await rt2.start(nestedJumpWf, {});
  assert.equal(h2.status()?.status, "COMPLETED");
  assert.equal(h2.status()?.result, "broke-out");
  assert.deepEqual(traceJump, ["outer-try", "inner-try-break", "inner-finally", "outer-finally", "after-outer"]);
  rt2.close();
});
