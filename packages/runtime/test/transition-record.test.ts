// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { types } from "node:util";
import { CDE_TAG, CdeError, encode, PROFILES, Tagged } from "@premierdev/cde";
import { compareCaptures, pack } from "../src/transition-record.ts";

const reference = (value: unknown) => encode(value, "STORAGE_LOCAL", { isProxy: types.isProxy });
function outcome(write: () => Uint8Array) {
  try { return write(); }
  catch (error) {
    if (!(error instanceof CdeError)) throw error;
    return error.code;
  }
}
function parity(value: unknown, message?: string) {
  const expected = outcome(() => reference(value));
  assert.deepEqual(outcome(() => pack(value)), expected, message);
}

test("capture equality respects view offsets, lengths and late differences", () => {
  const a = Uint8Array.of(8, 1, 2, 3, 9).subarray(1, 4);
  const b = Uint8Array.of(7, 6, 1, 2, 3, 5).subarray(2, 5);
  assert.equal(compareCaptures(a, b), 0);
  assert.notEqual(compareCaptures(a, b.subarray(0, 2)), 0);
  assert.notEqual(compareCaptures(a.subarray(0, 2), b), 0);
  b[2] = 4;
  assert.notEqual(compareCaptures(a, b), 0);
});

test("reassigning Buffer.compare cannot hide a change at the end of a 64 KiB capture", () => {
  const a = new Uint8Array(64 * 1024), b = a.slice();
  const original = Buffer.compare;
  try {
    Buffer.compare = () => 0;
    assert.equal(compareCaptures(a, b), 0);
    b[b.length - 1] = 1;
    assert.notEqual(compareCaptures(a, b), 0);
  } finally {
    Buffer.compare = original;
  }
});

test("explicit byte limits keep the storage encoder's validation and diagnostics", () => {
  for (const value of [1, { a: { b: 65536 } }, "a".repeat(500), { value: new Uint8Array(600) }]) {
    const size = reference(value).byteLength;
    for (const maxBytes of [4, size - 1, size, size + 1, PROFILES.STORAGE_LOCAL.maxBytes * 2]) {
      const expected = outcome(() => encode(value, "STORAGE_LOCAL", { isProxy: types.isProxy, maxBytes }));
      assert.deepEqual(outcome(() => pack(value, maxBytes)), expected);
    }
  }
});

test("transition records match storage bytes at integer, text, map and buffer boundaries", () => {
  for (const n of [-1, -0, 0, 23, 24, 255, 256, 65535, 65536, 0x8000_0000, 0xffff_ffff, 2 ** 32,
    Number.MAX_SAFE_INTEGER, 0.5, Math.PI, NaN, Infinity, -Infinity]) {
    parity(n);
    parity({ req: { steps: n }, bonus: n, total: n });
  }
  for (const n of [0, 1, 23, 24, 254, 255, 256]) {
    const text = "a".repeat(n);
    for (const suffix of ["", "\0\x7f", "é", "🦊", "\ud800"]) {
      parity({ [text + suffix]: 1 });
      parity({ text: text + suffix });
    }
  }
  for (const n of [0, 1, 23, 24]) parity(Object.fromEntries(Array.from({ length: n }, (_, i) => ["k" + i, i])));
  // Four framing bytes, one map header, two two-byte keys and two two-byte string headers.
  for (const n of [243, 244, 245]) parity({ a: "a".repeat(255), b: "b".repeat(n) });
  parity({ z: true, a: false, toString: null, "10": undefined, "2": "two" });
});

test("a final map key can fill or overflow the remaining scratch space", () => {
  // The first entry ends at byte 264. A 241-byte key and a uint32 fill the remaining 248 bytes.
  const a = "a".repeat(255);
  for (const n of [240, 241, 242, 246, 247]) {
    const record = { a, ["k".repeat(n)]: 0xffff_ffff };
    assert.equal(reference(record).length, 271 + n);
    parity(record);
  }

  // A late non-ASCII character leaves a partial key in scratch. Fall back without invoking the getter.
  const key = "k".repeat(239) + "é";
  const record = { a, [key]: 0xffff_ffff };
  assert.equal(reference(record).length, 512);
  parity(record);
  const accessor = { a, get [key]() { return assert.fail("unexpected property access"); } };
  assert.equal(outcome(() => pack(accessor)), outcome(() => reference(accessor)));
  parity({ a, ["k".repeat(241)]: 0xffff_ffff });
});

test("fallback preserves the default storage depth, node and byte limits", () => {
  const { maxDepth, maxNodes, maxBytes } = PROFILES.STORAGE_LOCAL;
  let value: unknown = 0;
  for (let depth = 1; depth <= maxDepth + 1; depth++) {
    value = { next: value };
    if ([5, 6, 7, maxDepth, maxDepth + 1].includes(depth)) parity(value);
  }
  parity(new Array(maxNodes));
  // The frame and the CBOR byte-string header occupy nine bytes.
  parity(new Uint8Array(maxBytes - 9));
  parity(new Uint8Array(maxBytes - 8));
});

test("shared records, cycles and branded payloads retain their storage representation", () => {
  const shared = { units: 42 };
  const graph: Record<string, unknown> = { first: shared, nested: { second: shared } };
  parity(graph);
  graph.self = graph;
  parity(graph);
  const root: Record<string, unknown> = {};
  root.self = root;
  parity(root);
  const nested: Record<string, unknown> = {};
  nested.back = nested;
  parity({ nested });
  parity({ a: shared, b: shared });
  for (const tagged of [new Tagged(40965, { keyName: "example" }), new Tagged(40965, {}),
    new Tagged(40966, "pointer"), new Tagged(1234, 1), { [CDE_TAG]() { return [40964, shared]; } }]) {
    parity(tagged);
    parity({ tagged });
  }
});

test("rejected inputs keep CDE error codes without invoking traps or accessors", () => {
  const forbidden = () => assert.fail("unexpected property access");
  const proxy = new Proxy({}, { get: forbidden, has: forbidden, getPrototypeOf: forbidden, ownKeys: forbidden });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [proxy, revoked.proxy, { get x() { return forbidden(); } },
    { [Symbol.for("premier.wire")]: true }, { [Symbol("unknown")]: 1 },
    { ["__proto__"]: 0 }, { constructor: 0 }, { prototype: 0 }, Symbol("unsupported"), () => 1]) {
    parity(value);
    parity({ before: "valid", nested: value });
  }
  parity(Object.defineProperty({ x: 1 }, "hidden", { get: forbidden }));
});

test("later successful, rejected and reentrant writes leave returned bytes detached", () => {
  const value = { message: "keep", count: 65536 };
  const first = pack(value);
  const expected = reference(value);
  const second = pack(value);
  second.fill(0);
  parity({ a: "a".repeat(255), b: "b".repeat(255) });
  parity({ a: "a".repeat(255), b: "\ud800" });
  let calls = 0;
  const branded = { [CDE_TAG]() {
    calls++;
    assert.deepEqual(pack({ count: 42 }), reference({ count: 42 }));
    return [40964, "payload"];
  } };
  assert.deepEqual(pack({ branded }), reference({ branded: new Tagged(40964, "payload") }));
  assert.equal(calls, 1);
  assert.deepEqual(first, expected);
  assert.deepEqual(pack(value), expected);
});

test("seeded mixed values match STORAGE_LOCAL bytes or rejection codes", () => {
  let seed = 0xcde;
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
  function generate(depth: number): unknown {
    const n = pick(2 ** 32);
    if (!depth || pick(3) === 0) {
      return [n, -n, n / 7, BigInt(n), false, true, undefined, null, new Date(n),
        "v".repeat(pick(260)), "café", "\udfff", Uint8Array.of(n), /a+/gi][pick(14)];
    }
    const items = Array.from({ length: pick(5) }, () => generate(depth - 1));
    switch (pick(10)) {
      case 0: return items;
      case 1: return new Set(items);
      case 2: return new Map(items.entries());
      case 3: return Object.assign(Object.create(null), items);
      default: return Object.fromEntries(items.map((v, i) => ["key" + i, v]));
    }
  }
  for (let i = 0; i < 1500; i++) parity(generate(4), "seeded sample " + i);
});
