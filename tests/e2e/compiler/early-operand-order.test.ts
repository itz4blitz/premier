// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { assertSameAsNative, compileSource } from "./harness.ts";

const workflow = (body: string) => `
  function collect(...values: unknown[]) { return values; }
  export const W = premier.durable({ name: "w" }, async (ctx, input: any) => {
    ${body}
  });`;

// assertSameAsNative compares the step log and result both with and without eviction at every step.
test("a missing method receiver throws before any argument or step, after evaluating the key", async () => {
  const outcome = await assertSameAsNative(workflow(`
    const trace: string[] = [];
    const buckets: Record<string, number[]> = {};
    try {
      buckets["west"].push((trace.push("arg"), await ctx.step("charge", () => 10)));
    } catch { trace.push("missing"); }
    try {
      input.items[(trace.push("key"), await ctx.step("key", () => "push"))](
        (trace.push("arg2"), await ctx.step("charge-again", () => 20))
      );
    } catch { trace.push("null"); }
    // Calling a non-function on a present receiver throws only AFTER evaluating its arguments.
    try { input.invalid.push(await ctx.step("allowed", () => 30)); }
    catch { trace.push("not callable"); }
    return trace;
  `), { items: null, invalid: {} });
  assert.deepEqual(outcome, { ok: true, value: ["missing", "key", "null", "not callable"], steps: ["key", "allowed"] });
});

test("spreads consume the iterable or copy own values before later operands change the source", async () => {
  const outcome = await assertSameAsNative(workflow(`
    const a = [1, 2];
    const list = [...a, a.pop(), await ctx.step("end", () => 3)];
    const job = { remaining: 2, nested: { n: 0 } };
    const snapshot = { ...job, previous: job.remaining--, n: ++job.nested.n, receipt: await ctx.step("receipt", () => "ok") };
    const args = collect(...a, a.pop(), await ctx.step("arg", () => 4));
    return { list, snapshot, args };
  `), {});
  assert.deepEqual(outcome, {
    ok: true,
    value: {
      list: [1, 2, 2, 3],
      snapshot: { remaining: 2, nested: { n: 1 }, previous: 2, n: 1, receipt: "ok" },
      args: [1, 1, 4],
    },
    steps: ["end", "receipt", "arg"],
  });
});

test("replay hashes distinguish ordinary operands, spread snapshots and template strings", async () => {
  const hash = async (expression: string) => {
    const { mod, envelope } = await compileSource(workflow(`return ${expression};`));
    assert.ok(mod?.W.replayPlanHash, JSON.stringify(envelope.diagnostics));
    return mod.W.replayPlanHash;
  };
  const ordinary = await hash('[input.items, await ctx.step("end", () => 1)]');
  const elements = await hash('[...input.items, await ctx.step("end", () => 1)]');
  const properties = await hash('{ ...input.items, value: await ctx.step("end", () => 1) }');
  const template = await hash('`${input.items}:${await ctx.step("end", () => 1)}`');
  // Opaque results retain the historical shape-only hash. A newly known receipt
  // type must block an exchange with a pre-typed deployment.
  const unknown = await hash('[input.items, await ctx.step("end", () => 1 as unknown)]');
  assert.equal(unknown, "rplan:c542429e1c2ab55b1703c7ef0800c425");
  assert.notEqual(ordinary, unknown);
  assert.equal(new Set([ordinary, elements, properties, template]).size, 4);
  assert.equal(ordinary, await hash('[input.items, await ctx.step("end", () => 2)]'));
  assert.equal(template, await hash('`${input.items}:${await ctx.step("end", () => 2)}`'));
  assert.equal(elements, await hash('collect(...input.items, await ctx.step("end", () => 1))'));
});

test("a failed template conversion skips the next step, including after an earlier resume", async () => {
  const outcome = await assertSameAsNative(workflow(`
    const log: string[] = [];
    try { return \`\${input.order}:\${await ctx.step("charge", () => 10)}\`; }
    catch { log.push("invalid order"); }
    try { return \`\${await ctx.step("load", () => input.order)}:\${await ctx.step("retry", () => 20)}\`; }
    catch { log.push("invalid receipt"); }
    return log;
  `), { order: { toString: null } });
  assert.deepEqual(outcome, { ok: true, value: ["invalid order", "invalid receipt"], steps: ["load"] });
});

test("template substitutions convert once before later mutations and keep earlier reads intact", async () => {
  const outcome = await assertSameAsNative(workflow(`
    let count = 0;
    const item = { toString() { count++; return "item"; } };
    const read = [count, \`\${item}:\${await ctx.step("read", () => count)}\`, count];
    const ids = [1, 2];
    return [read, \`\${ids}:\${ids.pop()}:\${await ctx.step("end", () => 3)}\`];
  `), {});
  assert.deepEqual(outcome, { ok: true, value: [[0, "item:1", 1], "1,2:2:3"], steps: ["read", "end"] });
});

test("an invalid spread throws before subsequent arguments, including after a previous resume", async () => {
  const outcome = await assertSameAsNative(workflow(`
    const log: string[] = [];
    try { collect(...input.items, await ctx.step("call", () => 1)); }
    catch { log.push("call"); }
    try { return [...(await ctx.step("load", () => input.items)), await ctx.step("array", () => 2)]; }
    catch { log.push("array"); }
    const row = { ...input.items, label: await ctx.step("object", () => "ok") };
    return { log, row };
  `), { items: null });
  assert.deepEqual(outcome, { ok: true, value: { log: ["call", "array"], row: { label: "ok" } }, steps: ["load", "object"] });
});

test("a spread getter runs once between earlier and later reads, before the checkpoint", async () => {
  const outcome = await assertSameAsNative(workflow(`
    let count = 0;
    const props = { get value() { return ++count; } };
    return { before: count, ...props, after: count, recorded: await ctx.step("read", () => count) };
  `), {});
  assert.deepEqual(outcome, { ok: true, value: { before: 0, value: 1, after: 1, recorded: 1 }, steps: ["read"] });
});

test("a computed key converts once before arguments and retains the original receiver", async () => {
  const outcome = await assertSameAsNative(workflow(`
    const trace: string[] = [];
    const items: number[] = [];
    const key = { toString() { trace.push("key"); return "push"; } };
    items[key as any]((trace.push("arg"), await ctx.step("write", () => trace.length)));
    return { items, trace };
  `), {});
  assert.deepEqual(outcome, { ok: true, value: { items: [2], trace: ["key", "arg"] }, steps: ["write"] });
});
