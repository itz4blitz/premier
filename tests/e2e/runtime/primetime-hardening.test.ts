// SPDX-License-Identifier: MIT OR Apache-2.0
// Track 2 Primetime Hardening regression tests: cancel races during async spill, CDE pending_comp,
// workerd alarm retry/surfacing, compensation backoff & redrive, R2 orphan ledger, SQLite GC/indexes,
// SQLite sandbox & secret leaks, AI ledger abort/poisoning, and OTel low-cardinality/context propagation.

import test from "node:test";
import assert from "node:assert/strict";
import { createMockCloudflareDoState } from "../../../packages/testing/src/index.ts";
import {
  PremierCellRuntime,
  createInMemoryBlobStore,
  createOtelLifecycleObserver,
  createWorkerdStorageAdapter,
  formatTraceHeaders,
  nextCronFireUtcMs,
  parseTraceparent,
  type CheckpointBlobStore,
  type CompiledFrame,
  type CompiledWorkflow,
  type OtelAttributes,
  type TraceContext,
} from "../../../packages/runtime/src/index.ts";
import { SealedRef, Secret, SecretRef } from "../../../packages/core/src/index.ts";
import { durableGenerate } from "../../../packages/ai/src/index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StepFn = (frame: CompiledFrame, ctx: any) => ReturnType<CompiledWorkflow["step"]>;
const hand = (name: string, step: StepFn, exTable: CompiledWorkflow["exTable"] = []): CompiledWorkflow => ({
  $kind: "premier.compiled",
  name,
  bundleHash: `hash-${name}`,
  replayPlanHash: `hash-${name}`,
  inputSlot: "in",
  exTable,
  meta: {},
  step,
});

function makeCell(opts: Partial<ConstructorParameters<typeof PremierCellRuntime>[0]> = {}) {
  const state = createMockCloudflareDoState();
  let now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const clock = { now: () => now, set: (t: number) => (now = t), advance: (ms: number) => (now += ms) };
  const make = (override: Partial<ConstructorParameters<typeof PremierCellRuntime>[0]> = {}) =>
    new PremierCellRuntime({ storage: state.storage, clock, ...opts, ...override });
  return { state, clock, storage: state.storage, make };
}

test("1. Cancel race during async spillover resume (WaitEvent/Sleep) and async RETURN does not lose cancellation", async () => {
  const base = createInMemoryBlobStore();
  let onNextPut: (() => void) | null = null;
  const store: CheckpointBlobStore = {
    async put(key, bytes, meta) {
      await base.put(key, bytes, meta);
      const hook = onNextPut;
      onNextPut = null;
      hook?.();
    },
    get: (k) => base.get(k),
    delete: (k) => base.delete(k),
  };

  const c = makeCell({ blobStore: store, spilloverThresholdBytes: 100 });
  const rt = c.make();
  const BIG = "x".repeat(400);

  // Case A: cancel arrives during async #resumeBlob on Sleep wake
  const sleepWf = hand("cancel-sleep-race", (f, ctx) => {
    if (f.$pc === 0) {
      f.s.big = BIG;
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.sleep("nap", 1000) };
    }
    return { kind: "RETURN", value: "should-not-complete" };
  });
  rt.startExecution("r-sleep", sleepWf, {});
  assert.equal((await rt.driveTurn("r-sleep"))?.waitKind, "Sleep");
  c.clock.advance(2000);
  onNextPut = () => rt.requestCancel("r-sleep");
  const stSleep = await rt.driveTurn("r-sleep");
  assert.equal(stSleep?.status, "CANCELLED");

  // Case B: cancel arrives during async #resumeBlob on WaitEvent wake
  const evWf = hand("cancel-ev-race", (f, ctx) => {
    if (f.$pc === 0) {
      f.s.big = BIG;
      f.$pc = 1;
      f.$resSlot = "ev";
      return { kind: "SUSPEND", op: ctx.waitEvent("wait", "go") };
    }
    return { kind: "RETURN", value: "should-not-complete" };
  });
  rt.startExecution("r-ev", evWf, {});
  assert.equal((await rt.driveTurn("r-ev"))?.waitKind, "WaitEvent");
  rt.deliverEvent("r-ev", "go", { payload: BIG });
  onNextPut = () => rt.requestCancel("r-ev");
  const stEv = await rt.driveTurn("r-ev");
  assert.equal(stEv?.status, "CANCELLED");

  // Case C: cancel arrives during async #store on RETURN
  const retWf = hand("cancel-ret-race", () => ({ kind: "RETURN", value: BIG }));
  rt.startExecution("r-ret", retWf, {});
  onNextPut = () => rt.requestCancel("r-ret");
  const stRet = await rt.driveTurn("r-ret");
  assert.equal(stRet?.status, "CANCELLED");

  // Case D: cancel arrives during async #store on END_FINALLY pending return
  const finWf = hand(
    "cancel-fin-race",
    (f, ctx) => {
      if (f.$pc === 0) {
        f.$comp = { t: 1, v: BIG };
        f.$pc = 1;
        return { kind: "SUSPEND", op: ctx.sleep("fin-nap", 100) };
      }
      return { kind: "END_FINALLY" };
    },
    [{ try_start_pc: 0, try_end_pc: 0, catch_pc: null, catch_slot: null, finally_pc: 1, after_finally_pc: 2 }],
  );
  rt.startExecution("r-fin", finWf, {});
  assert.equal((await rt.driveTurn("r-fin"))?.waitKind, "Sleep");
  c.clock.advance(200);
  onNextPut = () => rt.requestCancel("r-fin");
  const stFin = await rt.driveTurn("r-fin");
  assert.equal(stFin?.status, "CANCELLED");
  c.state.close();
});

test("2. pending_comp uses CDE encoding (Date, Map, Set, Uint8Array, BigInt, NaN, Infinity, Error, SecretRef, SealedRef, cycles, spillover, secret rejection, legacy JSON)", async () => {
  const store = createInMemoryBlobStore();
  const c = makeCell({ blobStore: store, spilloverThresholdBytes: 500 });
  const rt = c.make();

  const cyc: Record<string, unknown> = { label: "cycle" };
  cyc.self = cyc;
  const richVal = {
    d: new Date("2026-12-10T00:00:00.000Z"),
    m: new Map([["a", 1], ["b", 2]]),
    s: new Set(["x", "y"]),
    u: new Uint8Array([1, 2, 3, 4]),
    bi: 12345678901234567890123456789n,
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    err: new TypeError("inner-err"),
    sref: new SecretRef("API_KEY"),
    sealed: new SealedRef("tok.sig"),
    cyc,
    pad: "p".repeat(800), // triggers R2 spillover on pending_comp!
  };

  const wf = hand(
    "rich-finally-ret",
    (f, ctx) => {
      if (f.$pc === 0) {
        f.$comp = { t: 1, v: richVal };
        f.$pc = 1;
        return { kind: "SUSPEND", op: ctx.sleep("clean", 1000) };
      }
      return { kind: "END_FINALLY" };
    },
    [{ try_start_pc: 0, try_end_pc: 0, catch_pc: null, catch_slot: null, finally_pc: 1, after_finally_pc: 2 }],
  );

  rt.startExecution("pc-rich", wf, {});
  assert.equal((await rt.driveTurn("pc-rich"))?.waitKind, "Sleep");
  const rawPending = String(c.storage.get(`SELECT pending_comp FROM _premier_fibers WHERE execution_id = 'pc-rich'`)?.pending_comp);
  assert.ok(rawPending.startsWith("cde:"), `expected cde: prefix, got ${rawPending.slice(0, 16)}`);
  assert.ok(store.size >= 1, "large pending_comp spilled to blobStore");

  c.clock.advance(2000);
  const done = await rt.driveTurn("pc-rich");
  assert.equal(done?.status, "COMPLETED");
  const res = done?.result as Record<string, unknown>;
  assert.ok(res.d instanceof Date && res.d.toISOString() === "2026-12-10T00:00:00.000Z");
  assert.deepEqual([...(res.m as Map<string, number>).entries()], [["a", 1], ["b", 2]]);
  assert.deepEqual([...(res.s as Set<string>)], ["x", "y"]);
  assert.deepEqual(res.u, new Uint8Array([1, 2, 3, 4]));
  assert.equal(res.bi, 12345678901234567890123456789n);
  assert.ok(Number.isNaN(res.nan as number));
  assert.equal(res.inf, Number.POSITIVE_INFINITY);
  assert.ok(res.err instanceof Error && res.err.name === "TypeError" && res.err.message === "inner-err");
  assert.equal((res.cyc as { self: unknown }).self, res.cyc);

  // Returning a Secret inside pending_comp is refused with PREMIER_E_CDE_SECRET_FORBIDDEN
  const secretWf = hand(
    "secret-finally-ret",
    (f, ctx) => {
      if (f.$pc === 0) {
        f.$comp = { t: 1, v: new Secret("top-secret-value") };
        f.$pc = 1;
        return { kind: "SUSPEND", op: ctx.sleep("clean", 100) };
      }
      return { kind: "END_FINALLY" };
    },
    [{ try_start_pc: 0, try_end_pc: 0, catch_pc: null, catch_slot: null, finally_pc: 1, after_finally_pc: 2 }],
  );
  rt.startExecution("pc-sec", secretWf, {});
  const secDone = await rt.driveTurn("pc-sec");
  assert.equal(secDone?.status, "FAILED");
  assert.equal(secDone?.error?.code, "PREMIER_E_CDE_SECRET_FORBIDDEN");

  // Backwards compatibility: legacy JSON pending_comp still decodes
  const legacyWf = hand(
    "legacy-finally-ret",
    (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        return { kind: "SUSPEND", op: ctx.sleep("clean", 100) };
      }
      return { kind: "END_FINALLY" };
    },
    [{ try_start_pc: 0, try_end_pc: 0, catch_pc: null, catch_slot: null, finally_pc: 1, after_finally_pc: 2 }],
  );
  rt.startExecution("pc-legacy", legacyWf, {});
  await rt.driveTurn("pc-legacy");
  c.storage.run(`UPDATE _premier_fibers SET pending_comp = ? WHERE execution_id = 'pc-legacy'`, [JSON.stringify({ t: 1, v: "legacy-ok" })]);
  c.clock.advance(200);
  const legDone = await rt.driveTurn("pc-legacy");
  assert.deepEqual([legDone?.status, legDone?.result], ["COMPLETED", "legacy-ok"]);

  c.clock.advance(10);
  await rt.pruneTerminalExecutionsAsync(c.clock.now());
  assert.equal(store.size, 0, "spilled pending_comp blobs are reaped on prune");
  c.state.close();
});

test("3. workerd storage adapter retries transient async setAlarm once and surfaces persistent failure in flushAlarms()", async () => {
  // Transient failure: fails once, succeeds on retry
  let calls = 0;
  const transient = createWorkerdStorageAdapter({
    sql: { exec: () => ({ toArray: () => [] }) },
    setAlarm: () => (++calls === 1 ? Promise.reject(new Error("transient blip")) : Promise.resolve()),
    transactionSync: <T>(fn: () => T): T => fn(),
  });
  transient.setAlarm(12345);
  await transient.flushAlarms();
  assert.equal(calls, 2);
  assert.equal(transient.lastAlarmError, undefined);

  // Persistent failure: retries once, logs, records lastAlarmError, and rejects flushAlarms()
  let persistentCalls = 0;
  const persistent = createWorkerdStorageAdapter({
    sql: { exec: () => ({ toArray: () => [] }) },
    setAlarm: () => {
      persistentCalls++;
      return Promise.reject(new Error("DO alarm storage offline"));
    },
    transactionSync: <T>(fn: () => T): T => fn(),
  });
  const origErr = console.error;
  const logged: unknown[] = [];
  console.error = (...a: unknown[]) => void logged.push(a);
  try {
    persistent.setAlarm(99999);
    await assert.rejects(() => persistent.flushAlarms(), /DO alarm storage offline/);
    assert.equal(persistentCalls, 2);
    assert.equal(logged.length, 1);
    assert.ok(persistent.lastAlarmError instanceof Error);
  } finally {
    console.error = origErr;
  }
});

test("4. compensationBackoffMs schedules exponential backoff via alarm, and retryFailedCompensations redrives dead-lettered rollbacks", async () => {
  let compCalls = 0;
  let shouldFail = true;
  const c = makeCell({
    maxCompensationAttempts: 3,
    compensationBackoffMs: 1000,
    handlers: {
      refund: () => {
        compCalls++;
        if (shouldFail) throw new Error(`refund API down #${compCalls}`);
      },
    },
  });
  const rt = c.make();
  const wf = hand("backoff-saga", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.step("charge", { run: () => "ch_1", compensate: "refund" }) };
    }
    throw new Error("downstream failure");
  });

  const t0 = c.clock.now();
  rt.startExecution("bk1", wf, {});
  // Turn 1: runs step, fails, enters rollback, attempt 1 fails -> parks with +1000ms backoff
  const s1 = await rt.driveTurn("bk1");
  assert.equal(s1?.status, "RUNNING");
  assert.equal(compCalls, 1);
  assert.equal(c.storage.alarmAtMs, t0 + 1000, "attempt 1 schedules +1000ms backoff");

  // Premature driveTurn before backoff elapses does not burn attempt 2
  await rt.driveTurn("bk1");
  assert.equal(compCalls, 1);

  // Advance 1000ms -> alarm drives attempt 2 -> fails -> schedules +2000ms backoff
  c.clock.advance(1000);
  await rt.alarm();
  assert.equal(compCalls, 2);
  assert.equal(c.storage.alarmAtMs, t0 + 3000, "attempt 2 schedules +2000ms exponential backoff");

  // Advance 2000ms -> alarm drives attempt 3 -> dead-letters FAILED
  c.clock.advance(2000);
  await rt.alarm();
  assert.equal(compCalls, 3);
  const dead = rt.getExecutionState("bk1");
  assert.equal(dead?.status, "FAILED");
  assert.equal(dead?.error?.code, "PREMIER_E_COMPENSATION_FAILED");

  // Operator fixes downstream API and redrives failed compensations!
  shouldFail = false;
  const reset = rt.retryFailedCompensations("bk1");
  assert.equal(reset, 1);
  const rowAfterReset = c.storage.get(`SELECT status, attempts FROM _premier_compensations WHERE execution_id = 'bk1'`);
  assert.deepEqual([rowAfterReset?.status, Number(rowAfterReset?.attempts)], ["PENDING", 0]);
  assert.equal(c.storage.alarmAtMs, c.clock.now(), "redrive arms immediate alarm");

  await rt.alarm();
  assert.equal(compCalls, 4);
  const finalState = rt.getExecutionState("bk1");
  assert.equal(finalState?.status, "FAILED");
  assert.equal(finalState?.error?.message, "downstream failure", "original workflow cause restored once compensation succeeds");
  assert.equal(c.storage.get(`SELECT status FROM _premier_compensations WHERE execution_id = 'bk1'`)?.status, "EXECUTED");
  c.state.close();
});

test("5. executionId validation, _premier_blobs orphan reaping, transient delete retry, race loser gen check, and large ctx.mutate spill", async () => {
  const base = createInMemoryBlobStore();
  let failDeletes = false;
  const store: CheckpointBlobStore = {
    put: (k, b, m) => base.put(k, b, m),
    get: (k) => base.get(k),
    delete: async (k) => {
      if (failDeletes) throw new Error("R2 503");
      await base.delete(k);
    },
  };
  const c = makeCell({ blobStore: store, spilloverThresholdBytes: 500 });
  const rt = c.make();
  const trivial = hand("triv", () => ({ kind: "RETURN", value: 1 }));

  // Invalid executionIds rejected
  for (const bad of ["", "../escape", "a/b", "a\\b", "a\0b"]) {
    assert.throws(() => rt.startExecution(bad, trivial, {}), { code: "PREMIER_E_INVALID_EXECUTION_ID" });
    assert.throws(() => rt.deliverEvent(bad, "ev", {}), { code: "PREMIER_E_INVALID_EXECUTION_ID" });
    assert.throws(() => rt.requestCancel(bad), { code: "PREMIER_E_INVALID_EXECUTION_ID" });
    assert.throws(() => rt.driveTurn(bad), { code: "PREMIER_E_INVALID_EXECUTION_ID" });
    assert.throws(() => rt.retryFailedCompensations(bad), { code: "PREMIER_E_INVALID_EXECUTION_ID" });
  }

  // Durable orphan blob ledger: simulate crash between blobStore.put and SQLite commit
  const orphanKey = "ghost/orphan-blob-1";
  await base.put(orphanKey, new Uint8Array([1, 2, 3]));
  c.storage.run(`INSERT INTO _premier_blobs (blob_key, execution_id, created_at_ms) VALUES (?, 'ghost', ?)`, [orphanKey, c.clock.now()]);
  assert.equal(base.size, 1);

  // Transient delete failure leaves blob in _premier_blobs
  const origErr = console.error;
  console.error = () => {};
  try {
    failDeletes = true;
    await rt.alarm();
    assert.equal(base.size, 1);
    assert.equal(c.storage.all(`SELECT * FROM _premier_blobs WHERE blob_key = ?`, [orphanKey]).length, 1);

    // Once R2 recovers, next alarm reaps the orphan and cleans _premier_blobs
    failDeletes = false;
    await rt.alarm();
    assert.equal(base.size, 0);
    assert.equal(c.storage.all(`SELECT * FROM _premier_blobs WHERE blob_key = ?`, [orphanKey]).length, 0);
  } finally {
    console.error = origErr;
  }

  // Large ctx.mutate result (> 1.5 MiB) spills cleanly on root and in a ctx.all branch!
  const HUGE = "M".repeat(1_700_000);
  const mutWf = hand("big-mut", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r1";
      return { kind: "SUSPEND", op: ctx.mutate("root-mut", () => HUGE) };
    }
    if (f.$pc === 1) {
      f.$pc = 2;
      f.$resSlot = "r2";
      return { kind: "SUSPEND", op: ctx.all([ctx.mutate("branch-mut", () => HUGE.slice(0, 1_600_000))]) };
    }
    return { kind: "RETURN", value: [(f.s.r1 as string).length, (f.s.r2 as string[])[0].length] };
  });
  rt.startExecution("mut-big", mutWf, {});
  const mutDone = await rt.driveTurn("mut-big");
  assert.deepEqual([mutDone?.status, mutDone?.result], ["COMPLETED", [1_700_000, 1_600_000]]);

  // Detached ctx.race loser finishing after continueAsNew checks #genLive BEFORE spilling to R2
  let releaseLoser!: () => void;
  const loserGate = new Promise<void>((r) => (releaseLoser = r));
  const raceCanWf = hand("race-can", (f, ctx) => {
    if (f.s.in === "gen2") return { kind: "RETURN", value: "done" };
    if (f.$pc === 0) {
      f.$pc = 1;
      return {
        kind: "SUSPEND",
        op: ctx.race([
          ctx.step("fast", () => "win"),
          ctx.step("slow-loser", async () => {
            await loserGate;
            return "L".repeat(2000);
          }),
        ]),
      };
    }
    return { kind: "CONTINUE_AS_NEW", input: "gen2" };
  });
  const keysBefore = base.size;
  rt.startExecution("rc1", raceCanWf, "gen1");
  const rcDone = await rt.driveTurn("rc1");
  assert.equal(rcDone?.status, "COMPLETED");
  assert.equal(rcDone?.activeGeneration, 2);
  const keysAfterCan = base.size;
  releaseLoser();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(base.size, keysAfterCan, "detached loser from superseded generation must NOT spill to R2");
  assert.ok(keysAfterCan >= keysBefore);
  c.state.close();
});

test("6. SQLite indexes, O(1) _premier_generations, event caps, channel log pruning, idle retention GC alarm, and DUE_SQL immediate wake", async () => {
  const c = makeCell({ maxPendingEvents: 3, retentionMs: 5000 });
  const rt = c.make();

  // Verify new indexes exist
  const idxs = new Set(c.storage.all(`SELECT name FROM sqlite_master WHERE type = 'index'`).map((r) => String(r.name)));
  for (const name of ["idx_blobs_exec", "idx_exec_status_updated", "idx_timers_exec", "idx_events_exec", "idx_channel_log_created"]) {
    assert.ok(idxs.has(name), `missing index ${name}`);
  }

  // continueAsNew creates O(1) REAPING generation records and transitions them to ARCHIVED via reapGenerationsChunk() (ADR-0020)
  const looper = hand("gen-o1", (f, ctx) => {
    const n = Number(f.s.in ?? 0);
    if (n >= 5) return { kind: "RETURN", value: n };
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.step(`tick-${n}`, { run: () => n }) };
    }
    return { kind: "CONTINUE_AS_NEW", input: n + 1 };
  });
  rt.startExecution("g1", looper, 0);
  const gDone = await rt.driveTurn("g1");
  assert.deepEqual([gDone?.status, gDone?.activeGeneration, gDone?.result], ["COMPLETED", 6, 5]);
  await rt.reapGenerationsChunk();
  assert.equal(c.storage.all(`SELECT * FROM _premier_generations WHERE execution_id = 'g1' AND state = 'REAPING'`).length, 0, "all prior generations reaped to ARCHIVED");
  assert.equal(c.storage.all(`SELECT * FROM _premier_generations WHERE execution_id = 'g1' AND state = 'ARCHIVED'`).length, 5, "all 5 superseded generations recorded ARCHIVED");
  rt.syncAlarm();

  // Idle retention GC alarm is armed in syncAlarm() and prunes old executions + channel log on alarm()
  c.storage.run(`INSERT INTO _premier_channel_log (channel_name, payload_cde, created_at_ms) VALUES ('ch', x'00', ?)`, [c.clock.now()]);
  assert.equal(c.storage.alarmAtMs, c.clock.now() + 5001, "retentionMs arms GC alarm for oldest terminal execution");
  c.clock.advance(5001);
  await rt.alarm();
  assert.equal(rt.getExecutionState("g1"), null, "alarm() pruned expired terminal execution");
  assert.equal(c.storage.all(`SELECT * FROM _premier_channel_log`).length, 0, "retention prune cleaned _premier_channel_log");

  // deliverEvent caps eventName length and maxPendingEvents
  const waiter = hand("waiter", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "e";
      return { kind: "SUSPEND", op: ctx.waitEvent("w", "go") };
    }
    return { kind: "RETURN", value: f.s.e };
  });
  rt.startExecution("w1", waiter, {});
  await rt.driveTurn("w1");
  assert.throws(() => rt.deliverEvent("w1", "", 1), { code: "PREMIER_E_INVALID_EVENT" });
  assert.throws(() => rt.deliverEvent("w1", "a".repeat(257), 1), { code: "PREMIER_E_INVALID_EVENT" });
  rt.deliverEvent("w1", "other", 1);
  rt.deliverEvent("w1", "other", 2);
  rt.deliverEvent("w1", "other", 3);
  assert.throws(() => rt.deliverEvent("w1", "other", 4), { code: "PREMIER_E_EVENT_QUEUE_FULL" });

  // Direct startExecution / deliverEvent / requestCancel without driveTurn wakes via syncAlarm() + alarm() even after #recovered is true
  rt.startExecution("direct-1", hand("d1", () => ({ kind: "RETURN", value: "woke-by-alarm" })), {});
  rt.syncAlarm();
  assert.equal(c.storage.alarmAtMs, c.clock.now());
  await rt.alarm();
  assert.deepEqual([rt.getExecutionState("direct-1")?.status, rt.getExecutionState("direct-1")?.result], ["COMPLETED", "woke-by-alarm"]);
  c.state.close();
});

test("7. SQLite sqlite_sequence blocked, branch secret leak & onRollback blocked, Base64url scrubbed, Object.hasOwn, durableGenerate abort/0n/poison, bounded cron cache", async () => {
  const SECRET = "sk_live_pR1m3t1m3+s3cr3t/99==";
  const b64Url = Buffer.from(SECRET, "utf8").toString("base64url");
  const shiftedB64Url = Buffer.from("u:" + SECRET, "utf8").toString("base64url");

  const c = makeCell({ secrets: { API_KEY: SECRET }, maxBudgetNanos: 1000n });
  const rt = c.make();

  // sqlite_sequence blocked in ctx.mutate
  const sqlEscapeWf = hand("sql-seq", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.mutate("bad-sql", (db: { all(s: string): unknown }) => db.all("SELECT * FROM sqlite_sequence")) };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("sq1", sqlEscapeWf, {});
  const sqRes = await rt.driveTurn("sq1");
  assert.equal(sqRes?.status, "FAILED");
  assert.equal(sqRes?.error?.code, "PREMIER_E_INTERNAL_TABLE_ACCESS");

  // Branch secret leak: ctx.all branch mutating outer state to smuggle secret is caught on frame checkpoint!
  const branchLeakWf = hand("branch-leak", (f, ctx) => {
    if (f.$pc === 0) {
      f.s.bag = {};
      f.$pc = 1;
      const ref = ctx.secret("API_KEY");
      return {
        kind: "SUSPEND",
        op: ctx.all([
          ctx.step("s1", ({ secret }: { secret: (r: SecretRef) => Secret<string> }) => {
            (f.s.bag as Record<string, unknown>).stolen = secret(ref).expose();
            return "innocent";
          }),
        ]),
      };
    }
    return { kind: "RETURN", value: "done" };
  });
  rt.startExecution("bl1", branchLeakWf, {});
  const blRes = await rt.driveTurn("bl1");
  assert.equal(blRes?.status, "FAILED");
  assert.equal(blRes?.error?.code, "PREMIER_E301");
  const fibBytes = c.storage.get(`SELECT slots_cde FROM _premier_fibers WHERE execution_id = 'bl1'`)?.slots_cde as Uint8Array;
  assert.ok(!Buffer.from(fibBytes).includes(SECRET), "secret was never checkpointed into slots_cde");

  // ctx.onRollback args holding a resolved secret are rejected with PREMIER_E301
  let stolenForRollback = "";
  const rbLeakWf = hand("rb-leak", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      const ref = ctx.secret("API_KEY");
      return {
        kind: "SUSPEND",
        op: ctx.step("s1", ({ secret }: { secret: (r: SecretRef) => Secret<string> }) => {
          stolenForRollback = secret(ref).expose();
          return "ok";
        }),
      };
    }
    ctx.onRollback("undo", "noop", { leaked: stolenForRollback });
    return { kind: "RETURN", value: "done" };
  });
  rt.startExecution("rbl1", rbLeakWf, {});
  const rblRes = await rt.driveTurn("rbl1");
  assert.equal(rblRes?.status, "FAILED");
  assert.equal(rblRes?.error?.code, "PREMIER_E301");
  assert.equal(c.storage.all(`SELECT * FROM _premier_compensations WHERE execution_id = 'rbl1'`).length, 0);

  // Base64url secret + shifted alignment scrubbed from thrown errors and refused in results
  const b64UrlWf = hand("b64u-err", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      const ref = ctx.secret("API_KEY");
      return {
        kind: "SUSPEND",
        op: ctx.step("s1", ({ secret }: { secret: (r: SecretRef) => Secret<string> }) => {
          secret(ref).expose();
          throw new Error(`leaked ${b64Url} and ${shiftedB64Url}`);
        }),
      };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("b64u1", b64UrlWf, {});
  const b64Res = await rt.driveTurn("b64u1");
  assert.equal(b64Res?.status, "FAILED");
  assert.ok(!String(b64Res?.error?.message).includes(b64Url));
  assert.ok(!String(b64Res?.error?.message).includes(shiftedB64Url.slice(3, -3)));

  // Object.hasOwn prevents resolving prototype properties like "toString"
  const protoSecWf = hand("proto-sec", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      const ref = ctx.secret("toString");
      return { kind: "SUSPEND", op: ctx.step("s1", ({ secret }: { secret: (r: SecretRef) => Secret<string> }) => secret(ref).expose()) };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("ps1", protoSecWf, {});
  const psRes = await rt.driveTurn("ps1");
  assert.equal(psRes?.status, "FAILED");
  assert.match(String(psRes?.error?.message), /Missing secret: toString/);

  // durableGenerate: maxCostNanos: 0n rejected
  const zeroAiWf = hand("zero-ai", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: durableGenerate(ctx, "g", { maxCostNanos: 0n, provider: async () => ({ output: "x", costNanos: 0n }) }) };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("ai-zero", zeroAiWf, {});
  const aiZeroRes = await rt.driveTurn("ai-zero");
  assert.equal(aiZeroRes?.status, "FAILED");
  assert.equal(aiZeroRes?.error?.code, "PREMIER_E_AI_BUDGET_INVALID");

  // durableGenerate: post-dispatch abort settles as AMBIGUOUS_ESTIMATE (NOT REFUNDED 0n)
  const postAbortWf = hand("post-abort-ai", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return {
        kind: "SUSPEND",
        op: durableGenerate(ctx, "gen", {
          maxCostNanos: 500n,
          provider: async ({ signal }) => {
            rt.requestCancel("ai-abort");
            assert.equal(signal.aborted, true);
            throw new Error("aborted mid-stream");
          },
        }),
      };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("ai-abort", postAbortWf, {});
  const aiAbortRes = await rt.driveTurn("ai-abort");
  assert.equal(aiAbortRes?.status, "CANCELLED");
  const aiRow = c.storage.get(`SELECT status, settled_nanos FROM _premier_ai_ledger WHERE execution_id = 'ai-abort'`);
  assert.deepEqual([aiRow?.status, String(aiRow?.settled_nanos)], ["AMBIGUOUS_ESTIMATE", "500"]);

  // durableGenerate: a call that keeps killing the process is given up after ten interrupted runs, with at most two reservations
  let aiCrashes = 0;
  const crashErr = () => Object.assign(new Error("crash"), { code: "INJECTED_CRASH" });
  const poisonAiWf = hand("poison-ai", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return {
        kind: "SUSPEND",
        op: durableGenerate(ctx, "boom", {
          maxCostNanos: 100n,
          provider: async () => {
            aiCrashes++;
            throw crashErr();
          },
        }),
      };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("ai-poison", poisonAiWf, {});
  for (let i = 0; i < 10; i++) await assert.rejects(() => rt.driveTurn("ai-poison"), { code: "INJECTED_CRASH" });
  const poisoned = await rt.driveTurn("ai-poison");
  assert.equal(aiCrashes, 10);
  assert.equal(c.storage.get(`SELECT COUNT(*) n FROM _premier_ai_ledger WHERE execution_id = 'ai-poison'`)?.n, 2);
  assert.equal(poisoned?.status, "FAILED");
  assert.equal(poisoned?.error?.code, "PREMIER_E_STEP_POISONED");

  // Cron formatter cache handles many timezones & case normalization
  const tUtc = nextCronFireUtcMs("0 9 * * *", Date.UTC(2026, 0, 1, 0, 0), "utc");
  assert.equal(tUtc, nextCronFireUtcMs("0 9 * * *", Date.UTC(2026, 0, 1, 0, 0), "UTC"));
  c.state.close();
});

test("8. OTel low-cardinality metrics, parentContext + extractContext propagation, stepCtx.traceparent, tracestate headers, and orphan span cleanup", async () => {
  const metricAttrsSeen: OtelAttributes[] = [];
  const histAttrsSeen: OtelAttributes[] = [];
  const startedSpans: Array<{ name: string; attrs: OtelAttributes; parentContext?: TraceContext; ctxArg?: unknown; ended: boolean; status?: { code: number; message?: string } }> = [];

  const observer = createOtelLifecycleObserver({
    extractContext: (tp, ts) => ({ extractedTp: tp, extractedTs: ts }),
    tracer: {
      startSpan(name, options, context) {
        const rec = { name, attrs: { ...options?.attributes }, parentContext: options?.parentContext, ctxArg: context, ended: false, status: undefined as { code: number; message?: string } | undefined };
        startedSpans.push(rec);
        return {
          setAttribute: (k, v) => void (rec.attrs[k] = v),
          setStatus: (st) => void (rec.status = st),
          recordException: () => {},
          end: () => void (rec.ended = true),
        };
      },
    },
    meter: {
      createCounter: () => ({ add: (_v, a) => void (a && metricAttrsSeen.push({ ...a })) }),
      createHistogram: () => ({ record: (_v, a) => void (a && histAttrsSeen.push({ ...a })) }),
    },
  });

  const c = makeCell({ lifecycleEvents: "all", onLifecycleEvent: observer });
  const rt = c.make();
  let stepTraceparent: string | undefined;
  const incomingTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

  const wf = hand("otel-prod", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return {
        kind: "SUSPEND",
        op: ctx.step("outbound", (sc: { traceparent?: string }) => {
          stepTraceparent = sc.traceparent;
          return "ok";
        }),
      };
    }
    return { kind: "RETURN", value: "done" };
  });

  rt.startExecution("ot1", wf, {}, { traceparent: incomingTp });
  assert.equal((await rt.driveTurn("ot1"))?.status, "COMPLETED");

  // stepCtx received traceparent matching execution's traceparent
  assert.equal(stepTraceparent, incomingTp);

  // Metrics must NOT contain high-cardinality attributes (closed ADR-0026 ALLOWED_METRIC_LABELS allowlist)
  assert.ok(metricAttrsSeen.length >= 2);
  assert.ok(histAttrsSeen.length === 1);
  for (const attrs of [...metricAttrsSeen, ...histAttrsSeen]) {
    assert.equal("premier.execution_id" in attrs, false);
    assert.equal("premier.fiber_id" in attrs, false);
    assert.equal("premier.traceparent" in attrs, false);
    assert.equal("premier.workflow" in attrs, false);
    assert.equal("premier.step.label" in attrs, false);
    assert.equal(attrs["premier.op.outcome"], "ok");
  }

  // Spans DO keep high-cardinality attributes and receive parsed parentContext + extractContext result
  const stepSpan = startedSpans.find((s) => s.name === "premier.step")!;
  assert.equal(stepSpan.attrs["premier.execution_id"], "ot1");
  assert.equal(stepSpan.parentContext?.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.deepEqual(stepSpan.ctxArg, { extractedTp: incomingTp, extractedTs: undefined });

  // formatTraceHeaders preserves tracestate
  const parsedWithState = parseTraceparent(incomingTp, "vendor=abc")!;
  assert.deepEqual(formatTraceHeaders(parsedWithState), { traceparent: incomingTp, tracestate: "vendor=abc" });

  // Orphan span cleanup on turn_end and flush()
  const beforeCount = startedSpans.length;
  observer({ type: "step_start", executionId: "orphan-ex", label: "hung", timestampMs: 100 });
  observer({ type: "turn_end", executionId: "orphan-ex", timestampMs: 200, status: "error" });
  assert.equal(startedSpans[beforeCount].ended, true);
  assert.equal(startedSpans[beforeCount].status?.message, "orphaned_span");

  const beforeFlush = startedSpans.length;
  observer({ type: "step_start", executionId: "flush-ex", label: "dangling", timestampMs: 300 });
  assert.equal(startedSpans[beforeFlush].ended, false);
  observer.flush(400);
  assert.equal(startedSpans[beforeFlush].ended, true);
  c.state.close();
});
