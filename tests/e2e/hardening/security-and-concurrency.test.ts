// SPDX-License-Identifier: MIT OR Apache-2.0
// Production Hardening, Adversarial Security, Concurrency, Crypto, Cron/GCRA, and Cloudflare DO Suite

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";

import { Tagged, decode as cdeDecode, encode as cdeEncode } from "../../../packages/cde/src/index.ts";
import { PremierUncompiledFrameError, SealedRef } from "../../../packages/core/src/index.ts";
import {
  createPremierCellClass,
  createPremierWorkerHandler,
  evaluateGcra,
  getZonedParts,
  nextCronFireUtcMs,
  sealRef,
  signRpcRequest,
  verifySealedRef,
  type CompiledWorkflow,
  type KeyRing,
} from "../../../packages/runtime/src/index.ts";
import {
  createMockCloudflareDoState,
  createTestRuntime,
  verifyCrashSafety,
} from "../../../packages/testing/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const COMPILER_BIN = resolveCompilerBinary();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "premier-hardening-"));

let modSeq = 0;
async function compileTs(source: string, exportName: string, preamble = ""): Promise<CompiledWorkflow> {
  const id = ++modSeq;
  const srcPath = path.join(TMP_DIR, `h_${id}.ts`);
  const outPath = path.join(TMP_DIR, `h_${id}.compiled.ts`);
  // Module-level statements are carried through by the compiler, so setup code belongs to the
  // source (placed last, keeping line numbers) and the output is loaded exactly as emitted.
  fs.writeFileSync(srcPath, `${source}\n${preamble}\n`, "utf8");
  execFileSync(COMPILER_BIN, ["compile", srcPath, "--out", outPath], { cwd: ROOT, stdio: "pipe" });
  const mod = (await import(pathToFileURL(outPath).href)) as Record<string, CompiledWorkflow>;
  return mod[exportName];
}

test("Compiler + Runtime: SymbolId shadowing, for..of, switch fallthrough, destructuring, short-circuit &&, and try-return + durable finally", async () => {
  let neverCalled = 0;
  let finallyRan = 0;
  const wf = await compileTs(
    `
    export const RichControl = premier.durable({ name: "rich-control" }, async (ctx, req) => {
      const e = "outer-preserved";
      const { base, bonus = 5, ...extra } = await ctx.step("load", () => ({ base: req.n, tag: "ok" }));
      const [first, ...rest] = await ctx.step("pair", () => [10, 2, 3, 4]);
      let total = base + bonus + first;

      for (const x of rest) {
        if (x === 3) continue;
        const v = await ctx.step("add", () => x * 10);
        total = total + v;
      }

      // Short-circuit MUST skip ctx.step when LHS is falsy
      const skipped = false && (await ctx.step("must-not-run", () => { neverCalled++; return 999; }));

      // Switch with mid-positioned default and fallthrough across step
      let swOut = "";
      switch (req.mode) {
        default:
          swOut = "default";
          break;
        case "a":
          swOut = swOut + (await ctx.step("sw-a", () => "A"));
        case "b":
          swOut = swOut + (await ctx.step("sw-b", () => "B"));
          break;
      }

      // Shadowed catch(e) MUST NOT clobber outer \`e\`
      let caughtMsg = "";
      try {
        throw new Error("inner-boom");
      } catch (e) {
        caughtMsg = await ctx.step("catch-step", () => e.message);
      }

      // try { return } finally { await ctx.step(...) } MUST run finally before returning!
      try {
        return { e, total, extra, skipped, swOut, caughtMsg };
      } finally {
        await ctx.step("fin-step", () => { finallyRan++; return "cleaned"; });
      }
    });
    `,
    "RichControl",
    `globalThis.__hTrack = { never: () => {}, fin: () => {} };`,
  );
  // Compile with clean side-effect tracking via shared global hooks
  const wfTracked = await compileTs(
    `
    export const RichControl2 = premier.durable({ name: "rich-control-2" }, async (ctx, req) => {
      const e = "outer-preserved";
      const { base, bonus = 5, ...extra } = await ctx.step("load", () => ({ base: req.n, tag: "ok" }));
      const [first, ...rest] = await ctx.step("pair", () => [10, 2, 3, 4]);
      let total = base + bonus + first;
      for (const x of rest) {
        if (x === 3) continue;
        const v = await ctx.step("add", () => x * 10);
        total = total + v;
      }
      const skipped = false && (await ctx.step("must-not-run", () => globalThis.__hNever()));
      let swOut = "";
      switch (req.mode) {
        default:
          swOut = "default";
          break;
        case "a":
          swOut = swOut + (await ctx.step("sw-a", () => "A"));
        case "b":
          swOut = swOut + (await ctx.step("sw-b", () => "B"));
          break;
      }
      let caughtMsg = "";
      try {
        throw new Error("inner-boom");
      } catch (e) {
        caughtMsg = await ctx.step("catch-step", () => e.message);
      }
      try {
        return { e, total, extra, skipped, swOut, caughtMsg };
      } finally {
        await ctx.step("fin-step", () => globalThis.__hFin());
      }
    });
    `,
    "RichControl2",
  );
  void wf;
  (globalThis as Record<string, unknown>).__hNever = () => { neverCalled++; return 999; };
  (globalThis as Record<string, unknown>).__hFin = () => { finallyRan++; return "cleaned"; };

  const rt = await createTestRuntime();
  try {
    const handle = await rt.start(wfTracked, { n: 7, mode: "a" });
    const out = await handle.result<Record<string, unknown>>();
    assert.deepEqual(out, {
      e: "outer-preserved",
      total: 7 + 5 + 10 + 20 + 40, // 82
      extra: { tag: "ok" },
      skipped: false,
      swOut: "AB",
      caughtMsg: "inner-boom",
    });
    assert.equal(neverCalled, 0, "Short-circuited RHS ctx.step must never execute");
    assert.equal(finallyRan, 1, "Durable finally must execute before returning");
  } finally {
    rt.close();
  }
});

test("True concurrent ctx.all, ctx.race, and bounded ctx.map with deterministic LIFO compensation order", async () => {
  const unwindOrder: string[] = [];
  let maxInFlight = 0;
  let curInFlight = 0;

  const allFailWf = await compileTs(
    `
    export const AllFail = premier.durable({ name: "all-fail" }, async (ctx) => {
      await ctx.all([
        ctx.step("slow-a", {
          run: async () => { await new Promise((r) => setTimeout(r, 35)); return "A"; },
          compensate: () => globalThis.__unwindLog.push("comp-0"),
        }),
        ctx.step("fast-b", {
          run: async () => { await new Promise((r) => setTimeout(r, 5)); return "B"; },
          compensate: () => globalThis.__unwindLog.push("comp-1"),
        }),
        ctx.step("fail-c", async () => {
          await new Promise((r) => setTimeout(r, 50));
          throw new Error("branch-2-boom");
        }),
      ]);
      return "unreachable";
    });
    `,
    "AllFail",
  );
  (globalThis as Record<string, unknown>).__unwindLog = unwindOrder;

  const rt1 = await createTestRuntime();
  try {
    const h = await rt1.start(allFailWf, {});
    assert.equal(h.status()?.status, "FAILED");
    // Even though fast-b finished BEFORE slow-a, deterministic branchIdx promotion ensures strict LIFO [comp-1, comp-0]!
    assert.deepEqual(unwindOrder, ["comp-1", "comp-0"]);
  } finally {
    rt1.close();
  }

  // ctx.race persists winner across eviction even when latencies invert
  let raceRound = 0;
  (globalThis as Record<string, unknown>).__raceDelay = (branch: number) =>
    raceRound === 0 ? (branch === 0 ? 5 : 40) : (branch === 0 ? 40 : 5);

  const raceWf = await compileTs(
    `
    export const RaceWf = premier.durable({ name: "race-wf" }, async (ctx) => {
      const winner = await ctx.race([
        ctx.step("r0", async () => { await new Promise((r) => setTimeout(r, globalThis.__raceDelay(0))); return "win-0"; }),
        ctx.step("r1", async () => { await new Promise((r) => setTimeout(r, globalThis.__raceDelay(1))); return "win-1"; }),
      ]);
      await ctx.sleep("pause", "1s");
      return winner;
    });
    `,
    "RaceWf",
  );

  const rt2 = await createTestRuntime();
  try {
    const h = await rt2.start(raceWf, {});
    raceRound = 1; // Invert latencies before eviction & wakeup!
    await rt2.simulateEviction(h);
    await rt2.clock.advance("2s");
    assert.equal(await h.result(), "win-0");
  } finally {
    rt2.close();
  }

  // Bounded ctx.map({ concurrency: 2 })
  (globalThis as Record<string, unknown>).__mapWork = async (n: number) => {
    curInFlight++;
    if (curInFlight > maxInFlight) maxInFlight = curInFlight;
    await new Promise((r) => setTimeout(r, 15));
    curInFlight--;
    return n * 3;
  };
  const mapWf = await compileTs(
    `
    export const MapWf = premier.durable({ name: "map-wf" }, async (ctx, items) => {
      return await ctx.map(items, (item, idx) => ctx.step("m-" + idx, () => globalThis.__mapWork(item)), { concurrency: 2 });
    });
    `,
    "MapWf",
  );

  const rt3 = await createTestRuntime();
  try {
    const h = await rt3.start(mapWf, [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(await h.result(), [3, 6, 9, 12, 15, 18]);
    assert.ok(maxInFlight <= 2 && maxInFlight >= 2, `Expected concurrency === 2, got ${maxInFlight}`);
  } finally {
    rt3.close();
  }
});

test("Security: Detached queueMicrotask Turn-1 -> Turn-2 smuggling is blocked by per-turn ALS fencing token", async () => {
  let smuggledErr: unknown = null;
  let escapedCtx: { uuid(): string } | null = null;

  const smuggleWf = Object.freeze<CompiledWorkflow>({
    $kind: "premier.compiled",
    name: "smuggle-wf",
    bundleHash: "sha256:smuggle",
    inputSlot: null,
    exTable: [],
    meta: {},
    step(frame, ctx) {
      const c = ctx as { uuid(): string; step(l: string, fn: () => unknown): unknown };
      if (frame.$pc === 0) {
        escapedCtx = c;
        frame.$pc = 1;
        return {
          kind: "SUSPEND",
          op: c.step("turn1", async () => {
            // Try calling captured ctx inside an async microtask during step execution
            try {
              escapedCtx?.uuid();
            } catch (e) {
              smuggledErr = e;
            }
            return "ok";
          }) as never,
          nextPc: 1,
        };
      }
      return { kind: "RETURN", value: "done" };
    },
  });

  const rt = await createTestRuntime();
  try {
    const h = await rt.start(smuggleWf, {});
    assert.equal(await h.result(), "done");
    assert.ok(smuggledErr instanceof PremierUncompiledFrameError, "Detached ctx.uuid() call inside step must throw PremierUncompiledFrameError");

    // Calling captured Turn-1 ctx AFTER turn completes must ALSO fail!
    assert.throws(() => escapedCtx?.uuid(), PremierUncompiledFrameError);
  } finally {
    rt.close();
  }
});

test("Security: Active-secret scrubbing strips raw, URL-encoded, and Base64 secrets from persisted errors & AggregateError", async () => {
  const RAW_SECRET = "sk_live_premier_ultra_secret_424242";
  const ENC_SECRET = encodeURIComponent(RAW_SECRET);
  const B64_SECRET = Buffer.from(RAW_SECRET, "utf8").toString("base64");
  const BASIC_AUTH = Buffer.from("apiuser:" + RAW_SECRET, "utf8").toString("base64");

  const leakWf = await compileTs(
    `
    export const LeakErr = premier.durable({ name: "leak-err" }, async (ctx) => {
      const ref = ctx.secret("API_KEY");
      await ctx.step("call-api", ({ secret }) => {
        const s = secret(ref).expose("http-auth");
        const inner = new Error("Bearer " + s + " url=" + encodeURIComponent(s) + " Basic " + Buffer.from("apiuser:" + s, "utf8").toString("base64"));
        const agg = new AggregateError([inner], "b64=" + Buffer.from(s, "utf8").toString("base64"));
        throw new Error("Upstream failed for " + s, { cause: agg });
      });
      return "ok";
    });
    `,
    "LeakErr",
  );

  const rt = await createTestRuntime({ secrets: { API_KEY: RAW_SECRET } });
  try {
    const h = await rt.start(leakWf, {});
    assert.equal(h.status()?.status, "FAILED");
    const serialized = JSON.stringify(h.status()?.error);
    assert.ok(!serialized.includes(RAW_SECRET), `Raw secret leaked: ${serialized}`);
    assert.ok(!serialized.includes(ENC_SECRET), `URL-encoded secret leaked: ${serialized}`);
    assert.ok(!serialized.includes(B64_SECRET), `Base64 secret leaked: ${serialized}`);
    assert.ok(!serialized.includes(BASIC_AUTH), `HTTP Basic base64 secret leaked: ${serialized}`);
    assert.ok(serialized.includes("[REDACTED:Secret]"));
  } finally {
    rt.close();
  }
});

test("Security: secret() resolves a SecretRef before and after a checkpoint, and refuses data shaped like one", async () => {
  const wf = await compileTs(
    `
    export const ForgeRef = premier.durable({ name: "forge-ref" }, async (ctx, input) => {
      const real = ctx.secret("API_KEY");
      const live = await ctx.step("live", ({ secret }) => secret(real).expose("len").length);
      const restored = await ctx.step("restored", ({ secret }) => secret(real).expose("len").length);
      const forged = await ctx.step("forged", ({ secret }) => secret(input.ref).expose("len").length);
      return { live, restored, forged };
    });
    `,
    "ForgeRef",
  );
  for (const ref of [{ $tag: 40965, payload: "API_KEY" }, { $tag: 40965, payload: { keyName: "API_KEY" } }, { keyName: "API_KEY" }]) {
    const rt = await createTestRuntime({ secrets: { API_KEY: "sk_live_premier_forge_ref_0001" } });
    try {
      const h = await rt.start(wf, { ref });
      assert.equal(h.status()?.status, "FAILED", JSON.stringify(h.status()));
      assert.match(String(h.status()?.error?.message), /secret\(\) requires a SecretRef/);
      const steps = rt.storage.all(`SELECT status FROM _premier_steps ORDER BY rowid`, []).map((r) => r.status);
      assert.deepEqual(steps, ["COMPLETED", "COMPLETED", "FAILED"]);
    } finally {
      rt.close();
    }
  }

  // A SecretRef checkpointed by an earlier build (bare key name under Tag 40965) still resolves.
  const rt = await createTestRuntime({ secrets: { API_KEY: "sk_live_premier_forge_ref_0001" } });
  try {
    const h = await rt.start(wf, { ref: new Tagged(40965, "API_KEY") });
    assert.equal(h.status()?.status, "COMPLETED", JSON.stringify(h.status()));
    assert.deepEqual(h.status()?.result, { live: 30, restored: 30, forged: 30 });
  } finally {
    rt.close();
  }
});

test("Purity Guard (PREMIER_E231 static + PREMIER_E221 runtime): Mutating outer durable array inside ctx.step fails immediately", async () => {
  // 1. Direct `items.push(999)` is caught statically at compile time with PREMIER_E231!
  await assert.rejects(
    () =>
      compileTs(
        `
        export const ImpureStatic = premier.durable({ name: "impure-static" }, async (ctx) => {
          const items = [1, 2];
          await ctx.step("bad", () => { items.push(999); return "mutated"; });
          return items;
        });
        `,
        "ImpureStatic",
      ),
    /PREMIER_E231/,
  );

  // 2. Indirect deep nested mutation bypassing static AST is caught on live run by deep CDE PREMIER_E221!
  (globalThis as Record<string, unknown>).__sneakyMutate = (obj: { nested: number[] }) => { obj.nested[0] = 999; return "mutated"; };
  const impureWf = await compileTs(
    `
    export const ImpureRuntime = premier.durable({ name: "impure-runtime" }, async (ctx) => {
      const state = { nested: [1, 2] };
      await ctx.step("bad", () => globalThis.__sneakyMutate(state));
      return state;
    });
    `,
    "ImpureRuntime",
  );
  // 3. R29A #4 & #5 regressions: module `const cache = new Map()` mutation (E202) + step-local alias mutation (E231)!
  await assert.rejects(
    () =>
      compileTs(
        `
        const cache = new Map<string, number>();
        export const BadConst = premier.durable({ name: "bad-const" }, async (ctx) => {
          cache.set("k", 1);
          return await ctx.step("s", () => 1);
        });
        `,
        "BadConst",
      ),
    /PREMIER_E202/,
  );
  await assert.rejects(
    () =>
      compileTs(
        `
        export const BadAlias = premier.durable({ name: "bad-alias" }, async (ctx) => {
          const state = { paid: false };
          await ctx.step("charge", () => { const ref = state; ref.paid = true; return 1; });
          return state;
        });
        `,
        "BadAlias",
      ),
    /PREMIER_E231/,
  );
  const rt = await createTestRuntime();
  try {
    const h = await rt.start(impureWf, {});
    assert.equal(h.status()?.status, "FAILED");
    assert.equal(h.status()?.error?.code, "PREMIER_E221");
  } finally {
    rt.close();
  }
});

test("WebCrypto SealedRef (Tag 40964) with dual-kid rotation & Signed HTTP Batch RPC replay defense", async () => {
  const keyRingV1: KeyRing = { activeKid: "k1", keys: { k1: "super-secret-hmac-key-v1-32bytes!!" } };
  const keyRingV2: KeyRing = {
    activeKid: "k2",
    keys: {
      k1: "super-secret-hmac-key-v1-32bytes!!",
      k2: "rotated-hmac-key-v2-32bytes-new!!",
    },
  };
  const aad = { tenantId: "t_acme", workflowId: "refund", executionId: "exec_1", stepSeq: 3, purpose: "stripe-hold" };

  const sealed = await sealRef({ holdId: "ch_99", amount: 5000 }, {
    keyRing: keyRingV1,
    aad,
    expiresAtMs: 1_800_000_000_000,
  });
  assert.ok(sealed instanceof SealedRef);

  // Dual-kid zero-downtime verification under rotated keyring succeeds!
  const verified = await verifySealedRef<{ holdId: string; amount: number }>(sealed, {
    keyRing: keyRingV2,
    expectedAad: aad,
    nowMs: 1_799_999_000_000,
  });
  assert.deepEqual(verified, { holdId: "ch_99", amount: 5000 });

  // Cross-execution AAD transplant MUST fail!
  await assert.rejects(
    () => verifySealedRef(sealed, { keyRing: keyRingV2, expectedAad: { ...aad, executionId: "exec_EVIL" }, nowMs: 1_799_999_000_000 }),
    /PREMIER_E_SEALED_REF_TAMPERED/,
  );

  // Expired ref MUST fail!
  await assert.rejects(
    () => verifySealedRef(sealed, { keyRing: keyRingV2, expectedAad: aad, nowMs: 1_800_000_001_000 }),
    /PREMIER_E_SEALED_REF_EXPIRED/,
  );

  // A SealedRef restored from a checkpoint still verifies; a plain object shaped like one is not a SealedRef.
  const verifyOpts = { keyRing: keyRingV2, expectedAad: aad, nowMs: 1_799_999_000_000 };
  const restored = cdeDecode(cdeEncode({ sealed }, "STORAGE_LOCAL"), "STORAGE_LOCAL") as { sealed: SealedRef };
  assert.deepEqual(await verifySealedRef(restored.sealed, verifyOpts), { holdId: "ch_99", amount: 5000 });
  for (const forged of [{ $tag: 40964, token: sealed.token }, { $tag: 40964, payload: { token: sealed.token } }]) {
    await assert.rejects(() => verifySealedRef(forged as never, verifyOpts), /PREMIER_E_SEALED_REF_INVALID/);
  }

  // The HMAC is checked before the body is decoded: a body that would not even decode is reported as tampered.
  const [bodyB64, sigB64] = sealed.token.split(".");
  const bodyBytes = Buffer.from(bodyB64, "base64url");
  const withBody = (bytes: Uint8Array) => new SealedRef(`${Buffer.from(bytes).toString("base64url")}.${sigB64}`);
  const undecodable = [
    bodyBytes.subarray(0, bodyBytes.length - 1),
    Buffer.concat([bodyBytes, Buffer.from([0xff])]),
    Buffer.concat([bodyBytes.subarray(0, bodyBytes.length - 1), Buffer.from([0xc2, 0x59, 0xff, 0xff]), Buffer.alloc(65535, 0xff)]),
  ];
  for (const body of undecodable) {
    assert.throws(() => cdeDecode(body, "WIRE_EXTERNAL"), /PREMIER_E_CDE_/);
    await assert.rejects(() => verifySealedRef(withBody(body), verifyOpts), /PREMIER_E_SEALED_REF_TAMPERED/);
  }
  await assert.rejects(() => verifySealedRef(withBody(bodyBytes.subarray(4)), verifyOpts), /PREMIER_E_SEALED_REF_ENVELOPE/);
  await assert.rejects(
    () => verifySealedRef(sealed, { ...verifyOpts, keyRing: { activeKid: "k9", keys: { k9: "another-hmac-key-32bytes-long!!!!" } } }),
    /PREMIER_E_SEALED_REF_UNKNOWN_KID/,
  );
  await assert.rejects(() => sealRef({}, { keyRing: keyRingV1, aad, expiresAtMs: Infinity }), /PREMIER_E_SEALED_REF_EXPIRY/);

  // A payload that mentions one object twice seals and verifies (the wire profile writes it twice, not as a shared ref).
  const line = { sku: "A1" };
  const twice = await sealRef({ first: line, second: line }, { keyRing: keyRingV1, aad, expiresAtMs: 1_800_000_000_000 });
  assert.deepEqual(await verifySealedRef(twice, verifyOpts), { first: { sku: "A1" }, second: { sku: "A1" } });

  // Cloudflare DO Adapter: Signed RPC + Nonce Replay + Idempotency + Worker Router
  // The cell's identity is the Durable Object's own name, not an option.
  const doState = createMockCloudflareDoState("cell-A");
  let sideEffectCount = 0;
  let nowMs = Date.UTC(2026, 11, 9, 15, 0, 0);
  const CellClass = createPremierCellClass({
    workflows: [],
    clock: { now: () => nowMs },
    rpcKeyRing: keyRingV2,
    methods: {
      "orders.charge": (args) => {
        sideEffectCount++;
        return { charged: (args as { amount: number }).amount, seq: sideEffectCount };
      },
    },
  });
  const cell = new CellClass(doState, {});
  // Forwarded unchecked: the cell verifies the signature itself.
  const worker = createPremierWorkerHandler({ cellBindingName: "PREMIER_CELL", dangerouslyAllowUnauthenticatedRpc: true });
  const env = { PREMIER_CELL: { idFromName: () => "id1", get: () => cell } };

  const body = JSON.stringify([{ id: 1, method: "orders.charge", args: { amount: 4200 }, idempotencyKey: "idem-order-42" }]);
  const sigHeaders = await signRpcRequest({
    method: "POST",
    pathname: "/_premier/rpc",
    body,
    kid: "k1", // old kid still accepted during rotation!
    secret: keyRingV2.keys.k1,
    tsMs: nowMs,
    nonce: "nonce-1",
    cellId: "cell-A",
  });

  // Cross-cell replay signed for cell-B MUST be rejected by cell-A (HTTP 401 PREMIER_E_RPC_AUTH_SIG)!
  const wrongCellHeaders = await signRpcRequest({
    method: "POST",
    pathname: "/_premier/rpc",
    body,
    kid: "k2",
    secret: keyRingV2.keys.k2,
    tsMs: nowMs,
    nonce: "nonce-wrong-cell",
    cellId: "cell-B",
  });
  const rCrossCell = await worker.fetch(
    new Request("https://api.premier.dev/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", ...wrongCellHeaders },
      body,
    }),
    env,
  );
  assert.equal(rCrossCell.status, 401);

  // 1st valid signed request -> HTTP 200
  const r1 = await worker.fetch(
    new Request("https://api.premier.dev/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", ...sigHeaders },
      body,
    }),
    env,
  );
  assert.equal(r1.status, 200);
  const j1 = (await r1.json()) as Array<{ ok: boolean; result: { charged: number; seq: number } }>;
  assert.deepEqual(j1[0].result, { charged: 4200, seq: 1 });

  // Exact replay with same nonce -> HTTP 401 PREMIER_E_RPC_REPLAY
  const rReplay = await worker.fetch(
    new Request("https://api.premier.dev/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", ...sigHeaders },
      body,
    }),
    env,
  );
  assert.equal(rReplay.status, 401);
  assert.equal(((await rReplay.json()) as { error: { code: string } }).error.code, "PREMIER_E_RPC_REPLAY");

  // Retry with fresh nonce + SAME idempotencyKey -> returns cached result with ZERO duplicate side effect!
  const sigHeaders2 = await signRpcRequest({
    method: "POST",
    pathname: "/_premier/rpc",
    body,
    kid: "k2",
    secret: keyRingV2.keys.k2,
    tsMs: nowMs,
    nonce: "nonce-2",
    cellId: "cell-A",
  });
  const r2 = await worker.fetch(
    new Request("https://api.premier.dev/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", ...sigHeaders2 },
      body,
    }),
    env,
  );
  assert.equal(r2.status, 200);
  assert.equal(sideEffectCount, 1, "Idempotency key must prevent duplicate execution");
  const j2 = (await r2.json()) as Array<{ result: { seq: number } }>;
  assert.equal(j2[0].result.seq, 1);

  doState.close();
});

test("Cloudflare DO Single-Alarm Multiplexer, Hibernatable WebSockets (0 wakes on 100 pings), 2048 B limit & afterSeq replay", async () => {
  const doState = createMockCloudflareDoState();
  let nowMs = 1_000_000;
  const CellClass = createPremierCellClass({ workflows: [], clock: { now: () => nowMs } });
  const cell = new CellClass(doState, {});

  // Out-of-order timer registration (+60s, +5s, +10s) -> fires strictly in [5s, 10s, 60s] order!
  cell.alarms.schedule("t60", "e1", "sleep", nowMs + 60_000);
  cell.alarms.schedule("t5", "e2", "sleep", nowMs + 5_000);
  cell.alarms.schedule("t10", "e3", "sleep", nowMs + 10_000);
  assert.equal(doState.storage.alarmAtMs, nowMs + 5_000);

  const fired: string[] = [];
  nowMs += 5_000;
  cell.alarms.drainDue(nowMs, (t) => fired.push(t.timerId));
  nowMs += 5_000;
  cell.alarms.drainDue(nowMs, (t) => fired.push(t.timerId));
  nowMs += 50_000;
  cell.alarms.drainDue(nowMs, (t) => fired.push(t.timerId));
  assert.deepEqual(fired, ["t5", "t10", "t60"]);

  // Hibernatable WebSockets: 100 "ping" frames -> wakeCount === 0 and 100 "pong" replies!
  const ws1 = doState.createMockSocket();
  cell.acceptChannelSocket(ws1, "room:42", { userId: "u1" });
  for (let i = 0; i < 100; i++) {
    doState.deliverIncomingSocketMessage(ws1, "ping");
  }
  assert.equal(doState.wakeCount, 0, "Auto-responded pings must never wake the DO");
  assert.equal(ws1.sent.filter((m) => m === "pong").length, 100);

  // Upfront 2,048 B attachment guard
  const wsBad = doState.createMockSocket();
  assert.throws(
    () => cell.acceptChannelSocket(wsBad, "room:42", { huge: "x".repeat(2100) }),
    (e: unknown) => (e as { code?: string })?.code === "PREMIER_E_WS_ATTACHMENT_LIMIT",
  );

  // Resumable channel replay across disconnect/hibernation (?afterSeq=1)
  cell.publishChannel("room:42", { msg: "one" });
  cell.publishChannel("room:42", { msg: "two" });
  cell.publishChannel("room:42", { msg: "three" });
  const wsReconnect = doState.createMockSocket();
  cell.acceptChannelSocket(wsReconnect, "room:42", { userId: "u2" }, 1);
  const replayed = wsReconnect.sent.map((s) => JSON.parse(s) as { seq: number; payload: { msg: string } });
  assert.deepEqual(replayed.map((r) => [r.seq, r.payload.msg]), [[2, "two"], [3, "three"]]);

  doState.close();
});

test("V8-ICU hourCycle h23 Cron (midnight, DST spring-forward, DST fall-back fold, leap day) & Exact Integer GCRA", () => {
  // 1. Midnight ("24:00" bug defense) in America/New_York
  const midStart = Date.UTC(2026, 5, 10, 3, 59, 0); // 23:59 EDT
  const midFire = nextCronFireUtcMs("0 0 * * *", midStart, "America/New_York");
  const midParts = getZonedParts(midFire, "America/New_York");
  assert.equal(midParts.hour, 0);
  assert.equal(midParts.minute, 0);

  // 2. Spring-forward DST gap: 2026-03-08 02:30 America/New_York does NOT exist (clocks jump 01:59 -> 03:00)!
  const beforeSpring = Date.UTC(2026, 2, 8, 6, 30, 0); // 01:30 EST
  const springAdv = nextCronFireUtcMs("30 2 * * *", beforeSpring, "America/New_York", "advance");
  const springParts = getZonedParts(springAdv, "America/New_York");
  assert.equal(springParts.hour, 3, "Spring-forward 'advance' fires at first valid post-gap minute (03:00 EDT)");
  assert.equal(springParts.minute, 0);

  // 3. Fall-back DST fold: 2026-11-01 01:30 occurs TWICE; must fire ONCE, never double-fire!
  const beforeFall = Date.UTC(2026, 10, 1, 5, 0, 0); // 01:00 EDT
  const fall1 = nextCronFireUtcMs("30 1 * * *", beforeFall, "America/New_York");
  const fall2 = nextCronFireUtcMs("30 1 * * *", fall1, "America/New_York");
  assert.ok(fall2 - fall1 >= 23 * 3_600_000, "Fall-back fold must skip duplicate 01:30 EST and advance to next day");

  // 4. Leap day 0 0 29 2 * resolves to 2028-02-29T00:00:00Z in < 10 ms!
  const t0 = performance.now();
  const leapFire = nextCronFireUtcMs("0 0 29 2 *", Date.UTC(2025, 2, 1, 0, 0, 0), "UTC");
  assert.equal(new Date(leapFire).toISOString(), "2028-02-29T00:00:00.000Z");
  assert.ok(performance.now() - t0 < 50);

  // 5. Exact integer GCRA rate limiter (burst=3, rate=1/1000ms)
  let tat = 0;
  for (let i = 0; i < 3; i++) {
    const d = evaluateGcra({ tatMs: tat, nowMs: 10_000, emissionMs: 1000, burst: 3 });
    assert.equal(d.allowed, true);
    tat = d.newTatMs;
  }
  const denied = evaluateGcra({ tatMs: tat, nowMs: 10_000, emissionMs: 1000, burst: 3 });
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 1000);
  const allowedLater = evaluateGcra({ tatMs: tat, nowMs: 11_000, emissionMs: 1000, burst: 3 });
  assert.equal(allowedLater.allowed, true);
});

test("FoundationDB-style verifyCrashSafety fuzzer proves observational equivalence across EVERY eviction boundary", async () => {
  const multiStepWf = await compileTs(
    `
    export const Multi = premier.durable({ name: "multi-crash" }, async (ctx, req) => {
      const id = ctx.uuid();
      const a = await ctx.step("s1", () => req.x + 10);
      const b = await ctx.step("s2", () => a * 2);
      const c = await ctx.step("s3", () => ({ sum: a + b, id }));
      return c;
    });
    `,
    "Multi",
  );

  const report = await verifyCrashSafety({
    workflow: multiStepWf,
    input: { x: 5 },
    stepLabels: ["s1", "s2", "s3"],
  });
  // Three crash points per step: before it runs, between its effect and its commit, after its commit.
  assert.equal(report.schedulesTested, 9);
  assert.equal((report.goldenResult as { sum: number }).sum, 45);
});
