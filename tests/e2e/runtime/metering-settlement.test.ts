// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { durableGenerate } from "../../../packages/ai/src/index.ts";
import { createPremierCellClass, PremierCellRuntime, type OutboxRecord } from "../../../packages/runtime/src/index.ts";
import { createCellBudgetSink, TenantMeteringEngine } from "../../../packages/runtime/src/metering.ts";
import { ensureRuntimeSchema } from "../../../packages/runtime/src/schema.ts";
import { createMockCloudflareDoState } from "../../../packages/testing/src/index.ts";
import { load } from "./helpers.ts";

test("an engine cannot meter another storage adapter, tenant, cell or jurisdiction", (t) => {
  const { storage } = createMockCloudflareDoState("alpha");
  const foreign = createMockCloudflareDoState("beta").storage;
  t.after(() => { storage.close(); foreign.close(); });
  for (const mismatch of [{ storage: foreign }, { tenantId: "t2" }, { cellId: "beta" }, { jurisdiction: "eu" as const }]) {
    const metering = new TenantMeteringEngine({
      storage, tenantId: "t1", cellId: "alpha", jurisdictionEndpoints: { eu: "https://eu.example" }, ...mismatch,
    });
    assert.throws(
      () => new PremierCellRuntime({ storage, doId: "alpha", tenantId: "t1", metering, clock: { now: Date.now } }),
      { code: "PREMIER_E_METERING_BINDING" },
    );
  }
});

test("one sink counts distinct tenant and cell IDs once, including literal escapes and pre-upgrade keys", async (t) => {
  const sink = createCellBudgetSink({});
  for (const [tenantId, cellId] of [
    ["a:b", "c"], ["a", "b:c"], ["a%3Ab", "c"], ["a", "b%3Ac"], ["a", "b%253Ac"],
  ] as const) {
    const { storage } = createMockCloudflareDoState(cellId);
    t.after(() => storage.close());
    ensureRuntimeSchema(storage);
    const engine = new TenantMeteringEngine({ storage, tenantId, cellId });
    storage.transactionSync(() => engine.recordAiSettlementInTx(1n));
    const delta = engine.flushToOutbox();
    assert.ok(delta);
    if (tenantId === "a:b") {
      // An old outbox row may still arrive for a literal percent-encoded tenant name.
      await sink.emit({ ...delta, tenantId: "a%253Ab", idempotencyKey: "meter:a%253Ab:c:1" });
    }
    await sink.emit(delta);
    await sink.emit(delta);
  }
  assert.equal(sink.getTenantTotals("a:b").totalCogsUsdNanos, 1n);
  assert.equal(sink.getTenantTotals("a").totalCogsUsdNanos, 3n);
  assert.equal(sink.getTenantTotals("a%3Ab").totalCogsUsdNanos, 1n);
  assert.equal(sink.getTenantTotals("a%253Ab").totalCogsUsdNanos, 1n);
});

test("a Cloudflare cell recovers only confirmed AI charges once after a terminal commit and failed flush", async (t) => {
  let now = 1_780_000_000_000;
  const state = createMockCloudflareDoState("alpha");
  t.after(() => state.storage.close());
  const delivered: OutboxRecord[] = [];
  const attempts: OutboxRecord[] = [];
  const { report } = await load(`
    export const report = premier.durable({ name: "report" }, async (ctx) => {
      await durableGenerate(ctx, "paid", { maxCostNanos: 900n, provider: paid });
      await durableGenerate(ctx, "unknown-cost", { maxCostNanos: 700n, provider: unpriced });
      return "done";
    });
  `, {
    durableGenerate,
    paid: async () => ({ output: "ok", costNanos: 321n }),
    unpriced: async () => ({ output: "ok" }),
  });
  const Cell = createPremierCellClass({
    workflows: [report], tenantId: "t1", metering: {}, clock: { now: () => now },
    outboxDispatcher: (item) => {
      attempts.push(item);
      if (attempts.length === 1) throw new Error("temporary outage");
      delivered.push(item);
    },
  });
  const first = new Cell(state, {});
  first.runtime.startExecution("job", report, {});
  // Force the terminal outbox transaction to roll back. Only earlier commits survive the eviction.
  state.storage.run(`CREATE TRIGGER fail_meter BEFORE INSERT ON _premier_outbox
    WHEN NEW.target_ref = 'premier.metering.usage' BEGIN SELECT RAISE(ABORT, 'flush interrupted'); END`);
  await assert.rejects(first.runtime.driveTurn("job"), /flush interrupted/);
  assert.equal(state.storage.get("SELECT status FROM _premier_executions WHERE execution_id = 'job'")?.status, "COMPLETED");
  assert.equal(state.storage.get("SELECT COUNT(*) AS n FROM _premier_outbox")?.n, 0);
  state.storage.run("DROP TRIGGER fail_meter");

  const resumed = new Cell(state, {});
  void resumed.runtime;
  assert.equal(state.storage.alarmAtMs, now + 60_000);
  now += 60_001;
  await resumed.alarm();
  const retry = new Cell(state, {});
  await retry.alarm();
  assert.equal(attempts.length, 1);
  now += 1_001;
  const recovered = new Cell(state, {});
  await recovered.alarm();
  await recovered.runtime.driveTurn("job");
  now += 60_001;
  await recovered.alarm();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].idempotencyKey, attempts[1].idempotencyKey);
  assert.deepEqual(attempts[0].payload, attempts[1].payload);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetRef, "premier.metering.usage");
  assert.equal(delivered[0].idempotencyKey, "meter:t1:alpha:1");
  const usage = delivered[0].payload as { counters: Record<string, string>; cogsUsdNanos: string };
  assert.equal(usage.counters.aiSettledUsdNanos, "321");
  assert.equal(usage.counters.rowsRead, "0");
  assert.equal(usage.counters.rowsWritten, "0");
  assert.equal(usage.cogsUsdNanos, "321");
});
