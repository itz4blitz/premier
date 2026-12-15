// SPDX-License-Identifier: MIT OR Apache-2.0
// Where the runtime's parts meet: the cell's alarm and the rollback and blocked states, a turn that keeps failing,
// state no checkpoint can hold, a workflow the build no longer has, and effects inside a fan-out branch.

import test from "node:test";
import assert from "node:assert/strict";
import { createPremierCellClass, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { createWorkerdShapedState, fireAlarms, rpc } from "../cloudflare/helpers.ts";
import { crash, load } from "./helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type State = ReturnType<typeof createWorkerdShapedState>;

function cellOf(state: State, clock: { nowMs: number }, workflows: CompiledWorkflow[]) {
  return new (createPremierCellClass({ workflows, clock: { now: () => clock.nowMs }, dangerouslyAllowUnauthenticatedRpc: true }))(state, {});
}

async function call(cell: { fetch(r: Request): Promise<Response> }, method: string, args: unknown) {
  const res = await cell.fetch(rpc([{ id: 1, method, args }]));
  return ((await res.json()) as Array<{ ok: boolean; result?: any; error?: { code?: string; message: string } }>)[0];
}

const execRow = (state: State, id: string) => state.rows(`SELECT status FROM _premier_executions WHERE execution_id = '${id}'`)[0]?.status;

test("provider dispatch observes a committed attempt and recovery reuses its identity", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const attempts: Record<string, unknown>[] = [];
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<string>();
  const { Send } = await load(
    `export const Send = premier.durable({ name: "seam-send" }, async (ctx) => {
      await ctx.waitEvent("gate", "go");
      return await ctx.step("send", () => send());
    });`,
    { send() {
      attempts.push(rt.storage.get("SELECT status, runs, idempotency_key FROM _premier_steps")!);
      if (attempts.length === 1) {
        started.resolve();
        return pending.promise;
      }
      return "sent";
    } },
  );
  const h = await rt.start(Send, {}, { executionId: "send" });
  const abandoned = rt.deliverEvent(h, "go", {});
  await Promise.race([started.promise, abandoned.then(() => assert.fail("provider never started"))]);
  assert.equal(attempts[0].status, "RUNNING");
  assert.equal(attempts[0].runs, 1);
  assert.ok(attempts[0].idempotency_key);
  await rt.simulateEviction(h);
  pending.resolve("late");
  await Promise.allSettled([abandoned]);
  assert.equal(await h.result(), "sent");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].runs, 2);
  assert.equal(attempts[1].idempotency_key, attempts[0].idempotency_key);
  assert.equal(rt.storage.all("SELECT * FROM _premier_steps").length, 1);
});

test("alarm: a cell evicted in the middle of a rollback finishes it at the next cold start, with nothing calling in", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Saga = premier.durable({ name: "seam-saga" }, async (ctx) => {
      await ctx.step("pay", { run: () => "p1", compensate: (p) => { log.push("refund:" + p); } });
      await ctx.step("ship", { run: () => "s1", compensate: (s) => { log.push("unship:" + s); } });
      await ctx.step("notify", () => { throw new Error("smtp down"); });
    });`,
    { log },
  );
  const state = createWorkerdShapedState();
  const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
  const dying = cellOf(state, clock, [mod.Saga]);
  dying.runtime.setCrashHook("after-comp:compensate:ship", crash);
  await call(dying, "premier.start", { executionId: "e", workflow: "seam-saga", input: {} });
  assert.deepEqual(log, ["unship:s1"], "the process died after the first compensation");
  assert.equal(state.rows(`SELECT status FROM _premier_fibers`)[0].status, "COMPENSATING");

  const cell = cellOf(state, clock, [mod.Saga]);
  assert.equal(state.alarmAtMs, clock.nowMs, "the cold start asks for an alarm now");
  await fireAlarms(state, cell, clock, clock.nowMs);
  assert.deepEqual(log, ["unship:s1", "refund:p1"]);
  assert.equal(execRow(state, "e"), "FAILED");
  assert.equal(state.alarmAtMs, clock.nowMs + 30 * 24 * 60 * 60 * 1000 + 1, "only the 30-day retention GC alarm remains");
});

test("alarm: a blocked execution is checked once when a build loads, never in a loop, and the old build resumes it by itself", async () => {
  const log: string[] = [];
  const order = (local: string) =>
    `export const Order = premier.durable({ name: "seam-order" }, async (ctx, req) => {
      const ${local} = await ctx.step("reserve", () => { log.push("reserve"); return req.n + 1; });
      await ctx.sleep("cool-off", "1h");
      return await ctx.step("charge", () => { log.push("charge"); return ${local} * 10; });
    });`;
  const a = (await load(order("a"), { log })).Order;
  const b = (await load(order("renamed"), { log })).Order;
  const state = createWorkerdShapedState();
  const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
  const t0 = clock.nowMs;
  await call(cellOf(state, clock, [a]), "premier.start", { executionId: "e", workflow: "seam-order", input: { n: 1 } });

  // Deploy of an incompatible build: the sleeper's wake finds it and blocks.
  const onB = cellOf(state, clock, [b]);
  await fireAlarms(state, onB, clock, t0 + HOUR);
  assert.equal(execRow(state, "e"), "BLOCKED");
  assert.equal(state.alarmAtMs, null, "a blocked execution arms no alarm");
  assert.deepEqual(await fireAlarms(state, onB, clock, t0 + 48 * HOUR), [], "and none fires for two days");

  // The same incompatible build starts again (an eviction): one look, no more.
  const onBAgain = cellOf(state, clock, [b]);
  assert.equal((await fireAlarms(state, onBAgain, clock, clock.nowMs + 48 * HOUR)).length, 1);
  assert.equal(execRow(state, "e"), "BLOCKED");
  assert.deepEqual(log, ["reserve"], "nothing of build B ran");

  // Rollback deploy: the build that wrote the frame is loaded again and nobody calls the cell.
  const onA = cellOf(state, clock, [a]);
  await fireAlarms(state, onA, clock, clock.nowMs);
  assert.equal(execRow(state, "e"), "COMPLETED");
  assert.deepEqual(log, ["reserve", "charge"]);
  assert.deepEqual((await call(onA, "premier.status", { executionId: "e" })).result.result, 20);
  assert.equal(state.alarmAtMs, clock.nowMs + 30 * 24 * 60 * 60 * 1000 + 1, "only the 30-day retention GC alarm remains");
});

test("alarm: an execution whose workflow the build no longer has is blocked with a code, not thrown about, and continues when it is back", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Nap = premier.durable({ name: "seam-nap" }, async (ctx) => {
      await ctx.sleep("nap", "1h");
      await ctx.step("woke", () => { log.push("woke"); });
      return "done";
    });
    export const Other = premier.durable({ name: "seam-other" }, async (ctx) => { await ctx.step("x", () => 1); });`,
    { log },
  );
  const state = createWorkerdShapedState();
  const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
  const t0 = clock.nowMs;
  await call(cellOf(state, clock, [mod.Nap]), "premier.start", { executionId: "e", workflow: "seam-nap", input: {} });

  const without = cellOf(state, clock, [mod.Other]);
  const errors: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    await fireAlarms(state, without, clock, t0 + 3 * HOUR);
  } finally {
    console.error = realError;
  }
  assert.deepEqual(errors, [], "the turn did not throw");
  const st = (await call(without, "premier.status", { executionId: "e" })).result;
  assert.equal(st.status, "BLOCKED");
  assert.equal(st.error.code, "PREMIER_E_WORKFLOW_NOT_REGISTERED");
  assert.match(st.error.message, /seam-nap/);
  assert.equal(state.alarmAtMs, null, "no retry loop");
  assert.equal((await without.runtime.driveTurn("e"))?.status, "BLOCKED", "a direct turn does not throw either");

  const back = cellOf(state, clock, [mod.Nap, mod.Other]);
  await fireAlarms(state, back, clock, clock.nowMs);
  assert.equal(execRow(state, "e"), "COMPLETED");
  assert.deepEqual(log, ["woke"]);
});

test("alarm: a turn that keeps failing is retried with a growing, capped delay, then rolled back and failed with the error", async () => {
  const log: string[] = [];
  const mod = await load(
    `export const Flaky = premier.durable({ name: "seam-flaky" }, async (ctx) => {
      await ctx.step("pay", { run: () => "p1", compensate: (p) => { log.push("refund:" + p); } });
      await ctx.sleep("nap", "1h");
      await ctx.step("ship", () => { log.push("ship"); });
      return "done";
    });`,
    { log },
  );
  const errors: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    for (const variant of ["heals", "rollback runs", "rollback fails too"] as const) {
      log.length = 0;
      errors.length = 0;
      const state = createWorkerdShapedState();
      const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
      const t0 = clock.nowMs;
      const cell = cellOf(state, clock, [mod.Flaky]);
      await call(cell, "premier.start", { executionId: "e", workflow: "seam-flaky", input: {} });

      // The storage refuses the write that starts the next step: the turn throws before any workflow code runs.
      let broken = /INSERT(?: OR IGNORE)? INTO _premier_steps/;
      const exec = state.storage.sql.exec;
      state.storage.sql.exec = (query: string, ...bindings: unknown[]) => {
        if (broken.test(query)) throw new Error("disk I/O error");
        return exec(query, ...bindings);
      };

      const wake = t0 + HOUR;
      assert.deepEqual(await fireAlarms(state, cell, clock, wake + 7 * MINUTE), [wake, wake + MINUTE, wake + 3 * MINUTE, wake + 7 * MINUTE]);
      assert.equal(execRow(state, "e"), "RUNNING");
      assert.equal(errors.length, 4, "each failure is reported");
      errors.length = 0;

      if (variant === "heals") {
        broken = /never/;
        // An eviction in between loses neither the count nor the time of the next try.
        const next = cellOf(state, clock, [mod.Flaky]);
        assert.deepEqual(await fireAlarms(state, next, clock, wake + 24 * HOUR), [wake + 15 * MINUTE]);
        assert.equal(execRow(state, "e"), "COMPLETED");
        assert.deepEqual(log, ["ship"]);
        assert.deepEqual({ ...state.rows(`SELECT drive_failures, retry_at_ms FROM _premier_executions`)[0] }, { drive_failures: 0, retry_at_ms: null });
        continue;
      }

      if (variant === "rollback fails too") broken = /INSERT(?: OR IGNORE)? INTO _premier_steps|FROM _premier_compensations/;
      const fired = await fireAlarms(state, cell, clock, wake + 30 * 24 * HOUR);
      const gaps = [wake + 7 * MINUTE, ...fired].map((t, i, all) => (i ? (t - all[i - 1]) / MINUTE : 0)).slice(1);
      // Doubling up to an hour, eight tries in all; then the rollback, driven at once (by the alarm that saw the eighth
      // failure, which picks up what comes due while it is open) and given eight tries of its own.
      assert.deepEqual(gaps, variant === "rollback runs" ? [8, 16, 32, 60] : [8, 16, 32, 60, 1, 2, 4, 8, 16, 32, 60]);
      const st = (await call(cell, "premier.status", { executionId: "e" })).result;
      assert.equal(st.status, "FAILED");
      assert.equal(st.error.code, "PREMIER_E_TURN_FAILED");
      assert.match(st.error.message, /8 attempts/);
      assert.match(st.error.message, /disk I\/O error/);
      assert.equal(st.error.cause.message, "disk I/O error");
      // A rollback that cannot run leaves its compensations PENDING on a FAILED execution: recorded, not hidden.
      assert.deepEqual(log, variant === "rollback runs" ? ["refund:p1"] : []);
      assert.deepEqual(state.rows(`SELECT status FROM _premier_compensations`).map((r) => r.status), [variant === "rollback runs" ? "EXECUTED" : "PENDING"]);
      assert.ok(state.alarmAtMs != null && state.alarmAtMs > clock.nowMs, "it is over: only the future 30-day retention GC alarm remains");
      if (variant === "rollback fails too") {
        // Storage comes back. A retention wake must preserve the unapplied refund for an operator.
        broken = /never/;
        const next = cellOf(state, clock, [mod.Flaky]);
        const retention = state.alarmAtMs!;
        assert.deepEqual(await fireAlarms(state, next, clock, retention), [retention]);
        assert.equal(state.alarmAtMs, null);
        assert.equal(execRow(state, "e"), "FAILED");
        assert.equal(next.runtime.retryFailedCompensations("e"), 1);
        await next.runtime.driveTurn("e");
        assert.deepEqual(log, ["refund:p1"]);
        assert.equal(next.runtime.retryFailedCompensations("e"), 0);
        assert.equal(next.runtime.pruneTerminalExecutions(clock.nowMs + 1), 1);
      }
    }
  } finally {
    console.error = realError;
  }
});

test("alarm: a turn that throws under a caller, not under the alarm, is picked up by the alarm of the same isolate", async () => {
  const log: string[] = [];
  const mod = await load(`export const One = premier.durable({ name: "seam-one" }, async (ctx) => { await ctx.step("only", () => { log.push("only"); }); return "done"; });`, { log });
  const state = createWorkerdShapedState();
  const clock = { nowMs: Date.UTC(2026, 11, 9, 12) };
  const t0 = clock.nowMs;
  const cell = cellOf(state, clock, [mod.One]);
  let broken = true;
  const exec = state.storage.sql.exec;
  state.storage.sql.exec = (query: string, ...bindings: unknown[]) => {
    if (broken && /INSERT(?: OR IGNORE)? INTO _premier_steps/.test(query)) throw new Error("disk I/O error");
    return exec(query, ...bindings);
  };
  const started = await call(cell, "premier.start", { executionId: "e", workflow: "seam-one", input: {} });
  assert.equal(started.ok, false);
  assert.match(started.error?.message ?? "", /disk I\/O error/);
  assert.equal(state.alarmAtMs, t0 + MINUTE);
  broken = false;
  assert.deepEqual(await fireAlarms(state, cell, clock, t0 + HOUR), [t0 + MINUTE]);
  assert.equal(execRow(state, "e"), "COMPLETED");
  assert.deepEqual(log, ["only"]);
});

test("state or a return value no checkpoint can hold ends the execution FAILED through the rollback, once", async () => {
  const log: string[] = [];
  class Socket {
    id = "sock_1";
  }
  const api = { open: () => new Socket() };
  const wf = (name: string, body: string) =>
    `export const ${name} = premier.durable({ name: "seam-${name.toLowerCase()}" }, async (ctx) => {
      await ctx.step("pay", { run: () => { log.push("pay"); return "p1"; }, compensate: (p) => { log.push("refund:" + p); } });
      ${body}
    });`;
  const mod = await load(
    [
      wf("AtSleep", `const sock = api.open(); await ctx.sleep("nap", "1h"); return sock.id;`),
      wf("AtStep", `const sock = api.open(); const n = await ctx.step("use", () => { log.push("use"); return 1; }); return sock.id + n;`),
      wf("AtReturn", `return api.open();`),
      wf("AtMutate", `const sock = api.open(); const n = await ctx.mutate("bump", (s) => { s.run("UPDATE seam_counter SET n = n + 1"); return 1; }); return sock.id + n;`),
    ].join("\n"),
    { log, api },
  );
  for (const name of ["AtSleep", "AtStep", "AtReturn", "AtMutate"]) {
    log.length = 0;
    const rt = await createTestRuntime();
    rt.storage.exec(`CREATE TABLE seam_counter (n INTEGER); INSERT INTO seam_counter VALUES (0)`);
    const h = await rt.start(mod[name], {}); // does not throw
    const st = h.status()!;
    assert.equal(st.status, "FAILED", name);
    assert.match(st.error?.code ?? "", /^PREMIER_E_CDE_/, name);
    assert.match(st.error?.message ?? "", /cannot be checkpointed/, name);
    // The step after the unstorable value never starts: its frame is checked before its body runs.
    assert.deepEqual(log, ["pay", "refund:p1"], name);
    assert.equal(rt.storage.get(`SELECT n FROM seam_counter`)?.n, 0, "a mutate whose checkpoint failed is not applied");
    await rt.simulateEviction(h);
    assert.equal((await rt.runtime.driveTurn(h.executionId))?.status, "FAILED");
    assert.deepEqual(log, ["pay", "refund:p1"], `${name}: terminal, nothing runs again`);
    rt.close();
  }
});

test("ctx.mutate inside ctx.all and ctx.map is applied once, whatever a crash inside the group does", async () => {
  const mod = await load(
    `export const Fan = premier.durable({ name: "seam-fan" }, async (ctx, req) => {
      const [n, s] = await ctx.all([
        ctx.mutate("bump", (db) => { db.run("UPDATE seam_counter SET n = n + 1"); return db.get("SELECT n FROM seam_counter").n; }),
        ctx.step("slow", () => "s"),
      ]);
      const rows = await ctx.map(req.items, (item) => ctx.mutate("add", (db, a) => { db.run("INSERT INTO seam_items VALUES (?)", [a]); return a + "!"; }, item));
      await ctx.step("after", () => 1);
      return { n, s, rows };
    });`,
  );
  for (const point of [null, "after-step:slow", "after-step:after"]) {
    const rt = await createTestRuntime();
    rt.storage.exec(`CREATE TABLE seam_counter (n INTEGER); INSERT INTO seam_counter VALUES (0); CREATE TABLE seam_items (v TEXT)`);
    if (point) rt.setCrashHook(point, crash);
    const h = await rt.start(mod.Fan, { items: ["a", "b", "c"] });
    if (point) {
      assert.equal(h.status()?.status, "RUNNING", String(point));
      await rt.simulateEviction(h);
    }
    assert.deepEqual(await h.result(), { n: 1, s: "s", rows: ["a!", "b!", "c!"] }, String(point));
    assert.equal(rt.storage.get(`SELECT n FROM seam_counter`)?.n, 1, `${point}: the counter was bumped once`);
    assert.deepEqual(rt.storage.all(`SELECT v FROM seam_items ORDER BY v`).map((r) => r.v), ["a", "b", "c"], String(point));
    rt.close();
  }

  // A mutate that throws in a branch leaves nothing behind and fails the group, before and after a cold start.
  const bad = await load(
    `export const Bad = premier.durable({ name: "seam-bad" }, async (ctx) => {
      try {
        await ctx.all([ctx.mutate("dup", (db) => { db.run("INSERT INTO seam_uniq VALUES (1)"); db.run("INSERT INTO seam_uniq VALUES (1)"); })]);
      } catch (e) {
        await ctx.step("note", () => 1);
        return "caught";
      }
    });`,
  );
  const rt = await createTestRuntime();
  rt.storage.exec(`CREATE TABLE seam_uniq (v INTEGER PRIMARY KEY)`);
  rt.setCrashHook("after-step:note", crash);
  const h = await rt.start(bad.Bad, {});
  await rt.simulateEviction(h);
  assert.equal(await h.result(), "caught");
  assert.equal(rt.storage.all(`SELECT v FROM seam_uniq`).length, 0);
  rt.close();
});
