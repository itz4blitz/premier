// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { afterPropagation, PendingPublication } from "../../../scripts/verify-propagation.ts";

test("release verification retries stale registry metadata for a bounded window", async () => {
  const signal = new AbortController().signal;
  let elapsed = 0;
  const wait = async (ms: number) => { elapsed += ms; return undefined; };
  const missing = new PendingPublication("stale tag");
  const result = await afterPropagation(async () => {
    if (elapsed < 6_000) throw missing;
    return "published";
  }, signal, wait);
  assert.equal(result, "published");
  assert.equal(elapsed, 6_000);
  elapsed = 0;
  await assert.rejects(afterPropagation(async () => { throw missing; }, signal, wait), missing);
  assert.equal(elapsed, 90_000);
});

test("a release mismatch or expired deadline never triggers another read", async () => {
  const mismatch = new Error("provenance mismatch");
  let reads = 0;
  const check = async () => { reads++; throw mismatch; };
  const wait = async () => assert.fail("unexpected retry");
  await assert.rejects(afterPropagation(check, new AbortController().signal, wait), mismatch);
  await assert.rejects(afterPropagation(check, AbortSignal.abort(), wait), { name: "AbortError" });
  assert.equal(reads, 1);
});
