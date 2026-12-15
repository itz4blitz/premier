// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { types } from "node:util";
import { CdeError, decode, encode, MAGIC, writeCdeAscii } from "../src/index.ts";

const profile = "STORAGE_LOCAL";
const raw = (...bytes: number[]) => Uint8Array.of(...MAGIC, 0, ...bytes);

test("short ASCII writes fit exact CBOR boundaries at a nonzero view offset", () => {
  for (const n of [0, 1, 2, 23, 24, 25, 254, 255]) {
    const text = "\0\x7f".repeat(128).slice(0, n);
    const header = n < 24 ? [0x60 + n] : [0x78, n];
    const expected = Uint8Array.of(...header, ...new TextEncoder().encode(text));
    const packet = new Uint8Array(expected.length + 9).fill(0xcc);
    const view = packet.subarray(3, -2);
    const start = 4;
    assert.equal(writeCdeAscii(view.subarray(0, -1), start, text), -1);
    assert.equal(writeCdeAscii(view, start, text), view.length);
    const full = new Uint8Array(packet.length).fill(0xcc);
    full.set(expected, 3 + start);
    assert.deepEqual(packet, full);
  }
});

test("short ASCII writes reject invalid offsets and leave failed prefixes safe to overwrite", () => {
  const buf = new Uint8Array(270).fill(0xcc);
  for (const pos of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, buf.length, buf.length + 1]) {
    assert.equal(writeCdeAscii(buf, pos, ""), -1);
  }
  assert.ok(buf.every(b => b === 0xcc));
  for (const text of ["a".repeat(256), "\x80", "abé", "a".repeat(253) + "😀", "a".repeat(254) + "\ud800"]) {
    buf.fill(0xcc);
    assert.equal(writeCdeAscii(buf, 5, text), -1);
    assert.ok(buf.subarray(0, 5).every(b => b === 0xcc));
    assert.ok(buf.subarray(5 + 2 + text.length).every(b => b === 0xcc));
    assert.equal(writeCdeAscii(buf, 5, "ok"), 8);
    assert.deepEqual(buf.subarray(5, 8), Uint8Array.of(0x62, 0x6f, 0x6b));
  }
});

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

test("CBOR simple values are own record properties and never object keys", () => {
  for (const [i, value] of [false, true, null, undefined].entries()) {
    const b = 0xf4 + i;
    const bytes = raw(0xa1, 0x61, 0x78, b);
    assert.deepEqual(encode({ x: value }, profile), bytes);
    assert.ok(Object.hasOwn(decode(bytes, profile) as object, "x"));
    for (const wrapped of [false, true]) {
      assert.deepEqual(outcome(bytes, wrapped), { value: { x: value } });
      assert.deepEqual(outcome(raw(0xa1, b, 0), wrapped), { error: "PREMIER_E_CDE_NON_STRING_OBJECT_KEY" });
      assert.deepEqual(outcome(raw(0xa1, 0x60, 0xf8, 20 + i), wrapped), { error: "PREMIER_E_CDE_INVALID_SIMPLE" });
      assert.deepEqual(outcome(raw(0xa2, 0x60, b, 0x60, 1), wrapped), { error: "PREMIER_E_CDE_DUPLICATE_KEY" });
    }
  }
});

test("running checkpoints match the general reader through truncations and simple value mutations", () => {
  const head = {
    format: 1, phase: "running", count: 3, key: "scope:3", attempt: 1,
    frame: { $pc: 6, $loop: 1, $rng: 0, $resSlot: null,
      s: { req: { steps: 1, enabled: true }, gate: { bonus: 42, skipped: false }, missing: undefined } },
  };
  const bytes = encode(head, profile);
  assert.ok(bytes.length <= 512 && bytes[3] === 0);
  const copy = decode(bytes, profile) as typeof head;
  assert.deepEqual(copy, head);
  assert.ok(Object.hasOwn(copy.frame.s, "missing"));
  assert.deepEqual(encode(copy, profile), bytes);
  assert.deepEqual(outcome(bytes, true), { value: head });
  for (let i = 4; i < bytes.length; i++) {
    const truncated = bytes.subarray(0, i);
    const result = outcome(truncated, false);
    assert.ok("error" in result);
    assert.deepEqual(result, outcome(truncated, true));
    if (bytes[i] < 0xf4 || bytes[i] > 0xf7) continue;
    for (const b of [0, 0x60, 0xa0, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xff]) {
      const changed = bytes.slice();
      changed[i] = b;
      assert.deepEqual(outcome(changed, false), outcome(changed, true));
    }
  }
});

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

test("short UTF-8 checkpoint keys and values match the general reader", () => {
  const value = { café: { "\ufeff鍵": "\ufeff📦", "鍵": "x".repeat(21) + "é" }, count: 3 };
  const bytes = encode(value, profile);
  assert.deepEqual(outcome(bytes, false), { value });
  assert.deepEqual(outcome(bytes, true), { value });
  for (let i = 4; i < bytes.length; i++) {
    const truncated = bytes.subarray(0, i);
    assert.deepEqual(outcome(truncated, false), outcome(truncated, true));
  }
  for (const bad of [[0x80], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf0, 0x9f, 0x93]]) {
    const text = [0x60 + bad.length, ...bad];
    for (const packet of [raw(0xa1, ...text, 0), raw(0xa1, 0x60, ...text)]) {
      assert.deepEqual(outcome(packet, false), { error: "PREMIER_E_CDE_INVALID_UTF8" });
      assert.deepEqual(outcome(packet, false), outcome(packet, true));
    }
  }
});

test("UTF-8 validation agrees across the 512-byte record boundary", () => {
  const padded = (n: number) => ({ a: "a".repeat(160), b: "b".repeat(160), c: "c".repeat(n), "受": "\ufeffé" });
  const base = encode(padded(128), profile).length;
  for (const size of [511, 512, 513]) {
    const value = padded(128 + size - base);
    const wire = encode(value, profile);
    assert.equal(wire.length, size);
    const bytes = Buffer.alloc(size + 11).subarray(7, 7 + size);
    bytes.set(wire);
    for (const wrapped of [false, true]) assert.deepEqual(outcome(bytes, wrapped), { value });
    bytes[size - 1] = 0xff;
    for (const wrapped of [false, true]) {
      assert.deepEqual(outcome(bytes, wrapped), { error: "PREMIER_E_CDE_INVALID_UTF8" });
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
