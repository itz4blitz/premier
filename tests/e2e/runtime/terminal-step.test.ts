// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test, { type TestContext } from "node:test";
import { createTestRuntime, type TestRuntime, type TestRuntimeOptions } from "../../../packages/testing/src/index.ts";
import { load, STORED } from "./helpers.ts";

const { Add } = await load(`
  export const Add = premier.durable({ name: "terminal-add" }, async (ctx, req: { amount: number }) => {
    const event = await ctx.waitEvent<{ amount: number }>("gate", "go");
    const result = await ctx.step("finish", () => ({ value: event.amount + req.amount }));
    return result;
  });
`);

async function parked(t: TestContext, options: TestRuntimeOptions = {}) {
  const rt = await createTestRuntime({ doId: "add-cell", ...options });
  t.after(() => rt.close());
  const h = await rt.start(Add, { amount: 40 }, { executionId: "add" });
  assert.equal(h.status()?.waitKind, "WaitEvent");
  await rt.simulateEviction(h);
  return { rt, h };
}

// Each start creates a fresh trace. Compare everything else, including the encoded
// frame, effect scope, receipt key, attempts, generation and billing counters.
function persisted({ storage }: TestRuntime) {
  const { traceparent, ...execution } = storage.get("SELECT * FROM _premier_executions")!;
  return {
    execution,
    fibers: storage.all("SELECT * FROM _premier_fibers"),
    events: storage.all("SELECT * FROM _premier_events"),
    steps: storage.all("SELECT * FROM _premier_steps"),
  };
}

test("a terminal wake commits the same rows as ordinary delivery and a separate turn", async (t) => {
  const { rt, h } = await parked(t);
  const control = await parked(t);
  assert.ok("terminalSteps" in Add, "the compiler recognized the terminal continuation");
  assert.equal(control.rt.runtime.deliverEvent(control.h.executionId, "go", { amount: 2 }), true);
  await control.rt.runtime.driveTurn(control.h.executionId);
  const tx = t.mock.method(rt.storage, "transactionSync");
  const start = rt.storage.sqlLog.length;
  assert.equal(await rt.deliverEvent(h, "go", { amount: 2 }), true);
  assert.equal(tx.mock.callCount(), 1, "one commit covers admission and the final step");
  assert.ok(rt.storage.sqlLog.length - start <= 6, "check cell mode and wait, then four writes including conditional receipt");
  assert.deepEqual(await h.result(), { value: 42 });
  assert.deepEqual(persisted(rt), persisted(control.rt));
  assert.equal(rt.storage.alarmAtMs, control.rt.storage.alarmAtMs);
});

test("runnable checks seek each live fiber status without a temporary table", async t => {
  const { rt } = await parked(t);
  const start = rt.storage.sqlLog.length;
  for (const status of ["WAITING", "READY", "COMPENSATING", "CANCELLING", "COMPLETED", "FAILED", "CANCELLED"]) {
    rt.storage.run("UPDATE _premier_fibers SET status=? WHERE fiber_id='root'", [status]);
    assert.equal(rt.runtime.hasRunnableFibers(), ["READY", "COMPENSATING", "CANCELLING"].includes(status), status);
  }
  const sql = rt.storage.sqlLog.slice(start).find(query => query.startsWith("SELECT 1 FROM _premier_fibers"));
  assert.ok(sql);
  const plan = rt.storage.all("EXPLAIN QUERY PLAN " + sql);
  assert.equal(plan.filter(row => String(row.detail).includes("idx_fibers_status")).length, 3);
  assert.ok(!rt.storage.all("EXPLAIN " + sql).some(row => row.opcode === "OpenEphemeral"));
});

test("an untimed park checks deadline indexes and detects changes after the initial probe", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const wf = { ...Add, terminalSteps: undefined };
  const h = await rt.start(wf, { amount: 40 }, { executionId: "park" });
  const db = rt.storage;
  const sql = db.sqlLog.find(q => q.includes("AS t WHERE NOT EXISTS") && q.includes("idx_fibers_status"));
  assert.ok(sql);
  const args = [Number.MAX_SAFE_INTEGER, 0];
  const probe = () => db.get(sql, args)?.t;
  assert.equal(probe(), null);
  const plan = db.all("EXPLAIN QUERY PLAN " + sql, args);
  assert.ok(plan.some(row => String(row.detail).includes("idx_fibers_status (status=? AND wake_at_ms")));
  for (const q of plan.filter(row => row.detail === "COMPOUND QUERY")) {
    assert.ok(plan.filter(row => row.parent === q.id).length <= 5);
  }

  const peers = ["first", "second"];
  for (const executionId of peers) await rt.start(wf, { amount: 0 }, { executionId });
  const now = rt.clock.now();
  const status = (s: string) => db.run("UPDATE _premier_executions SET status=? WHERE execution_id='first'", [s]);
  for (const [i, id] of peers.entries()) {
    db.run("UPDATE _premier_fibers SET wake_at_ms=? WHERE execution_id=?", [now + 10 * (i + 1), id]);
  }
  assert.equal(probe(), now + 10);
  status("BLOCKED");
  assert.equal(probe(), undefined);
  status("CANCELLED");
  assert.equal(probe(), now + 20);
  assert.equal(db.get(sql, [Number.MAX_SAFE_INTEGER, 1000]), undefined, "retention requires the scheduler");
  status("RUNNING");
  for (const s of ["READY", "CANCELLING", "COMPENSATING"]) {
    db.run("UPDATE _premier_fibers SET status=? WHERE execution_id='first'", [s]);
    assert.equal(probe(), undefined, s);
  }
  db.run("UPDATE _premier_fibers SET status='WAITING' WHERE execution_id='first'");
  db.run("UPDATE _premier_executions SET retry_at_ms=? WHERE execution_id='first'", [now + 30]);
  assert.equal(probe(), undefined);
  await rt.deliverEvent(h, "go", { amount: 2 });
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(db.alarmAtMs, now + 20, "the earlier wait is overridden by its retry");
});

test("parking and ordinary completion preserve the cooldown floor on a sleeping peer", async t => {
  const { Sleep } = await load(`
    export const Sleep = premier.durable({ name: "cooldown-peer" }, async ctx => {
      await ctx.sleep("brief", "100ms");
      return 1;
    });
  `);
  const rt = await createTestRuntime({ alarmSpinLimit: 1 });
  t.after(() => rt.close());
  const h = await rt.start({ ...Add, terminalSteps: undefined }, { amount: 40 }, { executionId: "finish" });
  await rt.runtime.alarm();
  await rt.runtime.alarm();
  const now = rt.clock.now();
  const peer = await rt.start(Sleep, {}, { executionId: "peer" });
  assert.equal(peer.status()?.wakeAtMs, now + 100);
  assert.equal(rt.storage.alarmAtMs, now + 1000);
  await rt.deliverEvent(h, "go", { amount: 2 });
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(rt.storage.alarmAtMs, now + 1000);
  await rt.clock.advance("1s");
  assert.equal(await peer.result(), 1);
  assert.equal(rt.storage.alarmAtMs, null);
});

for (const source of ["timer", "lease", "service", "ready"]) {
  test(`a new ${source} overrides a previously idle cell on ordinary completion`, async t => {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const wf = { ...Add, terminalSteps: undefined };
    const h = await rt.start(wf, { amount: 40 }, { executionId: "finish" });
    await rt.start(wf, { amount: 1 }, { executionId: "untimed" });
    assert.equal(rt.storage.alarmAtMs, null);
    const at = rt.clock.now() + 1234;
    if (source === "timer") {
      rt.storage.run("INSERT INTO _premier_timers(timer_id, execution_id, kind, due_at_ms) VALUES('t','untimed','wake',?)", [at]);
    } else if (source === "lease") {
      rt.storage.run("INSERT INTO _premier_leases(limiter_key, lease_id, tenant_id, kind, expires_at_ms) VALUES('k','l','t',0,?)", [at]);
    } else if (source === "service") {
      rt.runtime.registerAlarmService({ nextDueMs: () => at, async pump() { return 0; } });
    } else {
      rt.runtime.startExecution("another", wf, { amount: 9 });
    }
    await rt.deliverEvent(h, "go", { amount: 2 });
    assert.deepEqual(await h.result(), { value: 42 });
    assert.equal(rt.storage.alarmAtMs, source === "ready" ? rt.clock.now() : at);
  });
}

test("ordinary completion probes RUNNING and BLOCKED with separate indexed searches", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start({ ...Add, terminalSteps: undefined }, { amount: 40 }, { executionId: "finish" });
  await rt.simulateEviction(h);
  const start = rt.storage.sqlLog.length;
  assert.equal(await rt.deliverEvent(h, "go", { amount: 2 }), true);
  const sql = rt.storage.sqlLog.slice(start).find(query => query.startsWith("SELECT 1 AS busy FROM _premier_executions"));
  assert.ok(sql, "ordinary delivery must check for other work before clearing the alarm");
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(rt.storage.get(sql), undefined);

  const other = await rt.start(Add, { amount: 1 }, { executionId: "other" });
  assert.equal(other.status()?.status, "RUNNING");
  assert.equal(rt.storage.get(sql)?.busy, 1);
  for (const status of ["BLOCKED", "FAILED", "CANCELLED", "COMPLETED"]) {
    rt.storage.run("UPDATE _premier_executions SET status=? WHERE execution_id=?", [status, other.executionId]);
    assert.equal(rt.storage.get(sql)?.busy, status === "BLOCKED" ? 1 : undefined, status);
  }

  const plan = rt.storage.all("EXPLAIN QUERY PLAN " + sql);
  const searches = plan.filter(row => /^SEARCH _premier_executions USING (?:COVERING )?INDEX .*\(status=\?\)/.test(String(row.detail)));
  assert.equal(searches.length, 2, plan.map(row => row.detail).join("\n"));
  const compounds = plan.filter(row => row.detail === "COMPOUND QUERY");
  assert.ok(compounds.length);
  for (const query of compounds) {
    assert.ok(plan.filter(row => row.parent === query.id).length <= 5, "workerd permits five terms per compound SELECT");
  }
  // The lease check has its own IN clause. Inspect only the execution checks.
  const statuses = sql.split(/\bUNION ALL\b/i).slice(0, 2).join(" UNION ALL ");
  assert.ok(!rt.storage.all("EXPLAIN " + statuses).some(row => row.opcode === "OpenEphemeral"));
});

test("ordinary admission rolls back with the event and survives eviction before the next step", async (t) => {
  const rt = await createTestRuntime({ doId: "ordinary-cell" });
  t.after(() => rt.close());
  const h = await rt.start({ ...Add, terminalSteps: undefined }, { amount: 40 }, { executionId: "ordinary" });
  await rt.simulateEviction(h);
  const before = persisted(rt);
  rt.storage.exec("CREATE TEMP TRIGGER interrupt_write AFTER INSERT ON _premier_events BEGIN SELECT RAISE(ABORT, 'interrupted write'); END");
  assert.throws(() => rt.runtime.dispatchEvent(h.executionId, "go", { amount: 1 }), /interrupted write/);
  rt.storage.exec("DROP TRIGGER interrupt_write");
  assert.deepEqual(persisted(rt), before);
  const { woke, completed } = rt.runtime.dispatchEvent(h.executionId, "go", { amount: 2 });
  assert.equal(woke, true);
  assert.equal(completed, undefined);
  const admitted = persisted(rt);
  assert.equal(admitted.fibers[0].status, "READY");
  assert.equal(admitted.steps.length, 0);
  assert.deepEqual(admitted.events.map(e => e.consumed), [1]);
  await rt.simulateEviction(h);
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(rt.runtime.dispatchEvent(h.executionId, "go", { amount: 4 }).woke, false);
  assert.equal(persisted(rt).steps.length, 1);
  assert.equal(persisted(rt).events.length, 1);
});

test("transactional wake failure rolls back both READY and the consumed event", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start({ ...Add, terminalSteps: undefined }, { amount: 40 });
  await rt.simulateEviction(h);
  const before = persisted(rt);
  const alarm = rt.storage.alarmAtMs;
  const write = rt.storage.setAlarm.bind(rt.storage);
  const fail = t.mock.method(rt.storage, "setAlarm", (time: number) => {
    write(time);
    throw new Error("alarm write failed");
  });
  assert.throws(() => rt.runtime.dispatchEvent(h.executionId, "go", { amount: 9 }), /alarm write failed/);
  fail.mock.restore();
  assert.equal(rt.storage.alarmAtMs, alarm);
  assert.deepEqual(persisted(rt), before);
  await rt.deliverEvent(h, "go", { amount: 2 });
  assert.deepEqual(await h.result(), { value: 42 });
});

test("an interrupted first attempt rolls back its step charge before calling the provider", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const calls: number[] = [];
  const { Pay } = await load(`
    export const Pay = premier.durable({ name: "charge-intent" }, async ctx => {
      const event = await ctx.waitEvent<{ amount: number }>("gate", "go");
      return await ctx.step("pay", () => pay(event.amount));
    });
  `, { pay(amount: number) {
    assert.equal(rt.storage.txDepth, 0);
    assert.equal(persisted(rt).steps[0].status, "RUNNING");
    calls.push(amount);
    return amount;
  } });
  const h = await rt.start(Pay, {});
  const before = persisted(rt).execution;
  rt.storage.exec("CREATE TEMP TRIGGER stop_intent BEFORE INSERT ON _premier_steps BEGIN SELECT RAISE(ABORT,'intent interrupted'); END");
  await assert.rejects(rt.deliverEvent(h, "go", { amount: 7 }), /intent interrupted/);
  const after = persisted(rt);
  assert.equal(after.execution.total_steps, before.total_steps);
  assert.equal(after.execution.bill_steps_delta, before.bill_steps_delta);
  assert.equal(after.steps.length, 0);
  assert.deepEqual(calls, []);
  rt.storage.exec("DROP TRIGGER stop_intent");
  await rt.clock.advance("1m");
  assert.deepEqual(calls, [7]);
  assert.equal(await h.result(), 7);
});

test("alarm deletion rolls back with root completion and the committed receipt survives", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  let calls = 0;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "finish-alarm" }, async ctx => {
      await ctx.waitEvent("gate", "go");
      return await ctx.step("pay", () => pay());
    });
  `, { pay() { return ++calls; } });
  const h = await rt.start(Job, {});
  const remove = rt.storage.deleteAlarm.bind(rt.storage);
  const fail = t.mock.method(rt.storage, "deleteAlarm", () => {
    assert.ok(rt.storage.txDepth > 0);
    remove();
    throw new Error("delete interrupted");
  }, { times: 1 });
  await assert.rejects(rt.deliverEvent(h, "go", {}), /delete interrupted/);
  fail.mock.restore();
  const state = persisted(rt);
  assert.equal(state.execution.status, "RUNNING");
  assert.equal(state.steps[0].status, "COMPLETED");
  assert.notEqual(rt.storage.alarmAtMs, null);
  await rt.simulateEviction(h);
  await rt.clock.advance("1m");
  assert.equal(await h.result(), 1);
  assert.equal(calls, 1);
  assert.equal(rt.storage.alarmAtMs, null);
});

test("direct return folds only the final checkpoint and reuses a receipt after an interrupted commit", async t => {
  const calls: number[] = [];
  const { Bill } = await load(`
    export const Bill = premier.durable({ name: "bill" }, async ctx => {
      const event = await ctx.waitEvent<{ amount: number }>("gate", "go");
      return await ctx.step("charge", () => charge(event.amount));
    });
  `, { charge(amount: number) { calls.push(amount); return { amount }; } });
  assert.equal(Bill.terminalSteps, undefined);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const h = await rt.start(Bill, {}, { executionId: "bill" });
  await rt.simulateEviction(h);
  rt.storage.exec(`CREATE TEMP TRIGGER fail_completion BEFORE UPDATE ON _premier_executions
    WHEN NEW.status='COMPLETED' BEGIN SELECT RAISE(ABORT, 'completion interrupted'); END`);
  const start = rt.storage.sqlLog.length;
  await assert.rejects(rt.deliverEvent(h, "go", { amount: 17 }), /completion interrupted/);
  rt.storage.exec("DROP TRIGGER fail_completion");
  assert.deepEqual(calls, [17]);
  assert.equal(persisted(rt).steps[0].status, "COMPLETED");
  assert.ok(!rt.storage.sqlLog.slice(start).some(sql => sql.includes("SET pc = ?, loop_iter = ?")));
  await rt.simulateEviction(h);
  await rt.runtime.driveTurn(h.executionId);
  assert.deepEqual(await h.result(), { amount: 17 });
  assert.deepEqual(calls, [17]);
  assert.equal(persisted(rt).steps.length, 1);
});

test("a reentrant turn waits for the provider and reuses its receipt after completion fails", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const id = "queued-recovery";
  const provider = Promise.withResolvers<number>();
  // A reentrant host request has its own context, outside the provider step barrier.
  const host = AsyncLocalStorage.snapshot();
  const queued = Promise.withResolvers<Awaited<ReturnType<typeof rt.runtime.driveTurn>>>();
  let calls = 0;
  const { Job } = await load(`
    export const Job = premier.durable({ name: "queued-recovery" }, async ctx => {
      await ctx.waitEvent("gate", "go");
      return await ctx.step("pay", () => pay());
    });
  `, { pay() {
    if (++calls === 1) queued.resolve(host(() => rt.runtime.driveTurn(id)));
    return provider.promise;
  } });
  const h = await rt.start(Job, {}, { executionId: id });
  await rt.simulateEviction(h);
  // The first failure increments drive_failures, allowing the queued turn to finish.
  rt.storage.exec(`CREATE TEMP TRIGGER interrupt_first_finish BEFORE UPDATE ON _premier_executions
    WHEN NEW.status='COMPLETED' AND OLD.drive_failures=0
    BEGIN SELECT RAISE(ABORT, 'first completion interrupted'); END`);
  const prior = h.status()!.wakeCount;
  const settled = Promise.allSettled([rt.deliverEvent(h, "go", {}), queued.promise]);
  try {
    while (!calls) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(h.status()!.wakeCount, prior + 1, "queued turn must not start while pay is pending");
    assert.equal(persisted(rt).steps[0].status, "RUNNING");
    assert.notEqual(rt.storage.alarmAtMs, null);
  } finally {
    provider.resolve(42);
  }
  const [first, second] = await settled;
  assert.equal(first.status, "rejected");
  assert.match(first.reason.message, /first completion interrupted/);
  assert.equal(second.status, "fulfilled");
  assert.equal(second.value?.status, "COMPLETED");
  assert.equal(second.value?.result, 42);
  assert.equal(calls, 1);
  assert.deepEqual(persisted(rt).steps.map(s => [s.status, s.runs, s.attempts]), [["COMPLETED", 1, 1]]);
  assert.equal(rt.storage.alarmAtMs, null);
});

test("atomic delivery returns the persisted snapshot and schedules retention", async (t) => {
  const { rt, h } = await parked(t, { retentionMs: 5000 });
  const { completed } = rt.runtime.dispatchEvent(h.executionId, "go", { amount: 2 });
  assert.equal(completed?.status, "COMPLETED");
  assert.deepEqual(completed, h.status());
  assert.equal(rt.storage.alarmAtMs, rt.clock.now() + 5001);
});

for (const receiptCheck of ["changes", "RETURNING"]) {
  test(`an existing receipt wins even if fresh input would yield another value (${receiptCheck})`, async (t) => {
    const original = await parked(t);
    await original.rt.deliverEvent(original.h, "go", { amount: 2 });
    const [receipt] = persisted(original.rt).steps;
    const { rt, h } = await parked(t);
    if (receiptCheck === "RETURNING") Object.defineProperty(rt.runtime.storage, "reportsChanges", { value: undefined });
    rt.storage.run(
      `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde, runs, generation)
       VALUES (?, 'root', ?, ?, 'COMPLETED', 1, ?, 1, ?)`,
      [h.executionId, receipt.step_key, receipt.idempotency_key, receipt.result_cde, receipt.generation],
    );
    assert.equal(await rt.deliverEvent(h, "go", { amount: 99 }), true);
    assert.deepEqual(await h.result(), { value: 42 });
    assert.deepEqual(persisted(rt).steps, [receipt]);
  });
}

// Fail *inside* the optimized transaction, without arming any checkpoint hooks
// that would route the workflow through the ordinary step implementation.
for (const write of ["INSERT ON _premier_events", "INSERT ON _premier_steps", "UPDATE ON _premier_fibers", "UPDATE ON _premier_executions"]) {
  test(`terminal wake rolls back after ${write} and can be redelivered cold`, async (t) => {
    const { rt, h } = await parked(t);
    const before = persisted(rt);
    rt.storage.exec(`CREATE TEMP TRIGGER interrupt_write AFTER ${write} BEGIN SELECT RAISE(ABORT, 'interrupted write'); END`);
    await assert.rejects(rt.deliverEvent(h, "go", { amount: 1 }), /interrupted write/);
    rt.storage.exec("DROP TRIGGER interrupt_write");
    assert.deepEqual(persisted(rt), before);
    await rt.simulateEviction(h);
    assert.deepEqual(persisted(rt), before);
    assert.equal(await rt.deliverEvent(h, "go", { amount: 2 }), true);
    assert.deepEqual(await h.result(), { value: 42 });
    assert.equal(persisted(rt).steps.length, 1);
    assert.deepEqual(persisted(rt).events.map(e => e.consumed), [1]);
  });
}

test("losing the acknowledgment after the terminal commit leaves no work to repeat", async (t) => {
  const { rt, h } = await parked(t);
  const tx = rt.storage.transactionSync.bind(rt.storage);
  rt.storage.transactionSync = <T>(fn: () => T): T => {
    const result = tx(fn);
    if (rt.storage.txDepth === 0 && h.status()?.status === "COMPLETED") throw new Error("lost acknowledgment");
    return result;
  };
  await assert.rejects(rt.deliverEvent(h, "go", { amount: 2 }), /lost acknowledgment/);
  rt.storage.transactionSync = tx;
  const committed = persisted(rt);
  await rt.simulateEviction(h);
  assert.equal(await rt.deliverEvent(h, "go", { amount: 99 }), false);
  assert.deepEqual(await h.result(), { value: 42 });
  assert.deepEqual(persisted(rt), committed);
});

test("a pending event retains priority and queue admission still applies", async (t) => {
  const { rt, h } = await parked(t);
  assert.equal(rt.runtime.deliverEvent(h.executionId, "go", { amount: 2 }), true);
  assert.equal(await rt.deliverEvent(h, "go", { amount: 99 }), false);
  await rt.simulateEviction(h);
  assert.deepEqual(await h.result(), { value: 42 });
  assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events ORDER BY event_seq").map(e => e.consumed), [1, 0]);

  const full = await parked(t, { maxPendingEvents: 1 });
  assert.equal(await full.rt.deliverEvent(full.h, "other", {}), false);
  const before = persisted(full.rt);
  await assert.rejects(full.rt.deliverEvent(full.h, "go", { amount: 2 }), { code: "PREMIER_E_EVENT_QUEUE_FULL" });
  assert.deepEqual(persisted(full.rt), before);
});

test("a pending cancellation wins over a terminal wake", async (t) => {
  const { rt, h } = await parked(t);
  rt.runtime.requestCancel(h.executionId);
  assert.equal(await rt.deliverEvent(h, "go", { amount: 2 }), false);
  await rt.simulateEviction(h);
  assert.equal(h.status()?.status, "CANCELLED");
  assert.equal(persisted(rt).steps.length, 0);
});

test("a capability-gated wait rejects an unauthenticated terminal event", async (t) => {
  const { rt, h } = await parked(t);
  const ring = { activeKid: "one", keys: { one: new Uint8Array(32).fill(7) } };
  const { token } = await rt.runtime.mintWaitEventCapability(h.executionId, "root", ring);
  await rt.simulateEviction(h);
  const before = persisted(rt);
  await assert.rejects(rt.deliverEvent(h, "go", { amount: 99 }), { code: "PREMIER_E_EVENT_CAP_REQUIRED" });
  assert.deepEqual(persisted(rt), before);
  assert.equal(await rt.runtime.deliverCapabilityEvent(h.executionId, "root", token, { amount: 2 }, ring), true);
  await rt.runtime.driveTurn(h.executionId);
  assert.deepEqual(await h.result(), { value: 42 });
});

test("terminal steps honor crash and failure hooks armed after eviction", async (t) => {
  const { rt, h } = await parked(t, { gated: STORED }); // no second run only once the receipt is stored
  rt.faults.crashOnce("after-step:finish");
  await rt.deliverEvent(h, "go", { amount: 2 });
  rt.faults.assertConsumed();
  assert.equal(h.status()?.status, "RUNNING");
  await rt.simulateEviction(h);
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(persisted(rt).steps[0].runs, 1);

  const failed = await parked(t);
  failed.rt.faults.failStepOnce("finish", new Error("finish failed"));
  await failed.rt.deliverEvent(failed.h, "go", { amount: 2 });
  failed.rt.faults.assertConsumed();
  await assert.rejects(failed.h.result(), /finish failed/);
});

test("the final step still counts against maxExecutionSteps", async (t) => {
  const { rt, h } = await parked(t, { maxExecutionSteps: 1 });
  await rt.deliverEvent(h, "go", { amount: 2 });
  await rt.simulateEviction(h);
  assert.equal(h.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_MAX_STEPS");
  assert.equal(persisted(rt).steps.length, 0);
});

test("a failed prepare hint and a cold SQL cache do not affect the commit", async (t) => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  let prepared = false;
  rt.storage.prepare = () => { prepared = true; throw new Error("cache unavailable"); };
  const h = await rt.start(Add, { amount: 5 });
  assert.ok(prepared);
  assert.equal(h.status()?.waitKind, "WaitEvent");
  rt.storage.exec("SELECT 1"); // invalidate every prepared statement on the connection
  await rt.simulateEviction(h);
  const { completed } = rt.runtime.dispatchEvent(h.executionId, "go", { amount: 3 });
  assert.equal(completed?.status, "COMPLETED");
  assert.deepEqual(await h.result(), { value: 8 });
});

test("a different plan or jurisdiction cannot be completed by a terminal evaluator", async (t) => {
  for (const [column, value, code] of [
    ["replay_plan_hash", "old-plan", "PREMIER_E_VERSION_MISMATCH"],
    ["jurisdiction", "eu", "PREMIER_E_JURISDICTION_MISMATCH"],
  ]) {
    const { rt, h } = await parked(t);
    rt.storage.run(`UPDATE _premier_executions SET ${column} = ?`, [value]);
    await rt.deliverEvent(h, "go", { amount: 2 });
    assert.equal(h.status()?.error?.code, code);
    assert.equal(persisted(rt).steps.length, 0);
  }
});

test("a timed wait completes atomically and removes the alarm", async (t) => {
  const { rt, h } = await parked(t);
  rt.storage.run("UPDATE _premier_fibers SET wake_at_ms = ?", [rt.clock.now() + 1000]);
  rt.runtime.syncAlarm();
  const admission = rt.runtime.dispatchEvent(h.executionId, "go", { amount: 2 });
  assert.equal(admission.completed?.status, "COMPLETED");
  assert.ok(admission.woke);
  assert.equal(h.status()?.wakeAtMs, null);
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(rt.storage.alarmAtMs, null);
});

test("nonprimitive operands fall back to ordinary step semantics", async (t) => {
  const { rt, h } = await parked(t);
  const admission = rt.runtime.dispatchEvent(h.executionId, "go", { amount: [2] });
  assert.equal(admission.completed, undefined);
  assert.ok(admission.woke);
  await rt.simulateEviction(h);
  assert.deepEqual(await h.result(), { value: "240" });
  assert.equal(persisted(rt).steps[0].runs, 1);
});

test("a large terminal input is delivered once through ordinary checkpointing", async (t) => {
  const { rt, h } = await parked(t);
  const admission = rt.runtime.dispatchEvent(h.executionId, "go", { amount: 2, padding: "x".repeat(8192) });
  assert.equal(admission.completed, undefined);
  assert.ok(admission.woke);
  await rt.simulateEviction(h);
  assert.deepEqual(await h.result(), { value: 42 });
  assert.equal(persisted(rt).events.length, 1);
});

test("an expired generation cannot complete using the terminal evaluator", async t => {
  const { rt, h } = await parked(t, { maxExecutionDurationMs: 10 });
  await rt.clock.advance(11);
  const sent = rt.runtime.dispatchEvent(h.executionId, "go", { amount: 2 });
  assert.ok(sent.woke);
  assert.equal(sent.completed, undefined);
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_DURATION");
  assert.equal(persisted(rt).steps.length, 0);
});

test("failed service deadlines back off without logging the provider error", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const log = t.mock.method(console, "error", () => {});
  const start = rt.clock.now();
  let attempts = 0;
  const unregister = rt.runtime.registerAlarmService({
    nextDueMs() {
      if (++attempts <= 2) throw Error("provider detail");
      return null;
    },
    async pump() { throw Error("unexpected pump"); },
  });
  assert.equal(rt.storage.alarmAtMs, start + 5000);
  rt.runtime.syncAlarm();
  assert.equal(attempts, 1);
  await rt.clock.advance(5000);
  assert.equal(rt.storage.alarmAtMs, start + 15000);
  await rt.clock.advance(10000);
  assert.equal(rt.storage.alarmAtMs, null);
  assert.equal(log.mock.callCount(), 2);
  assert.ok(log.mock.calls.every(call => !String(call.arguments).includes("provider detail")));
  unregister();
});

for (const failure of ["ABORT", "ROLLBACK", "separate commits"]) {
  test(`ordinary checkpoint recovery after ${failure} preserves the provider key`, async t => {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    if (failure === "separate commits") Object.defineProperty(rt.runtime.storage, "nestedSavepoints", { value: undefined });
    const keys: unknown[] = [];
    const { Job } = await load(`
      export const Job = premier.durable({ name: "batch-test" }, async ctx => {
        const e = await ctx.waitEvent<{ n: number }>("gate", "go");
        const n = await ctx.step("inc", () => inc(e.n));
        return await ctx.step("next", () => n + 1);
      });
    `, { inc(n: number) {
      assert.equal(rt.storage.txDepth, 0);
      keys.push(persisted(rt).steps[0].idempotency_key);
      return n + 1;
    } });
    const h = await rt.start(Job, {});
    rt.storage.exec(`CREATE TEMP TRIGGER stop_checkpoint BEFORE UPDATE OF pc ON _premier_fibers
      WHEN OLD.status='READY' AND NEW.status='READY' AND NEW.pc<>OLD.pc
      BEGIN SELECT RAISE(${failure === "ROLLBACK" ? "ROLLBACK" : "ABORT"}, 'checkpoint interrupted'); END`);
    await assert.rejects(rt.deliverEvent(h, "go", { n: 40 }), /checkpoint interrupted/);
    const mid = persisted(rt);
    assert.equal(mid.fibers[0].status, "READY");
    assert.equal(mid.steps[0].status, failure === "ROLLBACK" ? "RUNNING" : "COMPLETED");
    assert.equal(keys.length, 1);
    assert.ok(keys[0]);
    assert.notEqual(rt.storage.alarmAtMs, null);
    rt.storage.exec("DROP TRIGGER stop_checkpoint");
    await rt.simulateEviction(h);
    await rt.clock.advance("1m");
    assert.equal(await h.result(), 42);
    assert.equal(keys.length, failure === "ROLLBACK" ? 2 : 1);
    assert.equal(new Set(keys).size, 1);
  });
}

test("a savepoint removes one outer commit per ordinary root step", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "commit-count" }, async ctx => {
      const e = await ctx.waitEvent<{ n: number }>("gate", "go");
      const n = await ctx.step("inc", () => e.n + 1);
      return await ctx.step("next", () => n + 1);
    });
  `);
  async function run(batch: boolean, dispatch = false) {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const h = await rt.start(dispatch ? Job : { ...Job, dispatchSteps: undefined }, {}, { executionId: "job" });
    if (!batch) Object.defineProperty(rt.runtime.storage, "nestedSavepoints", { value: undefined });
    let commits = 0;
    const transaction = rt.storage.transactionSync.bind(rt.storage);
    rt.storage.transactionSync = <T>(fn: () => T) => {
      const value = transaction(fn);
      if (rt.storage.txDepth === 0) commits++;
      return value;
    };
    await rt.deliverEvent(h, "go", { n: 40 });
    assert.equal(await h.result(), 42);
    return { commits, rows: persisted(rt) };
  }
  const separate = await run(false);
  const batched = await run(true);
  assert.equal(separate.commits - batched.commits, 2);
  assert.deepEqual(batched.rows, separate.rows);
  const chained = await run(true, true);
  assert.equal(chained.commits, 3);
  assert.deepEqual(chained.rows, separate.rows);
});
