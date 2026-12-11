// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0014: Structured concurrency (all, allSettled, race, any, map, retry) with durable child fibers across evictions.
import test from "node:test";
import assert from "node:assert/strict";
import { createInMemoryBlobStore } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "../compiler/harness.ts";

async function compileOrFail(src: string) {
  const { mod, envelope } = await compileSource(src);
  assert.ok(mod, `compileSource failed: ${JSON.stringify(envelope.diagnostics)}`);
  return mod;
}

function childFiberCount(rt: Awaited<ReturnType<typeof createTestRuntime>>, executionId: string): number {
  const row = rt.storage.get(
    `SELECT COUNT(*) AS n FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`,
    [executionId],
  );
  return Number(row?.n ?? 0);
}

test("ADR-0014: ctx.race(waitEvent, sleep) — approval wins on day 2 and timeout wins on day 7 with zero leaked fibers/alarms", async () => {
  const mod = await compileOrFail(`
    export const ApprovalRace = premier.durable({ name: "adr14-approval-race" }, async (ctx) => {
      const winner = await ctx.race([
        ctx.waitEvent("approve", "approved"),
        ctx.sleep("deadline", "7d"),
      ]);
      if (winner === undefined) {
        const late = await ctx.waitEvent("late-check", "approved", { timeout: "2d" });
        return { outcome: "timed-out-then-late", late };
      }
      return { outcome: "approved", winner };
    });
  `);

  // Case A: approval arrives on day 2
  {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.ApprovalRace, {});
    assert.equal(h.status()?.status, "RUNNING");
    assert.equal(h.status()?.waitKind, "Join");
    assert.equal(childFiberCount(rt, h.executionId), 2);

    await rt.simulateEviction(h);
    await rt.clock.advance("2d");
    await rt.deliverEvent(h, "approved", { approver: "alice" });

    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), { outcome: "approved", winner: { approver: "alice" } });
    assert.equal(childFiberCount(rt, h.executionId), 0, "losing 7d timer child fiber must be cleaned up");
    assert.equal(rt.storage.alarmAtMs, null, "no leaked 7d DO alarm after approval wins");
    rt.close();
  }

  // Case B: timeout wins on day 7; late event on day 8 is NOT stolen by cancelled race branch
  {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.ApprovalRace, {});
    await rt.simulateEviction(h);
    await rt.clock.advance("7d");

    // Workflow moved past the race to the second waitEvent("late-check", "approved")
    assert.equal(h.status()?.status, "RUNNING");
    assert.equal(h.status()?.waitKind, "WaitEvent");
    assert.equal(childFiberCount(rt, h.executionId), 0, "losing waitEvent child fiber deleted when timeout won");

    await rt.clock.advance("1d");
    await rt.deliverEvent(h, "approved", { lateBy: "1d" });

    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), { outcome: "timed-out-then-late", late: { lateBy: "1d" } });
    rt.close();
  }
});

test("ADR-0014: ctx.all mixes step, sleep, and waitEvent across evictions; branch failure cancels siblings and runs LIFO compensations", async () => {
  const g = globalThis as Record<string, unknown>;
  const log: string[] = [];
  g.__adr14Log = log;

  try {
    const mod = await compileOrFail(`
      export const MixedAll = premier.durable({ name: "adr14-mixed-all" }, async (ctx) => {
        return await ctx.all([
          ctx.step("fast", () => { (globalThis as any).__adr14Log.push("fast"); return "F"; }),
          ctx.sleep("nap", "1h"),
          ctx.waitEvent("sig", "go"),
        ]);
      });

      export const FailingAll = premier.durable({ name: "adr14-failing-all" }, async (ctx) => {
        return await ctx.all([
          ctx.step("charge", {
            run: () => { (globalThis as any).__adr14Log.push("charge"); return "tx-1"; },
            compensate: (tx) => { (globalThis as any).__adr14Log.push("refund:" + tx); },
          }),
          ctx.sleep("slow-sibling", "24h"),
          ctx.waitEvent("fail-on-timeout", "never", { timeout: "10s" }),
        ]);
      });
    `);

    // Happy path: fast executes once, event arrives at 30m, sleep finishes at 1h
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.MixedAll, {});
      assert.equal(h.status()?.status, "RUNNING");
      assert.equal(h.status()?.waitKind, "Join");
      assert.deepEqual(log, ["fast"]);

      await rt.simulateEviction(h);
      await rt.clock.advance("30m");
      await rt.deliverEvent(h, "go", { k: 42 });
      assert.equal(h.status()?.status, "RUNNING", "still waiting for 1h sleep");
      assert.deepEqual(log, ["fast"], "fast step must never re-run on partial Join wake");

      await rt.simulateEviction(h);
      await rt.clock.advance("30m");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), ["F", undefined, { k: 42 }]);
      assert.deepEqual(log, ["fast"]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // Failure path: waitEvent times out at 10s, cancels 24h sleep sibling and runs charge compensation
    {
      log.length = 0;
      const rt = await createTestRuntime();
      const h = await rt.start(mod.FailingAll, {});
      assert.equal(h.status()?.status, "RUNNING");
      assert.deepEqual(log, ["charge"]);

      await rt.simulateEviction(h);
      await rt.clock.advance("10s");

      assert.equal(h.status()?.status, "FAILED");
      assert.equal(h.status()?.error?.code, "PREMIER_E_WAIT_TIMEOUT");
      assert.deepEqual(log, ["charge", "refund:tx-1"]);
      assert.equal(childFiberCount(rt, h.executionId), 0, "24h sleeping sibling cleaned up on failure");
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }
  } finally {
    delete g.__adr14Log;
  }
});

test("ADR-0014: ctx.allSettled collects fulfilled and rejected branches across evictions without aborting siblings", async () => {
  const mod = await compileOrFail(`
    export const SettledWf = premier.durable({ name: "adr14-all-settled" }, async (ctx) => {
      const results = await ctx.allSettled([
        ctx.step("ok", () => "good"),
        ctx.step("bad", () => { throw new Error("boom"); }),
        ctx.sleep("nap", "5s"),
        ctx.waitEvent("w", "missing", { timeout: "2s" }),
      ]);
      return results.map((r) =>
        r.status === "fulfilled"
          ? { status: "fulfilled", value: r.value }
          : { status: "rejected", message: (r.reason as Error).message },
      );
    });
  `);

  const rt = await createTestRuntime();
  const h = await rt.start(mod.SettledWf, {});
  assert.equal(h.status()?.status, "RUNNING");
  assert.equal(h.status()?.waitKind, "Join");

  await rt.simulateEviction(h);
  await rt.clock.advance("2s");
  assert.equal(h.status()?.status, "RUNNING", "waitEvent timed out at 2s; still waiting on 5s sleep");

  await rt.simulateEviction(h);
  await rt.clock.advance("3s");

  assert.equal(h.status()?.status, "COMPLETED");
  assert.deepEqual(await h.result(), [
    { status: "fulfilled", value: "good" },
    { status: "rejected", message: "boom" },
    { status: "fulfilled", value: undefined },
    { status: "rejected", message: 'Timeout waiting for event "missing"' },
  ]);
  assert.equal(childFiberCount(rt, h.executionId), 0);
  rt.close();
});

test("ADR-0014: ctx.any ignores early rejections until a branch fulfills, settles loser compensations, and throws AggregateError if all fail", async () => {
  const g = globalThis as Record<string, unknown>;
  const log: string[] = [];
  g.__adr14AnyLog = log;

  try {
    const mod = await compileOrFail(`
      export const AnyWin = premier.durable({ name: "adr14-any-win" }, async (ctx) => {
        return await ctx.any([
          ctx.step("primary-fail", () => { throw new Error("primary down"); }),
          ctx.waitEvent("backup", "backup-ready"),
          ctx.sleep("never", "10d"),
        ]);
      });

      export const AnyAllFail = premier.durable({ name: "adr14-any-all-fail" }, async (ctx) => {
        try {
          return await ctx.any([
            ctx.step("e1", () => { throw new Error("first-err"); }),
            ctx.waitEvent("e2", "never", { timeout: "3s" }),
          ]);
        } catch (err) {
          const agg = err as AggregateError;
          return {
            name: agg.name,
            count: agg.errors.length,
            messages: agg.errors.map((e: Error) => e.message),
          };
        }
      });

      export const AnyLoserComp = premier.durable({ name: "adr14-any-loser-comp" }, async (ctx) => {
        return await ctx.any([
          ctx.all([
            ctx.step("reserve", {
              run: () => { (globalThis as any).__adr14AnyLog.push("reserve"); return "r1"; },
              compensate: (r) => { (globalThis as any).__adr14AnyLog.push("release:" + r); },
            }),
            ctx.sleep("slow-confirm", "1h"),
          ]),
          ctx.sleep("fast-fallback", "5s"),
        ]);
      });
    `);

    // AnyWin: primary fails immediately, backup event wins after eviction
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.AnyWin, {});
      assert.equal(h.status()?.status, "RUNNING");
      await rt.simulateEviction(h);
      await rt.deliverEvent(h, "backup-ready", "backup-ok");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.equal(await h.result(), "backup-ok");
      assert.equal(childFiberCount(rt, h.executionId), 0);
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }

    // AnyAllFail: AggregateError caught cleanly with both error messages
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.AnyAllFail, {});
      assert.equal(h.status()?.status, "RUNNING");
      await rt.simulateEviction(h);
      await rt.clock.advance("3s");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), {
        name: "AggregateError",
        count: 2,
        messages: ["first-err", 'Timeout waiting for event "never"'],
      });
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // AnyLoserComp: branch 0 reserved on Turn 1 and parked on 1h sleep; branch 1 wins at 5s and branch 0's reservation is compensated as LOSER
    {
      log.length = 0;
      const rt = await createTestRuntime();
      const h = await rt.start(mod.AnyLoserComp, {});
      assert.equal(h.status()?.status, "RUNNING");
      assert.deepEqual(log, ["reserve"]);
      await rt.simulateEviction(h);
      await rt.clock.advance("5s");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(log, ["reserve", "release:r1"]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }
  } finally {
    delete g.__adr14AnyLog;
  }
});

test("ADR-0014: ctx.map enforces sliding-window concurrency with durable sleeps and supports onError: 'collect'", async () => {
  const mod = await compileOrFail(`
    export const SlidingMap = premier.durable({ name: "adr14-sliding-map" }, async (ctx) => {
      return await ctx.map([1, 2, 3, 4, 5], (n, i) => ctx.sleep("s-" + i, "10s"), { concurrency: 2 });
    });

    export const CollectMap = premier.durable({ name: "adr14-collect-map" }, async (ctx) => {
      const out = await ctx.map(
        [1, 2, 3, 4],
        (n, i) =>
          ctx.step("item-" + i, () => {
            if (n % 2 === 0) throw new Error("even-" + n);
            return n * 10;
          }),
        { concurrency: 2, onError: "collect" },
      );
      return out.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as Error).message));
    });
  `);

  // Sliding window: 5 items @ concurrency 2 => 3 waves of 10s, never >2 active WAITING child fibers
  {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.SlidingMap, {});
    assert.equal(h.status()?.status, "RUNNING");
    const waitingWave1 = Number(
      rt.storage.get(`SELECT COUNT(*) AS n FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING'`, [h.executionId])?.n ?? 0,
    );
    assert.equal(waitingWave1, 2, "only 2 items spawned in wave 1");

    await rt.simulateEviction(h);
    await rt.clock.advance("10s");
    assert.equal(h.status()?.status, "RUNNING");
    const waitingWave2 = Number(
      rt.storage.get(`SELECT COUNT(*) AS n FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING'`, [h.executionId])?.n ?? 0,
    );
    assert.equal(waitingWave2, 2, "only 2 items waiting in wave 2");

    await rt.clock.advance("10s");
    assert.equal(h.status()?.status, "RUNNING");
    const waitingWave3 = Number(
      rt.storage.get(`SELECT COUNT(*) AS n FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING'`, [h.executionId])?.n ?? 0,
    );
    assert.equal(waitingWave3, 1, "final 1 item waiting in wave 3");

    await rt.clock.advance("10s");
    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), [undefined, undefined, undefined, undefined, undefined]);
    assert.equal(childFiberCount(rt, h.executionId), 0);
    rt.close();
  }

  // onError: "collect"
  {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.CollectMap, {});
    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), [10, "even-2", 30, "even-4"]);
    rt.close();
  }
});

test("ADR-0014: ctx.retry durable supervisor runs fresh child fiber per attempt with exponential backoff across evictions and respects retryIf", async () => {
  const g = globalThis as Record<string, unknown>;
  const attempts: number[] = [];
  g.__adr14RetryAttempts = attempts;

  try {
    const mod = await compileOrFail(`
      export const RetrySupervisor = premier.durable({ name: "adr14-retry" }, async (ctx) => {
        return await ctx.retry(
          { maxAttempts: 4, backoffMs: 1000, backoffMultiplier: 2 },
          (attempt) =>
            ctx.step("call", () => {
              (globalThis as any).__adr14RetryAttempts.push(attempt);
              if (attempt < 3) throw new Error("fail-" + attempt);
              return "ok-on-" + attempt;
            }),
        );
      });

      export const RetryStopEarly = premier.durable({ name: "adr14-retry-if" }, async (ctx) => {
        return await ctx.retry(
          {
            maxAttempts: 5,
            backoffMs: 1000,
            retryIf: (err) => !(err as Error).message.includes("fatal"),
          },
          (attempt) =>
            ctx.step("call", () => {
              (globalThis as any).__adr14RetryAttempts.push(attempt);
              throw new Error(attempt === 2 ? "fatal-stop" : "transient");
            }),
        );
      });
    `);

    // Succeeds on attempt 3 with 1s then 2s backoff across evictions
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.RetrySupervisor, {});
      assert.equal(h.status()?.status, "RUNNING");
      assert.deepEqual(attempts, [1]);

      await rt.simulateEviction(h);
      await rt.clock.advance(999);
      assert.deepEqual(attempts, [1], "must not retry before 1000ms backoff elapses");

      await rt.clock.advance(1);
      assert.equal(h.status()?.status, "RUNNING");
      assert.deepEqual(attempts, [1, 2]);

      await rt.simulateEviction(h);
      await rt.clock.advance(2_000);
      assert.equal(h.status()?.status, "COMPLETED");
      assert.equal(await h.result(), "ok-on-3");
      assert.deepEqual(attempts, [1, 2, 3]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // retryIf stops on attempt 2 without waiting for attempts 3..5
    {
      attempts.length = 0;
      const rt = await createTestRuntime();
      const h = await rt.start(mod.RetryStopEarly, {});
      assert.deepEqual(attempts, [1]);
      await rt.clock.advance(1_000);
      assert.equal(h.status()?.status, "FAILED");
      assert.equal(h.status()?.error?.message, "fatal-stop");
      assert.deepEqual(attempts, [1, 2]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }
  } finally {
    delete g.__adr14RetryAttempts;
  }
});

test("ADR-0014: nested combinators and requestCancel during Join clean up grandchild fibers, run finally, and unwind compensations", async () => {
  const g = globalThis as Record<string, unknown>;
  const log: string[] = [];
  g.__adr14CancelLog = log;

  try {
    const mod = await compileOrFail(`
      export const NestedRaceAll = premier.durable({ name: "adr14-nested" }, async (ctx) => {
        return await ctx.race([
          ctx.all([ctx.sleep("a", "10s"), ctx.sleep("b", "20s")]),
          ctx.sleep("timeout", "15s"),
        ]);
      });

      export const CancelInJoin = premier.durable({ name: "adr14-cancel-join" }, async (ctx) => {
        try {
          await ctx.all([
            ctx.step("charge", {
              run: () => { (globalThis as any).__adr14CancelLog.push("charge"); return "c1"; },
              compensate: (c) => { (globalThis as any).__adr14CancelLog.push("undo:" + c); },
            }),
            ctx.sleep("wait", "1h"),
          ]);
        } finally {
          await ctx.step("cleanup", () => { (globalThis as any).__adr14CancelLog.push("finally"); });
        }
      });
    `);

    // Nested race(all(10s, 20s), 15s): timeout wins at 15s and deletes all grandchild fibers
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.NestedRaceAll, {});
      assert.equal(h.status()?.status, "RUNNING");
      assert.equal(childFiberCount(rt, h.executionId), 3);

      await rt.clock.advance("10s");
      assert.equal(h.status()?.status, "RUNNING", "a done at 10s, b still at 20s, timeout at 15s");

      await rt.clock.advance("5s");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.equal(await h.result(), undefined);
      assert.equal(childFiberCount(rt, h.executionId), 0, "all grandchild fibers cleaned up");
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }

    // requestCancel while parked in Join runs finally block AND unwinds completed branch compensation
    {
      log.length = 0;
      const rt = await createTestRuntime();
      const h = await rt.start(mod.CancelInJoin, {});
      assert.equal(h.status()?.status, "RUNNING");
      assert.equal(h.status()?.waitKind, "Join");
      assert.deepEqual(log, ["charge"]);

      await rt.simulateEviction(h);
      rt.runtime.requestCancel(h.executionId);
      await rt.runtime.driveTurn(h.executionId);

      assert.equal(h.status()?.status, "CANCELLED");
      assert.deepEqual(log, ["charge", "finally", "undo:c1"]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }
  } finally {
    delete g.__adr14CancelLog;
  }
});

test("ADR-0014 regressions: nested all/retry preserves child state, no lost wakeup on mid-turn event, concurrent same-name waitEvent preserves both payloads, race losers never steal events, and race settles on first failure", async () => {
  const g = globalThis as Record<string, unknown>;
  let deliverHook: (() => void) | null = null;
  let retryCalls = 0;
  g.__adr14DeliverMidTurn = () => deliverHook?.();
  g.__adr14RetryCall = () => ++retryCalls;

  try {
    const mod = await compileOrFail(`
      export const NestedSleeps = premier.durable({ name: "adr14-p0-1a" }, async (ctx) => {
        return await ctx.all([
          ctx.all([ctx.sleep("s1", "1s")]),
          ctx.all([ctx.sleep("s2", "2s")]),
        ]);
      });

      export const NestedWaitEvents = premier.durable({ name: "adr14-p0-1b" }, async (ctx) => {
        return await ctx.all([
          ctx.all([ctx.waitEvent("wx", "x")]),
          ctx.waitEvent("wy", "y"),
        ]);
      });

      export const NestedRetryWithWait = premier.durable({ name: "adr14-p0-1f" }, async (ctx) => {
        return await ctx.all([
          ctx.retry({ maxAttempts: 2, backoffMs: 1000 }, (a) =>
            ctx.step("r", () => {
              const n = (globalThis as any).__adr14RetryCall();
              if (n === 1) throw new Error("try-again");
              return "retried:" + a;
            }),
          ),
          ctx.waitEvent("wy", "y"),
        ]);
      });

      export const MidTurnEvent = premier.durable({ name: "adr14-p0-2" }, async (ctx) => {
        return await ctx.all([
          ctx.waitEvent("wx", "x"),
          ctx.step("slow", async () => {
            await new Promise((r) => setTimeout(r, 15));
            (globalThis as any).__adr14DeliverMidTurn();
            return "step-done";
          }),
        ]);
      });

      export const SameNameEvents = premier.durable({ name: "adr14-p0-3" }, async (ctx) => {
        return await ctx.all([
          ctx.waitEvent("w1", "x"),
          ctx.waitEvent("w2", "x"),
          ctx.sleep("nap", "1s"),
        ]);
      });

      export const RaceNoSteal = premier.durable({ name: "adr14-p1-1" }, async (ctx) => {
        const first = await ctx.race([
          ctx.waitEvent("a", "evA"),
          ctx.waitEvent("b", "evB"),
          ctx.sleep("s", "1h"),
        ]);
        const second = await ctx.waitEvent("after", "evB", { timeout: "5s" });
        return { first, second };
      });

      export const RaceFirstFailure = premier.durable({ name: "adr14-p1-2" }, async (ctx) => {
        return await ctx.race([
          ctx.step("boom", () => { throw new Error("fast-fail"); }),
          ctx.sleep("deadline", "1h"),
        ]);
      });

      export const ZeroBackoffRetryCrash = premier.durable({ name: "adr14-p1-3" }, async (ctx) => {
        return await ctx.retry({ maxAttempts: 3, backoffMs: 0 }, (attempt) =>
          attempt === 1
            ? ctx.waitEvent("w1", "never", { timeout: "1s" })
            : ctx.step("s2", () => "attempt-" + attempt),
        );
      });
    `);

    // P0-1A: nested all([all([sleep 1s]), all([sleep 2s])]) completes at 2s (no livelock)
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.NestedSleeps, {});
      await rt.clock.advance("1s");
      assert.equal(h.status()?.status, "RUNNING");
      await rt.clock.advance("1s");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), [[undefined], [undefined]]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }

    // P0-1B: nested all([all([waitEvent x]), waitEvent y]) preserves x across eviction until y arrives
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.NestedWaitEvents, {});
      await rt.deliverEvent(h, "x", "val-x");
      assert.equal(h.status()?.status, "RUNNING");
      await rt.simulateEviction(h);
      await rt.deliverEvent(h, "y", "val-y");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), [["val-x"], "val-y"]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // P0-1F: nested ctx.retry inside ctx.all memoizes success and does not re-park when sibling event arrives
    {
      retryCalls = 0;
      const rt = await createTestRuntime();
      const h = await rt.start(mod.NestedRetryWithWait, {});
      assert.equal(retryCalls, 1);
      await rt.clock.advance("1s");
      assert.equal(retryCalls, 2);
      assert.equal(h.status()?.status, "RUNNING");
      await rt.simulateEviction(h);
      await rt.deliverEvent(h, "y", "ev-y");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), ["retried:2", "ev-y"]);
      assert.equal(retryCalls, 2, "memoized nested ctx.retry must not re-run");
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // P0-2: event delivered while sibling step is running triggers immediate Join re-entry instead of hanging
    {
      const rt = await createTestRuntime();
      let execId = "";
      deliverHook = () => {
        rt.runtime.deliverEvent(execId, "x", "mid-turn");
      };
      const id = "mid-turn-exec";
      execId = id;
      const h = await rt.start(mod.MidTurnEvent, {}, { executionId: id });
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), ["mid-turn", "step-done"]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // P0-3: two concurrent waitEvents for the same event name take and store distinct payloads deterministically
    {
      const rt = await createTestRuntime();
      const id = "same-name-exec";
      const h = await rt.start(mod.SameNameEvents, {}, { executionId: id });
      assert.equal(h.status()?.status, "RUNNING");
      rt.runtime.deliverEvent(id, "x", { n: 1 });
      rt.runtime.deliverEvent(id, "x", { n: 2 });
      await rt.runtime.driveTurn(id);
      assert.equal(h.status()?.status, "RUNNING", "still waiting on 1s sleep");
      await rt.simulateEviction(h);
      await rt.clock.advance("1s");
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), [{ n: 1 }, { n: 2 }, undefined]);
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }

    // P1-1: race loser waitEvent does not steal evB when both evA and evB are already buffered
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.RaceNoSteal, {});
      assert.equal(h.status()?.status, "RUNNING");
      rt.runtime.deliverEvent(h.executionId, "evA", "A");
      rt.runtime.deliverEvent(h.executionId, "evB", "B");
      await rt.runtime.driveTurn(h.executionId);
      assert.equal(h.status()?.status, "COMPLETED");
      assert.deepEqual(await h.result(), { first: "A", second: "B" });
      assert.equal(childFiberCount(rt, h.executionId), 0);
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }

    // P1-2: ctx.race settles immediately on first failure and cancels sleeping sibling
    {
      const rt = await createTestRuntime();
      const h = await rt.start(mod.RaceFirstFailure, {});
      assert.equal(h.status()?.status, "FAILED");
      assert.equal(h.status()?.error?.message, "fast-fail");
      assert.equal(childFiberCount(rt, h.executionId), 0);
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }

    // P1-3: ctx.retry with backoffMs=0 persists attempt++ atomically before attempt 2 runs
    {
      const rt = await createTestRuntime();
      rt.setCrashHook("before-step:s2", () => {
        throw Object.assign(new Error("crash-attempt-2"), { code: "INJECTED_CRASH" });
      });
      const h = await rt.start(mod.ZeroBackoffRetryCrash, {});
      assert.equal(h.status()?.status, "RUNNING");
      await assert.rejects(() => rt.clock.advance("1s"), (e: unknown) => (e as { code?: string })?.code === "INJECTED_CRASH");
      // Deliver "never" after attempt 1 already timed out and crashed on attempt 2: replay must stay on attempt 2!
      rt.runtime.deliverEvent(h.executionId, "never", "too-late");
      await rt.simulateEviction(h);
      assert.equal(h.status()?.status, "COMPLETED");
      assert.equal(await h.result(), "attempt-2");
      assert.equal(childFiberCount(rt, h.executionId), 0);
      rt.close();
    }
  } finally {
    delete g.__adr14DeliverMidTurn;
    delete g.__adr14RetryCall;
  }
});

test("ADR-0014 re-audit regressions: atomic root cleanup across spill failure (R4), nested/multi-turn race loser event release (R1), and nested fail-fast error preservation inside allSettled (R2)", async () => {
  const mod = await compileOrFail(`
    export const RootSpillRetry = premier.durable({ name: "adr14-r4" }, async (ctx) => {
      const [ev, big] = await ctx.all([
        ctx.waitEvent("wx", "x"),
        ctx.step("big", () => "Z".repeat(2048)),
      ]);
      return { ev, len: (big as string).length };
    });

    export const NestedRaceLoserEvent = premier.durable({ name: "adr14-r1" }, async (ctx) => {
      const first = await ctx.race([
        ctx.all([ctx.waitEvent("wa", "a"), ctx.sleep("slow", "1h")]),
        ctx.sleep("fast", "5s"),
      ]);
      const rescued = await ctx.waitEvent("after", "a", { timeout: "5s" });
      return { first, rescued };
    });

    export const NestedFailInSettled = premier.durable({ name: "adr14-r2" }, async (ctx) => {
      const out = await ctx.allSettled([
        ctx.all([
          ctx.sleep("s", "1h"),
          ctx.step("boom", () => { throw new Error("real-boom"); }),
        ]),
        ctx.waitEvent("w", "go"),
      ]);
      return out.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as Error).message));
    });
  `);

  // R4: transient blob-store failure right before writeFrame must NOT lose completed root child waitEvent state
  {
    const baseStore = createInMemoryBlobStore();
    let failOnResume = false;
    const flakyStore = {
      ...baseStore,
      async put(key: string, data: Uint8Array) {
        if (failOnResume) {
          failOnResume = false;
          throw new Error("transient R2 outage");
        }
        return baseStore.put(key, data);
      },
    };
    const rt = await createTestRuntime({ blobStore: flakyStore, spilloverThresholdBytes: 512 });
    const h = await rt.start(mod.RootSpillRetry, {});
    assert.equal(h.status()?.status, "RUNNING");
    // Arm failure for #resumeBlob right before delivering "x" — turn completes the join, hits transient R2 error BEFORE writeFrame commits!
    failOnResume = true;
    await assert.rejects(() => rt.deliverEvent(h, "x", "precious-event"), /transient R2 outage/);
    // Advance past turn retry backoff (1m) and recover: child waitEvent("wx") MUST still be COMPLETED so event is NOT lost!
    await rt.clock.advance("1m");
    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), { ev: "precious-event", len: 2048 });
    assert.equal(childFiberCount(rt, h.executionId), 0);
    rt.close();
  }

  // R1: losing nested all([waitEvent("a"), sleep("1h")]) took "a" on Turn 1; when sleep("5s") wins on Turn 2, "a" is un-consumed and rescued!
  {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.NestedRaceLoserEvent, {});
    await rt.deliverEvent(h, "a", "alpha");
    assert.equal(h.status()?.status, "RUNNING", "branch 0 took 'a' and parked on 1h sleep");
    await rt.simulateEviction(h);
    await rt.clock.advance("5s");
    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), { first: undefined, rescued: "alpha" });
    assert.equal(childFiberCount(rt, h.executionId), 0);
    rt.close();
  }

  // R2: nested fail-fast all([sleep, step("real-boom")]) inside allSettled preserves "real-boom" instead of "Cancelled" across Join re-entry
  {
    const rt = await createTestRuntime();
    const h = await rt.start(mod.NestedFailInSettled, {});
    assert.equal(h.status()?.status, "RUNNING");
    await rt.simulateEviction(h);
    await rt.deliverEvent(h, "go", "ok");
    assert.equal(h.status()?.status, "COMPLETED");
    assert.deepEqual(await h.result(), ["real-boom", "ok"]);
    assert.equal(childFiberCount(rt, h.executionId), 0);
    rt.close();
  }
});
