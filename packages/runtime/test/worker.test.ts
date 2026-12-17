// SPDX-License-Identifier: MIT OR Apache-2.0
// One contract for both stores (ADR-0031). PostgreSQL runs when PREMIER_TEST_POSTGRES_URL is set.
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { buildTemplate, captureImage, checksum, compress, decompress, diff, frame, ImagePool, openImage, restore } from "../src/cell-image.ts";
import type { CellStore, CellWrite, StoredCell } from "../src/cell-store.ts";
import type { CompiledWorkflow } from "../src/index.ts";
import { FileStorage } from "../src/node-sqlite.ts";
import { postgresSchema, postgresStore, type PostgresPool } from "../src/postgres.ts";
import { ensureRuntimeSchema, MIGRATIONS, SCHEMA_VERSION } from "../src/schema.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { createWorker, type PremierWorker, type WorkerOptions } from "../src/worker.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { onSteadyClock, openPool, openPostgres, openSqlite, postgresUrl, tap, until, type Database } from "./worker-kit.ts";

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

const { approval, language, saga, retrying, counter, early, steps, gated, due, beside, loser, late, pair, adrift, grow, naps, large } = await load(`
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
  export const late = premier.durable({ name: "late" }, async (ctx, input: { tag: string; wait?: boolean }) => {
    await ctx.race([
      ctx.step("hold", { run: (s) => call(input.tag + ":hold", s), compensate: (_r, c) => call(input.tag + ":release", c) }),
      ctx.sleep("cutoff", 30),
    ]);
    if (input.wait) await ctx.waitEvent("go", "go");
    return "moved on";
  });
  export const pair = premier.durable({ name: "pair" }, async (ctx, tag: string) => {
    await ctx.race([
      ctx.step("hold", { run: (s) => call(tag + ":hold", s), compensate: (_r, c) => call(tag + ":release", c) }),
      ctx.step("other", { run: (s) => call(tag + ":other", s), compensate: (_r, c) => call(tag + ":undo-other", c) }),
      ctx.sleep("cutoff", 30),
    ]);
    return "moved on";
  });
  export const adrift = premier.durable({ name: "adrift" }, async (ctx, input: { tag: string; wait?: boolean }) => {
    await ctx.race([ctx.step("look", (s) => call(input.tag + ":look", s)), ctx.sleep("cutoff", 30)]);
    if (input.wait) await ctx.waitEvent("go", "go");
    return "moved on";
  });
  export const grow = premier.durable({ name: "grow" }, async (ctx, tag: string) => {
    await ctx.step("big", (s) => call(tag + ":big", s));
    const kept: unknown[] = [];
    for (let i = 0; i < 30; i++) kept.push(await ctx.step("chunk-" + i, (s) => call(tag + ":chunk", s)));
    await ctx.waitEvent("go", "go");
    return kept.length;
  });
  export const naps = premier.durable({ name: "naps" }, async (ctx, n: number) => {
    for (let i = 0; i < n; i++) await ctx.sleep("nap", 30);
    return n;
  });
  export const large = premier.durable({ name: "large" }, async (ctx, input: { size: number; text: string }) => {
    return await ctx.step("big", () => "x".repeat(input.size));
  });
`, { call });
const all = [approval, language, saga, retrying, counter, early, steps, gated, due, beside, loser, late, pair, adrift, grow, naps, large];

let tags = 0;
const tag = () => `t${++tags}`;

function suite(open: (t: TestContext) => Promise<Database>) {
  const fixture = async (t: TestContext) => {
    const db = await open(t), workers: PremierWorker[] = [], errors: { error: Error & { code?: string }; id?: string }[] = [];
    await db.store().list({ limit: 1 }); // creates the tables, which can take longer than a short lease gives one call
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

  test("an undo that gave up runs again on request, on any worker, with its first key", { timeout: 60_000 }, async t => {
    const { worker, errors } = await fixture(t), a = worker(), b = worker({ concurrency: 1 }), x = tag();
    let down = true;
    providers.set(x + ":charge", () => { throw new Error("card declined"); });
    providers.set(x + ":undo-hotel", () => { if (down) throw Object.assign(new Error("hotel is closed"), { retryable: false }); return "undone"; });
    await a.start(saga, x, { id: x });
    await assert.rejects(a.result(x, { timeoutMs: 30_000 }), { code: "PREMIER_E_COMPENSATION_FAILED" });
    const before = named(x + ":undo-hotel").length;

    assert.equal(await b.retryCompensations(x), 1); // the hotel is still closed
    await assert.rejects(b.result(x, { timeoutMs: 30_000 }), { code: "PREMIER_E_COMPENSATION_FAILED" });
    assert.ok(named(x + ":undo-hotel").length > before);

    down = false;
    const busy = tag(); // b has no free slot, so the request is stored for whoever has one
    providers.set(busy + ":one", c => delay(60_000, "late", { signal: c.signal }));
    await b.start(steps, busy, { id: busy });
    assert.equal(await b.retryCompensations(x), 1);
    assert.equal((await b.get(x))?.status, "RUNNING");
    a.run();
    await assert.rejects(a.result(x, { timeoutMs: 30_000 }), /card declined/);
    assert.equal(new Set(named(x + ":undo-hotel").map(c => c.key)).size, 1);
    assert.equal(named(x + ":undo-flight").length, 1);
    for (const w of [a, b]) assert.equal(await w.retryCompensations(x), 0);
    assert.equal(await b.retryCompensations(busy), 0);
    await assert.rejects(a.retryCompensations("nobody"), { code: "PREMIER_E_EXECUTION_NOT_FOUND" });

    // Both ask at once: one of them reopens the run, and the undo runs as often as one request would run it.
    down = true;
    const y = tag();
    providers.set(y + ":charge", () => { throw new Error("card declined"); });
    providers.set(y + ":undo-hotel", () => { if (down) throw new Error("hotel is closed"); return "undone"; });
    await a.start(saga, y, { id: y });
    await assert.rejects(a.result(y, { timeoutMs: 30_000 }), { code: "PREMIER_E_COMPENSATION_FAILED" });
    down = false;
    const tries = named(y + ":undo-hotel").length, c = worker();
    const both = await Promise.allSettled([a.retryCompensations(y), c.retryCompensations(y)]);
    assert.ok(both.some(r => r.status === "fulfilled" && r.value === 1), JSON.stringify(both));
    await assert.rejects(a.result(y, { timeoutMs: 30_000 }), /card declined/);
    assert.equal(named(y + ":undo-hotel").length, tries + 1);
    assert.deepEqual(errors, []);
  });

  test("retrying the undo of a losing branch leaves a completed run completed", { timeout: 60_000 }, async t => {
    const { worker } = await fixture(t), a = worker(), x = tag();
    let down = true;
    providers.set(x + ":hold", () => delay(400, "late")); // ignores its signal, so it commits after the run has ended
    providers.set(x + ":release", () => { if (down) throw new Error("the bank is closed"); return "released"; });
    await a.start(loser, x, { id: x });
    assert.equal(await a.result(x, { timeoutMs: 10_000 }), "moved on");
    const failed = async () => JSON.stringify((await a.inspect(x))!.detail).includes('"FAILED"');
    await until(failed, "the undo to give up");
    down = false;
    const tries = named(x + ":release").length;
    assert.equal(await a.retryCompensations(x), 1);
    await until(() => named(x + ":release").length > tries, "the undo to run again");
    await until(async () => !await failed(), "the undo to be recorded");
    assert.equal(await a.result(x, { timeoutMs: 10_000 }), "moved on");
    assert.equal(named(x + ":release").length, tries + 1);
    assert.equal((await a.get(x))?.status, "COMPLETED");
  });

  test("a losing branch's undo that gives up is reported once and shown on the run until it has worked", { timeout: 60_000 }, async t => {
    const { db, worker, errors } = await fixture(t), a = worker(), b = worker();
    // The documented cleanup, without the age.
    const removable = async (id: string) => (await db.sql(`SELECT id FROM cells WHERE id = $1 AND status IN ('COMPLETED', 'CANCELLED')
      AND lease_until IS NULL AND wake_at IS NULL AND error_code IS DISTINCT FROM 'PREMIER_E_COMPENSATION_FAILED'`, id)).length;
    for (const cancelled of [false, true]) {
      const x = tag(), hold = Promise.withResolvers<string>();
      let down = true;
      providers.set(x + ":hold", () => hold.promise);
      providers.set(x + ":release", () => { if (down) throw new Error("the bank is closed"); return "released"; });
      await a.start(late, { tag: x, wait: cancelled }, { id: x });
      if (cancelled) {
        await until(async () => JSON.stringify((await b.inspect(x))!.detail.fiber).includes('"go"'), "the run to wait");
        await a.cancel(x);
      }
      await a.result(x, { timeoutMs: 10_000 }).then(value => assert.equal(value, "moved on"), error => assert.equal(error.code, "PREMIER_E_EXECUTION_CANCELLED"));
      const status = cancelled ? "CANCELLED" : "COMPLETED", failed = async () => (await b.get(x))?.error;
      const usual = await failed();
      assert.notEqual(usual?.code, "PREMIER_E_COMPENSATION_FAILED");

      for (const [round, w] of [a, b].entries()) { // the bank is still closed the second time
        if (round) assert.equal(await w.retryCompensations(x), 1);
        else hold.resolve("held");
        await until(() => errors.length > round, "the report");
        const { error, id } = errors[round];
        assert.deepEqual([id, error.code], [x, "PREMIER_E_COMPENSATION_FAILED"]);
        assert.match(error.message, /1 compensation\(s\) did not run: compensate:hold \(the bank is closed\)/);
        assert.deepEqual(await failed(), { code: error.code, message: error.message });
      }
      assert.deepEqual((await b.list({ status })).runs.map(r => [r.id, r.error?.code]), [[x, "PREMIER_E_COMPENSATION_FAILED"]]);

      await until(async () => (await db.sql("SELECT 1 FROM cells WHERE id = $1 AND lease_until IS NULL", x)).length, "the lease to come back");
      assert.equal(await removable(x), 0);

      down = false;
      assert.equal(await a.retryCompensations(x), 1);
      await until(async () => JSON.stringify((await b.inspect(x))!.detail.compensations).includes('"EXECUTED"'), "the undo to be recorded");
      const run = await b.get(x);
      assert.deepEqual([run?.status, run?.error], [status, usual]);
      assert.equal(await b.retryCompensations(x), 0);
      await until(() => removable(x), "the run to be done with");
      assert.equal(errors.splice(0).length, 2);
    }
  });

  test("an undo that gives up while the run goes on is reported once, and shown when it has ended", async t => {
    const { worker, errors } = await fixture(t), a = worker(), b = worker(), x = tag(), hold = Promise.withResolvers<string>();
    providers.set(x + ":hold", () => hold.promise);
    providers.set(x + ":release", () => { throw new Error("the bank is closed"); });
    await a.start(late, { tag: x, wait: true }, { id: x });
    await until(async () => JSON.stringify((await b.inspect(x))!.detail.fiber).includes('"go"'), "the run to wait");
    hold.resolve("held");
    await until(() => errors.length, "the report");
    assert.equal((await b.get(x))?.status, "RUNNING");
    assert.equal((await b.get(x))?.error, undefined);
    assert.equal(await b.deliverEvent(x, "go"), true); // opens the image on another worker
    assert.equal(await b.result(x, { timeoutMs: 5000 }), "moved on");
    assert.equal((await a.get(x))?.error?.code, "PREMIER_E_COMPENSATION_FAILED");
    assert.deepEqual(errors.map(e => [e.id, e.error.code]), [[x, "PREMIER_E_COMPENSATION_FAILED"]]);
  });

  test("retryCompensations() answers from the row when another worker was faster", { timeout: 60_000 }, async t => {
    const { db, worker, errors } = await fixture(t), a = worker(), x = tag(), undo = Promise.withResolvers<string>();
    let down = true, raced = false;
    const b = worker({ wrap: s => tap(s, { load: next => async id => {
      const image = await next(id);
      if (id === x && !raced) raced = await a.retryCompensations(x) === 1;
      return image;
    } }) });
    providers.set(x + ":charge", () => { throw new Error("card declined"); });
    providers.set(x + ":undo-hotel", () => { if (down) throw new Error("hotel is closed"); return undo.promise; });
    await a.start(saga, x, { id: x });
    await assert.rejects(a.result(x, { timeoutMs: 30_000 }), { code: "PREMIER_E_COMPENSATION_FAILED" });
    down = false;
    assert.equal(await b.retryCompensations(x), 0, "the run is not ended any more");
    assert.equal(raced, true);
    undo.resolve("undone");
    await assert.rejects(b.result(x, { timeoutMs: 30_000 }), /card declined/);
    assert.deepEqual(errors, []);

    // Here the run stays ended, and its owner is busy with the other losing branch.
    const y = tag(), hold = Promise.withResolvers<string>(), other = Promise.withResolvers<string>();
    providers.set(y + ":release", () => { throw new Error("the bank is closed"); });
    providers.set(y + ":hold", () => hold.promise);
    providers.set(y + ":other", () => other.promise);
    await a.start(pair, y, { id: y });
    assert.equal(await a.result(y, { timeoutMs: 5000 }), "moved on");
    hold.resolve("held");
    await until(() => errors.length, "the undo to give up");
    await assert.rejects(b.retryCompensations(y), { code: "PREMIER_E_CELL_FENCED" });
    other.resolve("late");
    await until(async () => named(y + ":undo-other").length && (await db.sql("SELECT 1 FROM cells WHERE id = $1 AND lease_until IS NULL", y)).length, "the other undo");
    providers.delete(y + ":release");
    assert.equal(await b.retryCompensations(y), 1);
    await until(async () => !(await a.get(y))?.error, "the undo to be recorded");
    assert.equal(errors.length, 1);
  });

  test("result() waits out an undo that is being run again", { timeout: 60_000 }, async t => {
    const { worker, errors } = await fixture(t);
    const broken = () => {
      const x = tag(), undo = Promise.withResolvers<string>(), state = { down: true };
      providers.set(x + ":charge", () => { throw new Error("card declined"); });
      providers.set(x + ":undo-hotel", () => { if (state.down) throw new Error("hotel is closed"); return undo.promise; });
      return { x, undo, state };
    };
    // Reopened after the row was seen and before its image was read.
    const one = broken(), a = worker();
    await a.start(saga, one.x, { id: one.x });
    await assert.rejects(a.result(one.x, { timeoutMs: 30_000 }), { code: "PREMIER_E_COMPENSATION_FAILED" });
    const b = worker({ wrap: s => tap(s, { get: next => async id => {
      const row = await next(id);
      if (one.state.down) {
        one.state.down = false;
        assert.equal(await a.retryCompensations(one.x), 1);
      }
      return row;
    } }) });
    await assert.rejects(b.result(one.x, { timeoutMs: 100 }), { code: "PREMIER_E_RESULT_TIMEOUT" });
    one.undo.resolve("undone");
    await assert.rejects(b.result(one.x, { timeoutMs: 30_000 }), /card declined/);

    // Reopened while the write that ended it was on its way.
    const two = broken();
    let again: Promise<number> | undefined;
    const c = worker({ wrap: s => tap(s, { write: next => async w => {
      const written = await next(w);
      if (w.meta.status === "FAILED" && !again) {
        two.state.down = false;
        again = c.retryCompensations(two.x);
        await delay(20);
      }
      return written;
    } }) });
    await c.start(saga, two.x, { id: two.x });
    const result = c.result(two.x, { timeoutMs: 30_000 });
    result.catch(() => {});
    await until(() => again, "the run to end");
    assert.equal(await again, 1);
    two.undo.resolve("undone");
    await assert.rejects(result, /card declined/);
    assert.deepEqual(errors, []);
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

  test("cancel() and deliverEvent() call a run ended only once that is stored", async t => {
    const stored = Promise.withResolvers<void>(), x = tag();
    let ending = false, looked = 0;
    const { worker, errors } = await fixture(t), w = worker({ wrap: s => tap(s, {
      write: next => async write => {
        if (write.meta.status === "COMPLETED") {
          ending = true;
          await stored.promise;
        }
        return next(write);
      },
      mail: next => async ids => next(ids).finally(() => { looked++; }),
    }) });
    await w.start(steps, x, { id: x });
    await until(() => ending, "the last write");
    const from = looked, answers: boolean[] = [];
    const asked = [w.cancel(x), w.deliverEvent(x, "go")].map(answer => answer.then(value => { answers.push(value); }));
    await until(() => looked >= from + 2, "both to look for earlier requests");
    await delay(30);
    assert.deepEqual(answers, []);
    stored.resolve();
    await Promise.all(asked);
    assert.deepEqual(answers, [false, false]);
    assert.deepEqual(errors, []);
  });

  test("a step far longer than the lease runs once while several workers look for work", { timeout: 60_000 }, async t => {
    const { db, worker } = await fixture(t);
    await onSteadyClock(t, db, async () => {
      const x = tag(), errors: unknown[] = [];
      // A busy machine can make one renewal slow. That is reported and repeated, and costs nothing.
      const onError = (e: unknown) => { if ((e as { code?: string }).code !== "PREMIER_E_STORE_TIMEOUT") errors.push(e); };
      const [a, ...others] = Array.from({ length: 3 }, () => worker({ leaseMs: 1000, onError }));
      providers.set(x + ":one", () => delay(3500, "done"));
      for (const w of [a, ...others]) w.run();
      await a.start(steps, x, { id: x });
      const result = await worker().result(x, { timeoutMs: 20_000 });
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
    const a = worker({ leaseMs: 1000, wrap: s => tap(s, { write: next => async w => { if (failures-- > 0) throw new Error("connection reset"); return next(w); } }) });
    await a.start(gated, x, { id: x });
    failures = 1;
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

  test("a connection lost on every write costs no finished provider call", async t => {
    const { db, worker, errors } = await fixture(t), x = tag();
    // Applied but never acknowledged on one run, lost before it was applied on the other.
    for (const applied of [true, false]) {
      const id = `${x}-${applied}`, tried = new Set<string>();
      let created = 0;
      const lossy = (next: (w: CellWrite) => ReturnType<CellStore["write"]>) => async (w: CellWrite) => {
        if (tried.has(w.token)) return next(w);
        tried.add(w.token);
        if (!w.seq) created = w.epoch + 1;
        if (applied) await next(w);
        throw new Error("connection reset");
      };
      const w = worker({ wrap: s => tap(s, { write: lossy, insert: lossy }) });
      w.run();
      assert.deepEqual(await w.start(steps, id, { id }), { id, created: true });
      assert.deepEqual(await w.result(id, { timeoutMs: 10_000 }), [id + ":one", id + ":two"]);
      for (const step of ["one", "two"]) assert.equal(named(`${id}:${step}`).length, 1);
      assert.equal(tried.size, 3);
      assert.equal(Number((await db.sql("SELECT epoch FROM cells WHERE id = $1", id))[0].epoch), created, "nobody had to take the cell over");
    }
    assert.equal(errors.length, 6, "each lost write is reported once");
  });

  test("a repeated write is applied once, and never after another worker took over", async t => {
    const { db } = await fixture(t), store = db.store(), id = tag();
    await store.putTemplate("t", Buffer.from("t"));
    const meta = { workflow: "w", build: "w@1", engine: 1, status: "RUNNING", errorCode: null, errorMessage: null, createdAt: 1, updatedAt: 1 };
    const commit = (seq: number, more: Partial<CellWrite> = {}): CellWrite => ({
      id, token: `write-${seq}`, epoch: seq ? 1 : 0, seq, claim: !seq, leaseMs: 60_000, release: false, wakeAt: null, mailDone: 0, meta,
      image: { template: "t", checksum: seq, ...(seq ? { delta: frame(Buffer.from([seq])) } : { base: Buffer.from("base") }) }, ...more,
    });
    const row = async () => (await db.sql("SELECT * FROM cells WHERE id = $1", id))[0];
    const twice = async (write: CellWrite, expected: object) => {
      const send = () => write.seq ? store.write(write) : store.insert(write);
      assert.deepEqual(await send(), expected);
      const after = await row();
      assert.deepEqual(await send(), expected, "the repeat gives the first answer");
      assert.deepEqual(await row(), after, "and changes nothing");
    };
    const held = { released: false, mail: 0 }, take = { owner: "other", leaseMs: 60_000, builds: ["w@1"], engine: 1 };
    await twice(commit(0), held);
    assert.equal(await store.insert(commit(0, { token: "another start" })), null);
    await twice(commit(1), held);
    assert.equal(await store.write(commit(1, { token: "another write" })), null);
    assert.equal((await db.sql("SELECT seq FROM cell_log WHERE cell_id = $1", id)).length, 1);
    await twice(commit(2, { image: undefined, release: true }), { released: true, mail: 0 });

    // The release landed, its answer was lost, and by the time it is repeated another worker has the cell.
    const mail = { eventId: "e", name: "go", payload: null };
    const claimed = await store.send(id, mail, take, 5) as StoredCell;
    assert.deepEqual([claimed.epoch, claimed.seq], [2, 2]);
    const theirs = await row();
    for (const stale of [commit(1), commit(2), commit(2, { image: undefined, release: true }), commit(2, { token: "new" })]) assert.equal(await store.write(stale), null);
    assert.deepEqual(await row(), theirs, "the new owner's row is untouched");

    // A warm image must not commit an event ahead of one that was stored before it.
    await store.abandon(id, "other", 5, false);
    assert.equal(await store.send(id, mail, null, 5), "stored");
    const warm = commit(2, { epoch: 3, claim: true, token: "warm" });
    assert.equal(await store.write(warm), null);
    await twice({ ...warm, mailDone: 1 }, { released: false, mail: 1 });
  });

  test("a store call that never answers holds nothing up", { timeout: 60_000 }, async t => {
    const { db, worker } = await fixture(t);
    /** The first call of one method goes nowhere. */
    const hangs = (method: "renew" | "claimDue" | "insert" | "mail") => (s: CellStore) => {
      let hung = false;
      return tap(s, { [method]: (next: (...args: unknown[]) => unknown) => (...args: unknown[]) => hung ? next(...args) : (hung = true, new Promise(() => {})) });
    };
    await onSteadyClock(t, db, async () => {
      const x = tag(), errors: string[] = [], onError = (e: unknown) => { errors.push((e as { code: string }).code); };
      // The renewal after the one that hung fails too. Waiting a third of the lease for the next would be too late.
      let failed = false;
      const fails = (s: CellStore) => tap(s, { renew: next => async (...args) => {
        if (!failed) { failed = true; throw new Error("connection reset"); }
        return next(...args);
      } });
      const options = { leaseMs: 1200, onError };
      providers.set(x + ":one", () => delay(2500, "long"));
      const renews = worker({ ...options, wrap: s => hangs("renew")(fails(s)) }), claims = worker({ ...options, wrap: hangs("claimDue") });
      await renews.start(steps, x, { id: x });
      claims.run();
      await worker({ ...options, concurrency: 1 }).start(steps, x + "-due", { id: x + "-due" });
      const inserted = await worker({ ...options, wrap: hangs("insert") }).start(steps, x + "-new", { id: x + "-new" });
      const result = await renews.result(x, { timeoutMs: 10_000 });
      return () => {
        assert.deepEqual(result, ["long", x + ":two"]);
        assert.equal(named(x + ":one").length, 1);
        assert.deepEqual(inserted, { id: x + "-new", created: true });
        assert.ok(failed);
        assert.deepEqual(new Set(errors), new Set(["PREMIER_E_STORE_TIMEOUT"]), "and no lease was lost");
      };
    });
    // Polling goes on after the claim that hung.
    const y = tag(), poller = worker({ leaseMs: 1200, wrap: hangs("claimDue") }), later = worker({ clock: { now: () => Date.now() - 3_600_000 } });
    await later.start(due, y, { id: y });
    poller.run();
    assert.equal(await poller.result(y, { timeoutMs: 5000 }), y);
  });

  test("a claim answered too late is used, or returned if the worker has closed", async t => {
    const { db, worker } = await fixture(t), past = worker({ clock: { now: () => Date.now() - 3_600_000 } });
    for (const closed of [false, true]) {
      const id = tag();
      await past.start(due, id, { id });
      const answer = Promise.withResolvers<void>();
      let claimed = 0;
      const w = worker({ leaseMs: 2000, wrap: s => tap(s, { claimDue: next => async (...args) => {
        const cells = await next(...args);
        if (cells.length && !claimed++) await answer.promise;
        return cells;
      } }) });
      w.run();
      await until(() => claimed, "the claim");
      await delay(600); // longer than the call may take, shorter than the lease
      if (closed) await w.close({ drainMs: 0 });
      answer.resolve();
      if (closed) await until(async () => (await db.sql("SELECT 1 FROM cells WHERE id = $1 AND lease_until IS NULL", id)).length, "the lease to come back", 1000);
      else assert.equal(await w.result(id, { timeoutMs: 1000 }), id);
      assert.equal(named(id + ":one").length, closed ? 0 : 1);
      await w.close(); // or it would claim the next one
    }
  });

  test("events arrive in the order their sends were acknowledged, through whichever process", async t => {
    const { db, worker, errors } = await fixture(t), a = worker({ pollMs: 60_000 }), b = worker({ pollMs: 60_000 });
    // While one process runs a step, the other stores the first event.
    const ids = Array.from({ length: 10 }, () => tag());
    await Promise.all(ids.map(async id => {
      providers.set(id + ":first", () => delay(150));
      await a.start(early, id, { id });
      await b.deliverEvent(id, "value", 1);
      await a.deliverEvent(id, "value", 2);
    }));
    for (const id of ids) assert.deepEqual(await a.result(id, { timeoutMs: 4000 }), [1, 2]);

    // The first event finds every slot taken and is stored. The second finds a slot, and an image that has not seen it.
    const one = worker({ concurrency: 1, pollMs: 60_000 }), x = tag(), busy = tag(), step = Promise.withResolvers<void>();
    await one.start(early, x, { id: x });
    // Without its slot back, this worker would store the next run for one that called run(), and there is none.
    await until(async () => named(x + ":first").length && (await db.sql("SELECT lease_until FROM cells WHERE id = $1", x))[0].lease_until === null, "the wait");
    await delay(250); // the worker hears of it a moment after the row shows it
    providers.set(busy + ":one", () => step.promise);
    await one.start(steps, busy, { id: busy });
    await one.deliverEvent(x, "value", 1);
    step.resolve();
    await one.result(busy, { timeoutMs: 4000 });
    await delay(20);
    await one.deliverEvent(x, "value", 2);
    assert.deepEqual(await one.result(x, { timeoutMs: 4000 }), [1, 2]);
    assert.deepEqual(errors, []);
  });

  test("executions that only nap let go of their slots when others wait", async t => {
    const { worker, errors } = await fixture(t);
    // A nap can also be over before the write that gives its slot back.
    for (const [writeMs, count] of [[0, 100], [60, 30], [150, 15]]) {
      const x = tag(), w = worker({ concurrency: 2, pollMs: 1000, wrap: s => tap(s, { write: next => async w => { if (writeMs) await delay(writeMs); return next(w); } }) });
      w.run();
      for (const n of [1, 2]) await w.start(naps, count, { id: `${x}-nap${n}` }); // three seconds each, or more
      await w.start(steps, x, { id: x });
      assert.deepEqual(await w.result(x, { timeoutMs: 10_000 }), [x + ":one", x + ":two"]);
      for (const n of [1, 2]) assert.equal((await w.get(`${x}-nap${n}`))?.status, "RUNNING", "it waited for a nap to finish");
      for (const n of [1, 2]) assert.equal(await w.result(`${x}-nap${n}`, { timeoutMs: 30_000 }), count);
      await w.close();
    }
    assert.deepEqual(errors, []);
  });

  test("a worker without a free slot does not keep asking for timers it cannot take", async t => {
    const { worker, errors } = await fixture(t), x = tag(), y = tag(), slot = Promise.withResolvers<string>();
    let now = 1_800_000_000_000, polls = 0;
    const w = worker({ concurrency: 1, pollMs: 60_000, clock: { now: () => now }, wrap: s => tap(s, {
      mail: next => ids => { polls++; return next(ids); },
    }) });
    await w.start(due, x, { id: x });
    await delay(20); // until it has given its slot back
    providers.set(y + ":one", () => slot.promise);
    await w.start(steps, y, { id: y });
    await until(() => named(y + ":one").length, "the slot to be taken");
    now += 2 * 3_600_000;
    w.run();
    await until(() => polls, "the first poll");
    await delay(300);
    assert.equal(polls, 1);
    slot.resolve("done");
    assert.equal(await w.result(x, { timeoutMs: 10_000 }), x, "and takes them as soon as it has one");
    assert.deepEqual(errors, []);
  });

  test("start() never leaves its caller without the ID of a run that may exist", async t => {
    const { worker } = await fixture(t), x = tag();
    const down = async () => { throw new Error("connection reset"); };
    // Committed, then nothing answers any more.
    let cut = false;
    const a = worker({ leaseMs: 2000, wrap: s => tap(s, {
      insert: next => async w => { if (!cut) { cut = true; await next(w); } return down(); },
      get: next => id => cut ? down() : next(id),
    }) });
    const error = await a.start(steps, x).then(() => assert.fail("it cannot know"), (e: Error & { code: string; id: string }) => e);
    assert.equal(error.code, "PREMIER_E_START_UNCONFIRMED");
    assert.match(error.message, /connection reset/);
    const b = worker();
    b.run();
    assert.deepEqual(await b.start(steps, x, { id: error.id }), { id: error.id, created: false });
    assert.deepEqual(await b.result(error.id, { timeoutMs: 5000 }), [x + ":one", x + ":two"]);
    // Committed, unanswered, and only the final question gets through.
    const c = worker({ leaseMs: 2000, wrap: s => tap(s, { insert: next => async w => { await next(w).catch(() => {}); return down(); } }) });
    assert.equal((await c.start(steps, tag())).created, true);
  });

  test("a value over the limit fails with the limit in its message", async t => {
    const { worker } = await fixture(t), w = worker(), x = tag(), limit = /1500000 bytes/, code = "PREMIER_E_CDE_MAX_BYTES_EXCEEDED";
    await w.start(large, { size: 2_000_000, text: "" }, { id: x });
    await assert.rejects(w.result(x, { timeoutMs: 5000 }), { code, message: limit });
    assert.match((await w.get(x))!.error!.message, limit);
    await assert.rejects(w.start(large, { size: 1, text: "x".repeat(2_000_000) }), { code, message: limit });
    await w.start(early, x, { id: x + "-event" });
    await assert.rejects(w.deliverEvent(x + "-event", "value", "x".repeat(2_000_000)), { code, message: limit });
  });

  test("get() and list() name the build a run needs", async t => {
    const { worker } = await fixture(t), w = worker(), x = tag(), build = `approval@${approval.replayPlanHash}`;
    await w.start(approval, { id: "o" }, { id: x });
    assert.equal((await w.get(x))?.build, build);
    assert.deepEqual((await w.list()).runs.map(r => r.build), [build]);
  });

  test("a reused connection starts from the exact template, and cuts off the execution before it", async t => {
    const { db, worker } = await fixture(t), template = buildTemplate(), pool = new ImagePool(1), none = () => undefined;
    for (let i = 0; i < 3; i++) {
      const { storage, capture, release } = pool.open(() => {}, none);
      assert.ok(capture().equals(template.image));
      assert.throws(() => storage.transactionSync(() => { storage.kv.put("lost", 1); throw new Error("undo"); }), /undo/);
      assert.ok(capture().equals(template.image), "the engine's own rollback works inside the open transaction");
      storage.transactionSync(() => { storage.kv.put("private", "x".repeat(50_000)); storage.setAlarm(1); });
      assert.ok(capture().includes("x".repeat(500)));
      assert.equal(openImage(capture()).get("PRAGMA integrity_check")?.integrity_check, "ok");
      release();
      for (const late of [() => storage.run("DELETE FROM _premier_meta"), () => storage.get("SELECT 1"), () => storage.kv, () => storage.transactionSync(() => {})]) assert.throws(late, /revoked/);
    }
    pool.close();

    const w = worker({ concurrency: 2 }), ids = Array.from({ length: 12 }, () => `${tag()}-${crypto.randomUUID()}`);
    for (const id of ids) {
      await w.start(steps, id, { id });
      await w.result(id, { timeoutMs: 5000 });
      const stored = (await db.store().load(id))!, image = restore(decompress((await db.store().getTemplate(stored.template))!), stored)!;
      assert.ok(image.includes(id));
      for (const other of ids) assert.equal(other !== id && image.includes(other), false);
    }
  });

  test("a release never misses an event sent at the same moment", { timeout: 60_000 }, async t => {
    // No poll can hide a miss: the first one comes after the assertions would have timed out.
    const { worker, errors } = await fixture(t), x = tag(), b = worker({ pollMs: 60_000 });
    for (const before of [true, false]) {
      const id = `${x}-${before}`;
      let raced = false, sent = false;
      const a = worker({ pollMs: 60_000, wrap: s => tap(s, { write: next => async w => {
        if (!w.release || raced) return next(w);
        raced = true;
        // Before: a has decided to release, and the event commits first. After: the event meets a free cell.
        if (before) assert.equal(await b.deliverEvent(id, "value", 1), true);
        const result = await next(w);
        if (!before) assert.equal(await b.deliverEvent(id, "value", 1), true);
        sent = true;
        return result;
      } }) });
      await a.start(early, id, { id });
      await until(() => sent, "the release and the first event");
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

  test("a finished execution has freed its slot when its result is told", async t => {
    const { worker } = await fixture(t), w = worker({ concurrency: 1 }); // no run(): a start without a slot would wait for ever
    for (let i = 0; i < 5; i++) {
      const id = tag();
      await w.start(steps, id, { id });
      await w.result(id, { timeoutMs: 2000 });
    }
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
    assert.equal(await a.result(x, { timeoutMs: 5000 }), "moved on");
    assert.equal(named(x + ":release").length, 0, "neither waited for the losing branch");
    await until(() => named(x + ":release").length, "the undo");
    await delay(150);
    assert.equal(named(x + ":hold").length, 1);
    assert.equal(named(x + ":release").length, 1);
    assert.deepEqual(errors, []);
  });

  test("the lease stays from a losing call to the end of its undo", async t => {
    const { db, worker, errors } = await fixture(t), a = worker(), b = worker();
    const row = async (id: string) => (await db.sql("SELECT epoch, lease_until FROM cells WHERE id = $1", id))[0];
    for (const [workflow, wait] of [[loser, false], [late, false], [late, true]] as const) {
      const x = tag(), hold = Promise.withResolvers<string>(), undo = Promise.withResolvers<string>();
      providers.set(x + ":hold", () => hold.promise); // ignores its signal
      providers.set(x + ":release", () => undo.promise);
      await a.start(workflow, workflow === late ? { tag: x, wait } : x, { id: x });
      if (wait) await until(async () => JSON.stringify((await b.inspect(x))!.detail.fiber).includes('"go"'), "the run to wait");
      else assert.equal(await b.result(x, { timeoutMs: 5000 }), "moved on");
      const { epoch, lease_until: calling } = await row(x);
      assert.notEqual(calling, null, "while the provider still works on the losing call");
      hold.resolve("held");
      await until(() => named(x + ":release").length, "the undo");
      assert.notEqual((await row(x)).lease_until, null, "while the undo runs");
      undo.resolve("released");
      await until(async () => (await row(x)).lease_until === null, "the lease to come back");
      assert.equal((await row(x)).epoch, epoch, "nobody took the run over");
      if (wait) {
        assert.equal(await b.deliverEvent(x, "go"), true);
        assert.equal(await b.result(x, { timeoutMs: 5000 }), "moved on");
      }
      assert.deepEqual([named(x + ":hold").length, named(x + ":release").length], [1, 1]);
    }
    assert.deepEqual(errors, []);
  });

  test("close() waits for the undo of a losing call, then hands it back", async t => {
    const { db, worker } = await fixture(t), x = tag(), y = tag(), hold = Promise.withResolvers<string>();
    const a = worker();
    providers.set(x + ":hold", () => hold.promise);
    await a.start(late, { tag: x }, { id: x });
    await a.result(x, { timeoutMs: 5000 });
    const closing = a.close();
    hold.resolve("held");
    await closing;
    assert.equal(named(x + ":release").length, 1);

    const b = worker();
    providers.set(y + ":hold", () => new Promise(() => {}));
    await b.start(late, { tag: y }, { id: y });
    await b.result(y, { timeoutMs: 5000 });
    await b.close({ drainMs: 20 });
    for (const id of [x, y]) assert.equal((await db.sql("SELECT lease_until FROM cells WHERE id = $1", id))[0].lease_until, null);
  });

  test("a losing call that nobody has to undo takes no slot", async t => {
    const { db, worker, errors } = await fixture(t), w = worker({ concurrency: 1 });
    w.run(); // the row shows the release a moment before the worker hears of it, and a start in between is left for a poll
    for (const wait of [false, true]) {
      const x = tag(), y = tag(), look = Promise.withResolvers<string>();
      providers.set(x + ":look", () => look.promise); // ignores its signal
      await w.start(adrift, { tag: x, wait }, { id: x });
      if (!wait) await w.result(x, { timeoutMs: 5000 });
      await until(async () => (await db.sql("SELECT 1 FROM cells WHERE id = $1 AND lease_until IS NULL AND wake_at IS NULL", x)).length, "the lease to come back");
      await w.start(steps, y, { id: y });
      assert.deepEqual(await w.result(y, { timeoutMs: 5000 }), [y + ":one", y + ":two"]);
      look.resolve("late");
      if (wait) assert.equal(await w.deliverEvent(x, "go"), true);
      assert.equal(await w.result(x, { timeoutMs: 5000 }), "moved on");
    }
    assert.deepEqual(errors, []);
  });

  test("an ID whose finished run was deleted starts afresh, whatever a worker still remembers", async t => {
    const { db, worker, errors } = await fixture(t), a = worker(), b = worker(), x = tag(), y = tag();
    for (const id of [x, y]) {
      await a.start(gated, id, { id }); // parks, and `a` keeps the image
      await b.deliverEvent(id, "go");
      assert.equal(await b.result(id, { timeoutMs: 5000 }), id + ":one");
      await delay(5);
      await db.sql("DELETE FROM cells WHERE id = $1 RETURNING id", id);
    }
    assert.deepEqual(await a.start(gated, x + "-new", { id: x }), { id: x, created: true });
    assert.equal(await a.deliverEvent(x, "go"), true);
    assert.equal(await a.result(x, { timeoutMs: 5000 }), x + "-new:one");

    // The new run is as far as the old image, which must not be taken for it.
    assert.deepEqual(await b.start(gated, y + "-new", { id: y }), { id: y, created: true });
    assert.equal(await a.deliverEvent(y, "go"), true);
    assert.equal(await a.result(y, { timeoutMs: 5000 }), y + "-new:one");
    assert.equal(named(y + ":one").length, 1);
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

  test("close() returns every lease it was still being given", async t => {
    const { db, worker } = await fixture(t), past = worker({ clock: { now: () => Date.now() - 3_600_000 } });
    for (const method of ["insert", "send", "claimDue"] as const) {
      const x = tag(), answer = Promise.withResolvers<void>();
      let asked = false, given = false;
      const slow = (next: (...args: never[]) => Promise<unknown>) => async (...args: never[]) => {
        if (asked) return next(...args);
        asked = true;
        // A new row is still on its way when the worker gives it up. A claim has already been made.
        const value = method === "insert" ? undefined : await next(...args);
        given = true;
        await answer.promise;
        return value ?? next(...args);
      };
      const w = worker({ wrap: s => tap(s, { [method]: slow }) });
      if (method !== "insert") await past.start(method === "send" ? gated : due, x, { id: x });
      const outcomes = Promise.allSettled([method === "insert" ? w.start(steps, x, { id: x }) : method === "send" ? w.deliverEvent(x, "go") : w.run()]);
      await until(() => given, "the claim");
      const closing = w.close({ drainMs: 0 });
      await delay(50);
      answer.resolve();
      await closing;
      const [row] = await db.sql("SELECT lease_until, failures FROM cells WHERE id = $1", x);
      assert.deepEqual([row.lease_until, row.failures], [null, 0], method);
      const [outcome] = await outcomes;
      if (method === "send") assert.equal((outcome as PromiseRejectedResult).reason?.code, "PREMIER_E_WORKER_CLOSED");
      await delay(20);
      assert.equal(named(x + ":one").length, 0, "nothing began after the close");
      await db.sql("DELETE FROM cells WHERE id = $1 RETURNING id", x); // or the next worker would claim it
    }
  });

  test("close() hands back well within the 30 seconds Kubernetes gives it", { timeout: 20_000 }, async t => {
    const { db, worker } = await fixture(t), w = worker(), x = tag();
    providers.set(x + ":one", () => new Promise(() => {}));
    await w.start(steps, x, { id: x });
    await until(() => named(x + ":one").length, "the step");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const closing = w.close();
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    t.mock.timers.tick(25_000);
    await closing;
    t.mock.timers.reset();
    assert.equal((await db.sql("SELECT lease_until FROM cells WHERE id = $1", x))[0].lease_until, null);
  });
}

describe("worker on SQLite", () => suite(openSqlite));

describe("worker on PostgreSQL", { skip: postgresUrl ? false : "set PREMIER_TEST_POSTGRES_URL to run" }, () => {
  suite(openPostgres);

  test("an uncontended operation costs as few statements as the contract says", async t => {
    // Keep the background inbox poll well outside this ~1s measurement so an unrelated cell_inbox poll never races with it.
    const db = await openPostgres(t), [a, b] = [0, 1].map(() => createWorker({ store: db.store(), workflows: all, pollMs: 60_000 }));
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
    // The process that ran it asks nobody for the result.
    assert.equal(await cost(async () => { await a.deliverEvent("warm", "go"); await a.result("warm"); }), 2, "claim with the intent, then finish");
    assert.equal(await cost(async () => { await b.deliverEvent("cold", "go"); await b.result("cold"); }), 3, "claim and load, intent, finish");
    assert.equal(await cost(async () => { await a.start(steps, "s", { id: "s" }); await a.result("s"); }), 3, "one intent or result per statement, two steps");
    assert.deepEqual([await a.result("warm"), await a.result("cold")], ["warm:one", "cold:one"]);
  });

  test("a write repeated while the first one is still on its way waits for it and repeats its answer", async t => {
    const db = await openPostgres(t), x = tag(), errors: unknown[] = [];
    // The connection dies for the client while the server still holds the row lock.
    let first: Promise<void> | undefined;
    const slow: PostgresPool = { query: async (text, values) => {
      if (first || !/UPDATE .*cells c SET status/s.test(text)) return db.pool.query(text, values);
      const client = await (db.pool as unknown as { connect(): Promise<PostgresPool & { release(): void }> }).connect(), locked = Promise.withResolvers<void>();
      first = (async () => {
        await client.query("BEGIN");
        assert.equal((await client.query(text, values)).rows.length, 1);
        locked.resolve();
        await delay(200);
        await client.query("COMMIT");
        client.release();
      })();
      await locked.promise;
      throw new Error("Connection terminated unexpectedly");
    } };
    const w = createWorker({ store: postgresStore(slow, { schema: db.target }), workflows: all, onError: e => { errors.push(e); } });
    t.after(() => w.close());
    await w.start(steps, x, { id: x });
    const read = async () => (await db.sql("SELECT epoch, seq FROM cells WHERE id = $1", x))[0], { epoch } = await read();
    assert.deepEqual(await w.result(x, { timeoutMs: 5000 }), [x + ":one", x + ":two"]);
    await first;
    assert.equal(named(x + ":one").length, 1);
    assert.equal(errors.length, 1);
    const row = await read();
    assert.deepEqual([row.epoch, Number(row.seq)], [epoch, 3]);
  });

  test("a pool with another isolation level is refused before it can do harm", async t => {
    const { pool, target: schema } = await openPostgres(t);
    for (const level of ["repeatable read", "serializable"]) {
      const strict = openPool(1, `-c default_transaction_isolation=${level.replace(" ", "\\ ")}`);
      t.after(() => strict.end());
      const w = createWorker({ store: postgresStore(strict, { schema }), workflows: all });
      await assert.rejects(w.start(steps, "x"), { code: "PREMIER_E_ISOLATION_LEVEL", message: new RegExp(`at "${level}".*read committed`) });
      await w.close();
    }
    await postgresStore(pool, { schema }).list({ limit: 1 });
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
    const {
      mutates, branches, searches, helper, helperSearch, eu,
      undo, undoComma, undoParen, undoTmpl, undoCall, undoUndef, undoNull,
      undone, lookalike, shadowed,
    } = await load(`
      export const mutates = premier.durable({ name: "mutates" }, async (ctx, n: number) => { await ctx.mutate("stock", (db) => { db.run("SELECT 1"); }); return n; });
      export const branches = premier.durable({ name: "branches" }, async (c, n: number) => c.all([c.step("a", () => n), c.mutate("stock", (db) => { db.run("SELECT 1"); })]));
      export const searches = premier.durable({ name: "searches" }, async (ctx, q: string) => ctx.search("find", { index: "docs", query: q, limit: 3 }));
      const inner = premier.durable.fn("inner", async (ctx, n: number) => { await ctx.mutate("deep", (db) => { db.run("SELECT 1"); }); return n; });
      export const helper = premier.durable({ name: "helper" }, async (ctx, n: number) => await inner(ctx, n));
      const innerSearch = premier.durable.fn("innerSearch", async (ctx, q: string) => ctx.search("find", { index: "docs", query: q, limit: 3 }));
      export const helperSearch = premier.durable({ name: "helperSearch" }, async (ctx, q: string) => await innerSearch(ctx, q));
      export const eu = premier.durable({ name: "eu", jurisdiction: "eu" }, async (ctx, n: number) => ctx.step("a", () => n));
      export const undo = premier.durable({ name: "undo" }, async (ctx, n: number) => { ctx.onRollback("release"); return await ctx.step("a", () => n); });
      export const undoComma = premier.durable({ name: "undoComma" }, async (ctx, n: number) => { ctx.onRollback("release hold, then refund"); return await ctx.step("a", () => n); });
      export const undoParen = premier.durable({ name: "undoParen" }, async (ctx, n: number) => { ctx.onRollback("release (card)"); return await ctx.step("a", () => n); });
      export const undoTmpl = premier.durable({ name: "undoTmpl" }, async (ctx, n: number) => { ctx.onRollback(\`tmpl-\${n}\`); return await ctx.step("a", () => n); });
      export const undoCall = premier.durable({ name: "undoCall" }, async (ctx, n: number) => { ctx.onRollback(label()); return await ctx.step("a", () => n); });
      export const undoUndef = premier.durable({ name: "undoUndef" }, async (ctx, n: number) => { ctx.onRollback("a", undefined); return await ctx.step("a", () => n); });
      export const undoNull = premier.durable({ name: "undoNull" }, async (ctx, n: number) => { ctx.onRollback("a", null as any); return await ctx.step("a", () => n); });
      export const undone = premier.durable({ name: "undone" }, async (ctx, n: number) => { ctx.onRollback("release (card), then refund", () => {}); return await ctx.step("a", () => n); });
      export const lookalike = premier.durable({ name: "lookalike" }, async (ctx, n: number) => ctx.step("a", () => index.search("query") + n));
      export const shadowed = premier.durable({ name: "shadowed" }, async (ctx, n: number) =>
        ctx.step("a", () => {
          const innerFn = (ctx: { search(q: string): number; onRollback(s: string): void }) => { ctx.onRollback("local"); return ctx.search("q"); };
          return innerFn({ search: () => n, onRollback: () => {} });
        }),
      );
    `, { index: { search: () => 1 }, label: () => "dyn" });
    const refused = (wf: unknown, pattern: RegExp) => assert.throws(register([wf]), (e: Error & { code?: string }) => {
      assert.equal(e.code, "PREMIER_E_UNSUPPORTED_WORKFLOW");
      assert.match(e.message, pattern);
      return true;
    });
    refused(mutates, /"mutates" uses ctx\.mutate\("stock"\)/);
    refused(branches, /"branches" uses ctx\.mutate\("stock"\)/);
    refused(searches, /"searches" uses ctx\.search/);
    refused(helper, /"helper" uses ctx\.mutate\("deep"\)/);
    refused(helperSearch, /"helperSearch" uses ctx\.search/);
    refused(eu, /"eu" requires jurisdiction "eu"/);
    refused(undo, /"undo" calls ctx\.onRollback\("release"\) without a function/);
    refused(undoComma, /"undoComma" calls ctx\.onRollback\("release hold, then refund"\) without a function/);
    refused(undoParen, /"undoParen" calls ctx\.onRollback\("release \(card\)"\) without a function/);
    refused(undoTmpl, /"undoTmpl" calls ctx\.onRollback\(`tmpl-\$\{n\}`\) without a function/);
    refused(undoCall, /"undoCall" calls ctx\.onRollback\(label\(\)\) without a function/);
    refused(undoUndef, /"undoUndef" calls ctx\.onRollback\("a"\) without a function/);
    refused(undoNull, /"undoNull" calls ctx\.onRollback\("a"\) without a function/);
    // Legacy 0.1.8/0.1.9 bundles without usesSearch/bareOnRollback in meta still fall back to step-source scanning.
    const stripWorkerMeta = (wf: CompiledWorkflow): CompiledWorkflow => {
      const { usesSearch: _s, bareOnRollback: _r, ...legacyMeta } = wf.meta as Record<string, unknown>;
      return { ...wf, meta: legacyMeta };
    };
    refused(stripWorkerMeta(searches), /"searches" uses ctx\.search/);
    refused(stripWorkerMeta(undo), /"undo" calls ctx\.onRollback\("release"\) without a function/);
    refused({ $kind: "premier.schedule", config: { name: "nightly" } }, /premier\.schedule/);
    refused(undefined, /received undefined/);
    assert.throws(register([{ $kind: "premier.durable", config: { name: "raw" }, handler: async () => {} }]),
      { code: "PREMIER_E_NOT_COMPILED", message: /"raw" is not compiled.*premier compile/ });
    assert.throws(register([steps, steps]), { code: "PREMIER_E_DUPLICATE_WORKFLOW" });
    assert.doesNotThrow(register([lookalike, undone, shadowed, ...all]));
    await assert.rejects(createWorker({ store, workflows: [steps] }).start(saga, "x"), { code: "PREMIER_E_WORKFLOW_NOT_REGISTERED" });
  });
});
