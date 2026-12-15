// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { encode, Tagged } from "../src/index.ts";

type Capture = { target: object; bytes?: Uint8Array };
const local = "STORAGE_LOCAL";

test("a nested record capture owns the same bytes as a standalone storage encoding across buffer growth", () => {
  for (const length of [0, 23, 24, 255, 256, 65_535, 65_536]) {
    const binary = new Uint8Array(length + 2).fill(42).subarray(1, -1);
    const value = {
      name: "charge",
      frame: { pc: 2, s: { label: "café", binary, tag: new Tagged(40964, { id: 7 }) } },
      tail: "z".repeat(1024),
    };
    const capture: Capture = { target: value.frame.s };
    const expected = encode(value, local);
    const standalone = encode(value.frame.s, local);
    const encoded = encode(value, local, { capture });
    assert.deepEqual(encoded, expected);
    assert.ok(capture.bytes);
    assert.notEqual(capture.bytes.buffer, encoded.buffer);
    encoded.fill(0);
    binary.fill(0);
    assert.deepEqual(capture.bytes, standalone);
  }
});

test("capture requires an exact record identity and an unshared storage graph", () => {
  const slots = { n: 42 };
  const shared = { active: true };
  const array = [1, 2];
  for (const [value, target] of [
    [{ s: slots }, { ...slots }],
    [{ s: array }, array],
    [{ s: slots, again: slots }, slots],
    [{ s: slots, a: shared, b: shared }, slots],
  ] as const) {
    const capture: Capture = { target };
    assert.deepEqual(encode(value, local, { capture }), encode(value, local));
    assert.equal(capture.bytes, undefined);
  }
});

test("external wire encoding never publishes a storage capture", () => {
  const value = { frame: { s: { z: 2, a: 1 } } };
  const capture: Capture = { target: value.frame.s };
  assert.deepEqual(encode(value, "WIRE_EXTERNAL", { capture }), encode(value, "WIRE_EXTERNAL"));
  assert.equal(capture.bytes, undefined);
});

test("invalid or exceeded byte limits reject the entire encoding before publishing a capture", () => {
  const value = { frame: { s: { n: 42 } }, tail: "x".repeat(1024) };
  const capture: Capture = { target: value.frame.s };
  for (const maxBytes of [3, 4.5, NaN, Infinity]) {
    assert.throws(() => encode(value, local, { capture, maxBytes }), { code: "PREMIER_E_CDE_BAD_MAX_BYTES" });
    assert.equal(capture.bytes, undefined);
  }
  const expected = encode(value, local);
  assert.throws(() => encode(value, local, { capture, maxBytes: expected.length - 1 }),
    { code: "PREMIER_E_CDE_MAX_BYTES_EXCEEDED" });
  assert.equal(capture.bytes, undefined);
  assert.deepEqual(encode(value, local, { capture, maxBytes: expected.length }), expected);
  assert.deepEqual(capture.bytes, encode(value.frame.s, local));
});
