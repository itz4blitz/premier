// SPDX-License-Identifier: MIT OR Apache-2.0
// The maxBytes override: STORAGE_LOCAL can be raised for spilled checkpoints; the wire profiles never relax.
import test from "node:test";
import assert from "node:assert/strict";
import { CdeError, PROFILES, Tagged, decode, encode, tagOf } from "../src/index.ts";

const big = "x".repeat(2_000_000);
const code = (c: string) => (e: unknown): boolean => e instanceof CdeError && e.code === `PREMIER_E_CDE_${c}`;

test("STORAGE_LOCAL keeps its 1.5 MB default, and maxBytes raises it for encode and decode", () => {
  assert.equal(PROFILES.STORAGE_LOCAL.maxBytes, 1_500_000);
  assert.throws(() => encode(big, "STORAGE_LOCAL"), code("MAX_BYTES_EXCEEDED"));
  const bytes = encode(big, "STORAGE_LOCAL", { maxBytes: 16 * 1024 * 1024 });
  assert.throws(() => decode(bytes, "STORAGE_LOCAL"), code("MAX_BYTES_EXCEEDED"));
  assert.equal(decode(bytes, "STORAGE_LOCAL", { maxBytes: 16 * 1024 * 1024 }), big);
  // lowering works too
  assert.throws(() => encode("hello", "STORAGE_LOCAL", { maxBytes: 5 }), code("MAX_BYTES_EXCEEDED"));
});

test("the wire profiles ignore maxBytes", () => {
  const over = "y".repeat(PROFILES.WIRE_EXTERNAL.maxBytes);
  assert.throws(() => encode(over, "WIRE_EXTERNAL", { maxBytes: 16 * 1024 * 1024 }), code("MAX_BYTES_EXCEEDED"));
  const fits = encode(over, "WIRE_SANDBOX");
  assert.throws(() => decode(fits, "WIRE_EXTERNAL", { maxBytes: 16 * 1024 * 1024 }), code("MAX_BYTES_EXCEEDED"));
});

test("a maxBytes that is not a safe integer of at least 4 is refused", () => {
  for (const mb of [0, 3, 1.5, Number.NaN, Infinity]) assert.throws(() => encode(1, "STORAGE_LOCAL", { maxBytes: mb }), code("BAD_MAX_BYTES"));
});

test("a Tag 40966 spillover pointer round-trips at the root with FLAG_SPILLOVER set", () => {
  const ref = { key: "exec/1", sha256: "ab".repeat(32), bytes: 2_000_000 };
  const b = encode(new Tagged(40966, ref), "STORAGE_LOCAL");
  assert.equal(b[3] & 2, 2);
  assert.ok(b.length < 256);
  assert.deepEqual(tagOf(decode(b, "STORAGE_LOCAL")), [40966, ref]);
});
