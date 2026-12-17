// SPDX-License-Identifier: MIT OR Apache-2.0
// Second-review fixes in the turn loop: a compensation for a step whose result was lost, the turn-failure budget,
// a rollback that does not need the frame, and hot queries that do not grow with the cell's history.

import test from "node:test";
import assert from "node:assert/strict";
import { registerCompiledWorkflow, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load, STORED } from "./helpers.ts";

type Rt = Awaited<ReturnType<typeof createTestRuntime>>;

test("runtime R4: a step that ran but whose result cannot be stored still gets its compensation, told that there is no result", async () => {
  const log: string[] = [];
  class Receipt {}
  const results: Record<string, () => unknown> = {
    "class instance": () => new Receipt(),
    "function": () => () => 1,
    "over the size cap": () => "x".repeat(5_000_000),
  };
  let kind = "";
  const mod = await load(
    `export const Pay = premier.durable({ name: "r4" }, async (ctx, req) => {
      await ctx.step("reserve", { run: () => { fx("reserve"); return 1; }, compensate: () => { fx("undo-reserve"); } });
      try {
        await ctx.step("charge", {
          run: () => { fx("CHARGE"); return make(); },
          compensate: (r, c) => { fx("REFUND result=" + typeof r + " unavailable=" + c.resultUnavailable + " key=" + typeof c.idempotencyKey); },
        });
      } catch (e) {
        if (req.swallow) return "handled";
        throw e;
      }
      return "charged";
    });`,
    { fx: (s: string) => void log.push(s), make: () => results[kind]() },
  );
  for (kind of Object.keys(results)) {
    for (const evict of [false, true]) {
      log.length = 0;
      const rt = await createTestRuntime({ gated: STORED }); // no second charge only once the failure is stored
      if (evict) rt.setCrashHook("after-step:charge", crash);
      const h = await rt.start(mod.Pay, {});
      if (evict) await rt.simulateEviction(h);
      assert.equal(h.status()?.status, "FAILED", kind);
      assert.deepEqual(log, ["reserve", "CHARGE", "REFUND result=undefined unavailable=true key=string", "undo-reserve"], `${kind} evict=${evict}`);
      rt.close();
    }
  }
  // Caught by the workflow: the compensation stays registered, as for any completed step, and nothing runs it.
  kind = "class instance";
  log.length = 0;
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Pay, { swallow: true });
  assert.equal(h.status()?.result, "handled");
  assert.deepEqual(rt.storage.all(`SELECT label, status FROM _premier_compensations ORDER BY comp_seq`).map((r) => `${r.label}=${r.status}`), ["compensate:reserve=PENDING", "compensate:charge=PENDING"]);
  rt.close();
});

test("runtime R4: a step that threw has no compensation, and a stored result reaches its compensation without the flag", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Pay = premier.durable({ name: "r4-control" }, async (ctx) => {
      await ctx.step("ok", { run: () => 7, compensate: (r, c) => { fx("undo-ok " + r + " " + c.resultUnavailable); } });
      await ctx.step("threw", { run: () => { throw new Error("declined"); }, compensate: () => { fx("undo-threw"); } });
    });`,
    { fx: (s: string) => void log.push(s) },
  );
  const rt = await createTestRuntime();
  await rt.start(mod.Pay, {});
  assert.deepEqual(log, ["undo-ok 7 undefined"]);
  rt.close();
});

const WAITER = `export const W = premier.durable({ name: "r5" }, async (ctx) => {
  await ctx.step("charge", { run: () => { fx("charge"); return 1; }, compensate: () => { fx("REFUND"); } });
  const e = await ctx.waitEvent("w", "go");
  await ctx.step("ship", () => { fx("ship"); });
  return e;
});`;

/** Make the checkpoint writes to the fibers table fail while `on` is true. */
function fault(rt: Rt) {
  const state = { on: false };
  const orig = rt.storage.run.bind(rt.storage);
  rt.storage.run = (sql: string, params?: unknown[]) => {
    if (state.on && /UPDATE _premier_fibers SET (pc|status = 'READY', res_slot)/.test(sql)) throw new Error("storage refused the write");
    return orig(sql, params);
  };
  return state;
}

test("runtime R5: turns driven by callers before the retry time do not use up the eight attempts", async () => {
  const log: string[] = [];
  const mod = await load(WAITER, { fx: (s: string) => void log.push(s) });
  const rt = await createTestRuntime();
  const f = fault(rt);
  const h = await rt.start(mod.W, {});
  f.on = true;
  rt.runtime.deliverEvent(h.executionId, "go", { ok: true });
  // A client retrying during a storage fault: twenty calls with no clock time passing.
  for (let i = 0; i < 20; i++) await assert.rejects(rt.runtime.driveTurn(h.executionId), /storage refused the write/);
  const row = rt.storage.get(`SELECT drive_failures AS n, retry_at_ms AS r FROM _premier_executions`)!;
  assert.deepEqual([row.n, Number(row.r) - rt.clock.now()], [1, 60_000], "one failure counted, the retry a minute out");
  assert.equal(h.status()?.status, "RUNNING");
  f.on = false;
  await rt.clock.advance("1m");
  assert.deepEqual([h.status()?.status, h.status()?.result], ["COMPLETED", { ok: true }]);
  assert.deepEqual(log, ["charge", "ship"]);
  rt.close();
});

test("runtime R6: an execution whose stored frame cannot be read rolls back and fails with the codec error", async () => {
  const log: string[] = [];
  const mod = await load(WAITER, { fx: (s: string) => void log.push(s) });
  for (const bytes of [[0xfa, 0x33, 0x80, 0x00, 0x00], [0xa2, 0x61, 0x61]]) {
    log.length = 0;
    const rt = await createTestRuntime();
    const h = await rt.start(mod.W, {});
    rt.storage.run(`UPDATE _premier_fibers SET slots_cde = ? WHERE execution_id = ?`, [new Uint8Array(bytes), h.executionId]);
    await rt.deliverEvent(h, "go", 1);
    assert.equal(h.status()?.status, "FAILED");
    assert.match(String(h.status()?.error?.code), /^PREMIER_E_CDE_/);
    assert.deepEqual(log, ["charge", "REFUND"]);
    assert.equal(rt.storage.get(`SELECT status FROM _premier_compensations`)?.status, "EXECUTED");
    rt.close();
  }
});

test("security R7: no statement of a turn, an alarm or a cold start reads every execution or fiber in the cell", async () => {
  const mod = await load(
    `export const S = premier.durable({ name: "r7" }, async (ctx, req) => {
      await ctx.step("a", () => 1);
      if (req.wait) await ctx.waitEvent("w", "go", { timeout: "1h" });
      else await ctx.sleep("nap", "1m");
      return "done";
    });`,
  );
  const rt = await createTestRuntime();
  for (let i = 0; i < 30; i++) await rt.start(mod.S, { wait: i % 2 === 0 });
  await rt.clock.advance("1m");
  const h = await rt.start(mod.S, { wait: true });
  await rt.simulateEviction(h); // a cold start, and its first alarm
  rt.runtime.syncAlarm();
  await rt.runtime.alarm();
  await rt.deliverEvent(h, "go", 1);
  await rt.clock.advance("2h");
  assert.equal(rt.storage.db.prepare(`SELECT COUNT(*) AS n FROM _premier_executions WHERE status = 'RUNNING'`).get()?.n, 0);

  const statements = [...new Set(rt.metrics(h).sqlQueries)].filter((sql) => /^\s*(SELECT|UPDATE|DELETE)/i.test(sql) && /_premier_(fibers|executions)/.test(sql));
  assert.ok(statements.length > 5);
  assert.ok(statements.some(sql => sql.includes("SELECT retry_at_ms AS t")));
  for (const sql of statements) {
    const plan = rt.storage.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String((r as { detail: string }).detail));
    if (sql.includes("SELECT retry_at_ms AS t")) {
      assert.ok(plan.some(line => line.includes("idx_exec_retry")), plan.join("\n"));
      assert.ok(plan.some(line => line.includes("idx_fibers_status")), plan.join("\n"));
    }
    if (sql.includes("1 AS blocked")) {
      const loser = plan.findIndex(line => line.includes("idx_comp_loser"));
      assert.ok(loser >= 0 && loser < plan.findIndex(line => line.startsWith("SEARCH e ")), plan.join("\n"));
    }
    for (const line of plan) {
      // A SCAN reads the whole table or a whole index: only allowed on an index that holds nothing but live rows.
      const scansHistory = /^SCAN (f|e|_premier_\w+)( |$)/.test(line) && !/USING (COVERING )?INDEX (idx_exec_retry|idx_exec_blocked)/.test(line);
      assert.ok(!scansHistory, `full scan in:\n${sql}\n${plan.join("\n")}`);
    }
  }
  rt.close();
});

test("security R3: one alarm drives every due execution side by side, so a slow step holds back only its own execution", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const log: string[] = [];
  const mod = await load(
    `export const S = premier.durable({ name: "r3-alarm" }, async (ctx, req) => {
      await ctx.sleep("nap", "1m");
      await ctx.step("work", async () => { fx(req.id + " starts"); if (req.slow) await gate; fx(req.id + " ends"); });
      await ctx.step("more", () => { fx(req.id + " second step"); });
      return req.id;
    });`,
    { fx: (s: string) => void log.push(s), gate },
  );
  const rt = await createTestRuntime();
  const slow = await rt.start(mod.S, { id: "a-slow", slow: true }, { executionId: "a-slow" });
  const quick = await rt.start(mod.S, { id: "b-quick" }, { executionId: "b-quick" });
  const advancing = rt.clock.advance("1m"); // one alarm, both due
  for (let i = 0; i < 50 && quick.status()?.status !== "COMPLETED"; i++) await new Promise((r) => setImmediate(r));
  assert.equal(quick.status()?.status, "COMPLETED", "the quick execution finished while the slow step was still running");
  assert.deepEqual([slow.status()?.status, log], ["RUNNING", ["a-slow starts", "b-quick starts", "b-quick ends", "b-quick second step"]]);
  release();
  await advancing;
  assert.equal(slow.status()?.status, "COMPLETED");
  assert.deepEqual(log.slice(-2), ["a-slow ends", "a-slow second step"], "each execution still runs one turn at a time");
  rt.close();
});

// docs-truth R5: checked by `pnpm typecheck`, never run. The ctx.mutate shape the docs show must pass strict tsc.
export const documentedMutate = (ctx: import("../../../packages/core/src/index.ts").DurableContext, invoiceId: string, chargedAt: number) =>
  ctx.mutate("record-invoice", (db, row) => db.run("INSERT INTO invoices (id, at) VALUES (?, ?)", [row.id, row.at]), { id: invoiceId, at: chargedAt });

test("RT3-5: an unstorable step inside ctx.any still settles its compensation after a crash", async () => {
  class Unstorable {
    readonly id = "u1";
  }
  const log: string[] = [];
  const mod = await load(
    `export const Race = premier.durable({ name: "rt3-5-race" }, async (ctx) => {
      const winner = await ctx.any([
        ctx.step("charge-a", {
          run: () => { fx("charge-a"); return mk(); },
          compensate: (r, c) => { fx("REFUND-a:" + String(c.resultUnavailable)); },
        }),
        ctx.step("charge-b", async () => { await tick(); fx("charge-b"); return "B"; }),
      ]);
      await ctx.step("ship", () => { fx("ship"); return winner; });
      return winner;
    });`,
    {
      fx: (s: string) => void log.push(s),
      mk: () => new Unstorable(),
      tick: () => new Promise((r) => setTimeout(r, 15)),
    },
  );
  const rt = await createTestRuntime();
  rt.setCrashHook("after-step:charge-a", crash);
  const h = await rt.start(mod.Race, {});
  await rt.simulateEviction(h);
  assert.equal(h.status()?.status, "COMPLETED");
  assert.equal(rt.storage.get(`SELECT status FROM _premier_compensations WHERE label = 'compensate:charge-a'`)?.status, "EXECUTED");
  assert.ok(log.includes("REFUND-a:true"), `expected REFUND-a:true in ${JSON.stringify(log)}`);
  rt.close();
});

test("RT3-6: alarm waits on an in-flight caller turn instead of spinning on a past retry time", async () => {
  const mod = await load(
    `export const Slow = premier.durable({ name: "rt3-6-alarm" }, async (ctx) => {
      await ctx.sleep("nap", "1h");
      await ctx.step("work", async () => { await wait(); return "ok"; });
      return "done";
    });`,
    { wait: () => new Promise((r) => setTimeout(r, 25)) },
  );
  const rt = await createTestRuntime();
  const f = fault(rt);
  const h = await rt.start(mod.Slow, {});
  // First wake hits a storage fault -> retry_at_ms is set 1 minute out.
  f.on = true;
  await rt.clock.advance("1h");
  f.on = false;
  // One second before the retry time, a caller starts driving the execution while its step awaits a timer.
  await rt.clock.advance("59s");
  const callerTurn = rt.runtime.driveTurn(h.executionId);
  // Advancing across the retry time must finish once instead of spinning forever.
  await rt.clock.advance("2s");
  await callerTurn;
  assert.equal(h.status()?.status, "COMPLETED");
  rt.close();
});

test("C3 runtime: aliased or dropped DurableOps fail with PREMIER_E_OP_NOT_AWAITED instead of being silently skipped", async () => {
  const ran: string[] = [];
  // ADR-0004: `fire(ctx)` is now statically rejected with PREMIER_E203; exercise the runtime's
  // unawaited-op safety net directly via a hand-built compiled workflow (as any / JS bypass).
  const aliasWf: CompiledWorkflow = {
    $kind: "premier.compiled",
    name: "c3-alias",
    inputSlot: "input",
    bundleHash: "b-c3-alias",
    replayPlanHash: "rplan:c3-alias",
    exTable: [],
    compensations: {},
    meta: { checkpoints: [], pcMap: [], slots: [] },
    step(f, ctx) {
      if (f.$pc === 0) {
        const fire = (c: typeof ctx) => {
          c.step("email", () => {
            ran.push("email");
          });
        };
        fire(ctx);
        f.$pc = 1;
        return {
          kind: "SUSPEND",
          suspendKind: "Step",
          label: "last",
          nextPc: 1,
          op: ctx.step("last", () => {
            ran.push("last");
            return "ok";
          }),
        };
      }
      return { kind: "RETURN", value: "done" };
    },
  };
  registerCompiledWorkflow(aliasWf);
  const rt = await createTestRuntime();
  const h = await rt.start(aliasWf, {});
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.code, "PREMIER_E_OP_NOT_AWAITED");
  assert.deepEqual(ran, []);
  rt.close();
});
