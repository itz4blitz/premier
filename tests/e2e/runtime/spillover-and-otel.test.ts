// SPDX-License-Identifier: MIT OR Apache-2.0
// Checkpoint spillover to a blob store (CDE Tag 40966 pointers in SQLite) with its garbage collection, and
// OpenTelemetry: W3C traceparent propagation from RPC to alarm, and the lifecycle observer's spans, metrics and logs.

import test from "node:test";
import assert from "node:assert/strict";
import { createMockCloudflareDoState } from "../../../packages/testing/src/index.ts";
import {
  PremierCellRuntime,
  createInMemoryBlobStore,
  createOtelLifecycleObserver,
  createPremierCellClass,
  createR2BlobStore,
  createTraceContext,
  extractSpilloverKey,
  formatTraceparent,
  hydrateIfSpilled,
  parseTraceparent,
  signRpcRequest,
  spillIfNeeded,
  SPILLOVER_TAG,
  type CompiledFrame,
  type CompiledWorkflow,
  type KeyRing,
  type PremierLifecycleEvent,
  type R2BucketLike,
} from "../../../packages/runtime/src/index.ts";
import { decode, encode, Tagged, tagOf } from "../../../packages/cde/src/index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Step = (frame: CompiledFrame, ctx: any) => ReturnType<CompiledWorkflow["step"]>;
const hand = (name: string, step: Step): CompiledWorkflow => ({
  $kind: "premier.compiled",
  name,
  bundleHash: `hash-${name}`,
  replayPlanHash: `hash-${name}`,
  inputSlot: "in",
  exTable: [],
  meta: {},
  step,
});
const BIG = "z".repeat(2_000_000);
const codeIs = (c: string) => (e: unknown): boolean => (e as { code?: string }).code === c;

function cell(opts: Partial<ConstructorParameters<typeof PremierCellRuntime>[0]> = {}) {
  const state = createMockCloudflareDoState();
  let now = Date.UTC(2026, 11, 10);
  const clock = { now: () => now, set: (t: number) => (now = t) };
  const make = () => new PremierCellRuntime({ storage: state.storage, clock, ...opts });
  return { state, clock, make, storage: state.storage };
}

/** A step returns 2 MB into slot `r`, the workflow sleeps an hour holding it, then returns it. */
const bigSleeper = hand("big-sleeper", (f, ctx) => {
  if (f.$pc === 0) {
    f.$pc = 1;
    f.$resSlot = "r";
    return { kind: "SUSPEND", op: ctx.step("big", { run: () => BIG }) };
  }
  if (f.$pc === 1) {
    f.$pc = 2;
    return { kind: "SUSPEND", op: ctx.sleep("nap", "1h") };
  }
  return { kind: "RETURN", value: f.s.r };
});

test("a 2 MB step result and frame spill to the blob store, survive a cold eviction, and are deleted on prune", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store });
  let rt = c.make();
  rt.startExecution("e1", bigSleeper, {});
  assert.equal((await rt.driveTurn("e1"))?.waitKind, "Sleep");

  const step = c.storage.get(`SELECT result_cde FROM _premier_steps WHERE execution_id = 'e1'`)!.result_cde as Uint8Array;
  const fib = c.storage.get(`SELECT slots_cde FROM _premier_fibers WHERE execution_id = 'e1'`)!.slots_cde as Uint8Array;
  assert.ok(step.byteLength < 256 && fib.byteLength < 256, "SQLite keeps only Tag 40966 pointers");
  assert.equal(tagOf(decode(new Uint8Array(step), "STORAGE_LOCAL"))?.[0], SPILLOVER_TAG);
  assert.equal(store.size, 2);
  assert.ok(store.keys().every((k) => k.startsWith("e1/")));

  // Cold start: a new runtime with the same storage and store resumes from the pointers.
  rt = c.make();
  rt.register(bigSleeper);
  c.clock.set(c.clock.now() + 3_600_000);
  await rt.alarm();
  const done = await rt.getExecutionStateAsync("e1");
  assert.equal(done?.status, "COMPLETED");
  assert.equal(done?.result, BIG);
  assert.equal(tagOf(rt.getExecutionState("e1")?.result)?.[0], SPILLOVER_TAG, "the sync snapshot shows the pointer");
  // Superseded frame blobs are collected after the new checkpoint committed: frame, step result and terminal result remain.
  assert.equal(store.size, 3);

  c.clock.set(c.clock.now() + 1);
  assert.equal(await rt.pruneTerminalExecutionsAsync(c.clock.now()), 1);
  assert.equal(store.size, 0);
  c.state.close();
});

test("a tampered spilled blob is refused (PREMIER_E_SPILLOVER_INTEGRITY), a missing one too (PREMIER_E_SPILLOVER_MISSING)", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store, spilloverThresholdBytes: 1000 });
  const rt = c.make();
  const wf = hand("ret", () => ({ kind: "RETURN", value: BIG.slice(0, 5000) }));
  rt.startExecution("t1", wf, {});
  await rt.driveTurn("t1");
  const ptr = c.storage.get(`SELECT result_cde FROM _premier_executions WHERE execution_id = 't1'`)!.result_cde as Uint8Array;
  const key = extractSpilloverKey(ptr)!;
  const bytes = (await store.get(key))!;
  bytes[bytes.length - 1] ^= 1;
  await store.put(key, bytes);
  await assert.rejects(rt.getExecutionStateAsync("t1"), codeIs("PREMIER_E_SPILLOVER_INTEGRITY"));
  await store.delete(key);
  await assert.rejects(rt.getExecutionStateAsync("t1"), codeIs("PREMIER_E_SPILLOVER_MISSING"));
  await assert.rejects(hydrateIfSpilled(new Uint8Array(ptr), undefined, 1e7), codeIs("PREMIER_E_SPILLOVER_STORE_REQUIRED"));
  c.state.close();
});

test("spillIfNeeded leaves small blobs inline and writes big ones before returning the pointer", async () => {
  const store = createInMemoryBlobStore();
  const small = encode({ a: 1 }, "STORAGE_LOCAL");
  assert.equal(await spillIfNeeded(small, store, { executionId: "x", thresholdBytes: 100 }), small);
  const big = encode(BIG, "STORAGE_LOCAL", { maxBytes: 4_000_000 });
  const ptr = await spillIfNeeded(big, store, { executionId: "x", thresholdBytes: 100, keyPrefix: "p/" });
  assert.ok(ptr.byteLength < 256);
  assert.ok(extractSpilloverKey(ptr)!.startsWith("p/x/"));
  assert.deepEqual(await hydrateIfSpilled(ptr, store, 4_000_000), big);
  await assert.rejects(hydrateIfSpilled(ptr, store, 1000), codeIs("PREMIER_E_SPILLOVER_TOO_LARGE"));
  assert.equal(extractSpilloverKey(small), null);
  assert.equal(extractSpilloverKey(null), null);
});

test("createR2BlobStore puts with a prefix and a SHA-256, reads arrayBuffer(), deletes", async () => {
  const objects = new Map<string, { bytes: Uint8Array; opts: unknown }>();
  const bucket: R2BucketLike = {
    put: async (k, v, o) => void objects.set(k, { bytes: v.slice(), opts: o }),
    get: async (k) => {
      const o = objects.get(k);
      return o ? { arrayBuffer: async () => o.bytes.slice().buffer } : null;
    },
    delete: async (k) => void objects.delete(k),
  };
  const store = createR2BlobStore(bucket, { prefix: "cells/a/" });
  const c = cell({ blobStore: store });
  const rt = c.make();
  rt.startExecution("r1", bigSleeper, {});
  await rt.driveTurn("r1");
  assert.equal(objects.size, 2);
  for (const [k, o] of objects) {
    assert.ok(k.startsWith("cells/a/r1/"));
    assert.match((o.opts as { sha256: string }).sha256, /^[0-9a-f]{64}$/);
  }
  rt.requestCancel("r1", { force: true });
  await rt.driveTurn("r1");
  c.clock.set(c.clock.now() + 1);
  await rt.pruneTerminalExecutionsAsync(c.clock.now());
  assert.equal(objects.size, 0);
  c.state.close();
});

test("continueAsNew deletes the prior generation's spilled step and frame blobs", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store });
  const rt = c.make();
  const wf = hand("can", (f, ctx) => {
    if (f.s.in === "second") return { kind: "RETURN", value: "done" };
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      return { kind: "SUSPEND", op: ctx.step("big", { run: () => BIG }) };
    }
    return { kind: "SUSPEND", op: ctx.continueAsNew("second") };
  });
  rt.startExecution("c1", wf, "first");
  const st = await rt.driveTurn("c1");
  assert.equal(st?.status, "COMPLETED");
  assert.equal(st?.activeGeneration, 2);
  await rt.reapGenerationsChunk();
  await rt.flushPendingDeletions();
  assert.equal(store.size, 0);
  c.state.close();
});

test("W3C traceparent: parse, format, and create a child or a new trace", () => {
  const tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const ctx = parseTraceparent(tp, "vendor=1")!;
  assert.deepEqual(ctx, { version: "00", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", flags: "01", tracestate: "vendor=1" });
  assert.equal(formatTraceparent(ctx), tp);
  for (const bad of [undefined, "", "garbage", "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", `00-${"0".repeat(32)}-00f067aa0ba902b7-01`, `00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`]) {
    assert.equal(parseTraceparent(bad), null, String(bad));
  }
  const child = createTraceContext(ctx);
  assert.equal(child.traceId, ctx.traceId);
  assert.notEqual(child.spanId, ctx.spanId);
  const fresh = createTraceContext();
  assert.match(formatTraceparent(fresh), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
});

test("a signed RPC start carries its traceparent into SQLite, across a cold eviction, and into the alarm's lifecycle events", async () => {
  const keyRing: KeyRing = { activeKid: "k1", keys: { k1: "otel-test-hmac-key-0123456789!!" } };
  const state = createMockCloudflareDoState("cell-a");
  let now = Date.UTC(2026, 11, 10);
  const events: PremierLifecycleEvent[] = [];
  const napper = hand("napper", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.sleep("nap", "1m") };
    }
    return { kind: "RETURN", value: "rested" };
  });
  const Cell = createPremierCellClass({ workflows: [napper], rpcKeyRing: keyRing, clock: { now: () => now }, onLifecycleEvent: (e) => events.push(e), lifecycleEvents: "all" });
  const incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const body = JSON.stringify([{ id: 1, method: "premier.start", args: { executionId: "n1", workflow: "napper", input: {} } }]);
  const headers = await signRpcRequest({ method: "POST", pathname: "/_premier/rpc", body, cellId: "cell-a", kid: "k1", secret: keyRing.keys.k1, tsMs: now, nonce: "n-1" });
  const res = await new Cell(state, {}).fetch(new Request("https://cell/_premier/rpc", { method: "POST", body, headers: { ...headers, "content-type": "application/json", traceparent: incoming } }));
  assert.equal(res.status, 200);
  const echoed = parseTraceparent(res.headers.get("traceparent"))!;
  assert.equal(echoed.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  const stored = String(state.storage.get(`SELECT traceparent FROM _premier_executions WHERE execution_id = 'n1'`)!.traceparent);
  assert.equal(stored, res.headers.get("traceparent"));

  // Cold eviction: a new instance on the same storage; the alarm's events report into the same trace.
  events.length = 0;
  now += 60_000;
  await new Cell(state, {}).alarm();
  assert.equal(state.storage.get(`SELECT status FROM _premier_executions WHERE execution_id = 'n1'`)!.status, "COMPLETED");
  assert.deepEqual(events.map((e) => e.type), ["turn_start", "turn_end", "execution_completed"]);
  assert.ok(events.every((e) => e.traceparent === stored && e.workflow === "napper"));
  state.close();
});

test("createOtelLifecycleObserver turns steps, retries, compensations and dead letters into spans, metrics and logs", async () => {
  const spans: Array<{ name: string; attrs: Record<string, unknown>; status?: number; ended: boolean; exceptions: number }> = [];
  const tracer = {
    startSpan(name: string, o?: { attributes?: Record<string, unknown> }) {
      const s = { name, attrs: { ...o?.attributes }, status: undefined as number | undefined, ended: false, exceptions: 0 };
      spans.push(s);
      return {
        setAttribute: (k: string, v: unknown) => void (s.attrs[k] = v),
        setStatus: (st: { code: number }) => void (s.status = st.code),
        recordException: () => void s.exceptions++,
        end: () => void (s.ended = true),
      };
    },
  };
  const counts: Record<string, number> = {};
  const durations: number[] = [];
  const meter = {
    createCounter: (name: string) => ({ add: (v: number) => void (counts[name] = (counts[name] ?? 0) + v) }),
    createHistogram: () => ({ record: (v: number) => void durations.push(v) }),
  };
  const logs: Record<string, unknown>[] = [];
  const c = cell({
    lifecycleEvents: "all",
    maxCompensationAttempts: 1,
    onLifecycleEvent: createOtelLifecycleObserver({ tracer, meter, logger: (e) => logs.push(e) }),
    handlers: {
      refund: () => {
        throw new Error("refund API down");
      },
    },
  });
  const rt = c.make();
  let tries = 0;
  const wf = hand("observed", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.step("flaky", { retry: { maxAttempts: 2 }, run: () => (++tries === 1 ? Promise.reject(new Error("blip")) : "ok") }) };
    }
    if (f.$pc === 1) {
      f.$pc = 2;
      return { kind: "SUSPEND", op: ctx.step("charge", { run: () => 1, compensate: "refund" }) };
    }
    throw new Error("no stock");
  });
  rt.startExecution("o1", wf, {});
  assert.equal((await rt.driveTurn("o1"))?.status, "FAILED");

  assert.deepEqual(counts, {
    "premier.turns.total": 1,
    "premier.steps.total": 3,
    "premier.retries.total": 1,
    "premier.compensations.total": 1,
    "premier.dead_letters.total": 1,
  });
  assert.equal(durations.length, 2, "one duration per finished step");
  assert.ok(spans.every((s) => s.ended), "every span is ended");
  const byName = (n: string) => spans.filter((s) => s.name === n);
  assert.equal(byName("premier.step").length, 3);
  assert.equal(byName("premier.step").filter((s) => s.status === 2).length, 1, "the failed attempt is an error span");
  assert.equal(byName("premier.compensate")[0].status, 2);
  assert.equal(byName("premier.dead_letter").length, 1);
  assert.equal(byName("premier.execution_failed").length, 1);
  assert.equal(byName("premier.turn").length, 1);
  const step = byName("premier.step")[0].attrs;
  assert.equal(step["premier.execution_id"], "o1");
  assert.equal(step["premier.workflow"], "observed");
  assert.equal(step["premier.step.label"], "flaky");
  assert.equal(step["premier.generation"], 1);
  assert.match(String(step["premier.traceparent"]), /^00-[0-9a-f]{32}-/);
  const dl = logs.find((l) => l.msg === "premier.dead_letter")!;
  assert.equal(dl.level, "error");
  assert.equal(dl["premier.reason"], "compensation_failed");
  c.state.close();
});

test("without lifecycleEvents: 'all' only dead letters are reported, as before", async () => {
  const events: string[] = [];
  const c = cell({ onLifecycleEvent: (e) => events.push(e.type) });
  const rt = c.make();
  rt.startExecution("q1", hand("quiet", () => ({ kind: "RETURN", value: 1 })), {});
  await rt.driveTurn("q1");
  assert.deepEqual(events, []);
  c.state.close();
});

// --- Validator B regressions ---

const SHA0 = "0".repeat(64);
const ptrTo = (ref: unknown): Uint8Array => encode(new Tagged(SPILLOVER_TAG, ref), "STORAGE_LOCAL");

test("a forged Tag 40966 is refused everywhere and cannot read or free another execution's blob", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store });
  const rt = c.make();
  rt.startExecution("victim", bigSleeper, {});
  await rt.driveTurn("victim");
  const victimKeys = store.keys();
  assert.equal(victimKeys.length, 2);
  const forged = { key: victimKeys[0], sha256: SHA0, bytes: 1 };

  // Workflow data can never encode a root Tag 40966: as a return value, a step result, or a start input.
  rt.startExecution("ret", hand("forge-ret", () => ({ kind: "RETURN", value: new Tagged(SPILLOVER_TAG, forged) })), {});
  const ret = await rt.driveTurn("ret");
  assert.equal(ret?.status, "FAILED");
  assert.equal(ret?.error?.code, "PREMIER_E_CDE_INTERNAL_TAG_FORBIDDEN");
  const viaStep = hand("forge-step", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      return { kind: "SUSPEND", op: ctx.step("s", { run: () => new Tagged(SPILLOVER_TAG, forged) }) };
    }
    return { kind: "RETURN", value: "unreachable" };
  });
  rt.startExecution("step", viaStep, {});
  assert.equal((await rt.driveTurn("step"))?.status, "FAILED");

  // The pure helpers: no pointer is spilled again, and a pointer is checked before anything is read.
  await assert.rejects(spillIfNeeded(ptrTo(forged), store, { executionId: "x", thresholdBytes: 1 }), codeIs("PREMIER_E_SPILLOVER_FORGED"));
  for (const bad of [
    { key: "x/a", sha256: SHA0, bytes: -1 },
    { key: "x/a", sha256: "NOT-HEX", bytes: 1 },
    { key: "x/../victim/a", sha256: SHA0, bytes: 1 },
    { key: victimKeys[0], sha256: SHA0, bytes: 1 },
    { key: "x/", sha256: SHA0, bytes: 1 },
  ]) {
    await assert.rejects(hydrateIfSpilled(ptrTo(bad), store, 1e7, "x/"), codeIs("PREMIER_E_SPILLOVER_BAD_REF"), JSON.stringify(bad));
    assert.equal(extractSpilloverKey(ptrTo(bad), "x/"), null);
  }

  // A pointer planted in another execution's rows (SQLite write access short of the runtime) is never followed or freed.
  rt.startExecution("attacker", hand("plain", () => ({ kind: "RETURN", value: 1 })), {});
  c.storage.run(`INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde) VALUES ('attacker', 'root', 'k', 'i', 'COMPLETED', 1, ?)`, [ptrTo(forged)]);
  assert.equal((await rt.driveTurn("attacker"))?.status, "COMPLETED");
  c.clock.set(c.clock.now() + 1);
  await rt.pruneTerminalExecutionsAsync(c.clock.now());
  assert.deepEqual(store.keys().sort(), [...victimKeys].sort(), "the victim's blobs are untouched");
  c.storage.run(`UPDATE _premier_fibers SET slots_cde = ? WHERE execution_id = 'victim'`, [ptrTo({ ...forged, key: "other/x" })]);
  c.clock.set(c.clock.now() + 3_600_000);
  await assert.rejects(rt.driveTurn("victim"), codeIs("PREMIER_E_SPILLOVER_BAD_REF"));
  c.state.close();
});

test("a live slot over 1.5 MB survives try/catch/finally and a cancel into finally", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store });
  const rt = c.make();
  const trace: string[] = [];
  // try [0..1] catch 2 (slot e) finally 3, after 4.
  const region = { try_start_pc: 0, try_end_pc: 1, catch_pc: 2, catch_end_pc: 2, catch_slot: "e", finally_pc: 3, after_finally_pc: 4 };
  const wf: CompiledWorkflow = {
    ...hand("big-try", (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        f.$resSlot = "r";
        return { kind: "SUSPEND", op: ctx.step("big", { run: () => BIG }) };
      }
      if (f.$pc === 1) {
        if (f.s.in === "sleep") return { kind: "SUSPEND", op: ctx.sleep("nap", "1h") };
        throw new Error("boom");
      }
      if (f.$pc === 2) {
        trace.push(`catch:${(f.s.e as Error).message}`);
        f.$pc = 3;
        return { kind: "SUSPEND", op: ctx.now() };
      }
      if (f.$pc === 3) {
        trace.push(`finally:${(f.s.r as string).length}`);
        return { kind: "END_FINALLY" };
      }
      return { kind: "RETURN", value: (f.s.r as string).length };
    }),
    exTable: [region],
  };
  rt.startExecution("tc", wf, "throw");
  const st = await rt.driveTurn("tc");
  assert.equal(st?.status, "COMPLETED", JSON.stringify(st?.error));
  assert.equal(st?.result, BIG.length);
  assert.deepEqual(trace, ["catch:boom", `finally:${BIG.length}`]);

  trace.length = 0;
  rt.startExecution("cx", wf, "sleep");
  assert.equal((await rt.driveTurn("cx"))?.waitKind, "Sleep");
  rt.requestCancel("cx");
  assert.equal((await rt.driveTurn("cx"))?.status, "CANCELLED");
  assert.deepEqual(trace, [`finally:${BIG.length}`]);
  c.state.close();
});

test("a live slot over 1.5 MB survives ctx.mutate (effect applied once), continueAsNew with a big input, and big compensation captures", async () => {
  const store = createInMemoryBlobStore();
  const undone: string[] = [];
  const c = cell({ blobStore: store });
  c.storage.run(`CREATE TABLE ledger (x INTEGER)`);
  const rt = c.make();

  const mut = hand("big-mutate", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      return { kind: "SUSPEND", op: ctx.step("big", { run: () => BIG }) };
    }
    if (f.$pc === 1) {
      f.$pc = 2;
      f.$resSlot = "m";
      return { kind: "SUSPEND", op: ctx.mutate("add", (db: { run(sql: string): unknown }) => (db.run("INSERT INTO ledger VALUES (1)"), 7)) };
    }
    return { kind: "RETURN", value: [f.s.m, (f.s.r as string).length] };
  });
  rt.startExecution("m1", mut, {});
  const m = await rt.driveTurn("m1");
  assert.equal(m?.status, "COMPLETED", JSON.stringify(m?.error));
  assert.deepEqual(m?.result, [7, BIG.length]);
  assert.equal(Number(c.storage.get(`SELECT COUNT(*) AS n FROM ledger`)!.n), 1);

  const can = hand("big-can", (f, ctx) => {
    if (typeof f.s.in === "string") return { kind: "RETURN", value: f.s.in.length };
    return { kind: "SUSPEND", op: ctx.continueAsNew(BIG) };
  });
  rt.startExecution("n1", can, 0);
  const n = await rt.driveTurn("n1");
  assert.equal(n?.status, "COMPLETED", JSON.stringify(n?.error));
  assert.equal(n?.result, BIG.length);

  const comp: CompiledWorkflow = {
    ...hand("big-comp", (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        ctx.onRollback("first", { $handler: "undo", $captures: { tag: "rollback", blob: BIG } }, BIG);
        return { kind: "SUSPEND", op: ctx.step("charge", { run: () => 1, compensate: { $handler: "undo", $captures: { tag: "step", blob: BIG } } }) };
      }
      throw new Error("out of stock");
    }),
    compensations: {
      undo: (caps, arg) => void undone.push(`${caps.tag}:${(caps.blob as string).length}:${typeof arg === "string" ? arg.length : arg}`),
    },
  };
  rt.startExecution("k1", comp, {});
  const k = await rt.driveTurn("k1");
  assert.equal(k?.status, "FAILED");
  assert.equal(k?.error?.message, "out of stock");
  assert.deepEqual(undone, [`step:${BIG.length}:1`, `rollback:${BIG.length}:${BIG.length}`]);

  c.clock.set(c.clock.now() + 1);
  await rt.pruneTerminalExecutionsAsync(c.clock.now());
  assert.equal(store.size, 0, "every blob is collected once its execution is pruned");
  c.state.close();
});

test("a spilled pointer for an execution id over 1050 characters is not collected while its row is live", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store });
  let rt = c.make();
  const id = "e".repeat(1100);
  rt.startExecution(id, bigSleeper, {});
  await rt.driveTurn(id);
  assert.ok((c.storage.get(`SELECT length(slots_cde) AS n FROM _premier_fibers WHERE execution_id = ?`, [id])!.n as number) > 1024);
  assert.equal(store.size, 2, "the frame and step blobs outlive the turn's collection");
  rt = c.make();
  rt.register(bigSleeper);
  c.clock.set(c.clock.now() + 3_600_000);
  await rt.alarm();
  const done = await rt.getExecutionStateAsync(id);
  assert.equal(done?.status, "COMPLETED");
  assert.equal(done?.result, BIG);
  c.state.close();
});

test("a failed turn frees the blobs it spilled; the runtime refuses an over-row threshold and a tiny maxSpilloverBytes", async () => {
  const store = createInMemoryBlobStore();
  const c = cell({ blobStore: store });
  const rt = c.make();
  const wf = hand("fails-after-spill", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      return { kind: "SUSPEND", op: ctx.step("big", { run: () => BIG }) };
    }
    return { kind: "RETURN", value: "ok" };
  });
  rt.startExecution("f1", wf, {});
  c.storage.run(`CREATE TRIGGER no_complete BEFORE UPDATE OF status ON _premier_steps WHEN NEW.status = 'COMPLETED' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  await assert.rejects(rt.driveTurn("f1"), /disk full/);
  assert.equal(store.size, 0, "the spilled step result no committed row names is deleted");
  c.storage.run(`DROP TRIGGER no_complete`);
  assert.throws(() => new PremierCellRuntime({ storage: c.storage, clock: c.clock, spilloverThresholdBytes: 2_000_000 }), RangeError);
  assert.throws(() => new PremierCellRuntime({ storage: c.storage, clock: c.clock, maxSpilloverBytes: 3 }), RangeError);
  c.state.close();
});

test("concurrent ctx.map steps sharing a label each get their own span, all ended; a throwing span method still ends it", async () => {
  const spans: Array<{ attrs: Record<string, unknown>; ended: boolean; name: string }> = [];
  let throwOnAttr = false;
  const tracer = {
    startSpan(name: string, o?: { attributes?: Record<string, unknown> }) {
      const s = { name, attrs: { ...o?.attributes }, ended: false };
      spans.push(s);
      return {
        setAttribute: (k: string, v: unknown) => {
          if (throwOnAttr) throw new Error("exporter down");
          s.attrs[k] = v;
        },
        setStatus: () => {},
        recordException: () => {},
        end: () => void (s.ended = true),
      };
    },
  };
  const logs: Record<string, unknown>[] = [];
  const c = cell({ lifecycleEvents: "all", onLifecycleEvent: createOtelLifecycleObserver({ tracer, logger: (e) => logs.push(e) }) });
  const rt = c.make();
  const wf = hand("fanout", (f, ctx) => {
    if (f.$pc === 0) {
      f.$pc = 1;
      f.$resSlot = "r";
      return { kind: "SUSPEND", op: ctx.map([1, 2, 3], (x: number) => ctx.step("same", { run: () => new Promise((r) => setTimeout(() => r(x * 2), 5)) }), { concurrency: 3 }) };
    }
    if (f.s.in === "fail") throw new Error("nope");
    return { kind: "RETURN", value: f.s.r };
  });
  rt.startExecution("p1", wf, "ok");
  assert.deepEqual((await rt.driveTurn("p1"))?.result, [2, 4, 6]);
  const steps = spans.filter((s) => s.name === "premier.step");
  assert.equal(steps.length, 3);
  assert.ok(spans.every((s) => s.ended), "no span leaked");
  assert.equal(new Set(steps.map((s) => s.attrs["premier.fiber_id"])).size, 3, "one span per branch fiber");

  rt.startExecution("p2", wf, "fail");
  assert.equal((await rt.driveTurn("p2"))?.status, "FAILED");
  assert.equal(logs.find((l) => l.msg === "premier.execution_failed")?.level, "error");

  spans.length = 0;
  throwOnAttr = true;
  rt.startExecution("p3", wf, "fail");
  assert.equal((await rt.driveTurn("p3"))?.status, "FAILED");
  assert.ok(spans.length > 0 && spans.every((s) => s.ended), "a throwing setAttribute never leaks a span");
  c.state.close();
});

test("CORS preflight allows and exposes traceparent; a future-version traceparent is stored in canonical form", async () => {
  const Cell = createPremierCellClass({ workflows: [bigSleeper], cors: { origin: "https://app.example" }, dangerouslyAllowUnauthenticatedRpc: true });
  const state = createMockCloudflareDoState("cors-cell");
  const pre = await new Cell(state, {}).fetch(new Request("https://cell/_premier/rpc", { method: "OPTIONS", headers: { origin: "https://app.example" } }));
  assert.ok(pre.headers.get("access-control-allow-headers")!.split(", ").includes("traceparent"));
  assert.equal(pre.headers.get("access-control-expose-headers"), "traceparent");
  state.close();

  const id = "4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  assert.equal(parseTraceparent(`01-${id}-`), null, "a bare trailing dash");
  assert.equal(parseTraceparent(`01-${id}-a\u0001b`), null, "a control character");
  assert.ok(parseTraceparent(`01-${id}-future`));
  const c = cell();
  const rt = c.make();
  rt.startExecution("t1", hand("noop", () => ({ kind: "RETURN", value: 1 })), {}, { traceparent: `  01-${id}-future  ` });
  assert.equal(c.storage.get(`SELECT traceparent FROM _premier_executions WHERE execution_id = 't1'`)!.traceparent, `00-${id}`);
  c.state.close();
});

test("spillover: a detached ctx.race loser's spilled capture blob stays pinned past turn-end GC and compensates cleanly", async () => {
  const big = "z".repeat(4096);
  let undoneLen = 0;
  let releaseLoser!: () => void;
  const loserDone = new Promise<void>((r) => (releaseLoser = r));
  const store = createInMemoryBlobStore();
  const c = cell({
    blobStore: store,
    spilloverThresholdBytes: 512,
  });
  const wf: CompiledWorkflow = {
    ...hand("race-pin", (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        return {
          kind: "SUSPEND",
          op: ctx.race([
            ctx.step("fast", () => "win"),
            ctx.step("slow", {
              run: async () => {
                await loserDone;
                return "late";
              },
              compensate: { $handler: "undoSlow", $captures: { big } },
            }),
          ]),
        };
      }
      return { kind: "RETURN", value: "done" };
    }),
    compensations: { undoSlow: (cap: Record<string, unknown>) => void (undoneLen = String(cap.big).length) },
  };
  const rt = c.make();
  rt.startExecution("rp", wf, {});
  const finished = await rt.driveTurn("rp");
  assert.equal(finished?.status, "COMPLETED");
  // Turn-end #collect already ran, yet the pinned capture blob must still exist for the slow loser.
  releaseLoser();
  await new Promise((r) => setTimeout(r, 80));
  await rt.driveTurn("rp");
  assert.equal(undoneLen, big.length);
  c.state.close();
});

test("spillover: ctx.map flushes deferred oversized ctx.onRollback registrations before rollback", async () => {
  const big = "m".repeat(4096);
  let rolledBackLen = 0;
  const store = createInMemoryBlobStore();
  const c = cell({
    blobStore: store,
    spilloverThresholdBytes: 512,
  });
  const wf: CompiledWorkflow = {
    ...hand("map-rollback", (f, ctx) => {
      if (f.$pc === 0) {
        f.$pc = 1;
        return {
          kind: "SUSPEND",
          op: ctx.map([0, 1], (idx: number) => {
            if (idx === 0) {
              ctx.onRollback("undoMap", { $handler: "undoMap", $captures: { big } }, { big });
              return ctx.step("ok", () => 1);
            }
            return ctx.step("boom", () => {
              throw new Error("branch failed");
            });
          }),
        };
      }
      return { kind: "RETURN", value: 1 };
    }),
    compensations: { undoMap: (cap: Record<string, unknown>) => void (rolledBackLen = String(cap.big).length) },
  };
  const rt = c.make();
  rt.startExecution("mr", wf, {});
  const state = await rt.driveTurn("mr");
  assert.equal(state?.status, "FAILED");
  assert.equal(rolledBackLen, big.length);
  c.state.close();
});

test("spillover: a requestCancel arriving while sleep is spilling its frame is not overwritten", async () => {
  const big = "c".repeat(4096);
  const base = createInMemoryBlobStore();
  let rt!: PremierCellRuntime;
  let cancelOnce = true;
  const racingStore = {
    async put(key: string, bytes: Uint8Array, meta?: { sha256: string; byteLength: number }) {
      await base.put(key, bytes, meta);
      if (cancelOnce) {
        cancelOnce = false;
        rt.requestCancel("rc");
      }
    },
    get: (key: string) => base.get(key),
    delete: (key: string) => base.delete(key),
  };
  const c = cell({ blobStore: racingStore, spilloverThresholdBytes: 512 });
  const wf = hand("cancel-spill", (f, ctx) => {
    if (f.$pc === 0) {
      f.s.big = big;
      f.$pc = 1;
      return { kind: "SUSPEND", op: ctx.sleep("nap", "1h") };
    }
    return { kind: "RETURN", value: f.s.big };
  });
  rt = c.make();
  rt.startExecution("rc", wf, {});
  const state = await rt.driveTurn("rc");
  assert.equal(state?.status, "CANCELLED");
  c.state.close();
});
