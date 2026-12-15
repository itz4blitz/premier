// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { types } from "node:util";
import { CdeError, decode, encode, MAGIC } from "../src/index.ts";

const profile = "STORAGE_LOCAL";
const raw = (...bytes: number[]) => Uint8Array.of(...MAGIC, 0, ...bytes);

test("checkpoint identifiers use canonical UTF-8 byte lengths across header sizes", () => {
  for (const n of [0, 1, 23, 24, 63, 64, 127, 128, 254, 255, 256]) {
    for (const value of ["a".repeat(n), "a".repeat(n) + "é", "😀" + "a".repeat(n)]) {
      const text = new TextEncoder().encode(value);
      const size = text.length;
      const header = size < 24 ? [0x60 + size] : size <= 255 ? [0x78, size] : [0x79, size >> 8, size & 255];
      const expected = raw(...header, ...text);
      for (const p of ["STORAGE_LOCAL", "WIRE_EXTERNAL", "WIRE_SANDBOX"] as const) {
        assert.deepEqual(encode(value, p), expected);
        assert.equal(decode(expected, p), value);
      }
      assert.deepEqual(encode(value, profile, { maxBytes: expected.length }), expected);
      assert.throws(() => encode(value, profile, { maxBytes: expected.length - 1 }), { code: "PREMIER_E_CDE_MAX_BYTES_EXCEEDED" });
    }
  }
  assert.throws(() => encode("a".repeat(254) + "\ud800", profile), { code: "PREMIER_E_CDE_INVALID_UTF8" });
});

test("wide checkpoints retain aliases and lazy numeric reads honor transport offsets", () => {
  const shared = { scope: "a".repeat(255), label: "b".repeat(248) + "é" };
  const value = { first: shared, second: shared, step: 65536, time: 2 ** 40, score: 1.125, ratio: Math.PI };
  const bytes = encode(value, profile);
  const packet = new Uint8Array(9 + bytes.length);
  packet.set(bytes, 5);
  const copy = decode(packet.subarray(5, 5 + bytes.length), profile) as typeof value;
  assert.deepEqual(copy, value);
  assert.equal(copy.first, copy.second);
  assert.deepEqual(encode(copy, profile), bytes);
});

// A one-element array forces the general reader for the same CBOR payload.
function outcome(bytes: Uint8Array, wrapped: boolean) {
  try {
    const value = decode(wrapped ? raw(0x81, ...bytes.subarray(4)) : bytes, profile);
    return { value: wrapped ? (value as unknown[])[0] : value };
  } catch (error) {
    if (!(error instanceof CdeError)) throw error;
    return { error: error.code };
  }
}

test("small counter records match a general decode for integer boundaries, truncations and byte mutations", () => {
  for (const n of [0, 23, 24, 255, 256, 65535, 65536, 0xffff_ffff, 0x1_0000_0000]) {
    const value = { req: { steps: n }, bonus: n, total: n };
    const bytes = encode(value, profile, { isProxy: types.isProxy });
    assert.deepEqual(decode(bytes, profile), value);
    assert.deepEqual(encode([value], profile), raw(0x81, ...bytes.subarray(4)));
    assert.throws(() => decode(bytes, profile, { maxBytes: bytes.length - 1 }), { code: "PREMIER_E_CDE_MAX_BYTES_EXCEEDED" });
    for (let i = 4; i < bytes.length; i++) {
      const truncated = bytes.subarray(0, i);
      assert.deepEqual(outcome(truncated, false), outcome(truncated, true));
      for (const b of [0, 23, 24, 25, 26, 27, 0x60, 0xa0, 0xa3, 0xff]) {
        const changed = bytes.slice();
        changed[i] = b;
        assert.deepEqual(outcome(changed, false), outcome(changed, true));
      }
    }
  }
});

test("checkpoint headers match the general reader for UTF-8, truncation and malformed lengths", () => {
  for (const n of [0, 23, 24, 254, 255, 256]) {
    const value = { format: 1, phase: "waiting", scope: "x".repeat(n), plan: "\ufeff" + "é".repeat(34),
      frame: { s: { nested: { ["q".repeat(n)]: "📦" } } } };
    const bytes = Buffer.from(encode(value, profile));
    assert.deepEqual(decode(bytes, profile), value);
    for (let i = 4; i < bytes.length; i++) {
      const truncated = bytes.subarray(0, i);
      assert.deepEqual(outcome(truncated, false), outcome(truncated, true));
    }
  }
  for (const n of [0, 1, 23, 24, 255]) {
    const text = [0x78, n, ...new Array(n).fill(97)];
    for (const bytes of [raw(0xa1, ...text, 1), raw(0xa1, 0x60, ...text),
      raw(0xa1, 0x60, 0x78, n + 1, 0xff, ...text.slice(2))]) {
      assert.deepEqual(outcome(bytes, false), outcome(bytes, true));
    }
  }
});

test("the record reader preserves canonical checks, inherited names and wire ordering", () => {
  const duplicate = raw(0xa2, 0x61, 97, 1, 0x61, 97, 2);
  assert.throws(() => decode(duplicate, profile), { code: "PREMIER_E_CDE_DUPLICATE_KEY" });
  const unordered = raw(0xa2, 0x61, 98, 1, 0x61, 97, 2);
  assert.deepEqual(decode(unordered, profile), { b: 1, a: 2 });
  assert.throws(() => decode(unordered, "WIRE_EXTERNAL"), { code: "PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER" });
  for (const key of ["constructor", "__proto__", "prototype"]) {
    const bytes = raw(0xa1, 0x60 + key.length, ...new TextEncoder().encode(key), 1);
    assert.throws(() => decode(bytes, profile), { code: "PREMIER_E_CDE_FORBIDDEN_KEY" });
  }
  for (const key of ["", "toString", "0", "x".repeat(23), "x".repeat(24), "é"]) {
    const value = { [key]: 42 };
    assert.deepEqual(decode(encode(value, profile), profile), value);
  }
});

test("snapshot counts preserve cycles and aliases without reading accessors", () => {
  const nested = { units: 42 };
  const input: Record<string, unknown> = { first: nested, second: nested };
  input.back = input;
  const copy = decode(encode(input, profile), profile) as Record<string, unknown>;
  assert.equal(copy.first, copy.second);
  assert.equal(copy.back, copy);
  assert.throws(() => encode(input, "WIRE_EXTERNAL"), { code: "PREMIER_E_CDE_CYCLES_FORBIDDEN" });
  delete input.back;
  assert.deepEqual(encode(input, "WIRE_EXTERNAL"), encode({ first: { ...nested }, second: { ...nested } }, "WIRE_EXTERNAL"));
  let reads = 0;
  Object.defineProperty(nested, "units", { enumerable: true, get() { reads++; return 42; } });
  assert.throws(() => encode(input, profile), { code: "PREMIER_E_CDE_ACCESSOR_FORBIDDEN" });
  assert.equal(reads, 0);
});
