// SPDX-License-Identifier: MIT OR Apache-2.0
// return/break/continue run every finally they cross, a catch or finally reads the values native
// JavaScript would, and the checkpointed frame holds only what is still needed.

import test from "node:test";
import assert from "node:assert/strict";
import { assertRefused, assertSameAsNative, compileSource } from "./harness.ts";

const handler = (body: string, pre = "") => `${pre}\nexport const W = premier.durable({ name: "w" }, async (ctx, req) => {\n${body}\n});\n`;

// ---- abrupt completion through nested finally blocks ----

test("finally: return through two finally blocks runs both, innermost first", async () => {
  const out = await assertSameAsNative(
    handler(`
      try {
        try { await ctx.step("a", () => 1); return "inner"; }
        finally { await ctx.step("fin1", () => 1); }
      } finally { await ctx.step("fin2", () => 1); }
      return "end";`),
    {},
  );
  assert.deepEqual(out, { ok: true, value: "inner", steps: ["a", "fin1", "fin2"] });
});

test("finally: break and continue through two finally blocks run both, then go on", async () => {
  const out = await assertSameAsNative(
    handler(`
      const seen = [];
      for (const x of req.items) {
        try {
          try {
            await ctx.step("a" + x, () => x);
            if (x === 1) continue;
            if (x === 3) break;
            seen.push(x);
          } finally { await ctx.step("fin1-" + x, () => 1); }
        } finally { await ctx.step("fin2-" + x, () => 1); }
        seen.push("after" + x);
      }
      return seen;`),
    { items: [1, 2, 3, 4] },
  );
  assert.deepEqual(out, {
    ok: true,
    value: [2, "after2"],
    steps: ["a1", "fin1-1", "fin2-1", "a2", "fin1-2", "fin2-2", "a3", "fin1-3", "fin2-3"],
  });
});

test("finally: continue through a finally in a while loop starts a new iteration for its steps", async () => {
  // The loop counter that keys a step used to be bumped before the finally ran, so the next
  // iteration's finally step was taken for this one's and skipped.
  const out = await assertSameAsNative(
    handler(`
      let i = 0;
      const seen = [];
      while (i < 3) {
        i = i + 1;
        try { if (i === 1) continue; seen.push(i); }
        finally { seen.push(await ctx.step("fin", () => "fin" + i)); }
      }
      return seen;`),
    {},
  );
  assert.deepEqual(out, { ok: true, value: ["fin1", 2, "fin2", 3, "fin3"], steps: ["fin", "fin", "fin"] });
});

test("finally: labeled break, return from catch and plain finally blocks without steps", async () => {
  const out = await assertSameAsNative(
    handler(`
      const trace = [];
      outer: for (const x of req.items) {
        try {
          for (const y of req.items) {
            try {
              try { if (y === 2) break outer; trace.push("body" + x + y); }
              finally { trace.push("f1"); }
            } finally { trace.push("f2"); }
          }
        } finally { trace.push("f3"); }
      }
      try {
        try { throw new Error("boom"); }
        catch (e) { trace.push("caught"); return { trace, v: req.v }; }
        finally { trace.push("f4"); req.v = "changed"; }
      } finally { await ctx.step("last", () => 1); trace.push("f5"); }
      return "unreachable";`),
    { items: [1, 2], v: "kept" },
  );
  assert.deepEqual(out, { ok: true, value: { trace: ["body11", "f1", "f2", "f1", "f2", "f3", "caught", "f4", "f5"], v: "kept" }, steps: ["last"] });
});

test("finally: a try/finally inside a finally block does not end the pending return early", async () => {
  const out = await assertSameAsNative(
    handler(`
      try { return "r"; }
      finally {
        try { await ctx.step("x", () => 1); } finally { await ctx.step("y", () => 1); }
        await ctx.step("z", () => 1);
      }`),
    {},
  );
  assert.deepEqual(out, { ok: true, value: "r", steps: ["x", "y", "z"] });
});

test("finally: the returned value survives a checkpoint taken inside the finally, whatever its type", async () => {
  const out = await assertSameAsNative(
    handler(`
      try { return { big: 10n, at: new Date(5), none: undefined, list: new Set([1]) }; }
      finally { await ctx.step("fin", () => 1); }`),
    {},
  );
  assert.deepEqual(out, { ok: true, value: { big: 10n, at: new Date(5), none: undefined, list: new Set([1]) }, steps: ["fin"] });
});

test("finally: an exception still runs every finally, and one thrown by a finally replaces a pending return", async () => {
  const both = await assertSameAsNative(
    handler(`
      try { try { await ctx.step("a", () => { throw new Error("boom"); }); } finally { await ctx.step("fin1", () => 1); } }
      finally { await ctx.step("fin2", () => 1); }
      return "end";`),
    {},
  );
  assert.deepEqual(both, { ok: false, error: "boom", steps: ["a", "fin1", "fin2"] });

  // The throw is still pending while a finally block sleeps, and an eviction there does not lose it.
  const parked = await assertSameAsNative(
    handler(`
      try { await ctx.step("a", () => { throw new Error("boom"); }); }
      finally { await ctx.sleep("nap", "1s"); await ctx.step("fin", () => 1); }
      return "end";`),
    {},
  );
  assert.deepEqual(parked, { ok: false, error: "boom", steps: ["a", "fin"] });

  const replaced = await assertSameAsNative(
    handler(`
      let n = 0;
      while (n < 2) {
        n = n + 1;
        try {
          try { if (n === 1) return "first"; await ctx.step("second", () => { throw new Error("late"); }); }
          finally { if (n === 1) throw new Error("from-finally"); await ctx.step("fin", () => 1); }
        } catch (e) { if (n === 2) return "caught:" + e.message; }
      }
      return "end";`),
    {},
  );
  assert.deepEqual(replaced, { ok: true, value: "caught:late", steps: ["second", "fin"] });
});

// ---- liveness on exception edges ----

const BOOM = `function boom(): string { throw new Error("boom"); }`;

test("liveness: a variable assigned from an await that then throws keeps its old value in catch", async () => {
  const out = await assertSameAsNative(
    handler(
      `
      let x = "init";
      try { x = (await ctx.step("a", () => "new")) + boom(); }
      catch (e) { return x; }
      return "no-throw";`,
      BOOM,
    ),
    {},
  );
  assert.deepEqual(out, { ok: true, value: "init", steps: ["a"] });
});

test("liveness: finally and an outer catch read values a throwing block was about to overwrite", async () => {
  const out = await assertSameAsNative(
    handler(
      `
      let a = "a0";
      let b = "b0";
      try {
        try {
          const first = await ctx.step("one", () => "one");
          a = (await ctx.step("two", () => first)) + boom();
          b = "unreached";
        } finally { b = b + "+fin:" + a; await ctx.step("fin", () => 1); }
      } catch (e) { return { a, b, msg: e.message }; }
      return "no-throw";`,
      BOOM,
    ),
    {},
  );
  assert.deepEqual(out, { ok: true, value: { a: "a0", b: "b0+fin:a0", msg: "boom" }, steps: ["one", "two", "fin"] });
});

test("liveness: a suspend result is defined by the resume, so it is not kept before or around it", async () => {
  const src = handler(`
      let n = 0;
      for (const id of req.ids) {
        const big = await ctx.step("fetch", () => ({ ok: true, id }));
        if (big.ok) n = n + 1;
        await ctx.sleep("pause", "1m");
      }
      return n;`);
  const out = await assertSameAsNative(src, { ids: [1, 2] });
  assert.deepEqual(out, { ok: true, value: 2, steps: ["fetch", "fetch"] });
  // The compiler's report lists what each checkpoint keeps; the compiled module does not carry it.
  const { envelope } = await compileSource(src);
  const report = envelope.data as { functions: { checkpoints: { label: string; live_slots: string[] }[] }[] };
  const live = Object.fromEntries(report.functions[0]!.checkpoints.map((c) => [c.label, c.live_slots]));
  assert.equal(live.pause.includes("big"), false, `big is dead at the sleep: ${live.pause}`);
  assert.equal(live.fetch.includes("big"), false, `big does not exist before its own step: ${live.fetch}`);
  assert.equal(live.pause.includes("n"), true);
});

// ---- what is in the frame when the runtime encodes it ----

test("frame: a local arrow helper that is dead at every checkpoint does not stop the workflow", async () => {
  const after = await assertSameAsNative(
    handler(`
      const x = await ctx.step("a", () => 1);
      const fmt = (v: number) => "v=" + v;
      return fmt(x);`),
    {},
  );
  assert.deepEqual(after, { ok: true, value: "v=1", steps: ["a"] });

  const before = await assertSameAsNative(
    handler(`
      const fmt = (v: number) => "v=" + v;
      const s = fmt(1);
      const x = await ctx.step("a", () => 2);
      await ctx.sleep("nap", "1s");
      return s + x;`),
    {},
  );
  assert.deepEqual(before, { ok: true, value: "v=12", steps: ["a"] });

  const inLoop = await assertSameAsNative(
    handler(`
      const out = [];
      for (const id of req.ids) {
        const fmt = () => "id" + id;
        out.push(fmt());
        await ctx.sleep("pause", "1s");
        try { out.push(await ctx.step("s", () => id)); } finally { out.push("f"); }
      }
      return out;`),
    { ids: [1, 2] },
  );
  assert.deepEqual(inLoop, { ok: true, value: ["id1", 1, "f", "id2", 2, "f"], steps: ["s", "s"] });
});

test("frame: a helper that is live across a checkpoint is refused by the compiler's own liveness", async () => {
  const across = await assertRefused(
    handler(`
      const fmt = (v: number) => "v=" + v;
      const x = await ctx.step("a", () => 1);
      return fmt(x);`),
    "PREMIER_E301",
  );
  assert.match(across.message, /fmt/);
  assert.equal(across.start.line, 4, "points at the suspension that would checkpoint it");

  // The step callback runs after the frame was encoded, so a helper it calls is in that frame.
  const insideStep = await assertRefused(
    handler(`
      const fmt = (v: number) => "v=" + v;
      return await ctx.step("a", () => fmt(1));`),
    "PREMIER_E301",
  );
  assert.match(insideStep.message, /fmt/);

  // Around a loop: the use is textually before the sleep, but the next iteration reads it again.
  const aroundLoop = await assertRefused(
    handler(`
      const fmt = (v: number) => "v=" + v;
      const out = [];
      for (const id of req.ids) { out.push(fmt(id)); await ctx.sleep("pause", "1s"); }
      return out;`),
    "PREMIER_E301",
  );
  assert.match(aroundLoop.message, /fmt/);
});
