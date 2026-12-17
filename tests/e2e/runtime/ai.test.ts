// SPDX-License-Identifier: MIT OR Apache-2.0
// durableGenerate: the model output is stored once per call site, every provider call has a ledger row,
// and the provider is given the model and schema the workflow asked for.

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { durableGenerate } from "../../../packages/ai/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { crash, load, STORED } from "./helpers.ts";

type Rt = Awaited<ReturnType<typeof createTestRuntime>>;

test("AI reservations belong to one execution even with delimiter-like IDs and labels", async (t) => {
  const { A, B } = await load(`
    export const A = premier.durable({ name: "model-a" }, async ctx =>
      await durableGenerate(ctx, "ship:g1:root:1:0:bill", { maxCostNanos: 100n, provider: llm }));
    export const B = premier.durable({ name: "model-b" }, async ctx =>
      await durableGenerate(ctx, "bill", { maxCostNanos: 100n, provider: llm }));
  `, { durableGenerate, llm: async () => ({ output: "ok", costNanos: 1n }) });
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  for (const [wf, executionId] of [[A, "order"], [B, "order:g1:root:1:0:ship"]] as const) {
    const h = await rt.start(wf, {}, { executionId });
    assert.equal(await h.result(), "ok");
    assert.equal(rt.storage.get("SELECT settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?", [executionId])?.settled_nanos, "1");
  }
});
const ledger = (rt: Rt) =>
  rt.storage.all(`SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger ORDER BY created_at_ms, entry_id`).map((r) => ({ ...r }));

test("F11: a model output is stored where it is produced: no second provider call after a crash, at root level or inside ctx.all", async () => {
  const T = { calls: 0 };
  const llm = async () => ({ output: `text#${++T.calls}`, costNanos: 100n });
  const api = { slow: async () => { await delay(10); return 1; } };
  const mod = await load(
    `export const Root = premier.durable({ name: "rt-ai-root" }, async (ctx) => {
      const text = await durableGenerate(ctx, "draft", { prompt: "hi", maxCostNanos: 1000n, provider: llm });
      const n = await ctx.step("side", () => 1);
      return { text, n };
    });
    export const Fan = premier.durable({ name: "rt-ai-all" }, async (ctx) => {
      const [text, n] = await ctx.all([
        durableGenerate(ctx, "draft", { prompt: "hi", maxCostNanos: 1000n, provider: llm }),
        ctx.step("side", () => api.slow()),
      ]);
      return { text, n };
    });`,
    { durableGenerate, llm, api },
  );
  for (const [wf, point] of [[mod.Root, "after-generate:draft"], [mod.Root, "before-step:side"], [mod.Fan, "after-step:side"]] as const) {
    T.calls = 0;
    const rt = await createTestRuntime({ gated: STORED }); // no second call only once the output is stored
    rt.setCrashHook(point, crash);
    const h = await rt.start(wf, {});
    assert.equal(h.status()?.status, "RUNNING", `${wf.name} ${point}: the crash hook fired`);
    assert.equal(T.calls, 1);
    await rt.simulateEviction(h);
    assert.deepEqual(h.status()?.result, { text: "text#1", n: 1 }, `${wf.name} ${point}`);
    assert.equal(T.calls, 1, `${wf.name} ${point}: the provider is not called again`);
    assert.deepEqual(ledger(rt), [{ status: "SETTLED", reserved_nanos: "1000", settled_nanos: "100" }]);
    rt.close();
  }
});

test("F11: the ledger has a row for every provider call, and the budget counts a call whose cost was never reported", async () => {
  const T = { calls: 0 };
  // The first call never returns: the isolate dies while the request is in flight.
  const llm = () => (++T.calls === 1 ? new Promise(() => {}) : Promise.resolve({ output: "text", costNanos: 100n }));
  const mod = await load(
    `export const Fan = premier.durable({ name: "rt-ai-ledger" }, async (ctx) => {
      const [text] = await ctx.all([
        durableGenerate(ctx, "draft", { maxCostNanos: 1000n, provider: llm }),
        ctx.step("side", () => 1),
      ]);
      const more = await durableGenerate(ctx, "more", { maxCostNanos: 1000n, provider: llm });
      return { text, more };
    });`,
    { durableGenerate, llm },
  );
  const rt = await createTestRuntime({ maxBudgetNanos: 2050n });
  rt.setCrashHook("after-step:side", crash);
  const h = await rt.start(mod.Fan, {});
  assert.equal(T.calls, 1);
  await rt.simulateEviction(h);
  assert.deepEqual(ledger(rt), [
    { status: "RESERVED", reserved_nanos: "1000", settled_nanos: "0" },
    { status: "SETTLED", reserved_nanos: "1000", settled_nanos: "100" },
  ]);
  // "draft" was asked again because the first call left no output. "more" is refused before it is made:
  // 1000 (never reported, counted at worst case) + 100 + a further 1000 is over the 2050 cap.
  assert.equal(T.calls, 2);
  assert.equal(h.status()?.status, "FAILED");
  assert.equal(h.status()?.error?.code, "PREMIER_E_AI_BUDGET_EXCEEDED");
  rt.close();
});

test("F11: a call that reports no cost stays in the ledger at its worst case", async () => {
  const mod = await load(
    `export const One = premier.durable({ name: "rt-ai-nocost" }, async (ctx) => {
      return await durableGenerate(ctx, "draft", { maxCostNanos: 700n });
    });`,
    { durableGenerate },
  );
  const rt = await createTestRuntime({ mockAi: { draft: "mocked" } });
  const h = await rt.start(mod.One, {});
  assert.equal(h.status()?.result, "mocked");
  assert.deepEqual(ledger(rt), [{ status: "AMBIGUOUS_ESTIMATE", reserved_nanos: "700", settled_nanos: "700" }]);
  rt.close();
});

test("F11: a provider failure is recorded: the workflow sees the same error after an eviction without a second call", async () => {
  const T = { calls: 0 };
  const llm = async () => { throw Object.assign(new Error(`overloaded #${++T.calls}`), { code: "E_OVERLOADED" }); };
  const mod = await load(
    `export const Failing = premier.durable({ name: "rt-ai-fail" }, async (ctx) => {
      try {
        return await durableGenerate(ctx, "draft", { maxCostNanos: 1000n, provider: llm });
      } catch (e) {
        return { isError: e instanceof Error, message: e.message, code: e.code };
      }
    });`,
    { durableGenerate, llm },
  );
  const rt = await createTestRuntime({ gated: STORED }); // no second call only once the failure is stored
  rt.setCrashHook("after-generate:draft", crash);
  const h = await rt.start(mod.Failing, {});
  assert.equal(h.status()?.status, "RUNNING", "the crash hook fired");
  await rt.simulateEviction(h);
  assert.deepEqual(h.status()?.result, { isError: true, message: "overloaded #1", code: "E_OVERLOADED" });
  assert.equal(T.calls, 1);
  assert.deepEqual(ledger(rt), [{ status: "AMBIGUOUS_ESTIMATE", reserved_nanos: "1000", settled_nanos: "1000" }]);
  rt.close();
});

test("F11: the provider is called with the model, prompt and schema of the call", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const llm = async (req: Record<string, unknown>) => { seen.push(req); return { output: "ok", costNanos: 1n }; };
  const SCHEMA = { type: "object", properties: { score: { type: "number" } } };
  const mod = await load(
    `export const Two = premier.durable({ name: "rt-ai-request" }, async (ctx) => {
      await durableGenerate(ctx, "explicit", { model: "model-x", prompt: "rate it", schema: SCHEMA, provider: llm });
      await durableGenerate(ctx, "defaulted", { prompt: "again", provider: llm });
      return "done";
    });`,
    { durableGenerate, llm, SCHEMA },
  );
  const rt = await createTestRuntime();
  const h = await rt.start(mod.Two, {});
  assert.equal(h.status()?.result, "done");
  assert.deepEqual(
    seen.map((r) => ({ model: r.model, prompt: r.prompt, schema: r.schema, maxCostNanos: r.maxCostNanos })),
    [
      { model: "model-x", prompt: "rate it", schema: SCHEMA, maxCostNanos: 500_000_000n },
      { model: "claude-sonnet-4-5", prompt: "again", schema: undefined, maxCostNanos: 500_000_000n },
    ],
  );
  rt.close();
});
