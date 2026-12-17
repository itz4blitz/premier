// SPDX-License-Identifier: MIT OR Apache-2.0
// A parked branch must not wait for a sibling's provider call: that call holds the turn open, so no alarm can wake it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { IsolateMemoryLeaseTable, PremierCellRuntime, type CompiledWorkflow, type ExecutionSnapshot } from "../../../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime, type TestRuntimeOptions } from "../../../packages/testing/src/index.ts";
import { compileSource } from "../compiler/harness.ts";
import { CORE_SPEC_FROM_HARNESS, crash, load } from "./helpers.ts";

/** A provider that never answers unless it is told to or its signal aborts. */
function slowCall() {
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<unknown>();
  const call = {
    calls: 0,
    aborted: false,
    started: started.promise,
    answer: answer.resolve,
    run(signal?: AbortSignal) {
      call.calls++;
      started.resolve();
      signal?.addEventListener("abort", () => {
        call.aborted = true;
        answer.reject(signal.reason);
      });
      return answer.promise;
    },
  };
  return call;
}

interface Live {
  /** Let `ms` pass on the workflow's clock. On the real one it passes by itself. */
  pass(ms: number): Promise<void>;
  deliver(name: string, payload: unknown): unknown;
  done: Promise<ExecutionSnapshot | null>;
}

const clocks: Record<string, (t: TestContext, wf: CompiledWorkflow) => Promise<Live>> = {
  async real(t, wf) {
    const dir = mkdtempSync(join(tmpdir(), "premier-race-"));
    const storage = openNodeSqliteStorage(join(dir, "cell.sqlite"));
    t.after(() => { storage.close(); rmSync(dir, { recursive: true, force: true }); });
    const runtime = new PremierCellRuntime({ storage, clock: Date });
    runtime.startExecution("job", wf, {});
    return {
      pass: async () => {},
      deliver: (name, payload) => runtime.deliverEvent("job", name, payload),
      done: runtime.driveTurn("job"),
    };
  },
  async virtual(t, wf) {
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const done = rt.start(wf, {}, { executionId: "job" }).then(() => rt.runtime.getExecutionStateAsync("job"));
    return { pass: (ms) => rt.clock.advance(ms), deliver: (name, payload) => rt.runtime.deliverEvent("job", name, payload), done };
  },
};

const SLOW = `ctx.step("slow", ({ signal }) => slow.run(signal))`;
const shapes: { name: string; op: string; result?: unknown; error?: RegExp; event?: boolean }[] = [
  { name: "a sleep", op: `ctx.race([${SLOW}, ctx.sleep("t", 40)])`, result: undefined },
  { name: "a wait's timeout", op: `ctx.race([${SLOW}, ctx.waitEvent("w", "never", { timeout: 40 })])`, error: /Timeout waiting for event "never"/ },
  { name: "an event", op: `ctx.race([${SLOW}, ctx.waitEvent("w", "go")])`, result: "now", event: true },
  { name: "a step's backoff", op: `ctx.race([${SLOW}, ctx.step("flaky", { run: flaky, retry: { maxAttempts: 2, backoffMs: 40 } })])`, result: "ok" },
  { name: "a retry's backoff", op: `ctx.race([${SLOW}, ctx.retry({ maxAttempts: 2, backoffMs: 40 }, () => ctx.all([ctx.step("flaky", flaky), ctx.step("b", () => 2)]))])`, result: ["ok", 2] },
  { name: "any, after a failure", op: `ctx.any([${SLOW}, ctx.step("bad", () => { throw new Error("no"); }), ctx.sleep("t", 40)])`, result: undefined },
  { name: "a group of waits", op: `ctx.race([${SLOW}, ctx.all([ctx.sleep("a", 20), ctx.any([ctx.waitEvent("w", "never"), ctx.sleep("b", 40)])])])`, result: [undefined, undefined] },
  { name: "a group that holds the slow call", op: `ctx.race([ctx.all([${SLOW}, ctx.sleep("a", 10)]), ctx.sleep("t", 40)])`, result: undefined },
  { name: "a race that holds the slow call", op: `ctx.all([ctx.race([${SLOW}, ctx.sleep("a", 40)]), ctx.sleep("b", 10)])`, result: [undefined, undefined] },
  { name: "items one after the other", op: `ctx.race([${SLOW}, ctx.map([1, 2], (n) => ctx.sleep("m" + n, 20), { concurrency: 1 })])`, result: [undefined, undefined] },
  { name: "a function of several waits", op: `ctx.race([${SLOW}, poll(ctx)])`, result: 3 },
  { name: "all, when a wait times out", op: `ctx.all([${SLOW}, ctx.waitEvent("w", "never", { timeout: 40 })])`, error: /Timeout waiting for event "never"/ },
];

for (const [clock, open] of Object.entries(clocks)) {
  for (const shape of shapes) {
    test(`${shape.name} settles while a call is in flight (${clock} clock)`, { timeout: 5_000 }, async (t) => {
      const slow = slowCall();
      let tries = 0;
      const cleaned: string[] = [];
      const { Job } = await load(`
        const poll = premier.durable.fn("poll", async (ctx) => {
          let n = 0;
          while (n < 3) {
            await ctx.sleep("between", 10);
            n = await ctx.step("look", () => look(n));
          }
          return n;
        });
        export const Job = premier.durable({ name: "job" }, async (ctx) => {
          try {
            return { value: await ${shape.op} };
          } finally {
            await ctx.step("cleanup", () => cleaned.push("once"));
          }
        });
        export const keep = poll;
      `, {
        slow, cleaned, look: (n: number) => n + 1,
        flaky: () => { if (++tries === 1) throw new Error("busy"); return "ok"; },
      });
      const live = await open(t, Job);
      await slow.started;
      if (shape.event) {
        await tick();
        live.deliver("other", "noise");
        live.deliver("go", "now");
      } else await live.pass(60);
      const state = await live.done;
      if (shape.error) {
        assert.equal(state?.status, "FAILED");
        assert.match(state.error?.message ?? "", shape.error);
      } else {
        assert.equal(state?.status, "COMPLETED");
        assert.deepEqual(state.result, { value: shape.result });
      }
      assert.equal(slow.calls, 1);
      assert.ok(slow.aborted, "the loser sees its signal abort");
      assert.deepEqual(cleaned, ["once"]);
    });
  }

  test(`a due sleep does not cut a slow sibling short in all (${clock} clock)`, { timeout: 5_000 }, async (t) => {
    const slow = slowCall();
    const { Job } = await load(`
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        return await ctx.all([ctx.step("slow", ({ signal }) => slow.run(signal)), ctx.sleep("t", 20), ctx.step("quick", () => 2)]);
      });`, { slow });
    const live = await open(t, Job);
    await slow.started;
    await live.pass(40);
    if (clock === "real") await new Promise((r) => setTimeout(r, 60));
    slow.answer(1);
    const state = await live.done;
    assert.deepEqual([state?.status, state?.result, state?.wakeCount], ["COMPLETED", [1, undefined, 2], 1]);
    assert.ok(!slow.aborted);
  });
}

test("an alarm that opens a race against a call that hangs does not hang the virtual clock", { timeout: 5_000 }, async (t) => {
  const slow = slowCall();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.sleep("first", "1h");
      await ctx.race([ctx.step("slow", ({ signal }) => slow.run(signal)), ctx.sleep("t", "45s")]);
      return ctx.now();
    });`, { slow });
  const rt = await createTestRuntime({ clockStartMs: 0 });
  t.after(() => rt.close());
  const job = await rt.start(Job, {});
  await rt.clock.advance("2h");
  assert.equal(await job.result(), 3_645_000);
  assert.equal(rt.clock.now(), 7_200_000);
});

for (const when of ["the winner is stored", "the sleep is stored"]) {
  test(`a crash once ${when} picks the same winner although the call now answers at once`, async (t) => {
    const slow = slowCall();
    const { Job } = await load(`
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        const won = await ctx.race([ctx.step("slow", ({ signal }) => slow.run(signal)), ctx.sleep("t", 40)]);
        return won ?? "timed out";
      });`, { slow });
    const rt = await createTestRuntime();
    t.after(() => rt.close());
    const { storage } = rt;
    const tx = storage.transactionSync.bind(storage);
    const reached = when === "the winner is stored"
      ? "SELECT 1 FROM _premier_steps WHERE idempotency_key LIKE '%:win:1'"
      : "SELECT 1 FROM _premier_fibers WHERE wait_kind = 'Sleep' AND status = 'COMPLETED'";
    let crashed = false;
    storage.transactionSync = (fn) => {
      const value = tx(fn);
      if (!crashed && !storage.txDepth && storage.get(reached)) {
        crashed = true;
        crash();
      }
      return value;
    };
    const started = rt.start(Job, {});
    await slow.started;
    await rt.clock.advance(60);
    const job = await started;
    assert.ok(crashed);
    slow.answer("finished");
    await rt.simulateEviction(job);
    assert.equal(await job.result(), "timed out");
  });
}

test("a call that answers after its race was lost to a sleep is compensated", async (t) => {
  const log: unknown[] = [];
  const answer = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.race([
        ctx.step("charge", { run: () => charge(), compensate: (receipt) => { log.push(receipt); } }),
        ctx.sleep("t", 40),
      ]);
      await ctx.waitEvent("hold", "done");
    });`, { log, charge: () => (started.resolve(), answer.promise) });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const starting = rt.start(Job, {});
  await started.promise;
  await rt.clock.advance(40);
  const job = await starting;
  assert.equal(job.status()?.waitKind, "WaitEvent");
  assert.deepEqual(log, []);
  answer.resolve("ch_1");
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(log, ["ch_1"]);
  assert.equal(rt.storage.get("SELECT status FROM _premier_compensations")?.status, "EXECUTED");
});

const PAY = `ctx.step("pay", { run: () => pay(), compensate: (id) => refund(id) })`;
const QUICK = `ctx.step("quick", () => "quick")`;
// Nobody waits for "pay" any more when it answers, and no turn will run its undo.
const LATE: Record<string, { body: string; status: string; result?: unknown; big?: boolean }> = {
  "its race ended": { body: `return await ctx.race([${PAY}, ${QUICK}]);`, status: "COMPLETED", result: "quick" },
  "its race ended and a sibling is still out": {
    body: `return await ctx.race([ctx.all([${PAY}, ctx.step("stuck", () => new Promise(() => {}))]), ${QUICK}]);`, status: "COMPLETED", result: "quick" },
  "the run continued as new": {
    body: `if (input) return "second"; await ctx.race([${PAY}, ${QUICK}]); await ctx.continueAsNew(true);`, status: "COMPLETED", result: "second" },
  "its race ended, with the blob store down": {
    body: `return await ctx.race([${PAY}, ${QUICK}]);`, status: "COMPLETED", result: "quick", big: true },
  "a sibling's value failed the run": { body: `await ctx.all([${PAY}, huge(ctx)]);`, status: "FAILED" },
};
for (const gated of [false, true, "landed"] as const) {
  for (const [when, { body, status, result, big }] of Object.entries(LATE)) {
    test(`a call that answers after ${when} is undone (gated: ${gated})`, { timeout: 10_000 }, async (t) => {
      const answer = Promise.withResolvers<string>();
      const refunds: unknown[] = [];
      const { Job } = await load(`
        const huge = premier.durable.fn("huge", async (ctx) => {
          const part = await ctx.step("part", () => "x".repeat(1_000_000));
          return Array.from({ length: 40 }, (_, i) => part + i);
        });
        export const fns = [huge];
        export const Job = premier.durable({ name: "job" }, async (ctx, input) => { ${body} });`,
        { pay: () => answer.promise, refund: (id: unknown) => refunds.push(id) });
      const blobStore = {
        put: () => Promise.reject(new Error("the blob store is down")),
        get: async () => null,
        delete: async () => {},
      };
      const rt = await createTestRuntime({ gated, ...(big && { blobStore, spilloverThresholdBytes: 8192 }) });
      t.after(() => rt.close());
      const job = await rt.start(Job, null, { executionId: "job" });
      assert.equal(job.status()?.status, status);
      for (let i = 0; i < 20; i++) await tick();
      // What a host goes by that wants to let go of the run.
      assert.deepEqual([rt.runtime.undoable(), rt.runtime.isDriving("job")], [true, false]);
      answer.resolve(big ? "x".repeat(40_000) : "ch_1");
      while (rt.runtime.undoable()) await (big ? tick() : undefined); // an upload needs the event loop
      if (!big) assert.ok(rt.runtime.isDriving("job"), "the undo is queued in the moment the call is over");
      while (rt.runtime.isDriving("job")) await tick();
      assert.deepEqual(refunds, [big ? undefined : "ch_1"]);
      assert.equal(rt.storage.get("SELECT status FROM _premier_compensations")?.status, "EXECUTED");
      if (result !== undefined) assert.deepEqual(job.status()?.result, result);
      await rt.simulateEviction();
      await rt.clock.advance("1h");
      assert.equal(refunds.length, 1);
    });
  }

  test(`a race whose winner could not be stored has the same branches to choose from next time (gated: ${gated})`, async (t) => {
    const blobs = new Map<string, Uint8Array>();
    let uploads = 0;
    const blobStore = {
      async put(key: string, value: Uint8Array) {
        // The step's own result is stored, the race's is not.
        if (++uploads === 2) throw new Error("the blob store is down");
        blobs.set(key, value.slice());
      },
      get: async (key: string) => blobs.get(key) ?? null,
      delete: async (key: string) => void blobs.delete(key),
    };
    const { Job } = await load(`
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        const won = await ctx.race([
          ctx.step("slow", ({ signal }) => slow(signal)),
          ctx.step("quick", () => "x".repeat(40_000)),
        ]);
        return won.length;
      });`, {
      slow: (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
    });
    const rt = await createTestRuntime({ gated, blobStore, spilloverThresholdBytes: 8192 });
    t.after(() => rt.close());
    await assert.rejects(rt.start(Job, {}, { executionId: "job" }), /the blob store is down/);
    await rt.clock.advance("5m");
    const ended = rt.runtime.getExecutionState("job");
    assert.deepEqual([ended?.status, ended?.result], ["COMPLETED", 40_000]);
  });
}

test("cancelling while a branch waits beside a call in flight ends in one turn", { timeout: 5_000 }, async (t) => {
  const slow = slowCall();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.race([ctx.step("slow", ({ signal }) => slow.run(signal)), ctx.sleep("t", "1h")]);
    });`, { slow });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const starting = rt.start(Job, {}, { executionId: "job" });
  await slow.started;
  await tick();
  rt.runtime.requestCancel("job");
  assert.equal((await starting).status()?.status, "CANCELLED");
  assert.ok(slow.aborted);
});

/** Every attempt of the retry draws an ID: the second in the open turn, or after a cold start. */
async function drawnKeys(t: TestContext, evict: boolean) {
  const keys: string[] = [];
  const slow = slowCall();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      const first = ctx.uuid();
      return await ctx.race([
        ctx.step("slow", ({ signal }) => slow.run(signal)),
        ctx.retry({ maxAttempts: 2, backoffMs: 40 }, (n) => {
          const id = ctx.uuid();
          return ctx.all([ctx.step("pay", () => pay(n, first + id)), ctx.step("b", () => 2)]);
        }),
      ]);
    });`, { slow, pay(n: number, key: string) { keys.push(key); if (n === 1) throw new Error("busy"); return "paid"; } });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  let turn: Promise<unknown> = rt.start(Job, {}, { executionId: "job" });
  await slow.started;
  await rt.clock.advance(1);
  if (evict) turn = rt.simulateEviction();
  await rt.clock.advance(60);
  await turn;
  assert.equal(rt.runtime.getExecutionState("job")?.status, "COMPLETED");
  assert.ok(keys.length >= 2);
  return keys;
}

test("a callback that runs again in the open turn draws the ID it would draw after a crash", { timeout: 5_000 }, async (t) => {
  assert.equal(new Set([...await drawnKeys(t, false), ...await drawnKeys(t, true)]).size, 1);
});

test("a branch that polls beside a long call does not use up the execution's memory lease", { timeout: 10_000 }, async (t) => {
  const slow = slowCall();
  const { Job } = await load(`
    const poll = premier.durable.fn("poll", async (ctx, pad) => {
      let n = 0;
      while (n < 60) {
        await ctx.sleep("between", 10);
        n = await ctx.step("look", () => look(n));
      }
      return n + pad.length;
    });
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      return await ctx.race([ctx.step("slow", ({ signal }) => slow.run(signal)), poll(ctx, "x".repeat(1000))]);
    });`, { slow, look: (n: number) => n + 1 });
  const options: TestRuntimeOptions = { memoryLeaseTable: new IsolateMemoryLeaseTable({ maxPerDoBytes: 40_000 }), maxConsecutiveSameLabel: 1_000 };
  const rt = await createTestRuntime(options);
  t.after(() => rt.close());
  const starting = rt.start(Job, {});
  await slow.started;
  await rt.clock.advance("1m");
  assert.equal((await starting).status()?.result, 1_060);
});

test("on workerd a timer and an event each settle a race while a call is in flight", { timeout: 120_000 }, async (t) => {
  const { mod, outPath, envelope } = await compileSource(`
    import { premier } from "${CORE_SPEC_FROM_HARNESS}";
    const hang = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    export const Timer = premier.durable({ name: "timer" }, async (ctx) => {
      await ctx.race([ctx.step("slow", ({ signal }) => hang(signal)), ctx.sleep("t", 100)]);
      return "timed out";
    });
    export const Event = premier.durable({ name: "event" }, async (ctx) =>
      await ctx.race([ctx.step("slow", ({ signal }) => hang(signal)), ctx.waitEvent("w", "go")]));
  `);
  assert.ok(mod?.Timer, JSON.stringify(envelope.diagnostics));
  const bundle = await build({
    stdin: { resolveDir: resolve(import.meta.dirname, "../../.."), contents: `
      import { createWorkerdStorageAdapter, PremierCellRuntime } from "./packages/runtime/src/index.ts";
      import { Timer, Event } from ${JSON.stringify(outPath.replaceAll("\\", "/"))};
      export class Cell {
        constructor(state) {
          this.runtime = new PremierCellRuntime({ storage: createWorkerdStorageAdapter(state.storage), clock: { now: () => Date.now() } });
        }
        alarm() { return this.runtime.alarm(); }
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/go") return Response.json(this.runtime.deliverEvent("event", "go", "arrived"));
          const [id, wf] = path === "/timer" ? ["timer", Timer] : ["event", Event];
          this.runtime.startExecution(id, wf, {});
          return Response.json(await this.runtime.driveTurn(id));
        }
      }
      export default { fetch: (request, env) => env.CELLS.get(env.CELLS.idFromName("cell")).fetch(request) };
    ` },
    write: false, bundle: true, format: "esm", target: "esnext", platform: "neutral", external: ["node:*"],
  });
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "race.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_als"],
      durableObjects: { CELLS: { className: "Cell", useSQLite: true } },
    }),
    logRequests: false,
  });
  t.after(() => mf.dispose());
  const call = async (path: string) => (await mf.dispatchFetch("https://test.invalid" + path)).json() as Promise<ExecutionSnapshot>;
  const timer = await call("/timer");
  assert.deepEqual([timer.status, timer.result], ["COMPLETED", "timed out"]);
  const turn = call("/event");
  await new Promise((done) => setTimeout(done, 200));
  await call("/go");
  const event = await turn;
  assert.deepEqual([event.status, event.result], ["COMPLETED", "arrived"]);
});
