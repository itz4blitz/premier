// SPDX-License-Identifier: MIT OR Apache-2.0
// The output gate (ADR-0031 §3.1): nothing leaves the process before the writes it depends on are durable.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setImmediate as tick } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createInMemoryBlobStore, PremierCellRuntime, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";
import { createMockCloudflareDoState, createTestRuntime, type TestRuntime, type TestRuntimeOptions } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

const fenced = new Error("another owner has this cell");
const isFenced = (err: unknown) => err === fenced;

async function open(t: TestContext, options: TestRuntimeOptions = {}) {
  const rt = await createTestRuntime({ gated: true, ...options });
  t.after(() => rt.close());
  return rt;
}

/** The database refuses the flushes made while `when` holds, and what they carried is lost with the owner. */
function refuseFlush(rt: TestRuntime, when: () => boolean = () => true): () => void {
  const flush = rt.storage.flush!;
  rt.storage.flush = () => (when() ? Promise.reject(fenced) : flush());
  return () => void (rt.storage.flush = flush);
}

async function refusesWork(rt: TestRuntime, wf: CompiledWorkflow) {
  assert.equal(rt.runtime.isOperational(), false);
  assert.throws(() => rt.runtime.startExecution("later", wf, {}), isFenced);
  assert.throws(() => rt.runtime.deliverEvent("job", "go", 1), isFenced);
  await assert.rejects(rt.runtime.driveTurn("job"), isFenced);
  await assert.rejects(rt.runtime.alarm(), isFenced);
}

const failedSteps = (rt: TestRuntime) => rt.storage.all("SELECT step_key FROM _premier_steps WHERE status = 'FAILED'");
const status = (rt: TestRuntime) => rt.storage.get("SELECT status FROM _premier_executions WHERE execution_id = 'job'")?.status;

test("a flush rejected before a call: the provider is not called and no attempt, failure or rollback is recorded", async (t) => {
  const log: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.step("reserve", { run: () => { log.push("reserve"); }, compensate: () => { log.push("release"); } });
      return await ctx.step("charge", { run: ({ attempt }) => { log.push("charge " + attempt); return "ch_1"; }, retry: { maxAttempts: 3 } });
    });`, { log });
  const rt = await open(t);
  const accept = refuseFlush(rt, () => log.length === 1);
  await assert.rejects(rt.start(Job, {}, { executionId: "job" }), isFenced);
  assert.deepEqual(log, ["reserve"]);
  assert.deepEqual(failedSteps(rt), []);
  assert.equal(status(rt), "RUNNING");
  await refusesWork(rt, Job);

  accept();
  await rt.simulateEviction();
  assert.equal(rt.runtime.getExecutionState("job")?.result, "ch_1");
  // The receipt of "reserve" went down with the refused flush, and "charge" still has its first attempt.
  assert.deepEqual(log, ["reserve", "reserve", "charge 1"]);
});

for (const [gated, calls] of [[true, 2], ["landed", 1]] as const) {
  test(`a flush rejected after a call succeeded, ${gated === true ? "its receipt lost: the next owner calls with the same key" : "its receipt stored all the same: the next owner does not call again"}`, async (t) => {
    const keys: string[] = [];
    const undone: string[] = [];
    const { Job } = await load(`
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        const id = await ctx.step("charge", {
          run: ({ idempotencyKey }) => { keys.push(idempotencyKey); return "ch_" + keys.length; },
          compensate: (receipt) => { undone.push(receipt); },
          retry: { maxAttempts: 3 },
        });
        return await ctx.step("ship", () => "shipped " + id);
      });`, { keys, undone });
    const rt = await open(t, { gated });
    const accept = refuseFlush(rt, () => keys.length === 1);
    await assert.rejects(rt.start(Job, {}, { executionId: "job" }), isFenced);
    assert.equal(keys.length, 1);
    await refusesWork(rt, Job);

    accept();
    await rt.simulateEviction();
    assert.equal(rt.runtime.getExecutionState("job")?.result, `shipped ch_${calls}`);
    assert.equal(keys.length, calls);
    assert.equal(new Set(keys).size, 1);
    assert.deepEqual(undone, []);
  });
}

test("a flush rejected during a rollback stops it, and the next owner finishes it with the same keys", async (t) => {
  const undone: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      await ctx.step("a", { run: () => 1, compensate: (_r, c) => { undone.push("a " + c.idempotencyKey); } });
      await ctx.step("b", { run: () => 2, compensate: (_r, c) => { undone.push("b " + c.idempotencyKey); } });
      await ctx.step("boom", () => { throw new Error("no stock"); });
    });`, { undone });
  const rt = await open(t);
  const accept = refuseFlush(rt, () => undone.length === 1);
  await assert.rejects(rt.start(Job, {}, { executionId: "job" }), isFenced);
  assert.equal(undone.length, 1);
  assert.match(undone[0], /^b /);
  assert.equal(status(rt), "RUNNING");
  assert.deepEqual(rt.storage.all("SELECT label FROM _premier_compensations WHERE status = 'FAILED'"), []);
  await refusesWork(rt, Job);

  accept();
  await rt.simulateEviction();
  const state = rt.runtime.getExecutionState("job");
  assert.deepEqual([state?.status, state?.error?.message], ["FAILED", "no stock"]);
  assert.deepEqual(undone.map((u) => u[0]), ["b", "b", "a"]);
  assert.equal(undone[0], undone[1]);
});

test("a lost lease aborts the call in flight, and nothing it returns is recorded", { timeout: 5_000 }, async (t) => {
  const log: string[] = [];
  const started = Promise.withResolvers<void>();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      return await ctx.step("charge", {
        run: ({ signal }) => new Promise((resolve, reject) => {
          log.push("charge");
          signal.addEventListener("abort", () => reject(signal.reason));
          started();
        }),
        compensate: () => { log.push("refund"); },
        compensateOnAmbiguous: true,
        retry: { maxAttempts: 3 },
      });
    });`, { log, started: started.resolve });
  const rt = await open(t);
  const turn = rt.start(Job, {}, { executionId: "job" });
  await started.promise;
  rt.runtime.abandon(fenced);
  rt.runtime.abandon(new Error("a second reason does not replace the first"));
  await assert.rejects(turn, isFenced);
  assert.deepEqual(log, ["charge"]);
  assert.deepEqual(failedSteps(rt), []);
  assert.equal(status(rt), "RUNNING");
  await refusesWork(rt, Job);
});

test("a call whose branch lost the race during the wait is not made", { timeout: 5_000 }, async (t) => {
  const log: string[] = [];
  const answer = Promise.withResolvers<string>();
  const failed = Promise.withResolvers<void>();
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx) => {
      return await ctx.race([
        ctx.step("fast", () => fast),
        ctx.step("flaky", {
          run: ({ attempt }) => { log.push("flaky " + attempt); failed(); throw new Error("busy"); },
          retry: { maxAttempts: 3 },
          compensate: () => { log.push("undo"); },
          compensateOnAmbiguous: true,
        }),
      ]);
    });`, { log, fast: answer.promise, failed: failed.resolve });
  const rt = await open(t);
  const flush = rt.storage.flush!;
  const landed = Promise.withResolvers<void>();
  let held = false; // only the retry's flush waits: the decision needs its own to abort the loser
  rt.storage.flush = () => (log.length && !held ? ((held = true), landed.promise.then(flush)) : flush());
  const turn = rt.start(Job, {}, { executionId: "job" });
  await failed.promise;
  await tick(); // the second attempt waits for its flush
  answer.resolve("fast");
  await tick();
  landed.resolve();
  assert.equal(await (await turn).result(), "fast");
  assert.deepEqual(log, ["flaky 1"], "the skipped attempt is not one with an unknown outcome either");
});

test("model calls, messages and blob deletes wait for a flush too", async (t) => {
  const calls: string[] = [];
  const blobs = createInMemoryBlobStore();
  const blobStore = { ...blobs, put: blobs.put.bind(blobs), get: blobs.get.bind(blobs), delete: async (key: string) => { calls.push("delete"); await blobs.delete(key); } };
  const { durableGenerate } = await import("../../../packages/ai/src/index.ts");
  const { Ask, Big } = await load(`
    export const Ask = premier.durable({ name: "ask" }, async (ctx) =>
      await durableGenerate(ctx, "draft", { prompt: "hi", maxCostNanos: 1000n, provider: llm }));
    export const Big = premier.durable({ name: "big" }, async (ctx) => {
      return await ctx.step("big", () => "x".repeat(50_000));
    });`, { durableGenerate, llm: async () => { calls.push("model"); return "hello"; } });
  const boot = () => open(t, { blobStore, spilloverThresholdBytes: 10_000, outboxDispatcher: () => { calls.push("message"); } });

  let rt = await boot();
  let asked = 0;
  const { flush } = rt.storage;
  rt.storage.flush = () => (++asked > 1 ? Promise.reject(fenced) : flush!());
  await assert.rejects(rt.start(Ask, {}, { executionId: "job" }), isFenced);

  rt = await boot();
  rt.runtime.outbox.enqueue("job", { idempotencyKey: "job:1", targetKind: "webhook", targetRef: "https://hooks.example.test/a", payload: 1 });
  refuseFlush(rt);
  await assert.rejects(rt.runtime.alarm(), isFenced);

  rt = await boot();
  await rt.start(Big, {}, { executionId: "job" });
  assert.ok(Number(rt.storage.get("SELECT COUNT(*) AS n FROM _premier_blobs")?.n) > 0);
  assert.deepEqual(calls, ["delete"]); // a blob the run itself replaced
  calls.length = 0;
  refuseFlush(rt);
  await assert.rejects(rt.runtime.pruneTerminalExecutionsAsync(rt.clock.now() + 1), isFenced);
  assert.deepEqual(calls, []);
});

const keyRing = { activeKid: "k1", keys: { k1: "output-gate-hmac-key-0123456789abcd" } };
const results: Record<string, (runtime: PremierCellRuntime, wf: CompiledWorkflow, token: string) => Promise<unknown>> = {
  startAndDrive: (r, wf) => r.startAndDrive("new", wf, {}),
  driveTurn: (r) => r.driveTurn("job"),
  "dispatchAndDrive, no wait for it": (r) => r.dispatchAndDrive("job", "other", 1),
  "dispatchAndDrive, the last wait": (r) => r.dispatchAndDrive("job", "go", 1),
  "dispatchAndDrive, a build without terminal plans": (r) => r.dispatchAndDrive("job", "go", 1),
  dispatchWaitingBatch: (r) => r.dispatchWaitingBatch([{ executionId: "job", eventName: "go", payload: 1 }]),
  getExecutionStateAsync: (r) => r.getExecutionStateAsync("job"),
  mintWaitEventCapability: (r) => r.mintWaitEventCapability("job", "root", keyRing),
  deliverCapabilityEvent: (r, _wf, token) => r.deliverCapabilityEvent("job", "root", token, 1, keyRing),
  upgradeExecution: (r, wf) => r.upgradeExecution("job", wf),
  pruneTerminalExecutionsAsync: (r) => r.pruneTerminalExecutionsAsync(0),
  alarm: (r) => r.alarm(),
  flushAlarms: (r) => r.flushAlarms(),
};
for (const [name, call] of Object.entries(results)) {
  test(`${name} answers only once what it read or wrote is durable`, async (t) => {
    const { Job } = await load(`
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        const answer = await ctx.waitEvent("w", "go");
        return await ctx.step("use", () => answer);
      });`);
    const rt = await open(t);
    await rt.start(name.endsWith("without terminal plans") ? { ...Job, terminalSteps: undefined } : Job, {}, { executionId: "job" });
    const { token } = name === "deliverCapabilityEvent" ? await rt.runtime.mintWaitEventCapability("job", "root", keyRing) : { token: "" };
    refuseFlush(rt);
    await assert.rejects(call(rt.runtime, Job, token), isFenced);
  });
}

for (const outcome of ["the receipt of the last call", "the retry of a turn that failed"]) {
  test(`${outcome} is durable before the host hears of it`, async (t) => {
    let calls = 0;
    const { Job } = await load(`
      export const Job = premier.durable({ name: "job" }, async (ctx) => {
        const answer = await ctx.waitEvent("w", "go");
        return await ctx.step("charge", () => charge(answer));
      });`, { charge: () => ++calls });
    const rt = await open(t);
    await rt.start(Job, {}, { executionId: "job" });
    if (outcome !== "the receipt of the last call") {
      rt.storage.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON _premier_executions
        WHEN NEW.status = 'COMPLETED' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    }
    refuseFlush(rt, () => calls === 1);
    await assert.rejects(rt.runtime.dispatchAndDrive("job", "go", 1), isFenced);
    assert.equal(calls, 1);
  });
}

test("compacted generations are announced once they are durable", async (t) => {
  const { Job } = await load(`
    export const Job = premier.durable({ name: "job" }, async (ctx, n) => {
      await ctx.step("tick", () => n);
      if (n < 2) await ctx.continueAsNew(n + 1);
      return n;
    });`);
  const seen: string[] = [];
  const rt = await open(t, { onLifecycleEvent: (event) => { seen.push(event.type); } });
  await rt.start(Job, 0, { executionId: "job" });
  seen.length = 0;
  refuseFlush(rt);
  await assert.rejects(rt.runtime.reapGenerationsChunk(), isFenced);
  assert.deepEqual(seen, []);
});

test("a restore is acknowledged, announced and resumed only once each stage is durable", async (t) => {
  const { storage } = createMockCloudflareDoState();
  t.after(() => storage.close());
  let unflushed = false;
  for (const name of ["run", "transactionSync"] as const) {
    const write = storage[name].bind(storage) as (...args: unknown[]) => unknown;
    (storage as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { unflushed = true; return write(...args); };
  }
  storage.flush = async () => { await tick(); unflushed = false; };
  const log: string[] = [];
  const outside = (name: string) => { log.push(unflushed ? `${name} too early` : name); };
  const restore = { restoreId: "r1", tenantId: "t1", cellId: "c1", targetTs: 1, bookmark: "b", preRestoreBootEpoch: 0, createdAtMs: 1, appliedAtMs: null };
  let tenantState: "ACTIVE" | "SHREDDED" = "ACTIVE";
  const runtime = new PremierCellRuntime({
    storage, clock: { now: () => 1_750_000_000_000 }, tenantId: "t1", doId: "c1",
    tenantKeyRegistry: {
      coldBootCheck: () => ({ tenantId: "t1", tenantState, jurisdiction: "global", activeKeyVersion: 1, keyVersions: [], pendingRestore: restore }),
      markRestoreApplied: () => outside("acknowledged"),
      attestCellMinActiveKid: () => outside("attested"),
    },
  });
  await runtime.coldBootSync();
  outside("paused");
  assert.equal(runtime.opMode, "RESTORED_PAUSED");
  await runtime.resumeFromRestoredPaused({
    verifyBundlePresent: () => true,
    rekeyLocalAeadTables: () => (storage.run("UPDATE _premier_meta SET value = value"), 1),
    emitVersionPresenceSnapshot: () => outside("announced"),
  });
  outside("resumed");
  tenantState = "SHREDDED";
  await assert.rejects(runtime.coldBootSync(), { code: "PREMIER_E_TENANT_SHREDDED" });
  outside("shredded");
  assert.deepEqual(log, ["acknowledged", "paused", "announced", "attested", "acknowledged", "resumed", "shredded"]);
});

test("the gated mode fails loudly when an engine does not wait", () => {
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const run = (sabotage: string) => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { load } from ${url("./helpers.ts")};
    import { createTestRuntime } from ${url("../../../packages/testing/src/index.ts")};
    const { Job } = await load('export const Job = premier.durable({ name: "job" }, async (ctx) => await ctx.step("a", () => 1));');
    const rt = await createTestRuntime({ gated: true, handlers: { undo() {} } });
    ${sabotage}
    console.log((await rt.start(Job, {})).status().status);`], { encoding: "utf8" });
  assert.match(run("").stdout, /COMPLETED/);
  const bad = run("rt.storage.flush = () => undefined;");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /step "a" ran before the writes it depends on were durable/);
  const child = run("await rt.runtime.flushAlarms(); await (async () => { await 0; rt.runtime.startExecution('child', Job, {}); })(); rt.runtime.handlers.undo();");
  assert.match(child.stderr, /compensation "undo" ran before/, "a commit made by a child branch counts for its parent");
});
