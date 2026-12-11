// SPDX-License-Identifier: MIT OR Apache-2.0
// Regression tests for Track 2 CDE hardening: cyclic Tagged/Error guards, O(1) BigInt bound,
// throwing Error getters, and AggregateError.errors preservation.

import test from "node:test";
import assert from "node:assert/strict";
import { CDE_TAG, CdeError, Tagged, decode, encode } from "../src/index.ts";

const code = (c: string) => (e: unknown): boolean => e instanceof CdeError && e.code === `PREMIER_E_CDE_${c}`;

test("cyclic Tagged and Error objects fail with CYCLES_FORBIDDEN instead of max-depth recursion", () => {
  const selfTagged: Record<symbol, unknown> = {};
  selfTagged[CDE_TAG] = () => [40964, selfTagged];
  for (const profile of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    assert.throws(() => encode(selfTagged, profile), code("CYCLES_FORBIDDEN"), `selfTagged ${profile}`);
  }

  const box: Record<string, unknown> = {};
  const indirect = new Tagged(40964, box);
  box.back = indirect;
  for (const profile of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    assert.throws(() => encode(indirect, profile), code("CYCLES_FORBIDDEN"), `indirect ${profile}`);
  }

  const cycErr = new Error("boom") as Error & { code?: unknown };
  cycErr.code = cycErr;
  for (const profile of ["WIRE_EXTERNAL", "STORAGE_LOCAL"] as const) {
    assert.throws(() => encode(cycErr, profile), code("CYCLES_FORBIDDEN"), `cycErr ${profile}`);
  }
});

test("huge BigInt fails immediately with MAX_BIGNUM_EXCEEDED before string allocation", () => {
  const huge = 1n << 1_000_000n;
  const negHuge = -(1n << 1_000_000n) - 1n;
  const t0 = performance.now();
  assert.throws(() => encode(huge, "STORAGE_LOCAL"), code("MAX_BIGNUM_EXCEEDED"));
  assert.throws(() => encode(negHuge, "WIRE_EXTERNAL"), code("MAX_BIGNUM_EXCEEDED"));
  assert.ok(performance.now() - t0 < 200, "bound check should be O(1), not toString(16)");

  // Boundary: 4096 bytes fits, 4097 fails.
  const maxFit = (1n << 32768n) - 1n;
  assert.equal(decode(encode(maxFit, "STORAGE_LOCAL"), "STORAGE_LOCAL"), maxFit);
  assert.throws(() => encode(1n << 32768n, "STORAGE_LOCAL"), code("MAX_BIGNUM_EXCEEDED"));
});

test("throwing getters on Error or CDE_TAG raise CdeError", () => {
  const badErr = new Error("ok");
  Object.defineProperty(badErr, "message", { get() { throw new TypeError("getter blew up"); } });
  assert.throws(() => encode(badErr, "STORAGE_LOCAL"), code("BAD_TAG_PAYLOAD"));

  const badBrand = { [CDE_TAG]() { throw new RangeError("tag threw"); } };
  assert.throws(() => encode(badBrand, "STORAGE_LOCAL"), code("BAD_TAG_PAYLOAD"));

  const fakeDate = Object.create(Date.prototype);
  assert.throws(() => encode(fakeDate, "STORAGE_LOCAL"), code("BAD_TAG_PAYLOAD"));
});

test("AggregateError preserves .errors across encode/decode", () => {
  const agg = new AggregateError([new TypeError("bad type"), new RangeError("out of range")], "multiple failures");
  const bytes = encode(agg, "STORAGE_LOCAL");

  // Without resolveError: Tagged(40962, payload) carries errors array
  const raw = decode(bytes, "STORAGE_LOCAL") as Tagged;
  assert.equal(raw.tag, 40962);
  const payload = raw.payload as { name: string; message: string; errors: Array<{ name: string; message: string }> };
  assert.equal(payload.name, "AggregateError");
  assert.deepEqual(payload.errors, [
    { name: "TypeError", message: "bad type" },
    { name: "RangeError", message: "out of range" },
  ]);

  // With resolveError: resolved Error carries .errors
  const revived = decode(bytes, "STORAGE_LOCAL", {
    resolveError: (_c, name, msg) => Object.assign(new Error(msg), { name }),
  }) as Error & { errors?: Array<{ name: string; message: string }> };
  assert.equal(revived.name, "AggregateError");
  assert.equal(revived.message, "multiple failures");
  assert.deepEqual(revived.errors, [
    { name: "TypeError", message: "bad type" },
    { name: "RangeError", message: "out of range" },
  ]);
});
