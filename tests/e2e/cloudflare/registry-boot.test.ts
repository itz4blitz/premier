// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createPremierCellClass } from "../../../packages/runtime/src/index.ts";
import { TenantKeyRegistry, type TenantKeyRegistryClient } from "../../../packages/runtime/src/dr.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { createWorkerdShapedState, rpc, signedRpc } from "./helpers.ts";

const now = Date.UTC(2026, 11, 10);
const clock = { now: () => now };
const signer = { kid: "v1", secret: "registry-test-signing-key", tsMs: now, cellId: "orders" };
const rpcKeyRing = { activeKid: signer.kid, keys: { v1: signer.secret } };
const call = [{ id: 1, method: "add", idempotencyKey: "order-1" }];
const base = { workflows: [], clock, rpcKeyRing, tenantId: "shop" };

test("late registry reads cannot activate a cell and a lost restore acknowledgement retries without refencing", { timeout: 5000 }, async (t) => {
  const store = await createTestRuntime();
  t.after(() => store.close());
  const registry = new TenantKeyRegistry(store.storage);
  registry.provisionTenant("shop", "global", now);
  const stale = registry.coldBootCheck("shop", "orders", now);
  const held = Promise.withResolvers<typeof stale>();
  let reads = 0;
  let acks = 0;
  const state = createWorkerdShapedState("orders");
  const Cell = createPremierCellClass({
    ...base, registryTimeoutMs: 15,
    tenantKeyRegistry: {
      coldBootCheck: (...args) => ++reads === 1 ? held.promise : registry.coldBootCheck(...args),
      markRestoreApplied: (...args) => ++acks === 1 ? new Promise<void>(() => {}) : registry.markRestoreApplied(...args),
      attestCellMinActiveKid: registry.attestCellMinActiveKid.bind(registry),
    },
  });
  const cell = new Cell(state);
  const req = await signedRpc(call, signer);
  const outage = async () => {
    const response = await cell.fetch(req.clone());
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "PREMIER_E_KEY_REGISTRY_UNAVAILABLE");
  };
  await outage();
  held.resolve(stale);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.throws(() => cell.runtime.assertOperational(), { code: "PREMIER_E_KEY_REGISTRY_UNAVAILABLE" });
  registry.armRestoreIntent({ tenantId: "shop", cellId: "orders", restoreId: "late",
    targetTs: now - 1000, bookmark: "checkpoint", preRestoreBootEpoch: 10, nowMs: now });
  await outage();
  assert.equal(cell.runtime.bootEpoch, 11);
  assert.equal(state.rows("SELECT * FROM _premier_meta WHERE key = 'pending_restore_ack'").length, 1);
  const paused = await cell.fetch(req);
  assert.equal((await paused.json()).error.code, "PREMIER_E_RESTORED_PAUSED");
  assert.equal(cell.runtime.bootEpoch, 11);
  assert.equal(state.rows("SELECT * FROM _premier_meta WHERE key = 'pending_restore_ack'").length, 0);
  assert.equal(state.rows("SELECT * FROM _premier_rpc_nonces").length, 0);
});

test("only authenticated arrivals start registry verification, concurrent RPCs and alarms share it, and an outage is retryable", async (t) => {
  const store = await createTestRuntime();
  t.after(() => store.close());
  const registry = new TenantKeyRegistry(store.storage);
  registry.provisionTenant("shop", "global", now);
  const state = createWorkerdShapedState("orders");
  let checks = 0;
  let calls = 0;
  const held = Promise.withResolvers<void>();
  const client: TenantKeyRegistryClient = {
    async coldBootCheck(tenant, cell, at) {
      checks++;
      if (checks === 1) throw new Error("private upstream diagnostic");
      await held.promise;
      return registry.coldBootCheck(tenant, cell, at);
    },
    markRestoreApplied: registry.markRestoreApplied.bind(registry),
    attestCellMinActiveKid: registry.attestCellMinActiveKid.bind(registry),
  };
  const Cell = createPremierCellClass({
    ...base, methods: { add: () => ++calls },
    tenantKeyRegistry: (env) => env.REGISTRY as TenantKeyRegistryClient,
  });
  const cell = new Cell(state, { REGISTRY: client });
  assert.equal((await cell.fetch(rpc(call))).status, 401);
  assert.equal(checks, 0);
  assert.equal(state.rows("SELECT name FROM sqlite_master WHERE name = '_premier_meta'").length, 0);
  const req = await signedRpc(call, signer);
  const refused = await cell.fetch(req.clone());
  assert.equal(refused.status, 503);
  assert.deepEqual((await refused.json()).error.code, "PREMIER_E_KEY_REGISTRY_UNAVAILABLE");
  assert.equal(state.rows("SELECT * FROM _premier_rpc_nonces").length, 0);
  assert.equal(state.rows("SELECT * FROM _premier_idempotency").length, 0);
  const first = cell.fetch(req);
  const second = cell.fetch(await signedRpc(call, signer));
  const alarm = cell.alarm();
  assert.equal(calls, 0);
  held.resolve();
  const [a, b] = await Promise.all([first, second, alarm]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal((await a.json())[0].result, 1);
  assert.equal((await b.json())[0].result, 1);
  assert.equal(checks, 2);
  assert.equal(calls, 1);
});

test("an evicted cell acknowledges a restore once and quarantines signed RPC, alarms and streaming until reconciled", async (t) => {
  const store = await createTestRuntime();
  t.after(() => store.close());
  const registry = new TenantKeyRegistry(store.storage);
  registry.provisionTenant("shop", "global", now);
  const state = createWorkerdShapedState("orders");
  let calls = 0;
  const Cell = createPremierCellClass({
    ...base, tenantKeyRegistry: registry, methods: { add: () => ++calls },
    streams: { cancelSecret: "stream-test", procedures: { async *ping() { yield "ok"; } } },
  });
  const first = new Cell(state);
  assert.equal((await first.fetch(await signedRpc(call, signer))).status, 200);
  assert.equal(calls, 1);
  registry.armRestoreIntent({ tenantId: "shop", cellId: "orders", restoreId: "restored-1",
    targetTs: now - 1000, bookmark: "at-checkpoint", preRestoreBootEpoch: 7, nowMs: now });
  const afterRestore = new Cell(state);
  const response = await afterRestore.fetch(await signedRpc([{ id: 2, method: "add" }], signer));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "PREMIER_E_RESTORED_PAUSED");
  assert.equal(registry.coldBootCheck("shop", "orders").pendingRestore, null);
  assert.equal(afterRestore.runtime.bootEpoch, 8);
  assert.equal(calls, 1);
  assert.equal(state.rows("SELECT * FROM _premier_rpc_nonces").length, 1);
  const again = new Cell(state);
  const stream = await again.fetch(new Request("https://test/__premier/stream/ping", { method: "POST", body: "{}" }));
  assert.equal(stream.status, 503);
  assert.equal(again.runtime.bootEpoch, 8);
  await assert.rejects(again.alarm(), { code: "PREMIER_E_RESTORED_PAUSED" });
});

test("a local shred fence blocks socket acceptance, streams and signed RPC even without a registry", async () => {
  const state = createWorkerdShapedState("orders");
  const Cell = createPremierCellClass({ ...base,
    streams: { cancelSecret: "stream-test", procedures: { async *ping() { yield "ok"; } } },
  });
  const cell = new Cell(state);
  cell.runtime.enterShredFence();
  const response = await cell.fetch(await signedRpc(call, signer));
  assert.equal(response.status, 410);
  assert.equal((await response.json()).error.code, "PREMIER_E_TENANT_SHREDDED");
  assert.equal((await cell.fetch(new Request("https://test/__premier/stream/ping", { method: "POST", body: "{}" }))).status, 410);
  assert.throws(() => cell.acceptChannelSocket({
    send() {}, close() {}, serializeAttachment() {}, deserializeAttachment() { return null; },
  }, "orders"), { code: "PREMIER_E_TENANT_SHREDDED" });
});

test("registry results for another tenant, jurisdiction or restore target cannot activate a cell", async (t) => {
  const store = await createTestRuntime();
  t.after(() => store.close());
  const registry = new TenantKeyRegistry(store.storage);
  registry.provisionTenant("other", "global", now);
  registry.provisionTenant("shop", "eu", now);
  registry.armRestoreIntent({ tenantId: "shop", cellId: "other-cell", restoreId: "wrong",
    targetTs: now - 1000, bookmark: "at-checkpoint", preRestoreBootEpoch: 2, nowMs: now });
  for (const result of [
    registry.coldBootCheck("other", "orders"), registry.coldBootCheck("shop", "orders"),
    { ...registry.coldBootCheck("shop", "other-cell"), jurisdiction: "global" as const },
  ]) {
    const state = createWorkerdShapedState("orders");
    const Cell = createPremierCellClass({ ...base, tenantKeyRegistry: {
      coldBootCheck: () => result, markRestoreApplied() {}, attestCellMinActiveKid() {},
    } });
    const cell = new Cell(state);
    assert.equal((await cell.fetch(await signedRpc(call, signer))).status, 503);
    assert.equal(cell.runtime.isOperational(), false);
    assert.equal(cell.runtime.bootEpoch, 0);
  }
});
