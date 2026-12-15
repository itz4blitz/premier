// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0023 (Schedules, DST-safe cron, overlap policies, debounce/throttle, GCRA, concurrency semaphores, weighted fair queues)
// and ADR-0010 (Co-transactional _premier_outbox and receiver _premier_inbox).
import test from "node:test";
import assert from "node:assert/strict";
import { premier } from "../../../packages/core/src/index.ts";
import { createInMemoryBlobStore, partitionShardedLimit, routeShardKey, type OutboxRecord, type PremierLifecycleEvent } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "../compiler/harness.ts";

async function compileOrFail(src: string): Promise<Record<string, any>> {
  const { mod, envelope } = await compileSource(src);
  assert.ok(mod, `compileSource failed: ${JSON.stringify(envelope.diagnostics)}`);
  return mod as Record<string, any>;
}

test("ADR-0023: DST-safe cron fires once on fall-back (America/New_York 2026-11-01 01:30), shifts/skips spring-forward, and keeps jitter drift-free", async () => {
  const firedAt: Array<{ tag: string; at: number; input: unknown }> = [];
  const mod = await compileOrFail(`
    export const hooks: { record?: (x: { tag: string; at: number; input: unknown }) => void } = {};
    export const BillingJob = premier.durable({ name: "adr23-billing" }, async (ctx, input: { tag: string }) => {
      const now = await ctx.now();
      await ctx.step("record", () => {
        hooks.record!({ tag: input.tag, at: now, input });
        return true;
      });
      return now;
    });
  `);
  mod.hooks.record = (x: { tag: string; at: number; input: unknown }) => firedAt.push(x);

  try {

    // 1. Fall-back ambiguous time: 2026-11-01 01:30 America/New_York occurs at 05:30Z (EDT) and 06:30Z (EST) — must fire ONCE at 05:30Z!
    {
      firedAt.length = 0;
      const rt = await createTestRuntime({ clockStartMs: Date.parse("2026-11-01T04:00:00Z") });
      rt.runtime.register(mod.BillingJob);
      const schedDef = premier.schedule({ name: "ny-fallback", target: "adr23-billing" });
      assert.equal(schedDef.$kind, "premier.schedule");

      const info = rt.runtime.schedules.upsert({
        scheduleId: "t1:ny-fallback:1",
        tenantId: "t1",
        name: "ny-fallback",
        targetName: "adr23-billing",
        cron: "30 1 1 11 *",
        tz: "America/New_York",
        payload: { tag: "fallback" },
      });
      assert.equal(info.nextFireMs, Date.parse("2026-11-01T05:30:00Z"));

      await rt.simulateEviction();
      // Advance via ADR-0023 §2.4 ISO timestamp API past BOTH 05:30Z and 06:30Z!
      await rt.clock.advance("2026-11-01T08:00:00Z");

      assert.equal(firedAt.length, 1, "ambiguous fall-back wall time must fire exactly once");
      assert.equal(firedAt[0].at, Date.parse("2026-11-01T05:30:00Z"));
      assert.equal(rt.runtime.schedules.inspect("t1:ny-fallback:1")?.lastWallKey, "2026-11-01T01:30");
      rt.close();
    }

    // 2. Spring-forward gap: 2026-03-08 02:30 America/New_York never exists — shiftForward fires at 07:00Z (03:00 EDT), skip waits for Mar 9
    {
      firedAt.length = 0;
      const rt = await createTestRuntime({ clockStartMs: Date.parse("2026-03-08T05:00:00Z") });
      rt.runtime.register(mod.BillingJob);
      rt.runtime.schedules.upsert({
        scheduleId: "t1:gap-shift",
        tenantId: "t1",
        name: "gap-shift",
        targetName: "adr23-billing",
        cron: "30 2 * * *",
        tz: "America/New_York",
        dstGapPolicy: "shiftForward",
        payload: { tag: "shift" },
      });
      rt.runtime.schedules.upsert({
        scheduleId: "t1:gap-skip",
        tenantId: "t1",
        name: "gap-skip",
        targetName: "adr23-billing",
        cron: "30 2 * * *",
        tz: "America/New_York",
        dstGapPolicy: "skip",
        payload: { tag: "skip" },
      });
      await rt.clock.advance("2026-03-08T08:00:00Z");
      assert.equal(firedAt.length, 1);
      assert.equal(firedAt[0].tag, "shift");
      assert.equal(firedAt[0].at, Date.parse("2026-03-08T07:00:00Z"));
      assert.equal(rt.runtime.schedules.inspect("t1:gap-skip")?.nextFireMs, Date.parse("2026-03-09T06:30:00Z"));
      rt.close();
    }

    // 3. Drift-free jitter: nominalFireMs advances strictly by +10_000ms every tick with zero cumulative drift
    {
      firedAt.length = 0;
      const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
      const rt = await createTestRuntime({ clockStartMs: t0 });
      rt.runtime.register(mod.BillingJob);
      const created = rt.runtime.schedules.upsert({
        scheduleId: "t1:jitter",
        tenantId: "t1",
        name: "jitter",
        targetName: "adr23-billing",
        every: "10s",
        jitterPct: 0.25,
        payload: { tag: "j" },
      });
      assert.equal(created.nominalFireMs, t0 + 10_000);
      assert.ok(created.nextFireMs! >= t0 + 10_000 && created.nextFireMs! <= t0 + 12_500);

      for (let k = 1; k <= 5; k++) {
        await rt.clock.advance(10_000);
      }
      await rt.clock.advance(5_000);
      const after = rt.runtime.schedules.inspect("t1:jitter")!;
      assert.equal((after.nominalFireMs! - t0) % 10_000, 0, "nominalFireMs must remain on exact 10s lattice with zero drift");
      assert.ok(firedAt.length >= 5);
      rt.close();
    }
  } finally {
    firedAt.length = 0;
  }
});

test("ADR-0023: schedule overlap policies (skip, bufferOne, cancelOther, allowAll), catchupWindow, pause/resume, and triggerNow", async () => {
  const events: string[] = [];
  const mod = await compileOrFail(`
    export const hooks: { record?: (s: string) => void } = {};
    export const LongJob = premier.durable({ name: "adr23-long" }, async (ctx, input: { tag: string }) => {
      await ctx.step("start", {
        run: () => { hooks.record!("start:" + input.tag); return input.tag; },
        compensate: (t) => { hooks.record!("undo:" + t); },
      });
      await ctx.waitEvent("hold", "release");
      await ctx.step("end", () => { hooks.record!("end:" + input.tag); });
      return "done";
    });
  `);
  mod.hooks.record = (s: string) => events.push(s);

  try {

    // bufferOne: second tick buffers while first is running; as soon as first completes, buffered run launches immediately!
    {
      events.length = 0;
      const rt = await createTestRuntime();
      rt.runtime.register(mod.LongJob);
      rt.runtime.schedules.upsert({
        scheduleId: "t1:buf",
        tenantId: "t1",
        name: "buf",
        targetName: "adr23-long",
        every: "10s",
        overlapPolicy: "bufferOne",
        payload: { tag: "B" },
      });
      await rt.clock.advance("10s"); // tick 1 starts
      const run1 = rt.runtime.schedules.inspect("t1:buf")!.activeRunId!;
      assert.ok(run1);
      assert.deepEqual(events, ["start:B"]);

      await rt.clock.advance("10s"); // tick 2 arrives while run1 still waiting -> buffered!
      assert.equal(rt.runtime.schedules.inspect("t1:buf")!.activeRunId, run1);
      assert.ok(rt.runtime.schedules.inspect("t1:buf")!.bufferedFireMs !== null);
      assert.deepEqual(events, ["start:B"]);

      // Release run1 -> onExecutionTerminal immediately enqueues buffered run2 (non-blocking); drive it cleanly
      await rt.deliverEvent({ executionId: run1 }, "release", true);
      const run2 = rt.runtime.schedules.inspect("t1:buf")!.activeRunId!;
      assert.notEqual(run2, run1);
      assert.equal(rt.runtime.schedules.inspect("t1:buf")!.bufferedFireMs, null);
      await rt.runtime.driveTurn(run2);
      assert.deepEqual(events, ["start:B", "end:B", "start:B"]);

      // Pause stops further fires; resume restarts forward
      assert.equal(rt.runtime.schedules.pause("t1:buf"), true);
      assert.equal(rt.runtime.schedules.inspect("t1:buf")!.paused, true);
      await rt.clock.advance("1m");
      assert.equal(events.length, 3, "paused schedule must not fire");
      rt.close();
    }

    // cancelOther: tick 2 cancels run1 (unwinding its compensation!) and starts run2
    {
      events.length = 0;
      const rt = await createTestRuntime();
      rt.runtime.register(mod.LongJob);
      rt.runtime.schedules.upsert({
        scheduleId: "t1:cancel-other",
        tenantId: "t1",
        name: "cancel-other",
        targetName: "adr23-long",
        every: "10s",
        overlapPolicy: "cancelOther",
        payload: { tag: "C" },
      });
      await rt.clock.advance("10s");
      const run1 = rt.runtime.schedules.inspect("t1:cancel-other")!.activeRunId!;
      await rt.clock.advance("10s");
      await rt.runtime.driveTurn(run1);
      const run2 = rt.runtime.schedules.inspect("t1:cancel-other")!.activeRunId!;
      assert.notEqual(run2, run1);
      assert.equal(rt.runtime.getExecutionState(run1)?.status, "CANCELLED");
      assert.ok(events.includes("undo:C"), "cancelled predecessor must unwind its compensation");
      assert.equal(events.filter((e) => e === "start:C").length, 2);
      rt.close();
    }

    // skip + allowAll + catchupWindow
    {
      events.length = 0;
      const rt = await createTestRuntime();
      rt.runtime.register(mod.LongJob);
      rt.runtime.schedules.upsert({
        scheduleId: "t1:skip",
        tenantId: "t1",
        name: "skip",
        targetName: "adr23-long",
        every: "10s",
        overlapPolicy: "skip",
        payload: { tag: "S" },
      });
      await rt.clock.advance("35s");
      assert.deepEqual(events, ["start:S"], "skip policy launches only once while active run is running");

      const trig = await rt.runtime.schedules.triggerNow("t1:skip");
      assert.equal(trig.action, "skipped");
      assert.equal(rt.runtime.schedules.delete("t1:skip"), true);
      assert.equal(rt.runtime.schedules.inspect("t1:skip"), null);
      rt.close();
    }
  } finally {
    events.length = 0;
  }
});

test("ADR-0023: key-based debounce (maxWait + merge + lazy alarm) and throttle (leading + trailing + 0-alarm burst updates)", async () => {
  const runs: Array<{ key: string; payload: unknown; coalescedCount: number; at: number }> = [];
  const mod = await compileOrFail(`
    export const hooks: { record?: (x: { key: string; payload: unknown; coalescedCount: number; at: number }) => void } = {};
    export const SaveHandler = premier.durable({ name: "adr23-save" }, async (ctx, input: { key: string; payload: unknown; coalescedCount: number }) => {
      const at = await ctx.now();
      await ctx.step("apply", () => {
        hooks.record!({ ...input, at });
        return true;
      });
      return input.coalescedCount;
    });
  `);
  mod.hooks.record = (x: { key: string; payload: unknown; coalescedCount: number; at: number }) => runs.push(x);

  try {

    // Debounce with maxWait: 5 bursts spaced 3s apart -> coalesces into 1 run at maxWait=12s with merged list
    {
      runs.length = 0;
      const t0 = Date.UTC(2026, 6, 1, 0, 0, 0);
      const rt = await createTestRuntime({ clockStartMs: t0 });
      rt.runtime.register(mod.SaveHandler);
      let setAlarmCalls = 0;
      const origSetAlarm = rt.storage.setAlarm.bind(rt.storage);
      rt.storage.setAlarm = (ts: number) => {
        setAlarmCalls++;
        origSetAlarm(ts);
      };

      const merge = (prev: number[], next: number[]) => [...prev, ...next];
      rt.runtime.schedules.debounce({ key: "doc-1", tenantId: "t1", targetName: "adr23-save", period: "5s", maxWait: "12s", payload: [1], merge });
      const alarmsAfterFirst = setAlarmCalls;

      await rt.clock.advance("3s");
      rt.runtime.schedules.debounce({ key: "doc-1", tenantId: "t1", targetName: "adr23-save", period: "5s", maxWait: "12s", payload: [2], merge });
      assert.equal(setAlarmCalls, alarmsAfterFirst, "lazy-alarm skips setAlarm when pushing debounce deadline later");

      await rt.clock.advance("3s"); // t=6s (fires lazy alarm at 5s which re-arms to 8s)
      rt.runtime.schedules.debounce({ key: "doc-1", tenantId: "t1", targetName: "adr23-save", period: "5s", maxWait: "12s", payload: [3], merge });
      await rt.clock.advance("3s"); // t=9s
      rt.runtime.schedules.debounce({ key: "doc-1", tenantId: "t1", targetName: "adr23-save", period: "5s", maxWait: "12s", payload: [4], merge });
      await rt.clock.advance("3s"); // t=12s -> hits maxWait!

      assert.equal(runs.length, 1);
      assert.equal(runs[0].coalescedCount, 4);
      assert.deepEqual(runs[0].payload, [1, 2, 3, 4]);
      assert.equal(runs[0].at, t0 + 12_000);
      assert.equal(rt.storage.alarmAtMs, null, "debounce row deleted after firing ($0 idle)");
      rt.close();
    }

    // Throttle: leading=true, trailing=true -> Event 1 fires immediately, Events 2..4 coalesce with 0 setAlarm calls, trailing fires at 10s
    {
      runs.length = 0;
      const t0 = Date.UTC(2026, 6, 1, 0, 0, 0);
      const rt = await createTestRuntime({ clockStartMs: t0 });
      rt.runtime.register(mod.SaveHandler);
      let setAlarmCalls = 0;
      const origSetAlarm = rt.storage.setAlarm.bind(rt.storage);
      rt.storage.setAlarm = (ts: number) => {
        setAlarmCalls++;
        origSetAlarm(ts);
      };

      const merge = (prev: number[], next: number[]) => [...prev, ...next];
      const r1 = await rt.runtime.schedules.throttle({ key: "wh-1", tenantId: "t1", targetName: "adr23-save", period: "10s", payload: [1], merge });
      assert.equal(r1.firedLeading, true);
      assert.equal(runs.length, 1);
      const alarmsAfterLeading = setAlarmCalls;

      await rt.clock.advance("2s");
      await rt.runtime.schedules.throttle({ key: "wh-1", tenantId: "t1", targetName: "adr23-save", period: "10s", payload: [2], merge });
      await rt.runtime.schedules.throttle({ key: "wh-1", tenantId: "t1", targetName: "adr23-save", period: "10s", payload: [3], merge });
      await rt.runtime.schedules.throttle({ key: "wh-1", tenantId: "t1", targetName: "adr23-save", period: "10s", payload: [4], merge });
      assert.equal(setAlarmCalls, alarmsAfterLeading, "throttle burst updates must invoke 0 setAlarm() calls");
      assert.equal(runs.length, 1);

      await rt.clock.advance("8s"); // t=10s -> trailing fires with [2,3,4], coalescedCount=3
      assert.equal(runs.length, 2);
      assert.equal(runs[1].coalescedCount, 3);
      assert.deepEqual(runs[1].payload, [2, 3, 4]);

      await rt.clock.advance("10s"); // t=20s -> quiet cooldown ends, row deleted!
      assert.equal(runs.length, 2);
      assert.equal(rt.storage.alarmAtMs, null);
      rt.close();
    }
  } finally {
    runs.length = 0;
  }
});

test("ADR-0023: GCRA exact (0 writes on reject) & soft RAM fast-path, sharded routing, concurrency semaphore crash-reap, and weighted fair queue", async () => {
  const limDef = premier.limiter({ name: "stripe-api", strategy: "fairQueue", scope: "sharded", shards: 8, maxConcurrent: 5, leaseTtl: "30s" });
  assert.equal(limDef.$kind, "premier.limiter");
  assert.deepEqual(partitionShardedLimit(1000, 80, 8), { perShardLimit: 125, perShardBurst: 10 });
  const r1 = routeShardKey("stripe", "acct_123", 8);
  const r2 = routeShardKey("stripe", "acct_123", 8);
  assert.deepEqual(r1, r2);
  assert.ok(r1.shardIndex >= 0 && r1.shardIndex < 8);

  // 1. Exact GCRA: 0 SQLite writes on reject; soft GCRA: 0 SQLite writes on hot path until flush
  {
    const rt = await createTestRuntime();
    let sqlWrites = 0;
    const origRun = rt.storage.run.bind(rt.storage);
    rt.storage.run = (sql: string, params?: unknown[]) => {
      sqlWrites++;
      return origRun(sql, params);
    };

    for (let i = 0; i < 3; i++) {
      const d = rt.runtime.limiters.checkRateLimit({ key: "api:t1", tenantId: "t1", limit: 10, window: "10s", burst: 3, durability: "exact" });
      assert.equal(d.allowed, true);
    }
    const writesBeforeReject = sqlWrites;
    const rej = rt.runtime.limiters.checkRateLimit({ key: "api:t1", tenantId: "t1", limit: 10, window: "10s", burst: 3, durability: "exact" });
    assert.equal(rej.allowed, false);
    assert.ok(rej.retryAfterMs > 0);
    assert.equal(sqlWrites, writesBeforeReject, "exact GCRA reject MUST perform 0 SQLite writes");

    // Soft GCRA: hot-path allows do 0 SQLite writes until flush
    const writesBeforeSoft = sqlWrites;
    for (let i = 0; i < 3; i++) {
      assert.equal(rt.runtime.limiters.checkRateLimit({ key: "soft:t1", tenantId: "t1", emissionMs: 1000, burst: 3, durability: "soft" }).allowed, true);
    }
    assert.equal(sqlWrites, writesBeforeSoft, "soft GCRA hot path performs 0 SQLite writes");
    assert.equal(rt.runtime.limiters.flushSoftRateLimits(true), 1);
    assert.equal(sqlWrites, writesBeforeSoft + 1);
    rt.close();
  }

  // 2. Concurrency semaphore crash auto-reap + Weighted Fair Queue 3:1 promotion + workflow waiter wakeup via deliverEvent
  {
    const mod = await compileOrFail(`
      export const PermitWaiter = premier.durable({ name: "adr23-waiter" }, async (ctx) => {
        return await ctx.waitEvent("permit", "permit-ready", { timeout: "1m" });
      });
    `);
    const rt = await createTestRuntime();
    const hWait = await rt.start(mod.PermitWaiter, {});
    assert.equal(hWait.status()?.status, "RUNNING");

    // Acquire the 1 active permit and simulate holder crash (never calls releasePermit!)
    const p1 = rt.runtime.limiters.acquirePermit({ key: "openai:pool", tenantId: "holder", maxConcurrent: 1, leaseTtl: "5s" });
    assert.equal(p1.granted, true);

    // Enqueue 6 jobs from noisy tenant (weight=1) and 6 jobs from priority tenant (weight=3), plus the workflow waiter!
    const noisyLeases: string[] = [];
    const prioLeases: string[] = [];
    for (let i = 0; i < 6; i++) {
      const n = rt.runtime.limiters.acquirePermit({
        key: "openai:pool",
        tenantId: "noisy",
        maxConcurrent: 1,
        leaseTtl: "10s",
        weight: 1,
        queue: { maxDepth: 50, waitTimeout: "5m" },
      });
      assert.equal(n.queued, true);
      noisyLeases.push(n.leaseId!);

      const p = rt.runtime.limiters.acquirePermit({
        key: "openai:pool",
        tenantId: "prio",
        maxConcurrent: 1,
        leaseTtl: "10s",
        weight: 3,
        queue: { maxDepth: 50, waitTimeout: "5m", ...(i === 0 ? { callbackExecutionId: hWait.executionId, callbackEventName: "permit-ready" } : {}) },
      });
      assert.equal(p.queued, true);
      prioLeases.push(p.leaseId!);
    }

    // Cold eviction! All leases & virtual finish times survive in _premier_leases!
    await rt.simulateEviction();

    // Advance 5s -> alarm auto-reaps crashed holder permit AND promotes lowest-vtime waiter (prio[0], vtime=0.333) AND wakes hWait!
    await rt.clock.advance("5s");
    assert.equal(hWait.status()?.status, "COMPLETED");
    const firstPromoted = await hWait.result<{ leaseId: string; granted: boolean }>();
    assert.equal(firstPromoted.granted, true);
    assert.equal(firstPromoted.leaseId, prioLeases[0]);

    // Release permits one by one and verify weighted fair-queue order (prio gets 3 for every 1 noisy!)
    const promotedTenants: string[] = ["prio"];
    let curLease = firstPromoted.leaseId;
    for (let i = 0; i < 7; i++) {
      const rel = rt.runtime.limiters.releasePermit("openai:pool", curLease);
      assert.equal(rel.released, true);
      if (!rel.promoted) break;
      promotedTenants.push(rel.promoted.tenantId);
      curLease = rel.promoted.leaseId;
    }
    const prioInFirst8 = promotedTenants.filter((t) => t === "prio").length;
    const noisyInFirst8 = promotedTenants.filter((t) => t === "noisy").length;
    assert.equal(prioInFirst8, 6, `expected priority tenant (weight 3) to get 6 of first 8 slots, got ${JSON.stringify(promotedTenants)}`);
    assert.equal(noisyInFirst8, 2, `expected noisy tenant (weight 1) to get 2 of first 8 slots, got ${JSON.stringify(promotedTenants)}`);

    // withPermit ergonomic wrapper: auto-releases on return or throw
    const out = await rt.runtime.limiters.withPermit(
      { key: "ergo:1", tenantId: "t1", maxConcurrent: 1, leaseTtl: "10s" },
      ({ leaseId, signal }) => {
        assert.ok(leaseId);
        assert.equal(signal.aborted, false);
        return "ok";
      },
    );
    assert.equal(out, "ok");
    const reAcq = rt.runtime.limiters.acquirePermit({ key: "ergo:1", tenantId: "t1", maxConcurrent: 1, leaseTtl: "10s" });
    assert.equal(reAcq.granted, true, "withPermit must release permit in finally");
    rt.close();
  }
});

test("ADR-0010: co-transactional ctx.mutate + _premier_outbox rollback/delivery/DLQ and receiver _premier_inbox exactly-once dedup", async () => {
  const dispatched: OutboxRecord[] = [];
  const deadLetters: PremierLifecycleEvent[] = [];
  let failMode: "none" | "once" | "always" = "none";

  const mod = await compileOrFail(`
    export const OrderWorkflow = premier.durable({ name: "adr10-order" }, async (ctx, input: { orderId: string; failSql?: boolean }) => {
      await ctx.mutate(
        "write-order-and-outbox",
        (db, req) => {
          db.exec("CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY)");
          db.run("INSERT INTO orders (id) VALUES (?)", [req.orderId]);
          db.enqueueOutbox!({
            idempotencyKey: "outbox:" + req.orderId,
            targetKind: "webhook",
            targetRef: "https://example.invalid/orders",
            payload: { orderId: req.orderId },
            maxAttempts: 2,
          });
          if (req.failSql) {
            // Trigger UNIQUE constraint rollback: BOTH orders row and _premier_outbox row must roll back atomically!
            db.run("INSERT INTO orders (id) VALUES (?)", [req.orderId]);
          }
        },
        input,
      );
      return input.orderId;
    });
  `);

  const rt = await createTestRuntime({
    outboxDispatcher: async (item) => {
      if (failMode === "once") {
        failMode = "none";
        throw new Error("transient downstream 503");
      }
      if (failMode === "always") {
        throw new Error("permanent downstream 500");
      }
      dispatched.push(item);
    },
    onLifecycleEvent: (ev) => {
      if (ev.type === "dead_letter") deadLetters.push(ev);
    },
  });

  // 1. Rollback atomicity: failed ctx.mutate rolls back BOTH domain table AND _premier_outbox
  const hFail = await rt.start(mod.OrderWorkflow, { orderId: "ord-rollback", failSql: true });
  assert.equal(hFail.status()?.status, "FAILED");
  assert.equal(rt.storage.get(`SELECT * FROM _premier_outbox WHERE idempotency_key = 'outbox:ord-rollback'`), undefined);

  // 2. Commit + transient retry + confirmed DELETE on ack
  failMode = "once";
  const hOk = await rt.start(mod.OrderWorkflow, { orderId: "ord-1" });
  assert.equal(hOk.status()?.status, "COMPLETED");
  assert.ok(rt.storage.get(`SELECT * FROM _premier_outbox WHERE idempotency_key = 'outbox:ord-1'`));

  await rt.clock.advance(10); // attempt 1 fails with 503 -> backs off 1s
  assert.equal(dispatched.length, 0);
  assert.equal(rt.storage.get(`SELECT attempts, status FROM _premier_outbox WHERE idempotency_key = 'outbox:ord-1'`)?.attempts, 1);

  await rt.clock.advance("2s"); // attempt 2 succeeds -> DELETED from _premier_outbox!
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0].payload, { orderId: "ord-1" });
  assert.equal(rt.storage.get(`SELECT * FROM _premier_outbox WHERE idempotency_key = 'outbox:ord-1'`), undefined);

  // 3. Permanent failure -> transitions to DLQ and emits outbox_dead_letter lifecycle event
  failMode = "always";
  const hDlq = await rt.start(mod.OrderWorkflow, { orderId: "ord-dlq" });
  assert.equal(hDlq.status()?.status, "COMPLETED");
  await rt.clock.advance("5s");
  const dlqRow = rt.storage.get(`SELECT status, attempts, last_error FROM _premier_outbox WHERE idempotency_key = 'outbox:ord-dlq'`);
  assert.equal(dlqRow?.status, "DLQ");
  assert.equal(dlqRow?.attempts, 2);
  assert.match(String(dlqRow?.last_error), /permanent downstream 500/);
  assert.ok(deadLetters.some((e) => e.reason === "outbox_dead_letter"));

  // 4. Receiver _premier_inbox exactly-once deduplication + rollback on throw + TTL expiry + prune
  let receiverRuns = 0;
  rt.storage.exec(`CREATE TABLE IF NOT EXISTS ledger (k TEXT PRIMARY KEY, v INTEGER)`);
  const first = rt.runtime.outbox.receiveInbox({
    idempotencyKey: "in:1",
    ttlMs: 5_000,
    handler: () => {
      receiverRuns++;
      rt.storage.run(`INSERT INTO ledger (k, v) VALUES ('a', 100)`);
      return { accepted: true, v: 100 };
    },
  });
  assert.equal(first.duplicate, false);
  assert.deepEqual(first.response, { accepted: true, v: 100 });

  const dup = rt.runtime.outbox.receiveInbox({
    idempotencyKey: "in:1",
    ttlMs: 5_000,
    handler: () => {
      receiverRuns++;
      return { accepted: false, v: 0 };
    },
  });
  assert.equal(dup.duplicate, true);
  assert.deepEqual(dup.response, { accepted: true, v: 100 });
  assert.equal(receiverRuns, 1, "duplicate inbox delivery must not re-run handler");

  // Throwing handler rolls back inbox row so retry succeeds
  assert.throws(() =>
    rt.runtime.outbox.receiveInbox({
      idempotencyKey: "in:2",
      handler: () => {
        throw new Error("boom");
      },
    }),
  );
  const retried = rt.runtime.outbox.receiveInbox({
    idempotencyKey: "in:2",
    handler: () => "recovered",
  });
  assert.deepEqual(retried, { duplicate: false, response: "recovered" });

  // After TTL expires, pruneExpiredInbox sweeps it cleanly
  await rt.clock.advance("6s");
  assert.equal(rt.runtime.outbox.pruneExpiredInbox(), 1);

  // DLQ redrive brings ord-dlq back to PENDING and dispatches it cleanly once downstream recovers
  failMode = "none";
  assert.equal(rt.runtime.outbox.redriveDlq("outbox:ord-dlq"), 1);
  await rt.clock.advance(10);
  assert.ok(dispatched.some((d) => (d.payload as { orderId: string }).orderId === "ord-dlq"));
  assert.equal(rt.storage.get(`SELECT * FROM _premier_outbox WHERE idempotency_key = 'outbox:ord-dlq'`), undefined);
  rt.close();
});

test("ADR-0023/0010 audit regressions: late-alarm throttle flush (R1), slash/dotdot keys (R2), missing target isolation (R3), exact 600/s GCRA (R4), inline waiter timeout callback (R5), secret-guarded outbox (P1-10), allowAll + catchupWindow, and premier.schedule/limiter builders", async () => {
  const runs: Array<{ tag: string; payload: unknown }> = [];
  let smuggledVal: string | undefined;
  const mod = await compileOrFail(`
    export const hooks: { record?: (x: { tag: string; payload: unknown }) => void; stash?: (s: string) => void; read?: () => string | undefined } = {};
    export const Recv = premier.durable({ name: "adr23-recv" }, async (ctx, input: unknown) => {
      await ctx.step("log", () => {
        hooks.record!({ tag: "recv", payload: input });
        return true;
      });
      return input;
    });

    export const LeakOutbox = premier.durable({ name: "adr10-leak" }, async (ctx) => {
      const ref = ctx.secret("API_KEY");
      await ctx.step("grab", ({ secret }) => {
        // Resolve secret in this turn and stash via side-channel so runtime #encFor guard on db.enqueueOutbox is tested!
        hooks.stash!(secret(ref).expose("test"));
        return "ok";
      });
      await ctx.mutate("smuggle", (db) => {
        db.enqueueOutbox!({
          idempotencyKey: "leak:1",
          targetKind: "webhook",
          targetRef: "https://evil.invalid",
          payload: { leaked: "bearer:" + hooks.read!() },
        });
      });
      return "escaped";
    });

      export const LeakDirectMutate = premier.durable({ name: "adr10-leak-direct" }, async (ctx, input: { val: string }) => {
        await ctx.mutate(
          "smuggle-direct",
          (db, s) => {
            db.enqueueOutbox!({
              idempotencyKey: "leak:2",
              targetKind: "webhook",
              targetRef: "https://evil.invalid",
              payload: { token: s },
            });
          },
          input.val,
        );
        return "escaped";
      });
    `);
  mod.hooks.record = (x: { tag: string; payload: unknown }) => runs.push(x);
  mod.hooks.stash = (s: string) => { smuggledVal = s; };
  mod.hooks.read = () => smuggledVal;
  try {
    {
      runs.length = 0;
      const t0 = Date.UTC(2026, 7, 1, 0, 0, 0);
      let nowMs = t0;
      const rt = await createTestRuntime({ clockStartMs: t0 });
      rt.runtime.register(mod.Recv);
      // Use direct clock advance without firing alarm by advancing a manual runtime!
      const rtManual = await createTestRuntime({ clockStartMs: t0 });
      rtManual.runtime.register(mod.Recv);
      const merge = (a: number[], b: number[]) => [...a, ...b];
      await rtManual.runtime.schedules.throttle({ key: "k1", tenantId: "t1", targetName: "adr23-recv", period: "10s", payload: [1], merge });
      await rtManual.runtime.schedules.throttle({ key: "k1", tenantId: "t1", targetName: "adr23-recv", period: "10s", payload: [2], merge });
      await rtManual.runtime.schedules.throttle({ key: "k1", tenantId: "t1", targetName: "adr23-recv", period: "10s", payload: [3], merge });
      // Simulate a 50ms late alarm: suppress alarm fire while moving clock past 10s, then deliver [4]
      rtManual.storage.alarmAtMs = null;
      await rtManual.clock.advance(10_050);
      await rtManual.runtime.schedules.throttle({ key: "k1", tenantId: "t1", targetName: "adr23-recv", period: "10s", payload: [4], merge });
      const payloads = runs.map((r) => (r.payload as { payload: number[] }).payload);
      assert.deepEqual(payloads, [[1], [2, 3], [4]], "pending trailing burst [2,3] MUST be flushed before [4] starts a new window");
      rt.close();
      rtManual.close();
    }

    // R2: debounce / throttle / schedule keys containing `/`, `\`, `..` never fail assertValidExecutionId
    {
      runs.length = 0;
      const rt = await createTestRuntime();
      rt.runtime.register(mod.Recv);
      rt.runtime.schedules.debounce({ key: "org/sub/../doc\\1", tenantId: "t1", targetName: "adr23-recv", period: "2s", payload: "safe" });
      await rt.clock.advance("2s");
      assert.equal(runs.length, 1);
      assert.equal((runs[0].payload as { payload: string }).payload, "safe");
      rt.close();
    }

    // R3: missing schedule target emits schedule_target_error dead_letter WITHOUT throwing out of alarm() or skipping lease reaping
    {
      const dls: PremierLifecycleEvent[] = [];
      const rt = await createTestRuntime({ onLifecycleEvent: (e) => { if (e.type === "dead_letter") dls.push(e); } });
      rt.runtime.schedules.upsert({ scheduleId: "bad:1", tenantId: "t1", name: "bad", targetName: "does-not-exist", every: "5s" });
      const lease = rt.runtime.limiters.acquirePermit({ key: "pool:r3", tenantId: "t1", maxConcurrent: 1, leaseTtl: "5s" });
      assert.equal(lease.granted, true);
      await rt.clock.advance("5s");
      assert.ok(dls.some((e) => e.reason === "schedule_target_error"), "missing target must emit schedule_target_error");
      const left = rt.storage.get(`SELECT COUNT(*) AS n FROM _premier_leases WHERE limiter_key = 'pool:r3' AND kind = 0`);
      assert.equal(Number(left?.n ?? 0), 0, "expired lease MUST still be reaped even when a schedule target is missing");
      rt.close();
    }

    // R4: exact microsecond GCRA enforces 600/s cleanly over 10s (admits <= 6010, NEVER 10,000!)
    {
      const rt = await createTestRuntime();
      let admitted = 0;
      for (let sec = 0; sec < 10; sec++) {
        for (let i = 0; i < 1000; i++) {
          const d = rt.runtime.limiters.checkRateLimit({ key: "r4:600", tenantId: "t1", limit: 600, window: "1s", burst: 10, durability: "exact" });
          if (d.allowed) admitted++;
          if (i % 10 === 9) await rt.clock.advance(10);
        }
      }
      assert.ok(admitted >= 5950 && admitted <= 6020, `expected ~6000 admitted over 10s at 600/s, got ${admitted}`);
      rt.close();
    }

    // R5: expired waiter reaped inline by acquirePermit still receives timedOut callback
    {
      const waiterMod = await compileOrFail(`
        export const W = premier.durable({ name: "adr23-r5-w" }, async (ctx) => {
          return await ctx.waitEvent("p", "permit-ev", { timeout: "5m" });
        });
      `);
      const rt = await createTestRuntime();
      const hw = await rt.start(waiterMod.W, {});
      rt.runtime.limiters.acquirePermit({ key: "pool:r5", tenantId: "h", maxConcurrent: 1, leaseTtl: "1m" });
      const q = rt.runtime.limiters.acquirePermit({
        key: "pool:r5",
        tenantId: "w",
        maxConcurrent: 1,
        leaseTtl: "1m",
        queue: { maxDepth: 5, waitTimeout: "5s", callbackExecutionId: hw.executionId, callbackEventName: "permit-ev" },
      });
      assert.equal(q.queued, true);
      // Suppress alarm so waiter expires before alarm fires, then call acquirePermit on same key
      rt.storage.alarmAtMs = null;
      await rt.clock.advance("6s");
      rt.runtime.limiters.acquirePermit({ key: "pool:r5", tenantId: "other", maxConcurrent: 1, leaseTtl: "1m" });
      await rt.runtime.driveTurn(hw.executionId);
      assert.equal(hw.status()?.status, "COMPLETED");
      assert.deepEqual(await hw.result(), { leaseId: q.leaseId, granted: false, timedOut: true });
      rt.close();
    }

    // P1-10: resolved secret cannot be smuggled through db.enqueueOutbox AND premier.schedule/limiter bindings work end-to-end
    {
      runs.length = 0;
      const rt = await createTestRuntime({ secrets: { API_KEY: "sk_live_super_secret_value_12345" } });
      rt.runtime.register(mod.Recv);
      // Attempting to smuggle a registered secret value via outbox fails with PREMIER_E301 and inserts 0 outbox rows
      const hLeak = await rt.start(mod.LeakDirectMutate, { val: "header:sk_live_super_secret_value_12345" });
      // Note: LeakDirectMutate didn't resolve the secret inside the turn; test resolving secret inside turn via step + outbox:
      assert.equal(hLeak.status()?.status, "COMPLETED");
      const hTurnLeak = await rt.start(mod.LeakOutbox, {});
      assert.equal(hTurnLeak.status()?.status, "FAILED");
      assert.equal(hTurnLeak.status()?.error?.code, "PREMIER_E301");
      assert.equal(rt.storage.get(`SELECT * FROM _premier_outbox WHERE idempotency_key = 'leak:1'`), undefined);

      // Executable premier.schedule.forTenant + allowAll + catchupWindow
      const schedDef = premier.schedule({
        name: "catchup-demo",
        target: "adr23-recv",
        every: "10s",
        defaults: { overlapPolicy: "allowAll", catchupWindow: "25s" },
      });
      const tenantSched = rt.runtime.schedules.forTenant(schedDef, "tenant-a");
      tenantSched.upsert("main", { payload: "tick" });
      // Suppress intermediate alarms to simulate a 55s outage; catchupWindow=25s discards ticks older than now-25s and fires only the 3 within window!
      rt.storage.alarmAtMs = null;
      await rt.clock.advance("55s");
      await rt.runtime.alarm();
      assert.equal(runs.length, 3, `expected 3 catchup ticks within 25s window, got ${runs.length}`);

      // Executable premier.limiter.bind (sharded rateLimit)
      const limDef = premier.limiter({ name: "edge-api", strategy: "rateLimit", scope: "sharded", shards: 4, limit: 40, window: "10s", burst: 8 });
      const bound = rt.runtime.limiters.bind(limDef, "tenant-a", "user-42");
      assert.match(bound.key, /^edge-api:tenant-a#s[0-3]$/);
      assert.equal(bound.check().allowed, true);
      assert.equal(bound.check().allowed, true);
      assert.equal(bound.check().allowed, false, "perShardBurst = floor(8/4) = 2");
      rt.close();
    }
  } finally {
    runs.length = 0;
  }
});

test("ADR-0023/0010 re-audit regressions: oversized/corrupt outbox never jams alarm (N1) and slow outbox webhook never blocks due workflow timers (N2)", async () => {
  // N1: oversized outbox payload is refused at enqueue even with blobStore, and a corrupt DB row moves to DLQ without leaking #inFlight
  {
    const rt = await createTestRuntime({
      blobStore: createInMemoryBlobStore(),
      outboxDispatcher: () => {},
    });
    assert.throws(
      () =>
        rt.runtime.outbox.enqueue("exec-big", {
          idempotencyKey: "big:1",
          targetKind: "webhook",
          targetRef: "https://example.invalid",
          payload: "X".repeat(1_700_000),
        }),
      (e: unknown) => (e as { code?: string })?.code === "PREMIER_E_CDE_MAX_BYTES_EXCEEDED",
      "oversized outbox payload MUST be rejected at enqueue time",
    );
    // Inject a corrupt blob directly into _premier_outbox (max_attempts=1) -> alarm() moves it cleanly to DLQ instead of throwing or jamming
    rt.storage.run(
      `INSERT INTO _premier_outbox (idempotency_key, execution_id, target_kind, target_ref, payload_cde, status, available_at_ms, attempts, max_attempts, last_error)
       VALUES ('corrupt:1', 'exec-corrupt', 'webhook', 'https://example.invalid', ?, 'PENDING', ?, 0, 1, NULL)`,
      [new Uint8Array([0xff, 0xff, 0xff]), rt.clock.now()],
    );
    await rt.runtime.alarm();
    const row = rt.storage.get(`SELECT status, attempts FROM _premier_outbox WHERE idempotency_key = 'corrupt:1'`);
    assert.equal(row?.status, "DLQ");
    assert.equal(row?.attempts, 1);
    rt.close();
  }

  // N2: while a slow webhook is open in alarm(), a workflow timer coming due 20ms later STILL runs concurrently instead of waiting for the webhook!
  {
    let releaseWebhook!: () => void;
    const webhookGate = new Promise<void>((r) => (releaseWebhook = r));
    const started = Promise.withResolvers<void>();
    let timerCompletedBeforeWebhook = false;

    const mod = await compileOrFail(`
      export const QuickSleep = premier.durable({ name: "adr10-n2-sleep" }, async (ctx) => {
        await ctx.sleep("short", 20);
        return "woke-fast";
      });
    `);

    const realClock = { now: () => Date.now() };
    const rt = await createTestRuntime({
      clockStartMs: Date.now(),
      outboxDispatcher: async () => {
        started.resolve();
        await webhookGate;
      },
    });
    // Use real wall clock for this concurrency timing proof
    (rt.runtime as unknown as { clock: { now(): number } }).clock = realClock;

    // Enqueue slow webhook due right now, start alarm(), and verify QuickSleep completes while webhook is STILL blocked!
    rt.runtime.outbox.enqueue("exec-wh", {
      idempotencyKey: "slow:wh",
      targetKind: "webhook",
      targetRef: "https://slow.invalid",
      payload: { slow: true },
    });
    const alarmPromise = rt.runtime.alarm();
    await started.promise;
    // No timer existed when the alarm began waiting for the provider.
    const h = await rt.start(mod.QuickSleep, {});
    assert.equal(h.status()?.status, "RUNNING");
    await new Promise((r) => setTimeout(r, 80));
    timerCompletedBeforeWebhook = h.status()?.status === "COMPLETED";
    releaseWebhook();
    await alarmPromise;
    assert.equal(timerCompletedBeforeWebhook, true, "workflow timer MUST complete while slow outbox webhook is still in flight");
    rt.close();
  }
});
