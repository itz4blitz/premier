// SPDX-License-Identifier: MIT OR Apache-2.0
// The compiled module is complete (imports, helpers, other exports survive) and try/catch/finally
// regions cover every block lowered inside them.

import test from "node:test";
import assert from "node:assert/strict";
import { assertSameAsNative, compileSource, runCompiled, runNative } from "./harness.ts";

test("module: imports, consts, functions, types and other exports pass through in order", async () => {
  const lib = `export const stripe = { charge: (n: number) => ({ charged: n }) };\n`;
  const src = `
    import { stripe } from "./lib.ts";
    interface Req { amount: number }
    type Fee = number;
    const FEE: Fee = 30;
    function withFee(n: number): number { return n + FEE; }
    export const helperExport = 1;
    export const Pay = premier.durable({ name: "pay" }, async (ctx, req: Req) => {
      const r = await ctx.step("charge", () => stripe.charge(withFee(req.amount)));
      return { charged: r.charged, tag };
    });
    export const registry = [Pay];
    const tag = "after";
    export function describe() { return "pay:" + FEE; }
  `;
  const native = await assertSameAsNative(src, { amount: 12 }, { files: { "lib.ts": lib } });
  assert.deepEqual(native, { ok: true, value: { charged: 42, tag: "after" }, steps: ["charge"] });

  const { mod } = await compileSource(src, { "lib.ts": lib });
  const m = mod as unknown as { helperExport: number; registry: unknown[]; Pay: unknown; describe(): string };
  assert.equal(m.helperExport, 1);
  assert.equal(m.describe(), "pay:30");
  assert.equal(m.registry[0], m.Pay, "a statement after the durable declaration still sees it");
});

test("module: a durable declarator sharing a statement with other declarators is refused", async () => {
  const { envelope, exitCode } = await compileSource(`
    export const A = premier.durable({ name: "a" }, async (ctx) => { return 1; }), B = 2;
  `);
  assert.equal(envelope.ok, false);
  assert.equal(exitCode, 1);
  assert.equal(envelope.diagnostics[0].code, "PREMIER_E104");
});

const THROWS = `() => { throw new Error("boom"); }`;

test("try: a conditional step that throws is caught", async () => {
  const out = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx, req) => {
      let out = "none";
      try {
        if (req.go) { await ctx.step("a", ${THROWS}); }
        out = "no-throw";
      } catch (e) { out = "caught:" + e.message; }
      return out;
    });`,
    { go: true },
  );
  assert.deepEqual(out, { ok: true, value: "caught:boom", steps: ["a"] });
});

test("try: a throw after a step inside a loop is caught", async () => {
  const out = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const seen = [];
      try {
        for (const x of [1, 2, 3]) {
          const v = await ctx.step("s" + x, () => x);
          seen.push(v);
          if (x === 2) throw new Error("boom");
        }
      } catch (e) { return { caught: e.message, seen }; }
      return { seen };
    });`,
    null,
  );
  assert.deepEqual(out, { ok: true, value: { caught: "boom", seen: [1, 2] }, steps: ["s1", "s2"] });
});

test("try: finally runs when a conditional step throws", async () => {
  const out = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx, req) => {
      try {
        while (req.go) { await ctx.step("a", ${THROWS}); }
      } finally {
        await ctx.step("cleanup", () => 1);
      }
      return "unreachable";
    });`,
    { go: true },
  );
  assert.deepEqual(out, { ok: false, error: "boom", steps: ["a", "cleanup"] });
});

test("try: a conditional step that throws inside catch still runs that try's finally", async () => {
  const out = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx, req) => {
      try {
        throw new Error("first");
      } catch (e) {
        if (req.report) { await ctx.step("report", () => { throw new Error("report-failed"); }); }
      } finally {
        await ctx.step("cleanup", () => 1);
      }
      return "unreachable";
    });`,
    { report: true },
  );
  assert.deepEqual(out, { ok: false, error: "report-failed", steps: ["report", "cleanup"] });
});

test("try: nested regions with switch, labeled continue and steps resolve to the right handler", async () => {
  const src = `export const W = premier.durable({ name: "w" }, async (ctx, req) => {
    const log = [];
    outer: for (const n of req.items) {
      try {
        try {
          switch (n % 3) {
            case 0: { const z = await ctx.step("zero" + n, () => "z" + n); log.push(z); continue outer; }
            case 1: await ctx.step("one" + n, () => { throw new Error("inner" + n); });
            default: log.push("d" + n);
          }
        } catch (e) {
          log.push("c:" + e.message);
          if (n > 3) throw new Error("outer" + n);
        } finally {
          const f = await ctx.step("fin" + n, () => "f" + n);
          log.push(f);
        }
      } catch (e2) { log.push("o:" + e2.message); }
    }
    return log;
  });`;
  const out = await assertSameAsNative(src, { items: [0, 1, 2, 3, 4, 5] });
  assert.equal(out.ok, true);
  assert.deepEqual(out.steps, ["zero0", "fin0", "one1", "fin1", "fin2", "zero3", "fin3", "one4", "fin4", "fin5"]);
});

test("compiled run without the harness wrapper still reports an uncaught step error", async () => {
  const { mod } = await compileSource(
    `export const W = premier.durable({ name: "w" }, async (ctx) => { await ctx.step("a", ${THROWS}); });`,
  );
  assert.deepEqual(await runCompiled(mod!.W, null), { ok: false, error: "boom", steps: ["a"] });
});

test("module: relative imports still resolve when the output is written to another directory", async () => {
  const files = { "lib.ts": `export const stripe = { charge: (n: number) => ({ charged: n }) };\n` };
  const src = `
    import { stripe } from "./lib.ts";
    export { stripe as reexported } from "./lib.ts";
    export * from "./lib.ts";
    export const Pay = premier.durable({ name: "pay" }, async (ctx, req: { amount: number }) => {
      const a = await ctx.step("static", () => stripe.charge(req.amount).charged);
      const b = await ctx.step("dynamic", async () => (await import("./lib.ts")).stripe.charge(a + 1).charged);
      return [a, b];
    });
  `;
  const { envelope, mod } = await compileSource(src, files, "generated/deep/pay.compiled.ts");
  assert.equal(envelope.ok, true, JSON.stringify(envelope.diagnostics));
  const native = await runNative(src, { amount: 4 }, { files, exportName: "Pay" });
  assert.deepEqual(native, { ok: true, value: [4, 5], steps: ["static", "dynamic"] });
  assert.deepEqual(await runCompiled(mod!.Pay, { amount: 4 }, { evict: true }), native);
  assert.equal((mod as unknown as { reexported: unknown; stripe: unknown }).reexported, (mod as unknown as { stripe: unknown }).stripe);
});
