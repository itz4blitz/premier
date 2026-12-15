// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { IsolateMemoryLeaseTable } from "../src/index.ts";

function table() {
  return new IsolateMemoryLeaseTable({ maxPerDoBytes: 8, maxIsolateBytes: 12, ttlMs: 10 });
}

for (const api of ["handle", "legacy"] as const) {
  test(`${api} denial still retires all expired leases and only the requesting cell's stale epoch`, () => {
    const leases = table();
    const previous = Symbol("instance");
    const current = Symbol("instance");
    assert.ok(leases.acquire("neighbor", previous, 6, 0));
    assert.ok(leases.acquire("expired", 1, 2, 0));
    const old = leases.acquireLease("requester", previous, 2, 1);
    assert.ok(old);
    assert.ok(leases.acquire("neighbor", previous, 2, 1));

    // The neighbor's first lease expires at 10. Its second lease still counts.
    if (api === "handle") assert.equal(leases.acquireLease("requester", current, 8, 9), null);
    else assert.equal(leases.acquire("requester", current, 8, 9), false);
    assert.equal(leases.doBytes("requester"), 0);
    assert.equal(leases.totalBytes(), 10);

    assert.ok(leases.acquire("requester", current, 2, 9));
    if (api === "handle") assert.equal(leases.acquireLease("requester", current, 7, 10), null);
    else assert.equal(leases.acquire("requester", current, 7, 10), false);
    assert.equal(leases.doBytes("expired"), 0);
    assert.equal(leases.doBytes("neighbor"), 2);
    assert.equal(leases.doBytes("requester"), 2);
    assert.equal(leases.totalBytes(), 4);
    old();
    leases.release("requester", previous);
    assert.equal(leases.totalBytes(), 4);
  });
}

test("expired handles cannot release a replacement in the same epoch at the TTL boundary", () => {
  const leases = table();
  const old = leases.acquireLease("a", 1, 8, 5);
  assert.ok(old);
  assert.equal(leases.acquire("a", 1, 8, 14), false);
  assert.ok(leases.acquire("a", 1, 8, 15));
  old();
  old();
  assert.equal(leases.doBytes("a"), 8);
  assert.equal(leases.leases.size, 1);
});

test("handle release removes one lease and legacy release removes the whole cell epoch", () => {
  const leases = table();
  const first = leases.acquireLease("a", 1, 1, 0);
  assert.ok(first);
  assert.ok(leases.acquire("a", 1, 3, 0));
  const second = leases.acquireLease("a", 1, 4, 0);
  assert.ok(second);
  assert.ok(leases.acquire("b", 1, 4, 0));
  first();
  first();
  assert.equal(leases.doBytes("a"), 7);
  leases.release("a", 1);
  assert.equal(leases.doBytes("a"), 0);
  assert.equal(leases.doBytes("b"), 4);
  assert.ok(leases.acquire("a", 1, 8, 1));
  second();
  assert.equal(leases.totalBytes(), 12);
});

test("handles round up and clamp at zero while legacy requests retain their exact byte count", () => {
  const leases = table();
  const zero = leases.acquireLease("a", 1, -1.5, 0);
  assert.ok(zero);
  assert.equal(leases.totalBytes(), 0);
  assert.ok(leases.acquire("a", 1, 5.5, 0));
  const rounded = leases.acquireLease("a", 1, 1.1, 0);
  assert.ok(rounded);
  assert.equal(leases.doBytes("a"), 7.5);
  assert.equal(leases.acquireLease("a", 1, 0.1, 0), null);
  assert.ok(leases.acquire("a", 1, 0.5, 0));
  assert.equal(leases.acquire("a", 1, 0.1, 0), false);
  const rest = leases.acquireLease("b", 2, 3.1, 0);
  assert.ok(rest);
  assert.equal(leases.totalBytes(), 12);
  assert.equal(leases.acquire("c", 3, 1, 0), false);
  assert.equal(leases.acquireLease("b", 2, 1, 0), null);
  zero();
  rounded();
  rest();
  assert.equal(leases.totalBytes(), 6);
});
