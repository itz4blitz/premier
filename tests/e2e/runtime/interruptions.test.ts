// SPDX-License-Identifier: MIT OR Apache-2.0
// What a crash or a deploy cuts off: a step inside a group, a race that has just been decided, a group that has just
// failed, a run of a step, a model call or a refund.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createTestRuntime, type TestRuntime, type TestRuntimeOptions } from "../../../packages/testing/src/index.ts";
import { crash, isCrash, load } from "./helpers.ts";

const MODES = [false, true, "landed"] as const;

async function open(t: TestContext, options: TestRuntimeOptions = {}): Promise<TestRuntime> {
  const rt = await createTestRuntime(options);
  t.after(() => rt.close());
  return rt;
}

const state = (rt: TestRuntime) => rt.runtime.getExecutionState("job");

/** A payment provider that keys charges by idempotency key, and honours the signal it is given. */
function bank() {
  const open = new Map<string, string>();
  const keys: string[] = [];
  return {
    open,
    keys,
    async pay({ idempotencyKey, signal }: { idempotencyKey: string; signal: AbortSignal }) {
      signal.throwIfAborted();
      keys.push(idempotencyKey);
      open.set(idempotencyKey, `ch_${idempotencyKey}`);
      return open.get(idempotencyKey)!;
    },
    refund(id: string) {
      for (const [key, charge] of open) if (charge === id) open.delete(key);
    },
  };
}

const PAY = `ctx.step("pay", { run: (s) => pay(s), compensate: (id) => refund(id) })`;
const LATE = `late(ctx)`;
// Each is over without "pay" once its deadline is due. The first five time out, the last four fail.
const GROUPS: Record<string, string> = {
  race: `ctx.race([${PAY}, ctx.sleep("deadline", "30s")])`,
  any: `ctx.any([${PAY}, ctx.sleep("deadline", "30s")])`,
  "race of all": `ctx.race([ctx.all([${PAY}, ctx.sleep("parcel", "1h")]), ctx.sleep("deadline", "30s")])`,
  "race of a function": `ctx.race([payLater(ctx), ctx.sleep("deadline", "30s")])`,
  "race of a retry": `ctx.race([ctx.retry({ maxAttempts: 2, backoffMs: 10 }, () => ctx.all([${PAY}, ctx.sleep("parcel", "1h")])), ctx.sleep("deadline", "30s")])`,
  all: `ctx.all([${PAY}, ${LATE}])`,
  map: `ctx.map([0, 1], (i) => i ? ${LATE} : ${PAY})`,
  "all of race": `ctx.all([ctx.race([${PAY}, ctx.sleep("parcel", "1h")]), ${LATE}])`,
  "all of allSettled": `ctx.all([ctx.allSettled([${PAY}, ctx.sleep("parcel", "1h")]), ${LATE}])`,
};

for (const gated of MODES) {
  for (const [name, group] of Object.entries(GROUPS)) {
    test(`a charge cut off in ${name} is asked for again and refunded, though the deadline passed meanwhile (gated: ${gated})`, async (t) => {
      const provider = bank();
      const { Job } = await load(`
        const late = premier.durable.fn("late", async (ctx) => { await ctx.sleep("deadline", "30s"); throw new Error("too late"); });
        const payLater = premier.durable.fn("payLater", async (ctx) => await ${PAY});
        export const fns = [late, payLater];
        export const Job = premier.durable({ name: "job" }, async (ctx) => { await ${group}; return "shipped without a charge"; });`,
        { pay: provider.pay, refund: provider.refund });
      const rt = await open(t, { gated });
      // The provider has accepted the charge when the process dies, and the next one starts after the deadline.
      rt.setCrashHook("after-run:pay", crash);
      await rt.start(Job, {}, { executionId: "job" });
      assert.equal(provider.open.size, 1);
      let now = rt.clock.now() + 40_000;
      rt.clock.now = () => now;
      await rt.simulateEviction();
      await rt.runtime.alarm();
      now += 40_000; // where the deadline itself was lost with the crash, it starts again
      await rt.runtime.alarm();
      const failed = /^(all|map)/.test(name);
      assert.deepEqual([state(rt)?.status, state(rt)?.error?.message], failed ? ["FAILED", "too late"] : ["COMPLETED", undefined]);
      assert.deepEqual([...provider.open.values()], [], "no charge is left behind");
      assert.equal(new Set(provider.keys).size, 1, "asked with the same key");
    });
  }
}

test("a decided race stays decided when the process dies while its losers stop, and their cut-off charge is refunded", async (t) => {
  for (const gated of MODES) {
    for (const nested of [false, true]) {
      const provider = bank();
      let hang = true;
      const race = `ctx.race([${PAY}, ctx.waitEvent("w", "approve")])`;
      const { Job } = await load(`
        export const Job = premier.durable({ name: "job" }, async (ctx) => {
          return await ${nested ? `ctx.all([${race}, ctx.step("other", () => 1)])` : race};
        });`, {
        refund: provider.refund,
        pay: async (s: { idempotencyKey: string; signal: AbortSignal }) => {
          const id = await provider.pay(s);
          if (hang) await new Promise(() => {}); // a provider that ignores its signal holds the race for its grace
          return id;
        },
      });
      const rt = await open(t, { gated });
      void rt.start(Job, {}, { executionId: "job" });
      while (!provider.open.size) await delay(1);
      void rt.deliverEvent({ executionId: "job" }, "approve", "yes");
      await delay(15); // the race is decided and waits for the loser
      hang = false;
      await rt.simulateEviction();
      assert.deepEqual(state(rt)?.result, nested ? ["yes", 1] : "yes", `gated: ${gated}`);
      assert.deepEqual([...provider.open.values()], []);
      assert.equal(rt.storage.get("SELECT consumed FROM _premier_events")?.consumed, 1, "the event is used once, not lost");
    }
  }
});

test("a call made again that gets no answer holds nobody up for good, and is undone without one", async (t) => {
  for (const [group, ended] of [
    [`ctx.race([${PAY}, ctx.sleep("deadline", "30s")])`, "COMPLETED"],
    [`ctx.all([${PAY}, ${LATE}])`, "FAILED"],
  ]) {
    const refunds: unknown[] = [];
    let calls = 0;
    const { Job } = await load(`
      const late = premier.durable.fn("late", async (ctx) => { await ctx.sleep("deadline", "30s"); throw new Error("too late"); });
      export const fns = [late];
      export const Job = premier.durable({ name: "job" }, async (ctx) => { await ${group}; return "shipped without a charge"; });`, {
      pay: ({ signal }: { signal: AbortSignal }) => {
        if (++calls === 1) return "ch_1";
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      },
      refund: (id: unknown) => refunds.push(id),
    });
    const rt = await open(t, { gated: "landed" });
    rt.setCrashHook("after-run:pay", crash);
    await rt.start(Job, {}, { executionId: "job" });
    const now = rt.clock.now() + 40_000;
    rt.clock.now = () => now;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const turn = rt.simulateEviction();
    while (state(rt)?.status === "RUNNING") {
      for (let i = 0; i < 20; i++) await new Promise(setImmediate);
      t.mock.timers.tick(ended === "FAILED" ? 10_000 : 50);
    }
    await turn;
    t.mock.timers.reset();
    assert.deepEqual([state(rt)?.status, calls], [ended, 2]);
    // The race is past and the call still open: the process dies again, and the next one does not know the call's answer.
    if (ended === "COMPLETED") {
      assert.deepEqual(refunds, []);
      await rt.simulateEviction();
      await rt.runtime.alarm();
    }
    assert.deepEqual([refunds, calls], [[undefined], 2]);
  }
});

test("a loser that completes while its outer race is past is undone, though the process dies before the inner race ends", async (t) => {
  const refunds: string[] = [];
  let done!: (id: string) => void;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.race([ctx.all([${PAY}, ctx.step("stuck", () => new Promise(() => {}))]), ctx.step("quick", () => 1)]);
      return "done";
    });`, { pay: () => new Promise((resolve) => (done = resolve)), refund: (id: string) => refunds.push(id) });
  const rt = await open(t, { gated: "landed" });
  await rt.start(Job, {}, { executionId: "job" });
  assert.equal(state(rt)?.result, "done");
  done("ch_1");
  await delay(5);
  await rt.simulateEviction();
  await rt.runtime.alarm();
  assert.deepEqual(refunds, ["ch_1"]);
});

for (const kind of ["race", "any"]) {
  test(`ctx.${kind}: a loser journaled after the decision does not win the replay`, async (t) => {
    for (const gated of MODES) {
      for (const point of ["after-step:slow", "before-step:next"]) {
        const { Job } = await load(`
          export const Job = premier.durable({ name: "job" }, async (ctx) => {
            const first = await ctx.${kind}([ctx.step("slow", ({ signal }) => slow(signal)), ctx.step("quick", () => quick())]);
            return first + await ctx.step("next", () => "!");
          });`, {
          quick: () => delay(5, "quick"),
          // The loser notices at once: it fails where a race ends with its first failure, and completes where that is ignored.
          slow: (signal: AbortSignal) => new Promise((resolve, reject) =>
            signal.addEventListener("abort", () => (kind === "race" ? reject(signal.reason) : resolve("slow")))),
        });
        const rt = await open(t, { gated });
        rt.setCrashHook(point, crash);
        await rt.start(Job, {}, { executionId: "job" });
        await rt.simulateEviction();
        assert.deepEqual([state(rt)?.status, state(rt)?.result], ["COMPLETED", "quick!"], `${point}, gated: ${gated}`);
      }
    }
  });
}

test("ctx.all and ctx.map fail with the first failure in time, also after a crash that follows it", async (t) => {
  const groups = {
    all: `ctx.all([ctx.step("first", ({ signal }) => stopped(signal)), ctx.step("second", () => decline())])`,
    map: `ctx.map([0, 1], (i) => i ? ctx.step("second", () => decline()) : ctx.step("first", ({ signal }) => stopped(signal)))`,
    "nested all": `ctx.all([ctx.sleep("parcel", "1h"), ctx.all([ctx.step("second", () => decline()), ctx.step("first", ({ signal }) => stopped(signal))])])`,
  };
  for (const gated of MODES) {
    for (const [name, group] of Object.entries(groups)) {
      for (const point of [undefined, "after-step:first", "before-step:note"]) {
        let declined = 0;
        const { Job } = await load(`
          export const Job = premier.durable({ name: "job" }, async (ctx) => {
            try { await ${group}; } catch (e) { return [e.message, e.code, await ctx.step("note", () => "noted")]; }
          });`, {
          decline: () => { declined++; throw Object.assign(new Error("card declined"), { code: "CARD_DECLINED" }); },
          stopped: (signal: AbortSignal) => new Promise((_, reject) =>
            signal.aborted ? reject(new Error("stopped")) : signal.addEventListener("abort", () => reject(new Error("stopped")))),
        });
        const rt = await open(t, { gated });
        if (point) rt.setCrashHook(point, crash);
        await rt.start(Job, {}, { executionId: "job" });
        if (point) await rt.simulateEviction();
        assert.deepEqual(state(rt)?.result, ["card declined", "CARD_DECLINED", "noted"], `${name}, ${point}, gated: ${gated}`);
        assert.equal(declined, 1);
      }
    }
  }
});

test("deploys that cut a step, a model call or a refund off are not failures of it", async (t) => {
  const { durableGenerate } = await import("../../../packages/ai/src/index.ts");
  let cuts = 0;
  const cut = (value: string) => (cuts-- > 0 ? crash() : value);
  const { Step, Ask, Refund } = await load(`
    export const Step = premier.durable({ name: "step" }, async (ctx) => await ctx.step("draw", () => cut("ticket")));
    export const Ask = premier.durable({ name: "ask" }, async (ctx) =>
      await durableGenerate(ctx, "draft", { prompt: "hi", maxCostNanos: 100n, provider: () => cut("hello") }));
    export const Refund = premier.durable({ name: "refund" }, async (ctx) => {
      await ctx.step("charge", { run: () => "ch_1", compensate: (id) => { done.push(cut(id)); } });
      throw new Error("out of stock");
    });`, { durableGenerate, cut, done: [] as string[] });
  for (const [wf, want] of [[Step, "ticket"], [Ask, "hello"], [Refund, undefined]] as const) {
    cuts = 5;
    const rt = await open(t, { maxBudgetNanos: 250n });
    await rt.start(wf!, {}, { executionId: "job" });
    while (state(rt)?.status === "RUNNING") {
      await rt.simulateEviction();
      await rt.clock.advance("1h").catch((err) => assert.ok(isCrash(err), err));
    }
    assert.equal(cuts, -1);
    if (wf !== Refund) assert.deepEqual([state(rt)?.status, state(rt)?.result], ["COMPLETED", want]);
    else assert.deepEqual([state(rt)?.error?.message, rt.storage.get("SELECT status FROM _premier_compensations")?.status], ["out of stock", "EXECUTED"]);
    if (wf === Ask) assert.equal(rt.storage.get("SELECT COUNT(*) AS n FROM _premier_ai_ledger")?.n, 2, "a repeated call holds at most two reservations");
  }
});

test("an error that was recorded starts the count of interrupted runs again", async (t) => {
  let run = 0;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) =>
      await ctx.step("poll", { run: () => poll(), retry: { maxAttempts: 3 } }));`, {
    // Nine interruptions, an error, nine more, an answer.
    poll: () => { run++; if (run === 10) throw new Error("busy"); if (run < 20) crash(); return "ready"; },
  });
  const rt = await open(t);
  await rt.start(Job, {}, { executionId: "job" });
  while (state(rt)?.status === "RUNNING") await rt.simulateEviction();
  assert.deepEqual([state(rt)?.result, run], ["ready", 20]);
});

test("observers hear of an ending once it is durable", async (t) => {
  const seen: string[] = [];
  let draws = 0;
  const { Job } = await load(`export const Job = premier.durable({ name: "job" }, async (ctx) => await ctx.step("draw", () => draw()));`,
    { draw: () => `ticket-${++draws}` });
  const rt = await open(t, { gated: true, lifecycleEvents: "all", onLifecycleEvent: (e) => seen.push(e.type) });
  const flush = rt.storage.flush!;
  rt.storage.flush = () => (draws === 1 ? Promise.reject(new Error("fenced")) : flush());
  await assert.rejects(rt.start(Job, {}, { executionId: "job" }), /fenced/);
  assert.deepEqual(seen.filter((type) => /^(turn_end|execution_)/.test(type)), []);
  rt.storage.flush = flush;
  await rt.simulateEviction();
  assert.equal(state(rt)?.result, "ticket-2");
  assert.ok(seen.includes("execution_completed"));
});

test("a step running in the cleanup of a cancelled execution starts with a live signal, and a lost image stops it", async (t) => {
  const aborted: boolean[] = [];
  let signal: AbortSignal | undefined;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      try { await ctx.step("work", (s) => work(s)); } finally { await ctx.step("release", (s) => release(s)); }
    });`, {
    work: (s: { signal: AbortSignal }) => new Promise((_, reject) => {
      s.signal.addEventListener("abort", () => reject(s.signal.reason));
      rt.runtime.requestCancel("job");
    }),
    release: (s: { signal: AbortSignal }) => new Promise((_, reject) => {
      signal = s.signal;
      aborted.push(signal.aborted);
      signal.addEventListener("abort", () => reject(signal!.reason));
    }),
  });
  const rt = await open(t);
  const turn = rt.start(Job, {}, { executionId: "job" });
  while (!signal) await delay(1);
  assert.deepEqual(aborted, [false]);
  const fenced = new Error("fenced");
  rt.runtime.abandon(fenced);
  await assert.rejects(turn, fenced);
  assert.equal(signal.reason, fenced);
});

test("the gated host closes gracefully without a crash, and after one sends an unanswered event again", async (t) => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      const { n } = await ctx.waitEvent("w", "go");
      return await ctx.step("double", () => n * 2);
    });`);
  const rt = await open(t, { gated: true });
  await rt.start(Job, {}, { executionId: "job" });
  rt.setCrashHook("before-step:double", crash);
  await rt.deliverEvent({ executionId: "job" }, "go", { n: 21 });
  await rt.simulateEviction();
  assert.equal(state(rt)?.result, 42);

  const other = await open(t, { gated: true });
  await other.start(Job, {}, { executionId: "job" });
  assert.equal(other.runtime.deliverEvent("job", "go", { n: 4 }), true);
  await other.simulateEviction();
  assert.equal(state(other)?.result, 8);
});

// The same steps as in flight when a cancel arrives, but the process that ran them is gone by then.
const RETRIED = `ctx.step("pay", { run: (s) => pay(s), compensate: (id) => refund(id), retry: { maxAttempts: 3, backoffMs: 1000 } })`;
const CUT_OFF: Record<string, string> = {
  "a step": PAY,
  "a step in a function": `payLater(ctx)`,
  all: `ctx.all([${PAY}, ctx.sleep("parcel", "1h")])`,
  allSettled: `ctx.allSettled([${PAY}, ctx.sleep("parcel", "1h")])`,
  race: `ctx.race([${PAY}, ctx.sleep("deadline", "1h")])`,
  any: `ctx.any([${PAY}, ctx.sleep("deadline", "1h")])`,
  map: `ctx.map([0, 1], (i) => i ? ctx.sleep("parcel", "1h") : ${PAY})`,
  retry: `ctx.retry({ maxAttempts: 2, backoffMs: 10 }, () => ctx.all([${PAY}, ctx.sleep("parcel", "1h")]))`,
  "a function in all": `ctx.all([payLater(ctx), ctx.sleep("parcel", "1h")])`,
  "a later attempt in all": `ctx.all([${RETRIED}, ctx.sleep("parcel", "1h")])`,
  "a later attempt of retry": `ctx.retry({ maxAttempts: 2, backoffMs: 1000 }, () => ctx.all([${PAY}, ctx.sleep("parcel", "1h")]))`,
};

for (const gated of MODES) {
  for (const [name, op] of Object.entries(CUT_OFF)) {
    test(`a charge cut off in ${name} is refunded when the run is cancelled before it resumes (gated: ${gated})`, async (t) => {
      const provider = bank();
      const log: string[] = [];
      let busy = name.startsWith("a later attempt");
      const { Job } = await load(`
        const payLater = premier.durable.fn("payLater", async (ctx) => {
          try { const id = await ${PAY}; await ctx.sleep("cooling off", "1h"); return id; }
          finally { await ctx.step("release", () => note("release")); }
        });
        export const fns = [payLater];
        export const Job = premier.durable({ name: "job" }, async (ctx) => {
          try { await ${op}; await ctx.step("ship", () => note("ship")); }
          finally { await ctx.step("close", () => note("close")); }
        });`, {
        refund: provider.refund,
        note: (value: string) => log.push(value),
        pay: (s: { idempotencyKey: string; signal: AbortSignal }) => {
          if (busy) throw (busy = false, new Error("busy"));
          return provider.pay(s);
        },
      });
      const rt = await open(t, { gated });
      rt.setCrashHook("after-run:pay", crash);
      await rt.start(Job, {}, { executionId: "job" });
      if (name.startsWith("a later attempt")) await rt.clock.advance("1s").catch((error) => assert.ok(isCrash(error)));
      assert.equal(provider.open.size, 1);
      // The cancel is the first thing that reaches the run afterwards.
      rt.runtime.requestCancel("job");
      await rt.runtime.flushAlarms();
      await rt.simulateEviction();
      await rt.clock.advance("2m");
      assert.equal(state(rt)?.status, "CANCELLED");
      assert.deepEqual([...provider.open.values()], [], "no charge is left behind");
      assert.deepEqual([provider.keys.length, new Set(provider.keys).size], [2, 1], "asked once more, with the same key");
      assert.deepEqual(log, /function/.test(name) ? ["release", "close"] : ["close"]);
    });
  }
}

test("a cancel after two crashes asks about the charge of the last attempt, not about a call an earlier one left behind", async (t) => {
  const provider = bank();
  let busy = true;
  let checks = 0;
  const { Job } = await load(`export const Job = premier.durable({ name: "job" }, async (ctx) => {
    await ctx.retry({ maxAttempts: 3, backoffMs: 1000 }, () => ctx.all([${PAY}, ctx.step("check", ({ signal }) => check(signal))]));
  });`, {
    refund: provider.refund,
    // The first one does not listen, so the process dies while its group still waits for it.
    check: (signal: AbortSignal) => new Promise((_, reject) => checks++ && signal.addEventListener("abort", () => reject(signal.reason))),
    pay: (s: { idempotencyKey: string; signal: AbortSignal }) => {
      if (busy) throw (busy = false, new Error("busy"));
      return provider.pay(s);
    },
  });
  const rt = await open(t);
  void rt.start(Job, {}, { executionId: "job" });
  while (busy) await delay(1);
  await delay(5);
  rt.setCrashHook("after-run:pay", crash);
  await rt.simulateEviction();
  await rt.clock.advance("1s").catch((error) => assert.ok(isCrash(error)));
  assert.equal(provider.open.size, 1);
  rt.runtime.requestCancel("job");
  await rt.runtime.flushAlarms();
  await rt.simulateEviction();
  await rt.clock.advance("2m");
  assert.equal(state(rt)?.status, "CANCELLED");
  assert.deepEqual([...provider.open.values()], []);
});

test("a charge cut off before the run exceeds its duration limit is refunded", async (t) => {
  const provider = bank();
  const { Job } = await load(`export const Job = premier.durable({ name: "job" }, async (ctx) => { await ${PAY}; await ctx.sleep("parcel", "1h"); });`, {
    refund: provider.refund,
    pay: provider.pay,
  });
  const rt = await open(t, { maxExecutionDurationMs: 1000 });
  rt.setCrashHook("after-run:pay", crash);
  await rt.start(Job, {}, { executionId: "job" });
  await rt.clock.advance("5m");
  assert.match(String(state(rt)?.error?.message), /CIRCUIT_BREAKER_DURATION/);
  assert.deepEqual([[...provider.open.values()], new Set(provider.keys).size], [[], 1]);
});

test("a cancel after a crash calls nothing again that has no undo, and does not wait for good for what has one", async (t) => {
  for (const [op, calls, refunds] of [
    [`ctx.step("pay", (s) => pay(s))`, 1, []],
    [`ctx.all([ctx.step("pay", (s) => pay(s)), ctx.sleep("parcel", "1h")])`, 1, []],
    [PAY, 2, [undefined]],
  ] as const) {
    const refunded: unknown[] = [];
    let called = 0;
    const { Job } = await load(`export const Job = premier.durable({ name: "job" }, async (ctx) => { await ${op}; });`, {
      refund: (id: unknown) => refunded.push(id),
      pay: ({ signal }: { signal: AbortSignal }) => {
        if (++called === 1) return "ch_1";
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      },
    });
    const rt = await open(t, { gated: "landed" });
    rt.setCrashHook("after-run:pay", crash);
    await rt.start(Job, {}, { executionId: "job" });
    rt.runtime.requestCancel("job");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const turn = rt.simulateEviction();
    for (let passed = 0; state(rt)?.status === "RUNNING" && passed < 60_000; passed += 10_000) {
      for (let i = 0; i < 20; i++) await new Promise(setImmediate);
      t.mock.timers.tick(10_000);
    }
    await turn;
    t.mock.timers.reset();
    assert.deepEqual([state(rt)?.status, called, refunded], ["CANCELLED", calls, refunds]);
  }
});

test("a retried undo of a rollback that was cancelled while it was blocked takes the undos behind it along", async (t) => {
  const undone: string[] = [];
  let down = true;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.step("a", { run: () => "a", compensate: () => undo("a") });
      await ctx.step("b", { run: () => "b", compensate: () => undo("b") });
      throw new Error("out of stock");
    });`, { undo: (label: string) => { if (down) throw new Error("bank down"); undone.push(label); } });
  const rt = await open(t, { compensationBackoffMs: 1000, maxCompensationAttempts: 2 });
  await rt.start(Job, {}, { executionId: "job" });
  await rt.clock.advance("1500ms"); // "b" has given up, "a" waits for its second attempt
  const plan = rt.storage.get("SELECT replay_plan_hash AS hash FROM _premier_executions")!.hash;
  rt.storage.run("UPDATE _premier_executions SET replay_plan_hash = 'another build'");
  await rt.runtime.driveTurn("job");
  rt.runtime.requestCancel("job", { force: true });
  assert.equal(state(rt)?.status, "CANCELLED");
  rt.storage.run("UPDATE _premier_executions SET replay_plan_hash = ?", [plan]);
  down = false;
  assert.equal(rt.runtime.retryFailedCompensations("job"), 1);
  await rt.runtime.driveTurn("job");
  assert.deepEqual(undone, ["b", "a"]);
  assert.equal(rt.runtime.retryFailedCompensations("job"), 0);
});
