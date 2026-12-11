// SPDX-License-Identifier: MIT OR Apache-2.0
// Regression tests for @premierdev/testing: its storage and Durable Object stand-ins, and the crash-safety fuzzer.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileFile } from "../src/index.ts";
import { createMockCloudflareDoState, createTestRuntime, verifyCrashSafety } from "../../testing/src/index.ts";
import type { CompiledWorkflow } from "../../runtime/src/index.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "premier-harness-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let files = 0;
async function load(source: string): Promise<Record<string, CompiledWorkflow>> {
  const file = path.join(TMP, `w${++files}.cell.ts`);
  const out = path.join(TMP, `w${files}.compiled.ts`);
  fs.writeFileSync(file, source);
  const env = compileFile(file, out);
  assert.equal(env.ok, true, JSON.stringify(env.diagnostics));
  return (await import(pathToFileURL(out).href)) as Record<string, CompiledWorkflow>;
}

test("a nested transaction that throws loses only its own writes, in SQL and in kv", () => {
  const { storage, close } = createMockCloudflareDoState();
  storage.exec("CREATE TABLE t (v TEXT)");
  storage.transactionSync(() => {
    storage.run("INSERT INTO t VALUES ('outer')");
    storage.kv.put("outer", 1);
    assert.throws(() =>
      storage.transactionSync(() => {
        storage.run("INSERT INTO t VALUES ('inner')");
        storage.kv.put("inner", 2);
        throw new Error("inner");
      }),
    );
  });
  assert.deepEqual(storage.all("SELECT v FROM t").map((r) => r.v), ["outer"]);
  assert.deepEqual([storage.kv.get("outer"), storage.kv.get("inner")], [1, undefined]);
  close();
});

test("kv values and socket attachments are copies, not live references", () => {
  const state = createMockCloudflareDoState();
  const value = { n: 1 };
  state.storage.kv.put("k", value);
  value.n = 2;
  (state.storage.kv.get("k") as { n: number }).n = 3;
  assert.deepEqual(state.storage.kv.get("k"), { n: 1 });

  const ws = state.createMockSocket();
  const attachment = { n: 1 };
  ws.serializeAttachment(attachment);
  attachment.n = 2;
  (ws.deserializeAttachment() as { n: number }).n = 3;
  assert.deepEqual(ws.deserializeAttachment(), { n: 1 });
  state.close();
});

test("blockConcurrencyWhile runs one callback at a time, also after one that threw", async () => {
  const state = createMockCloudflareDoState();
  const log: string[] = [];
  const slow = state.blockConcurrencyWhile(async () => {
    await new Promise((r) => setTimeout(r, 10));
    log.push("first");
    throw new Error("first failed");
  });
  const fast = state.blockConcurrencyWhile(() => {
    log.push("second");
    return 2;
  });
  await assert.rejects(slow, /first failed/);
  assert.equal(await fast, 2);
  assert.deepEqual(log, ["first", "second"]);
  state.close();
});

test("simulateEviction resumes every execution with work left, not only the one passed", async () => {
  const { Job } = await load(`export const Job = premier.durable({ name: "evict-all" }, async (ctx) => await ctx.step("a", () => 1));\n`);
  const rt = await createTestRuntime();
  const crash = () => {
    throw Object.assign(new Error("boom"), { code: "INJECTED_CRASH" });
  };
  rt.setCrashHook("before-step:a", crash);
  const first = await rt.start(Job, null);
  rt.setCrashHook("before-step:a", crash);
  const second = await rt.start(Job, null);
  assert.deepEqual([first.status()?.status, second.status()?.status], ["RUNNING", "RUNNING"]);
  await rt.simulateEviction(first);
  assert.deepEqual([first.status()?.status, second.status()?.status], ["COMPLETED", "COMPLETED"]);
  rt.close();
});

test("verifyCrashSafety finds the steps, drives a workflow that waits, and compares values JSON cannot", async () => {
  const { Waits, Fan } = await load(`
export const Waits = premier.durable({ name: "fuzz-waits" }, async (ctx) => {
  const a = await ctx.step("a", () => 2n);
  await ctx.sleep("nap", "1d");
  const ok = await ctx.waitEvent("approval", "approve", { timeout: "7d" });
  const b = await ctx.step("b", () => new Map([["at", new Date(0)]]));
  if (!ok.yes) await ctx.step("never", () => 0);
  return { a, b, tags: new Set(["x"]) };
});
export const Fan = premier.durable({ name: "fuzz-fan" }, async (ctx) => await ctx.all([ctx.step("left", () => 1), ctx.step("right", () => 2)]));
`);
  await assert.rejects(verifyCrashSafety({ workflow: Waits, input: null }), /did not run to an end/);
  const report = await verifyCrashSafety({
    workflow: Waits,
    input: null,
    autoAdvanceTimers: true,
    onParked: async (rt, executionId) => {
      if (rt.runtime.getExecutionState(executionId)?.waitKind === "WaitEvent") await rt.deliverEvent({ executionId }, "approve", { yes: true });
    },
  });
  assert.equal(report.schedulesTested, 6); // "a" and "b"; "never" is on a branch no run takes
  assert.deepEqual(report.goldenResult, { a: 2n, b: new Map([["at", new Date(0)]]), tags: new Set(["x"]) });

  assert.equal((await verifyCrashSafety({ workflow: Fan, input: null })).schedulesTested, 6);
});

test("createTestRuntime passes the blob store, spillover limits and lifecycle options to the runtime", async () => {
  const { createInMemoryBlobStore } = await import("../../runtime/src/spillover.ts");
  const { Big } = await load(`export const Big = premier.durable({ name: "big" }, async (ctx) => { const s = await ctx.step("a", () => "x".repeat(4096)); await ctx.sleep("nap", "1h"); return s.length; });\n`);
  const blobStore = createInMemoryBlobStore();
  const events: string[] = [];
  const rt = await createTestRuntime({ blobStore, spilloverThresholdBytes: 1024, lifecycleEvents: "all", onLifecycleEvent: (e) => events.push(e.type), compensationBackoffMs: 5 });
  assert.equal(rt.runtime.compensationBackoffMs, 5);
  const h = await rt.start(Big, null);
  assert.ok(blobStore.size > 0, "a checkpoint over the threshold spilled to the blob store");
  await rt.simulateEviction(h);
  assert.equal(rt.runtime.blobStore, blobStore, "the runtime after an eviction keeps the options");
  await rt.clock.advance("1h");
  assert.equal(await h.result(), 4096);
  assert.ok(events.length > 0, "lifecycleEvents: all reaches onLifecycleEvent");
  rt.close();
});

test("after simulateEviction the old isolate can neither read nor write", async () => {
  const { Job } = await load(`export const Job = premier.durable({ name: "dead-reads" }, async (ctx) => await ctx.step("a", () => 1));\n`);
  const rt = await createTestRuntime();
  const h = await rt.start(Job, null);
  const old = rt.runtime.storage;
  assert.ok(old.get("SELECT 1 AS one"), "the live isolate reads");
  await rt.simulateEviction(h);
  for (const read of [() => old.get("SELECT 1"), () => old.all("SELECT 1"), () => old.kv.get("k")]) assert.throws(read, /isolate is gone/);
  assert.ok(rt.runtime.storage.get("SELECT 1 AS one"), "the new isolate reads");
  rt.close();
});

test("verifyCrashSafety crashes after a mutate and after a compensation when crashPhases asks for them", async () => {
  const { Saga } = await load(`
export const Saga = premier.durable({ name: "fuzz-saga" }, async (ctx) => {
  await ctx.mutate("init", (storage) => { storage.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)"); });
  await ctx.step("charge", { run: () => 1, compensate: () => {} });
  await ctx.step("ship", () => { throw new Error("out of stock"); });
});
`);
  const base = await verifyCrashSafety({ workflow: Saga, input: null });
  const full = await verifyCrashSafety({ workflow: Saga, input: null, crashPhases: ["before-step", "after-run", "after-step", "after-mutate", "after-comp"] });
  // One more schedule each for after-mutate:init and after-comp:compensate:charge.
  assert.equal(full.schedulesTested, base.schedulesTested + 2);
  const only = await verifyCrashSafety({ workflow: Saga, input: null, crashPhases: ["after-comp"] });
  assert.equal(only.schedulesTested, 1);
});
