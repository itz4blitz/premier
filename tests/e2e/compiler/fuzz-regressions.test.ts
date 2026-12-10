// SPDX-License-Identifier: MIT OR Apache-2.0
// One test per defect that scripts/fuzz-differential.ts found, reduced to the smallest program that shows it.

import test from "node:test";
import assert from "node:assert/strict";
import { assertRefused, assertSameAsNative } from "./harness.ts";

test("do-while: `continue` starts a new iteration, so a step after it runs again instead of returning the last result", async () => {
  // Seed 84. The step key includes the loop iteration; `continue` jumped to the condition without counting one.
  const body = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const seen = [];
      let d = 0;
      do {
        d++;
        seen.push(await ctx.step("s", () => d * 10));
        if (d < 9) continue;
        seen.push("unreached");
      } while (d < 3);
      return seen;
    });`,
    {},
  );
  assert.deepEqual(body, { ok: true, value: [10, 20, 30], steps: ["s", "s", "s"] });

  const condition = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      let t = "";
      let d = 0;
      do {
        d++;
        try { if (d !== 9) continue; } finally { t += "f"; }
        t += "unreached";
      } while ((await ctx.step("c", () => d)) < 2);
      return t;
    });`,
    {},
  );
  assert.deepEqual(condition, { ok: true, value: "ff", steps: ["c", "c"] });
});

test("finally: a break or continue that stays inside the finally block is allowed, one that leaves it is refused", async () => {
  // `break` here leaves the switch, not the finally.
  const out = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx, input) => {
      let t = "";
      try { await ctx.step("a", () => 1); } finally {
        switch (input.n) { case 1: t += "one"; break; default: t += "other"; }
        M: for (let j = 0; j < 3; j++) { for (let k = 0; k < 3; k++) { t += k; if (k === 1) continue M; if (j === 1) break M; } }
        t += "f";
      }
      return t;
    });`,
    { n: 1 },
  );
  assert.deepEqual(out, { ok: true, value: "one010f", steps: ["a"] });

  // A label outside the finally is a way out of it, from however deep inside.
  for (const jump of ["break L", "continue L"]) {
    const d = await assertRefused(
      `export const W = premier.durable({ name: "w" }, async (ctx) => {
        L: for (let i = 0; i < 2; i++) {
          try { await ctx.step("a", () => 1); } finally {
            for (let j = 0; j < 2; j++) { ${jump}; }
          }
        }
      });`,
      "PREMIER_E231",
    );
    assert.equal(d.start.line, 3); // zero-based: the line of the jump
  }
  // `continue` inside a switch still needs a loop inside the finally.
  await assertRefused(
    `export const W = premier.durable({ name: "w" }, async (ctx, input) => {
      for (let i = 0; i < 2; i++) {
        try { await ctx.step("a", () => 1); } finally {
          switch (input.n) { default: continue; }
        }
      }
    });`,
    "PREMIER_E231",
  );
});
