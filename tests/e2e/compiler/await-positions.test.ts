// SPDX-License-Identifier: MIT OR Apache-2.0
// `await` of a durable operation in any expression position: lowered positions behave like the
// plain-JavaScript run (same value, same step order, operands evaluated once and left to right),
// the rest are refused with a diagnostic instead of emitting an `await` the state machine cannot run.

import test from "node:test";
import assert from "node:assert/strict";
import { assertRefused, assertSameAsNative } from "./harness.ts";

test("computed object keys convert before durable effects even when conversion throws", async () => {
  const source = `
    export const W = premier.durable({ name: "w" }, async (ctx, input: { key: any }) => {
      try { return { [input.key]: await ctx.step("charge", () => 3) }; }
      catch { return "invalid key"; }
    });
  `;
  const invalid = await assertSameAsNative(source, { key: { toString: 42 } });
  assert.deepEqual(invalid.steps, []);
  await assertSameAsNative(source, { key: ["name"] });
});

// `note` records evaluation order in handler state, so an operand evaluated twice or late shows up.
const prelude = `
  function note(trace: string[], s: string): string { trace.push(s); return s; }
  function join(...parts: unknown[]): string { return parts.join("|"); }
`;
const durable = (body: string) => `${prelude}
  export const W = premier.durable({ name: "w" }, async (ctx, input: { n: number }) => {
    const trace: string[] = [];
    ${body}
  });
`;

test("object rest after resume reads excluded getters once and uses JS numeric keys", async () => {
  await assertSameAsNative(durable(`
    await ctx.step("start", () => 1);
    let hits = 0;
    const { x, 1e-7: small, ...rest } = { get x() { return ++hits; }, 1e-7: 4, y: 2 };
    return [x, hits, small, Object.keys(rest), rest.y];
  `), { n: 1 });
});

test("object bindings reject nullish values before computing properties after resume", async () => {
  await assertSameAsNative(durable(`
    await ctx.step("start", () => 1);
    try { const {} = null as any; } catch { trace.push("empty"); }
    try { const { ...rest } = undefined as any; trace.push(String(rest)); } catch { trace.push("rest"); }
    return trace;
  `), { n: 1 });
});

test("array bindings stop at the last requested element and densify sparse rest values", async () => {
  await assertSameAsNative(durable(`
    await ctx.step("start", () => 1);
    const it = new Set([1, 2, 3]).values();
    const [first] = it;
    const [head, ...rest] = [4, , 6];
    return [first, it.next().value, head, 0 in rest, rest[1]];
  `), { n: 1 });
});

test("nested array bindings and defaults advance iterators in binding order after resume", async () => {
  await assertSameAsNative(durable(`
    await ctx.step("start", () => 1);
    const it = new Set([undefined, 2, 3, 4]).values();
    const [first = it.next().value, second = first] = it;
    const pairs = new Set([[1, 2], [3, 4]]).values();
    const [[a, b]] = pairs;
    return [first, second, it.next().value, a, b, pairs.next().value];
  `), { n: 1 });
});

test("a synchronous for-of stops advancing its iterator on break after resume", async () => {
  await assertSameAsNative(durable(`
    await ctx.step("start", () => 1);
    const it = new Set([1, 2, 3]).values();
    for (const item of it) {
      trace.push(String(item));
      if (item === input.n) break;
    }
    return [trace, it.next().value];
  `), { n: 2 });
});

test("synchronous for-of closes on early return, unwinds finally and preserves loop scope", async () => {
  const source = `
    function* values(trace: string[]) {
      try { yield 1; trace.push("advanced"); yield 2; }
      finally { trace.push("closed"); }
    }
  ` + durable(`
    await ctx.step("start", () => 1);
    const item = "outer";
    try {
      for (const item of values(trace)) {
        if (item !== input.n) continue;
        trace.push(String(item));
        return trace;
      }
    } finally {
      trace.push(item);
    }
    await ctx.step("done", () => 2);
    return trace;
  `);
  for (const n of [1, 3]) await assertSameAsNative(source, { n });
});

test("nested defaults use lexical bindings, rest and outer slots across waits", async () => {
  await assertSameAsNative(durable(`
    await ctx.step("start", () => 1);
    const [a = input.n, { value: b = a + 1, ...other }, ...tail] =
      [undefined, { value: undefined, extra: 3 }, , 5] as any;
    await ctx.step("done", () => 2);
    return [a, b, other, 0 in tail, tail[1]];
  `), { n: 10 });
});

test("an awaited default never exhausts the unused tail of an iterator", async () => {
  await assertSameAsNative(`
    function* source(trace: string[]) {
      try { yield undefined; trace.push("unused"); yield 2; }
      finally { trace.push("closed"); }
    }
  ` + durable(`
    const [first = await ctx.step("default", () => 1)] = source(trace);
    return [first, trace];
  `), { n: 1 });
});

test("await: call arguments keep left-to-right order and run once", async () => {
  const native = await assertSameAsNative(
    durable(`
      const r = join(note(trace, "x"), await ctx.step("a", () => trace.length), note(trace, "z"), await ctx.step("b", () => trace.length));
      trace.push(String(Math.max(await ctx.step("c", () => 3), input.n)));
      return { r, trace };
    `),
    { n: 5 },
  );
  assert.deepEqual(native, { ok: true, value: { r: "x|1|z|2", trace: ["x", "z", "5"] }, steps: ["a", "b", "c"] });
});

test("await: method call on a computed receiver, and member access on the awaited value", async () => {
  const native = await assertSameAsNative(
    durable(`
      const box = { items: [] as number[] };
      const pick = (await ctx.step("a", () => ({ id: 7, tags: ["t0", "t1"] }))).tags[input.n];
      box.items.push(await ctx.step("b", () => 2));
      const n = [note(trace, "recv")].concat(await ctx.step("c", () => trace.length + "")).length;
      return { pick, items: box.items, n, trace };
    `),
    { n: 1 },
  );
  assert.deepEqual(native.ok && native.value, { pick: "t1", items: [2], n: 2, trace: ["recv"] });
});

test("await: optional chain on an awaited value", async () => {
  const src = durable(`
    const found = (await ctx.step("find", () => (input.n > 0 ? { user: { name: "ada" } } : null)))?.user.name ?? "nobody";
    return found;
  `);
  assert.deepEqual((await assertSameAsNative(src, { n: 1 })).ok && "ada", "ada");
  assert.deepEqual(await assertSameAsNative(src, { n: 0 }), { ok: true, value: "nobody", steps: ["find"] });
});

test("await: object and array literals, spreads and computed keys", async () => {
  const native = await assertSameAsNative(
    durable(`
      return {
        first: note(trace, "first"),
        a: await ctx.step("a", () => trace.length),
        list: [note(trace, "l0"), await ctx.step("b", () => trace.length), ...(await ctx.step("c", () => [8, 9]))],
        [await ctx.step("k", () => "key")]: note(trace, "last"),
        ...(await ctx.step("rest", () => ({ extra: trace.length }))),
      };
    `),
    { n: 0 },
  );
  assert.deepEqual(native, {
    ok: true,
    value: { first: "first", a: 1, list: ["l0", 2, 8, 9], key: "last", extra: 3 },
    steps: ["a", "b", "c", "k", "rest"],
  });
});

test("await: template literal, binary operators and conditions", async () => {
  const native = await assertSameAsNative(
    durable(`
      const text = \`\${note(trace, "p")}-\${await ctx.step("a", () => trace.length)}-\${await ctx.step("b", () => "B")}\`;
      const sum = input.n + (await ctx.step("c", () => 1)) + (await ctx.step("d", () => 2)) * 2;
      let polls = 0;
      while ((await ctx.step("poll", () => polls)) < 2) polls++;
      if ((await ctx.step("e", () => 10)) > sum) trace.push("gt");
      return { text, sum, polls, trace };
    `),
    { n: 1 },
  );
  assert.deepEqual(native, {
    ok: true,
    value: { text: "p-1-B", sum: 6, polls: 2, trace: ["p", "gt"] },
    steps: ["a", "b", "c", "d", "poll", "poll", "poll", "e"],
  });
});

test("await: compound assignment reads the target before the awaited value", async () => {
  const native = await assertSameAsNative(
    durable(`
      let total = 1;
      total += await ctx.step("a", () => 2);
      total *= (await ctx.step("b", () => 3)) + (await ctx.step("c", () => 1));
      const acc = { n: 10, list: [1, 2, 3] };
      let i = 0;
      acc.n -= await ctx.step("d", () => 4);
      acc.list[i++] += await ctx.step("e", () => 100);
      acc.list[i] **= await ctx.step("f", () => 3);
      return { total, acc, i };
    `),
    { n: 0 },
  );
  assert.deepEqual(native.ok && native.value, { total: 12, acc: { n: 6, list: [101, 8, 3] }, i: 1 });
});

test("await: assignment to a member, a computed member and through destructuring", async () => {
  const native = await assertSameAsNative(
    durable(`
      const out: Record<string, unknown> = {};
      out.value = await ctx.step("a", () => 1);
      out[note(trace, "k") + input.n] = await ctx.step("b", () => trace.length);
      let x = 0, y = 0, rest: number[] = [];
      ({ x, y } = await ctx.step("pair", () => ({ x: 3, y: 4 })));
      [x, y, ...rest] = [y, x, await ctx.step("tail", () => 5), 6];
      const last = (out.last = await ctx.step("c", () => "z"));
      return { out, x, y, rest, last };
    `),
    { n: 1 },
  );
  assert.deepEqual(native.ok && native.value, { out: { value: 1, k1: 1, last: "z" }, x: 4, y: 3, rest: [5, 6], last: "z" });
});

test("destructuring assignment to handler variables without any await", async () => {
  const native = await assertSameAsNative(
    `export const W = premier.durable({ name: "w" }, async (ctx, req: { a: number; b: number }) => {
      let a = 0, b = 0, c = 0;
      ({ a, b, c = 9 } = req);
      const first = await ctx.step("s", () => a + b + c);
      [a, b] = [b, a];
      return { first, a, b, c };
    });`,
    { a: 1, b: 2 },
  );
  assert.deepEqual(native, { ok: true, value: { first: 12, a: 2, b: 1, c: 9 }, steps: ["s"] });
});

test("await: a durable op as an argument of another durable op, and a returned un-awaited op", async () => {
  const native = await assertSameAsNative(
    durable(`
      const doubled = await ctx.step("outer", { run: () => 21 * 2, meta: await ctx.step("inner", () => "m") });
      if (input.n > 0) return ctx.step("tail", () => doubled + input.n);
      return doubled;
    `),
    { n: 1 },
  );
  assert.deepEqual(native, { ok: true, value: 43, steps: ["inner", "outer", "tail"] });
});

test("logical assignments evaluate the reference once and suspend only on the taken branch", async () => {
  const out = await assertSameAsNative(durable(`
    let x = null;
    const values = [0, 2, null];
    let i = 0;
    const n = x ??= await ctx.step("initial", () => 3);
    x ||= await ctx.step("skipped", () => 4);
    const a = values[i++] &&= await ctx.step("no", () => 5);
    const b = values[i++] &&= await ctx.step("yes", () => 6);
    values[i++] ||= await ctx.step("last", () => 7);
    return [x, n, a, b, i, values];`), {n: 0}, {evict: true});
  assert.deepEqual(out, {ok: true, value: [3,3,0,6,3,[0,6,7]], steps: ["initial","yes","last"]});
});

test("await: positions with no lowering rule are refused, never emitted", async () => {
  const refusedBodies = {
    "behind an optional chain": `const o = input.n ? { f: (x: number) => x } : null; return o?.f(await ctx.step("a", () => 1));`,
    "update of an awaited key": `const c: Record<string, number> = { a: 1 }; c[await ctx.step("a", () => "a")]++; return c;`,
    "tagged template": `return String.raw\`\${await ctx.step("a", () => 1)}\`;`,
    "computed callee held across the await": `const fns = [(x: number) => x]; return fns.at(0)!(await ctx.step("a", () => 1));`,
    "returned un-awaited op inside try": `try { return ctx.step("a", () => 1); } catch { return 0; }`,
  };
  for (const [what, body] of Object.entries(refusedBodies)) {
    const d = await assertRefused(durable(body), "PREMIER_E105");
    assert.ok(d.start.line >= 5, `${what}: the diagnostic points into the handler (line ${d.start.line})`);
  }
});

test("await: only operations the runtime implements are durable (one list for analyzer and compiler)", async () => {
  for (const op of ["durableTool", "bogusOp"]) {
    const d = await assertRefused(durable(`return await ctx.${op}([]);`), "PREMIER_E101");
    assert.match(d.message, new RegExp(`ctx\\.${op}.*not a durable operation`));
  }
  const native = await assertSameAsNative(
    durable(`
      const [a, b] = await ctx.all([ctx.step("a", () => 1), ctx.step("b", () => 2)]);
      const m = await ctx.map([1, 2], (item: number, i: number) => ctx.step("m" + i, () => item * 10));
      return { a, b, m, at: (await ctx.now()) > 0 };
    `),
    { n: 0 },
  );
  assert.deepEqual(native.ok && native.value, { a: 1, b: 2, m: [10, 20], at: true });
});

test("await: an operand read before a later call or write keeps the value it had", async () => {
  const native = await assertSameAsNative(
    `${prelude}
    function bump(box: { count: number }): number { return ++box.count; }
    export const W = premier.durable({ name: "w" }, async (ctx, input: { n: number }) => {
      const trace: string[] = [];
      const box = { count: 0, items: [] as unknown[] };
      let n = input.n;
      const a = join(box.count, bump(box), await ctx.step("a", () => box.count));
      const b = join(n, [0].map(() => n++).length, n, await ctx.step("b", () => n));
      box.items.push(note(trace, "arg"), await ctx.step("c", () => trace.length));
      const alias = box.items;
      alias.push(bump(box), await ctx.step("d", () => box.items.length));
      return { a, b, box, n, same: alias === box.items };
    });`,
    { n: 5 },
  );
  assert.deepEqual(native.ok && native.value, { a: "0|1|1", b: "5|1|6|6", box: { count: 2, items: ["arg", 1, 2, 2] }, n: 6, same: true });
});

test("await: statement headers, operators and control flow around them", async () => {
  const cases: Record<string, string> = {
    switchHeaders: `
      let out = "";
      switch (await ctx.step("disc", () => input.n)) {
        case await ctx.step("c0", () => 0): out = "zero"; break;
        case await ctx.step("c1", () => 1): out = "one";
        case 99: out += "+fall"; break;
        default: out = "dflt";
      }
      return out;`,
    forHeaders: `
      let sum = 0;
      for (let i = await ctx.step("init", () => 0); i < (await ctx.step("limit", () => 3)); i += await ctx.step("inc", () => 1)) {
        sum += i;
        if (sum > 100) break;
      }
      return sum;`,
    throwAwait: `
      try { throw new Error(await ctx.step("msg", () => "kaboom")); }
      catch (e) { return (e as Error).message + ":" + (await ctx.step("after", () => 1)); }`,
    returnInTryFinally: `
      try { return await ctx.step("a", () => input.n); }
      finally { await ctx.step("cleanup", () => 0); }`,
    doWhile: `
      let i = 0;
      do { i++; } while ((await ctx.step("more", () => i)) < 3);
      return i;`,
    nestedShortCircuit: `
      const v = input.n > 0 ? await ctx.step("a", () => 0) : (await ctx.step("b", () => 0)) || (await ctx.step("c", () => "c"));
      const w = (await ctx.step("d", () => null)) ?? ((await ctx.step("e", () => 0)) && (await ctx.step("f", () => 1)));
      return { v, w };`,
    destructuringDefault: `
      const [a = await ctx.step("d", () => 1), b = 2] = [] as number[];
      const { c = await ctx.step("e", () => 3) } = {} as { c?: number };
      return a + b + c;`,
    labeledBreakOutOfTry: `
      const seen: number[] = [];
      outer: for (const x of [1, 2, 3]) {
        try {
          const r = await ctx.step("s" + x, () => x);
          if (r === 2) break outer;
          seen.push(r);
        } finally {
          seen.push(-x);
        }
      }
      return seen;`,
    sequenceAndUnary: `
      const a = (note(trace, "seq"), await ctx.step("a", () => trace.length));
      const b = !(await ctx.step("b", () => 0));
      const c = typeof (await ctx.step("c", () => "s"));
      void (await ctx.step("d", () => 1));
      const e = -(await ctx.step("e", () => 4)) + +(await ctx.step("f", () => "2"));
      return { a, b, c, e };`,
    newAndSleep: `
      const t = new Date(await ctx.step("t", () => 86400000)).toISOString();
      const x = (await ctx.sleep("nap", "1s"), 5);
      const len = new Array(await ctx.step("len", () => 3)).length;
      return { t, x, len };`,
    awaitInCondAndWhileBody: `
      let n = 0;
      while (n < 2) {
        if (await ctx.step("chk" + n, () => n % 2 === 0)) n += await ctx.step("add" + n, () => 1);
        else n++;
      }
      return n;`,
    inOperatorAndInstanceof: `
      const o = { k: 1 };
      const has = (await ctx.step("key", () => "k")) in o;
      const isArr = (await ctx.step("arr", () => [1])) instanceof Array;
      return { has, isArr };`,
    awaitInsideTemplateInStepArg: `
      const first = await ctx.step("first", () => "x");
      return await ctx.step(\`second-\${first}\`, () => first + (input.n as number));`,
    ifElseChain: `
      if ((await ctx.step("a", () => input.n)) === 0) return "zero";
      else if ((await ctx.step("b", () => input.n)) === 1) return "one";
      else return "many";`,
    catchParamShadow: `
      const e = "outer";
      try { await ctx.step("x", () => { throw new Error("inner"); }); }
      catch (e) { trace.push((e as Error).message); }
      return { e, trace };`,
    spreadCallArgs: `
      const parts = [1, 2];
      return Math.max(...parts, ...(await ctx.step("more", () => [7, 3])), await ctx.step("one", () => 5));`,
  };
  for (const [name, body] of Object.entries(cases)) {
    const native = await assertSameAsNative(durable(body), { n: 1 }).catch((e: Error) => {
      throw new Error(`${name}: ${e.message}`);
    });
    assert.equal(native.ok, true, name);
  }
});
