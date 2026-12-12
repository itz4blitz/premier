// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { premier } from "../../../packages/core/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "./harness.ts";

async function compile(body: string, params = "") {
  const { mod, envelope } = await compileSource(`
    export const W = premier.durable({ name: "order" }, async (ctx${params}) => {
      ${body}
    });
  `);
  assert.ok(mod?.W, JSON.stringify(envelope.diagnostics));
  return mod.W;
}

test("a cold start cannot hand a previously accepted input to an incompatible first step", async () => {
  const previous = await compile('return await ctx.step("capture", () => input.amount);', ", input: { amount: number }");
  const next = await compile('return await ctx.step("capture", () => input.amount.toUpperCase());', ", input: { amount: string }");
  const rt = await createTestRuntime();
  try {
    rt.runtime.startExecution("first", previous, { amount: 2500 });
    rt.runtime.register(next);
    await rt.simulateEviction();
    const state = await rt.runtime.driveTurn("first");
    assert.equal(state?.error?.code, "PREMIER_E_VERSION_MISMATCH");
    rt.runtime.registerVersion(previous);
    assert.equal((await rt.runtime.driveTurn("first"))?.result, 2500);
  } finally {
    rt.close();
  }
});

test("ignored optional start properties remain compatible while accessed ones are checked", async () => {
  const hash = async (value: string, key: string) => {
    const wf = await compile(`return await ctx.step("use", () => ${value});`, `, input: { amount: number; note?: ${key} }`);
    return wf.replayPlanHash;
  };
  assert.equal(await hash("input.amount", "string"), await hash("input.amount", "number"));
  for (const expr of ["input.note", "input['note']", "input"]) {
    assert.notEqual(await hash(expr, "string"), await hash(expr, "number"), expr);
  }
});

test("a rollback-only capture keeps its type after the main frame drops it", async () => {
  const source = (ty: string, value: string) => `
    const ref: ${ty} = ${value};
    ctx.onRollback("release", () => ${ty === "number" ? "ref.toFixed()" : "ref.toUpperCase()"}, null);
    await ctx.sleep("approval", "1h");
    throw new Error("declined");
  `;
  const previous = await compile(source("number", "25"));
  const next = await compile(source("string", "'25'"));
  const rt = await createTestRuntime();
  try {
    const handle = await rt.start(previous, {});
    assert.equal(handle.status()?.waitKind, "Sleep");
    rt.runtime.register(next);
    await rt.simulateEviction(handle);
    await rt.clock.advance("2h");
    const state = await rt.runtime.driveTurn(handle.executionId);
    assert.equal(state?.error?.code, "PREMIER_E_VERSION_MISMATCH");
    rt.runtime.registerVersion(previous);
    assert.equal((await rt.runtime.driveTurn(handle.executionId))?.error?.message, "declined");
  } finally {
    rt.close();
  }
});

test("a frame lens cannot silently reinterpret a separately stored undo receipt", async t => {
  const previous = await compile(`
    await ctx.step("hold", {run: () => 25, compensate: receipt => receipt.toFixed()});
    await ctx.sleep("wait", "1h");
    throw new Error("declined");
  `);
  const next = await compile(`
    await ctx.step("hold", {run: () => "25", compensate: receipt => receipt.toUpperCase()});
    await ctx.sleep("wait", "1h");
    throw new Error("declined");
  `);
  let called = false;
  const rt = await createTestRuntime({
    upgradeLenses: [premier.upgrade({ workflow: "order", from: previous.replayPlanHash!, to: next.replayPlanHash! }, slots => {
      called = true;
      return slots;
    })],
  });
  t.after(() => rt.close());
  const order = await rt.start(previous, {});
  assert.equal(order.status()?.waitKind, "Sleep");
  rt.runtime.register(next);
  await rt.simulateEviction(order);
  await rt.clock.advance("2h");
  const state = await rt.runtime.driveTurn(order.executionId);
  assert.equal(called, false);
  assert.equal(state?.status, "BLOCKED");
  assert.equal(state?.error?.code, "PREMIER_E_UPGRADE_FAILED");
  assert.equal(rt.storage.get("SELECT replay_plan_hash FROM _premier_executions")?.replay_plan_hash, previous.replayPlanHash);
  rt.runtime.registerVersion(previous);
  assert.equal((await rt.runtime.driveTurn(order.executionId))?.error?.message, "declined");
  assert.equal(rt.storage.get("SELECT status FROM _premier_compensations")?.status, "EXECUTED");
});

test("the deployment contract tracks persisted rollback arguments and unnamed operation results", async () => {
  for (const operation of [
    (value: string) => `await ctx.step("hold", { run: () => ${value}, compensate: receipt => String(receipt) });`,
    (value: string) => `ctx.onRollback("hold", receipt => String(receipt), ${value});`,
    (value: string) => `const receipt = await ctx.step("hold", () => ${value}); String(receipt);`,
    (value: string) => `String((await ctx.step("hold", () => ${value})) + 1);`,
  ]) {
    const run = (value: string) => compile(operation(value) + ' await ctx.sleep("wait", "1h");');
    const number = await run("1");
    const otherNumber = await run("2");
    const text = await run("'1'");
    assert.equal(number.replayPlanHash, otherNumber.replayPlanHash, operation("1"));
    assert.notEqual(number.replayPlanHash, text.replayPlanHash, operation("1"));
  }
});
