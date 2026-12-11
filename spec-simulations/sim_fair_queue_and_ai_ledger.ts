// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the weighted fair queue of ADR-0023 and the reserve-then-settle
// usd_nanos budget ledger of ADR-0020. The classes below are the models and import nothing from packages/.
// Shipped vs design:
//   - The fair queue is design only: nothing in packages/ schedules work across tenants.
//   - The ledger ships in @premierdev/runtime, per execution rather than per tenant: durableGenerate reserves a
//     worst case in _premier_ai_ledger, settles it to the reported cost (or REFUNDED before dispatch, or
//     AMBIGUOUS_ESTIMATE when no cost came back), and refuses a call past maxBudgetNanos. Those rules are tested
//     against the runtime in tests/e2e/runtime/ai.test.ts; the model below is the design's per-tenant version.
import assert from "node:assert/strict";

// 1. Weighted fair queue (ADR-0023)
interface Queued {
  tenantId: string;
  itemId: string;
  vFinish: number;
}

class WeightedFairQueue {
  vPool = 0;
  vLast = new Map<string, number>();
  queue: Queued[] = [];

  enqueue(tenantId: string, weight: number, itemId: string, cost = 1): void {
    const vStart = Math.max(this.vPool, this.vLast.get(tenantId) ?? 0);
    const vFinish = vStart + cost / weight;
    this.vLast.set(tenantId, vFinish);
    this.queue.push({ tenantId, itemId, vFinish });
  }
  dequeue(): Queued | null {
    this.queue.sort((a, b) => a.vFinish - b.vFinish || a.itemId.localeCompare(b.itemId));
    const next = this.queue.shift();
    if (!next) return null;
    this.vPool = Math.max(this.vPool, next.vFinish);
    return next;
  }
}

{
  const wfq = new WeightedFairQueue();
  // A noisy tenant (weight 1) and an enterprise tenant (weight 3) each queue 300 jobs.
  for (let i = 0; i < 300; i++) {
    wfq.enqueue("whale", 1, `w-${String(i).padStart(4, "0")}`);
    wfq.enqueue("enterprise", 3, `e-${String(i).padStart(4, "0")}`);
  }
  const counts: Record<string, number> = { whale: 0, enterprise: 0 };
  for (let i = 0; i < 200; i++) {
    const next = wfq.dequeue();
    assert.ok(next);
    counts[next.tenantId] = (counts[next.tenantId] ?? 0) + 1;
  }
  assert.deepEqual(counts, { whale: 50, enterprise: 150 });
  console.log("PASS [1/2 weighted fair queue]: the first 200 of 600 jobs split 150 to 50 for weights 3 to 1");
}

// 2. Reserve-then-settle AI budget ledger in usd_nanos (ADR-0020)
interface Call {
  status: "RESERVED" | "SETTLED" | "AMBIGUOUS_ESTIMATE";
  reservedNanos: bigint;
  actualNanos: bigint;
}

class AiBudgetLedger {
  calls = new Map<string, Call>();
  readonly maxUsdNanos: bigint;
  constructor(maxUsdNanos: bigint) {
    this.maxUsdNanos = maxUsdNanos;
  }

  committedAndReserved(): bigint {
    let total = 0n;
    for (const c of this.calls.values()) total += c.status === "SETTLED" ? c.actualNanos : c.reservedNanos;
    return total;
  }
  reserve(callId: string, worstCaseNanos: bigint): boolean {
    if (this.committedAndReserved() + worstCaseNanos > this.maxUsdNanos) return false;
    this.calls.set(callId, { status: "RESERVED", reservedNanos: worstCaseNanos, actualNanos: 0n });
    return true;
  }
  private reserved(callId: string): Call {
    const c = this.calls.get(callId);
    assert.ok(c && c.status === "RESERVED", `${callId} is not reserved`);
    return c;
  }
  settle(callId: string, actualNanos: bigint): void {
    Object.assign(this.reserved(callId), { status: "SETTLED", actualNanos });
  }
  // A timeout whose outcome is unknown keeps its worst-case reservation: it is never refunded to zero.
  markAmbiguousTimeout(callId: string): void {
    this.reserved(callId).status = "AMBIGUOUS_ESTIMATE";
  }
}

{
  const USD = 1_000_000_000n;
  const ledger = new AiBudgetLedger(5n * USD);
  // Ten parallel calls each reserve $0.80 worst case: six fit under $5.00.
  let admitted = 0;
  for (let i = 0; i < 10; i++) if (ledger.reserve(`call-${i}`, 800_000_000n)) admitted++;
  assert.equal(admitted, 6);
  ledger.markAmbiguousTimeout("call-0");
  for (let i = 1; i <= 5; i++) ledger.settle(`call-${i}`, 350n);
  // $5.00 less ($0.80 + 1750 nanos) leaves room for five more $0.80 reservations.
  let wave2 = 0;
  for (let i = 10; i < 20; i++) if (ledger.reserve(`call-${i}`, 800_000_000n)) wave2++;
  assert.equal(wave2, 5);
  assert.equal(ledger.committedAndReserved(), 4_800_001_750n);
  console.log("PASS [2/2 AI budget ledger]: parallel reservations stop at the cap; an ambiguous timeout stays charged; 350-nano settlements are exact");
}

console.log("ALL passed (simulation of a design, no shipped code)");
