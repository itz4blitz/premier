// SPDX-License-Identifier: MIT OR Apache-2.0
// Mandatory v0.1 End-to-End Vertical Slice Acceptance Suite (VS-01..VS-10 + Hero Demo + Client/CLI/Vite/AI/continueAsNew)
// Compiles REAL TypeScript via native Rust `premier-compile` and runs on real Node 24 `node:sqlite`!

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { checkFile, compileFile, emitCloudflareConfig, inspectFile } from "../../../packages/cli/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { durableGenerate } from "../../../packages/ai/src/index.ts";
import { createPremierClient, PremierRpcError, type StandardSchemaV1 } from "../../../packages/client/src/index.ts";
import { scaffoldProject } from "../../../packages/create-premier/src/index.ts";
import { SCHEMA_VERSION, type CompiledWorkflow } from "../../../packages/runtime/src/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// Premier source imports need a relative path even if Windows TEMP is on another drive.
const fixtureRoot = path.join(REPO_ROOT, "target");
fs.mkdirSync(fixtureRoot, { recursive: true });
const TMP_DIR = fs.mkdtempSync(path.join(fixtureRoot, "premier-vs-e2e-"));

test.after(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

async function compileAndLoad(name: string, tsSource: string, bindings: Record<string, unknown> = {}) {
  const srcPath = path.join(TMP_DIR, `${name}.ts`);
  const outPath = path.join(TMP_DIR, `${name}.compiled.ts`);
  // The source imports what the test supplies from a sibling module. The import goes last so
  // source positions do not move, and the compiled output is loaded exactly as emitted.
  const key = `__premier_bind_${name}_${Math.random().toString(36).slice(2)}`;
  (globalThis as Record<string, unknown>)[key] = bindings;
  const hasDurableGenerate = Object.prototype.hasOwnProperty.call(bindings, "durableGenerate");
  const names = Object.keys(bindings).filter((k) => k !== "durableGenerate");
  if (names.length) {
    fs.writeFileSync(
      path.join(TMP_DIR, `${name}.bindings.ts`),
      names.map((k) => `export const ${k} = (globalThis as any)[${JSON.stringify(key)}].${k};`).join("\n"),
      "utf8",
    );
  }
  const aiPath = path.resolve(REPO_ROOT, "packages/ai/src/index.ts");
  const aiSpec = path.relative(TMP_DIR, aiPath).replace(/\\/g, "/");
  const dgImport = hasDurableGenerate ? `\nimport { durableGenerate } from "${aiSpec}";\n` : "";
  const bindingImport = names.length ? `\nimport { ${names.join(", ")} } from "./${name}.bindings.ts";\n` : "";
  fs.writeFileSync(srcPath, tsSource + dgImport + bindingImport, "utf8");

  const res = compileFile(srcPath, outPath);
  assert.equal(res.ok, true, `Rust compiler rejected ${name}.ts: ${JSON.stringify(res.diagnostics)}`);

  const mod = (await import(pathToFileURL(outPath).href)) as Record<string, CompiledWorkflow>;
  return { mod, meta: res.data.functions, srcPath, outPath };
}

// Normal runs check correctness once. Measure five fresh runtimes in the isolated CI step.
function latencyTest(name: string, run: (sample: number) => Promise<Record<string, number>>) {
  test(name, async t => {
    if (process.env.PREMIER_CHECK_LATENCY !== "1") {
      await run(0);
      return;
    }
    const samples = [];
    for (let i = 0; i < 5; i++) samples.push(await run(i));
    for (const metric of Object.keys(samples[0])) {
      const times = samples.map(s => s[metric]).sort((a, b) => a - b);
      const budget = metric === "coldStartAndResume" ? (process.env.CI ? 150 : 60) : (process.env.CI ? 100 : 20);
      t.diagnostic(`${metric} (ms): ${times.map(ms => ms.toFixed(2)).join(", ")}`);
      assert.ok(times[2] < budget, `${metric} median exceeded ${budget}ms: ${times[2].toFixed(2)}ms`);
    }
  });
}

latencyTest("VS-01: crash mid-ctx.step recovery & O(1) resume (zero replay)", async sample => {
  let chargeCalls = 0;
  let shipCalls = 0;
  const { mod } = await compileAndLoad(
    "vs01-" + sample,
    `
    export const OrderFlow = premier.durable({ name: "vs01-order" }, async (ctx, req) => {
      const c = await ctx.step("charge", () => api.charge(req.id));
      const s = await ctx.step("ship", () => api.ship(req.id));
      return { charged: c.ok, shipped: s.ok };
    });
    `,
    {
      api: {
        charge: () => { chargeCalls++; return { ok: true }; },
        ship: () => { shipCalls++; return { ok: true }; },
      },
    },
  );

  const t0 = performance.now();
  const rt = await createTestRuntime();
  rt.setCrashHook("after-step:charge", () => {
    throw Object.assign(new Error("Simulated isolate crash after charge"), { code: "INJECTED_CRASH" });
  });

  const handle = await rt.start(mod.OrderFlow, { id: "ord_1" });
  assert.equal(chargeCalls, 1);
  assert.equal(shipCalls, 0);

  const tResume = performance.now();
  await rt.simulateEviction(handle);
  const result = await handle.result();
  const resumeMs = performance.now() - tResume;
  const elapsedMs = performance.now() - t0;

  assert.deepEqual(result, { charged: true, shipped: true });
  assert.equal(chargeCalls, 1, "charge step MUST NOT replay after eviction!");
  assert.equal(shipCalls, 1);
  rt.close();
  return { resume: resumeMs, coldStartAndResume: elapsedMs };
});

test("VS-02: ctx.sleep('7d') virtual clock & $0 idle billing (wakeCount=2, polls=0)", async () => {
  const { mod } = await compileAndLoad(
    "vs02",
    `
    export const SleepFlow = premier.durable({ name: "vs02-sleep" }, async (ctx) => {
      await ctx.sleep("cooldown", "7d");
      return { wokeUp: true };
    });
    `,
  );

  const rt = await createTestRuntime();
  const t0 = rt.clock.now();
  const handle = await rt.start(mod.SleepFlow, {});
  assert.equal(handle.status()?.status, "RUNNING");
  assert.equal(handle.status()?.wakeAtMs, t0 + 7 * 86_400_000);

  await rt.clock.advance("7d");
  assert.deepEqual(await handle.result(), { wokeUp: true });
  const m = rt.metrics(handle);
  assert.equal(m.wakeCount, 2);
  assert.equal(m.intermediateAlarmPolls, 0);
  rt.close();
});

test("VS-03: ctx.waitEvent HITL + eviction + Standard Schema edge rejection + timeout", async () => {
  const { mod } = await compileAndLoad(
    "vs03",
    `
    export const ApprovalFlow = premier.durable({ name: "vs03-approval" }, async (ctx) => {
      const decision = await ctx.waitEvent("await-mgr", "manager-approval", { timeout: "7d" });
      return { approved: decision.approved, by: decision.managerId };
    });
    `,
  );

  const ApprovalSchema: StandardSchemaV1<{ approved: boolean; managerId: string }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate(val: unknown) {
        const o = val as { approved?: unknown; managerId?: unknown } | null;
        if (o && typeof o.approved === "boolean" && typeof o.managerId === "string") {
          return { value: { approved: o.approved, managerId: o.managerId } };
        }
        return { issues: [{ message: "Invalid approval payload" }] };
      },
    },
  };

  const rtA = await createTestRuntime();
  const hA = await rtA.start(mod.ApprovalFlow, {});
  await rtA.clock.advance("3d");
  await rtA.simulateEviction(hA);
  const wakesBeforeBad = rtA.metrics(hA).wakeCount;

  await assert.rejects(
    () => rtA.deliverEvent(hA, "manager-approval", { wrong: true }, ApprovalSchema),
    (e: unknown) => e instanceof PremierRpcError && e.status === 400,
  );
  assert.equal(rtA.metrics(hA).wakeCount, wakesBeforeBad, "Invalid schema MUST NOT wake DO!");

  await rtA.deliverEvent(hA, "manager-approval", { approved: true, managerId: "mgr_7" }, ApprovalSchema);
  assert.deepEqual(await hA.result(), { approved: true, by: "mgr_7" });
  rtA.close();

  const rtB = await createTestRuntime();
  const hB = await rtB.start(mod.ApprovalFlow, {});
  await rtB.clock.advance("7d");
  await assert.rejects(() => hB.result(), (e: unknown) => (e as { code?: string }).code === "PREMIER_E_WAIT_TIMEOUT");
  rtB.close();
});

test("VS-04: Saga LIFO rollback under CANCEL skips catch {}, runs finally, survives crash mid-rollback", async () => {
  const log: string[] = [];
  const { mod } = await compileAndLoad(
    "vs04",
    `
    export const SagaFlow = premier.durable({ name: "vs04-saga" }, async (ctx) => {
      try {
        await ctx.step("A", { run: () => "a", compensate: () => log.push("compensate:A") });
        await ctx.step("B", { run: () => "b", compensate: () => log.push("compensate:B") });
        await ctx.step("C", { run: () => "c", compensate: () => log.push("compensate:C") });
        ctx.onRollback("C", () => log.push("onRollback:C"));
        await ctx.sleep("park", "1h");
      } catch (err) {
        log.push("CATCH_SHOULD_BE_SKIPPED");
      } finally {
        log.push("finally:ran");
      }
    });
    `,
    { log },
  );

  const rt = await createTestRuntime();
  const handle = await rt.start(mod.SagaFlow, {});

  rt.setCrashHook("after-comp:compensate:B", () => {
    throw Object.assign(new Error("Crash mid-rollback!"), { code: "INJECTED_CRASH" });
  });

  await rt.cancel(handle);
  assert.deepEqual(log, ["finally:ran", "onRollback:C", "compensate:C", "compensate:B"]);

  await rt.simulateEviction(handle);
  assert.deepEqual(log, ["finally:ran", "onRollback:C", "compensate:C", "compensate:B", "compensate:A"]);
  assert.equal(log.includes("CATCH_SHOULD_BE_SKIPPED"), false, "CANCEL (t:4) MUST skip catch {}!");
  assert.equal(handle.status()?.status, "CANCELLED");
  rt.close();
});

test("VS-05: Secret<T> live across suspension & ctx.step return rejected with PREMIER_E301; SecretRef passes", () => {
  const bad1 = path.join(TMP_DIR, "vs05-bad1.ts");
  fs.writeFileSync(
    bad1,
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const raw = new Secret("sk_live");
      await ctx.sleep("w", "1m");
      return raw.expose();
    });`,
  );
  const r1 = checkFile(bad1);
  assert.equal(r1.ok, false);
  assert.ok(r1.diagnostics.some((d) => d.code === "PREMIER_E301"));

  const bad2 = path.join(TMP_DIR, "vs05-bad2.ts");
  fs.writeFileSync(
    bad2,
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const s = await ctx.step("get", () => new Secret("sk_live"));
      return s;
    });`,
  );
  const r2 = checkFile(bad2);
  assert.equal(r2.ok, false);
  assert.ok(r2.diagnostics.some((d) => d.code === "PREMIER_E301"));

  const good = path.join(TMP_DIR, "vs05-good.ts");
  fs.writeFileSync(
    good,
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const keyRef = ctx.secret("STRIPE_KEY");
      await ctx.sleep("w", "1m");
      return await ctx.step("pay", ({ secret }) => pay(secret(keyRef)));
    });`,
  );
  assert.equal(checkFile(good).ok, true);
});

test("VS-06: Non-Storable closure & ReadableStream across suspension rejected with PREMIER_E301", () => {
  const bad = path.join(TMP_DIR, "vs06-bad.ts");
  fs.writeFileSync(
    bad,
    `export const W = premier.durable({ name: "w" }, async (ctx) => {
      const fn = (x: number) => x * 2;
      const stream = new ReadableStream();
      const v = await ctx.step("s", () => 1);
      return { v: fn(v), stream };
    });`,
  );
  const r = checkFile(bad);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.code === "PREMIER_E301" && d.message.includes("fn")));
  assert.ok(r.diagnostics.some((d) => d.code === "PREMIER_E301" && d.message.includes("stream")));
});

test("VS-07: ctx.uuid() deterministic across crash via _premier_fibers.rng_seq", async () => {
  const observed: string[] = [];
  const { mod } = await compileAndLoad(
    "vs07",
    `
    export const UuidFlow = premier.durable({ name: "vs07-uuid" }, async (ctx) => {
      const id1 = ctx.uuid();
      await ctx.step("s1", () => { observed.push(id1); return id1; });
      const id2 = ctx.uuid();
      return { id1, id2 };
    });
    `,
    { observed },
  );

  const rt = await createTestRuntime();
  rt.setCrashHook("before-step:s1", () => {
    throw Object.assign(new Error("Crash right before s1!"), { code: "INJECTED_CRASH" });
  });

  const handle = await rt.start(mod.UuidFlow, {});
  assert.equal(observed.length, 0);

  await rt.simulateEviction(handle);
  const res = await handle.result<{ id1: string; id2: string }>();
  assert.equal(observed.length, 1);
  assert.equal(observed[0], res.id1);
  assert.notEqual(res.id1, res.id2);
  assert.match(res.id1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  rt.close();
});

test("VS-08: Error.cause non-Storable safe coercion survives eviction (max depth 5)", async () => {
  const { mod } = await compileAndLoad(
    "vs08",
    `
    export const ErrFlow = premier.durable({ name: "vs08-err" }, async (ctx) => {
      await ctx.step("boom", () => {
        throw new Error("Upstream 502", {
          cause: { name: "HttpError", message: "Bad Gateway", status: 502, fn: () => {} }
        });
      });
    });
    `,
  );

  const rt = await createTestRuntime();
  const handle = await rt.start(mod.ErrFlow, {});
  await rt.simulateEviction(handle);
  await assert.rejects(
    () => handle.result(),
    (err: unknown) => {
      const e = err as { message?: string; cause?: { status?: number; fn?: unknown } };
      return e.message === "Upstream 502" && e.cause?.status === 502 && e.cause?.fn === undefined;
    },
  );
  rt.close();
});

test("VS-09: ctx.mutate atomic rollback on UNIQUE constraint + KV watermark + 0 PRAGMA user_version", async () => {
  const { mod } = await compileAndLoad(
    "vs09",
    `
    export const RepoFlow = premier.durable({ name: "vs09-repo" }, async (ctx) => {
      await ctx.mutate("insert-pair", repo.insertTwo);
      return { ok: true };
    });
    `,
    {
      repo: {
        insertTwo(storage: { run(s: string, p: unknown[]): void }) {
          storage.run("INSERT INTO refunds (id, amount) VALUES (?, ?)", ["r1", 100]);
          storage.run("INSERT INTO refunds (id, amount) VALUES (?, ?)", ["r1", 200]);
        },
      },
    },
  );

  const rt = await createTestRuntime();
  rt.storage.exec("CREATE TABLE refunds (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)");
  const handle = await rt.start(mod.RepoFlow, {});

  await assert.rejects(() => handle.result());
  assert.equal(rt.storage.all("SELECT * FROM refunds").length, 0);

  const m = rt.metrics(handle);
  assert.equal(m.kv["_premier:schema_watermark"], SCHEMA_VERSION);
  assert.equal(m.sqlQueries.filter((q) => /PRAGMA\s+user_version/i.test(q)).length, 0);
  rt.close();
});

test("VS-10: premier inspect --json & --diff on Hero Demo (examples/ai-approval-agent/src/refund.cell.ts)", () => {
  const heroPath = path.join(REPO_ROOT, "examples", "ai-approval-agent", "src", "refund.cell.ts");
  const inspected = inspectFile(heroPath, heroPath);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.schemaVersion, "2.0");

  const fns = inspected.data.functions as Array<{ checkpoints: Array<{ label: string }> }>;
  assert.equal(fns.length, 1);
  assert.deepEqual(
    fns[0].checkpoints.map((c) => c.label),
    ["assess-risk", "hold-funds", "await-mgr", "cooling-off", "capture", "audit-refund"],
  );
  const diff = inspected.data.diff as Array<{ evolutionClass: string }>;
  assert.equal(diff[0].evolutionClass, "ClassA_Identical");
});

latencyTest("Hero Demo End-to-End: Durable AI Refund Agent survives 6-day wait + eviction", async sample => {
  const heroPath = path.join(REPO_ROOT, "examples", "ai-approval-agent", "src", "refund.cell.ts");
  const heroSrc = fs.readFileSync(heroPath, "utf8").replace(/^import .*$/gm, "");
  let holdCalls = 0;
  let captureCalls = 0;
  const auditLog: Array<{ status: string }> = [];

  const { mod } = await compileAndLoad("hero-refund-" + sample, heroSrc, {
    durableGenerate,
    // The cell names its provider; mockAi below answers instead, so this one must never run.
    riskModel: () => assert.fail("mockAi answers assess-risk"),
    stripe: {
      hold: (sec: { expose(): string }, orderId: string, amount: number) => {
        holdCalls++;
        assert.equal(sec.expose(), "sk_test_hero");
        return { holdId: `h_${orderId}_${amount}` };
      },
      release: () => {},
      capture: (sec: { expose(): string }, holdId: string) => {
        captureCalls++;
        assert.equal(sec.expose(), "sk_test_hero");
        return { captured: holdId };
      },
    },
    refundRepo: {
      record: (_storage: unknown, args: { status: string }) => {
        auditLog.push(args);
        return true;
      },
    },
  });

  const t0 = performance.now();
  const rt = await createTestRuntime({
    secrets: { STRIPE_KEY: "sk_test_hero" },
    mockAi: { "assess-risk": { score: 0.2, summary: "Low risk" } },
  });

  const handle = await rt.start(mod.RefundAgent, {
    orderId: "ord_42",
    amountCents: 4900,
    reason: "Damaged box",
  });
  await rt.clock.advance("6d");
  await rt.simulateEviction(handle);
  await rt.deliverEvent(handle, "manager-approval", { approved: true, managerId: "mgr_7" });

  const result = await handle.result<{ status: string; holdId: string; riskScore: number }>();
  const elapsedMs = performance.now() - t0;

  assert.equal(result.status, "refunded");
  assert.equal(result.holdId, "h_ord_42_4900");
  assert.equal(result.riskScore, 0.2);
  assert.equal(holdCalls, 1);
  assert.equal(captureCalls, 1);
  assert.equal(auditLog.length, 1);
  assert.equal(auditLog[0].status, "refunded");
  assert.equal(rt.metrics(handle).wakeCount, 2);
  rt.close();
  return { refund: elapsedMs };
});

test("Client HTTP Batch RPC, cf 1.0 cloudflare.config.ts guardrails, and create-premier scaffolder", async () => {
  let batchRequests = 0;
  const client = createPremierClient({
    baseUrl: "https://api.premier.dev",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      batchRequests++;
      // The cell's envelope: an array of calls in, an array of { id, ok, result } out (tests/e2e/cloudflare/client.test.ts runs it against the real cell).
      const calls = JSON.parse(String(init?.body)) as Array<{ id: number; method: string; args: unknown }>;
      return {
        ok: true,
        status: 200,
        async json() {
          return calls.map((c) => ({ id: c.id, ok: true, result: { echoed: c.method, args: c.args } }));
        },
      };
    }) as unknown as typeof globalThis.fetch,
  });

  const [a, b] = await Promise.all([
    client.call<{ echoed: string }>("refund.start", [{ id: 1 }]),
    client.call<{ echoed: string }>("refund.status", [1]),
  ]);
  assert.equal(batchRequests, 1);
  assert.equal(a.echoed, "refund.start");
  assert.equal(b.echoed, "refund.status");

  // The Vite plugin is tested inside real Vite builds: packages/vite/test/build.test.ts.

  // cf 1.0 GA cloudflare.config.ts emitter: uses cf/config, exports.durableObject({ storage: "sqlite" }), nodejs_compat + webcrypto_modern_algorithms, placement.mode="off" for multi-jurisdiction, top-level containers
  const cfConfigTs = emitCloudflareConfig({
    name: "app",
    multiJurisdiction: true,
    cells: [{ binding: "CELL", className: "RefundCell" }],
    containers: [{ name: "sandbox", schedulingPolicy: "durable-object" }],
  });
  assert.ok(cfConfigTs.includes(`from "cf/config"`));
  assert.ok(cfConfigTs.includes(`with { type: "cf-worker" }`));
  assert.ok(cfConfigTs.includes(`RefundCell: exports.durableObject({ storage: "sqlite" })`));
  assert.ok(cfConfigTs.includes(`compatibilityFlags: ["nodejs_compat","webcrypto_modern_algorithms"]`));
  assert.ok(cfConfigTs.includes(`placement: { mode: "off" }`));
  assert.ok(cfConfigTs.includes(`"schedulingPolicy": "durable-object"`));
  assert.throws(() =>
    emitCloudflareConfig({
      name: "app",
      containers: [{ name: "c", schedulingPolicy: "durable-object", maxInstances: 5 }],
    }),
  );
  assert.throws(() =>
    emitCloudflareConfig({
      name: "app",
      containers: [{ name: "c", scheduling_policy: "durable_object", max_instances: 5 }],
    }),
  );

  const scaffoldDir = path.join(TMP_DIR, "scaffolded-app");
  const sc = scaffoldProject(scaffoldDir);
  assert.equal(fs.existsSync(path.join(sc.targetDir, "cloudflare.config.ts")), true);
  assert.equal(fs.existsSync(path.join(sc.targetDir, "src", "refund.cell.ts")), true);
  assert.equal(checkFile(path.join(sc.targetDir, "src", "refund.cell.ts")).ok, true);
});

test("O(1) continueAsNew multi-generation handoff & fail-fast PendingCompensationsError", async () => {
  const { mod } = await compileAndLoad(
    "continue-as-new",
    `
    export const AgentLoop = premier.durable({ name: "agent-loop" }, async (ctx, req) => {
      if (req.turn >= 3) return { doneAtTurn: req.turn, total: req.acc };
      const inc = await ctx.step("tick", () => req.turn * 10);
      await ctx.continueAsNew({ turn: req.turn + 1, acc: req.acc + inc });
    });
    `,
  );

  const rt = await createTestRuntime();
  const h = await rt.start(mod.AgentLoop, { turn: 1, acc: 0 });
  assert.deepEqual(await h.result(), { doneAtTurn: 3, total: 30 });
  assert.equal(h.status()?.activeGeneration, 3);
  rt.close();

  const { mod: badMod } = await compileAndLoad(
    "continue-as-new-guard",
    `
    export const Guarded = premier.durable({ name: "can-guard" }, async (ctx) => {
      ctx.onRollback("hold", () => {});
      await ctx.continueAsNew({});
    });
    `,
  );
  const rt2 = await createTestRuntime();
  const h2 = await rt2.start(badMod.Guarded, {});
  await assert.rejects(() => h2.result(), (e: unknown) => (e as { code?: string }).code === "PREMIER_E_PENDING_COMPENSATIONS");
  rt2.close();
});

test("@premierdev/ai hard usd_nanos budget cap blocks LLM call BEFORE Phase 2", async () => {
  const { mod } = await compileAndLoad(
    "ai-budget",
    `
    export const BudgetAgent = premier.durable({ name: "budget-agent" }, async (ctx) => {
      const a = await durableGenerate(ctx, "call-1", { maxCostNanos: 600_000_000n });
      const b = await durableGenerate(ctx, "call-2", { maxCostNanos: 600_000_000n });
      return { a, b };
    });
    `,
    { durableGenerate },
  );

  let call2Invoked = false;
  const rt = await createTestRuntime({
    maxBudgetNanos: 650_000_000n,
    mockAi: {
      "call-1": () => ({ ok: 1 }),
      "call-2": () => { call2Invoked = true; return { ok: 2 }; },
    },
  });
  const h = await rt.start(mod.BudgetAgent, {});
  await assert.rejects(() => h.result(), (e: unknown) => (e as { code?: string }).code === "PREMIER_E_AI_BUDGET_EXCEEDED");
  assert.equal(call2Invoked, false);
  rt.close();
});
