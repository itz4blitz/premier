// SPDX-License-Identifier: MIT OR Apache-2.0
// Runtime core regressions: multi-version draining, cancelling blocked executions, ordered alarm writes, bounded
// alarms and turns, race scoping, continueAsNew carry-over, poison pills, secrets, the mutate sandbox, and AI output.

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import {
  PremierCellRuntime,
  createInMemoryBlobStore,
  createWorkerdStorageAdapter,
  parseDurationMs,
  type CompiledFrame,
  type CompiledWorkflow,
  type PremierLifecycleEvent,
} from "../../../packages/runtime/src/index.ts";
import { DurableOp } from "../../../packages/core/src/index.ts";
import { durableGenerate } from "../../../packages/ai/src/index.ts";
import { crash, isCrash, load, STORED } from "./helpers.ts";
import { encode as cdeEncode, Tagged } from "../../../packages/cde/src/index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Step = (frame: CompiledFrame, ctx: any) => ReturnType<CompiledWorkflow["step"]>;
const hand = (name: string, hash: string, step: Step): CompiledWorkflow => ({
  $kind: "premier.compiled",
  name,
  bundleHash: hash,
  replayPlanHash: hash,
  inputSlot: "in",
  exTable: [],
  meta: {},
  step,
});
/** Parks on a one-hour sleep, then returns `value`. */
const sleeper = (name: string, hash: string, value: string) =>
  hand(name, hash, (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.sleep("nap", "1h") };
    }
    return { kind: "RETURN", value };
  });
const ignoreCrash = async (p: Promise<unknown>): Promise<void> => {
  try {
    await p;
  } catch (err) {
    if (!isCrash(err)) throw err;
  }
};

test("two builds of one workflow coexist via registerVersion: an execution drains on the build it started on, a new one starts on the latest", async () => {
  const rt = await createTestRuntime();
  const v1 = sleeper("mv", "hash-v1", "from v1");
  const v2 = sleeper("mv", "hash-v2", "from v2");
  rt.runtime.registerVersion(v1);
  const h1 = await rt.start(v1, {});
  rt.runtime.registerVersion(v2);
  const h2 = await rt.start(v2, {}); // v2 is now the latest
  await rt.simulateEviction(h1);
  assert.equal(rt.runtime.workflows.get("mv"), v2);
  // Changing the default back to an already known build does not reorder Map entries.
  rt.runtime.registerVersion(v1);
  await rt.simulateEviction(h2);
  assert.equal(rt.runtime.workflows.get("mv"), v1);
  await rt.clock.advance("1h");
  assert.deepEqual([h1.status()?.status, h1.status()?.result], ["COMPLETED", "from v1"]);
  assert.deepEqual([h2.status()?.status, h2.status()?.result], ["COMPLETED", "from v2"]);
  rt.close();
});

test("0.1.0 path IDs drain on inline storage only, without admitting new path IDs", async (t) => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const workflow = sleeper("legacy", "original", "drained");
  const h = await rt.start(workflow, {});
  const id = "shop/order";
  // Reproduce the rows written by 0.1.0 before execution IDs became blob key prefixes.
  for (const table of ["_premier_executions", "_premier_fibers", "_premier_steps"]) {
    rt.storage.run(`UPDATE ${table} SET execution_id = ? WHERE execution_id = ?`, [id, h.executionId]);
  }
  const invalid = { code: "PREMIER_E_INVALID_EXECUTION_ID" };
  assert.throws(() => rt.runtime.startExecution(id, workflow, {}), invalid);
  assert.throws(() => rt.runtime.deliverEvent("shop/unknown", "event", {}), invalid);
  const external = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock, blobStore: createInMemoryBlobStore() });
  assert.throws(() => external.driveTurn(id), invalid);
  assert.throws(() => external.deliverEvent(id, "event", {}), invalid);
  const cold = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
  cold.register(workflow);
  assert.equal(cold.deliverEvent(id, "event", {}), false);
  await rt.clock.advance("1h");
  assert.equal((await cold.driveTurn(id))?.result, "drained");
});

test("a BLOCKED execution stays blocked on normal cancel until its build returns, and ends CANCELLED on force cancel", async () => {
  const rt = await createTestRuntime();
  const v1 = sleeper("blk", "hash-v1", "v1");
  const h = await rt.start(v1, {});
  const h2 = await rt.start(v1, {});
  // A cold start whose build only has v2: both executions block.
  const cold = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
  cold.register(sleeper("blk", "hash-v2", "v2"));
  await cold.driveTurn(h.executionId);
  assert.equal(cold.getExecutionState(h.executionId)?.status, "BLOCKED");
  // Normal cancel preserves BLOCKED so finally/compensate aren't skipped accidentally.
  cold.requestCancel(h.executionId);
  assert.equal(cold.getExecutionState(h.executionId)?.status, "BLOCKED");
  // Explicit force cancel ends the blocked execution immediately.
  cold.requestCancel(h.executionId, { force: true });
  assert.deepEqual([cold.getExecutionState(h.executionId)?.status, cold.getExecutionState(h.executionId)?.error?.code], ["CANCELLED", "PREMIER_E_CANCELLED_BLOCKED"]);

  // Force cancel on an incompatible build before blocking ends the same way.
  cold.requestCancel(h2.executionId, { force: true });
  assert.equal(cold.getExecutionState(h2.executionId)?.status, "CANCELLED");

  // Blocked, then the matching build is loaded again: normal cancellation unwinds cleanly.
  const h3 = await rt.start(v1, {});
  await cold.driveTurn(h3.executionId);
  assert.equal(cold.getExecutionState(h3.executionId)?.status, "BLOCKED");
  const back = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
  back.register(v1);
  back.requestCancel(h3.executionId);
  await back.driveTurn(h3.executionId);
  assert.deepEqual([back.getExecutionState(h3.executionId)?.status, back.getExecutionState(h3.executionId)?.error?.message], ["CANCELLED", "Cancelled"]);
  rt.close();
});

test("workerd adapter: alarm writes reach the platform in call order, and flushAlarms waits for them", async () => {
  const calls: string[] = [];
  const raw = {
    sql: { exec: () => ({ toArray: () => [] }) },
    setAlarm(t: number | Date) {
      calls.push(`set:${t}`);
      // The first write is the slowest: a later one issued meanwhile must not overtake it.
      return delay(Number(t) === 1 ? 20 : 1).then(() => void calls.push(`done:${t}`));
    },
    deleteAlarm() {
      calls.push("del");
    },
    transactionSync: <T>(fn: () => T): T => fn(),
  };
  const adapter = createWorkerdStorageAdapter(raw);
  adapter.setAlarm(1);
  adapter.setAlarm(2);
  adapter.deleteAlarm();
  assert.deepEqual(calls, ["set:1"], "the first write goes straight through, the rest wait their turn");
  await adapter.flushAlarms();
  assert.deepEqual(calls, ["set:1", "done:1", "set:2", "done:2", "del"]);

  // A synchronous storage stays synchronous.
  const sync: string[] = [];
  const syncAdapter = createWorkerdStorageAdapter({ ...raw, setAlarm: (t: number | Date) => void sync.push(`set:${t}`), deleteAlarm: () => void sync.push("del") });
  syncAdapter.setAlarm(5);
  syncAdapter.deleteAlarm();
  assert.deepEqual(sync, ["set:5", "del"]);
  await syncAdapter.flushAlarms();
});

test("alarm() drives at most maxConcurrentAlarmTurns executions at once, and still drives every due one", async () => {
  const rt = await createTestRuntime();
  let live = 0;
  let peak = 0;
  const wf = hand("cap", "hash-cap", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.sleep("nap", "1m") };
    }
    if (f.$pc === 1) {
      f.$pc = 2;
      f.$resSlot = "r";
      return {
        kind: "SUSPEND",
        op: ctx.step("slow", async () => {
          peak = Math.max(peak, ++live);
          await delay(5);
          live--;
          return "ok";
        }),
      };
    }
    return { kind: "RETURN", value: f.s.r };
  });
  let now = rt.clock.now();
  const runtime = new PremierCellRuntime({ storage: rt.storage, clock: { now: () => now }, maxConcurrentAlarmTurns: 2 });
  for (let i = 0; i < 6; i++) {
    runtime.startExecution(`cap-${i}`, wf, {});
    await runtime.driveTurn(`cap-${i}`);
  }
  now += 60_000;
  assert.equal(await runtime.alarm(), 6);
  assert.equal(peak, 2);
  for (let i = 0; i < 6; i++) assert.equal(runtime.getExecutionState(`cap-${i}`)?.result, "ok");
  assert.deepEqual(runtime.listExecutions({ status: "COMPLETED", limit: 2 }).map((e) => e.executionId), ["cap-0", "cap-1"]);
  assert.deepEqual(runtime.listExecutions({ status: "COMPLETED", cursor: "cap-4" }).map((e) => e.executionId), ["cap-5"]);
  rt.close();
});

test("a turn stops after maxStepsPerTurn steps and the alarm continues it later, without spinning inside one alarm", async () => {
  const rt = await createTestRuntime();
  const wf = hand("long", "hash-long", (f, ctx) => {
    const n = Number(f.s.n ?? 0);
    if (n >= 5) return { kind: "RETURN", value: n };
    f.s.n = n + 1;
    f.$resSlot = "r";
    return { kind: "SUSPEND", op: ctx.step(`s${n}`, () => n) };
  });
  const runtime = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock, maxStepsPerTurn: 2 });
  runtime.startExecution("long", wf, {});
  assert.equal((await runtime.driveTurn("long"))?.status, "RUNNING");
  assert.equal(runtime.inspectExecution("long")?.execution.retry_at_ms, rt.clock.now(), "due again at once");
  assert.equal(rt.storage.alarmAtMs, rt.clock.now());
  assert.equal(await runtime.alarm(), 1, "a yielded turn waits for the next alarm");
  assert.equal(runtime.getExecutionState("long")?.status, "RUNNING");
  assert.equal(await runtime.alarm(), 1);
  assert.deepEqual([runtime.getExecutionState("long")?.status, runtime.getExecutionState("long")?.result], ["COMPLETED", 5]);
  assert.equal(runtime.inspectExecution("long")?.execution.retry_at_ms, null);
  rt.close();
});

test("ctx.race at the same site in two loop iterations: replaying the second never compensates the first one's winner", async () => {
  const undone: unknown[] = [];
  const rt = await createTestRuntime({ handlers: { undo: (arg) => void undone.push(arg) } });
  const wf = hand("race-loop", "hash-race", (f, ctx) => {
    if (f.$pc === 1) {
      f.s.i = Number(f.s.i ?? 0) + 1;
      f.$loop = Number(f.s.i);
    }
    const i = Number(f.s.i ?? 0);
    if (i >= 2) return { kind: "RETURN", value: "done" };
    f.$pc = 1;
    f.$resSlot = "r";
    const win = ctx.step(`w${i}`, { run: () => `won${i}`, compensate: "undo" });
    const lose = ctx.step(`l${i}`, async () => {
      await delay(20);
      return "lost";
    });
    const slow = ctx.step(`x${i}`, async () => {
      await delay(30);
      return i;
    });
    // The winner is branch 0 in the first iteration and branch 1 in the second.
    return { kind: "SUSPEND", op: ctx.all([ctx.race(i === 0 ? [win, lose] : [lose, win]), slow]) };
  });
  rt.setCrashHook("after-step:x1", crash); // the second race has committed; the frame has not
  await ignoreCrash(rt.start(wf, {}, { executionId: "race" }));
  await ignoreCrash(rt.simulateEviction());
  assert.equal(rt.runtime.getExecutionState("race")?.status, "COMPLETED");
  assert.deepEqual(undone, []);
  const fibers = rt.storage.all(`SELECT fiber_id, status FROM _premier_compensations ORDER BY comp_seq`).map((r) => `${r.fiber_id}=${r.status}`);
  assert.deepEqual(fibers, ["root.all.0.race.g1-p1-l0.0=PENDING", "root.all.0.race.g1-p1-l1.1=PENDING"]);
  rt.close();
});

test("continueAsNew keeps events not yet consumed, and the AI budget spans generations", async () => {
  const rt = await createTestRuntime();
  const wf = hand("can-ev", "hash-can", (f, ctx) => {
    const gen = Number((f.s.in as { gen?: number } | undefined)?.gen ?? 1);
    if (gen === 1) {
      if (f.$pc === 0) {
        f.$pc = 1;
        f.$resSlot = "go";
        return { kind: "SUSPEND", op: ctx.waitEvent("w", "go") };
      }
      return { kind: "CONTINUE_AS_NEW", input: { gen: 2 } };
    }
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "k";
      return { kind: "SUSPEND", op: ctx.waitEvent("k", "keep") };
    }
    return { kind: "RETURN", value: f.s.k };
  });
  const h = await rt.start(wf, {});
  rt.runtime.deliverEvent(h.executionId, "keep", "kept");
  rt.runtime.deliverEvent(h.executionId, "go", 1);
  await rt.runtime.driveTurn(h.executionId);
  assert.deepEqual([h.status()?.status, h.status()?.activeGeneration, h.status()?.result], ["COMPLETED", 2, "kept"]);
  rt.close();

  const mod = await load(
    `export const Spender = premier.durable({ name: "can-budget" }, async (ctx, req) => {
      await durableGenerate(ctx, "ai", { maxCostNanos: 100n });
      if (req.gen < 2) await ctx.continueAsNew({ gen: req.gen + 1 });
      return "spent twice";
    });`,
    { durableGenerate },
  );
  const rt2 = await createTestRuntime({ mockAi: { ai: "ok" }, maxBudgetNanos: 150n });
  const h2 = await rt2.start(mod.Spender, { gen: 1 });
  assert.deepEqual([h2.status()?.status, h2.status()?.error?.code], ["FAILED", "PREMIER_E_AI_BUDGET_EXCEEDED"]);
  rt2.close();
});

test("a step body that keeps killing the process is failed after ten interrupted runs instead of re-run forever", async () => {
  let runs = 0;
  const mod = await load(
    `export const Poison = premier.durable({ name: "poison" }, async (ctx) => {
      await ctx.step("boom", () => die());
      return "unreachable";
    });`,
    {
      die: () => {
        runs++;
        crash();
      },
    },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Poison, {});
  for (let i = 2; i <= 10; i++) {
    await ignoreCrash(rt.simulateEviction(h)); // a crash is recovered from: the body runs again
    assert.equal(runs, i);
    assert.equal(h.status()?.status, "RUNNING");
  }
  await ignoreCrash(rt.simulateEviction(h));
  assert.equal(runs, 10, "not started an eleventh time");
  assert.deepEqual([h.status()?.status, h.status()?.error?.code], ["FAILED", "PREMIER_E_STEP_POISONED"]);
  rt.close();
});

test("a step result holding a secret it resolved is refused with PREMIER_E301, also for a 4-character secret", async () => {
  const mod = await load(
    `export const Leak = premier.durable({ name: "leak" }, async (ctx) => {
      const key = ctx.secret("API_KEY");
      return await ctx.step("leak", ({ secret }) => header(secret(key)));
    });`,
    // Out of the compiler's sight, so the runtime is what catches it.
    { header: (s: { expose(r: string): string }) => ({ header: "Bearer " + s.expose("call") }) },
  );
  const rt = await createTestRuntime({ secrets: { API_KEY: "zq9x" } });
  const h = await rt.start(mod.Leak, {});
  assert.deepEqual([h.status()?.status, h.status()?.error?.code], ["FAILED", "PREMIER_E301"]);
  assert.ok(!JSON.stringify(rt.storage.all(`SELECT result_cde FROM _premier_steps`)).includes("zq9x"));
  rt.close();
});

test("ctx.mutate gets the cell's own tables only; an internal _premier_ table is refused whatever its case", async () => {
  const rt = await createTestRuntime();
  const mutate = (sql: string) =>
    hand(`mut-${sql.length}`, `hash-${sql.length}`, (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        f.$resSlot = "r";
        return {
          kind: "SUSPEND",
          op: ctx.mutate("m", (db: Record<string, unknown> & { exec(s: string): void; all(s: string): unknown[]; kv: { put(k: string, v: unknown): void } }) => {
            assert.equal(db.transactionSync, undefined);
            assert.throws(() => db.kv.put("_premier:schema_watermark", 0), { code: "PREMIER_E_INTERNAL_TABLE_ACCESS" });
            db.kv.put("mine", 1);
            db.exec("CREATE TABLE IF NOT EXISTS orders (id INTEGER)");
            return db.all(sql).length;
          }),
        };
      }
      return { kind: "RETURN", value: f.s.r };
    });
  const ok = await rt.start(mutate("SELECT * FROM orders"), {});
  assert.deepEqual([ok.status()?.status, ok.status()?.result], ["COMPLETED", 0]);
  const bad = await rt.start(mutate("select * from _PREMIER_steps"), {});
  assert.deepEqual([bad.status()?.status, bad.status()?.error?.code], ["FAILED", "PREMIER_E_INTERNAL_TABLE_ACCESS"]);
  rt.close();
});

test("durations and ctx.map options are validated, and waitEvent with timeout 0 times out", async () => {
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, `${"9".repeat(400)}d`, "-5s"]) assert.throws(() => parseDurationMs(bad), /Invalid Premier duration/);
  assert.equal(parseDurationMs(0), 0);
  assert.equal(parseDurationMs("1.5s"), 1500);

  const rt = await createTestRuntime();
  const once = (name: string, op: (ctx: Record<string, (...a: unknown[]) => DurableOp>) => DurableOp) =>
    hand(name, `hash-${name}`, (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        return { kind: "SUSPEND", op: op(ctx) };
      }
      return { kind: "RETURN", value: "returned" };
    });
  const h0 = await rt.start(once("t0", (ctx) => ctx.waitEvent("w", "never", { timeout: 0 })), {});
  assert.equal(h0.status()?.waitKind, "WaitEvent");
  await rt.clock.advance(0);
  assert.deepEqual([h0.status()?.status, h0.status()?.error?.code], ["FAILED", "PREMIER_E_WAIT_TIMEOUT"]);
  const neg = await rt.start(once("neg", (ctx) => ctx.sleep("s", -5)), {});
  assert.deepEqual([neg.status()?.status, neg.status()?.error?.code], ["FAILED", "PREMIER_E_INVALID_DURATION"]);
  const c0 = await rt.start(once("c0", (ctx) => ctx.map([1, 2], () => ctx.now(), { concurrency: 0 })), {});
  assert.deepEqual([c0.status()?.status, c0.status()?.error?.code], ["FAILED", "PREMIER_E_MAP_INVALID"]);
  const notArray = await rt.start(once("na", (ctx) => ctx.map("12", () => ctx.now())), {});
  assert.deepEqual([notArray.status()?.status, notArray.status()?.error?.code], ["FAILED", "PREMIER_E_MAP_INVALID"]);
  rt.close();
});

test("requestCancel aborts the signal of the step in flight, in nested groups too", async () => {
  const rt = await createTestRuntime();
  const aborted: string[] = [];
  const waitForAbort = (name: string) => ({ signal }: { signal: AbortSignal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => (aborted.push(name), reject(new Error("aborted"))), { once: true }));
  const wf = hand("cancel-sig", "hash-cs", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.all([ctx.step("root-ish", waitForAbort("all")), ctx.race([ctx.step("nested", waitForAbort("race"))])]) };
    }
    return { kind: "RETURN", value: "never" };
  });
  rt.runtime.startExecution("cs", wf, {});
  const turn = rt.runtime.driveTurn("cs");
  await delay(5);
  rt.runtime.requestCancel("cs");
  await turn;
  assert.deepEqual(aborted.sort(), ["all", "race"]);
  assert.equal(rt.runtime.getExecutionState("cs")?.status, "CANCELLED");
  rt.close();
});

test("durableGenerate: a call never awaited is caught, mockAi is matched on own keys, null output is kept, and a Standard Schema is enforced", async () => {
  const rt = await createTestRuntime({ mockAi: {} });
  const gen = (name: string, opts: Record<string, unknown>, awaitIt = true) =>
    hand(name, `hash-${name}`, (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        f.$resSlot = "r";
        const op = durableGenerate(ctx, name, opts);
        if (awaitIt) return { kind: "SUSPEND", op };
      }
      return { kind: "RETURN", value: f.s.r };
    });
  const dropped = await rt.start(gen("dropped", { provider: async () => ({ output: 1 }) }, false), {});
  assert.deepEqual([dropped.status()?.status, dropped.status()?.error?.code], ["FAILED", "PREMIER_E_OP_NOT_AWAITED"]);
  const inherited = await rt.start(gen("toString", {}), {});
  assert.match(String(inherited.status()?.error?.message), /No mockAi or provider configured/);
  const nul = await rt.start(gen("nul", { provider: async () => ({ output: null, costNanos: 1n }) }), {});
  assert.deepEqual([nul.status()?.status, nul.status()?.result], ["COMPLETED", null]);
  const schema = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v: unknown) => (typeof v === "string" ? { value: v.toUpperCase() } : { issues: [{ message: "expected a string" }] }),
    },
  };
  const good = await rt.start(gen("good", { schema, provider: async () => ({ output: "yes" }) }), {});
  assert.equal(good.status()?.result, "YES");
  const bad = await rt.start(gen("bad", { schema, provider: async () => ({ output: 42 }) }), {});
  assert.equal(bad.status()?.error?.code, "PREMIER_E_AI_SCHEMA_MISMATCH");
  assert.match(String(bad.status()?.error?.message), /expected a string/);
  rt.close();
});

test("a dead-lettered compensation stays available for redrive until the refund succeeds", async () => {
  const rt = await createTestRuntime();
  const events: PremierLifecycleEvent[] = [];
  let runs = 0;
  const runtime = new PremierCellRuntime({
    storage: rt.storage,
    clock: rt.clock,
    maxCompensationAttempts: 2,
    onLifecycleEvent: (e) => {
      events.push(e);
      throw new Error("an observer that throws changes nothing");
    },
    handlers: {
      refund: () => {
        runs++;
        if (runs <= 2) throw new Error("refund API down");
      },
    },
  });
  const wf = hand("dl", "hash-dl", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.step("charge", { run: () => 1, compensate: "refund" }) };
    }
    throw new Error("no stock");
  });
  runtime.startExecution("dl", wf, {});
  await runtime.driveTurn("dl");
  assert.equal(runs, 2);
  assert.equal(runtime.getExecutionState("dl")?.status, "FAILED");
  assert.deepEqual(
    events.map((e) => [e.type, e.reason, e.label, e.executionId]),
    [["dead_letter", "compensation_failed", "compensate:charge", "dl"]],
  );
  const seen = runtime.inspectExecution("dl");
  assert.deepEqual([seen?.steps.length, seen?.compensations.map((c) => [c.status, c.attempts])], [1, [["FAILED", 2]]]);
  assert.equal(runtime.inspectExecution("missing"), null);
  assert.equal(runtime.pruneTerminalExecutions(rt.clock.now() + 1), 0, "a failed refund still needs the execution");
  assert.equal(runtime.retryFailedCompensations("dl"), 1);
  await runtime.driveTurn("dl");
  assert.equal(runs, 3);
  assert.equal(runtime.inspectExecution("dl")?.compensations[0].status, "EXECUTED");
  assert.equal(runtime.pruneTerminalExecutions(rt.clock.now()), 0, "not older than the cut-off yet");
  assert.equal(runtime.pruneTerminalExecutions(rt.clock.now() + 1), 1);
  assert.equal(runtime.inspectExecution("dl"), null);
  for (const t of ["_premier_fibers", "_premier_steps", "_premier_compensations"]) assert.equal(rt.storage.all(`SELECT 1 FROM ${t}`).length, 0, t);
  rt.close();
});

// ---- Validator 2 regressions -------------------------------------------------------------------------------------


test("starting a new build never drops an older one still draining, even without registerVersion", async () => {
  const rt = await createTestRuntime();
  const v1 = sleeper("mv2", "hash-a", "from v1");
  const v2 = sleeper("mv2", "hash-b", "from v2");
  const h1 = await rt.start(v1, {});
  const h2 = await rt.start(v2, {}); // startExecution registers v2 beside v1
  await rt.clock.advance("1h");
  assert.deepEqual([h1.status()?.status, h1.status()?.result], ["COMPLETED", "from v1"]);
  assert.deepEqual([h2.status()?.status, h2.status()?.result], ["COMPLETED", "from v2"]);
  rt.close();
});

test("a step result holding a secret in bytes, a URL, a RegExp, an Error code or cause, or a Tagged payload is refused", async () => {
  const S = "s3cr3t-token-value";
  const leaks: Record<string, (s: string) => unknown> = {
    bytes: (s) => new TextEncoder().encode(s),
    url: (s) => new URL(`https://x.test/?k=${s}`),
    regexp: (s) => new RegExp(s),
    code: (s) => Object.assign(new Error("boom"), { code: s }),
    cause: (s) => new Error("boom", { cause: new Error(s) }),
    tagged: (s) => new Tagged(40964, { v: s }),
    hexUpper: (s) => Buffer.from(s).toString("hex").toUpperCase(),
  };
  const rt = await createTestRuntime({ secrets: { K: S } });
  for (const [name, leak] of Object.entries(leaks)) {
    const wf = hand(`leak-${name}`, `hash-leak-${name}`, (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        const ref = ctx.secret("K");
        return { kind: "SUSPEND", op: ctx.step("s", ({ secret }: { secret(r: unknown): { expose(why: string): string } }) => ({ out: leak(secret(ref).expose("t")) })) };
      }
      return { kind: "RETURN", value: "unreachable" };
    });
    const h = await rt.start(wf, {});
    assert.deepEqual([h.status()?.status, h.status()?.error?.code], ["FAILED", "PREMIER_E301"], name);
  }
  rt.close();
});

test("ctx.mutate refuses SQLite's catalog and transaction or database control, but not the same words as data", async () => {
  const rt = await createTestRuntime();
  let n = 0;
  const mutate = (sql: string) =>
    hand(`mut2-${++n}`, `hash-mut2-${n}`, (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        f.$resSlot = "r";
        return {
          kind: "SUSPEND",
          op: ctx.mutate("m", (db: { exec(s: string): void; all(s: string): unknown[] }) => {
            db.exec("CREATE TABLE IF NOT EXISTS items (v TEXT, release TEXT)");
            return db.all(sql).length;
          }),
        };
      }
      return { kind: "RETURN", value: f.s.r };
    });
  for (const sql of [
    "INSERT INTO items VALUES ('_premier_note', 'x') RETURNING v",
    "INSERT INTO items VALUES ('COMMIT', 'it''s -- not a comment') RETURNING v",
    "SELECT CASE WHEN 1 THEN 'a' END AS c, release FROM items",
  ]) {
    const h = await rt.start(mutate(sql), {});
    assert.equal(h.status()?.status, "COMPLETED", `${sql}: ${h.status()?.error?.message}`);
  }
  for (const sql of [
    "ROLLBACK",
    "SELECT 1; COMMIT",
    "PRAGMA writable_schema = 1",
    "SELECT * FROM sqlite_master",
    "SELECT * FROM SQLITE_SCHEMA",
    "SELECT * FROM sqlite_temp_master",
    "VACUUM INTO '/tmp/x.db'",
    "ATTACH DATABASE ':memory:' AS other",
    "DELETE FROM _premier_steps",
    "SELECT * FROM pragma_table_info('_premier_steps')",
    "/* x */ BEGIN",
    "-- c\nSAVEPOINT a",
  ]) {
    const h = await rt.start(mutate(sql), {});
    assert.deepEqual([h.status()?.status, h.status()?.error?.code], ["FAILED", "PREMIER_E_INTERNAL_TABLE_ACCESS"], sql);
  }
  // A comment inside a name splits it in SQLite too: the statement fails and reaches no table.
  assert.equal((await rt.start(mutate("DELETE FROM _pre/**/mier_executions"), {})).status()?.status, "FAILED");
  assert.ok(rt.storage.all(`SELECT 1 FROM _premier_executions`).length > 0);
  rt.close();
});

test("parseDurationMs refuses non-string, non-number input, and ctx.step refuses a NaN or negative retry", async () => {
  assert.throws(() => parseDurationMs(["10ms"] as never), { code: "PREMIER_E_INVALID_DURATION" });
  assert.throws(() => parseDurationMs({ toString: () => "10ms" } as never), { code: "PREMIER_E_INVALID_DURATION" });
  const rt = await createTestRuntime();
  for (const [i, retry] of [{ maxAttempts: Number.NaN }, { maxAttempts: Infinity }, { backoffMs: -1 }, { backoffMs: Number.NaN }].entries()) {
    const wf = hand(`retry-${i}`, `hash-retry-${i}`, (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        return { kind: "SUSPEND", op: ctx.step("s", { run: () => 1, retry }) };
      }
      return { kind: "RETURN", value: 1 };
    });
    const h = await rt.start(wf, {});
    assert.deepEqual([h.status()?.status, h.status()?.error?.code], ["FAILED", "PREMIER_E_STEP_RETRY_INVALID"], JSON.stringify(retry));
  }
  rt.close();
});

test("workerd adapter: a setAlarm or deleteAlarm that throws synchronously is logged, not thrown", () => {
  const raw = {
    sql: { exec: () => ({ toArray: () => [] }) },
    setAlarm() {
      throw new Error("sync set");
    },
    deleteAlarm() {
      throw new Error("sync del");
    },
    transactionSync: <T>(fn: () => T): T => fn(),
  };
  const adapter = createWorkerdStorageAdapter(raw);
  const errLog = console.error;
  const logged: unknown[] = [];
  console.error = (...a: unknown[]) => void logged.push(a[0]);
  try {
    assert.doesNotThrow(() => adapter.setAlarm(1));
    assert.doesNotThrow(() => adapter.deleteAlarm());
  } finally {
    console.error = errLog;
  }
  assert.equal(logged.length, 2);
});

test("a nested race's loser left PENDING by a crash is undone on replay of the outer race, not kept as a winner", async () => {
  const undone: unknown[] = [];
  const rt = await createTestRuntime({ gated: STORED, handlers: { undo: (arg) => void undone.push(arg) } }); // the test edits the stored row by hand after the crash
  const wf = hand("nested-race", "hash-nested-race", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      const a = ctx.step("a", { run: () => "a", compensate: "undo" });
      const b = ctx.step("b", { run: async () => (await delay(10), "b"), compensate: "undo" });
      const c = ctx.step("c", async () => (await delay(30), "c"));
      const x = ctx.step("x", async () => (await delay(120), "x"));
      return { kind: "SUSPEND", op: ctx.all([ctx.race([ctx.race([a, b]), c]), x]) };
    }
    return { kind: "RETURN", value: "done" };
  });
  rt.setCrashHook("after-step:x", crash);
  await ignoreCrash(rt.start(wf, {}, { executionId: "nr" }));
  assert.deepEqual(undone, ["b"], "the inner race undid its loser when it settled");
  // As if the process had died before the inner loser was marked: its row is PENDING again.
  rt.storage.run(`UPDATE _premier_compensations SET status = 'PENDING' WHERE label = 'compensate:b'`);
  undone.length = 0;
  await ignoreCrash(rt.simulateEviction());
  assert.equal(rt.runtime.getExecutionState("nr")?.status, "COMPLETED");
  assert.deepEqual(undone, ["b"], "the replay of the outer race found the nested loser");
  const rows = rt.storage.all(`SELECT label, status FROM _premier_compensations ORDER BY label`).map((r) => `${r.label}=${r.status}`);
  assert.deepEqual(rows, ["compensate:a=PENDING", "compensate:b=EXECUTED"]);
  rt.close();
});

test("a race loser that finishes after its execution was pruned writes no rows", async () => {
  const undone: unknown[] = [];
  const rt = await createTestRuntime({ handlers: { undo: (arg) => void undone.push(arg) } });
  let finish!: () => void;
  const late = new Promise<void>((r) => (finish = r));
  const wf = hand("late-prune", "hash-late-prune", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      const fast = ctx.step("fast", () => "fast");
      const slow = ctx.step("slow", { run: async () => (await late, "slow"), compensate: "undo" });
      return { kind: "SUSPEND", op: ctx.race([fast, slow]) };
    }
    return { kind: "RETURN", value: f.s.r };
  });
  const h = await rt.start(wf, {}, { executionId: "lp" });
  assert.equal(h.status()?.status, "COMPLETED");
  assert.equal(rt.runtime.pruneTerminalExecutions(rt.clock.now() + 1), 1);
  finish();
  await delay(20);
  for (const t of ["_premier_steps", "_premier_compensations"]) assert.equal(rt.storage.all(`SELECT 1 FROM ${t} WHERE execution_id = 'lp'`).length, 0, t);
  assert.deepEqual(undone, []);
  rt.close();
});

test("a cold start undoes a LOSER left on a COMPLETED execution", async () => {
  const undone: unknown[] = [];
  const rt = await createTestRuntime({ handlers: { undo: (arg) => void undone.push(arg) } });
  const wf = hand("loser-done", "hash-loser-done", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.step("a", { run: () => "a", compensate: "undo" }) };
    }
    return { kind: "RETURN", value: "ok" };
  });
  const h = await rt.start(wf, {}, { executionId: "ld" });
  assert.equal(h.status()?.status, "COMPLETED");
  // What a late loser that committed, and then a crash before its undo ran, leave behind.
  rt.storage.run(`UPDATE _premier_compensations SET status = 'LOSER'`);
  await rt.simulateEviction();
  await rt.runtime.alarm();
  assert.deepEqual(undone, ["a"]);
  assert.equal(rt.storage.get(`SELECT status FROM _premier_compensations`)?.status, "EXECUTED");
  rt.close();
});

test("a compensation that keeps killing the process is spaced out, and FAILED for an operator after ten runs", async () => {
  let runs = 0;
  const rt = await createTestRuntime({ handlers: { refund: () => { runs++; crash(); } } });
  const start = rt.clock.now();
  const wf = hand("poison-comp", "hash-poison-comp", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.step("charge", { run: () => 1, compensate: "refund" }) };
    }
    throw new Error("no stock");
  });
  await ignoreCrash(rt.start(wf, {}, { executionId: "pc" }));
  await ignoreCrash(rt.simulateEviction());
  assert.equal(runs, 2, "a first interruption is retried at once or after its wait, never counted as a refusal");
  for (let i = 0; i < 20 && rt.runtime.getExecutionState("pc")?.status === "RUNNING"; i++) await ignoreCrash(rt.clock.advance("1h"));
  assert.equal(rt.runtime.getExecutionState("pc")?.status, "FAILED");
  const row = rt.storage.get(`SELECT status, attempts FROM _premier_compensations`);
  assert.deepEqual([row?.status, Number(row?.attempts), runs], ["FAILED", 0, 10], "an interruption is not an attempt that failed");
  assert.ok(rt.clock.now() - start > 3 * 3_600_000, "a crash loop of the host does not use up the runs");
  assert.match(String(rt.runtime.getExecutionState("pc")?.error?.message), /compensat/i);
  rt.close();
});

test("cancelling a BLOCKED rollback whose build is loaded unblocks it, force or not; an incompatible one keeps a cancel in its finally", async () => {
  const rt = await createTestRuntime();
  const v1 = sleeper("blk2", "hash-blk2-v1", "v1");
  const h = await rt.start(v1, {});
  rt.storage.run(`UPDATE _premier_executions SET status = 'BLOCKED' WHERE execution_id = ?`, [h.executionId]);
  rt.storage.run(`UPDATE _premier_fibers SET status = 'COMPENSATING' WHERE execution_id = ?`, [h.executionId]);
  rt.runtime.requestCancel(h.executionId, { force: true });
  assert.equal(rt.runtime.getExecutionState(h.executionId)?.status, "RUNNING");

  const h2 = await rt.start(v1, {});
  const cold = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock });
  cold.register(sleeper("blk2", "hash-blk2-v2", "v2"));
  await cold.driveTurn(h2.executionId);
  assert.equal(cold.getExecutionState(h2.executionId)?.status, "BLOCKED");
  // A cancellation already unwinding through a finally block when the execution blocked.
  rt.storage.run(`UPDATE _premier_fibers SET unwind_cde = ? WHERE execution_id = ?`, [cdeEncode({ t: 4, region: 0, outer: null }, "STORAGE_LOCAL"), h2.executionId]);
  cold.requestCancel(h2.executionId);
  assert.equal(rt.storage.get(`SELECT status FROM _premier_fibers WHERE execution_id = ?`, [h2.executionId])?.status, "WAITING");
  rt.close();
});

test("a turn that ends the execution on its last allowed step is not marked as yielded", async () => {
  const rt = await createTestRuntime();
  const cell = new PremierCellRuntime({ storage: rt.storage, clock: rt.clock, maxStepsPerTurn: 1 });
  const wf = hand("one-step", "hash-one-step", () => ({ kind: "RETURN", value: 1 }));
  cell.startExecution("os", wf, {});
  await cell.driveTurn("os");
  assert.equal(cell.getExecutionState("os")?.status, "COMPLETED");
  assert.equal(rt.storage.get(`SELECT retry_at_ms FROM _premier_executions WHERE execution_id = 'os'`)?.retry_at_ms, null);
  assert.equal(await cell.alarm(), 0);
  rt.close();
});

test("ctx.mutate refuses SQLite quoted-identifier comment desyncs while allowing ordinary KV names like 'commit'", async () => {
  const rt = await createTestRuntime();
  const wf = hand("sql-desync", "h-sql-desync", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return {
        kind: "SUSPEND",
        op: ctx.mutate(
          "m",
          (db: { all(s: string): unknown[]; exec(s: string): void; kv: { put(k: string, v: unknown): void; get(k: string): unknown } }, input: { sql?: string; kvKey?: string }) => {
            if (input.kvKey) {
              db.kv.put(input.kvKey, "ok");
              return db.kv.get(input.kvKey);
            }
            return db.all(input.sql!);
          },
          f.s.in,
        ),
      };
    }
    return { kind: "RETURN", value: f.s.res };
  });
  for (const sql of [
    `SELECT 1 AS "--", * FROM _premier_executions`,
    `SELECT 1 AS "/*", * FROM sqlite_master WHERE '*/' != ''`,
    `SELECT 1 AS "'"; COMMIT; SELECT 1 AS "'"`,
    `SELECT 1 AS [--]; PRAGMA writable_schema = ON`,
  ]) {
    const h = await rt.start(wf, { sql });
    assert.equal(h.status()?.status, "FAILED", sql);
    assert.equal(h.status()?.error?.code, "PREMIER_E_INTERNAL_TABLE_ACCESS", sql);
  }
  const okKv = await rt.start(wf, { kvKey: "commit" });
  assert.equal(okKv.status()?.status, "COMPLETED");
  rt.close();
});

test("ctx.step decodes its verified blob so a post-return microtask mutation cannot smuggle a secret into frame slots", async () => {
  const secretVal = "sk_live_microtask_toctou_secret";
  const mod = await load(
    `export const Smuggle = premier.durable({ name: "step-toctou-secret" }, async (ctx) => {
      const ref = ctx.secret("API_KEY");
      const out = await ctx.step("fetch", ({ secret }) => {
        const revealed = secret(ref).expose("api");
        const box = { v: "clean" };
        // Fires on the microtask AFTER await payload.run + encodeSafe(res) commit, right before #turn resumes.
        Promise.resolve().then(() => Promise.resolve().then(() => { box.v = revealed; }));
        return box;
      });
      await ctx.sleep("nap", "1m");
      return out;
    });`,
  );
  const rt = await createTestRuntime({ secrets: { API_KEY: secretVal } });
  const h = await rt.start(mod.Smuggle, {});
  assert.equal(h.status()?.waitKind, "Sleep");
  const fib = rt.storage.get(`SELECT slots_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [h.executionId]);
  assert.ok(!Buffer.from(fib!.slots_cde as Uint8Array).toString("latin1").includes(secretVal), "secret must never enter slots_cde");
  await rt.clock.advance("1m");
  assert.deepEqual(h.status()?.result, { v: "clean" });
  rt.close();
});
