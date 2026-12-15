// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { openNodeSqliteStorage } from "../src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../src/transition-driver.ts";
import { startTransitionScheduler } from "../src/transition-scheduler.ts";

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  return async (ms: number) => {
    elapsed += ms;
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
}

test("startup scans in a microtask and immediate shutdown cancels it before storage access", async t => {
  const tick = clock(t);
  const scans: number[] = [];
  const start = () => startTransitionScheduler({
    worker: {
      supportsPaging: true,
      async pollPage() { scans.push(Date.now()); return { outcomes: [], next: undefined }; },
    },
    intervalMs: 100, onError: assert.fail,
  });
  await start().stop();
  assert.deepEqual(scans, []);
  const scheduler = start();
  try {
    assert.deepEqual(scans, []);
    await Promise.resolve();
    assert.deepEqual(scans, [1000]);
    await tick(0);
    await tick(99);
    assert.deepEqual(scans, [1000]);
    await tick(1);
    assert.deepEqual(scans, [1000, 1100]);
  } finally { await scheduler.stop(); }
});

test("a committed retry hint wakes the same intent before the periodic scan", async t => {
  const calls: [string, number][] = [];
  const { Order } = await load(`
    export const Order = premier.durable({ name: "order" }, async ctx => {
      return await ctx.step("pay", {
        run: s => pay(s.idempotencyKey, s.attempt),
        retry: { maxAttempts: 2, backoffMs: 10 },
      });
    });
  `, {
    pay(key: string, attempt: number) {
      calls.push([key, attempt]);
      if (attempt === 1) throw Error("try again");
      return 42;
    },
  });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const tick = clock(t);
  const store = createSqliteTransitionStore(rt.storage);
  const worker = createTransitionWorker({ store, workflows: [Order] });
  const errors: unknown[] = [], results: unknown[] = [];
  const scheduler = startTransitionScheduler({
    worker, intervalMs: 1000,
    onError(error) { errors.push(error); },
    onResult(wake, state) { results.push([wake, state.result]); },
  });
  try {
    await tick(1); // Let the empty startup scan finish.
    const pending = await worker.start("order-1", Order.name, {});
    assert.equal(pending.alarmAtMs, Date.now() + 10);
    const key = calls[0][0];
    assert.equal((await store.step("order-1", key))?.result, null);
    scheduler.notify(pending);
    scheduler.notify(pending);
    await tick(9);
    assert.deepEqual(calls, [[key, 1]]);
    await tick(1);
    assert.deepEqual(calls, [[key, 1], [key, 2]]);
    assert.deepEqual(results, [[{ id: "order-1", token: pending.version, atMs: pending.alarmAtMs }, 42]]);
    assert.ok((await store.step("order-1", key))?.result);
    assert.equal((await worker.inspect("order-1")).phase, "completed");
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
    assert.deepEqual(errors, []);
  } finally { await scheduler.stop(); }
});

test("a fresh scheduler finds a missed deadline after the SQLite file reopens", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "resume" }, async ctx => {
      await ctx.sleep("delay", 10);
      return "done";
    });
  `);
  const dir = mkdtempSync(join(tmpdir(), "premier-scheduler-"));
  const file = join(dir, "state.sqlite");
  let storage = openNodeSqliteStorage(file);
  t.after(() => { storage.close(); rmSync(dir, { recursive: true, force: true }); });
  const tick = clock(t);
  const boot = () => createTransitionWorker({ store: createSqliteTransitionStore(storage), workflows: [Job] });
  const parked = await boot().start("parked", Job.name, {});
  assert.equal(parked.phase, "sleeping");
  storage.close();
  await tick(50);
  storage = openNodeSqliteStorage(file);
  const worker = boot();
  const errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    worker, intervalMs: 1000, onError(error) { errors.push(error); },
  });
  try {
    await tick(1);
    assert.deepEqual(errors, []);
    const state = await worker.inspect("parked");
    assert.equal(state.phase, "completed");
    assert.equal(state.result, "done");
    assert.equal(state.alarmAtMs, null);
  } finally { await scheduler.stop(); }
});

test("unpaged custom stores support manual polling but cannot start a resident scheduler", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = { ...createSqliteTransitionStore(rt.storage), duePage: undefined };
  const worker = createTransitionWorker({ store, workflows: [] });
  assert.throws(() => startTransitionScheduler({ worker, onError(error) { throw error; } }), /duePage/);
  assert.deepEqual(await worker.poll(), []);
  assert.deepEqual(await worker.pollPage(), { outcomes: [], next: undefined });
});

test("an incompatible build cannot strand the next page of a recovery sweep", async t => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "paged" }, async (ctx, label) => {
      await ctx.sleep("delay", 10);
      return label;
    });
  `);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const tick = clock(t);
  const store = createSqliteTransitionStore(rt.storage);
  const older = createTransitionWorker({ store, workflows: [{ ...Job, bundleHash: "old" }] });
  const worker = createTransitionWorker({ store, workflows: [Job] });
  await older.start("a", Job.name, "old");
  await worker.start("b", Job.name, "current");
  await tick(20);
  const scans: [number, string | undefined][] = [];
  const select = store.duePage!;
  let cursor: string | undefined;
  store.duePage = async (now, limit, after) => {
    scans.push([now, after]);
    const page = await select(now, limit, after);
    if (scans.length === 1) {
      cursor = page.cursor;
      t.mock.timers.setTime(Date.now() + 20);
    }
    return page;
  };
  const errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    worker, intervalMs: 1000, pageSize: 1, onError(error) { errors.push(error); },
  });
  try {
    await tick(1);
    await tick(1);
    assert.ok(cursor);
    assert.deepEqual(scans.slice(0, 2), [[scans[0][0], undefined], [scans[0][0], cursor]]);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /Incompatible compact workflow/);
    assert.equal((await worker.inspect("b")).result, "current");
    assert.deepEqual((await store.due(Date.now())).map(wake => wake.id), ["a"]);
  } finally { await scheduler.stop(); }
  await older.poll();
  assert.equal((await older.inspect("a")).result, "old");
});

test("notifications survive a frozen sweep and a failed continuation without spinning", async t => {
  const tick = clock(t);
  const cursor = { throughMs: 1001, cursor: "second" };
  const scans: unknown[] = [];
  const errors: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  const scheduler = startTransitionScheduler({
    intervalMs: 20, pageSize: 2,
    worker: {
      supportsPaging: true,
      async pollPage(limit, after) {
        scans.push([limit, after]);
        if (scans.length === 1) {
          await gate.promise;
          return { outcomes: [], next: cursor };
        }
        if (scans.length === 2) throw Error("transient");
        return { outcomes: [], next: undefined };
      },
    },
    onError(error) { errors.push(error); throw Error("observer failed"); },
  });
  try {
    await tick(1);
    scheduler.notify({ alarmAtMs: 1002 });
    await tick(10);
    assert.equal(scans.length, 1);
    gate.resolve();
    await tick(0);
    await tick(1);
    assert.equal(scans.length, 2);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /transient/);
    scheduler.notify({ alarmAtMs: 0 });
    await tick(19);
    assert.equal(scans.length, 2);
    await tick(1);
    await tick(1);
    assert.deepEqual(scans, [[2, undefined], [2, cursor], [2, cursor], [2, undefined]]);
  } finally { gate.resolve(); await scheduler.stop(); }
});

test("wall clock corrections cannot delay recovery sweeps or bypass retry backoff", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wall = 1_000_000, elapsed = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);
  const tick = async (ms: number) => {
    elapsed += ms;
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const scans: number[] = [], errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    intervalMs: 100,
    worker: { supportsPaging: true, async pollPage() {
      scans.push(Date.now());
      if (scans.length === 2) throw Error("scan failed");
      return { outcomes: [], next: undefined };
    } },
    onError(error) { errors.push(error); },
  });
  try {
    await tick(0);
    wall -= 600_000;
    await tick(100);
    assert.deepEqual(scans, [1_000_000, 400_000]);
    assert.equal(errors.length, 1);
    wall += 800_000;
    scheduler.notify({ alarmAtMs: 0 });
    await tick(99);
    assert.equal(scans.length, 2);
    wall -= 900_000;
    await tick(1);
    assert.deepEqual(scans, [1_000_000, 400_000, 300_000]);
  } finally { await scheduler.stop(); }
});

test("an expired cursor gets one retry before a fresh sweep can reach newly due work", async t => {
  const tick = clock(t);
  const expired = { throughMs: 1001, cursor: "expired" };
  const starts: unknown[] = [], errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    intervalMs: 20,
    worker: { supportsPaging: true, async pollPage(_limit, after) {
      starts.push(after);
      if (after) throw Error("invalid continuation");
      return { outcomes: [], next: starts.length === 1 ? expired : undefined };
    } },
    onError(error) { errors.push(error); },
  });
  try {
    await tick(1);
    await tick(1);
    scheduler.notify({ alarmAtMs: Date.now() });
    await tick(20);
    assert.deepEqual(starts, [undefined, expired, expired]);
    await tick(19);
    assert.equal(starts.length, 3);
    await tick(1);
    assert.deepEqual(starts, [undefined, expired, expired, undefined]);
    assert.equal(errors.length, 2);
  } finally { await scheduler.stop(); }
});

test("a later timer cannot hide an earlier wake and shutdown drains delivery", async t => {
  const tick = clock(t);
  const gate = Promise.withResolvers<void>();
  const starts: number[] = [];
  const scheduler = startTransitionScheduler({
    intervalMs: 1000,
    worker: { supportsPaging: true, async pollPage() {
      starts.push(Date.now());
      if (starts.length === 4) await gate.promise;
      return { outcomes: [], next: undefined };
    } },
    onError: assert.fail,
  });
  try {
    await tick(1);
    scheduler.notify({ alarmAtMs: 1030 });
    scheduler.notify({ alarmAtMs: 1010 });
    scheduler.notify({ alarmAtMs: 1020 });
    scheduler.notify({ alarmAtMs: null });
    await tick(9);
    await tick(10);
    await tick(10);
    assert.deepEqual(starts, [1001, 1010, 1020, 1030]);
    let closed = false;
    const closing = scheduler.stop().then(() => { closed = true; });
    await tick(5000);
    assert.equal(closed, false);
    gate.resolve();
    await closing;
    scheduler.notify({ alarmAtMs: 0 });
    await tick(5000);
    assert.equal(starts.length, 4);
  } finally { gate.resolve(); await scheduler.stop(); }
});

test("a committed sleep can schedule the next sleep without another notification", async t => {
  const { Chain } = await load(`
    export const Chain = premier.durable({name: "chain"}, async ctx => {
      await ctx.sleep("first", 5);
      await ctx.sleep("second", 10);
      return 24;
    });
  `);
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const tick = clock(t);
  const worker = createTransitionWorker({ store: createSqliteTransitionStore(rt.storage), workflows: [Chain] });
  const errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    worker, intervalMs: 1000,
    onError(error) { errors.push(error); },
    onResult(_wake, state) { if (state.phase === "sleeping") throw Error("observer"); },
  });
  try {
    await tick(1);
    scheduler.notify(await worker.start("two", Chain.name, {}));
    await tick(5);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /observer/);
    assert.equal((await worker.inspect("two")).alarmAtMs, Date.now() + 10);
    await tick(10);
    assert.equal((await worker.inspect("two")).result, 24);
  } finally { await scheduler.stop(); }
});

test("a slow provider leaves capacity for a later page and its next sleep", async t => {
  const release = Promise.withResolvers<string>();
  const { Slow, Peer } = await load(`
    export const Slow = premier.durable({ name: "slow" }, async ctx => {
      await ctx.sleep("due", 0);
      return await ctx.step("effect", () => provider());
    });
    export const Peer = premier.durable({ name: "peer" }, async ctx => {
      await ctx.sleep("due", 0);
      await ctx.sleep("again", 10);
      return "done";
    });
  `, { provider: () => release.promise });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const tick = clock(t);
  const worker = createTransitionWorker({ store: createSqliteTransitionStore(rt.storage), workflows: [Slow, Peer] });
  await worker.start("a", Slow.name, {});
  await worker.start("b", Peer.name, {});
  const errors: unknown[] = [], results: string[] = [];
  const scheduler = startTransitionScheduler({
    worker, pageSize: 1, concurrency: 2, intervalMs: 1000,
    onError(error) { errors.push(error); },
    onResult(wake, state) { results.push(wake.id + ":" + state.phase); },
  });
  try {
    await tick(1);
    await tick(1);
    assert.equal((await worker.inspect("a")).phase, "running");
    assert.deepEqual(results, ["b:sleeping"]);
    const due = (await worker.inspect("b")).alarmAtMs!;
    await tick(due - Date.now());
    assert.equal((await worker.inspect("b")).result, "done");
    assert.deepEqual(results, ["b:sleeping", "b:completed"]);
    release.resolve("slow");
    await scheduler.stop();
    assert.equal((await worker.inspect("a")).result, "slow");
    assert.deepEqual(errors, []);
  } finally { release.resolve("slow"); await scheduler.stop(); }
});

test("concurrent scans skip active tokens on wrap, count observers and drain them at shutdown", async t => {
  const tick = clock(t);
  const provider = Promise.withResolvers<void>(), observer = Promise.withResolvers<void>();
  const limits: number[] = [], calls: string[] = [], observed: string[] = [], errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    concurrency: 2, pageSize: 8, intervalMs: 1000,
    worker: {
      supportsPaging: true,
      async pollPage() { throw Error("unexpected serial delivery"); },
      async selectPage(limit = 16) {
        limits.push(limit);
        // A fresh scan can see a token already selected by the previous scan.
        const id = ["a", "a", "b", "c"][limits.length - 1];
        return { alarms: id ? [{ id, token: 1, atMs: 1000 }] : [], next: undefined };
      },
      async alarm({ id }) {
        calls.push(id);
        if (id === "a") await provider.promise;
        return { phase: "completed" as const, version: 2, count: 1, alarmAtMs: null };
      },
    },
    onError(error) { errors.push(error); },
    async onResult({ id }) {
      observed.push(id);
      if (id === "b") await observer.promise;
    },
  });
  try {
    await tick(1);
    for (let i = 0; i < 3; i++) {
      scheduler.notify({ alarmAtMs: Date.now() });
      await tick(1);
    }
    assert.deepEqual(limits, [2, 1, 1]);
    assert.deepEqual(calls, ["a", "b"]);
    assert.deepEqual(observed, ["b"]);
    provider.resolve();
    await tick(0);
    await tick(1);
    assert.deepEqual(calls, ["a", "b", "c"]);
    assert.deepEqual(observed, ["b", "a", "c"]);
    let closed = false;
    const closing = scheduler.stop().then(() => { closed = true; });
    await tick(2000);
    assert.equal(closed, false);
    observer.resolve();
    await closing;
    assert.deepEqual(limits, [2, 1, 1, 1]);
    assert.deepEqual(errors, []);
  } finally { provider.resolve(); observer.resolve(); await scheduler.stop(); }
});

test("a store exceeding the available slots cannot advance the cursor or start deliveries", async t => {
  const tick = clock(t);
  let reads = 0, calls = 0;
  const errors: unknown[] = [];
  const scheduler = startTransitionScheduler({
    concurrency: 1, intervalMs: 20,
    worker: {
      supportsPaging: true,
      async pollPage() { throw Error("unexpected serial delivery"); },
      async selectPage(limit, after) {
        assert.equal(limit, 1);
        assert.equal(after, undefined);
        reads++;
        return { alarms: ["a", "b"].map(id => ({ id, atMs: 1000, token: 1 })),
          next: { throughMs: Date.now(), cursor: "invalid" } };
      },
      async alarm() { calls++; throw Error("unexpected wake"); },
    },
    onError(error) { errors.push(error); },
  });
  try {
    await tick(1);
    await tick(19);
    assert.equal(reads, 1);
    await tick(1);
    assert.equal(reads, 2);
    assert.equal(calls, 0);
    assert.equal(errors.length, 2);
    for (const error of errors) assert.match(String(error), /page exceeds limit/);
  } finally { await scheduler.stop(); }
});

test("concurrent delivery requires a bounded limit and a worker with independent wake delivery", async t => {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const worker = createTransitionWorker({ store: createSqliteTransitionStore(rt.storage), workflows: [] });
  for (const concurrency of [0, -1, 1.5, NaN, Infinity, 1025]) {
    assert.throws(() => startTransitionScheduler({ worker, concurrency, onError: assert.fail }), RangeError);
  }
  const { supportsPaging, pollPage } = worker;
  assert.throws(() => startTransitionScheduler({
    worker: { supportsPaging, pollPage }, concurrency: 2, onError: assert.fail,
  }), TypeError);
});

test("a host recovers missing notifications and coalesces many hints at one deadline", async t => {
  const tick = clock(t);
  const scans: number[] = [];
  const options = {
    worker: { supportsPaging: true, async pollPage() { scans.push(Date.now()); return { outcomes: [], next: undefined }; } },
    intervalMs: 100, onError: assert.fail,
  };
  for (const intervalMs of [0, -1, NaN, 0.5, 0x8000_0000]) {
    assert.throws(() => startTransitionScheduler({ ...options, intervalMs }), RangeError);
  }
  for (const pageSize of [0, -1, 1.5, 1025]) {
    assert.throws(() => startTransitionScheduler({ ...options, pageSize }), RangeError);
  }
  const scheduler = startTransitionScheduler(options);
  try {
    assert.throws(() => scheduler.notify({ alarmAtMs: Infinity }), RangeError);
    await tick(1);
    await tick(100);
    for (let i = 0; i < 5000; i++) scheduler.notify({ alarmAtMs: 1120 });
    await tick(18);
    assert.deepEqual(scans, [1001, 1101]);
    await tick(1);
    await tick(99);
    assert.deepEqual(scans, [1001, 1101, 1120]);
    await tick(1);
    assert.deepEqual(scans, [1001, 1101, 1120, 1220]);
  } finally { await scheduler.stop(); }
});
