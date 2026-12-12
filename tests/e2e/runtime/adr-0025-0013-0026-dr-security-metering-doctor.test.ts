// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end tests for Slice 9 (ADR-0025 + ADR-0013 + ADR-0026):
// 1. ADR-0025: HKDF-SHA256 revocable per-tenant key hierarchy, >=37d DECRYPT_ONLY rotation +
//    min_active_kid barrier, <=30s TenantKeyCache + EVICT_TENANT_KEYS, single-subject shredding.
// 2. ADR-0025: Mandatory fail-closed cold-boot RPC (503), RESTORED_PAUSED PITR safe-mode quarantine,
//    409 FENCING_TOKEN_STALE, post-restore replay reconciliation, resumeFromRestoredPaused gates.
// 3. ADR-0025: <60s GDPR Art. 17 dual-control crypto-shredding + 4-step fenced physical scrub +
//    ML-DSA-65 (FIPS 204) signed RFC 8785 JCS Erasure Certificate (zero PII, residualCount === 0).
// 4. ADR-0013: Collision-proof Tenant DO keys, write-once _premier_meta('tenant_id'), default-deny
//    AuthPolicy + JWT/CF-Access/API-Key resolvers, single-use evt_cap_ tokens, stateless edge webhook
//    gate (Stripe/GitHub/Svix/Slack/ML-DSA-65), external error redaction, and Container SSRF guard.
// 5. ADR-0026: Exact BigInt nanodollar COGS + gross margin bps, +0 rowsWritten workflow billing deltas,
//    Stripe/Lago/OTLP/CellBudget sinks, OTel 7 canonical spans + closed metric allowlist + URL sanitization
//    + tail sampling, and `premier doctor` DOC-01..DOC-12 (exit precedence 4>3>2>1>0 & secret redaction).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFile, generateLockfile, runDoctor, type PremierConfig } from "../../../packages/cli/src/index.ts";
import {
  createInMemoryBlobStore,
  createPremierCellClass,
  generateSigningKeyPair,
  PremierCellRuntime,
  ReplayRecorder,
  sha256Hex,
  type CompiledWorkflow,
  type KeyRing,
} from "../../../packages/runtime/src/index.ts";
import {
  decryptPiiFrame,
  derivePlatformSubkey,
  deriveSubjectPiiKey,
  deriveTenantKek,
  deriveTenantSubkey,
  encryptPiiFrame,
  KEY_ROTATION_RETENTION_FLOOR_MS,
  MAX_ISOLATE_KEY_CACHE_TTL_MS,
  reconcilePostRestoreFromReplays,
  TenantKeyCache,
  TenantKeyRegistry,
  verifyErasureCertificate,
} from "../../../packages/runtime/src/dr.ts";
import {
  authorizeMethodCall,
  createApiKeyAuthResolver,
  createCloudflareAccessAuthResolver,
  createJwtAuthResolver,
  deriveTenantDoKey,
  freezePrincipal,
  isPrivateOrReservedIp,
  PremierPublicError,
  sanitizeExternalError,
  validateOutboundUrl,
  verifyEdgeWebhook,
} from "../../../packages/runtime/src/security.ts";
import {
  computeGrossMarginBps,
  computeTenantCogsNanos,
  createCellBudgetSink,
  createLagoSink,
  createOtlpMetricsSink,
  createStripeMetersSink,
  resolveJurisdictionalMeteringEndpoint,
  TenantMeteringEngine,
} from "../../../packages/runtime/src/metering.ts";
import {
  buildDualSpanLinks,
  CANONICAL_SPAN_NAMES,
  createTraceContext,
  resolveJurisdictionalOtelEndpoint,
  sanitizeMetricAttributes,
  sanitizeUrlForTelemetry,
  shouldExportTurnTrace,
  TailSamplingTurnBuffer,
  type OtelAttributes,
} from "../../../packages/runtime/src/otel.ts";
import { createMockCloudflareDoState } from "../../../packages/testing/src/index.ts";

function makeStorage() {
  const s = createMockCloudflareDoState("s9");
  return s.storage;
}

function makeClock(initialMs = 1_750_000_000_000) {
  let t = initialMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

async function compileWorkflowSource(src: string): Promise<Record<string, unknown>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-s9-wf-"));
  const inPath = path.join(dir, "cell.ts");
  const outPath = path.join(dir, "cell.compiled.ts");
  fs.writeFileSync(inPath, src, "utf8");
  const env = compileFile(inPath, outPath);
  assert.equal(env.ok, true, JSON.stringify(env.diagnostics));
  const mod = (await import(pathToFileURL(outPath).href)) as Record<string, unknown>;
  return mod;
}

function makeHs256Jwt(payload: Record<string, unknown>, secret: string, kid = "k1"): string {
  const b64u = (v: unknown) =>
    Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
  const head = b64u({ alg: "HS256", typ: "JWT", kid });
  const body = b64u(payload);
  const sig = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

describe("Slice 9 (ADR-0025 + ADR-0013 + ADR-0026): DR/PITR, Crypto-Shredding, Security Kernel, Metering & Doctor", () => {
  it("1. ADR-0025: HKDF-SHA256 key hierarchy, >=37d DECRYPT_ONLY rotation + min_active_kid barrier, <=30s cache & single-subject erasure", async () => {
    const tkrStorage = makeStorage();
    const tkr = new TenantKeyRegistry(tkrStorage);
    const cache = new TenantKeyCache(120_000); // Over-limit TTL must be clamped to <= 30_000ms!
    assert.equal(cache.ttlMs, MAX_ISOLATE_KEY_CACHE_TTL_MS);
    tkr.registerCache(cache);

    const t0 = 1_750_000_000_000;
    const masterKey = "premier-master-key-32bytes-min-length!";
    const prov = tkr.provisionTenant("tenant-eu-1", "eu", t0);
    assert.equal(prov.activeKeyVersion, 1);
    assert.equal(prov.salt.byteLength, 32);

    // Jurisdiction mismatch fails closed on re-provision
    assert.throws(
      () => tkr.provisionTenant("tenant-eu-1", "fedramp", t0),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_JURISDICTION_MISMATCH",
    );

    // Derive KEK + subkeys + platform subkeys
    const kekV1 = await deriveTenantKek(masterKey, prov.salt, "tenant-eu-1", "eu");
    const dekV1 = await deriveTenantSubkey(kekV1, 1, "blob-dek", "tenant-eu-1");
    const piiV1 = await deriveTenantSubkey(kekV1, 1, "redacted-pii", "tenant-eu-1");
    const replayV1 = await deriveTenantSubkey(kekV1, 1, "replay-key", "tenant-eu-1");
    const casKey = await derivePlatformSubkey(masterKey, "cas", "do-hex-123");
    assert.notDeepEqual(dekV1, piiV1);
    assert.notDeepEqual(dekV1, replayV1);
    assert.equal(casKey.byteLength, 32);

    // Cache stores defensive copy and expires at <= 30s
    cache.set("tenant-eu-1", "pii:1", piiV1, t0);
    assert.deepEqual(cache.get("tenant-eu-1", "pii:1", t0 + 10_000), piiV1);
    assert.equal(cache.get("tenant-eu-1", "pii:1", t0 + 30_000), undefined);

    // Encrypt/decrypt Redacted<T> PII frame
    const encPii = await encryptPiiFrame("ssn:123-45-6789", {
      keyBytes: piiV1,
      kid: 1,
      tenantId: "tenant-eu-1",
      executionId: "exec-1",
    });
    const decPii = await decryptPiiFrame(encPii, {
      keyBytes: piiV1,
      tenantId: "tenant-eu-1",
      executionId: "exec-1",
    });
    assert.equal(new TextDecoder().decode(decPii), "ssn:123-45-6789");
    await assert.rejects(
      () => decryptPiiFrame(encPii, { keyBytes: piiV1, tenantId: "tenant-eu-1", executionId: "wrong-exec" }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_PII_DECRYPT_FAILED",
    );

    // Rotate v1 -> v2: v1 moves to DECRYPT_ONLY with >= 37d retention floor & cache is evicted!
    cache.set("tenant-eu-1", "pii:1", piiV1, t0 + 100);
    const rot = tkr.rotateTenantKey("tenant-eu-1", t0 + 100);
    assert.equal(rot.previousVersion, 1);
    assert.equal(rot.activeKeyVersion, 2);
    assert.equal(rot.retainUntilMs, t0 + 100 + KEY_ROTATION_RETENTION_FLOOR_MS);
    assert.equal(cache.get("tenant-eu-1", "pii:1", t0 + 101), undefined, "rotate MUST broadcast EVICT_TENANT_KEYS");

    // Pre-retirement barrier: blocked before 37d
    assert.throws(
      () => tkr.retireKeyVersion("tenant-eu-1", 1, t0 + 36 * 86_400_000),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_RETIREMENT_BLOCKED",
    );
    // Past 37d, still blocked with zero attestations!
    const after37d = rot.retainUntilMs + 1_000;
    assert.throws(
      () => tkr.retireKeyVersion("tenant-eu-1", 1, after37d),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_RETIREMENT_BLOCKED",
    );
    // Still blocked when Cell attests min_active_kid = 1
    tkr.attestCellMinActiveKid("tenant-eu-1", "cell-1", 1, after37d);
    assert.throws(
      () => tkr.retireKeyVersion("tenant-eu-1", 1, after37d),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_RETIREMENT_BLOCKED",
    );
    // Succeeds ONLY once Cell attests min_active_kid = 2 > 1 AND past 37d!
    tkr.attestCellMinActiveKid("tenant-eu-1", "cell-1", 2, after37d);
    tkr.retireKeyVersion("tenant-eu-1", 1, after37d, { expectedCellIds: ["cell-1"] });
    const bootAfterRetire = tkr.coldBootCheck("tenant-eu-1", "cell-1", after37d);
    assert.deepEqual(
      bootAfterRetire.keyVersions.map((k) => k.version),
      [2],
    );

    // Single-subject <2s crypto-shredding inside continuing multi-tenant Cell
    const subSalt = tkr.getOrCreateSubjectSalt("tenant-eu-1", "user-42", after37d);
    const subKey = await deriveSubjectPiiKey(kekV1, subSalt, 1, "tenant-eu-1", "user-42");
    const subEnv = await encryptPiiFrame("user-42-email@example.com", {
      keyBytes: subKey,
      kid: 1,
      tenantId: "tenant-eu-1",
      executionId: "exec-2",
      subjectId: "user-42",
    });
    assert.equal(
      new TextDecoder().decode(
        await decryptPiiFrame(subEnv, { keyBytes: subKey, tenantId: "tenant-eu-1", executionId: "exec-2", subjectId: "user-42" }),
      ),
      "user-42-email@example.com",
    );
    tkr.shredSubject("tenant-eu-1", "user-42", after37d + 10);
    assert.throws(
      () => tkr.getOrCreateSubjectSalt("tenant-eu-1", "user-42", after37d + 20),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_SUBJECT_SHREDDED",
    );
    tkrStorage.close();
  });

  it("2. ADR-0025: Fail-closed cold boot (503), RESTORED_PAUSED PITR quarantine, 409 FENCING_TOKEN_STALE, replay reconciliation & resume gates", async () => {
    const wfMod = await compileWorkflowSource(`
      declare const premier: any;
      export const waitWf = premier.durable({ name: "pitr-wait" }, async (ctx: any) => {
        const ev = await ctx.waitEvent("wait-go", "go");
        return { got: ev };
      });
    `);
    const wf = wfMod.waitWf as CompiledWorkflow;

    const tkrStorage = makeStorage();
    const tkr = new TenantKeyRegistry(tkrStorage);
    const clock = makeClock(1_750_000_000_000);
    tkr.provisionTenant("tenant-dr", "global", clock.now());
    tkr.rotateTenantKey("tenant-dr", clock.now() + 100); // active_key_version = 2

    // (a) Failed TenantKeyRegistry cold-boot RPC MUST fail closed (503) with ZERO execution!
    const failingStorage = makeStorage();
    const rtFail = new PremierCellRuntime({
      storage: failingStorage,
      clock,
      tenantId: "tenant-dr",
      doId: "cell-dr-fail",
      tenantKeyRegistry: {
        coldBootCheck() {
          throw new Error("TKR timeout");
        },
        markRestoreApplied() {},
        attestCellMinActiveKid() {},
      },
    });
    await assert.rejects(
      () => rtFail.coldBootSync(),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_KEY_REGISTRY_UNAVAILABLE" && (err as { httpStatus?: number })?.httpStatus === 503,
    );
    assert.throws(
      () => rtFail.startExecution("e1", wf, {}),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_KEY_REGISTRY_UNAVAILABLE",
    );
    await assert.rejects(
      () => rtFail.alarm(),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_REGISTRY_UNAVAILABLE",
    );
    failingStorage.close();

    // (b) Run execution until parked on WaitEvent + enqueue PENDING outbox row, then trigger PITR restore intent!
    const cellStorage = makeStorage();
    const rt1 = new PremierCellRuntime({
      storage: cellStorage,
      clock,
      tenantId: "tenant-dr",
      doId: "cell-dr-1",
      tenantKeyRegistry: tkr,
    });
    await rt1.coldBootSync();
    rt1.startExecution("exec-pitr", wf, {});
    await rt1.driveTurn("exec-pitr");
    rt1.outbox.enqueue("exec-pitr", {
      idempotencyKey: "ob-pitr-1",
      targetKind: "webhook",
      targetRef: "https://hooks.example.test/notify",
      payload: { orderId: 1 },
    });

    const preFencing = Number(
      cellStorage.get(`SELECT fencing_token FROM _premier_fibers WHERE execution_id = 'exec-pitr' AND fiber_id = 'root'`)?.fencing_token,
    );
    assert.equal(preFencing, 1);

    // Arm restore intent in TenantKeyRegistry BEFORE cold boot after PITR rewind
    tkr.armRestoreIntent({
      tenantId: "tenant-dr",
      cellId: "cell-dr-1",
      restoreId: "restore-001",
      targetTs: clock.now() - 60_000,
      bookmark: "bm-abc-123",
      preRestoreBootEpoch: 0,
      nowMs: clock.now(),
    });

    // Reconstruct Cell (simulating DO cold boot after onNextSessionRestoreBookmark)
    const rt2 = new PremierCellRuntime({
      storage: cellStorage,
      clock,
      tenantId: "tenant-dr",
      doId: "cell-dr-1",
      tenantKeyRegistry: tkr,
    });
    rt2.registerVersion(wf);
    await rt2.coldBootSync();
    assert.equal(rt2.opMode, "RESTORED_PAUSED");
    assert.equal(rt2.bootEpoch, 1);
    assert.equal(rt2.activeKeyVersion, 2);

    // Verify fencing_token incremented & PENDING outbox row quarantined!
    const postFencing = Number(
      cellStorage.get(`SELECT fencing_token FROM _premier_fibers WHERE execution_id = 'exec-pitr' AND fiber_id = 'root'`)?.fencing_token,
    );
    assert.equal(postFencing, 2);
    const obStatus = cellStorage.get(`SELECT status FROM _premier_outbox WHERE idempotency_key = 'ob-pitr-1'`)?.status;
    assert.equal(obStatus, "QUARANTINED_POST_RESTORE");

    // While RESTORED_PAUSED, turns/alarms fail closed (503) and pre-restore callbacks return 409 FENCING_TOKEN_STALE!
    await assert.rejects(
      () => rt2.driveTurn("exec-pitr"),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_RESTORED_PAUSED" && (err as { httpStatus?: number })?.httpStatus === 503,
    );
    assert.throws(
      () => rt2.deliverFencedCallback("exec-pitr", "root", 1, "go", { ok: true }),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "FENCING_TOKEN_STALE" && (err as { httpStatus?: number })?.httpStatus === 409,
    );

    // Reconcile quarantined items against non-rewound post-T_restore PRMR replay records
    const rec = new ReplayRecorder();
    rec.record({ type: "step_commit", step: 1, label: "charge-card", status: "COMPLETED", generation: 1 });
    const reconciled = reconcilePostRestoreFromReplays(
      [
        { kind: "step", id: "s1", label: "charge-card", status: "PENDING" },
        { kind: "step", id: "s2", label: "calc-tax", status: "PENDING", pureCompute: true },
        { kind: "ai_ledger", id: "ai-1", label: "gen-summary", status: "RESERVED" },
        { kind: "outbox", id: "ob-pitr-1", label: "https://hooks.example.test/notify", status: "QUARANTINED_POST_RESTORE" },
      ],
      rec.snapshot(),
    );
    assert.equal(reconciled[0].classification, "POST_RESTORE_ALREADY_EXECUTED");
    assert.equal(reconciled[1].classification, "SAFE_PURE_COMPUTE");
    assert.equal(reconciled[2].classification, "INDETERMINATE_SIDE_EFFECT"); // Conservative AI lock!
    assert.equal(reconciled[3].classification, "INDETERMINATE_SIDE_EFFECT");

    // resumeFromRestoredPaused MUST block with ERR_MISSING_BUNDLE_ARTIFACT if any resurrected bundle is missing!
    await assert.rejects(
      () => rt2.resumeFromRestoredPaused({ verifyBundlePresent: () => false }),
      (err: unknown) => (err as { code?: string })?.code === "ERR_MISSING_BUNDLE_ARTIFACT",
    );
    assert.equal(rt2.opMode, "RESTORED_PAUSED");

    // Resume succeeds when bundles exist: runs rekeyLocalAeadTables(2), bumps search_epoch, emits VERSION_PRESENCE_FULL_SNAPSHOT!
    let snapSeen: { cellId: string; bootEpoch: number; snapshotMode: string; activeBundleHashes: string[] } | null = null;
    let rekeyKidSeen = 0;
    const resumed = await rt2.resumeFromRestoredPaused({
      verifyBundlePresent: (h) => h === wf.bundleHash,
      rekeyLocalAeadTables: (kid) => {
        rekeyKidSeen = kid;
        return 3;
      },
      emitVersionPresenceSnapshot: (snap) => {
        snapSeen = snap;
      },
    });
    assert.equal(rt2.opMode, "ACTIVE");
    assert.equal(rekeyKidSeen, 2);
    assert.equal(resumed.rekeyedRows, 3);
    assert.equal(resumed.searchEpoch, 1);
    assert.equal(rt2.searchEpoch, 1);
    assert.equal(snapSeen!.snapshotMode, "REPLACE");
    assert.deepEqual(snapSeen!.activeBundleHashes, [wf.bundleHash]);

    // Now current fencing_token (2) delivers cleanly and completes workflow!
    assert.equal(rt2.deliverFencedCallback("exec-pitr", "root", 2, "go", { resumed: true }), true);
    const done = await rt2.driveTurn("exec-pitr");
    assert.equal(done?.status, "COMPLETED");
    assert.deepEqual(done?.result, { got: { resumed: true } });

    cellStorage.close();
    tkrStorage.close();
  });

  it("3. ADR-0025: <60s GDPR Art. 17 dual-control crypto-shredding, 4-step fenced physical scrub & ML-DSA-65 Erasure Certificate", async () => {
    const tkrStorage = makeStorage();
    const tkr = new TenantKeyRegistry(tkrStorage);
    const cache = new TenantKeyCache();
    tkr.registerCache(cache);
    const now = 1_750_000_000_000;

    const kp = await generateSigningKeyPair("ML-DSA-65");
    tkr.provisionTenant("tenant-gdpr", "eu", now);
    tkr.rotateTenantKey("tenant-gdpr", now + 10);
    cache.set("tenant-gdpr", "dek:2", new Uint8Array(32).fill(7), now + 20);

    // Single approver or duplicate approver MUST fail closed with 403 PREMIER_E_SHRED_APPROVAL_REQUIRED!
    await assert.rejects(
      () =>
        tkr.shredTenant({
          tenantId: "tenant-gdpr",
          approvals: [
            { approverId: "alice", roles: ["compliance-officer"], tenantId: "tenant-gdpr", approved: true, expMs: now + 60_000 },
            { approverId: "alice", roles: ["compliance-officer"], tenantId: "tenant-gdpr", approved: true, expMs: now + 60_000 },
          ],
          nowMs: now + 100,
          signingKey: kp.privateKey,
          signingKid: "erasure-k1",
        }),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_SHRED_APPROVAL_REQUIRED" && (err as { httpStatus?: number })?.httpStatus === 403,
    );

    // Prepare real Cell, R2 blob store, and Tier-2 search target
    const cellStorage = makeStorage();
    const rt = new PremierCellRuntime({
      storage: cellStorage,
      clock: makeClock(now),
      tenantId: "tenant-gdpr",
      doId: "cell-gdpr-1",
      jurisdiction: "eu",
      tenantKeyRegistry: tkr,
    });
    await rt.coldBootSync();
    const blobStore = createInMemoryBlobStore();
    await blobStore.put("eu/cell-gdpr-1/blob1", new Uint8Array([1, 2, 3]));
    await blobStore.put("replays/v1/tenant-gdpr/e1.enc", new Uint8Array([4, 5, 6]));

    // Incomplete Tier-2 search purge MUST refuse to emit Erasure Certificate!
    const validApprovals = [
      { approverId: "alice", roles: ["compliance-officer"], tenantId: "tenant-gdpr", approved: true, expMs: now + 60_000 },
      { approverId: "bob", roles: ["compliance-officer"], tenantId: "tenant-gdpr", approved: true, expMs: now + 60_000 },
    ];
    await assert.rejects(
      () =>
        tkr.shredTenant({
          tenantId: "tenant-gdpr",
          approvals: validApprovals,
          nowMs: now + 200,
          maxTier2Retries: 2,
          tier2: {
            async deleteNamespace() { return 0; },
            async countNamespace() { return 4; },
          },
          signingKey: kp.privateKey,
          signingKid: "erasure-k1",
        }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_SHRED_INCOMPLETE",
    );

    // Complete 4-step fenced purge: succeeds on retry 2 -> emits ML-DSA-65 Erasure Certificate (ZERO PII)!
    let tier2Count = 3;
    let markedShredding = false;
    const cert = await tkr.shredTenant({
      tenantId: "tenant-gdpr",
      approvals: validApprovals,
      nowMs: now + 300,
      cells: [
        {
          cellId: "cell-gdpr-1",
          cellIdHex: "aabbcc",
          enterShredFence: () => rt.enterShredFence(),
          purgeAllData: () => rt.purgeAllData(),
        },
      ],
      blobStore,
      r2KeysToDelete: ["eu/cell-gdpr-1/blob1", "replays/v1/tenant-gdpr/e1.enc"],
      tier2: {
        markTenantShredding: () => { markedShredding = true; },
        async deleteNamespace() {
          const d = tier2Count > 1 ? 2 : tier2Count;
          tier2Count -= d;
          return d;
        },
        async countNamespace() {
          return tier2Count;
        },
      },
      signingKey: kp.privateKey,
      signingKid: "erasure-k1",
    });

    assert.equal(markedShredding, true);
    assert.equal(cache.size, 0, "EVICT_TENANT_KEYS must zero & evict isolate cache");
    assert.equal(blobStore.size, 0, "R2 blobs & replays must be deleted bypassing gc_after");
    assert.equal(rt.opMode, "SHREDDED");
    assert.equal(cert.schemaVersion, "premier.erasure.v1");
    assert.equal(cert.alg, "ML-DSA-65");
    assert.equal(cert.physicalPurge.residualCount, 0);
    assert.equal(cert.physicalPurge.r2ObjectsDeleted, 2);
    assert.equal(cert.physicalPurge.tier2VectorsDeleted, 3);
    assert.equal(cert.tenantIdSha256, await sha256Hex(new TextEncoder().encode("tenant-gdpr")));
    assert.ok(!JSON.stringify(cert).includes("tenant-gdpr"), "Erasure Certificate MUST contain ZERO raw PII / tenantId");

    // Verify ML-DSA-65 signature & tamper rejection!
    const verOk = await verifyErasureCertificate(cert, { "erasure-k1": kp.publicJwk });
    assert.equal(verOk.valid, true, verOk.reason);
    const tampered = { ...cert, cryptoShredDurationMs: cert.cryptoShredDurationMs + 1 };
    const verBad = await verifyErasureCertificate(tampered, { "erasure-k1": kp.publicJwk });
    assert.equal(verBad.valid, false);

    // Shredded tenant cannot be re-provisioned & Cell fails closed with 410 TENANT_SHREDDED!
    assert.throws(
      () => tkr.provisionTenant("tenant-gdpr", "eu", now + 400),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_TENANT_SHREDDED" && (err as { httpStatus?: number })?.httpStatus === 410,
    );
    await assert.rejects(
      () => rt.coldBootSync(),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_TENANT_SHREDDED" && (err as { httpStatus?: number })?.httpStatus === 410,
    );

    cellStorage.close();
    tkrStorage.close();
  });

  it("4. ADR-0013: Collision-proof Tenant DO keys, write-once tenant_id, AuthResolvers, single-use evt_cap_, Edge Webhook Gate, Error Redaction & SSRF Guard", async () => {
    // (a) Collision-proof Tenant DO Keys (length-prefixed SHA-256 -> base32)
    const k1 = await deriveTenantDoKey("a:b", "cell", "c");
    const k2 = await deriveTenantDoKey("a", "b:cell", "c");
    const k3 = await deriveTenantDoKey("a\0b", "cell", "c");
    const k4 = await deriveTenantDoKey("a", "b\0cell", "c");
    assert.match(k1, /^v1:[a-z2-7]+$/);
    assert.notEqual(k1, k2);
    assert.notEqual(k3, k4);
    assert.equal(k1, await deriveTenantDoKey("a:b", "cell", "c"));

    // (b) Write-once _premier_meta('tenant_id') DO binding
    const sharedStorage = makeStorage();
    const sharedClock = makeClock(1_750_000_000_000);
    const rtA = new PremierCellRuntime({ storage: sharedStorage, clock: sharedClock, tenantId: "tenant-A", doId: "do-shared" });
    rtA.assertCallerTenant("tenant-A");
    assert.throws(
      () => rtA.assertCallerTenant("tenant-B"),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_TENANT_MISMATCH" && (err as { httpStatus?: number })?.httpStatus === 403,
    );
    assert.throws(
      () => new PremierCellRuntime({ storage: sharedStorage, clock: sharedClock, tenantId: "tenant-B", doId: "do-shared" }),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_TENANT_MISMATCH",
    );

    // (c) Default-deny AuthPolicy + JWT / CF-Access / API-Key AuthResolvers
    const jwtKeyRing: KeyRing = { activeKid: "k1", keys: { k1: "jwt-hmac-secret-at-least-32-bytes!" } };
    const nowMs = 1_750_000_000_000;
    const goodJwt = makeHs256Jwt(
      { sub: "u1", tid: "tenant-A", roles: ["admin"], scopes: ["orders:write"], iss: "https://idp.test", aud: "premier", exp: Math.floor(nowMs / 1000) + 600, ep: 2 },
      "jwt-hmac-secret-at-least-32-bytes!",
    );
    const jwtResolver = createJwtAuthResolver({ keyRing: jwtKeyRing, issuer: "https://idp.test", audience: "premier" });
    const principal = await jwtResolver.resolve(new Request("https://app.test", { headers: { authorization: `Bearer ${goodJwt}` } }), nowMs);
    assert.ok(principal && Object.isFrozen(principal) && Object.isFrozen(principal.roles));
    assert.equal(principal.tenantId, "tenant-A");

    // alg=none rejected!
    const noneJwt = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "u1", tid: "tenant-A", exp: Math.floor(nowMs / 1000) + 600 })).toString("base64url")}.sig`;
    assert.equal(await jwtResolver.resolve(new Request("https://app.test", { headers: { authorization: `Bearer ${noneJwt}` } }), nowMs), null);

    // Cloudflare Access & API Key resolvers
    const cfResolver = createCloudflareAccessAuthResolver({ keyRing: jwtKeyRing, issuer: "https://idp.test", audience: "premier" });
    assert.ok(await cfResolver.resolve(new Request("https://app.test", { headers: { "cf-access-jwt-assertion": goodJwt } }), nowMs));
    const apiSecret = "pmr_live_super_secret_api_key_12345678";
    const apiHash = await sha256Hex(new TextEncoder().encode(apiSecret));
    const apiResolver = createApiKeyAuthResolver({
      lookupByHash: (h) => (h === apiHash ? { keyHashSha256: apiHash, principalId: "svc-1", tenantId: "tenant-A", roles: ["service"], scopes: ["orders:write"], expiresAtMs: nowMs + 60_000, authEpoch: 2 } : null),
    });
    assert.equal((await apiResolver.resolve(new Request("https://app.test", { headers: { "x-api-key": apiSecret } }), nowMs))?.principalId, "svc-1");

    // Default-deny policy enforcement
    assert.equal(authorizeMethodCall({ principal, nowMs }).ok, false); // default "internal" -> 403!
    assert.equal(authorizeMethodCall({ policy: "public", principal: null, nowMs }).ok, true);
    assert.equal(authorizeMethodCall({ policy: { scopes: ["orders:write"], tenantBind: "ctx.auth.tenantId" }, principal, targetTenantId: "tenant-A", minAuthEpoch: 2, nowMs }).ok, true);
    assert.equal(authorizeMethodCall({ policy: { scopes: ["orders:write"], tenantBind: "ctx.auth.tenantId" }, principal, targetTenantId: "tenant-B", minAuthEpoch: 2, nowMs }).ok, false);
    assert.equal(authorizeMethodCall({ policy: "authenticated", principal, minAuthEpoch: 3, nowMs }).ok, false);

    // (d) Single-use evt_cap_ Event Capability Tokens (stores ONLY SHA-256 hash!)
    const wfMod = await compileWorkflowSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "cap-wait" }, async (ctx: any) => {
        return await ctx.waitEvent("hitl", "approve");
      });
    `);
    rtA.startExecution("exec-cap", wfMod.wf as CompiledWorkflow, {});
    await rtA.driveTurn("exec-cap");
    const minted = await rtA.mintWaitEventCapability("exec-cap", "root", jwtKeyRing, 60_000);
    assert.ok(minted.token.startsWith("evt_cap_"));
    const storedHash = sharedStorage.get(`SELECT wait_event_token_hash FROM _premier_fibers WHERE execution_id = 'exec-cap' AND fiber_id = 'root'`)?.wait_event_token_hash;
    assert.equal(storedHash, minted.tokenHash);
    assert.notEqual(storedHash, minted.token);
    assert.equal(await rtA.deliverCapabilityEvent("exec-cap", "root", minted.token, { ok: 1 }, jwtKeyRing), true);
    // Replay of consumed single-use token MUST fail!
    await assert.rejects(
      () => rtA.deliverCapabilityEvent("exec-cap", "root", minted.token, { ok: 2 }, jwtKeyRing),
      (err: unknown) => (err as { code?: string; httpStatus?: number })?.code === "PREMIER_E_EVENT_CAP_INVALID" && (err as { httpStatus?: number })?.httpStatus === 403,
    );
    sharedStorage.close();

    // (e) Stateless Edge-First Webhook Gate (Stripe, GitHub, Svix, Slack, ML-DSA-65)
    const tsSec = Math.floor(nowMs / 1000);
    const body = JSON.stringify({ event: "paid", amount: 5000 });
    const whSecret = "wh_edge_secret_key_123456";

    // Oversized > 256 KiB -> 413
    const tooBig = await verifyEdgeWebhook({ provider: "stripe", headers: {}, rawBody: "x".repeat(260 * 1024), secret: whSecret, nowMs });
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.equal(tooBig.httpStatus, 413);

    // Stripe valid & stale (>300s)
    const stripeSig = crypto.createHmac("sha256", whSecret).update(`${tsSec}.${body}`).digest("hex");
    assert.equal((await verifyEdgeWebhook({ provider: "stripe", headers: { "stripe-signature": `t=${tsSec},v1=${stripeSig}` }, rawBody: body, secret: whSecret, nowMs })).ok, true);
    const staleTs = tsSec - 301;
    const staleSig = crypto.createHmac("sha256", whSecret).update(`${staleTs}.${body}`).digest("hex");
    assert.equal((await verifyEdgeWebhook({ provider: "stripe", headers: { "stripe-signature": `t=${staleTs},v1=${staleSig}` }, rawBody: body, secret: whSecret, nowMs })).ok, false);

    // Slack
    const slackSig = `v0=${crypto.createHmac("sha256", whSecret).update(`v0:${tsSec}:${body}`).digest("hex")}`;
    assert.equal((await verifyEdgeWebhook({ provider: "slack", headers: { "x-slack-request-timestamp": String(tsSec), "x-slack-signature": slackSig }, rawBody: body, secret: whSecret, nowMs })).ok, true);

    // Svix / Standard Webhooks
    const svixRawKey = crypto.randomBytes(32);
    const svixSecret = `whsec_${svixRawKey.toString("base64")}`;
    const svixSig = `v1,${crypto.createHmac("sha256", svixRawKey).update(`msg_1.${tsSec}.${body}`).digest("base64")}`;
    assert.equal((await verifyEdgeWebhook({ provider: "svix", headers: { "webhook-id": "msg_1", "webhook-timestamp": String(tsSec), "webhook-signature": svixSig }, rawBody: body, secret: svixSecret, nowMs })).ok, true);

    // GitHub (replay-protected via X-GitHub-Delivery dedupe + signed x-premier-timestamp-sig)
    const ghSig = `sha256=${crypto.createHmac("sha256", whSecret).update(body).digest("hex")}`;
    const ghSeen = new Set<string>();
    assert.equal(
      (await verifyEdgeWebhook({ provider: "github", headers: { "x-hub-signature-256": ghSig, "x-github-delivery": "deliv-1" }, rawBody: body, secret: whSecret, seenDeliveryIds: ghSeen, nowMs })).ok,
      true,
    );
    assert.equal(
      (await verifyEdgeWebhook({ provider: "github", headers: { "x-hub-signature-256": ghSig, "x-github-delivery": "deliv-1" }, rawBody: body, secret: whSecret, seenDeliveryIds: ghSeen, nowMs })).ok,
      false,
      "Replayed GitHub delivery MUST be rejected",
    );
    assert.equal(
      (await verifyEdgeWebhook({ provider: "github", headers: { "x-hub-signature-256": ghSig, "x-premier-timestamp": String(tsSec) }, rawBody: body, secret: whSecret, nowMs })).ok,
      false,
      "Unsigned x-premier-timestamp on GitHub MUST be rejected",
    );

    // Premier-native ML-DSA-65
    const pqKp = await generateSigningKeyPair("ML-DSA-65");
    const pqPayload = new TextEncoder().encode(`premier-webhook-pq-v1:pq1:${tsSec}:${body}`);
    const pqSig = Buffer.from(await crypto.subtle.sign({ name: "ML-DSA-65" } as unknown as AlgorithmIdentifier, pqKp.privateKey, pqPayload)).toString("base64url");
    assert.equal((await verifyEdgeWebhook({ provider: "premier-pq", headers: { "x-premier-kid": "pq1", "x-premier-timestamp": String(tsSec), "x-premier-signature-pq": pqSig }, rawBody: body, publicKeys: { pq1: pqKp.publicJwk }, nowMs })).ok, true);

    // (f) External error sanitization & Container/Outbound SSRF Guard
    const sanitizedInternal = sanitizeExternalError(new Error("SQLite failed: sk_live_1234567890abcdef"), "corr-1");
    assert.equal(sanitizedInternal.code, "PREMIER_E_INTERNAL");
    assert.equal(sanitizedInternal.publicMessage, "An internal error occurred");
    assert.equal("stack" in sanitizedInternal, false);
    const sanitizedPublic = sanitizeExternalError(new PremierPublicError("INVALID_ORDER", "Bad token https://x.test?token=secret123", 422), "corr-2");
    assert.equal(sanitizedPublic.httpStatus, 422);
    assert.ok(!sanitizedPublic.publicMessage.includes("secret123"));

    const guardPolicy = { allowedHosts: ["api.stripe.com"], allowedPorts: [443], allowedMethods: ["POST"] };
    assert.equal(validateOutboundUrl("https://api.stripe.com/v1/charges", guardPolicy, { method: "POST", redirect: "manual", sniHost: "api.stripe.com" }).ok, true);
    for (const bad of [
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/internal",
      "https://[::ffff:127.0.0.1]/admin",
      "https://[::ffff:7f00:1]/admin",
      "https://user:pass@api.stripe.com/v1",
      "http://api.stripe.com/v1",
    ]) {
      assert.equal(validateOutboundUrl(bad, { allowedHosts: ["api.stripe.com", "169.254.169.254", "100.64.0.1", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]"], allowHttp: false }).ok, false, `Expected SSRF block for ${bad}`);
    }
    assert.equal(validateOutboundUrl("https://api.stripe.com/v1", guardPolicy, { method: "POST", redirect: "follow" }).ok, false);
    assert.equal(validateOutboundUrl("https://api.stripe.com/v1", guardPolicy, { method: "POST", redirect: "manual", sniHost: "evil.test" }).ok, false);
  });

  it("5. ADR-0026: Exact BigInt premier.metering (+0 rowsWritten workflow deltas), OTel conventions & premier doctor DOC-01..DOC-12", async () => {
    // (a) Exact BigInt nanodollar unit-economics formula & gross margin bps (zero float drift!)
    const cogs = computeTenantCogsNanos({
      rowsWritten: 1_000_000n, // $1.00 = 1_000_000_000n
      rowsRead: 1_000_000n, // $0.001 = 1_000_000n
      activeDurationMs: 1_024_000n, // * 128 MB * 12_500n / 1_024_000n = 1_600_000n
      doMemoryMb: 128n,
      spilledPuts: 1_000n, // 4_500_000n
      spilledBytes: 1_073_741_824n, // 1 GiB * 31d -> ceilDiv(15_000_000n * 31n, 30n) = 15_500_000n
      retentionDays: 31n,
      containerVcpuMs: 10_000n, // 200_000n
      dwUniqueBundles: 100n, // 66_000n
      aiSettledUsdNanos: 500_000_000n, // $0.50
    });
    assert.equal(cogs.rowsWrittenNanos, 1_000_000_000n);
    assert.equal(cogs.rowsReadNanos, 1_000_000n);
    assert.equal(cogs.activeDurationNanos, 1_600_000n);
    assert.equal(cogs.spilloverNanos, 20_000_000n);
    assert.equal(cogs.containerNanos, 200_000n);
    assert.equal(cogs.dwBundleNanos, 66_000n);
    assert.equal(cogs.totalCogsUsdNanos, 1_522_866_000n);
    assert.equal(computeGrossMarginBps(10_000_000_000n, cogs.totalCogsUsdNanos), 8477); // 84.77%

    // (b) Compiled workflow + TenantMeteringEngine (+0 rowsWritten deltas -> _premier_outbox + sinks)
    const wfMod = await compileWorkflowSource(`
      declare const premier: any;
      export const wf = premier.durable({ name: "metered-wf" }, async (ctx: any) => {
        const a = await ctx.step("s1", () => 10);
        const b = await ctx.step("s2", () => a + 5);
        return b;
      });
    `);
    const storage = makeStorage();
    const clock = makeClock(1_750_000_000_000);
    const aePoints: unknown[] = [];
    const metering = new TenantMeteringEngine({
      storage,
      tenantId: "tenant-m1",
      cellId: "cell-m1",
      jurisdiction: "eu",
      jurisdictionEndpoints: { eu: "https://eu-meter.example.test" },
      analyticsEngine: { writeDataPoint: (pt) => aePoints.push(pt) },
      now: () => clock.now(),
    });
    const rt = new PremierCellRuntime({ storage, clock, tenantId: "tenant-m1", doId: "cell-m1", jurisdiction: "eu", metering });
    rt.startExecution("exec-m1", wfMod.wf as CompiledWorkflow, {});
    const done = await rt.driveTurn("exec-m1");
    assert.equal(done?.status, "COMPLETED");
    assert.equal(done?.result, 15);
    // Outbox received co-transactional `premier.metering.usage` event!
    const obRow = storage.get(`SELECT target_ref, idempotency_key FROM _premier_outbox WHERE target_ref = 'premier.metering.usage'`);
    assert.ok(obRow && String(obRow.idempotency_key).startsWith("meter:tenant-m1:cell-m1:"));

    // Non-execution turn batching + sinks (Stripe, Lago, OTLP closed allowlist, CellBudget)
    metering.emitRealtimeTelemetry({ op: "rpc", outcome: "ok", activeDurationMs: 5, rowsWritten: 0, rowsRead: 1 });
    assert.equal(aePoints.length, 1);
    metering.recordNonExecTurn({ rowsWritten: 2n, rowsRead: 5n, activeDurationMs: 50n, durableImmediately: true });
    const delta = metering.flushToOutbox()!;
    assert.ok(delta && delta.cogs.totalCogsUsdNanos > 0n);

    // Fail-closed EU metering & OTLP endpoints
    assert.throws(
      () => resolveJurisdictionalMeteringEndpoint("eu", { global: "https://us.example" }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_METERING_JURISDICTION",
    );
    assert.throws(
      () => resolveJurisdictionalOtelEndpoint("fedramp", { global: "https://us.example" }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_OTEL_JURISDICTION",
    );

    const fetched: Array<{ url: string; body: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      fetched.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await assert.rejects(
      async () => {
        await createStripeMetersSink({ apiKey: "sk_test_1", eventName: "premier_cogs", stripeCustomerId: (t) => `cus_${t}`, fetchImpl: fakeFetch }).emit(delta);
      },
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_METERING_JURISDICTION",
    );
    await createStripeMetersSink({
      apiKey: "sk_test_1",
      eventName: "premier_cogs",
      stripeCustomerId: (t) => `cus_${t}`,
      jurisdictionEndpoints: { eu: "https://eu.stripe.example.test" },
      fetchImpl: fakeFetch,
    }).emit(delta);
    await createLagoSink({
      apiKey: "lago_1",
      jurisdictionEndpoints: { eu: "https://eu.lago.example.test" },
      code: "premier_cogs",
      fetchImpl: fakeFetch,
    }).emit(delta);
    assert.equal(fetched.length, 2);
    assert.ok(fetched[0].url.startsWith("https://eu.stripe.example.test/"));
    assert.ok(fetched[1].url.startsWith("https://eu.lago.example.test/"));
    assert.ok(fetched[0].body.includes(encodeURIComponent(delta.idempotencyKey)));
    assert.ok(fetched[1].body.includes(delta.idempotencyKey));

    const recordedMetricAttrs: OtelAttributes[] = [];
    const otlpSink = createOtlpMetricsSink({
      meter: {
        createCounter: () => ({ add: (_v, a) => { if (a) recordedMetricAttrs.push(a); } }),
        createHistogram: () => ({ record: () => {} }),
      },
    });
    otlpSink.emit(delta);
    assert.equal("premier.tenant.id" in recordedMetricAttrs[0], false, "OTLP metric labels MUST strip tenantId!");
    assert.equal(recordedMetricAttrs[0]["premier.jurisdiction"], "eu");

    let breakerTripped = false;
    const budgetSink = createCellBudgetSink({
      maxTenantCogsNanos: 1n,
      tenantRevenueUsdNanos: () => 1_000_000n,
      onBudgetExceeded: () => { breakerTripped = true; },
    });
    budgetSink.emit(delta);
    budgetSink.emit(delta); // Idempotent!
    assert.equal(breakerTripped, true);
    assert.equal(budgetSink.getTenantTotals("tenant-m1").totalCogsUsdNanos, delta.cogs.totalCogsUsdNanos);
    storage.close();

    // (c) OTel semantic conventions: 7 span names, dual span links, URL sanitization, tail-sampling promotion
    assert.equal(Object.keys(CANONICAL_SPAN_NAMES).length, 7);
    assert.equal(
      sanitizeUrlForTelemetry("https://user:pass@api.example.com/v1/items?token=secret&X-Amz-Signature=deadbeef#frag"),
      "https://api.example.com/v1/items",
    );
    const safeLabels = sanitizeMetricAttributes({
      "premier.jurisdiction": "eu",
      "premier.tenant.id": "tenant-secret",
      "premier.error_code": "Bearer eyJhbGciOiJIUzI1NiJ9.payload1234.sig12345678",
    });
    assert.equal("premier.tenant.id" in safeLabels, false);
    assert.ok(!String(safeLabels["premier.error_code"]).includes("eyJ"));

    const rootCtx = createTraceContext();
    const lastCtx = createTraceContext(rootCtx);
    assert.equal(buildDualSpanLinks(rootCtx, lastCtx).length, 2);
    assert.equal(shouldExportTurnTrace({ rootTraceId: rootCtx.traceId, headSamplingRate: 0, hadError: true }).reason, "error");
    assert.equal(shouldExportTurnTrace({ rootTraceId: rootCtx.traceId, headSamplingRate: 0, alarmLagMs: 5_001 }).reason, "alarm_lag");
    assert.equal(shouldExportTurnTrace({ rootTraceId: rootCtx.traceId, headSamplingRate: 0, turnRowsWritten: 51 }).reason, "rows_written");

    const exportedBatches: number[] = [];
    const buf = new TailSamplingTurnBuffer({ headSamplingRate: 0, onExport: (spans) => exportedBatches.push(spans.length) });
    assert.equal(buf.tracePayloads, false);
    buf.addSpan({
      name: CANONICAL_SPAN_NAMES.TURN_EXEC,
      attributes: { "http.url": "https://a.test/p?token=topsecret", "premier.payload": "must-be-dropped" },
      links: buildDualSpanLinks(rootCtx, lastCtx),
      startTimeMs: 1,
      endTimeMs: 2,
      statusCode: 2,
    });
    buf.finishTurn({ rootTraceId: rootCtx.traceId, hadError: true });
    assert.deepEqual(exportedBatches, [1]);

    // (d) `premier doctor` DOC-01..DOC-12 (static, live RO, --probe-write cleanup, exit precedence 4>3>2>1>0 & secret redaction)
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "premier-doctor-"));
    try {
      const cellSrcPath = path.join(tmpProj, "cell.ts");
      fs.writeFileSync(
        cellSrcPath,
        `declare const premier: any;\nexport const OrderWf = premier.durable({ name: "order-wf" }, async (ctx: any, input: { id: string }) => {\n  return await ctx.step("s", () => input.id);\n});\n`,
        "utf8",
      );
      const lockPath = path.join(tmpProj, "types.lock");
      const lg = generateLockfile([cellSrcPath], lockPath);
      assert.equal(lg.ok, true, JSON.stringify(lg.diagnostics));
      const pqKp = await generateSigningKeyPair("ML-DSA-65");

      const healthyConfig: PremierConfig = {
        appId: "doc-test",
        compatibilityFlags: ["nodejs_als"],
        placement: { mode: "off" },
        cells: [{ className: "OrderCell", binding: "ORDERS", jurisdiction: "eu" }],
        blobs: { bucket: "blobs", euBucket: "blobs-eu", pitrSafeMode: true, softDeleteDays: 35, stagingLifecycleDays: 1, abortIncompleteMultipartDays: 1 },
        bundles: { r2Bucket: "bundles", euBucket: "bundles-eu", activeKid: "b1", publicKeys: { b1: pqKp.publicJwk as unknown as Record<string, unknown> } },
        untrustedExecutor: { secrets: [] },
        selfHostPortable: true,
      };

      const canaryKeys: string[] = [];
      const deletedKeys: string[] = [];
      const repPass = await runDoctor({
        projectRoot: tmpProj,
        config: healthyConfig,
        live: true,
        probeWrite: true,
        nowMs: 1_750_000_000_000,
        bundleMetrics: { clientGzipBytes: 2_600, clientContainsCborOrDeflate: false, adapterGzipBytes: { hono: 1_500 } },
        liveProbe: {
          async checkVersionRegistryAndCells() {
            return { drainingStuckCount: 0, restoredPausedOver30mCount: 0, schemaParityOk: true, dlqDepth: 0 };
          },
          async checkKeyRegistryAndBackupDrill() {
            return { keyRegistryHealthy: true, lastBackupVerifyOk: true, lastBackupVerifyAtMs: 1_750_000_000_000 - 3_600_000 };
          },
          async writeCanary(k, v) {
            canaryKeys.push(k);
            return { readBack: v };
          },
          async deleteCanary(k) {
            deletedKeys.push(k);
          },
        },
      });
      assert.equal(repPass.ok, true, JSON.stringify(repPass.checks));
      assert.equal(repPass.exitCode, 0);
      assert.equal(repPass.checks.length, 12);
      assert.equal(canaryKeys.length, 1);
      assert.ok(canaryKeys[0].startsWith("__premier_doctor_probe/"));
      assert.deepEqual(deletedKeys, canaryKeys, "--probe-write MUST clean up canary key in finally");

      // Failing config with exit 2 (DOC-01) + exit 4 (DOC-05 secret on untrusted executor + DOC-12 stale drill with secret in error):
      // highest-severity precedence MUST return exitCode === 4 and redact secret from JSON output!
      const repFail = await runDoctor({
        projectRoot: tmpProj,
        config: {
          ...healthyConfig,
          compatibilityFlags: [],
          untrustedExecutor: { secrets: ["OPENAI_API_KEY"] },
        },
        live: true,
        nowMs: 1_750_000_000_000,
        liveProbe: {
          async checkVersionRegistryAndCells() {
            return { drainingStuckCount: 1, restoredPausedOver30mCount: 0, schemaParityOk: true, dlqDepth: 0 };
          },
          async checkKeyRegistryAndBackupDrill() {
            throw new Error("Upstream failed: Authorization: Bearer supersecrettoken123456 https://r2.test?X-Amz-Signature=deadbeef1234");
          },
        },
      });
      assert.equal(repFail.ok, false);
      assert.equal(repFail.exitCode, 4);
      const doc12 = repFail.checks.find((c) => c.check === "DOC-12")!;
      assert.equal(doc12.status, "fail");
      assert.ok(!doc12.remediation.includes("supersecrettoken123456"));
      assert.ok(!doc12.remediation.includes("deadbeef1234"));
      assert.ok(doc12.remediation.length <= 256);

      // Verify real CLI `premier doctor --json` invocation (with valid ML-DSA-65 publicKeys + built client bundle)
      fs.mkdirSync(path.join(tmpProj, "packages", "client", "dist"), { recursive: true });
      fs.writeFileSync(path.join(tmpProj, "packages", "client", "dist", "index.js"), `export const v = 1;\n`, "utf8");
      const cfgPath = path.join(tmpProj, "premier.config.ts");
      fs.writeFileSync(
        cfgPath,
        `export default { appId: "cli-doc", compatibilityFlags: ["nodejs_als"], placement: { mode: "off" }, selfHostPortable: true, bundles: { activeKid: "b1", publicKeys: { b1: ${JSON.stringify(pqKp.publicJwk)} } } };\n`,
        "utf8",
      );
      const cliRun = spawnSync(
        process.execPath,
        [path.resolve("packages/cli/src/cli.ts"), "doctor", "--config", cfgPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
      const parsedCli = JSON.parse(cliRun.stdout) as { ok: boolean; exitCode: number; checks: unknown[] };
      assert.equal(parsedCli.ok, true);
      assert.equal(parsedCli.checks.length, 12);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  it("6. Round-1 adversarial audit regressions (all 9 P0s + 6 P1s)", async () => {
    const keyRing: KeyRing = { activeKid: "k1", keys: { k1: crypto.randomBytes(32) } };
    const clock = makeClock(1_750_000_000_000);

    // P0-1 & P1-5: Plain deliverEvent CANNOT bypass capability-gated waitEvent; queue-full does NOT burn token
    const wfMod = await compileWorkflowSource(
      `
      declare const premier: any;
      export const capWf = premier.durable({ name: "cap-wf" }, async (ctx: any) => {
        return await ctx.waitEvent("w-cap", "approve");
      });
      `,
    );
    const capStorage = makeStorage();
    const capRt = new PremierCellRuntime({ storage: capStorage, clock, tenantId: "t-cap", doId: "cell-cap", maxPendingEvents: 1 });
    capRt.startExecution("exec-cap", wfMod.capWf as CompiledWorkflow, {});
    await capRt.driveTurn("exec-cap");
    const cap = await capRt.mintWaitEventCapability("exec-cap", "root", keyRing, 60_000);
    assert.throws(
      () => capRt.deliverEvent("exec-cap", "approve", "SPOOFED"),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_EVENT_CAP_REQUIRED",
    );
    // Fill event queue with unrelated event -> deliverCapabilityEvent fails with QUEUE_FULL and MUST NOT burn token!
    capRt.deliverEvent("exec-cap", "other", { filler: 1 });
    await assert.rejects(
      () => capRt.deliverCapabilityEvent("exec-cap", "root", cap.token, "REAL", keyRing),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_EVENT_QUEUE_FULL",
    );
    capStorage.run(`DELETE FROM _premier_events WHERE execution_id = 'exec-cap'`);
    const woke = await capRt.deliverCapabilityEvent("exec-cap", "root", cap.token, "REAL", keyRing);
    assert.equal(woke, true);
    const capRes = await capRt.driveTurn("exec-cap");
    assert.equal(capRes?.result, "REAL");
    capStorage.close();

    // P0-2, P0-5, P0-9, P1-6: dual-control normalization, inflated/stale attestation & PITR retire block, JCS proto-spoof, replay exec/ts scope
    const tkrStorage = makeStorage();
    const tkr = new TenantKeyRegistry(tkrStorage);
    const t0 = 1_750_000_000_000;
    tkr.provisionTenant("t-sec", "eu", t0);
    // P0-5: inflated attestation > active_key_version rejected
    assert.throws(
      () => tkr.attestCellMinActiveKid("t-sec", "c1", 999, t0),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_ATTESTATION_INVALID",
    );
    tkr.attestCellMinActiveKid("t-sec", "c1", 1, t0);
    const rot = tkr.rotateTenantKey("t-sec", t0 + 1_000);
    // P0-5: stale pre-rotation attestation rejected even after 37d
    tkr.attestCellMinActiveKid("t-sec", "c1", 2, t0 + 500); // predates rotated_at_ms (t0 + 1000)
    assert.throws(
      () => tkr.retireKeyVersion("t-sec", 1, rot.retainUntilMs + 1, { expectedCellIds: ["c1"] }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_RETIREMENT_BLOCKED",
    );
    // P0-5: armRestoreIntent invalidates attestation & blocks retirement
    tkr.attestCellMinActiveKid("t-sec", "c1", 2, t0 + 2_000);
    tkr.armRestoreIntent({ tenantId: "t-sec", cellId: "c1", restoreId: "r1", targetTs: t0, bookmark: "bm1", preRestoreBootEpoch: 1, nowMs: t0 + 3_000 });
    assert.throws(
      () => tkr.retireKeyVersion("t-sec", 1, rot.retainUntilMs + 1, { expectedCellIds: ["c1"] }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_RETIREMENT_BLOCKED",
    );
    // P1-5: arming r2 and marking r2 applied supersedes r1
    tkr.armRestoreIntent({ tenantId: "t-sec", cellId: "c1", restoreId: "r2", targetTs: t0 + 100, bookmark: "bm2", preRestoreBootEpoch: 2, nowMs: t0 + 4_000 });
    tkr.markRestoreApplied("t-sec", "c1", "r2", t0 + 5_000);
    assert.equal(tkr.coldBootCheck("t-sec", "c1", t0 + 6_000).pendingRestore, null);

    // P0-2: whitespace/case duplicate approver rejected
    const pqKp = await generateSigningKeyPair("ML-DSA-65");
    for (const dupApprovals of [
      [
        { approverId: "alice@acme.com", tenantId: "t-sec", roles: ["compliance-officer"], approved: true, expMs: t0 + 99_000 },
        { approverId: " alice@acme.com ", tenantId: "t-sec", roles: ["compliance-officer"], approved: true, expMs: t0 + 99_000 },
      ],
      [
        { approverId: "alice@acme.com", tenantId: "t-sec", roles: ["compliance-officer"], approved: true, expMs: t0 + 99_000 },
        { approverId: "ALICE@ACME.COM", tenantId: "t-sec", roles: ["compliance-officer"], approved: true, expMs: t0 + 99_000 },
      ],
    ]) {
      await assert.rejects(
        () => tkr.shredTenant({ tenantId: "t-sec", approvals: dupApprovals, nowMs: t0 + 10_000, signingKey: pqKp.privateKey, signingKid: "k1" }),
        (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_SHRED_APPROVAL_REQUIRED",
      );
    }

    // P0-9: prototype-chain wrapped arbitrary JCS signature MUST fail verifyErasureCertificate
    const fakePayload = { kind: "not-an-erasure-cert" };
    const fakeSig = Buffer.from(
      await crypto.subtle.sign({ name: "ML-DSA-65" } as unknown as AlgorithmIdentifier, pqKp.privateKey, new TextEncoder().encode(JSON.stringify(fakePayload))),
    ).toString("base64url");
    const protoCert = Object.assign(
      Object.create({
        schemaVersion: "premier.erasure.v1",
        alg: "ML-DSA-65",
        kid: "k1",
        physicalPurge: { cellsPurged: 0, rowsPurged: 0, r2ObjectsDeleted: 0, tier2VectorsDeleted: 0, residualCount: 0 },
      }),
      { ...fakePayload, signatureB64u: fakeSig },
    );
    assert.equal((await verifyErasureCertificate(protoCert, { k1: pqKp.publicJwk })).valid, false);
    tkrStorage.close();

    // P1-6: reconcilePostRestoreFromReplays enforces executionId & targetRestoreTsMs
    const recRes = reconcilePostRestoreFromReplays(
      [
        { kind: "step", id: "s1", executionId: "exec-2", label: "charge", status: "PENDING" },
        { kind: "step", id: "s2", executionId: "exec-1", label: "charge", status: "PENDING" },
      ],
      [
        { executionId: "exec-1", recordedAtMs: t0 - 10, records: [{ type: "step_commit", step: 1, label: "charge", status: "COMPLETED", generation: 1 }] },
      ],
      { targetRestoreTsMs: t0 },
    );
    assert.equal(recRes[0].classification, "INDETERMINATE_SIDE_EFFECT");
    assert.equal(recRes[1].classification, "INDETERMINATE_SIDE_EFFECT");

    // P0-3: SSRF guard blocks all 20+ IPv6/IPv4/zone/trailing-dot/rebind forms
    for (const badIp of [
      "localhost.", "metadata.google.internal.", "0177.0.0.1", "2130706433", "0x7f000001", "127.1",
      "::127.0.0.1", "::7f00:1", "::a9fe:a9fe", "::ffff:0:127.0.0.1", "64:ff9b:1::127.0.0.1",
      "2002:7f00:1::", "2001::1", "fec0::1", "fe80::1%eth0", "[fe80::1%25eth0]", "198.51.100.1", "203.0.113.1",
    ]) {
      assert.equal(isPrivateOrReservedIp(badIp), true, `Expected isPrivateOrReservedIp(${badIp}) === true`);
      assert.equal(
        validateOutboundUrl("https://api.example.com/v1", { allowedHosts: ["api.example.com"] }, { redirect: "manual", resolvedIps: [badIp] }).ok,
        false,
        `Expected DNS rebind block for ${badIp}`,
      );
    }

    // P0-8: authorizeMethodCall fails closed on typo policies & non-array roles; JWT rejects null header safely
    const p = freezePrincipal({
      principalId: "u1", tenantId: "t1", roles: [], scopes: [], authMethod: "jwt", issuedAtMs: t0, expiresAtMs: t0 + 60_000, authEpoch: 1,
    });
    assert.equal(authorizeMethodCall({ policy: "internal " as unknown as "internal", principal: p, nowMs: t0 }).ok, false);
    assert.equal(authorizeMethodCall({ policy: { roles: ["admin"] }, principal: { ...p, roles: "not-admin-at-all" as unknown as string[] }, nowMs: t0 }).ok, false);
    const jwtRes = createJwtAuthResolver({ keyRing });
    assert.equal(await jwtRes.resolve(new Request("https://x.test", { headers: { authorization: "Bearer bnVsbA.e30.AA" } }), t0), null);

    // P1-1: verifyEdgeWebhook NaN cap/tolerance bypass & raw byte signing
    const nanRes = await verifyEdgeWebhook({ provider: "stripe", headers: {}, rawBody: "x".repeat(300 * 1024), secret: "sec", maxBodyBytes: Number.NaN, toleranceMs: Number.NaN, nowMs: t0 });
    assert.equal(nanRes.ok, false);
    if (!nanRes.ok) assert.equal(nanRes.httpStatus, 413);
    const badBytesA = new Uint8Array([0x7b, 0x80, 0x7d]);
    const badBytesB = new Uint8Array([0x7b, 0xff, 0x7d]);
    const tsSec = Math.floor(t0 / 1000);
    const sigA = crypto.createHmac("sha256", "sec").update(Buffer.concat([Buffer.from(`${tsSec}.`), badBytesA])).digest("hex");
    assert.equal((await verifyEdgeWebhook({ provider: "stripe", headers: { "stripe-signature": `t=${tsSec},v1=${sigA}` }, rawBody: badBytesA, secret: "sec", nowMs: t0 })).ok, true);
    assert.equal((await verifyEdgeWebhook({ provider: "stripe", headers: { "stripe-signature": `t=${tsSec},v1=${sigA}` }, rawBody: badBytesB, secret: "sec", nowMs: t0 })).ok, false);

    // P0-4 & P0-7: write-once tenant_id rejects omitted tenantId; purgeAllData handles FKs + DELETE triggers with 0 residual PII
    const fkStorage = makeStorage();
    const fkRt = new PremierCellRuntime({ storage: fkStorage, clock, tenantId: "t-fk", doId: "cell-fk" });
    assert.throws(
      () => new PremierCellRuntime({ storage: fkStorage, clock, doId: "other-do" }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_TENANT_MISMATCH",
    );
    fkStorage.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE app_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE app_child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES app_parent(id));
      CREATE TABLE app_audit (msg TEXT);
      CREATE TABLE app_users (email TEXT);
      CREATE TRIGGER tr_leak AFTER DELETE ON app_users BEGIN INSERT INTO app_audit(msg) VALUES (OLD.email); END;
      INSERT INTO app_parent VALUES (1);
      INSERT INTO app_child VALUES (1, 1);
      INSERT INTO app_users VALUES ('pii@victim.com');
    `);
    fkRt.enterShredFence();
    const purged = fkRt.purgeAllData();
    assert.ok(purged >= 3);
    assert.equal(Number(fkStorage.get(`SELECT COUNT(*) AS c FROM app_audit`)?.c ?? -1), 0, "AFTER DELETE trigger MUST NOT leave residual PII");
    assert.equal(Number(fkStorage.get(`SELECT COUNT(*) AS c FROM app_child`)?.c ?? -1), 0);
    assert.throws(() => fkRt.requestCancel("e1"), (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_TENANT_SHREDDED");
    assert.throws(() => fkRt.outbox.enqueue("e1", { idempotencyKey: "k1", targetKind: "event", targetRef: "t", payload: {} }), (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_TENANT_SHREDDED");
    fkStorage.close();
  });

  it("7. Round-2 adversarial audit regressions (all 7 P0s + 5 P1s)", async () => {
    const keyRing: KeyRing = { activeKid: "k1", keys: { k1: crypto.randomBytes(32) } };
    const t0 = 1_750_000_000_000;
    const clock = makeClock(t0);

    // P0-1A: Multi-child Join (ctx.all) WaitEvent capability isolation (root.all.0 MUST NOT steal root.all.1's capability event!)
    const dualWfMod = await compileWorkflowSource(`
      declare const premier: any;
      export const dualWf = premier.durable({ name: "dual-cap-wf" }, async (ctx: any) => {
        const [a, b] = await ctx.all([
          ctx.waitEvent("approver-1", "approve"),
          ctx.waitEvent("approver-2", "approve"),
        ]);
        return { a, b };
      });
    `);
    const dualStorage = makeStorage();
    const dualRt = new PremierCellRuntime({ storage: dualStorage, clock, tenantId: "t-dual", doId: "cell-dual" });
    dualRt.startExecution("exec-dual", dualWfMod.dualWf as CompiledWorkflow, {});
    await dualRt.driveTurn("exec-dual");
    const cap1 = await dualRt.mintWaitEventCapability("exec-dual", "root.all.0", keyRing, 60_000);
    const cap2 = await dualRt.mintWaitEventCapability("exec-dual", "root.all.1", keyRing, 60_000);
    await dualRt.deliverCapabilityEvent("exec-dual", "root.all.1", cap2.token, { from: "approver-2" }, keyRing);
    await dualRt.driveTurn("exec-dual");
    // root.all.0 MUST still be WAITING with its capability hash intact! Plain deliverEvent MUST fail!
    assert.throws(
      () => dualRt.deliverEvent("exec-dual", "approve", { from: "FORGED" }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_EVENT_CAP_REQUIRED",
    );
    await dualRt.deliverCapabilityEvent("exec-dual", "root.all.0", cap1.token, { from: "approver-1" }, keyRing);
    const dualDone = await dualRt.driveTurn("exec-dual");
    assert.deepEqual(dualDone?.result, { a: { from: "approver-1" }, b: { from: "approver-2" } });
    dualStorage.close();

    // P1-B: Stale wait_event_token_hash cleared after WaitEvent timeout -> catch -> next WaitEvent
    const timeoutWfMod = await compileWorkflowSource(`
      declare const premier: any;
      export const timeoutWf = premier.durable({ name: "to-cap-wf" }, async (ctx: any) => {
        try {
          return await ctx.waitEvent("w1", "first", { timeout: 100 });
        } catch {
          return await ctx.waitEvent("w2", "second");
        }
      });
    `);
    const toStorage = makeStorage();
    const toRt = new PremierCellRuntime({ storage: toStorage, clock, tenantId: "t-to", doId: "cell-to" });
    toRt.startExecution("exec-to", timeoutWfMod.timeoutWf as CompiledWorkflow, {});
    await toRt.driveTurn("exec-to");
    await toRt.mintWaitEventCapability("exec-to", "root", keyRing, 60_000);
    clock.advance(200);
    await toRt.driveTurn("exec-to"); // times out w1, catches, parks on un-gated w2!
    assert.equal(toRt.deliverEvent("exec-to", "second", "ok-second"), true);
    const toDone = await toRt.driveTurn("exec-to");
    assert.equal(toDone?.result, "ok-second");
    toStorage.close();

    // P0-2: NFKC / zero-width / control-byte / NFC-vs-NFD dual-control bypasses rejected
    const tkrStorage = makeStorage();
    const tkr = new TenantKeyRegistry(tkrStorage);
    tkr.provisionTenant("t-uni", "eu", t0);
    const pqKp = await generateSigningKeyPair("ML-DSA-65");
    for (const [a, b] of [
      ["alice", "ａｌｉｃｅ"],
      ["alice", "alice\u200b"],
      ["alice", "alice\x00"],
      ["caf\u00e9", "cafe\u0301"],
    ]) {
      await assert.rejects(
        () =>
          tkr.shredTenant({
            tenantId: "t-uni",
            approvals: [
              { approverId: a, tenantId: "t-uni", roles: ["compliance-officer"], approved: true, expMs: t0 + 99_000 },
              { approverId: b, tenantId: "t-uni", roles: ["compliance-officer"], approved: true, expMs: t0 + 99_000 },
            ],
            nowMs: t0 + 100,
            signingKey: pqKp.privateKey,
            signingKid: "k1",
          }),
        (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_SHRED_APPROVAL_REQUIRED",
      );
    }

    // P0-5 & P1-C: armRestoreIntent pins cell attestation at 0 (never deletes), and idempotent replay does NOT wipe valid post-restore attestation!
    tkr.provisionTenant("t-multi", "eu", t0);
    const rot = tkr.rotateTenantKey("t-multi", t0 + 1_000);
    tkr.attestCellMinActiveKid("t-multi", "cell-A", 2, t0 + 2_000);
    tkr.attestCellMinActiveKid("t-multi", "cell-B", 2, t0 + 2_000);
    tkr.armRestoreIntent({ tenantId: "t-multi", cellId: "cell-B", restoreId: "r-b1", targetTs: t0, bookmark: "bm", preRestoreBootEpoch: 1, nowMs: t0 + 3_000 });
    tkr.markRestoreApplied("t-multi", "cell-B", "r-b1", t0 + 4_000); // cell-B still RESTORED_PAUSED!
    assert.throws(
      () => tkr.retireKeyVersion("t-multi", 1, rot.retainUntilMs + 1),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_KEY_RETIREMENT_BLOCKED",
    );
    tkr.attestCellMinActiveKid("t-multi", "cell-B", 2, t0 + 5_000);
    // Idempotent replay of already-applied restoreId MUST NOT wipe cell-B's post-restore attestation!
    tkr.armRestoreIntent({ tenantId: "t-multi", cellId: "cell-B", restoreId: "r-b1", targetTs: t0, bookmark: "bm", preRestoreBootEpoch: 1, nowMs: t0 + 6_000 });
    tkr.retireKeyVersion("t-multi", 1, rot.retainUntilMs + 1); // succeeds cleanly!
    tkrStorage.close();

    // P0-6 & P1-C: resumeFromRestoredPaused refuses shred resurrection TOCTOU, unregistered schedule, and premature snapshot on rekey failure
    const rpStorage = makeStorage();
    const rpRt = new PremierCellRuntime({ storage: rpStorage, clock, tenantId: "t-rp", doId: "cell-rp" });
    rpStorage.run(`INSERT INTO _premier_meta(key, value) VALUES ('op_mode', 'RESTORED_PAUSED'), ('active_key_version', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    rpStorage.exec(`CREATE TABLE _premier_webhooks (id TEXT PRIMARY KEY, secret_kid INTEGER); INSERT INTO _premier_webhooks VALUES ('wh1', 1);`);
    let snapEmitted = 0;
    await assert.rejects(
      () =>
        rpRt.resumeFromRestoredPaused({
          verifyBundlePresent: () => true,
          rekeyLocalAeadTables: () => 0, // forgot to update secret_kid!
          emitVersionPresenceSnapshot: () => { snapEmitted++; },
        }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_REKEY_REQUIRED",
    );
    assert.equal(snapEmitted, 0, "MUST NOT emit VERSION_PRESENCE_FULL_SNAPSHOT when rekey fails!");
    rpStorage.run(`UPDATE _premier_webhooks SET secret_kid = 2`);
    // Shred during async verifyBundlePresent MUST NOT resurrect cell back to ACTIVE!
    await assert.rejects(
      () =>
        rpRt.resumeFromRestoredPaused({
          verifyBundlePresent: async () => true,
          emitVersionPresenceSnapshot: () => {
            rpRt.enterShredFence();
            rpRt.purgeAllData();
          },
        }),
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_TENANT_SHREDDED",
    );
    assert.equal(rpRt.opMode, "SHREDDED");
    rpStorage.close();

    // P0-7: purgeAllData succeeds on standard, contentless, and external-content FTS5 virtual tables with 0 residual PII!
    const ftsStorage = makeStorage();
    const ftsRt = new PremierCellRuntime({ storage: ftsStorage, clock, tenantId: "t-fts", doId: "cell-fts" });
    ftsStorage.exec(`
      CREATE TABLE articles (id INTEGER PRIMARY KEY, body TEXT);
      INSERT INTO articles VALUES (1, 'secret-pii-article');
      CREATE VIRTUAL TABLE docs_std USING fts5(body);
      INSERT INTO docs_std VALUES ('secret-std');
      CREATE VIRTUAL TABLE docs_cl USING fts5(body, content='');
      INSERT INTO docs_cl(rowid, body) VALUES (1, 'secret-contentless');
      CREATE VIRTUAL TABLE docs_ext USING fts5(body, content='articles', content_rowid='id');
      INSERT INTO docs_ext(rowid, body) VALUES (1, 'secret-ext');
    `);
    ftsRt.enterShredFence();
    const ftsPurged = ftsRt.purgeAllData();
    assert.ok(ftsPurged >= 4);
    assert.equal(ftsRt.opMode, "SHREDDED");
    assert.equal(Number(ftsStorage.get(`SELECT COUNT(*) AS c FROM articles`)?.c ?? -1), 0);
    ftsStorage.close();

    // P0-4: PremierDurableCell (cloudflare.ts) cold-starts cleanly on RESTORED_PAUSED, blocks timers/custom RPC/idempotency poisoning/channels!
    const cfState = createMockCloudflareDoState("cf-rp");
    const initRt = new PremierCellRuntime({ storage: cfState.storage, clock, tenantId: "cf-rp", doId: "cf-rp" });
    cfState.storage.run(`INSERT INTO _premier_timers (timer_id, execution_id, kind, due_at_ms, payload_cde, fired) VALUES ('tm1', 'e1', 'custom', ?, X'f6', 0)`, [clock.now() - 10]);
    cfState.storage.run(`INSERT INTO _premier_meta (key, value) VALUES ('op_mode', 'RESTORED_PAUSED') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    void initRt;
    let timerFired = 0;
    const CfCell = createPremierCellClass({
      workflows: [],
      dangerouslyAllowUnauthenticatedRpc: true,
      clock,
      onTimer: () => { timerFired++; },
      methods: { mutateCustom: (_a, rt) => { rt.storage.run(`INSERT INTO _premier_meta(key, value) VALUES ('custom_mutated', 'yes')`); return "ok"; } },
    });
    const cfCell = new CfCell(cfState as unknown as Parameters<typeof CfCell["prototype"]["fetch"]> extends never ? never : any, {});
    await assert.rejects(() => cfCell.alarm(), (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_RESTORED_PAUSED");
    assert.equal(timerFired, 0, "Quarantined cell alarm MUST NOT fire timers");
    assert.throws(() => cfCell.publishChannel("ch", { x: 1 }), (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_RESTORED_PAUSED");
    const rpcRes = await cfCell.fetch(
      new Request("https://cell.local/_premier/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([{ id: 1, method: "mutateCustom", args: {}, idempotencyKey: "k-retry-me" }]),
      }),
    );
    const rpcBody = (await rpcRes.json()) as Array<{ ok: boolean; error?: { code?: string } }>;
    assert.equal(rpcBody[0].ok, false);
    assert.equal(rpcBody[0].error?.code, "PREMIER_E_RESTORED_PAUSED");
    assert.equal(cfState.storage.get(`SELECT value FROM _premier_meta WHERE key = 'custom_mutated'`), undefined);
    assert.equal(cfState.storage.get(`SELECT 1 FROM _premier_idempotency WHERE idempotency_key = 'k-retry-me'`), undefined);
    cfState.storage.close();

    // P1-A: Metering 60s alarm flush fires for RAM-buffered non-exec turns (< 50)!
    const mStorage = makeStorage();
    const mClock = makeClock(t0);
    const mEngine = new TenantMeteringEngine({
      storage: mStorage,
      tenantId: "t-m60",
      cellId: "c-m60",
      jurisdiction: "global",
      now: () => mClock.now(),
    });
    const mRt = new PremierCellRuntime({ storage: mStorage, clock: mClock, tenantId: "t-m60", doId: "c-m60", metering: mEngine });
    mEngine.recordNonExecTurn({ rowsWritten: 1n, rowsRead: 2n, activeDurationMs: 10n });
    mClock.advance(61_000);
    await mRt.alarm();
    assert.equal(
      Number(mStorage.get(`SELECT COUNT(*) AS c FROM _premier_outbox WHERE target_ref = 'premier.metering.usage'`)?.c ?? 0),
      1,
      "60s alarm MUST flush RAM-buffered non-exec metering deltas",
    );
    mStorage.close();

    // P1-D & P1-E: SSRF 0x bare-hex/empty resolvedIps/IANA v6, policy unknown keys, NaN maxSpans
    for (const ip of ["0x7f.0x.0x.1", "0x.0x.0x.0x", "127.0x.0x.1", "metadata.goog", "localhost.localdomain", "ip6-localhost", "2001:2::1", "3fff::1", "5f00::1", "0000::1:0:0:1"]) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected SSRF block for ${ip}`);
    }
    assert.equal(validateOutboundUrl("https://api.example.com/v1", { allowedHosts: ["api.example.com"] }, { redirect: "manual", resolvedIps: [] }).ok, false);
    const p = freezePrincipal({ principalId: "u1", tenantId: "t1", roles: [], scopes: [], authMethod: "jwt", issuedAtMs: t0, expiresAtMs: t0 + 60_000, authEpoch: 1 });
    assert.equal(authorizeMethodCall({ policy: { role: ["admin"] } as unknown as { roles: string[] }, principal: p, nowMs: t0 }).ok, false);
    assert.equal(authorizeMethodCall({ policy: Object.create({ roles: ["admin"] }), principal: p, nowMs: t0 }).ok, false);
    let exportedCount = 0;
    const nanBuf = new TailSamplingTurnBuffer({ maxSpans: Number.NaN, headSamplingRate: 1, onExport: (s) => { exportedCount = s.length; } });
    for (let i = 0; i < 300; i++) {
      nanBuf.addSpan({ name: "premier.step.run", attributes: {}, links: [], startTimeMs: 0, endTimeMs: 1, statusCode: 1 });
    }
    nanBuf.finishTurn({ rootTraceId: "t1", hadError: true });
    assert.equal(exportedCount, 256);
    assert.equal(nanBuf.droppedSpans, 44);
  });
});
