// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end verification of ADR-0007 (inline deflate, encrypted HKDF+AES-GCM R2 spillover, monotonic _premier_blob_refs dedup/GC),
// ADR-0015 (wired IsolateMemoryLeaseTable, runaway-spend circuit breakers, 1-phase idempotent fast path, deterministic sleep jitter),
// and ADR-0021 (fail-closed eu/fedramp jurisdictions, jurisdiction-pinned SealedRef, commitCompensations, compensateOnAmbiguousTimeout).
import test from "node:test";
import assert from "node:assert/strict";
import { FLAG_DEFLATE } from "../../../packages/cde/src/index.ts";
import {
  IsolateMemoryLeaseTable,
  PremierCellRuntime,
  createInMemoryBlobStore,
  createPremierCellClass,
  createPremierWorkerHandler,
  hydrateIfSpilled,
  resolveJurisdictionalBucket,
  sealRef,
  spillIfNeeded,
  verifySealedRef,
  type KeyRing,
  type PremierLifecycleEvent,
  type R2BucketLike,
  type SpilloverEncryptionContext,
} from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "../compiler/harness.ts";

const compileAndLoad = async (src: string) => {
  const { mod, envelope } = await compileSource(src.replace(/import\s+\{[^}]*\}\s+from\s+"@premierdev\/core";\s*/g, ""));
  assert.ok(mod, `compileSource failed: ${JSON.stringify(envelope.diagnostics)}`);
  return mod;
};

const codeIs = (c: string) => (e: unknown): boolean => (e as { code?: string } | null)?.code === c;

function makeEnc(overrides: Partial<SpilloverEncryptionContext> = {}): SpilloverEncryptionContext {
  const dek1 = new Uint8Array(32);
  dek1.fill(0x11);
  const dek2 = new Uint8Array(32);
  dek2.fill(0x22);
  return {
    cellId: "a".repeat(32),
    jurisdiction: "eu",
    bucketName: "PREMIER_BLOBS_EU",
    activeKid: 1,
    keys: { 1: dek1, 2: dek2 },
    ...overrides,
  };
}

function makeFakeR2(): R2BucketLike & { map: Map<string, Uint8Array>; lastPutOpts?: unknown } {
  const map = new Map<string, Uint8Array>();
  const bucket: R2BucketLike & { map: Map<string, Uint8Array>; lastPutOpts?: unknown } = {
    map,
    async put(key, value, options) {
      bucket.lastPutOpts = options;
      if (options?.onlyIf?.etagDoesNotMatch === "*" && map.has(key)) {
        throw new Error("PreconditionFailed");
      }
      map.set(key, value.slice());
    },
    async get(key) {
      const b = map.get(key);
      if (!b) return null;
      return {
        async arrayBuffer() {
          const ab = new ArrayBuffer(b.byteLength);
          new Uint8Array(ab).set(b);
          return ab;
        },
      };
    },
    async delete(key) {
      map.delete(key);
    },
  };
  return bucket;
}

test("ADR-0007: encrypted HKDF+AES-GCM R2 spillover, scope-before-GET, key-version-isolated dedup & monotonic DELETING GC", async () => {
  const mod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const BigState = premier.durable({ name: "big-state", jurisdiction: "eu" }, async (ctx, req: { payload: string }) => {
      const saved = await ctx.step("save", () => ({ data: req.payload, tag: "secret-marker-xyz" }));
      await ctx.sleep("pause", "1m");
      return { len: saved.data.length, tag: saved.tag };
    });
  `);

  const store = createInMemoryBlobStore();
  const encV1 = makeEnc({ activeKid: 1 });
  const rt = await createTestRuntime({
    blobStore: store,
    spilloverThresholdBytes: 200,
    spilloverEncryption: encV1,
    jurisdiction: "eu",
    pitrSafeMode: false,
  });

  // Pseudo-random incompressible-ish string so compressed size > 200 bytes and triggers R2 spillover.
  let seed = 42;
  let bigStr = "";
  for (let i = 0; i < 600; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bigStr += String.fromCharCode(33 + (seed % 90));
  }

  // Run execution 1 -> spills encrypted ciphertext under eu/<cellIdHex>/<uuidv7>.
  const h1 = await rt.start(mod.BigState, { payload: bigStr });
  assert.equal(h1.status()?.status, "RUNNING");
  assert.ok(store.size >= 1, "expected encrypted spillover object in R2");
  for (const key of store.keys()) {
    assert.ok(key.startsWith(`eu/${"a".repeat(32)}/`), `expected jurisdictional key prefix, got ${key}`);
    const rawCiphertext = (await store.get(key))!;
    assert.ok(!Buffer.from(rawCiphertext).includes("secret-marker-xyz"), "ciphertext must NOT expose plaintext");
  }

  // Run execution 2 with identical payload -> dedup hits ACTIVE _premier_blob_refs row (0 new R2 PUTs for the step result!).
  const putsBeforeExec2 = store.putCount;
  const h2 = await rt.start(mod.BigState, { payload: bigStr });
  assert.equal(h2.status()?.status, "RUNNING");
  const activeRefs = rt.storage.all(`SELECT blob_id, state, kid, workflow_ref_count FROM _premier_blob_refs WHERE state = 'ACTIVE'`);
  assert.ok(activeRefs.length >= 1);
  assert.ok(
    activeRefs.some((r) => Number(r.workflow_ref_count) >= 2),
    `expected intra-Cell dedup to share ACTIVE blob across executions, got ${JSON.stringify(activeRefs)}`,
  );
  // Fewer PUTs than if both executions uploaded fresh copies of both step+frame blobs.
  assert.ok(store.putCount - putsBeforeExec2 < putsBeforeExec2, "expected content_hmac dedup to skip duplicate R2 PUTs");

  // Cold eviction + wake: both executions hydrate and decrypt across eviction.
  await rt.simulateEviction();
  await rt.clock.advance("2m");
  assert.deepEqual(await h1.result(), { len: bigStr.length, tag: "secret-marker-xyz" });
  assert.deepEqual(await h2.result(), { len: bigStr.length, tag: "secret-marker-xyz" });

  // Key rotation (kid 1 -> kid 2): identical payload MUST NOT dedup onto DECRYPT_ONLY kid 1!
  const encV2 = makeEnc({ activeKid: 2 });
  const rtV2 = new PremierCellRuntime({
    storage: rt.storage,
    clock: rt.clock,
    blobStore: store,
    spilloverThresholdBytes: 200,
    spilloverEncryption: encV2,
    jurisdiction: "eu",
  });
  rtV2.register(mod.BigState);
  rtV2.startExecution("exec-kid2", mod.BigState, { payload: bigStr });
  await rtV2.driveTurn("exec-kid2");
  const kid2Rows = rt.storage.all(`SELECT blob_id, kid, state FROM _premier_blob_refs WHERE kid = 2 AND state = 'ACTIVE'`);
  assert.ok(kid2Rows.length >= 1, "expected fresh kid=2 ACTIVE blob during rotation");

  // Complete exec-kid2, prune all terminal executions -> blobs transition monotonically to DELETING (never revived!) and P2 alarm reaps them after 60s.
  await rt.clock.advance("2m");
  await rtV2.alarm();
  assert.equal(rtV2.getExecutionState("exec-kid2")?.status, "COMPLETED");

  rtV2.pruneTerminalExecutions(rt.clock.now() + 1);
  const deletingRows = rt.storage.all(`SELECT blob_id, r2_key, state, gc_after FROM _premier_blob_refs WHERE state = 'DELETING'`);
  assert.ok(deletingRows.length >= 1, "expected released blobs to transition to terminal DELETING state");
  // Physical R2 blobs are still present before gc_after (60s floor).
  assert.ok(store.size >= 1, "R2 blobs must remain until gc_after elapses");

  // A new identical write while old blobs are DELETING MUST allocate a fresh UUIDv7 (never revive DELETING!).
  const oldDeletingIds = new Set(deletingRows.map((r) => String(r.blob_id)));
  rtV2.startExecution("exec-after-delete", mod.BigState, { payload: bigStr });
  await rtV2.driveTurn("exec-after-delete");
  const activeAfter = rt.storage.all(`SELECT blob_id FROM _premier_blob_refs WHERE state = 'ACTIVE'`);
  assert.ok(activeAfter.length >= 1);
  for (const r of activeAfter) assert.ok(!oldDeletingIds.has(String(r.blob_id)), "DELETING blob must NEVER be revived");

  // Advance past 60s gc_after -> P2 alarm reaps the old DELETING blobs from R2 while keeping the new ACTIVE ones intact!
  await rt.clock.advance("2m");
  await rtV2.alarm();
  for (const r of deletingRows) {
    assert.equal(await store.get(String(r.r2_key)), null, `expected expired DELETING blob ${r.r2_key} to be deleted from R2`);
  }
  assert.equal(rtV2.getExecutionState("exec-after-delete")?.status, "COMPLETED");
});

test("ADR-0007: encrypted spillover enforces scope check BEFORE R2 GET and fails closed on tampered ciphertext", async () => {
  const store = createInMemoryBlobStore();
  let getCalls = 0;
  const spyStore = {
    put: store.put,
    delete: store.delete,
    get: async (k: string) => {
      getCalls++;
      return store.get(k);
    },
  };
  const encEu = makeEnc({ jurisdiction: "eu", bucketName: "PREMIER_BLOBS_EU" });
  const payload = new Uint8Array([0x50, 0x43, 0x01, 0x00, 0x79, 0x04, 0x00, ...new Uint8Array(1024).fill(0x41)]);
  const ptr = await spillIfNeeded(payload, spyStore, {
    executionId: "e1",
    thresholdBytes: 10,
    compress: true,
    encryption: encEu,
  });

  // Wrong jurisdiction/bucket -> PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION BEFORE calling store.get()!
  const encFed = makeEnc({ jurisdiction: "fedramp", bucketName: "PREMIER_BLOBS_FEDRAMP" });
  getCalls = 0;
  await assert.rejects(() => hydrateIfSpilled(ptr, spyStore, 1024 * 1024, undefined, encFed), codeIs("PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION"));
  assert.equal(getCalls, 0, "scope violation must reject BEFORE issuing R2 GET");

  // Tamper ciphertext -> PREMIER_E_CDE_DECRYPT_FAILED!
  const k = store.keys()[0]!;
  const orig = (await store.get(k))!;
  orig[orig.length - 1] ^= 0xff;
  await store.put(k, orig);
  await assert.rejects(() => hydrateIfSpilled(ptr, spyStore, 1024 * 1024, undefined, encEu), codeIs("PREMIER_E_CDE_DECRYPT_FAILED"));
});

test("ADR-0007: inline deflate-raw compresses >4 KiB checkpoints inside SQLite without a blobStore", async () => {
  const mod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Chat = premier.durable({ name: "chat-inline-deflate" }, async (ctx) => {
      const history = await ctx.step("build", () => Array.from({ length: 150 }, (_, i) => ({ role: "user", i, content: "durable execution rocks ".repeat(6) })));
      await ctx.sleep("wait", "1m");
      return history.length;
    });
  `);

  const rt = await createTestRuntime({ compressCheckpoints: true });
  const h = await rt.start(mod.Chat, {});
  const row = rt.storage.get(`SELECT slots_cde FROM _premier_fibers WHERE execution_id = ?`, [h.executionId]);
  const bytes = new Uint8Array(row!.slots_cde as ArrayLike<number>);
  assert.equal(bytes[3] & FLAG_DEFLATE, FLAG_DEFLATE, "expected inline deflate-raw flag on >4 KiB SQLite checkpoint");
  await rt.simulateEviction();
  await rt.clock.advance("2m");
  assert.equal(await h.result(), 150);
});

test("ADR-0015/0021: IsolateMemoryLeaseTable stacks same-epoch leases, evicts stale epochs, and defers alarm turns cleanly", async () => {
  const leases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 8_000, maxIsolateBytes: 10_000, ttlMs: 30_000 });
  const ep1 = Symbol("ep1");
  const ep2 = Symbol("ep2");

  // Concurrent operations in the SAME instanceEpoch stack (sum) instead of evicting each other.
  const relA = leases.acquireLease("do-1", ep1, 4_500, 1000);
  const relB = leases.acquireLease("do-1", ep1, 3_000, 1000);
  assert.ok(relA && relB);
  assert.equal(leases.doBytes("do-1"), 7_500);
  // Third op pushes over 8_000 DO cap -> refused.
  assert.equal(leases.acquireLease("do-1", ep1, 1_000, 1000), null);
  // One-shot idempotent release.
  relA!();
  relA!();
  assert.equal(leases.doBytes("do-1"), 3_000);

  // Genuine DO reconstruction (new instanceEpoch ep2) evicts stale ep1 leases automatically.
  const relC = leases.acquireLease("do-1", ep2, 6_000, 1500);
  assert.ok(relC);
  assert.equal(leases.doBytes("do-1"), 6_000);
  relC!();

  // Now test real runtime deferral when another co-located DO holds almost the whole 10_000 B isolate budget.
  const mod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Echo = premier.durable({ name: "mem-echo" }, async (ctx, req: { pad: string }) => {
      await ctx.sleep("nap", "1s");
      return req.pad.length;
    });
  `);
  const rt = await createTestRuntime({ doId: "do-victim", memoryLeaseTable: leases });
  const h = await rt.start(mod.Echo, { pad: "x".repeat(1200) });
  // Two co-located DOs grab 9_500 of the 10_000 isolate budget (each within 8_000 per-DO cap), leaving only 500 B.
  const hog1 = leases.acquireLease("do-hog-1", Symbol("hog1"), 5_000, rt.clock.now());
  const hog2 = leases.acquireLease("do-hog-2", Symbol("hog2"), 4_500, rt.clock.now());
  assert.ok(hog1 && hog2);

  // Advance clock past the 1s sleep -> alarm runs, hits PREMIER_E_MEMORY_BUDGET_EXCEEDED, defers with retry_at_ms jitter, and records 0 drive_failures!
  await rt.clock.advance("1s");
  const mid = rt.storage.get(`SELECT status, drive_failures, retry_at_ms FROM _premier_executions WHERE execution_id = ?`, [h.executionId]);
  assert.equal(mid?.status, "RUNNING");
  assert.equal(Number(mid?.drive_failures), 0, "memory deferral must NOT count as a fatal drive_failure strike");
  assert.ok(mid?.retry_at_ms != null && Number(mid.retry_at_ms) >= rt.clock.now() + 250, "expected 250-1000ms jittered deferral");

  // Once the co-located DOs release their memory leases, the deferred alarm completes cleanly!
  hog1();
  hog2();
  await rt.clock.advance("2s");
  assert.equal(await h.result(), 1200);
});

test("ADR-0015: runaway-spend circuit breakers (maxSteps, spin-loop, duration, spill, alarm spin) fail safely and emit dead_letter", async () => {
  const events: PremierLifecycleEvent[] = [];

  // 1. maxConsecutiveSameLabel spin-loop breaker
  const spinMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Spin = premier.durable({ name: "spin" }, async (ctx) => {
      let n = 0;
      for (let i = 0; i < 10; i++) {
        n += await ctx.step("same-label", () => 1);
      }
      return n;
    });
  `);
  const rtSpin = await createTestRuntime({ maxConsecutiveSameLabel: 3, onLifecycleEvent: (e) => events.push(e) });
  const hSpin = await rtSpin.start(spinMod.Spin, {});
  assert.equal(hSpin.status()?.status, "FAILED");
  assert.equal(hSpin.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_SPIN_LOOP");
  assert.ok(events.some((e) => e.type === "dead_letter" && e.reason === "circuit_breaker_spin_loop"));

  // 2. maxExecutionSteps breaker
  const stepsMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Many = premier.durable({ name: "many" }, async (ctx) => {
      const a = await ctx.step("s1", () => 1);
      const b = await ctx.step("s2", () => 2);
      const c = await ctx.step("s3", () => 3);
      return a + b + c;
    });
  `);
  const rtSteps = await createTestRuntime({ maxExecutionSteps: 2, onLifecycleEvent: (e) => events.push(e) });
  const hSteps = await rtSteps.start(stepsMod.Many, {});
  assert.equal(hSteps.status()?.status, "FAILED");
  assert.equal(hSteps.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_MAX_STEPS");

  // 3. maxExecutionDurationMs breaker
  const durMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Slow = premier.durable({ name: "slow" }, async (ctx) => {
      await ctx.sleep("wait", "2h");
      return "done";
    });
  `);
  const rtDur = await createTestRuntime({ maxExecutionDurationMs: 3_600_000, onLifecycleEvent: (e) => events.push(e) });
  const hDur = await rtDur.start(durMod.Slow, {});
  await rtDur.clock.advance("3h");
  assert.equal(hDur.status()?.status, "FAILED");
  assert.equal(hDur.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_DURATION");

  // 4. maxSpilledBytesPerExecution breaker
  const spillMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Spiller = premier.durable({ name: "spiller" }, async (ctx) => {
      const a = await ctx.step("b1", () => "a".repeat(2000));
      const b = await ctx.step("b2", () => "b".repeat(2000));
      return a.length + b.length;
    });
  `);
  const rtSpill = await createTestRuntime({
    blobStore: createInMemoryBlobStore(),
    spilloverThresholdBytes: 500,
    maxSpilledBytesPerExecution: 1500,
  });
  const hSpill = await rtSpill.start(spillMod.Spiller, {});
  assert.equal(hSpill.status()?.status, "FAILED");
  assert.equal(hSpill.status()?.error?.code, "PREMIER_E_CIRCUIT_BREAKER_SPILL");

  // 5. alarmSpinLimit breaker
  const rtAlarm = await createTestRuntime({ alarmSpinLimit: 3, onLifecycleEvent: (e) => events.push(e) });
  for (let i = 0; i < 4; i++) await rtAlarm.runtime.alarm();
  assert.ok(events.some((e) => e.type === "dead_letter" && e.reason === "alarm_spin_loop"));
});

test("ADR-0015 & ADR-0021: 1-phase idempotent step, deterministic sleep jitterPct, commitCompensations & compensateOnAmbiguousTimeout", async () => {
  const compensated: Array<{ arg: unknown; resultUnavailable?: true }> = [];
  const mod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Features = premier.durable({ name: "features" }, async (ctx, req: { mode: string }) => {
      if (req.mode === "idempotent-jitter") {
        const v = await ctx.step("read-only", { idempotent: true, run: () => 42 });
        await ctx.sleep("jittered", "10s", { jitterPct: 0.2 });
        return v;
      }
      if (req.mode === "commit-can") {
        ctx.onRollback("cleanup", () => {});
        if ((req as { gen?: number }).gen === 2) return "gen2-ok";
        await ctx.continueAsNew({ mode: "commit-can", gen: 2 }, { commitCompensations: true });
      }
      if (req.mode === "ambiguous-timeout") {
        await ctx.step("charge", {
          run: () => {
            const err = new Error("upstream socket timeout") as Error & { code?: string };
            err.code = "ETIMEDOUT";
            throw err;
          },
          compensate: (res, c) => { (globalThis as Record<string, unknown[]>).__ambigLog.push({ arg: res, resultUnavailable: c.resultUnavailable }); },
          compensateOnAmbiguousTimeout: true,
        });
      }
      if (req.mode === "deterministic-fail") {
        await ctx.step("validate", {
          run: () => { throw new Error("invalid card number"); },
          compensate: (res, c) => { (globalThis as Record<string, unknown[]>).__ambigLog.push({ arg: res, resultUnavailable: c.resultUnavailable }); },
          compensateOnAmbiguousTimeout: true,
        });
      }
      return null;
    });
  `);

  (globalThis as Record<string, unknown>).__ambigLog = compensated;
  try {
    const rt = await createTestRuntime();
    // 1-phase idempotent + deterministic sleep jitterPct
    const h1 = await rt.start(mod.Features, { mode: "idempotent-jitter" });
    const wakeAt = h1.status()!.wakeAtMs!;
    const delta = wakeAt - rt.clock.now();
    assert.ok(delta >= 8_000 && delta <= 12_000, `expected jittered 10s sleep in [8000, 12000]ms, got ${delta}`);
    await rt.clock.advance("15s");
    assert.equal(await h1.result(), 42);

    // continueAsNew({ commitCompensations: true }) succeeds with pending compensations
    const h2 = await rt.start(mod.Features, { mode: "commit-can" });
    assert.equal(await h2.result(), "gen2-ok");

    // compensateOnAmbiguousTimeout triggers compensation on ETIMEDOUT with resultUnavailable: true...
    const h3 = await rt.start(mod.Features, { mode: "ambiguous-timeout" });
    assert.equal(h3.status()?.status, "FAILED");
    assert.equal(compensated.length, 1);
    assert.equal(compensated[0]!.arg, undefined);
    assert.equal(compensated[0]!.resultUnavailable, true);

    // ...and does NOT spuriously compensate on a deterministic non-timeout error.
    const h4 = await rt.start(mod.Features, { mode: "deterministic-fail" });
    assert.equal(h4.status()?.status, "FAILED");
    assert.equal(compensated.length, 1, "deterministic failure must not trigger compensateOnAmbiguousTimeout");
  } finally {
    delete (globalThis as Record<string, unknown>).__ambigLog;
  }
});

test("ADR-0021: fail-closed jurisdictions across runtime, R2 bucket resolution, Worker router, and SealedRef", async () => {
  const euMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const EuJob = premier.durable({ name: "eu-job", jurisdiction: "eu" }, async (ctx) => {
      const big = await ctx.step("make-big", () => "x".repeat(2000));
      return big.length;
    });
  `);

  // 1. Starting an EU workflow on a global cell fails closed with PREMIER_E_JURISDICTION_MISMATCH.
  const globalRt = await createTestRuntime({ jurisdiction: "global" });
  assert.throws(() => globalRt.runtime.startExecution("bad-jur", euMod.EuJob, {}), codeIs("PREMIER_E_JURISDICTION_MISMATCH"));

  // 2. resolveJurisdictionalBucket NEVER falls back to global PREMIER_BLOBS!
  const globalBucket = makeFakeR2();
  const euBucket = makeFakeR2();
  assert.throws(() => resolveJurisdictionalBucket({ PREMIER_BLOBS: globalBucket }, "eu"), codeIs("PREMIER_E_JURISDICTION_BUCKET_MISSING"));
  assert.throws(() => resolveJurisdictionalBucket({ PREMIER_BLOBS: globalBucket }, "fedramp"), codeIs("PREMIER_E_JURISDICTION_BUCKET_MISSING"));
  assert.throws(() => resolveJurisdictionalBucket({ PREMIER_BLOBS: globalBucket }, "mars"), codeIs("PREMIER_E_CDE_UNKNOWN_JURISDICTION"));
  assert.equal(resolveJurisdictionalBucket({ PREMIER_BLOBS_EU: euBucket }, "eu").bucketName, "PREMIER_BLOBS_EU");

  // 3. createPremierCellClass in EU without PREMIER_BLOBS_EU fails closed on spillover (never uses PREMIER_BLOBS!).
  const EuCell = createPremierCellClass({
    workflows: [euMod.EuJob],
    jurisdiction: "eu",
    spilloverThresholdBytes: 500,
    dangerouslyAllowUnauthenticatedRpc: true,
  });
  const missingEnvCell = new EuCell(
    { storage: (await createTestRuntime()).storage, id: { name: "tenant-eu-1", jurisdiction: "eu", toString: () => "tenant-eu-1" }, blockConcurrencyWhile: async (f) => f() },
    { PREMIER_BLOBS: globalBucket }, // global bucket present, EU bucket MISSING!
  );
  missingEnvCell.runtime.startExecution("spill-fail", euMod.EuJob, {});
  await assert.rejects(() => missingEnvCell.runtime.driveTurn("spill-fail"), codeIs("PREMIER_E_JURISDICTION_BUCKET_MISSING"));
  assert.equal(globalBucket.map.size, 0, "global PREMIER_BLOBS must remain completely untouched");

  // 4. createPremierWorkerHandler routes jurisdiction via ns.jurisdiction("eu") and rejects unknown jurisdictions.
  const routedJurisdictions: string[] = [];
  const handler = createPremierWorkerHandler({
    cellBindingName: "CELL",
    dangerouslyAllowUnauthenticatedRpc: true,
    resolveJurisdiction: (req) => req.headers.get("x-jur") as "eu" | "fedramp" | "global" | undefined,
  });
  const fakeNs = {
    idFromName: (n: string) => ({ n }),
    get: () => ({ fetch: async () => new Response("global-ok") }),
    jurisdiction: (j: string) => {
      routedJurisdictions.push(j);
      return {
        idFromName: (n: string) => ({ n, j }),
        get: () => ({ fetch: async () => new Response(`routed:${j}`) }),
      };
    },
  };
  const euRes = await handler.fetch(
    new Request("https://example.test/_premier/rpc", { method: "POST", headers: { "content-type": "application/json", "x-jur": "eu" }, body: "[]" }),
    { CELL: fakeNs },
  );
  assert.equal(await euRes.text(), "routed:eu");
  assert.deepEqual(routedJurisdictions, ["eu"]);

  const badRes = await handler.fetch(
    new Request("https://example.test/_premier/rpc", { method: "POST", headers: { "content-type": "application/json", "x-jur": "jupiter" }, body: "[]" }),
    { CELL: fakeNs },
  );
  assert.equal(badRes.status, 400);

  // 5. Jurisdiction-pinned SealedRef cannot cross jurisdictions!
  const keyRing: KeyRing = { activeKid: "k1", keys: { k1: "super-secret-signing-key-32-bytes!" } };
  const euAad = { tenantId: "t1", workflowId: "w1", executionId: "e1", stepSeq: 1, purpose: "approval", jurisdiction: "eu" as const };
  const ref = await sealRef({ ok: true }, { keyRing, aad: euAad, expiresAtMs: 1_900_000_000_000 });
  assert.deepEqual(await verifySealedRef(ref, { keyRing, expectedAad: euAad, nowMs: 1_800_000_000_000 }), { ok: true });
  await assert.rejects(
    () => verifySealedRef(ref, { keyRing, expectedAad: { ...euAad, jurisdiction: "fedramp" }, nowMs: 1_800_000_000_000 }),
    /PREMIER_E_SEALED_REF_TAMPERED/,
  );
  await assert.rejects(
    () => verifySealedRef(ref, { keyRing, expectedAad: { tenantId: "t1", workflowId: "w1", executionId: "e1", stepSeq: 1, purpose: "approval" }, nowMs: 1_800_000_000_000 }),
    /PREMIER_E_SEALED_REF_TAMPERED/,
  );
});

test("Adversarial regressions: P0 #1 large compressed return, P0 #2 cyclic pending_comp spill, P1 #3..#11 hard paths", async () => {
  // P0 #1: Workflow returning >10 KiB compressible payload with compressCheckpoints: true
  const bigRetMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const BigReturn = premier.durable({ name: "big-return" }, async (ctx) => {
      await ctx.step("prep", () => 1);
      return { text: "compressed-return-payload-".repeat(500) };
    });
  `);
  const rtComp = await createTestRuntime({ compressCheckpoints: true });
  const hRet = await rtComp.start(bigRetMod.BigReturn, {});
  assert.equal(hRet.status()?.status, "COMPLETED");
  assert.equal((hRet.status()?.result as { text: string }).text.length, "compressed-return-payload-".repeat(500).length);
  assert.equal(((await rtComp.runtime.getExecutionStateAsync(hRet.executionId))?.result as { text: string }).text.length, 13000);

  // P0 #2: Encrypted spill pointer with FLAG_CYCLES (50 43 01 06 -> base64 UEMBBg) in pending_comp survives GC!
  const cycCompMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const CyclicFin = premier.durable({ name: "cyclic-fin", jurisdiction: "eu" }, async (ctx, req: { pad: string }) => {
      try {
        const obj: Record<string, unknown> = { pad: req.pad, tag: "cyclic-ok" };
        obj.self = obj;
        return obj;
      } finally {
        await ctx.sleep("fin-nap", "2m");
      }
    });
  `);
  let s = 99;
  let randPad = "";
  for (let i = 0; i < 600; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    randPad += String.fromCharCode(33 + (s % 90));
  }
  const cycStore = createInMemoryBlobStore();
  const rtCyc = await createTestRuntime({
    blobStore: cycStore,
    spilloverThresholdBytes: 200,
    spilloverEncryption: makeEnc({ activeKid: 1 }),
    jurisdiction: "eu",
  });
  const hCyc = await rtCyc.start(cycCompMod.CyclicFin, { pad: randPad });
  const fibRow = rtCyc.storage.get(`SELECT slots_cde FROM _premier_fibers WHERE execution_id = ?`, [hCyc.executionId]);
  const slotsHex = Buffer.from(fibRow!.slots_cde as ArrayLike<number>).subarray(0, 4).toString("hex");
  assert.equal(slotsHex, "50430106", `expected cyclic spill pointer header 50430106, got ${slotsHex}`);
  // Also test pending_comp carrying a cyclic spill pointer (`cde:UEMBBg...`) directly!
  const pendingCompWf = {
    $kind: "premier.compiled" as const,
    name: "cyclic-pending-comp",
    bundleHash: "cyclic-pending-comp-v1",
    config: { jurisdiction: "eu" as const },
    inputSlot: "pad",
    exTable: [],
    meta: {},
    step(frame: { $pc: number; $comp?: { t: number; v?: unknown } | null; s: Record<string, unknown> }, ctx: { sleep(l: string, d: string): unknown }) {
      if (frame.$pc === 0) {
        const cyc: Record<string, unknown> = { pad: frame.s.pad, fromComp: true };
        cyc.self = cyc;
        frame.$comp = { t: 1, v: cyc };
        frame.$pc = 1;
        return { kind: "SUSPEND" as const, op: ctx.sleep("park", "2m") };
      }
      return { kind: "END_FINALLY" as const };
    },
  };
  const hPending = await rtCyc.start(pendingCompWf as never, randPad);
  const pRow = rtCyc.storage.get(`SELECT pending_comp FROM _premier_fibers WHERE execution_id = ?`, [hPending.executionId]);
  assert.ok(String(pRow?.pending_comp).startsWith("cde:UEMBB"), `expected cyclic pending_comp pointer UEMBB*, got ${String(pRow?.pending_comp).slice(0, 14)}`);
  // Run alarm at +90s (past 60s GC floor) before the 2m sleep expires: BOTH cyclic blobs MUST stay ACTIVE!
  await rtCyc.clock.advance("90s");
  await rtCyc.runtime.alarm();
  await rtCyc.clock.advance("1m");
  const cycRes = (await hCyc.result()) as Record<string, unknown>;
  assert.equal(cycRes.tag, "cyclic-ok");
  assert.equal(cycRes.self, cycRes);
  const pRes = (await hPending.result()) as Record<string, unknown>;
  assert.equal(pRes.fromComp, true);
  assert.equal(pRes.self, pRes);

  // P1 #3: Default runtime runs a 30-iteration sleep loop cleanly, AND retry backoff doesn't trip maxConsecutiveSameLabel!
  const loopMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Loop30 = premier.durable({ name: "loop-30" }, async (ctx) => {
      let c = 0;
      for (let i = 0; i < 30; i++) {
        await ctx.sleep("tick", "1s");
        c++;
      }
      return c;
    });
  `);
  const rtLoop = await createTestRuntime();
  const hLoop = await rtLoop.start(loopMod.Loop30, {});
  await rtLoop.clock.advance("40s");
  assert.equal(await hLoop.result(), 30);

  let retryTries = 0;
  (globalThis as Record<string, unknown>).__retryHook = () => {
    retryTries++;
    if (retryTries < 4) throw new Error("transient");
    return "ok-after-4";
  };
  try {
    const retryMod = await compileAndLoad(`
      import { premier } from "@premierdev/core";
      export const RetryStep = premier.durable({ name: "retry-step" }, async (ctx) => {
        return await ctx.step("flaky", {
          retry: { maxAttempts: 5, backoffMs: 100 },
          run: () => (globalThis as Record<string, () => string>).__retryHook(),
        });
      });
    `);
    const rtRetry = await createTestRuntime({ maxConsecutiveSameLabel: 2 });
    const hRetry = await rtRetry.start(retryMod.RetryStep, {});
    await rtRetry.clock.advance("2s");
    assert.equal(await hRetry.result(), "ok-after-4");
  } finally {
    delete (globalThis as Record<string, unknown>).__retryHook;
  }

  // P1 #4: Eternal actor using continueAsNew survives past 30d maxExecutionDurationMs because generation_started_at_ms resets!
  const eternalMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const Eternal = premier.durable({ name: "eternal" }, async (ctx, req: { round: number }) => {
      await ctx.sleep("cadence", "20d");
      if (req.round >= 3) return "survived-60d";
      await ctx.continueAsNew({ round: req.round + 1 });
    });
  `);
  const rtEternal = await createTestRuntime({ maxExecutionDurationMs: 30 * 86_400_000 });
  const hEt = await rtEternal.start(eternalMod.Eternal, { round: 1 });
  await rtEternal.clock.advance("65d");
  assert.equal(await hEt.result(), "survived-60d");

  // P1 #5: Concurrent identical encrypted spills do NOT crash on UNIQUE(content_hmac, kid) and clean up duplicate!
  const concMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const ConcSpill = premier.durable({ name: "conc-spill", jurisdiction: "eu" }, async (ctx, req: { pad: string }) => {
      const [a, b] = await ctx.all([
        ctx.step("s1", () => ({ v: req.pad })),
        ctx.step("s2", () => ({ v: req.pad })),
      ]);
      return a.v.length + b.v.length;
    });
  `);
  const concStore = createInMemoryBlobStore();
  // Inject a microtask delay on put() so both concurrent ctx.all branches miss claimActiveByHmac and race into promoteActive!
  const delayedStore = {
    put: async (k: string, b: Uint8Array, m?: { sha256?: string; byteLength: number; ifNoneMatch?: boolean }) => {
      await new Promise((r) => setTimeout(r, 15));
      return concStore.put(k, b, m);
    },
    get: concStore.get,
    delete: concStore.delete,
  };
  const rtConc = await createTestRuntime({
    blobStore: delayedStore,
    spilloverThresholdBytes: 200,
    spilloverEncryption: makeEnc({ activeKid: 1 }),
    jurisdiction: "eu",
  });
  const hConc = await rtConc.start(concMod.ConcSpill, { pad: randPad });
  assert.equal(await hConc.result(), randPad.length * 2);
  // P2 alarm reaps the duplicate DELETING upload cleanly.
  await rtConc.clock.advance("2m");
  await rtConc.runtime.alarm();
  assert.equal(rtConc.storage.all(`SELECT * FROM _premier_blob_refs WHERE state = 'DELETING'`).length, 0);

  // P1 #7: Crash between promoteActive and commit leaves orphan ACTIVE row -> P2 self-heals to DELETING and deletes from R2!
  const orphanKey = `eu/${"a".repeat(32)}/01999999-9999-7999-8999-999999999999`;
  await concStore.put(orphanKey, new Uint8Array([1, 2, 3, 4]));
  rtConc.storage.run(
    `INSERT INTO _premier_blob_refs (blob_id, r2_key, content_hmac, content_sha256, iv_blob, byte_length, compressed_bytes, workflow_ref_count, state, kid)
     VALUES ('01999999-9999-7999-8999-999999999999', ?, ?, ?, ?, 4, 4, 1, 'ACTIVE', 1)`,
    [orphanKey, new Uint8Array(32).fill(7), new Uint8Array(32).fill(8), new Uint8Array(12).fill(9)],
  );
  await rtConc.runtime.alarm(); // transitions orphan ACTIVE -> DELETING (gc_after = now + 60s)
  assert.equal(rtConc.storage.get(`SELECT state FROM _premier_blob_refs WHERE r2_key = ?`, [orphanKey])?.state, "DELETING");
  await rtConc.clock.advance("2m");
  await rtConc.runtime.alarm(); // deletes from R2 and removes row
  assert.equal(await concStore.get(orphanKey), null);

  // P1 #8: Oversized frame (> maxPerDoBytes) fails cleanly with PREMIER_E_MEMORY_LIMIT_EXCEEDED (no infinite livelock!)
  const tinyLeases = new IsolateMemoryLeaseTable({ maxPerDoBytes: 500, maxIsolateBytes: 1_000 });
  const rtTinyMem = await createTestRuntime({ memoryLeaseTable: tinyLeases });
  const hTiny = await rtTinyMem.start(eternalMod.Eternal, { round: 1, huge: "x".repeat(400) });
  assert.equal(hTiny.status()?.status, "FAILED");
  assert.equal(hTiny.status()?.error?.code, "PREMIER_E_MEMORY_LIMIT_EXCEEDED");

  // P1 #11 & P2: Explicit global r2Bucket on EU cell throws PREMIER_E_JURISDICTION_BUCKET_MISMATCH; resume jurisdiction check blocks!
  const globalR2 = makeFakeR2();
  const BadEuCell = createPremierCellClass({
    workflows: [cycCompMod.CyclicFin],
    jurisdiction: "eu",
    r2Bucket: globalR2,
    dangerouslyAllowUnauthenticatedRpc: true,
  });
  const badStorage = (await createTestRuntime()).storage;
  assert.throws(
    () =>
      new BadEuCell(
        { storage: badStorage, id: { name: "eu-x", jurisdiction: "eu", toString: () => "eu-x" }, blockConcurrencyWhile: async (f) => f() },
        { PREMIER_BLOBS: globalR2 },
      ).runtime,
    codeIs("PREMIER_E_JURISDICTION_BUCKET_MISMATCH"),
  );

  // Resuming an EU execution on a global runtime blocks fail-closed with PREMIER_E_JURISDICTION_MISMATCH!
  const rtEuExec = await createTestRuntime({ jurisdiction: "eu" });
  rtEuExec.runtime.startExecution("eu-only", cycCompMod.CyclicFin, { pad: "hi" });
  const rtWrongJur = new PremierCellRuntime({ storage: rtEuExec.storage, clock: rtEuExec.clock, jurisdiction: "global" });
  rtWrongJur.register(cycCompMod.CyclicFin);
  const blockedState = await rtWrongJur.driveTurn("eu-only");
  assert.equal(blockedState?.status, "BLOCKED");
  assert.equal(blockedState?.error?.code, "PREMIER_E_JURISDICTION_MISMATCH");

  // P1-A: Write-side cap refuses committing a spilled value larger than maxPerDoBytes / 2 (cannot write unreadable checkpoints).
  const writeCapMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const BigWrite = premier.durable({ name: "big-write" }, async (ctx) => {
      return await ctx.step("make", () => "z".repeat(4000));
    });
  `);
  const rtWriteCap = await createTestRuntime({
    blobStore: createInMemoryBlobStore(),
    spilloverThresholdBytes: 500,
    memoryLeaseTable: new IsolateMemoryLeaseTable({ maxPerDoBytes: 4000, maxIsolateBytes: 8000 }), // 2000 B raw cap
  });
  const hWriteCap = await rtWriteCap.start(writeCapMod.BigWrite, {});
  assert.equal(hWriteCap.status()?.status, "FAILED");
  assert.equal(hWriteCap.status()?.error?.code, "PREMIER_E_CDE_MAX_BYTES_EXCEEDED");

  // P1-C: Spill breaker inside try/finally unwinds cleanly into finally without re-tripping inside #unwind!
  const spillTryMod = await compileAndLoad(`
    import { premier } from "@premierdev/core";
    export const SpillTry = premier.durable({ name: "spill-try" }, async (ctx) => {
      try {
        const a = await ctx.step("a", () => "a".repeat(1200));
        const b = await ctx.step("b", () => "b".repeat(1200));
        return a + b;
      } catch (e) {
        return { caught: (e as { code?: string }).code ?? "err" };
      }
    });
  `);
  const rtSpillTry = await createTestRuntime({
    blobStore: createInMemoryBlobStore(),
    spilloverThresholdBytes: 500,
    maxSpilledBytesPerExecution: 1500,
  });
  const hSpillTry = await rtSpillTry.start(spillTryMod.SpillTry, {});
  assert.deepEqual(await hSpillTry.result(), { caught: "PREMIER_E_CIRCUIT_BREAKER_SPILL" });
});

