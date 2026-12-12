// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end verification for ADR-0008 & ADR-0018:
// - Canonical `types.lock` v1 generation (`lock-gen`), integrity (`lock-verify`/`lock-fix`),
//   Three-Class evolution diff (`Class A / B / C` -> `PREMIER_E402`/`PREMIER_E403`),
//   Expand-and-Contract DB gate (`PREMIER_E404`/`PREMIER_W302`), Security gate (`PREMIER_E301`/`PREMIER_E306`).
// - Runtime transactional pure forward upgrade lenses (`premier.upgrade`), transitive chains `V1 -> V2 -> V3`,
//   1:1 injective `labelMap`, >512 KiB encrypted R2 spillover hydration/re-spill, Saga safety, and fail-closed guards.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Secret, premier } from "../../../packages/core/src/index.ts";
import { diffLockfiles, fixLockfile, generateLockfile, verifyLockfile } from "../../../packages/cli/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { type PremierLifecycleEvent } from "../../../packages/runtime/src/index.ts";
import { createInMemoryBlobStore } from "../../../packages/runtime/src/spillover.ts";
import { load } from "../runtime/helpers.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("ADR-0008/0018 CLI: lock-gen, lock-verify, lock-fix & Class A / B / C + DB + Security gates", () => {
  const dir = makeTempDir("premier-lock-e2e-");
  try {
    const v1File = path.join(dir, "order.ts");
    const v1Lock = path.join(dir, "types.v1.lock");
    fs.writeFileSync(
      v1File,
      `
export interface ChainNode {
  val: number;
  next?: ChainNode;
}
export interface OrderReq {
  id: string;
  amount: number;
  chain?: ChainNode;
}
const SCHEMA = \`CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  amount INTEGER NOT NULL
);\`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "eu" }, {});
export const BillingSchedule = premier.schedule({ name: "BillingSchedule", target: "process-order", cron: "0 2 * * *", timezone: "UTC", overlap: "skip" });
export const ApiLimiter = premier.limiter({ name: "ApiLimiter", strategy: "rateLimit", scope: "sharded", shards: 8 });
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: number = await ctx.step("calc", () => req.amount * 2);
  await ctx.sleep("cool-off", "1h");
  await ctx.sleep("5m");
  return { ok: total > 0 };
});
`,
      "utf8",
    );

    const gen1 = generateLockfile(v1File, v1Lock);
    assert.equal(gen1.ok, true, JSON.stringify(gen1.diagnostics));
    assert.match(gen1.data.integrity, /^lock1:[0-9a-f]{64}$/);
    const lock1Doc = JSON.parse(fs.readFileSync(v1Lock, "utf8")) as Record<string, any>;
    assert.equal(lock1Doc.schemaVersion, 1);
    assert.equal(lock1Doc.cells.BillingCell.jurisdiction, "eu");
    assert.equal(lock1Doc.schedules.BillingSchedule.targetWorkflow, "process-order");
    assert.equal(lock1Doc.limiters.ApiLimiter.shards, 8);
    assert.equal(lock1Doc.tables.orders.tenantBound, true);
    assert.equal(lock1Doc.workflows["process-order"].suspensionPoints["cool-off"].labelKind, "explicit");
    assert.equal(lock1Doc.workflows["process-order"].suspensionPoints["auto#2:5m"].labelKind, "auto");

    // Verify integrity, tamper -> fail, fix -> pass again.
    assert.equal(verifyLockfile(v1Lock).ok, true);
    const tamperedLock = path.join(dir, "tampered.lock");
    const badDoc = structuredClone(lock1Doc);
    badDoc.cells.BillingCell.jurisdiction = "fedramp";
    fs.writeFileSync(tamperedLock, JSON.stringify(badDoc, null, 2), "utf8");
    const verBad = verifyLockfile(tamperedLock);
    assert.equal(verBad.ok, false);
    assert.equal(verBad.diagnostics[0]?.code, "LOCK_INTEGRITY");
    const fixed = fixLockfile(tamperedLock);
    assert.equal(fixed.ok, true);
    assert.equal(verifyLockfile(tamperedLock).ok, true);

    // Class A: add optional property + nullable DB column (auto-upgrade, exit 0)
    const v2aFile = path.join(dir, "order.v2a.ts");
    const v2aLock = path.join(dir, "types.v2a.lock");
    fs.writeFileSync(
      v2aFile,
      `
export interface ChainNode {
  val: number;
  next?: { val: number; next?: ChainNode };
}
export interface OrderReq {
  id: string;
  amount: number;
  note?: string;
  chain?: ChainNode;
}
const SCHEMA = \`CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  note TEXT
);\`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "eu" }, {});
export const BillingSchedule = premier.schedule({ name: "BillingSchedule", target: "process-order", cron: "0 2 * * *", timezone: "UTC", overlap: "skip" });
export const ApiLimiter = premier.limiter({ name: "ApiLimiter", strategy: "rateLimit", scope: "sharded", shards: 8 });
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: number = await ctx.step("calc", () => req.amount * 2);
  await ctx.sleep("cool-off", "1h");
  await ctx.sleep("5m");
  return { ok: total > 0 };
});
`,
      "utf8",
    );
    assert.equal(generateLockfile(v2aFile, v2aLock).ok, true);
    const diffA = diffLockfiles(v2aLock, v1Lock, { db: true, security: true });
    assert.equal(diffA.ok, true, JSON.stringify(diffA.diagnostics));
    assert.equal(diffA.data.overallClass, "ClassA_AutoUpgrade");

    // Class B: narrow live slot `total: number -> string` -> PREMIER_E402, then resolved by `premier.upgrade` lens!
    const v2bFile = path.join(dir, "order.v2b.ts");
    const v2bLock = path.join(dir, "types.v2b.lock");
    fs.writeFileSync(
      v2bFile,
      `
export interface OrderReq { id: string; amount: number; }
const SCHEMA = \`CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  amount INTEGER NOT NULL
);\`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "eu" }, {});
export const BillingSchedule = premier.schedule({ name: "BillingSchedule", target: "process-order", cron: "0 2 * * *", timezone: "UTC", overlap: "skip" });
export const ApiLimiter = premier.limiter({ name: "ApiLimiter", strategy: "rateLimit", scope: "sharded", shards: 8 });
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: string = await ctx.step("calc", () => String(req.amount));
  await ctx.sleep("cool-off", "1h");
  await ctx.sleep("5m");
  return { ok: total.length > 0 };
});
`,
      "utf8",
    );
    assert.equal(generateLockfile(v2bFile, v2bLock).ok, true);
    const diffB = diffLockfiles(v2bLock, v1Lock);
    assert.equal(diffB.ok, false);
    assert.equal(diffB.data.overallClass, "ClassB_TransformRequired");
    assert.ok(diffB.diagnostics.some((d) => d.code === "PREMIER_E402"));

    // Resolve Class B with a workflow-level `premier.upgrade` lens in source -> ClassB_LensResolved (exit 0) + PREMIER_W302 under --db!
    const oldFnHash = lock1Doc.workflows["process-order"].functionHash;
    const lock2bDoc = JSON.parse(fs.readFileSync(v2bLock, "utf8")) as Record<string, any>;
    const newFnHash = lock2bDoc.workflows["process-order"].functionHash;
    assert.notEqual(oldFnHash, newFnHash, "the runtime cannot register a self-loop as an upgrade");
    const v2bResFile = path.join(dir, "order.v2b-resolved.ts");
    const v2bResLock = path.join(dir, "types.v2b-resolved.lock");
    fs.writeFileSync(
      v2bResFile,
      fs.readFileSync(v2bFile, "utf8") +
        `\nexport const UpgradeOrder = premier.upgrade({ workflow: "process-order", from: "${oldFnHash}", to: "${newFnHash}", phase: "expand" }, (s: any) => ({ ...s, total: String(s.total) }));\n`,
      "utf8",
    );
    assert.equal(generateLockfile(v2bResFile, v2bResLock).ok, true);
    const diffBRes = diffLockfiles(v2bResLock, v1Lock, { db: true });
    assert.equal(diffBRes.ok, true, JSON.stringify(diffBRes.diagnostics));
    assert.equal(diffBRes.data.overallClass, "ClassB_LensResolved");
    assert.ok(diffBRes.diagnostics.some((d) => d.code === "PREMIER_W302"));

    // Class C: insert step above auto-labeled `ctx.sleep("5m")` + change jurisdiction + drop DB column + drop tenant_id
    const v2cFile = path.join(dir, "order.v2c.ts");
    const v2cLock = path.join(dir, "types.v2c.lock");
    fs.writeFileSync(
      v2cFile,
      `
export interface OrderReq { id: string; amount: number; }
const SCHEMA = \`CREATE TABLE orders (
  id TEXT PRIMARY KEY
);\`;
export const BillingCell = premier.cell({ name: "BillingCell", jurisdiction: "fedramp" }, {});
export const ProcessOrder = premier.durable({ name: "process-order" }, async (ctx, req: OrderReq): Promise<{ ok: boolean }> => {
  const total: number = await ctx.step("calc", () => req.amount * 2);
  await ctx.step("inserted-above-auto", () => "shift");
  await ctx.sleep("cool-off", "1h");
  await ctx.sleep("5m");
  return { ok: total > 0 };
});
`,
      "utf8",
    );
    assert.equal(generateLockfile(v2cFile, v2cLock).ok, true);
    const diffC = diffLockfiles(v2cLock, v1Lock, { db: true, security: true });
    assert.equal(diffC.ok, false);
    assert.equal(diffC.data.overallClass, "ClassC_ControlFlowBreaking");
    assert.ok(diffC.diagnostics.some((d) => d.code === "PREMIER_E403" && d.message.includes("auto#2:5m")));
    assert.ok(diffC.diagnostics.some((d) => d.code === "PREMIER_E403" && d.message.includes("jurisdiction")));
    assert.ok(diffC.diagnostics.some((d) => d.code === "PREMIER_E403" && d.message.includes("BillingSchedule")));
    assert.ok(diffC.diagnostics.some((d) => d.code === "PREMIER_E403" && d.message.includes("ApiLimiter")));
    assert.ok(diffC.diagnostics.some((d) => d.code === "PREMIER_E404" && d.message.includes("amount")));
    assert.ok(diffC.diagnostics.some((d) => d.code === "PREMIER_E306" && d.message.includes("tenant_id")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lock-gen and lock-diff enforce cell RPC signatures and waitEvent payloads", () => {
  const dir = makeTempDir("premier-wire-contracts-");
  try {
    const src = `
      import { premier } from "@premierdev/core";
      export const Orders = premier.cell({ name: "orders" }, {
        rpc: {
          getOrder: { auth: "authenticated", handler: async (id: string): Promise<string> => String(id) },
        },
      });
      export const Wait = premier.durable({ name: "review" }, async (ctx) => {
        await ctx.waitEvent<{ approved: boolean }>("waiting", "order.reviewed");
      });
    `;
    const file = path.join(dir, "orders.cell.ts");
    const generate = (version: string, source: string) => {
      const lock = path.join(dir, version + ".lock");
      fs.writeFileSync(file, source);
      const result = generateLockfile(file, lock);
      assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
      assert.equal(verifyLockfile(lock).ok, true);
      return lock;
    };
    const base = generate("base", src);
    const doc = JSON.parse(fs.readFileSync(base, "utf8"));
    assert.match(doc.rpc["orders.getOrder"].method.contractHash, /^rpc1:[a-f0-9]{64}$/);
    assert.equal(doc.rpc["orders.getOrder"].authScope.mode, "authenticated");
    assert.ok(doc.types[doc.events["order.reviewed"].payloadTypeHash]);
    assert.equal(diffLockfiles(base, base, { security: true }).ok, true);
    for (const [version, next] of [
      ["changed", src.replace("id: string", "id: number").replace("approved: boolean", "approved: string")],
      ["removed", src.replace("getOrder:", "findOrder:").replace("order.reviewed", "order.closed")],
    ] as const) {
      const diff = diffLockfiles(generate(version, next), base, { security: true });
      assert.equal(diff.data.overallClass, "ClassC_ControlFlowBreaking");
      for (const symbol of ["orders.getOrder", "order.reviewed"]) {
        assert.ok(diff.diagnostics.some((d) => d.code === "PREMIER_E403" && d.message.includes(symbol)), JSON.stringify(diff.diagnostics));
      }
    }
    fs.writeFileSync(file, src.replace('auth: "authenticated", ', ""));
    const unauthorized = generateLockfile(file, path.join(dir, "missing-auth.lock"));
    assert.equal(unauthorized.ok, false);
    assert.ok(unauthorized.diagnostics.some((d) => d.code === "PREMIER_E306"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("same-layout upgrades use the compiler and lockfile's typed contract after eviction", async () => {
  const dir = makeTempDir("premier-typed-resume-");
  const rt = await createTestRuntime();
  try {
    const compile = async (version: string, annotation: string, init: string) => {
      const src = `export const Price = premier.durable({ name: "price" }, async (ctx) => {
        const total${annotation} = await ctx.step("quote", () => ${init});
        await ctx.sleep("hold", "1h");
        return total;
      });`;
      const file = path.join(dir, version + ".ts");
      const lock = path.join(dir, version + ".lock");
      fs.writeFileSync(file, src);
      const generated = generateLockfile(file, lock);
      assert.equal(generated.ok, true, JSON.stringify(generated.diagnostics));
      const wf = (await load(src)).Price;
      const hash = JSON.parse(fs.readFileSync(lock, "utf8")).workflows.price.functionHash;
      assert.equal(wf.functionHash, hash);
      return { wf, hash, lock };
    };
    const previous = await compile("old", ": number", "42");
    const next = await compile("new", ": string", '"99"');
    // A pre-typed compiler emitted this exact contract for the same frame, regardless
    // of the annotation. An opaque step still uses that original shape-only plan.
    const legacy = await compile("legacy", "", "42 as unknown");
    assert.equal(legacy.hash, "fn1:6774271926a4b47fa3b2f415005939d9b66021abc5dbe1459a30355fe2aa7daa");
    const oldLock = JSON.parse(fs.readFileSync(previous.lock, "utf8"));
    oldLock.workflows.price.functionHash = legacy.hash;
    fs.writeFileSync(legacy.lock, JSON.stringify(oldLock));
    assert.equal(fixLockfile(legacy.lock, legacy.lock).ok, true);
    assert.equal(diffLockfiles(previous.lock, legacy.lock).data.overallClass, "ClassB_TransformRequired");
    assert.equal(diffLockfiles(next.lock, previous.lock).data.overallClass, "ClassB_TransformRequired");
    assert.notEqual(previous.hash, next.hash);
    assert.notEqual(previous.wf.replayPlanHash, next.wf.replayPlanHash);
    const numeric = await compile("inferred-number", "", "123");
    const text = await compile("inferred-string", "", '"99"');
    assert.equal(numeric.hash, previous.hash);
    assert.equal(text.hash, next.hash);
    const changes = diffLockfiles(text.lock, numeric.lock);
    assert.equal(changes.data.overallClass, "ClassB_TransformRequired");
    assert.ok(changes.diagnostics.some((d) => d.message.includes("live slot `total`")));
    const oldExecution = await rt.start(legacy.wf, {});
    const h = await rt.start(previous.wf, {});
    assert.equal(h.status()?.waitKind, "Sleep");
    await rt.simulateEviction(h);
    rt.runtime.register(next.wf);
    await rt.clock.advance("2h");
    await rt.runtime.driveTurn(oldExecution.executionId);
    assert.equal(oldExecution.status()?.error?.code, "PREMIER_E_VERSION_MISMATCH");
    await rt.runtime.driveTurn(h.executionId);
    assert.equal(h.status()?.error?.code, "PREMIER_E_VERSION_MISMATCH");
    rt.runtime.registerUpgradeLens(premier.upgrade(
      { workflow: "price", from: previous.hash, to: next.hash },
      (frame: Record<string, unknown>) => ({ ...frame, total: String(frame.total) }),
    ));
    const done = await rt.runtime.driveTurn(h.executionId);
    assert.equal(done?.status, "COMPLETED");
    assert.equal(done?.result, "42");
    rt.runtime.registerUpgradeLens(premier.upgrade(
      { workflow: "price", from: legacy.hash, to: previous.hash },
      (frame: Record<string, unknown>) => frame,
    ));
    const resumed = await rt.runtime.driveTurn(oldExecution.executionId);
    assert.equal(resumed?.status, "COMPLETED");
    assert.equal(resumed?.result, "42");
  } finally {
    rt.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0008 runtime: Class B pure forward upgrade lens migrates live slots & relocates PC across eviction", async () => {
  const log: string[] = [];
  const v1Src = `
export const Order = premier.durable({ name: "upgrade-order" }, async (ctx, req) => {
  const a = await ctx.step("reserve", () => { log.push("v1:reserve"); return req.n + 1; });
  await ctx.sleep("cool-off", "1h");
  const b = await ctx.step("charge", () => { log.push("v1:charge"); return a * 10; });
  return { version: 1, total: b };
});
`;
  // V2 inserts a new step BEFORE "cool-off" (shifting its PC & resume_pc) AND renames/reshapes live slot `a` -> `reserved`.
  const v2Src = `
export const Order = premier.durable({ name: "upgrade-order" }, async (ctx, req) => {
  const r0 = await ctx.step("reserve", () => { log.push("v2:reserve"); return req.n + 1; });
  await ctx.step("audit", () => { log.push("v2:audit"); return "ok"; });
  const reserved = { cents: r0 * 100 };
  await ctx.sleep("cool-off", "1h");
  const b = await ctx.step("charge", () => { log.push("v2:charge"); return reserved.cents + 5; });
  return { version: 2, total: b };
});
`;

  const v1 = (await load(v1Src, { log })).Order;
  const v2 = (await load(v2Src, { log })).Order;
  assert.notEqual(v1.replayPlanHash, v2.replayPlanHash);

  const events: PremierLifecycleEvent[] = [];
  const rt = await createTestRuntime({
    lifecycleEvents: "all",
    onLifecycleEvent: (e) => events.push(e),
  });

  const h = await rt.start(v1, { n: 4 });
  assert.equal(h.status()?.waitKind, "Sleep");
  assert.deepEqual(log, ["v1:reserve"]);

  // Cold eviction + deploy V2 WITHOUT lens -> blocks cleanly with PREMIER_E_VERSION_MISMATCH
  await rt.simulateEviction(h);
  rt.runtime.register(v2);
  await rt.clock.advance("2h");
  await rt.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.status, "BLOCKED");
  assert.equal(h.status()?.error?.code, "PREMIER_E_VERSION_MISMATCH");

  // Register pure forward upgrade lens -> unblocks, upgrades frame atomically, resumes at V2's "cool-off" resume_pc!
  const lens = premier.upgrade(
    { workflow: "upgrade-order", from: v1.replayPlanHash!, to: v2.replayPlanHash! },
    (oldState: Record<string, unknown>, meta) => {
      assert.equal(meta.label, "cool-off");
      return { ...oldState, reserved: { cents: Number(oldState.a) * 100 } };
    },
  );
  rt.runtime.registerUpgradeLens(lens);

  const done = await rt.runtime.driveTurn(h.executionId);
  assert.equal(done?.status, "COMPLETED");
  assert.deepEqual(done?.result, { version: 2, total: 505 });
  assert.deepEqual(log, ["v1:reserve", "v2:charge"], "neither v2:reserve nor v2:audit re-ran");
  assert.ok(events.some((e) => e.type === "frame_upgraded" && e.label === "cool-off"));
  rt.close();
});

test("ADR-0008 runtime: transitive V1 -> V2 -> V3 lens chain with injective labelMap on waitEvent", async () => {
  const v1Src = `
export const Flow = premier.durable({ name: "chain-flow" }, async (ctx, req) => {
  const score = await ctx.step("score", () => req.base + 10);
  const decision = await ctx.waitEvent("wait-v1", "approval");
  return { v: 1, score, decision };
});
`;
  const v2Src = `
export const Flow = premier.durable({ name: "chain-flow" }, async (ctx, req) => {
  const points = await ctx.step("score", () => req.base + 10);
  const decision = await ctx.waitEvent("wait-v2", "approval");
  return { v: 2, points, decision };
});
`;
  const v3Src = `
export const Flow = premier.durable({ name: "chain-flow" }, async (ctx, req) => {
  const risk = await ctx.step("score", () => ({ level: req.base }));
  const decision = await ctx.waitEvent("wait-v3", "approval");
  return { v: 3, level: risk.level, approved: decision.ok };
});
`;
  const v1 = (await load(v1Src)).Flow;
  const v2 = (await load(v2Src)).Flow;
  const v3 = (await load(v3Src)).Flow;

  const lens12 = premier.upgrade(
    { workflow: "chain-flow", from: v1.replayPlanHash!, to: v2.replayPlanHash!, labelMap: { "wait-v1": "wait-v2" } },
    (s: Record<string, unknown>) => ({ ...s, points: Number(s.score) * 2 }),
  );
  const lens23 = premier.upgrade(
    { workflow: "chain-flow", from: v2.replayPlanHash!, to: v3.replayPlanHash!, labelMap: { "wait-v2": "wait-v3" } },
    (s: Record<string, unknown>) => ({ ...s, risk: { level: `P${s.points}` } }),
  );

  const rt = await createTestRuntime({ upgradeLenses: [lens12, lens23] });
  const h = await rt.start(v1, { base: 5 });
  assert.equal(h.status()?.waitKind, "WaitEvent");

  await rt.simulateEviction(h);
  rt.runtime.register(v3);
  await rt.deliverEvent(h, "approval", { ok: true });

  const result = await h.result<{ v: number; level: string; approved: boolean }>();
  assert.deepEqual(result, { v: 3, level: "P30", approved: true });
  rt.close();
});

test("ADR-0008 runtime: forward lens hydrates >512 KiB encrypted R2 spillover blob and re-spills cleanly", async () => {
  const v1Src = `
export const BigWf = premier.durable({ name: "big-upgrade" }, async (ctx, req) => {
  const blob = await ctx.step("make", () => {
    const out = new Uint8Array(req.size);
    for (let i = 0; i < out.length; i++) out[i] = (i * 73 + (i >> 3) * 19 + 17) & 0xff;
    return out;
  });
  await ctx.sleep("hold", "1h");
  return { len: blob.byteLength };
});
`;
  const v2Src = `
export const BigWf = premier.durable({ name: "big-upgrade" }, async (ctx, req) => {
  const payload = await ctx.step("make", () => ({ data: new Uint8Array(req.size), tag: "v2" }));
  await ctx.sleep("hold", "1h");
  return { len: payload.data.byteLength, first: payload.data[0], tag: payload.tag };
});
`;
  const v1 = (await load(v1Src)).BigWf;
  const v2 = (await load(v2Src)).BigWf;
  const blobStore = createInMemoryBlobStore();
  const keyBytes = new Uint8Array(32).fill(7);

  const rt = await createTestRuntime({
    blobStore,
    spilloverThresholdBytes: 4096,
    jurisdiction: "eu",
    spilloverEncryption: {
      cellId: "eu-cell-1",
      jurisdiction: "eu",
      bucketName: "PREMIER_BLOBS_EU",
      activeKid: 1,
      keys: { 1: keyBytes },
    },
    upgradeLenses: [
      premier.upgrade(
        { workflow: "big-upgrade", from: v1.replayPlanHash!, to: v2.replayPlanHash! },
        (s: Record<string, unknown>) => {
          const oldBytes = s.blob as Uint8Array;
          const next = new Uint8Array(oldBytes.byteLength + 1);
          next[0] = 99;
          next.set(oldBytes, 1);
          return { payload: { data: next, tag: "migrated" } };
        },
      ),
    ],
  });

  const h = await rt.start(v1, { size: 600_000 });
  assert.equal(h.status()?.waitKind, "Sleep");
  assert.ok(blobStore.size >= 1, "V1 frame spilled to encrypted R2 store");

  await rt.simulateEviction(h);
  rt.runtime.register(v2);
  await rt.clock.advance("2h");

  const out = await h.result<{ len: number; first: number; tag: string }>();
  assert.deepEqual(out, { len: 600_001, first: 99, tag: "migrated" });
  rt.close();
});

test("ADR-0008 runtime: fail-closed guards reject async lenses, secret leaks, missing Saga handlers, and cyclic graphs", async () => {
  const v1Src = `
export const Guarded = premier.durable({ name: "guarded-wf" }, async (ctx, req) => {
  const v = await ctx.step("s1", { run: () => req.x, compensate: () => {} });
  await ctx.sleep("wait", "1h");
  return v;
});
`;
  const v2NoCompSrc = `
export const Guarded = premier.durable({ name: "guarded-wf" }, async (ctx, req) => {
  const renamed = await ctx.step("s1", () => req.x);
  await ctx.sleep("wait", "1h");
  return renamed;
});
`;
  const v1 = (await load(v1Src)).Guarded;
  const v2 = (await load(v2NoCompSrc)).Guarded;

  // 1. Registration validation: self-loop, non-injective labelMap, and cycle detection.
  const rtVal = await createTestRuntime();
  assert.throws(
    () => rtVal.runtime.registerUpgradeLens(premier.upgrade({ workflow: "w", from: "a", to: "a" }, (s) => s)),
    /PREMIER_E_INVALID_UPGRADE_LENS/,
  );
  assert.throws(
    () =>
      rtVal.runtime.registerUpgradeLens(
        premier.upgrade({ workflow: "w", from: "a", to: "b", labelMap: { x: "same", y: "same" } }, (s) => s),
      ),
    /PREMIER_E_INVALID_UPGRADE_LENS/,
  );
  rtVal.runtime.registerUpgradeLens(premier.upgrade({ workflow: "w", from: "a", to: "b" }, (s) => s));
  assert.throws(
    () => rtVal.runtime.registerUpgradeLens(premier.upgrade({ workflow: "w", from: "b", to: "a" }, (s) => s)),
    /PREMIER_E_INVALID_UPGRADE_LENS/,
  );
  rtVal.close();

  // 2. Missing active Saga compensation handler in target build -> fail-closed PREMIER_E_UPGRADE_FAILED, V1 untouched!
  const rtSaga = await createTestRuntime({
    upgradeLenses: [
      premier.upgrade({ workflow: "guarded-wf", from: v1.replayPlanHash!, to: v2.replayPlanHash! }, (s: any) => ({ renamed: s.v })),
    ],
  });
  const h1 = await rtSaga.start(v1, { x: 42 });
  await rtSaga.simulateEviction(h1);
  rtSaga.runtime.register(v2);
  await rtSaga.clock.advance("2h");
  await rtSaga.runtime.driveTurn(h1.executionId);
  assert.equal(h1.status()?.status, "BLOCKED");
  assert.equal(h1.status()?.error?.code, "PREMIER_E_UPGRADE_FAILED");
  // Rolling back to V1 still completes cleanly because V1 frame was untouched!
  rtSaga.runtime.register(v1);
  const res1 = await rtSaga.runtime.driveTurn(h1.executionId);
  assert.equal(res1?.status, "COMPLETED");
  assert.equal(res1?.result, 42);
  rtSaga.close();

  // 3. Async / Promise-returning lens -> blocked with PREMIER_E_UPGRADE_LENS_ASYNC!
  const v1Simple = (
    await load(`
export const Simple = premier.durable({ name: "simple-wf" }, async (ctx, req) => {
  const a = await ctx.step("s1", () => req.x);
  await ctx.sleep("wait", "1h");
  return a;
});
`)
  ).Simple;
  const v2Simple = (
    await load(`
export const Simple = premier.durable({ name: "simple-wf" }, async (ctx, req) => {
  const b = await ctx.step("s1", () => req.x);
  await ctx.sleep("wait", "1h");
  return b;
});
`)
  ).Simple;
  const rtAsync = await createTestRuntime({
    upgradeLenses: [
      premier.upgrade(
        { workflow: "simple-wf", from: v1Simple.replayPlanHash!, to: v2Simple.replayPlanHash! },
        (async (s: any) => ({ b: s.a })) as unknown as (s: Record<string, unknown>) => Record<string, unknown>,
      ),
    ],
  });
  const h2 = await rtAsync.start(v1Simple, { x: 9 });
  await rtAsync.simulateEviction(h2);
  rtAsync.runtime.register(v2Simple);
  await rtAsync.clock.advance("2h");
  await rtAsync.runtime.driveTurn(h2.executionId);
  assert.equal(h2.status()?.status, "BLOCKED");
  assert.equal(h2.status()?.error?.code, "PREMIER_E_UPGRADE_LENS_ASYNC");
  rtAsync.close();

  // 4. Lens returning a Secret instance -> blocked fail-closed (never writes secret to SQLite, V1 untouched!)
  const rtSec = await createTestRuntime({
    upgradeLenses: [
      premier.upgrade(
        { workflow: "simple-wf", from: v1Simple.replayPlanHash!, to: v2Simple.replayPlanHash! },
        () => ({ b: new Secret("sk-live-do-not-persist") }),
      ),
    ],
  });
  const h3 = await rtSec.start(v1Simple, { x: 77 });
  await rtSec.simulateEviction(h3);
  rtSec.runtime.register(v2Simple);
  await rtSec.clock.advance("2h");
  await rtSec.runtime.driveTurn(h3.executionId);
  assert.equal(h3.status()?.status, "BLOCKED");
  assert.match(String(h3.status()?.error?.code ?? ""), /PREMIER_E/);
  // Roll back to V1 -> still completes cleanly because bad lens never mutated SQLite!
  rtSec.runtime.register(v1Simple);
  const res3 = await rtSec.runtime.driveTurn(h3.executionId);
  assert.equal(res3?.status, "COMPLETED");
  assert.equal(res3?.result, 77);
  rtSec.close();
});

test("ADR-0008/0018 audit regressions: P0 READY fiber fail-closed, P1 fn1: lens parity, P1 Join child fiber guard, P2 wildcard cycle", async () => {
  const crash = () => {
    throw Object.assign(new Error("crash"), { code: "INJECTED_CRASH" });
  };

  // 1. P0-1: READY fiber with pc > 0 after `after-wake:s1` crash MUST fail closed when no pcMap is given (never silently skip step `b`!)
  const log: string[] = [];
  const v1 = (
    await load(
      `
export const ReadyWf = premier.durable({ name: "ready-upgrade" }, async (ctx) => {
  await ctx.step("a", () => { log.push("v1:a"); });
  await ctx.sleep("s1", "1h");
  await ctx.step("b", () => { log.push("v1:b"); });
  await ctx.sleep("s2", "1h");
  return { v: 1 };
});
`,
      { log },
    )
  ).ReadyWf;
  const v2 = (
    await load(
      `
export const ReadyWf = premier.durable({ name: "ready-upgrade" }, async (ctx) => {
  await ctx.sleep("s1", "1h");
  await ctx.step("b", () => { log.push("v2:b"); });
  await ctx.sleep("s2", "1h");
  return { v: 2 };
});
`,
      { log },
    )
  ).ReadyWf;

  // P1-2: compiled workflows carry `functionHash` (`fn1:...`) matching `types.lock`, and runtime accepts `fn1:` lenses!
  assert.match(v1.functionHash ?? "", /^fn1:[0-9a-f]{64}$/);
  assert.match(v2.functionHash ?? "", /^fn1:[0-9a-f]{64}$/);

  const rtReady = await createTestRuntime();
  const h = await rtReady.start(v1, {});
  rtReady.setCrashHook("after-wake:s1", crash);
  try {
    await rtReady.clock.advance("2h");
  } catch {
    // injected crash right after waking s1 -> root fiber is READY with pc > 0 and wait_label = NULL
  }
  const fibBefore = rtReady.storage.get(`SELECT status, pc, wait_kind FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [h.executionId]);
  assert.equal(fibBefore?.status, "READY");
  assert.ok(Number(fibBefore?.pc) > 0);
  assert.equal(fibBefore?.wait_kind, null);

  rtReady.runtime.crashHooks.clear();
  rtReady.runtime.register(v2);
  // Register lens using `fn1:` functionHash without pcMap -> MUST fail closed instead of silently skipping step `b`!
  rtReady.runtime.registerUpgradeLens(
    premier.upgrade({ workflow: "ready-upgrade", from: v1.functionHash!, to: v2.functionHash! }, (s) => s),
  );
  await rtReady.runtime.driveTurn(h.executionId);
  assert.equal(h.status()?.status, "BLOCKED");
  assert.equal(h.status()?.error?.code, "PREMIER_E_UPGRADE_FAILED");
  assert.deepEqual(log, ["v1:a"], "step b must NOT be skipped and v2 must NOT run");
  rtReady.close();

  // 2. P1-2: a lens registered with `fn1:` functionHash upgrades a parked Sleep execution cleanly at runtime!
  const logFn1: string[] = [];
  const fn1V1 = (
    await load(
      `
export const Fn1Wf = premier.durable({ name: "fn1-parity" }, async (ctx, req) => {
  const x = await ctx.step("prep", () => req.v);
  await ctx.sleep("hold", "1h");
  return { x };
});
`,
      { log: logFn1 },
    )
  ).Fn1Wf;
  const fn1V2 = (
    await load(
      `
export const Fn1Wf = premier.durable({ name: "fn1-parity" }, async (ctx, req) => {
  const y = await ctx.step("prep", () => req.v);
  await ctx.sleep("hold", "1h");
  return { y };
});
`,
      { log: logFn1 },
    )
  ).Fn1Wf;
  const rtFn1 = await createTestRuntime({
    upgradeLenses: [
      premier.upgrade({ workflow: "fn1-parity", from: fn1V1.functionHash!, to: fn1V2.functionHash! }, (s: any) => ({ y: Number(s.x) * 3 })),
    ],
  });
  const hFn1 = await rtFn1.start(fn1V1, { v: 7 });
  await rtFn1.simulateEviction(hFn1);
  rtFn1.runtime.register(fn1V2);
  await rtFn1.clock.advance("2h");
  assert.deepEqual(await hFn1.result(), { y: 21 });
  rtFn1.close();

  // 3. P1-8: Join with active child fibers MUST fail closed with PREMIER_E_UPGRADE_FAILED even when cp.pc === oldPc!
  const joinV1 = (
    await load(`
export const JoinWf = premier.durable({ name: "join-upgrade" }, async (ctx, req) => {
  const a = await ctx.step("init", () => req.v);
  const res = await ctx.all([ctx.sleep("c1", "1h"), ctx.sleep("c2", "2h")]);
  return { a, res };
});
`)
  ).JoinWf;
  const joinV2 = (
    await load(`
export const JoinWf = premier.durable({ name: "join-upgrade" }, async (ctx, req) => {
  const b = await ctx.step("init", () => req.v);
  const res = await ctx.all([ctx.sleep("c1", "1h"), ctx.sleep("c2", "2h")]);
  return { b, res };
});
`)
  ).JoinWf;
  const rtJoin = await createTestRuntime({
    upgradeLenses: [
      premier.upgrade({ workflow: "join-upgrade", from: joinV1.functionHash!, to: joinV2.functionHash! }, (s: any) => ({ b: s.a })),
    ],
  });
  const hJoin = await rtJoin.start(joinV1, { v: 5 });
  assert.equal(hJoin.status()?.waitKind, "Join");
  await rtJoin.simulateEviction(hJoin);
  rtJoin.runtime.register(joinV2);
  await rtJoin.clock.advance("3h");
  await rtJoin.runtime.driveTurn(hJoin.executionId);
  assert.equal(hJoin.status()?.status, "BLOCKED");
  assert.equal(hJoin.status()?.error?.code, "PREMIER_E_UPGRADE_FAILED");
  rtJoin.close();

  // 4. P2-14: wildcard `*` cycle check rejects `w: a->b` followed by `*: b->a`!
  const rtWild = await createTestRuntime();
  rtWild.runtime.registerUpgradeLens(premier.upgrade({ workflow: "w", from: "h1", to: "h2" }, (s) => s));
  assert.throws(
    () => rtWild.runtime.registerUpgradeLens(premier.upgrade({ from: "h2", to: "h1" }, (s) => s)),
    /PREMIER_E_INVALID_UPGRADE_LENS/,
  );
  rtWild.close();

  // 5. P0-A: lens chain V1->V2 (no pcMap) + V2->V3 (identity pcMap) on READY fiber pc>0 MUST fail closed (never apply V2->V3 pcMap to V1's PC!)
  const chainLog: string[] = [];
  const chV1 = (
    await load(
      `
export const ChainReady = premier.durable({ name: "chain-ready" }, async (ctx) => {
  await ctx.step("a", () => { chainLog.push("v1:a"); });
  await ctx.sleep("s1", "1h");
  await ctx.step("b", () => { chainLog.push("v1:b"); });
  await ctx.sleep("s2", "1h");
  await ctx.step("c", () => { chainLog.push("v1:c"); });
  return { v: 1 };
});
`,
      { chainLog },
    )
  ).ChainReady;
  const chV2 = (
    await load(
      `
export const ChainReady = premier.durable({ name: "chain-ready" }, async (ctx) => {
  await ctx.sleep("s1", "1h");
  await ctx.step("b", () => { chainLog.push("v2:b"); });
  await ctx.sleep("s2", "1h");
  await ctx.step("c", () => { chainLog.push("v2:c"); });
  return { v: 2 };
});
`,
      { chainLog },
    )
  ).ChainReady;
  const chV3 = (
    await load(
      `
export const ChainReady = premier.durable({ name: "chain-ready" }, async (ctx) => {
  await ctx.sleep("s1", "1h");
  await ctx.step("b", () => { chainLog.push("v3:b"); });
  await ctx.sleep("s2", "1h");
  await ctx.step("c", () => { chainLog.push("v3:c"); });
  await ctx.step("d", () => { chainLog.push("v3:d"); });
  return { v: 3 };
});
`,
      { chainLog },
    )
  ).ChainReady;

  const rtChain = await createTestRuntime();
  const hCh = await rtChain.start(chV1, {});
  rtChain.setCrashHook("after-wake:s1", crash);
  try {
    await rtChain.clock.advance("2h");
  } catch {
    // injected crash right after waking s1 -> READY fiber at V1 pc=2
  }
  rtChain.runtime.crashHooks.clear();
  rtChain.runtime.register(chV3);
  rtChain.runtime.registerUpgradeLens(
    premier.upgrade({ workflow: "chain-ready", from: chV1.functionHash!, to: chV2.functionHash! }, (s) => s),
  );
  rtChain.runtime.registerUpgradeLens(
    premier.upgrade(
      { workflow: "chain-ready", from: chV2.functionHash!, to: chV3.functionHash!, pcMap: { 0: 0, 1: 1, 2: 2, 3: 3, 4: 4 } },
      (s) => s,
    ),
  );
  await rtChain.runtime.driveTurn(hCh.executionId);
  assert.equal(hCh.status()?.status, "BLOCKED");
  assert.equal(hCh.status()?.error?.code, "PREMIER_E_UPGRADE_FAILED");
  assert.deepEqual(chainLog, ["v1:a"], "step b must NOT be skipped via partial chain pcMap");
  rtChain.close();
});
