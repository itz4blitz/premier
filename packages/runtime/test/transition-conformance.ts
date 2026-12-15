// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { decode } from "@premierdev/cde";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTransitionWorker, openTransitionExecution, pinTransitionBuild, type TransitionSnapshot } from "../src/transition-driver.ts";
import { startTransitionScheduler } from "../src/transition-scheduler.ts";
import { createVersionedWorker } from "../src/transition-waits.ts";
import { TransitionConflict, type TransitionCommit, type TransitionStore } from "../src/transition.ts";
export const data = (...bytes: number[]) => Uint8Array.of(...bytes);
const rejected = (code: TransitionConflict["code"]) =>
  (error: unknown) => error instanceof TransitionConflict && error.code === code;

async function atomicStart(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  assert.equal(db.supportsAtomicStart, true);
  const id = "atomic-start";
  const create = { create: true, id, epoch: 1, version: 0, state: data(1), alarmAtMs: 10, intent: "first",
    ...(db.supportsAtomicEnqueue && { eventId: "early", eventPayload: data(2) }) } as const;
  await assert.rejects(db.commit({ ...create, version: 1 }), TypeError);
  assert.equal(await db.read(id), undefined);
  assert.equal(await db.step(id, "first"), undefined);

  const started = await db.commit(create);
  assert.deepEqual(started, { id, epoch: 1, version: 1, state: data(1), alarmAtMs: 10 });
  const late = { ...create, state: data(2), alarmAtMs: 20, intent: "late",
    ...(db.supportsAtomicEnqueue && { eventId: "late" }) };
  await assert.rejects(db.commit(late), rejected("stale"));
  db = await reopen();
  assert.deepEqual(await db.read(id), started);
  if (db.supportsAtomicEnqueue) {
    assert.deepEqual(await db.event(id, "early"), data(2));
    assert.equal(await db.event(id, "late"), undefined);
  }
  assert.deepEqual(await db.due(20), [{ id, token: 1, atMs: 10 }]);
  assert.deepEqual(await db.step(id, "first"), { key: "first", result: null });
  assert.equal(await db.step(id, "late"), undefined);
  await db.commit({ ...started, state: data(3), alarmAtMs: null, receipt: { key: "first", result: data(4) } });
  assert.deepEqual(await db.due(20), []);
  return db;
}

// A restarted host has no in-memory deadlines. Discover an overdue sleeping
// execution through the actual due index, then inspect it from another worker.
async function recoverTimer(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  const { Remind } = await load(`
    export const Remind = premier.durable({ name: "reminder" }, async ctx => {
      await ctx.sleep("pause", 10);
      return "sent";
    });
  `);
  const id = "missed-notification";
  const old = createTransitionWorker({ store: db, workflows: [Remind], now: () => 100 });
  const parked = await old.start(id, Remind.name, {});
  assert.equal(parked.phase, "sleeping");
  assert.equal(parked.alarmAtMs, 110);
  const worker = createTransitionWorker({ store: await reopen(), workflows: [Remind] });
  const completed = Promise.withResolvers<TransitionSnapshot>();
  const scheduler = startTransitionScheduler({
    worker, intervalMs: 50,
    onError: completed.reject,
    onResult(wake, state) {
      assert.deepEqual(wake, { id, atMs: 110, token: parked.version });
      completed.resolve(state);
    },
  });
  const timer = setTimeout(() => completed.reject(Error("Missed scheduler recovery")), 30_000);
  let done: TransitionSnapshot;
  try { done = await completed.promise; }
  finally {
    clearTimeout(timer);
    await scheduler.stop();
  }
  assert.equal(done.phase, "completed");
  assert.equal(done.result, "sent");
  assert.equal(done.alarmAtMs, null);
  const check = createTransitionWorker({ store: await reopen(), workflows: [Remind] });
  assert.deepEqual(await check.inspect(id), done);
}

// Read two overdue keys through separate pages on the store's own index.
// Hold the first provider until the second receipt is visible to the host.
async function independentWakes(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const keys = new Map<string, string>();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "overdue" }, async (ctx, id) => {
      await ctx.sleep("pause", 10);
      return await ctx.step("send", s => send(id, s.idempotencyKey));
    });
  `, {
    async send(id: string, key: string) {
      assert.ok(!keys.has(id));
      keys.set(id, key);
      if (id === "slow") {
        entered.resolve();
        await release.promise;
      } else await entered.promise;
      return id;
    },
  });
  let now = 100;
  const old = createTransitionWorker({ store: db, workflows: [Job], now: () => now });
  for (const id of ["slow", "fast"]) {
    assert.equal((await old.start(id, Job.name, id)).alarmAtMs, now + 10);
    now++;
  }
  const store = await reopen();
  const worker = createTransitionWorker({ store, workflows: [Job], recoveryMs: 120_000 });
  const fast = Promise.withResolvers<void>(), results: string[] = [], errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    worker, intervalMs: 100, concurrency: 2, pageSize: 1,
    onError(error) { errors.push(error); fast.reject(error); },
    onResult(wake, state) {
      assert.equal(state.result, wake.id);
      results.push(wake.id);
      if (wake.id === "fast") fast.resolve();
    },
  });
  const timeout = setTimeout(() => fast.reject(Error("Blocked behind first delivery")), 30_000);
  try {
    await fast.promise;
    assert.equal((await worker.inspect("slow")).phase, "running");
    assert.equal((await store.step("slow", keys.get("slow")!))?.result, null);
    assert.equal(decode((await store.step("fast", keys.get("fast")!))!.result!, "STORAGE_LOCAL"), "fast");
  } finally {
    clearTimeout(timeout);
    entered.resolve();
    release.resolve();
    await scheduler.stop();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(results, ["fast", "slow"]);
  const fresh = await reopen();
  for (const id of results) {
    assert.equal(decode((await fresh.step(id, keys.get(id)!))!.result!, "STORAGE_LOCAL"), id);
    assert.equal((await fresh.read(id))?.alarmAtMs, null);
  }
}

// Change the charge formula without changing the resume layout. A new
// deployment must still route by the original bundle after a restart.
async function retainedBuilds(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  const charges: number[] = [];
  async function build(fee: number) {
    const { Order } = await load(`
      export const Order = premier.durable({ name: "order" }, async ctx => {
        const amount = await ctx.waitEvent("gate", "approved");
        const total: number = await ctx.step("charge", () => charge(amount + ${fee}));
        return total;
      });
    `, {
      charge(amount: number) {
        charges.push(amount);
        return amount;
      },
    });
    return Order;
  }

  const original = await build(1);
  const first = createTransitionWorker({ store: db, workflows: [original] });
  assert.equal((await first.start("retained-v1", "order", {})).phase, "waiting");

  const current = await build(2);
  assert.ok(original.replayPlanHash);
  assert.equal(original.replayPlanHash, current.replayPlanHash);
  assert.notEqual(original.bundleHash, current.bundleHash);
  const store = await reopen();
  const worker = createTransitionWorker({ store, workflows: [current], retainedWorkflows: [original] });
  assert.equal((await worker.start("retained-v2", "order", {})).phase, "waiting");
  assert.deepEqual(charges, []);

  assert.equal((await worker.deliverEvent("retained-v2", "e2", "approved", 100)).result, 102);
  assert.equal((await worker.deliverEvent("retained-v1", "e1", "approved", 100)).result, 101);
  const restored = createTransitionWorker({ store: await reopen(), workflows: [current], retainedWorkflows: [original] });
  assert.equal((await restored.inspect("retained-v1")).result, 101);
  assert.equal((await restored.inspect("retained-v2")).result, 102);
  assert.deepEqual(charges, [102, 101]);
}

function interruptReceipt(store: TransitionStore): TransitionStore {
  return {
    supportsAtomicStart: store.supportsAtomicStart,
    initialize: id => store.initialize(id),
    claim: id => store.claim(id),
    read: id => store.read(id),
    due: (now, n) => store.due(now, n),
    event: (id, event) => store.event(id, event),
    step: (id, k) => store.step(id, k),
    async commit(c) {
      if (c.receipt) throw new Error("crash before receipt");
      return store.commit(c);
    },
  };
}

// An imported provider can change without changing either compiler hash.
// Simulate losing the response to an accepted effect on the old release.
async function pinnedProviders(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  const calls: [string, string, number][] = [];
  async function build(name: string) {
    const { Payment } = await load(`
      export const Payment = premier.durable({ name: "payment" }, async ctx => {
        return await ctx.step("charge", s => charge(s.idempotencyKey, s.attempt));
      });
    `, { charge(key: string, attempt: number) {
      calls.push([name, key, attempt]);
      return name;
    } });
    return pinTransitionBuild(Payment, "sha256:" + name.repeat(64));
  }
  const old = await build("a"), active = await build("b");
  assert.equal(old.bundleHash, active.bundleHash);
  assert.equal(old.replayPlanHash, active.replayPlanHash);
  const worker = createTransitionWorker({
    workflows: [old], now: () => 100, recoveryMs: 20,
    store: interruptReceipt(db),
  });
  await assert.rejects(worker.start("pinned-old", "payment", {}), /crash before receipt/);
  const key = calls[0][1];
  const store = await reopen();
  const state = (await store.read("pinned-old"))!;
  const wake = { id: state.id, atMs: 120, token: state.version };
  assert.equal(state.alarmAtMs, wake.atMs);
  const options = { store, workflows: [active], now: () => 120 };
  await assert.rejects(createTransitionWorker(options).alarm(wake), /Incompatible compact workflow/);
  assert.equal((await store.step(state.id, key))?.result, null);
  const restored = createTransitionWorker({ ...options, retainedWorkflows: [{ ...old }] });
  assert.equal((await restored.alarm(wake)).result, "a");
  assert.deepEqual(calls, [["a", key, 1], ["a", key, 2]]);
  assert.equal((await restored.start("pinned-new", "payment", {})).result, "b");
  assert.notEqual(calls[2][1], key);
  assert.equal(calls[2][2], 1);
  assert.equal((await store.read(state.id))?.alarmAtMs, null);
}

export async function conformance(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  if (db.supportsAtomicStart) db = await atomicStart(db, reopen);
  await compiled(db, reopen);
  await recoverTimer(await reopen(), reopen);
  await independentWakes(await reopen(), reopen);
  await retainedBuilds(await reopen(), reopen);
  await pinnedProviders(await reopen(), reopen);
  db = await reopen();
  assert.equal(await db.read("job"), undefined);
  const [first, concurrent] = await Promise.all([db.initialize("job"), db.initialize("job")]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(first, { id: "job", version: 0, epoch: 1, alarmAtMs: null, state: null });
  // A reserved v0 has matching counters, but is already owned by another starter.
  if (db.supportsAtomicStart) {
    await assert.rejects(db.commit({ ...first, create: true, state: data(1), alarmAtMs: 10, intent: "late" }), rejected("stale"));
  }
  assert.deepEqual(await db.read("job"), first);
  assert.equal(await db.step("job", "late"), undefined);
  assert.deepEqual(await db.due(10), []);
  const admission = {
    ...first, state: data(0, 255, 99), alarmAtMs: 100, eventId: "it's ready", eventPayload: data(0, 4), intent: "charge",
  };
  const ready = await db.commit(admission);
  assert.equal(ready.version, 1);
  assert.deepEqual(await db.initialize("job"), ready, "a delayed starter must not fence a running provider");
  admission.state.fill(0);
  db = await reopen();
  assert.deepEqual((await db.read("job"))?.state, data(0, 255, 99));
  assert.deepEqual(await db.event("job", "it's ready"), data(0, 4));
  assert.equal(await db.event("job", "unknown"), undefined);
  assert.deepEqual(await db.step("job", "charge"), { key: "charge", result: null });
  assert.deepEqual(await db.due(99), []);
  const alarms = [{ id: "job", token: 1, atMs: 100 }];
  assert.deepEqual(await db.due(100), alarms);
  assert.deepEqual(await db.due(101), alarms);

  const recovered = await db.claim("job");
  assert.deepEqual(await db.initialize("job"), recovered, "takeover survives late initialization");
  assert.equal(recovered.epoch, 2);
  assert.equal(recovered.version, 1);
  const checkpoint: TransitionCommit = {
    ...recovered, state: data(11), alarmAtMs: 200,
    receipt: { key: "charge", result: data(9, 0, 255) }, intent: "ship",
  };
  await assert.rejects(db.commit({ ...checkpoint, epoch: first.epoch }), rejected("stale"));
  await assert.rejects(db.commit({ ...checkpoint, eventId: "it's ready" }), rejected("duplicate-event"));
  await assert.rejects(db.commit({ ...checkpoint, receipt: { key: "missing", result: data() } }), rejected("duplicate-step"));
  await assert.rejects(db.commit({ ...checkpoint, alarmToken: 0 }), rejected("stale-alarm"));
  assert.deepEqual(await db.read("job"), recovered);
  assert.deepEqual(await db.due(100), alarms);
  assert.equal(await db.step("job", "ship"), undefined);
  assert.equal((await db.step("job", "charge"))?.result, null);

  const after = await db.commit({ ...checkpoint, alarmToken: 1 });
  await assert.rejects(db.commit({ ...checkpoint, alarmToken: 1 }), rejected("stale-alarm"));
  await assert.rejects(db.commit(checkpoint), rejected("stale"));
  assert.equal((await db.step("job", "ship"))?.result, null);
  assert.deepEqual((await db.step("job", "charge"))?.result, data(9, 0, 255));
  const done = { ...after, state: data(12), alarmAtMs: null, receipt: { key: "ship", result: data() } };
  // A duplicate intent aborts all writes, including the receipt and event.
  await assert.rejects(db.commit({ ...done, intent: "charge", eventId: "rollback" }), rejected("duplicate-step"));
  assert.equal(await db.event("job", "rollback"), undefined);
  assert.equal((await db.step("job", "ship"))?.result, null);
  assert.deepEqual(await db.read("job"), after);
  assert.deepEqual(await db.due(200), [{ id: "job", token: 2, atMs: 200 }]);
  const finish = await db.commit({ ...done, eventId: "ok" });
  db = await reopen();
  assert.deepEqual(await db.read("job"), finish);
  assert.deepEqual((await db.step("job", "ship"))?.result, data());
  assert.equal(await db.event("job", "ok"), null);
  assert.deepEqual(await db.due(200), []);
  await assert.rejects(db.commit({ ...finish, state: data(), alarmToken: 3 }), rejected("stale-alarm"));
  await assert.rejects(db.commit({ ...done, version: finish.version }), rejected("duplicate-step"));

  const [a, b] = await Promise.all([db.claim("other"), db.claim("other")]);
  assert.deepEqual([a.epoch, b.epoch].sort(), [1, 2]);
  const live = (a.epoch > b.epoch ? a : b);
  await assert.rejects(db.commit({ ...live, epoch: 1, state: data() }), rejected("stale"));
  const pure = { ...live, state: data(), alarmAtMs: 10, intent: "instant", receipt: { key: "instant", result: data(10) } };
  const attempts = await Promise.allSettled([db.commit(pure), db.commit(pure)]);
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  assert.ok(attempts.some(a => a.status === "rejected" && rejected("stale")(a.reason)));
  assert.deepEqual((await db.step("other", "instant"))?.result, data(10));
  await db.commit({ ...await db.claim("earlier"), state: data(), alarmAtMs: 5 });
  assert.deepEqual(await db.due(15, 1), [{ id: "earlier", token: 1, atMs: 5 }]);
  await assert.rejects(db.due(100, -1), RangeError);
  await assert.rejects(db.claim(""), TypeError);
  await assert.rejects(db.commit({ ...pure, alarmAtMs: Number.NaN }), RangeError);
}

// Compile a real callback. Its effect is idempotent by provider key, so a
// crash between provider acceptance and the receipt can safely repeat the call.
async function compiled(db: TransitionStore, reopen: () => Promise<TransitionStore>) {
  const keys: string[] = [];
  const effects = new Map<string, number>();
  const { Invoice } = await load(`
    export const Invoice = premier.durable({ name: "invoice" }, async ctx => {
      const order = await ctx.waitEvent<{ amount: number }>("order", "pay");
      return await ctx.step("charge", s => charge(s.idempotencyKey, order.amount));
    });
  `, { charge(key: string, amount: number) {
    keys.push(key);
    if (!effects.has(key)) effects.set(key, amount);
    return effects.get(key);
  } });
  assert.equal(Invoice.terminalSteps, undefined);
  for (const interrupt of [false, true]) {
    const id = interrupt ? "recover" : "success";
    let now = 1000;
    const open = () => openTransitionExecution({ workflow: Invoice, store: db, id, now: () => now, recoveryMs: 50 });
    const started = await open();
    assert.equal((await started.start({})).phase, "waiting");
    db = await reopen();
    const store = db;
    if (interrupt) {
      db = interruptReceipt(store);
    }
    const active = await open();
    const pending = active.deliverEvent("order-1", "pay", { amount: 42 });
    if (interrupt) {
      await assert.rejects(pending, /crash before receipt/);
      db = await reopen();
      const oldKey = keys.at(-1)!;
      assert.equal((await db.step(id, oldKey))?.result, null);
      now += 50;
      const alarm = (await db.due(now)).find(a => a.id === id)!;
      const recovered = await open();
      assert.equal((await recovered.alarm(alarm.token)).phase, "completed");
      assert.equal(keys.at(-1), oldKey);
    } else {
      const finished = await pending;
      assert.equal(finished.phase, "completed");
      assert.equal(finished.version, 3, "park, admission with intent, receipt with result");
    }
    db = await reopen();
    const closed = await open();
    assert.equal(closed.snapshot()?.result, 42);
    assert.equal(closed.snapshot()?.alarmAtMs, null);
    assert.deepEqual(decode((await db.event(id, "order-1"))!, "STORAGE_LOCAL"), { amount: 42 });
    assert.equal(decode((await db.step(id, keys.at(-1)!))!.result!, "STORAGE_LOCAL"), 42);
    await assert.rejects(closed.deliverEvent("order-1", "pay", { amount: 99 }));
    assert.equal(keys.length, interrupt ? 3 : 1);
    assert.equal(effects.size, interrupt ? 2 : 1);
  }

  const boot = (store: TransitionStore) => createVersionedWorker({ store, workflows: [Invoice], waitCacheBytes: 65_536 });
  const cached = boot(db);
  const hit = "approval-cached", race = "approval-race", takeover = "approval-takeover";
  const before = keys.length;
  const parked = await cached.start(hit, Invoice.name, {});
  assert.equal((await cached.deliverEventAt(hit, parked.version, "approved", "pay", { amount: 10 })).result, 10);

  const competing = await cached.start(race, Invoice.name, {});
  assert.equal((await boot(db).deliverEventAt(race, competing.version, "winner", "pay", { amount: 20 })).result, 20);
  await assert.rejects(cached.deliverEventAt(race, competing.version, "late", "pay", { amount: 99 }), rejected("stale"));
  assert.equal(keys.length, before + 2);

  // The version stays current. Only the epoch in the cached wait fences
  // this delivery, so silently reloading and retrying would run the effect.
  const waiting = await cached.start(takeover, Invoice.name, {});
  assert.equal((await db.claim(takeover)).version, waiting.version);
  await assert.rejects(cached.deliverEventAt(takeover, waiting.version, "fenced", "pay", { amount: 99 }), rejected("stale"));
  assert.equal(keys.length, before + 2);
  db = await reopen();
  assert.equal(await db.event(race, "late"), undefined);
  assert.equal(await db.event(takeover, "fenced"), undefined);
  assert.equal((await boot(db).deliverEventAt(takeover, waiting.version, "fresh", "pay", { amount: 30 })).result, 30);
  assert.equal(keys.length, before + 3);
  db = await reopen();
  for (const [i, id] of [hit, race, takeover].entries()) {
    const amount = (i + 1) * 10;
    assert.equal((await boot(db).inspect(id)).result, amount);
    assert.equal(decode((await db.step(id, keys[before + i]))!.result!, "STORAGE_LOCAL"), amount);
  }
}
