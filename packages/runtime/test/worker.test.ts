// SPDX-License-Identifier: MIT OR Apache-2.0
// One contract for both stores (ADR-0031). PostgreSQL runs when PREMIER_TEST_POSTGRES_URL is set.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { captureImage, checksum, compress, decompress, diff, openImage, restore } from "../src/cell-image.ts";
import type { CellStore } from "../src/cell-store.ts";
import type { CompiledWorkflow } from "../src/index.ts";
import { FileStorage } from "../src/node-sqlite.ts";
import { postgresSchema, postgresStore, type PostgresPool } from "../src/postgres.ts";
import { ensureRuntimeSchema, MIGRATIONS, SCHEMA_VERSION } from "../src/schema.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { createWorker, type PremierWorker, type WorkerOptions } from "../src/worker.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { onSteadyClock, openPostgres, openSqlite, postgresUrl, tap, until, type Database } from "./worker-kit.ts";

interface Call { name: string; key: string; attempt: number; signal: AbortSignal }

const calls: Call[] = [];
const named = (name: string) => calls.filter(c => c.name === name);
/** What a provider does, by call name. Unlisted calls answer their own name at once. */
const providers = new Map<string, (call: Call) => unknown>();
const call = async (name: string, ctx: { idempotencyKey: string; attempt: number; signal: AbortSignal }) => {
  const entry = { name, key: ctx.idempotencyKey, attempt: ctx.attempt, signal: ctx.signal };
  calls.push(entry);
  return providers.has(name) ? await providers.get(name)!(entry) : name;
};

const { approval, language, saga, retrying, counter, early, steps, gated, due, beside, loser, grow } = await load(`
  export const approval = premier.durable({ name: "approval" }, async (ctx, order: { id: string }) => {
    const requestedAt = await ctx.now();
    const decision = await ctx.waitEvent<{ approved: boolean }>("review", "manager-approval", { timeout: "7d" });
    return { orderId: order.id, requestedAt, approved: decision.approved };
  });
  export const language = premier.durable({ name: "language" }, async (ctx, tag: string) => {
    let caught = "";
    try {
      await ctx.step("fails", (s) => call(tag + ":fails", s));
    } catch (error) {
      caught = (error as Error).message;
    } finally {
      await ctx.step("finally", (s) => call(tag + ":finally", s));
    }
    const mapped = await ctx.map([1, 2, 3, 4, 5], (n) => ctx.step("item-" + n, (s) => call(tag + ":item" + n, s)), { concurrency: 2 });
    const fast = await ctx.race([ctx.step("slow", (s) => call(tag + ":slow", s)), ctx.sleep("cutoff", 60)]);
    return { caught, mapped, fast: fast ?? "cutoff" };
  });
  export const saga = premier.durable({ name: "saga" }, async (ctx, tag: string) => {
    await ctx.step("flight", { run: (s) => call(tag + ":flight", s), compensate: (_r, c) => call(tag + ":undo-flight", c) });
    await ctx.step("hotel", { run: (s) => call(tag + ":hotel", s), compensate: (_r, c) => call(tag + ":undo-hotel", c) });
    await ctx.step("charge", (s) => call(tag + ":charge", s));
    return "booked";
  });
  export const retrying = premier.durable({ name: "retrying" }, async (ctx, tag: string) => {
    return await ctx.step("flaky", { run: (s) => call(tag + ":flaky", s), retry: { maxAttempts: 4, backoffMs: 40 } });
  });
  export const counter = premier.durable({ name: "counter" }, async (ctx, state: { tag: string; n: number }) => {
    await ctx.step("tick", (s) => call(state.tag + ":tick", s));
    if (state.n < 3) await ctx.continueAsNew({ tag: state.tag, n: state.n + 1 });
    return state.n;
  });
  export const early = premier.durable({ name: "early" }, async (ctx, tag: string) => {
    await ctx.step("first", (s) => call(tag + ":first", s));
    const a = await ctx.waitEvent<unknown>("a", "value");
    const b = await ctx.waitEvent<unknown>("b", "value", { timeout: "1h" });
    return [a, b];
  });
  export const steps = premier.durable({ name: "steps" }, async (ctx, tag: string) => {
    const one = await ctx.step("one", (s) => call(tag + ":one", s));
    const two = await ctx.step("two", (s) => call(tag + ":two", s));
    return [one, two];
  });
  export const gated = premier.durable({ name: "gated" }, async (ctx, tag: string) => {
    await ctx.waitEvent("go", "go");
    return await ctx.step("one", (s) => call(tag + ":one", s));
  });
  export const due = premier.durable({ name: "due" }, async (ctx, tag: string) => {
    await ctx.sleep("night", "1h");
    await ctx.step("one", (s) => call(tag + ":one", s));
    await ctx.step("two", (s) => call(tag + ":two", s));
    return tag;
  });
  export const beside = premier.durable({ name: "beside" }, async (ctx, tag: string) => {
    return await ctx.all([
      ctx.step("long", { idempotent: true, run: (s) => call(tag + ":long", s) }),
      ctx.step("quick", { run: (s) => call(tag + ":quick", s), retry: { maxAttempts: 2, backoffMs: 150 } }),
    ]);
  });
  export const loser = premier.durable({ name: "loser" }, async (ctx, tag: string) => {
    await ctx.race([
      ctx.step("hold", { run: (s) => call(tag + ":hold", s), compensate: (_r, c) => call(tag + ":release", c), compensateOnAmbiguousTimeout: true }),
      ctx.sleep("cutoff", 50),
    ]);
    return "moved on";
  });
  export const grow = premier.durable({ name: "grow" }, async (ctx, tag: string) => {
    await ctx.step("big", (s) => call(tag + ":big", s));
    const kept: unknown[] = [];
    for (let i = 0; i < 30; i++) kept.push(await ctx.step("chunk-" + i, (s) => call(tag + ":chunk", s)));
    await ctx.waitEvent("go", "go");
    return kept.length;
  });
`, { call });
const all = [approval, language, saga, retrying, counter, early, steps, gated, due, beside, loser, grow];

let tags = 0;
const tag = () => `t${++tags}`;

function suite(open: (t: TestContext) => Promise<Database>) {
  const fixture = async (t: TestContext) => {
    const db = await open(t), workers: PremierWorker[] = [], errors: { error: Error & { code?: string }; id?: string }[] = [];
    t.after(() => Promise.all(workers.map(w => w.close({ drainMs: 0 }))));
    return {
      db, errors,
      worker(options: Partial<WorkerOptions> & { wrap?: (store: CellStore) => CellStore } = {}) {
        const { wrap = (s: CellStore) => s, ...rest } = options;
        const w = createWorker({
          workflows: all, pollMs: 40, onError: (error, id) => { errors.push({ error: error as Error, id }); }, ...rest, store: wrap(db.store()),
        });
        workers.push(w);
        return w;
      },
    };
  };

  test("the README approval resumes on another worker, and times out after seven days", async t => {
    const { worker, errors } = await fixture(t);
    let now = 1_800_000_000_000;
    const clock = { now: () => now }, a = worker({ clock }), b = worker({ clock });
    assert.deepEqual(await a.start(approval, { id: "ord_42" }, { id: "yes" }), { id: "yes", created: true });
    await a.start(approval, { id: "ord_43" }, { id: "late" });
    const parked = await b.get("yes");
    assert.deepEqual([parked?.status, parked?.workflow, parked?.wakeAt], ["RUNNING", "approval", now + 7 * 86_400_000]);

    now += 2 * 86_400_000;
    assert.equal(await b.deliverEvent("yes", "manager-approval", { approved: true }), true);
    assert.deepEqual(await a.result("yes", { timeoutMs: 5000 }), { orderId: "ord_42", requestedAt: 1_800_000_000_000, approved: true });
    assert.equal(await a.deliverEvent("yes", "manager-approval", { approved: false }), false);

    now += 6 * 86_400_000;
    b.run();
    await assert.rejects(a.result("late", { timeoutMs: 5000 }), { code: "PREMIER_E_WAIT_TIMEOUT" });
    assert.equal((await a.get("late"))?.error?.code, "PREMIER_E_WAIT_TIMEOUT");
    assert.deepEqual(errors, []);
  });

  test("try/catch/finally, map and race run the whole language", async t => {
    const { worker, errors } = await fixture(t), w = worker(), x = tag();
    providers.set(x + ":fails", () => { throw new Error("card declined"); });
    providers.set(x + ":slow", c => delay(5000, "late", { signal: c.signal }));
    await w.start(language, x, { id: x });
    const result = await w.result(x, { timeoutMs: 5000 }) as Record<string, unknown>;
    assert.match(String(result.caught), /card declined/);
    assert.deepEqual(result.mapped, [1, 2, 3, 4, 5].map(n => `${x}:item${n}`));
    assert.equal(result.fast, "cutoff");
    assert.equal(named(x + ":slow")[0].signal.aborted, true);
    assert.equal(named(x + ":finally").length, 1);
    assert.deepEqual(errors, []);
  });

  test("a failed saga undoes newest first, and get() shows the provider's message", async t => {
    const { worker } = await fixture(t), w = worker(), x = tag();
    providers.set(x + ":charge", () => { throw new Error("insufficient funds for card 4242"); });
    await w.start(saga, x, { id: x });
    await assert.rejects(w.result(x, { timeoutMs: 5000 }), /insufficient funds for card 4242/);
    const run = await w.get(x);
    assert.equal(run?.status, "FAILED");
    assert.match(run!.error!.message, /insufficient funds for card 4242/);
    assert.deepEqual(calls.filter(c => c.name.startsWith(x + ":undo")).map(c => c.name), [x + ":undo-hotel", x + ":undo-flight"]);
  });

  test("a retry keeps its key, counts attempts and waits out its backoff", async t => {
    const { worker } = await fixture(t), w = worker(), x = tag();
    providers.set(x + ":flaky", c => { if (c.attempt < 4) throw new Error("try again"); return "ok"; });
    await w.start(retrying, x, { id: x });
    assert.equal(await w.result(x, { timeoutMs: 10_000 }), "ok");
    const tries = named(x + ":flaky");
    assert.deepEqual(tries.map(c => c.attempt), [1, 2, 3, 4]);
    assert.equal(new Set(tries.map(c => c.key)).size, 1);
  });

  test("continueAsNew keeps the ID and starts fresh steps", async t => {
    const { worker, errors } = await fixture(t), w = worker(), x = tag();
    await w.start(counter, { tag: x, n: 1 }, { id: x });
    assert.equal(await w.result(x, { timeoutMs: 5000 }), 3);
    assert.equal(new Set(named(x + ":tick").map(c => c.key)).size, 3);
    assert.deepEqual(errors, []);
  });

  test("events that come early are kept, and a repeated eventId counts once", async t => {
    const { worker } = await fixture(t), a = worker(), b = worker(), x = tag();
    const gate = Promise.withResolvers<string>();
    providers.set(x + ":first", () => gate.promise);
    await a.start(early, x, { id: x });
    await until(() => named(x + ":first").length, "the first step");
    for (const w of [a, b, b, a]) assert.equal(await w.deliverEvent(x, "value", "one", { eventId: "only-once" }), true);
    assert.equal(await b.deliverEvent(x, "value", "two", { eventId: "another" }), true);
    gate.resolve("go");
    assert.deepEqual(await a.result(x, { timeoutMs: 5000 }), ["one", "two"]);
    await assert.rejects(a.deliverEvent("nobody", "value", 1), { code: "PREMIER_E_EXECUTION_NOT_FOUND" });
    await assert.rejects(a.deliverEvent(x, "", 1), { code: "PREMIER_E_INVALID_EVENT" });
  });

  test("cancelling from another process aborts the running step and undoes the finished ones", async t => {
    const { worker, errors } = await fixture(t), a = worker(), b = worker(), x = tag();
    providers.set(x + ":charge", c => delay(60_000, undefined, { signal: c.signal }));
    await a.start(saga, x, { id: x });
    await until(() => named(x + ":charge").length, "the charge");
    const asked = performance.now();
    assert.equal(await b.cancel(x), true);
    await assert.rejects(b.result(x, { timeoutMs: 5000 }), { code: "PREMIER_E_EXECUTION_CANCELLED" });
    assert.ok(performance.now() - asked < 2000);
    assert.equal(named(x + ":undo-flight").length, 1);
    assert.equal(await b.cancel(x), false);
    assert.deepEqual(errors, []);
  });

  test("a step far longer than the lease runs once while several workers look for work", { timeout: 60_000 }, async t => {
    const { db, worker } = await fixture(t);
    await onSteadyClock(t, db, async () => {
      const x = tag(), errors: unknown[] = [];
      const [a, ...others] = Array.from({ length: 3 }, () => worker({ leaseMs: 1000, onError: e => { errors.push(e); } }));
      providers.set(x + ":one", () => delay(3500, "done"));
      for (const w of [a, ...others]) w.run();
      await a.start(steps, x, { id: x });
      const result = await others[0].result(x, { timeoutMs: 20_000 });
      return () => {
        assert.deepEqual(result, ["done", x + ":two"]);
        assert.equal(named(x + ":one").length, 1);
        assert.equal(named(x + ":one")[0].signal.aborted, false);
        assert.deepEqual(errors, []);
      };
    });
  });

  test("a worker cut off from the store stops in time and its late result is ignored", { timeout: 60_000 }, async t => {
    const { db, worker, errors } = await fixture(t);
    await onSteadyClock(t, db, async () => {
      const x = tag();
      let cut = false, finish!: (value: string) => void, takenOver = Infinity, aborted = Infinity;
      const hang = <A extends unknown[], R>(next: (...args: A) => Promise<R>) => (...args: A): Promise<R> => cut ? new Promise<R>(() => {}) : next(...args);
      const paused = worker({ leaseMs: 1000, wrap: s => tap(s, { write: hang, renew: hang, mail: hang, abandon: hang }) }), other = worker({ leaseMs: 1000 });
      providers.set(x + ":one", () => named(x + ":one").length === 1 ? new Promise(r => { finish = r; }) : (takenOver = performance.now(), "second owner"));
      await paused.start(steps, x, { id: x });
      await until(() => named(x + ":one").length, "the first call");
      named(x + ":one")[0].signal.addEventListener("abort", () => { aborted = performance.now(); });
      cut = true;
      other.run();
      const result = await other.result(x, { timeoutMs: 10_000 });
      finish("first owner");
      await delay(50);
      const [first, second] = named(x + ":one"), after = await other.result(x), detail = (await other.inspect(x))?.detail;
      return () => {
        assert.ok(aborted < takenOver, "the old owner must stop before the new one starts");
        assert.deepEqual(result, ["second owner", x + ":two"]);
        assert.deepEqual(after, result);
        assert.equal(first.key, second.key);
        assert.equal(named(x + ":one").length, 2);
        assert.equal(named(x + ":two").length, 1);
        // ctx.attempt counts attempts that failed. An interrupted one is counted in `runs`.
        assert.equal(detail?.steps.find(s => s.idempotency_key === first.key)?.runs, 2);
        assert.ok(errors.some(e => e.id === x && e.error.code === "PREMIER_E_LEASE_LOST"));
      };
    });
  });

  test("nothing reaches the provider while the write before it fails", async t => {
    const { worker, errors } = await fixture(t), x = tag();
    let failures = 0;
    const a = worker({ wrap: s => tap(s, { write: next => async w => { if (failures-- > 0) throw new Error("connection reset"); return next(w); } }) });
    await a.start(gated, x, { id: x });
    failures = 1;
    // The warm image is discarded, and the same event goes through the store instead.
    assert.equal(await a.deliverEvent(x, "go", undefined, { eventId: "n1" }), true);
    assert.equal(await a.result(x, { timeoutMs: 5000 }), x + ":one");
    assert.equal(errors.filter(e => /connection reset/.test(e.error.message)).length, 1);
    assert.equal(named(x + ":one").length, 1);

    const y = tag();
    await a.start(gated, y, { id: y });
    failures = Infinity;
    await assert.rejects(a.deliverEvent(y, "go", undefined, { eventId: "n1" }), /connection reset/);
    await delay(50);
    assert.equal(named(y + ":one").length, 0);
    failures = 0;
    a.run();
    await a.deliverEvent(y, "go", undefined, { eventId: "n1" });
    assert.equal(await a.result(y, { timeoutMs: 10_000 }), y + ":one");
    assert.equal(named(y + ":one").length, 1);
  });

  test("when the write after a provider call fails, the step runs again only if it has to, under the same key", async t => {
    const { worker } = await fixture(t), x = tag();
    // Applied but never acknowledged on one run, lost before it was applied on the other.
    for (const applied of [true, false]) {
      const id = `${x}-${applied}`;
      let writes = 0;
      const w = worker({ wrap: s => tap(s, { write: next => async write => {
        if (write.id !== id || ++writes !== 1) return next(write);
        if (applied) await next(write);
        throw new Error("connection reset");
      } }) });
      w.run();
      await w.start(steps, id, { id });
      assert.deepEqual(await w.result(id, { timeoutMs: 10_000 }), [id + ":one", id + ":two"]);
      const one = named(id + ":one"), two = named(id + ":two");
      assert.equal(new Set(one.map(c => c.key)).size, 1);
      assert.equal(one.length, applied ? 1 : 2);
      assert.equal(two.length, 1);
    }
  });

  test("a release never misses an event sent at the same moment", { timeout: 60_000 }, async t => {
    // No poll can hide a miss: the first one comes after the assertions would have timed out.
    const { worker, errors } = await fixture(t), x = tag(), b = worker({ pollMs: 60_000 });
    for (const before of [true, false]) {
      const id = `${x}-${before}`;
      let raced = false;
      const a = worker({ pollMs: 60_000, wrap: s => tap(s, { write: next => async w => {
        if (!w.release || raced) return next(w);
        raced = true;
        // Before: a has decided to release, and the event commits first. After: the event meets a free cell.
        if (before) assert.equal(await b.deliverEvent(id, "value", 1), true);
        const result = await next(w);
        if (!before) assert.equal(await b.deliverEvent(id, "value", 1), true);
        return result;
      } }) });
      await a.start(early, id, { id });
      await until(() => raced, "the release");
      await b.deliverEvent(id, "value", 2);
      assert.deepEqual(await b.result(id, { timeoutMs: 4000 }), [1, 2]);
      assert.equal(named(id + ":first").length, 1);
    }

    const a = worker({ pollMs: 60_000 }), ids = Array.from({ length: 60 }, (_, i) => `${x}-${i}`);
    await Promise.all(ids.map(async id => {
      providers.set(id + ":first", () => delay(Math.random() * 8));
      await a.start(early, id, { id });
      await delay(Math.random() * 12);
      await b.deliverEvent(id, "value", "a");
      await delay(Math.random() * 4);
      await b.deliverEvent(id, "value", "b");
    }));
    for (const id of ids) assert.deepEqual(await a.result(id, { timeoutMs: 4000 }), ["a", "b"]);
    for (const id of ids) assert.equal(named(id + ":first").length, 1);
    assert.deepEqual(errors, []);
  });

  test("many concurrent starts of one ID create one execution", async t => {
    const { worker } = await fixture(t), x = tag(), workers = [worker(), worker(), worker()];
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => workers[i % 3].start(steps, x, { id: x })));
    assert.equal(results.filter(r => r.created).length, 1);
    assert.deepEqual(await workers[0].result(x, { timeoutMs: 5000 }), [x + ":one", x + ":two"]);
    assert.equal(named(x + ":one").length, 1);
    await assert.rejects(workers[1].start(saga, x, { id: x }), { code: "PREMIER_E_EXECUTION_EXISTS" });
    await assert.rejects(workers[1].start(steps, x, { id: "../x" }), { code: "PREMIER_E_INVALID_EXECUTION_ID" });
  });

  test("two workers drain 200 due executions and call every step once", { timeout: 60_000 }, async t => {
    const { worker, errors } = await fixture(t), x = tag();
    let now = Date.now();
    const clock = { now: () => now }, a = worker({ clock, concurrency: 16 }), b = worker({ clock, concurrency: 16 });
    const ids = Array.from({ length: 200 }, (_, i) => `${x}-${i}`);
    const starter = worker({ clock, concurrency: 200 });
    await Promise.all(ids.map(id => starter.start(due, id, { id })));
    now += 3_600_000;
    a.run();
    b.run();
    for (const id of ids) assert.equal(await b.result(id, { timeoutMs: 30_000 }), id);
    for (const id of ids) for (const step of ["one", "two"]) assert.equal(named(`${id}:${step}`).length, 1, `${id}:${step}`);
    assert.deepEqual(errors, []);
  });

  test("more starts than slots all finish, and waiting executions take no slot", async t => {
    const { worker } = await fixture(t), w = worker({ concurrency: 2 }), x = tag();
    let open = 0, most = 0;
    const ids = Array.from({ length: 12 }, (_, i) => `${x}-${i}`);
    for (const id of ids) providers.set(id + ":one", async () => { most = Math.max(most, ++open); await delay(10); open--; });
    w.run();
    for (let i = 0; i < 5; i++) await w.start(approval, { id: "o" }, { id: `${x}-wait-${i}` });
    await Promise.all(ids.map(id => w.start(steps, id, { id })));
    for (const id of ids) await w.result(id, { timeoutMs: 10_000 });
    assert.ok(most <= 2, `${most} ran at once`);
  });

  test("an execution finishes on the build it started on", async t => {
    const { worker, errors } = await fixture(t), x = tag();
    const source = (extra: string) => `export const Order = premier.durable({ name: "order" }, async (ctx, tag: string) => {
      await ctx.waitEvent("go", "go");${extra}
      return await ctx.step("total", (s) => call(tag, s));
    });`;
    const { Order: v1 } = await load(source(""), { call }), { Order: v2 } = await load(source(`await ctx.sleep("pause", 5);`), { call });
    const old = worker({ workflows: [v1] });
    await old.start(v1, x, { id: x });
    await old.close();

    // A worker without the old build leaves the execution alone instead of failing it.
    const fresh = worker({ workflows: [v2] });
    fresh.run();
    assert.equal(await fresh.deliverEvent(x, "go"), true);
    await delay(150);
    assert.equal((await fresh.get(x))?.status, "RUNNING");

    const upgraded = worker({ workflows: [v2], retainedWorkflows: [v1] });
    upgraded.run();
    assert.equal(await upgraded.result(x, { timeoutMs: 5000 }), x);
    const y = tag();
    await upgraded.start(v2, y, { id: y });
    await upgraded.deliverEvent(y, "go");
    assert.equal(await upgraded.result(y, { timeoutMs: 5000 }), y);
    assert.deepEqual(errors, []);
  });

  test("an image from an older engine and template opens, migrates and finishes", async t => {
    const { db, worker, errors } = await fixture(t), x = tag(), store = db.store(), a = worker(), b = worker();
    await a.start(gated, x, { id: x });
    // Rebuild the parked execution as an engine three schema versions back would have stored it, on another page size.
    const old = new DatabaseSync(":memory:"), stored = (await store.load(x))!;
    old.exec("PRAGMA page_size = 4096");
    const storage = new FileStorage(old, false);
    ensureRuntimeSchema(storage, MIGRATIONS.slice(0, -3));
    const template = captureImage(storage), current = openImage(restore(decompress((await store.getTemplate(stored.template))!), stored)!).db;
    for (const { name } of old.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '\\_premier%' ESCAPE '\\'").all()) {
      const columns = old.prepare(`PRAGMA table_info("${name}")`).all().map(c => `"${c.name}"`).join(", ");
      for (const row of current.prepare(`SELECT ${columns} FROM "${name}"`).all()) {
        const values = Object.values(row) as SQLInputValue[];
        old.prepare(`INSERT OR IGNORE INTO "${name}" (${columns}) VALUES (${values.map(() => "?").join(", ")})`).run(...values);
      }
    }
    const image = captureImage(storage);
    await store.putTemplate("old", compress(template));
    await db.sql("UPDATE cells SET template = 'old', base = $1, checksum = $2, engine = $3, epoch = epoch + 1 WHERE id = $4 RETURNING id",
      diff(template, image), checksum(image), SCHEMA_VERSION - 3, x);
    assert.equal(await a.deliverEvent(x, "go"), true);
    assert.equal(await b.result(x, { timeoutMs: 5000 }), x + ":one");
    assert.deepEqual((await db.sql("SELECT template, engine FROM cells WHERE id = $1", x)).map(r => [r.template, r.engine]), [["old", SCHEMA_VERSION]]);

    // The other way round: an older worker leaves a newer image alone, and keeps its events.
    await a.start(gated, x, { id: x + "-new" });
    await db.sql("UPDATE cells SET engine = $1, epoch = epoch + 1 WHERE id = $2 RETURNING id", SCHEMA_VERSION + 1, x + "-new");
    assert.equal(await b.deliverEvent(x + "-new", "go"), true);
    assert.equal((await b.get(x + "-new"))?.status, "RUNNING");
    assert.deepEqual(errors, []);
  });

  test("a large execution moves to the log, folds it, and loads from both", async t => {
    const { db, worker } = await fixture(t), a = worker(), b = worker(), x = tag();
    const logs: number[] = [], bytes: number[] = [];
    providers.set(x + ":big", () => Array.from({ length: 900 }, () => crypto.randomUUID()).join(""));
    providers.set(x + ":chunk", async () => {
      const [row] = await db.sql("SELECT (SELECT count(*) FROM cell_log WHERE cell_id = $1) AS n, length(base) AS bytes FROM cells WHERE id = $2", x, x);
      logs.push(Number(row.n));
      bytes.push(Number(row.bytes));
      return crypto.randomUUID();
    });
    await a.start(grow, x, { id: x });
    await until(() => named(x + ":chunk").length === 30, "the steps");
    assert.ok(logs.some(n => n > 1), `log lengths ${logs}`);
    assert.ok(logs.some((n, i) => i > 0 && n < logs[i - 1]), `folded: ${logs}`);
    assert.ok(Math.max(...bytes) > 16_384);
    assert.equal(await b.deliverEvent(x, "go"), true);
    assert.equal(await b.result(x, { timeoutMs: 5000 }), 30);
    assert.equal((await b.inspect(x))?.detail.steps.length, 31);
  });

  test("a timer beside a long branch fires while the branch is still running", async t => {
    const { worker, errors } = await fixture(t), w = worker(), x = tag();
    let quickDone = 0, longDone = 0;
    providers.set(x + ":long", async () => { await delay(1500); longDone = performance.now(); return "long"; });
    providers.set(x + ":quick", () => {
      if (named(x + ":quick").length === 1) throw new Error("once more");
      quickDone = performance.now();
      return "quick";
    });
    await w.start(beside, x, { id: x });
    assert.deepEqual(await w.result(x, { timeoutMs: 10_000 }), ["long", "quick"]);
    assert.ok(longDone - quickDone > 700, `the timer waited for the branch: ${longDone - quickDone}`);
    assert.equal(named(x + ":long").length, 1);
    assert.deepEqual(errors, []);
  });

  test("a losing branch that commits after the run has ended is undone once", async t => {
    const { worker, errors } = await fixture(t), a = worker(), b = worker(), x = tag();
    b.run();
    providers.set(x + ":hold", () => delay(600, "held")); // ignores its signal
    await a.start(loser, x, { id: x });
    assert.equal(await b.result(x, { timeoutMs: 5000 }), "moved on");
    await until(() => named(x + ":release").length, "the undo");
    await delay(150);
    assert.equal(named(x + ":hold").length, 1);
    assert.equal(named(x + ":release").length, 1);
    assert.deepEqual(errors, []);
  });

  test("an image kept warm while another worker moved on is never acted upon", async t => {
    const { worker, errors } = await fixture(t), a = worker(), b = worker(), x = tag();
    await a.start(early, x, { id: x });
    await until(() => named(x + ":first").length, "the first step");
    await delay(50);
    assert.equal(await b.deliverEvent(x, "value", 1), true);
    assert.equal(await a.deliverEvent(x, "value", 2), true);
    assert.deepEqual(await b.result(x, { timeoutMs: 5000 }), [1, 2]);
    assert.deepEqual(errors, []);
  });

  test("a corrupt image backs off, is reported and does not hold up others", async t => {
    const { db, worker, errors } = await fixture(t), x = tag(), a = worker();
    await a.start(due, x, { id: x });
    await a.start(due, x + "-ok", { id: x + "-ok" });
    await a.close();
    await db.sql("UPDATE cells SET checksum = checksum + 1 WHERE id = $1 RETURNING id", x);
    const now = Date.now() + 3_600_000, b = worker({ clock: { now: () => now }, concurrency: 1 });
    b.run();
    assert.equal(await b.result(x + "-ok", { timeoutMs: 5000 }), x + "-ok");
    await delay(200);
    const reports = errors.filter(e => e.id === x);
    assert.equal(reports.length, 1, "one attempt, then a pause");
    assert.equal(reports[0].error.code, "PREMIER_E_IMAGE_CORRUPT");
    assert.ok((await b.get(x))!.wakeAt! > now);
    await assert.rejects(b.inspect(x), { code: "PREMIER_E_IMAGE_CORRUPT" });
  });

  test("work that needs a build nobody has is reported", async t => {
    const { worker, errors } = await fixture(t), x = tag(), a = worker();
    await a.start(due, x, { id: x });
    const later = Date.now() + 2 * 3_600_000, b = worker({ workflows: [approval], clock: { now: () => later } });
    b.run();
    await until(() => errors.length, "the report");
    assert.equal(errors[0].error.code, "PREMIER_E_BUILD_MISSING");
    assert.match(errors[0].error.message, /"due@/);
  });

  test("list filters, pages and orders by start time", async t => {
    const { worker } = await fixture(t), w = worker(), x = tag();
    for (let i = 0; i < 5; i++) await w.start(steps, `${x}-${i}`, { id: `${x}-s${i}` });
    for (let i = 0; i < 5; i++) await w.result(`${x}-s${i}`, { timeoutMs: 5000 });
    await delay(5);
    for (let i = 0; i < 4; i++) await w.start(approval, { id: "o" }, { id: `${x}-a${i}` });
    assert.equal((await w.list({ status: "COMPLETED" })).runs.length, 5);
    assert.equal((await w.list({ workflow: "approval", status: "RUNNING" })).runs.length, 4);
    assert.equal((await w.list({ workflow: "x' OR '1'='1" })).runs.length, 0);
    const seen: string[] = [];
    let cursor: string | undefined, pages = 0;
    do {
      const page = await w.list({ limit: 4, cursor });
      seen.push(...page.runs.map(r => r.id));
      cursor = page.cursor;
      pages++;
    } while (cursor);
    assert.equal(pages, 3);
    assert.equal(new Set(seen).size, 9);
    assert.ok(seen.slice(0, 4).every(id => id.startsWith(x + "-a")), String(seen));
    await assert.rejects(w.list({ cursor: "nonsense" }), { code: "PREMIER_E_INVALID_CURSOR" });
  });

  test("close() waits for running steps, then hands back what is left", async t => {
    const { worker } = await fixture(t), a = worker(), b = worker(), x = tag(), y = tag();
    providers.set(x + ":one", () => delay(150, "drained"));
    await a.start(steps, x, { id: x });
    await a.close();
    assert.equal((await b.get(x))?.status, "COMPLETED");
    await assert.rejects(a.start(steps, x), { code: "PREMIER_E_WORKER_CLOSED" });

    const c = worker();
    providers.set(y + ":one", s => named(y + ":one").length === 1 ? delay(60_000, undefined, { signal: s.signal }) : "again");
    await c.start(steps, y, { id: y });
    await until(() => named(y + ":one").length, "the step");
    await c.close({ drainMs: 50 });
    assert.equal(named(y + ":one")[0].signal.aborted, true);
    b.run();
    assert.deepEqual(await b.result(y, { timeoutMs: 5000 }), ["again", y + ":two"]);
  });
}

describe("worker on SQLite", () => suite(openSqlite));

describe("worker on PostgreSQL", { skip: postgresUrl ? false : "set PREMIER_TEST_POSTGRES_URL to run" }, () => {
  suite(openPostgres);

  test("an uncontended operation costs as few statements as the contract says", async t => {
    const db = await openPostgres(t), [a, b] = [0, 1].map(() => createWorker({ store: db.store(), workflows: all }));
    t.after(() => Promise.all([a.close(), b.close()]));
    for (const w of [a, b]) await w.result((await w.start(steps, "warm-up")).id);
    const cost = async (run: () => Promise<unknown>) => {
      await delay(50);
      const from = db.statements.length;
      await run();
      await delay(100);
      return db.statements.length - from;
    };
    assert.equal(await cost(() => a.start(gated, "warm", { id: "warm" })), 1, "a start that parks at once");
    assert.equal(await cost(() => a.start(gated, "cold", { id: "cold" })), 1);
    assert.equal(await cost(() => a.deliverEvent("warm", "go")), 2, "claim with the intent, then finish");
    assert.equal(await cost(() => b.deliverEvent("cold", "go")), 3, "claim and load, intent, finish");
    assert.equal(await cost(() => a.start(steps, "s", { id: "s" })), 3, "one intent or result per statement, two steps");
    assert.deepEqual([await a.result("warm"), await a.result("cold")], ["warm:one", "cold:one"]);
  });

  test("a claim that waited for the previous owner's last append reads it", async t => {
    const db = await openPostgres(t), x = tag(), errors: unknown[] = [], onError = (e: unknown) => { errors.push(e); };
    const b = createWorker({ store: db.store(), workflows: [grow], onError });
    let delivered: Promise<boolean> | undefined;
    // Hold the releasing append in an open transaction until b's claim is waiting for the row.
    const slow: PostgresPool = { query: async (text, values) => {
      if (!/cell_log \(cell_id/.test(text) || !/THEN NULL ELSE/.test(text) || delivered) return db.pool.query(text, values);
      const client = await (db.pool as unknown as { connect(): Promise<PostgresPool & { release(): void }> }).connect();
      try {
        await client.query("BEGIN");
        const result = await client.query(text, values);
        delivered = b.deliverEvent(x, "go");
        await delay(100);
        await client.query("COMMIT");
        return result;
      } finally { client.release(); }
    } };
    const a = createWorker({ store: postgresStore(slow, { schema: db.target }), workflows: [grow], onError });
    t.after(() => Promise.all([a.close(), b.close()]));
    providers.set(x + ":big", () => Array.from({ length: 900 }, () => crypto.randomUUID()).join(""));
    await a.start(grow, x, { id: x });
    await until(() => delivered, "the releasing append");
    assert.equal(await delivered, true);
    assert.equal(db.statements.filter(s => /^SELECT id, epoch.*cell_log/s.test(s)).length, 1, "the claim saw a stale log and read it again");
    assert.equal(await b.result(x, { timeoutMs: 5000 }), 30);
    assert.deepEqual(errors, []);
  });

  test("processes that start together create the schema once", async t => {
    const { pool, target: schema } = await openPostgres(t);
    await Promise.all(Array.from({ length: 8 }, (_, i) => postgresStore(pool, { schema }).get(String(i))));
    await assert.rejects(postgresStore(pool, { schema: schema + "_none", createSchema: false }).get("x"), /does not exist/);
    for (const bad of ["", "Premier", `x"; DROP TABLE cells; --`, "1a", "a".repeat(64)]) {
      assert.throws(() => postgresStore(pool, { schema: bad }), TypeError);
      assert.throws(() => postgresSchema(bad), TypeError);
    }
  });
});

/** Checked by tsc: a workflow's own types reach start(), from its source and from its compiled module. */
export function types(w: PremierWorker,
  source: { readonly $kind: "premier.durable"; readonly config: object; readonly handler: (ctx: object, input: { id: string }) => Promise<number> },
  built: CompiledWorkflow & { readonly $io: { readonly input: number; readonly output: string } | undefined }): void {
  void w.start(source, { id: "a" });
  void w.start(built, 1);
  // @ts-expect-error the input must match the source
  void w.start(source, 1);
  // @ts-expect-error the input must match the compiled module
  void w.start(built, "x");
}

describe("registration", () => {
  const store = sqliteStore(":memory:");
  const register = (workflows: unknown[]) => () => createWorker({ store, workflows: workflows as CompiledWorkflow[] });

  test("refuses what cannot mean what the author expects", async () => {
    const { mutates, branches, searches, helper, eu, undo, lookalike } = await load(`
      export const mutates = premier.durable({ name: "mutates" }, async (ctx, n: number) => { await ctx.mutate("stock", (db) => { db.run("SELECT 1"); }); return n; });
      export const branches = premier.durable({ name: "branches" }, async (c, n: number) => c.all([c.step("a", () => n), c.mutate("stock", (db) => { db.run("SELECT 1"); })]));
      export const searches = premier.durable({ name: "searches" }, async (ctx, q: string) => ctx.search("find", { index: "docs", query: q, limit: 3 }));
      const inner = premier.durable.fn("inner", async (ctx, n: number) => { await ctx.mutate("deep", (db) => { db.run("SELECT 1"); }); return n; });
      export const helper = premier.durable({ name: "helper" }, async (ctx, n: number) => await inner(ctx, n));
      export const eu = premier.durable({ name: "eu", jurisdiction: "eu" }, async (ctx, n: number) => ctx.step("a", () => n));
      export const undo = premier.durable({ name: "undo" }, async (ctx, n: number) => { ctx.onRollback("release"); return await ctx.step("a", () => n); });
      export const lookalike = premier.durable({ name: "lookalike" }, async (ctx, n: number) => ctx.step("a", () => index.search("query") + n));
    `, { index: { search: () => 1 } });
    const refused = (wf: unknown, pattern: RegExp) => assert.throws(register([wf]), (e: Error & { code?: string }) => {
      assert.equal(e.code, "PREMIER_E_UNSUPPORTED_WORKFLOW");
      assert.match(e.message, pattern);
      return true;
    });
    refused(mutates, /"mutates" uses ctx\.mutate\("stock"\)/);
    refused(branches, /"branches" uses ctx\.mutate\("stock"\)/);
    refused(searches, /"searches" uses ctx\.search/);
    refused(helper, /"helper" uses ctx\.mutate\("deep"\)/);
    refused(eu, /"eu" requires jurisdiction "eu"/);
    refused(undo, /"undo" calls ctx\.onRollback\("release"\) without a function/);
    refused({ $kind: "premier.schedule", config: { name: "nightly" } }, /premier\.schedule/);
    refused(undefined, /received undefined/);
    assert.throws(register([{ $kind: "premier.durable", config: { name: "raw" }, handler: async () => {} }]),
      { code: "PREMIER_E_NOT_COMPILED", message: /"raw" is not compiled.*premier compile/ });
    assert.throws(register([steps, steps]), { code: "PREMIER_E_DUPLICATE_WORKFLOW" });
    assert.doesNotThrow(register([lookalike, ...all]));
    await assert.rejects(createWorker({ store, workflows: [steps] }).start(saga, "x"), { code: "PREMIER_E_WORKFLOW_NOT_REGISTERED" });
  });
});
