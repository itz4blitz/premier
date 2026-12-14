// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { PremierCellRuntime, type DoStorageAdapter } from "../../../packages/runtime/src/index.ts";
import { RestoreCoordinator, TenantKeyRegistry, type RestoreProvider, type TenantKeyRegistryClient } from "../../../packages/runtime/src/dr.ts";
import { compileSource } from "../compiler/harness.ts";
import { VersionRegistry } from "../../../packages/runtime/src/versions.ts";

// Use separate on-disk SQLite files for the cell and registry. Include the schema
// watermark in the snapshot and discard all JS objects on each simulated cold boot.
function open(path: string) {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS test_kv (k TEXT PRIMARY KEY, v TEXT)");
  let depth = 0;
  let alarm: number | undefined;
  const storage: DoStorageAdapter = {
    kv: {
      get: key => JSON.parse(String(db.prepare("SELECT v FROM test_kv WHERE k=?").get(key)?.v ?? "null")),
      put: (key, value) => { db.prepare("INSERT OR REPLACE INTO test_kv VALUES (?, ?)").run(key, JSON.stringify(value)); },
      delete: key => { db.prepare("DELETE FROM test_kv WHERE k=?").run(key); },
    },
    exec: sql => db.exec(sql),
    run: (sql, params = []) => db.prepare(sql).run(...params as SQLInputValue[]),
    get: (sql, params = []) => db.prepare(sql).get(...params as SQLInputValue[]),
    all: (sql, params = []) => db.prepare(sql).all(...params as SQLInputValue[]),
    setAlarm: ms => { alarm = ms; },
    deleteAlarm: () => { alarm = undefined; },
    transactionSync(fn) {
      const name = "tx_" + depth++;
      db.exec("SAVEPOINT " + name);
      try { return fn(); }
      catch (error) { db.exec("ROLLBACK TO " + name); throw error; }
      finally { db.exec("RELEASE " + name); depth--; }
    },
  };
  return { db, storage, alarm: () => alarm };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "premier-restore-"));
  const store = join(dir, "cell.sqlite");
  const snapshot = join(dir, "backup.sqlite");
  const control = open(join(dir, "registry.sqlite"));
  const registry = new TenantKeyRegistry(control.storage);
  let cell = open(store);
  t.after(() => {
    cell.db.close();
    control.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = 1_800_000_000_000;
  const clock = { now: () => now };
  registry.provisionTenant("shop", "global", now);
  const runtime = (overrides: Partial<TenantKeyRegistryClient> = {}) => new PremierCellRuntime({
    storage: cell.storage, clock, tenantId: "shop", doId: "orders", registryTimeoutMs: 100,
    tenantKeyRegistry: {
      coldBootCheck: registry.coldBootCheck.bind(registry),
      markRestoreApplied: registry.markRestoreApplied.bind(registry),
      attestCellMinActiveKid: registry.attestCellMinActiveKid.bind(registry),
      ...overrides,
    },
  });
  return {
    registry, runtime, control: control.storage,
    arm: (restoreId: string, preRestoreBootEpoch = 0) => registry.armRestoreIntent({
      cellId: "orders", tenantId: "shop", restoreId, preRestoreBootEpoch, targetTs: now - 100, bookmark: restoreId, nowMs: ++now,
    }),
    backup: () => backup(cell.db, snapshot),
    reopen(restore = false) {
      cell.db.close();
      if (restore) copyFileSync(snapshot, store);
      cell = open(store);
    },
    advance: (ms: number) => { now += ms; },
    alarm: () => cell.alarm(),
    status: (key: string) => cell.storage.get("SELECT status FROM _premier_outbox WHERE idempotency_key = ?", [key])?.status,
  };
}

const resume = { verifyBundlePresent: () => true };

test("restore verifies and reports an outbox pin after execution retention", async t => {
  const f = fixture(t);
  const rt = f.runtime();
  await rt.coldBootSync();
  const storage = rt.storage;
  const versions = new VersionRegistry({ storage });
  const hash = "sha256:" + "a".repeat(64);
  storage.run(`INSERT INTO _premier_executions (execution_id,durable_name,bundle_hash,created_at_ms,updated_at_ms)
    VALUES ('old','orders',?,1,1)`, [hash]);
  storage.run(`INSERT INTO _premier_outbox (idempotency_key,execution_id,target_kind,target_ref,payload_cde,status,available_at_ms)
    VALUES ('sent','old','event','orders',X'00','DLQ',0)`);
  storage.run("DELETE FROM _premier_executions WHERE execution_id='old'");
  assert.equal(versions.inspect(hash).references.outbox, 1);
  f.arm("rewind-1");
  f.reopen();
  const restored = f.runtime();
  await restored.coldBootSync();
  await assert.rejects(restored.resumeFromRestoredPaused({ verifyBundlePresent: () => false }),
    { code: "ERR_MISSING_BUNDLE_ARTIFACT" });
  assert.equal(restored.opMode, "RESTORED_PAUSED");
  const result = await restored.resumeFromRestoredPaused(resume);
  assert.deepEqual(result.activeBundleHashes, [hash]);
});
const paused = { code: "PREMIER_E_RESTORED_PAUSED" };

test("the independent coordinator recovers a lost provider reply and a failed journal commit after activation", async t => {
  const f = fixture(t);
  const coordinator = () => new RestoreCoordinator(f.control);
  const before = f.runtime();
  await before.coldBootSync();
  before.outbox.enqueue("order", { idempotencyKey: "invoice", targetKind: "webhook", targetRef: "send", payload: {} });
  await f.backup();
  const deliveries: string[] = [];
  const send = async ({ idempotencyKey }: { idempotencyKey: string }) => { deliveries.push(idempotencyKey); };
  await before.outbox.pumpOutbox(send);
  assert.deepEqual(deliveries, ["invoice"]);
  const request = {
    tenantId: "shop", cellId: "orders", restoreId: "disk", preRestoreBootEpoch: 0,
    targetTs: 1_800_000_000_000, bookmark: "backup.sqlite",
  };
  let arms = 0;
  let restored = false;
  const provider: RestoreProvider = {
    async status() { return restored ? "restored" : arms ? "armed" : "unarmed"; },
    async arm() { arms++; throw new Error("arm reply lost"); },
  };
  await assert.rejects(coordinator().arm(request, provider), /arm reply lost/);
  await coordinator().arm(request, provider);
  assert.equal(arms, 1);
  f.reopen();
  await f.runtime().coldBootSync(); // Acknowledgement before the actual rewind.
  await assert.rejects(coordinator().recover(f.runtime(), "disk", provider, resume), /confirmed the rewind/);
  f.reopen(true);
  restored = true;
  const rt = f.runtime();
  const review = await coordinator().recover(rt, "disk", provider, resume);
  assert.deepEqual(review.pending.map(item => item.id), ["invoice"]);
  await assert.rejects(rt.outbox.pumpOutbox(send), paused);
  f.control.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE ON _premier_tkr_recovery
    WHEN NEW.phase='resumed' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
  let snapshots = 0;
  await assert.rejects(coordinator().recover(rt, "disk", provider, {
    ...resume, resume: true, emitVersionPresenceSnapshot() { snapshots++; },
    async resolveOutbox(item) { return deliveries.includes(item.id) ? "delivered" : "hold"; },
  }), /journal unavailable/);
  assert.equal(rt.opMode, "ACTIVE");
  f.control.exec("DROP TRIGGER fail_receipt");
  f.reopen();
  const cold = f.runtime();
  const result = await coordinator().recover(cold, "disk", provider, {
    ...resume, resume: true, emitVersionPresenceSnapshot() { snapshots++; },
  });
  assert.equal(result.phase, "resumed");
  assert.equal(snapshots, 1);
  assert.equal(cold.restoreAudit().filter(row => row.action === "resumed").length, 1);
  await cold.outbox.pumpOutbox(send);
  assert.deepEqual(deliveries, ["invoice"]);
});

test("a real rewind keeps delivery quarantined across a lost acknowledgement, snapshot and key attestation", async t => {
  const f = fixture(t);
  const { mod } = await compileSource(`
    declare const premier: any;
    export const Order = premier.durable({ name: "order" }, async (ctx: any) => {
      return await ctx.waitEvent("decision", "decision");
    });
  `);
  assert.ok(mod);
  const wf = mod.Order;
  let rt = f.runtime();
  await rt.coldBootSync();
  rt.startExecution("order-1", wf, {});
  await rt.driveTurn("order-1");
  rt.schedules.upsert({ scheduleId: "every", tenantId: "shop", name: "every", every: "1h", targetName: wf.name });
  rt.outbox.enqueue("order-1", { idempotencyKey: "sent", targetKind: "webhook", targetRef: "invoice", payload: {} });
  rt.outbox.enqueue("order-1", { idempotencyKey: "unsent", targetKind: "webhook", targetRef: "invoice", payload: {}, availableAtMs: 1_800_000_000_100 });
  await f.backup();
  const delivered: string[] = [];
  const send = async ({ idempotencyKey }: { idempotencyKey: string }) => { delivered.push(idempotencyKey); };
  await rt.outbox.pumpOutbox(send);
  assert.deepEqual(delivered, ["sent"]);
  assert.equal(f.status("sent"), undefined);
  f.arm("rewind-1");
  f.reopen(true);
  assert.equal(f.status("sent"), "PENDING");
  rt = f.runtime({ markRestoreApplied(...args) {
    f.registry.markRestoreApplied(...args);
    throw new Error("registry reply lost");
  } });
  await assert.rejects(rt.coldBootSync(), { code: "PREMIER_E_KEY_REGISTRY_UNAVAILABLE" });
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  f.advance(200);
  f.reopen();
  rt = f.runtime();
  rt.registerVersion(wf);
  await rt.coldBootSync();
  assert.equal(rt.bootEpoch, 1);
  assert.equal(f.status("sent"), "QUARANTINED_POST_RESTORE");
  await assert.rejects(rt.alarm(), paused);
  await assert.rejects(rt.schedules.triggerNow("every"), paused);
  assert.throws(() => rt.retryFailedCompensations("order-1"), paused);
  await assert.rejects(rt.outbox.pumpOutbox(send), paused);
  assert.throws(() => rt.deliverFencedCallback("order-1", "root", 1, "decision", false), { code: "FENCING_TOKEN_STALE" });
  await assert.rejects(rt.resumeFromRestoredPaused({ ...resume, emitVersionPresenceSnapshot() { throw new Error("lost reply"); } }), /lost reply/);
  f.reopen();
  rt = f.runtime({ attestCellMinActiveKid() { throw new Error("attestation offline"); } });
  rt.registerVersion(wf);
  await rt.coldBootSync();
  await assert.rejects(rt.resumeFromRestoredPaused(resume));
  assert.equal(rt.opMode, "RESTORED_PAUSED", "an offline registry cannot authorize activation");
  f.reopen();
  rt = f.runtime();
  rt.registerVersion(wf);
  await rt.coldBootSync();
  assert.equal(rt.searchEpoch, 0);
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  assert.throws(() => rt.reconcileRestoredOutbox("other", "sent", "retry"), { code: "FENCING_TOKEN_STALE" });
  rt.reconcileRestoredOutbox("rewind-1", "sent", "confirmed");
  rt.reconcileRestoredOutbox("rewind-1", "unsent", "retry");
  f.reopen();
  rt = f.runtime();
  rt.registerVersion(wf);
  await rt.coldBootSync();
  rt.reconcileRestoredOutbox("rewind-1", "sent", "confirmed"); // caller lost the response
  assert.throws(() => rt.reconcileRestoredOutbox("rewind-1", "sent", "retry"), { code: "PREMIER_E_DR_INVALID_INPUT" });
  await assert.rejects(rt.outbox.pumpOutbox(send), paused);
  rt.storage.flushAlarms = async () => { throw new Error("alarm unavailable"); };
  await assert.rejects(rt.resumeFromRestoredPaused(resume), /alarm unavailable/);
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  delete rt.storage.flushAlarms;
  await rt.resumeFromRestoredPaused(resume);
  assert.ok(f.alarm(), "resumption must re-arm scheduled work");
  assert.equal(rt.deliverFencedCallback("order-1", "root", 2, "decision", true), true);
  assert.equal((await rt.driveTurn("order-1"))?.status, "COMPLETED");
  await rt.outbox.pumpOutbox(send);
  assert.deepEqual(delivered, ["sent", "unsent"]);
  f.reopen();
  rt = f.runtime();
  rt.registerVersion(wf);
  await rt.coldBootSync();
  assert.equal(rt.opMode, "ACTIVE");
  assert.deepEqual(rt.restoreAudit().map(row => row.action), ["paused", "acknowledged", "confirmed", "retry", "resumed"]);
  assert.ok(rt.restoreAudit().every(row => row.restoreId === "rewind-1"));
  assert.ok(!JSON.stringify(rt.restoreAudit()).includes("unsent"));
  // Rewinding the very same image must not recreate a previously valid token.
  assert.throws(() => f.arm("rewind-2", 0), { code: "FENCING_TOKEN_STALE" });
  assert.equal(f.registry.coldBootCheck("shop", "orders").pendingRestore, null);
  f.arm("rewind-2", 1);
  f.reopen(true);
  rt = f.runtime();
  rt.registerVersion(wf);
  await rt.coldBootSync();
  await rt.resumeFromRestoredPaused(resume);
  assert.equal(rt.searchEpoch, 2);
  assert.throws(() => rt.deliverFencedCallback("order-1", "root", 2, "decision", true), { code: "FENCING_TOKEN_STALE" });
  rt.startExecution("order-2", wf, {});
  await rt.driveTurn("order-2");
  assert.throws(() => rt.deliverFencedCallback("order-2", "root", 1, "decision", true), { code: "FENCING_TOKEN_STALE" });
  assert.equal(rt.deliverFencedCallback("order-2", "root", 3, "decision", true), true);
});

test("an unexpected boot before the rewind cannot consume the protective registry fence", async t => {
  const f = fixture(t);
  let rt = f.runtime();
  await rt.coldBootSync();
  await f.backup();
  f.arm("rewind-1");
  f.reopen();
  rt = f.runtime();
  await rt.coldBootSync();
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  f.reopen(true);
  rt = f.runtime();
  await rt.coldBootSync();
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  await assert.rejects(rt.alarm(), paused);
});

test("an old snapshot completion cannot resume a newer restore", async t => {
  const f = fixture(t);
  f.arm("rewind-1");
  const rt = f.runtime();
  await rt.coldBootSync();
  await assert.rejects(rt.resumeFromRestoredPaused({
    ...resume,
    async emitVersionPresenceSnapshot() {
      f.arm("rewind-2", 1);
      await rt.coldBootSync();
    },
  }));
  assert.equal(rt.bootEpoch, 2);
  assert.equal(rt.opMode, "RESTORED_PAUSED");
});

test("a restore armed during the alarm flush keeps the old cell fenced across restart", async t => {
  const f = fixture(t);
  const initial = f.runtime();
  await initial.coldBootSync();
  initial.outbox.enqueue("order", { idempotencyKey: "charge", targetKind: "webhook", targetRef: "invoice", payload: {} });
  await f.backup();
  f.arm("first");
  f.reopen(true);
  const rt = f.runtime();
  await rt.coldBootSync();
  rt.reconcileRestoredOutbox("first", "charge", "retry");
  rt.storage.flushAlarms = async () => { f.arm("second", 1); };
  await assert.rejects(rt.resumeFromRestoredPaused(resume), { code: "FENCING_TOKEN_STALE" });
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  assert.equal(rt.bootEpoch, 2);
  assert.equal(f.status("charge"), "QUARANTINED_POST_RESTORE");
  assert.ok(!rt.restoreAudit(1).some(row => row.action === "resumed"));
  f.reopen();
  const cold = f.runtime();
  await cold.coldBootSync();
  await assert.rejects(cold.alarm(), paused);
  cold.reconcileRestoredOutbox("second", "charge", "confirmed");
  await cold.resumeFromRestoredPaused(resume);
  assert.equal(cold.opMode, "ACTIVE");
  assert.equal(f.status("charge"), undefined);
});

test("a lost key attestation never activates and a newer intent survives a stale acknowledgement", async t => {
  const f = fixture(t);
  f.arm("first");
  const rt = f.runtime({ attestCellMinActiveKid() { return new Promise<void>(() => {}); } });
  await rt.coldBootSync();
  await assert.rejects(rt.resumeFromRestoredPaused(resume), { code: "PREMIER_E_KEY_REGISTRY_UNAVAILABLE" });
  assert.equal(rt.opMode, "RESTORED_PAUSED");
  f.registry.armRestoreIntent({
    cellId: "orders", tenantId: "shop", restoreId: "new", preRestoreBootEpoch: 1,
    targetTs: 1_790_000_000_000, bookmark: "new", nowMs: 1_800_000_000_001,
  });
  f.registry.markRestoreApplied("shop", "orders", "first");
  assert.equal(f.registry.coldBootCheck("shop", "orders").pendingRestore?.restoreId, "new");
  assert.throws(() => f.registry.attestCellMinActiveKid("shop", "orders", 1, Date.now(), {
    restoreId: "first", activeKeyVersion: 1,
  }), { code: "FENCING_TOKEN_STALE" });
});

test("already queued outbox sends stop at a restore fence and late replies leave rows quarantined", async t => {
  const f = fixture(t);
  const rt = f.runtime();
  await rt.coldBootSync();
  for (const key of ["a", "b"]) rt.outbox.enqueue("order", { idempotencyKey: key, targetKind: "webhook", targetRef: "invoice", payload: {} });
  const calls: string[] = [];
  await rt.outbox.pumpOutbox(async item => {
    calls.push(item.idempotencyKey);
    if (calls.length === 1) {
      f.arm("rewind");
      await rt.coldBootSync();
    }
  }, { maxConcurrent: 1 }).catch(err => assert.equal(err.code, paused.code));
  assert.equal(calls.length, 1);
  assert.equal(f.status("a"), "QUARANTINED_POST_RESTORE");
  assert.equal(f.status("b"), "QUARANTINED_POST_RESTORE");
});
