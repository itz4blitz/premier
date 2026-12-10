// SPDX-License-Identifier: MIT OR Apache-2.0
// Pass 2 writes exactly what pass 1 checked: no getter or iterator of the value runs twice.

import test from "node:test";
import assert from "node:assert/strict";
import { CDE_TAG, decode, encode } from "../src/index.ts";

test("a getter on an array index is refused like one on an object key", () => {
  const a: unknown[] = [1];
  Object.defineProperty(a, 0, { get: () => 1, enumerable: true });
  for (const p of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) assert.throws(() => encode(a, p), { code: "PREMIER_E_CDE_ACCESSOR_FORBIDDEN" });
});

test("a Set or Map iterator runs once per encode, and what it yielded first is what is written", () => {
  for (const p of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    let calls = 0;
    const set = new Set<unknown>(["safe"]);
    const real = Set.prototype[Symbol.iterator];
    // A hostile iterator that yields something unchecked on its second call.
    Object.defineProperty(set, Symbol.iterator, {
      value() {
        return ++calls === 1 ? real.call(this) : [new Set([() => 1])][Symbol.iterator]();
      },
    });
    assert.deepEqual(decode(encode({ s: set }, p), p), { s: new Set(["safe"]) });
    assert.equal(calls, 1, p);

    let mapCalls = 0;
    const map = new Map<unknown, unknown>([["k", "v"]]);
    const realEntries = Map.prototype[Symbol.iterator];
    Object.defineProperty(map, Symbol.iterator, {
      value() {
        mapCalls++;
        return realEntries.call(this);
      },
    });
    encode([map], p);
    assert.equal(mapCalls, 1, p);
  }
});

test("a value shared across a wire DAG is checked once per path and still encodes and round-trips", () => {
  const shared = { n: [1, 2, { deep: true }] };
  const v = { a: shared, b: shared, c: [shared, shared] };
  assert.deepEqual(decode(encode(v, "WIRE_EXTERNAL"), "WIRE_EXTERNAL"), JSON.parse(JSON.stringify(v)));
  const cyc: unknown[] = [];
  cyc.push(cyc);
  assert.throws(() => encode(cyc, "WIRE_EXTERNAL"), { code: "PREMIER_E_CDE_CYCLES_FORBIDDEN" });
  const back = decode(encode(cyc, "STORAGE_LOCAL"), "STORAGE_LOCAL") as unknown[];
  assert.equal(back[0], back);
});

test("a huge sparse array hits the node limit, not memory", () => {
  const a: unknown[] = [];
  a.length = 2 ** 32 - 1;
  assert.throws(() => encode(a, "STORAGE_LOCAL"), { code: "PREMIER_E_CDE_MAX_NODES_EXCEEDED" });
  const holes = [1, , 3]; // eslint-disable-line no-sparse-arrays
  assert.deepEqual(decode(encode(holes, "STORAGE_LOCAL"), "STORAGE_LOCAL"), [1, undefined, 3]);
});

// A getter pass 1 runs (an Error's message) that reshapes a value pass 1 already read.
const errWithGetter = (fn: () => void): Error => {
  const e = new Error("x");
  Object.defineProperty(e, "message", { get: () => (fn(), "m"), enumerable: false, configurable: true });
  return e;
};

test("pass 2 writes the kind pass 1 saw: a prototype swapped afterwards does not turn an object into a Set", () => {
  for (const p of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    const victim: Record<string, unknown> = { a: 1 };
    const out = decode(encode([victim, errWithGetter(() => Object.setPrototypeOf(victim, Set.prototype))], p), p) as unknown[];
    assert.deepEqual(out[0], { a: 1 }, p);
  }
});

test("a Uint8Array is written with the bytes pass 1 read, whatever runs later", () => {
  for (const p of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    const u8 = new Uint8Array([1, 2, 3]);
    const out = decode(encode([u8, errWithGetter(() => u8.fill(9))], p), p) as unknown[];
    assert.deepEqual(out[0], new Uint8Array([1, 2, 3]), p);
  }
});

test("an endless Set or Map iterator hits the node limit; a fake Set or Map or a bad entry is a CdeError", () => {
  const endless = new Set<unknown>();
  Object.defineProperty(endless, Symbol.iterator, { value: function* () { for (let i = 0; ; i++) yield i; } });
  assert.throws(() => encode(endless, "STORAGE_LOCAL"), { code: "PREMIER_E_CDE_MAX_NODES_EXCEEDED" });
  const badEntry = new Map<unknown, unknown>();
  Object.defineProperty(badEntry, Symbol.iterator, { value: function* () { yield 42; } });
  assert.throws(() => encode(badEntry, "STORAGE_LOCAL"), { code: "PREMIER_E_CDE_UNSUPPORTED_TYPE" });
  for (const fake of [Object.create(Set.prototype), Object.create(Map.prototype)]) {
    assert.throws(() => encode(fake, "STORAGE_LOCAL"), { code: "PREMIER_E_CDE_UNSUPPORTED_TYPE" });
  }
});

test("a shared Error or branded value in a DAG has its getters and tag extractor run once", () => {
  let reads = 0;
  const err = new Error("x");
  Object.defineProperty(err, "message", { get: () => (reads++, "m"), configurable: true });
  let tags = 0;
  const branded = { [CDE_TAG]: () => (tags++, [40964, { v: 1 }]) };
  for (const p of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    reads = tags = 0;
    encode({ a: err, b: err, c: [err], d: branded, e: branded }, p);
    assert.deepEqual([reads, tags], [1, 1], p);
  }
});
