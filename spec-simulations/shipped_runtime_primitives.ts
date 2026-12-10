// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: evaluateGcra (packages/runtime/src/schedulers.ts) and IsolateMemoryLeaseTable (packages/runtime/src/index.ts).
import assert from "node:assert/strict";
import { IsolateMemoryLeaseTable, evaluateGcra } from "../packages/runtime/src/index.ts";

// 1. GCRA: 10 per second (one per 100 ms) with a burst of 5.
{
  const limit = { emissionMs: 100, burst: 5 };
  const t = 1_000_000;
  let tatMs = 0;
  for (let i = 0; i < 5; i++) {
    const r = evaluateGcra({ ...limit, tatMs, nowMs: t });
    assert.equal(r.allowed, true, `burst call ${i}`);
    tatMs = r.newTatMs;
  }
  const sixth = evaluateGcra({ ...limit, tatMs, nowMs: t });
  assert.deepEqual(sixth, { allowed: false, newTatMs: tatMs, retryAfterMs: 100 });
  // A rejection hands back the stored value unchanged, so a flood of rejected calls has nothing to write.
  for (let i = 0; i < 1000; i++) assert.deepEqual(evaluateGcra({ ...limit, tatMs, nowMs: t + 50 }), { allowed: false, newTatMs: tatMs, retryAfterMs: 50 });
  assert.equal(evaluateGcra({ ...limit, tatMs, nowMs: t + 100 }).allowed, true);

  // 20 per second, burst 10, 5,000 arrivals 0 to 12 ms apart: no one-second window admits more than rate + burst.
  const admitted: number[] = [];
  let now = 0;
  let tat = 0;
  for (let i = 0; i < 5000; i++) {
    now += (i * 17) % 13;
    const r = evaluateGcra({ emissionMs: 50, burst: 10, tatMs: tat, nowMs: now });
    if (r.allowed) admitted.push(now);
    tat = r.newTatMs;
  }
  for (let i = 0; i < admitted.length; i++) {
    let inWindow = 0;
    for (let j = i; j < admitted.length && (admitted[j] as number) - (admitted[i] as number) < 1000; j++) inWindow++;
    assert.ok(inWindow <= 30, `a one-second window admitted ${inWindow}`);
  }
  console.log(`PASS [1/2 GCRA]: burst of 5 then exact retry-after; rejections leave the stored value alone; ${admitted.length} of 5000 arrivals admitted, never more than 30 in a second`);
}

// 2. Memory leases: 8 MiB per Durable Object, 32 MiB per isolate, 30 s expiry.
{
  const MB = 1024 * 1024;
  const table = new IsolateMemoryLeaseTable();
  // Two acquisitions by the same instance add up; a third that would pass 8 MiB is refused and takes nothing.
  assert.equal(table.acquire("do-A", 1, 4 * MB, 1000), true);
  assert.equal(table.acquire("do-A", 1, 4 * MB, 1000), true);
  assert.equal(table.acquire("do-A", 1, 1 * MB, 1000), false);
  assert.equal(table.totalBytes(), 8 * MB);
  // The object was rebuilt (new epoch) without releasing: its old lease is replaced, not added to.
  assert.equal(table.acquire("do-A", 2, 8 * MB, 1500), true);
  assert.equal(table.totalBytes(), 8 * MB);
  // A release from the dead instance must not free the live one's lease.
  table.release("do-A", 1);
  assert.equal(table.totalBytes(), 8 * MB);
  // Four objects fill the isolate; a fifth is refused until the others expire.
  for (const id of ["do-B", "do-C", "do-D"]) assert.equal(table.acquire(id, 1, 8 * MB, 1500), true);
  assert.equal(table.totalBytes(), 32 * MB);
  assert.equal(table.acquire("do-E", 1, 1 * MB, 1500), false);
  assert.equal(table.acquire("do-E", 1, 4 * MB, 32_000), true);
  assert.equal(table.totalBytes(), 4 * MB);
  table.release("do-E", 1);
  table.release("do-E", 1);
  assert.equal(table.totalBytes(), 0);
  console.log("PASS [2/2 memory leases]: per-object and per-isolate caps, replacement on a new epoch, expiry, and release that only frees its own epoch");
}

console.log("ALL shipped runtime primitive checks passed");
