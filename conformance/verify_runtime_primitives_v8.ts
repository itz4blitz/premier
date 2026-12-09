// SPDX-License-Identifier: MIT OR Apache-2.0
// Real Node.js V8 Executable Fuzz & Invariant Proof Suite for Premier v5 Runtime Primitives:
// 1. ADR-0023 GCRA Rate Limiter (exact burst, 0-write rejection, exact retryAfterMs)
// 2. ADR-0023 Weighted Fair Queue (3:1 tenant weighting, zero starvation)
// 3. ADR-0015 v5 instanceEpoch-Tagged Isolate Memory Lease Table (concurrent stacking + crash eviction + TTL + idempotent release)
// 4. ADR-0020 v5 2-Phase Reserve->Settle usd_nanos AI Budget Ledger (parallel race-proof + AMBIGUOUS_ESTIMATE)

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

// ============================================================================
// 1. GCRA Rate Limiter (ADR-0023)
// ============================================================================
class GcraLimiter {
  constructor(ratePerSec, burst) {
    this.emissionMs = 1000 / ratePerSec; // T
    this.burstAllowanceMs = burst * this.emissionMs; // tau = burst * T
    this.tatMs = 0;
    this.rowsWritten = 0;
  }
  check(nowMs, cost = 1) {
    const increment = cost * this.emissionMs;
    const baseTat = Math.max(this.tatMs, nowMs);
    const newTat = baseTat + increment;
    const allowAt = newTat - this.burstAllowanceMs;
    if (allowAt > nowMs) {
      // Rejected: 0 rowsWritten!
      return { allowed: false, retryAfterMs: Math.ceil(allowAt - nowMs), rowsWritten: 0 };
    }
    this.tatMs = newTat;
    this.rowsWritten++;
    return { allowed: true, retryAfterMs: 0, rowsWritten: 1 };
  }
}

{
  // 10 req/s (T=100ms), burst=5 (tau=500ms)
  const lim = new GcraLimiter(10, 5);
  let t = 1_000_000;
  // First 5 requests at t=0 MUST be admitted
  for (let i = 0; i < 5; i++) {
    const r = lim.check(t);
    assert(r.allowed === true && r.rowsWritten === 1, `GCRA burst #${i} should admit`);
  }
  // 6th request at t=0 MUST be rejected with 0 rowsWritten and retryAfterMs === 100
  const rej = lim.check(t);
  assert(rej.allowed === false && rej.rowsWritten === 0 && rej.retryAfterMs === 100, `GCRA reject mismatch: ${JSON.stringify(rej)}`);
  // 1,000 DDoS rejected requests MUST write 0 rows total!
  const writesBeforeDdos = lim.rowsWritten;
  for (let i = 0; i < 1000; i++) {
    const d = lim.check(t + 50);
    assert(d.allowed === false && d.rowsWritten === 0 && d.retryAfterMs === 50, `GCRA DDoS reject #${i}`);
  }
  assert(lim.rowsWritten === writesBeforeDdos, "GCRA wrote rows during DDoS rejections!");
  // At t + 100ms, exactly 1 request is admitted
  const next = lim.check(t + 100);
  assert(next.allowed === true, "GCRA should admit at t + retryAfterMs");
  // Fuzz 5,000 random arrivals: total admitted in any 1s window <= rate + burst
  const fLim = new GcraLimiter(20, 10);
  const admittedTimes = [];
  let now = 0;
  for (let i = 0; i < 5000; i++) {
    now += (i * 17) % 13; // deterministic pseudo-random inter-arrival 0..12ms
    if (fLim.check(now).allowed) admittedTimes.push(now);
  }
  for (let i = 0; i < admittedTimes.length; i++) {
    let countInWindow = 0;
    for (let j = i; j < admittedTimes.length && admittedTimes[j] - admittedTimes[i] < 1000; j++) {
      countInWindow++;
    }
    assert(countInWindow <= 30, `GCRA window exceeded rate(20)+burst(10): ${countInWindow}`);
  }
  console.log(`PASS [1/4 GCRA]: 1000 DDoS rejects = 0 rowsWritten; 5,000-arrival fuzz strictly <= rate+burst (${admittedTimes.length} admitted)`);
}

// ============================================================================
// 2. Weighted Fair Queue (ADR-0023)
// ============================================================================
class WeightedFairQueue {
  constructor() {
    this.vPool = 0;
    this.vLast = new Map();
    this.queue = [];
  }
  enqueue(tenantId, weight, itemId, cost = 1) {
    const prev = this.vLast.get(tenantId) ?? 0;
    const vStart = Math.max(this.vPool, prev);
    const vFinish = vStart + cost / weight;
    this.vLast.set(tenantId, vFinish);
    this.queue.push({ tenantId, itemId, vFinish });
  }
  dequeue() {
    if (this.queue.length === 0) return null;
    this.queue.sort((a, b) => a.vFinish - b.vFinish || a.itemId.localeCompare(b.itemId));
    const next = this.queue.shift();
    this.vPool = Math.max(this.vPool, next.vFinish);
    return next;
  }
}

{
  const wfq = new WeightedFairQueue();
  // Noisy whale enqueues 300 jobs (weight 1); enterprise tenant enqueues 300 jobs (weight 3)
  for (let i = 0; i < 300; i++) {
    wfq.enqueue("whale", 1, `w-${String(i).padStart(4, "0")}`);
    wfq.enqueue("enterprise", 3, `e-${String(i).padStart(4, "0")}`);
  }
  const counts = { whale: 0, enterprise: 0 };
  // Drain first 200 jobs -> enterprise MUST get ~150 (75%) and whale ~50 (25%) â€” exact 3:1!
  for (let i = 0; i < 200; i++) {
    counts[wfq.dequeue().tenantId]++;
  }
  assert(counts.enterprise === 150 && counts.whale === 50, `Expected 150:50 fair ratio, got ${JSON.stringify(counts)}`);
  console.log(`PASS [2/4 Weighted Fair Queue]: Exact 3:1 fairness verified under 600-job contention (enterprise=150, whale=50)`);
}

// ============================================================================
// 3. Isolate Memory Lease Table with instanceEpoch (ADR-0015 v5)
// ============================================================================
class IsolateMemoryLeaseTable {
  constructor(doCapBytes = 8 * 1024 * 1024, isolateCapBytes = 32 * 1024 * 1024, ttlMs = 30_000) {
    this.doCapBytes = doCapBytes;
    this.isolateCapBytes = isolateCapBytes;
    this.ttlMs = ttlMs;
    this.leases = new Map();
  }
  evictStale(doId, currentInstanceEpoch, nowMs) {
    for (const [token, lease] of this.leases.entries()) {
      const expired = nowMs >= lease.expiresAt;
      const deadEpoch = lease.doId === doId && lease.instanceEpoch !== currentInstanceEpoch;
      if (expired || deadEpoch) {
        this.leases.delete(token);
      }
    }
  }
  usedTotal() {
    let s = 0;
    for (const l of this.leases.values()) s += l.bytes;
    return s;
  }
  usedByDo(doId) {
    let s = 0;
    for (const l of this.leases.values()) if (l.doId === doId) s += l.bytes;
    return s;
  }
  acquire(doId, instanceEpoch, decompressedBytes, nowMs) {
    this.evictStale(doId, instanceEpoch, nowMs);
    const bytes = decompressedBytes * 2; // ADR-0015: decoded JS heap = 2x decompressed!
    if (this.usedByDo(doId) + bytes > this.doCapBytes) return null;
    if (this.usedTotal() + bytes > this.isolateCapBytes) return null;
    const token = Symbol("lease");
    this.leases.set(token, { doId, instanceEpoch, bytes, expiresAt: nowMs + this.ttlMs });
    let released = false;
    return {
      release: () => {
        if (released) return; // idempotent!
        released = true;
        this.leases.delete(token);
      },
    };
  }
}

{
  const MB = 1024 * 1024;
  const tbl = new IsolateMemoryLeaseTable(8 * MB, 32 * MB, 30_000);
  const epochA1 = Symbol("doA-v1");
  // Concurrent ctx.all in DO-A: two 2 MiB decompressed blobs (= 4 MiB + 4 MiB = 8 MiB heap) MUST STACK!
  const l1 = tbl.acquire("do-A", epochA1, 2 * MB, 1000);
  const l2 = tbl.acquire("do-A", epochA1, 2 * MB, 1000);
  assert(l1 && l2 && tbl.usedByDo("do-A") === 8 * MB, "Concurrent same-epoch leases must stack to 8 MiB!");
  // 3rd concurrent op on DO-A MUST be deferred (not evicting l1/l2!)
  const l3 = tbl.acquire("do-A", epochA1, 1 * MB, 1000);
  assert(l3 === null && tbl.usedByDo("do-A") === 8 * MB, "3rd op must defer without evicting active same-epoch leases!");
  // Double-release must NOT underflow
  l1.release();
  l1.release();
  assert(tbl.usedByDo("do-A") === 4 * MB, "Idempotent release check failed");
  // Simulate DO-A ctx.abort() (l2 NEVER released!) -> reconstructed with epochA2 -> stale epochA1 auto-evicted!
  const epochA2 = Symbol("doA-v2");
  const l4 = tbl.acquire("do-A", epochA2, 4 * MB, 1500);
  assert(l4 !== null && tbl.usedByDo("do-A") === 8 * MB, "Stale post-abort epochA1 must auto-evict cleanly!");
  // 4 different DOs fill 32 MiB isolate cap; 5th DO defers cleanly
  const eB = Symbol("B"), eC = Symbol("C"), eD = Symbol("D"), eE = Symbol("E");
  assert(tbl.acquire("do-B", eB, 4 * MB, 1500) !== null);
  assert(tbl.acquire("do-C", eC, 4 * MB, 1500) !== null);
  assert(tbl.acquire("do-D", eD, 4 * MB, 1500) !== null);
  assert(tbl.usedTotal() === 32 * MB);
  assert(tbl.acquire("do-E", eE, 1 * MB, 1500) === null, "Isolate 32 MiB cap must reject 5th DO!");
  // After 30s TTL expires without release, stale leases auto-evict and do-E succeeds!
  assert(tbl.acquire("do-E", eE, 2 * MB, 32_000) !== null && tbl.usedTotal() === 4 * MB, "30s TTL eviction failed!");
  console.log("PASS [3/4 Isolate Memory Lease Table]: Same-epoch stacking, post-abort eviction, 32 MiB cap, 30s TTL, idempotent release 100% verified!");
}

// ============================================================================
// 4. 2-Phase Reserve -> Settle usd_nanos AI Budget Ledger (ADR-0020 v5)
// ============================================================================
class AiBudgetLedger {
  constructor(maxUsdNanos) {
    this.maxUsdNanos = maxUsdNanos;
    this.calls = new Map();
  }
  committedAndReserved() {
    let total = 0n;
    for (const c of this.calls.values()) {
      total += c.status === "SETTLED" ? c.actualNanos : c.reservedNanos;
    }
    return total;
  }
  reserve(callId, worstCaseNanos) {
    if (this.committedAndReserved() + worstCaseNanos > this.maxUsdNanos) {
      return { ok: false, reason: "BUDGET_EXCEEDED" };
    }
    this.calls.set(callId, { status: "RESERVED", reservedNanos: worstCaseNanos, actualNanos: 0n });
    return { ok: true };
  }
  settle(callId, actualNanos) {
    const c = this.calls.get(callId);
    assert(c && c.status === "RESERVED", `Invalid settle on ${callId}`);
    c.status = "SETTLED";
    c.actualNanos = actualNanos;
  }
  markAmbiguousTimeout(callId) {
    const c = this.calls.get(callId);
    assert(c && c.status === "RESERVED", `Invalid timeout on ${callId}`);
    // ADR-0020 INVARIANT: NEVER refund ambiguous timeout to $0! Keep worst-case reservedNanos counted!
    c.status = "AMBIGUOUS_ESTIMATE";
  }
}

{
  const USD = 1_000_000_000n; // 1 USD = 10^9 usd_nanos
  const ledger = new AiBudgetLedger(5n * USD); // $5.00 cap
  // 10 parallel ctx.map calls each reserving $0.80 worst-case -> ONLY 6 can reserve ($4.80), calls 7..10 rejected!
  let admitted = 0, rejected = 0;
  for (let i = 0; i < 10; i++) {
    const r = ledger.reserve(`call-${i}`, 800_000_000n);
    if (r.ok) admitted++;
    else rejected++;
  }
  assert(admitted === 6 && rejected === 4, `Expected 6 admitted / 4 rejected, got ${admitted}/${rejected}`);
  assert(ledger.committedAndReserved() <= 5n * USD, "Budget overspent!");
  // Call 0 times out ambiguously -> stays charged at $0.80 (NEVER refunded to $0!)
  ledger.markAmbiguousTimeout("call-0");
  // Calls 1..5 settle at ultra-cheap $0.000_000_350 (350 usd_nanos â€” zero sub-micro truncation!)
  for (let i = 1; i <= 5; i++) ledger.settle(`call-${i}`, 350n);
  // Headroom is now $5.00 - ($0.80 + 1750 nanos) = $4.19999825 -> 5 more $0.80 calls fit ($4.00), 6th rejected!
  let wave2 = 0;
  for (let i = 10; i < 20; i++) {
    if (ledger.reserve(`call-${i}`, 800_000_000n).ok) wave2++;
  }
  assert(wave2 === 5, `Expected 5 in wave2, got ${wave2}`);
  assert(ledger.committedAndReserved() === 4_800_001_750n, `Exact nanos mismatch: ${ledger.committedAndReserved()}`);
  console.log(`PASS [4/4 usd_nanos AI Ledger]: Parallel cap enforced, AMBIGUOUS_ESTIMATE non-refunded, 350-nano precision exact (${ledger.committedAndReserved()} nanos <= 5000000000)!`);
}

console.log("\nALL 4/4 REAL NODE V8 RUNTIME PRIMITIVES & FUZZ PROOFS PASSED 100%!");
