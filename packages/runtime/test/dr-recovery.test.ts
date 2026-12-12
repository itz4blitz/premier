// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createMockCloudflareDoState } from "../../testing/src/index.ts";
import { PremierCellRuntime } from "../src/index.ts";
import { RestoreCoordinator, TenantKeyRegistry, verifyErasureCertificate, type RestoreProvider } from "../src/dr.ts";
import { createInMemoryBlobStore } from "../src/spillover.ts";
import { generateSigningKeyPair } from "../src/crypto.ts";

function setup(t: test.TestContext) {
  const control = createMockCloudflareDoState();
  const data = createMockCloudflareDoState();
  t.after(control.close);
  t.after(data.close);
  const now = 1_800_000_000_000;
  const tenantId = "shop";
  const cellId = "orders";
  const registry = () => new TenantKeyRegistry(control.storage);
  registry().provisionTenant(tenantId, "global", now);
  const cell = () => new PremierCellRuntime({
    storage: data.storage, clock: { now: () => now }, tenantId, doId: cellId, tenantKeyRegistry: registry(),
  });
  const controlPlane = () => new RestoreCoordinator(control.storage);
  return { control, data, now, tenantId, cellId, cell, controlPlane, registry };
}

test("lost arm and snapshot replies resume from the journal, with no implicit release of quarantine", async t => {
  const { cell, data, control, controlPlane, now, registry, tenantId, cellId } = setup(t);
  const request = { tenantId, cellId, restoreId: "back-1", bookmark: "v1", preRestoreBootEpoch: 4, targetTs: now - 100, nowMs: now };
  const initial = cell();
  await initial.coldBootSync();
  for (const key of ["sent", "hold"]) initial.outbox.enqueue("order", {
    idempotencyKey: key, targetKind: "webhook", targetRef: "invoice", payload: {},
  });
  data.storage.run("INSERT INTO _premier_ai_ledger(entry_id,execution_id,label,status,reserved_nanos,created_at_ms) VALUES ('llm','order','answer','RESERVED','10',?)", [now]);
  let arms = 0;
  let restored = false;
  const provider: RestoreProvider = {
    async status() { return restored ? "restored" : arms ? "armed" : "unarmed"; },
    async arm(intent) {
      assert.equal(registry().coldBootCheck(tenantId, cellId, now).pendingRestore?.restoreId, intent.restoreId);
      arms++;
      throw new Error("provider reply lost");
    },
  };
  await assert.rejects(controlPlane().arm(request, provider), /reply lost/);
  await controlPlane().arm(request, provider);
  assert.equal(arms, 1);
  const options = { verifyBundlePresent: () => true, resume: true, emitVersionPresenceSnapshot() {} };
  await assert.rejects(controlPlane().recover(cell(), "back-1", provider, options), /confirmed the rewind/);
  restored = true;
  const rt = cell();
  const result = await controlPlane().recover(rt, "back-1", provider, {
    ...options, resolveOutbox: async item => item.id === "sent" ? "delivered" : "hold",
  });
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  assert.equal(result.epoch, 5);
  assert.deepEqual(result.pending.map(item => item.id), ["llm", "hold"]);
  assert.equal(data.storage.get("SELECT reserved_nanos FROM _premier_ai_ledger")?.reserved_nanos, "10");
  data.storage.run("UPDATE _premier_ai_ledger SET status='SETTLED', settled_nanos='10'");
  await assert.rejects(controlPlane().recover(cell(), "back-1", provider, {
    ...options, resolveOutbox: async item => {
      assert.equal(item.id, "hold");
      return "dead-letter";
    },
    emitVersionPresenceSnapshot() { throw new Error("snapshot reply lost"); },
  }), /snapshot reply lost/);
  assert.equal(data.storage.get("SELECT status FROM _premier_outbox")?.status, "DLQ");
  assert.equal(control.storage.get("SELECT phase FROM _premier_tkr_recovery")?.phase, "review");
  const cold = cell();
  const resumed = await controlPlane().recover(cold, "back-1", provider, options);
  assert.equal(resumed.phase, "resumed");
  assert.equal(cold.opMode, "ACTIVE");
  assert.deepEqual(await controlPlane().recover(cell(), "back-1", provider, options), resumed);
  assert.equal(cold.restoreAudit().filter(row => row.action === "resumed").length, 1);
});

test("an operator reply racing a newer restore cannot release a quarantined message", async t => {
  const { cell, controlPlane, registry, tenantId, cellId, now, data } = setup(t);
  const request = { tenantId, cellId, restoreId: "first", bookmark: "old", preRestoreBootEpoch: 0, targetTs: now - 1, nowMs: now };
  const provider: RestoreProvider = { async status() { return "restored"; }, async arm() {} };
  const initial = cell();
  await initial.coldBootSync();
  initial.outbox.enqueue("order", { idempotencyKey: "charge", targetKind: "webhook", targetRef: "account", payload: {} });
  await controlPlane().arm(request, provider);
  await assert.rejects(controlPlane().recover(cell(), "first", provider, {
    verifyBundlePresent: () => true,
    async resolveOutbox() {
      registry().armRestoreIntent({ ...request, restoreId: "next", preRestoreBootEpoch: 1 });
      return "not-delivered";
    },
  }), /superseded/);
  assert.equal(data.storage.get("SELECT status FROM _premier_outbox")?.status, "QUARANTINED_POST_RESTORE");
});

test("a retry cannot erase a failed target from the plan, duplicate purges or issue a certificate over residual data", async t => {
  const { registry, now, tenantId, cellId, control } = setup(t);
  const { privateKey, publicKey } = await generateSigningKeyPair("ML-DSA-65");
  const permissions = {
    tenantId, nowMs: now, signingKey: privateKey, signingKid: "current",
    approvals: ["alice", "bob"].map(approverId => ({
      tenantId, approverId, approved: true, roles: ["compliance-officer"], expMs: now + 1000,
    })),
  };
  const store = createInMemoryBlobStore();
  const key = "private/object";
  await store.put(key, new Uint8Array([1]));
  let purges = 0;
  let fences = 0;
  let deleted = 0;
  const plan = {
    ...permissions,
    cells: [{
      cellId, cellIdHex: "01", enterShredFence() { fences++; }, purgeAllData() { purges++; return 10; }, countRemainingRows() { return 0; },
    }],
    r2KeysToDelete: [key], blobStore: { ...store, async delete() {} },
    tier2: {
      async deleteNamespace() { deleted++; return 2; },
      async countNamespace() { return deleted === 1 ? 1 : 0; },
    },
    maxTier2Retries: 1,
  };
  await assert.rejects(registry().shredTenant(plan), /still readable/);
  await assert.rejects(registry().shredTenant(permissions), /omitted/);
  assert.equal(registry().coldBootCheck(tenantId, cellId, now).tenantState, "SHREDDING");
  assert.equal(control.storage.all("SELECT * FROM _premier_tkr_erasure_certs").length, 0);
  await assert.rejects(registry().shredTenant({ ...plan, blobStore: store }), /residual vectors/);
  const cert = await registry().shredTenant({ ...plan, blobStore: store });
  assert.equal(purges, 1);
  assert.equal(fences, 1);
  assert.equal(store.size, 0);
  assert.equal(cert.physicalPurge.tier2VectorsDeleted, 4);
  assert.equal(cert.physicalPurge.rowsPurged, 10);
  assert.equal((await verifyErasureCertificate(cert, { current: publicKey })).valid, true);
  assert.deepEqual(await registry().shredTenant(permissions), cert);
  assert.equal(control.storage.all("SELECT * FROM _premier_tkr_purge").length, 0);
});
