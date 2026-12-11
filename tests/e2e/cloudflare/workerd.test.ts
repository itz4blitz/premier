// SPDX-License-Identifier: MIT OR Apache-2.0
// The example worker inside real workerd (through miniflare): a SQLite Durable Object, a real alarm, signed RPC over HTTP.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { compileFile } from "../../../packages/cli/src/index.ts";
import { createPremierClient, PremierRpcError } from "../../../packages/client/src/index.ts";
import {
  generateSigningKeyPair,
  signManifest,
  signRpcRequest,
  verifyManifest,
} from "../../../packages/runtime/src/index.ts";
import { scaffoldProject } from "../../../packages/create-premier/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RPC_KEY = "workerd-smoke-hmac-key-0123456789";

test("workerd: the example cell starts a workflow, runs a step, takes an event over RPC, sleeps until a real alarm and returns a result", { timeout: 120_000 }, async () => {
  // The worker as it would be deployed: one ES module, with only the node: built-ins left to the runtime.
  const bundle = await build({
    entryPoints: [path.join(ROOT, "examples", "ai-approval-agent", "src", "worker.ts")],
    bundle: true,
    format: "esm",
    target: "esnext",
    platform: "neutral",
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
      // The same date and flags the example's cloudflare.config.ts deploys with.
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
      durableObjects: { REFUND_CELL: { className: "RefundCell", useSQLite: true } },
      bindings: { PREMIER_RPC_KEY: RPC_KEY, STRIPE_KEY: "sk_test_workerd_smoke_123" },
    }),
  );
  try {
    const cellId = "smoke";
    const client = createPremierClient({
      baseUrl: "http://example.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, init as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: RPC_KEY, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId }),
    });
    type State = { status: string; waitKind: string | null; wakeAtMs: number | null; wakeCount: number; result?: { status: string; holdId: string; riskScore: number } };
    const executionId = "refund:ord_wd";

    // Start: runs the AI assessment and the hold-funds step, then parks waiting for the manager.
    const started = await client.call<State>("premier.start", [
      { executionId, workflow: "refund-agent", input: { orderId: "ord_wd", amountCents: 4900, reason: "Cracked screen", coolingOffMs: 1500 } },
    ]);
    assert.deepEqual([started.status, started.waitKind], ["RUNNING", "WaitEvent"]);

    // The cell refuses a caller without the key, and one who signed for a different cell.
    const res = await mf.dispatchFetch("http://example.local/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-premier-cell": cellId },
      body: JSON.stringify([{ id: 1, method: "premier.deliverEvent", args: { executionId, eventName: "manager-approval", payload: { approved: true } } }]),
    });
    assert.equal(res.status, 401);
    await res.arrayBuffer();
    const wrongCell = createPremierClient({
      baseUrl: "http://example.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-premier-cell": cellId } } as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: RPC_KEY, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId: "another-cell" }),
    });
    await assert.rejects(
      () => wrongCell.call("premier.status", [{ executionId }]),
      (e: unknown) => e instanceof PremierRpcError && e.status === 401 && e.code === "PREMIER_E_RPC_AUTH_SIG",
    );

    // The approval arrives over RPC; the workflow moves on to its cooling-off sleep.
    const approvedAt = Date.now();
    const approved = await client.call<State>("premier.deliverEvent", [
      { executionId, eventName: "manager-approval", payload: { approved: true, managerId: "mgr_wd" } },
    ]);
    assert.deepEqual([approved.status, approved.waitKind], ["RUNNING", "Sleep"]);
    assert.ok(approved.wakeAtMs! >= approvedAt + 1000, "the sleep is ahead of us");

    // Nothing but the Durable Object's own alarm can finish it: status reads do not drive the workflow.
    let state = approved;
    const deadline = Date.now() + 30_000;
    while (state.status === "RUNNING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      state = await client.call<State>("premier.status", [{ executionId }]);
    }
    assert.equal(state.status, "COMPLETED");
    assert.ok(Date.now() >= approved.wakeAtMs!, "it did not finish before the sleep was over");
    assert.equal(state.wakeCount, 3, "three turns: start, event, alarm");
    assert.deepEqual([state.result?.status, state.result?.holdId], ["refunded", "hold_ord_wd_4900"]);
    assert.equal(typeof state.result?.riskScore, "number");
  } finally {
    await mf.dispose();
  }
});

test("workerd: native WebCrypto ML-DSA-65 signManifest/verifyManifest/tamper-reject works inside real workerd", { timeout: 60_000 }, async () => {
  const cryptoEntry = path.join(ROOT, "packages", "runtime", "src", "crypto.ts");
  const workerSrc = `
    import { generateSigningKeyPair, signManifest, verifyManifest } from ${JSON.stringify(cryptoEntry)};
    export default {
      async fetch(request) {
        const body = await request.json();
        // 1. Verify a manifest signed in Node 24 inside workerd (cross-runtime FIPS 204 interop).
        const nodePayload = await verifyManifest(body.nodeSigned, {
          publicKeys: { "node-k1": body.nodePublicJwk },
          expectedDomain: "premier:manifest:v1",
        });

        // 2. Generate a fresh ML-DSA-65 keypair natively inside workerd, sign, verify, and test tamper rejection.
        const kp = await generateSigningKeyPair("ML-DSA-65");
        const signed = await signManifest({ from: "workerd", ok: true }, {
          privateKey: kp.privateKey,
          kid: "wd-k1",
          domain: "premier:manifest:v1",
        });
        const verified = await verifyManifest(signed, {
          publicKeys: { "wd-k1": kp.publicJwk },
          expectedDomain: "premier:manifest:v1",
        });

        let tamperCode = null;
        try {
          const bad = {
            ...signed,
            payloadBytesB64u: (signed.payloadBytesB64u[0] === "A" ? "B" : "A") + signed.payloadBytesB64u.slice(1),
          };
          await verifyManifest(bad, { publicKeys: { "wd-k1": kp.publicKey } });
        } catch (err) {
          tamperCode = err && typeof err === "object" ? err.code : null;
        }

        return Response.json({ nodePayload, verified, tamperCode, workerdSigned: signed, workerdPublicJwk: kp.publicJwk });
      },
    };
  `;

  const bundle = await build({
    stdin: { contents: workerSrc, resolveDir: ROOT, loader: "ts" },
    bundle: true,
    format: "esm",
    target: "esnext",
    platform: "neutral",
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "pq-worker.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_als", "webcrypto_modern_algorithms"],
    }),
  );

  try {
    const nodeKp = await generateSigningKeyPair("ML-DSA-65");
    const nodeSigned = await signManifest(
      { from: "node", v: 42 },
      { privateKey: nodeKp.privateKey, kid: "node-k1", domain: "premier:manifest:v1" },
    );

    const res = await mf.dispatchFetch("http://example.local/pq", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeSigned, nodePublicJwk: nodeKp.publicJwk }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      nodePayload: { from: string; v: number };
      verified: { from: string; ok: boolean };
      tamperCode: string | null;
      workerdSigned: Parameters<typeof verifyManifest>[0];
      workerdPublicJwk: JsonWebKey;
    };
    assert.deepEqual(data.nodePayload, { from: "node", v: 42 });
    assert.deepEqual(data.verified, { from: "workerd", ok: true });
    assert.equal(data.tamperCode, "PREMIER_E_MANIFEST_TAMPERED");

    // 3. Verify the workerd-signed manifest back in Node 24!
    const verifiedInNode = await verifyManifest<{ from: string; ok: boolean }>(data.workerdSigned, {
      publicKeys: { "wd-k1": data.workerdPublicJwk },
      expectedDomain: "premier:manifest:v1",
    });
    assert.deepEqual(verifiedInNode, { from: "workerd", ok: true });
  } finally {
    await mf.dispose();
  }
});

// A cell class behind two Worker routes: the handler as documented (it has the key ring) and, under /open, a handler
// without it, where the cell is the only check. `/probe` reports what the isolate constructed and what a cell stored.
const PROBE_ENTRY = (runtimePath: string, workflowPath: string): string => `
import { createPremierCellClass, createPremierWorkerHandler } from ${JSON.stringify(runtimePath)};
import { Nap } from ${JSON.stringify(workflowPath)};
const rpcKeyRing = (env) => ({ activeKid: "k1", keys: { k1: String(env.PREMIER_RPC_KEY) } });
const Cell = createPremierCellClass({ workflows: [Nap], rpcKeyRing });
let constructed = 0;
export class ProbeCell {
  constructor(ctx, env) { constructed++; this.ctx = ctx; this.cell = new Cell(ctx, env); }
  alarm() { return this.cell.alarm(); }
  fetch(request) {
    if (new URL(request.url).pathname !== "/probe") return this.cell.fetch(request);
    const tables = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE '%premier%'").toArray().length;
    return Response.json({ constructed, tables });
  }
}
const guarded = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing });
const open = createPremierWorkerHandler({ cellBindingName: "CELL" });
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/probe") return env.CELL.get(env.CELL.idFromName(url.searchParams.get("cell"))).fetch(request);
    if (url.pathname.startsWith("/open/")) return open.fetch(new Request(new URL(url.pathname.slice(5), url), request), env);
    return guarded.fetch(request, env);
  },
};`;

test("workerd: a refused request creates no Durable Object and no database, a large body is not read, and one alarm drives executions side by side", { timeout: 120_000 }, async () => {
  const { compileSource } = await import("../compiler/harness.ts");
  const compiled = await compileSource(
    `export const Nap = premier.durable({ name: "nap" }, async (ctx, req) => {
      const now = await ctx.now();
      await ctx.sleep("until", Math.max(0, req.wakeAtMs - now));
      await ctx.step("work", async () => { if (req.slowMs) await pause(req.slowMs); });
      return req.id;
    });
    import { pause } from "./lib.ts";`,
    { "lib.ts": "export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));" },
  );
  assert.equal(compiled.envelope.ok, true, JSON.stringify(compiled.envelope.diagnostics));
  const bundle = await build({
    stdin: { contents: PROBE_ENTRY(path.join(ROOT, "packages", "runtime", "src", "index.ts"), compiled.outPath), resolveDir: ROOT, loader: "js" },
    bundle: true,
    format: "esm",
    target: "esnext",
    platform: "neutral",
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_als"],
      durableObjects: { CELL: { className: "ProbeCell", useSQLite: true } },
      bindings: { PREMIER_RPC_KEY: RPC_KEY },
    }),
  );
  try {
    const probe = async (cell: string) => (await (await mf.dispatchFetch(`http://example.local/probe?cell=${cell}`)).json()) as { constructed: number; tables: number };
    const post = async (pathname: string, headers: Record<string, string>, body: string | Uint8Array = "[]") => {
      const res = await mf.dispatchFetch(`http://example.local${pathname}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      return { status: res.status, code: ((await res.json()) as { error?: { code?: string } }).error?.code };
    };
    assert.deepEqual(await probe("witness"), { constructed: 1, tables: 0 });

    // Through the handler that has the key ring: nothing is constructed for a caller without the key.
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(await post("/_premier/rpc", { "x-premier-cell": `attacker-made-${i}` }), { status: 401, code: "PREMIER_E_RPC_AUTH_MISSING" });
    }
    const passingHeaders = { "x-premier-cell": "attacker-made-big", "x-premier-kid": "k1", "x-premier-ts": String(Date.now()), "x-premier-nonce": "n", "x-premier-sig": "AAAA" };
    const big = new Uint8Array(8 * 1024 * 1024).fill(0x20);
    // Refused without the body being read, so the answer can reach a local client as a closed connection instead.
    const refused = (pathname: string, headers: Record<string, string>) => post(pathname, headers, big).then((r) => r.code, () => "connection closed");
    assert.match(String(await refused("/_premier/rpc", { "x-premier-cell": "attacker-made-big" })), /^(PREMIER_E_RPC_AUTH_MISSING|connection closed)$/);
    assert.match(String(await refused("/_premier/rpc", passingHeaders)), /^(PREMIER_E_RPC_BODY_TOO_LARGE|connection closed)$/);
    assert.deepEqual(await post("/_premier/rpc", passingHeaders), { status: 401, code: "PREMIER_E_RPC_AUTH_SIG" });
    assert.equal((await probe("witness")).constructed, 1, "no Durable Object was constructed for any refused request");

    // Reaching a cell directly: it refuses, and has no database to show for it.
    assert.equal((await post("/open/_premier/rpc", { "x-premier-cell": "open-victim" })).status, 401);
    assert.match(String(await refused("/open/_premier/rpc", { ...passingHeaders, "x-premier-cell": "open-victim" })), /^(PREMIER_E_RPC_BODY_TOO_LARGE|connection closed)$/);
    assert.deepEqual(await probe("open-victim"), { constructed: 2, tables: 0 });

    // One real alarm, three executions: two due at the same instant, one a little later, the first with a slow step.
    const cellId = "side-by-side";
    const client = createPremierClient({
      baseUrl: "http://example.local",
      fetch: ((url: string, init?: RequestInit) => mf.dispatchFetch(url, init as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: RPC_KEY, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId }),
    });
    const wakeAtMs = Date.now() + 1500;
    const start = (id: string, input: object) => client.call("premier.start", [{ executionId: id, workflow: "nap", input: { id, wakeAtMs, ...input } }]);
    await Promise.all([start("a-slow", { slowMs: 4000 }), start("b-quick", {}), start("c-later", { wakeAtMs: wakeAtMs + 500 })]);
    assert.ok((await probe(cellId)).tables > 5, "a signed request is what builds a cell's database");

    const statuses = async () => Promise.all(["a-slow", "b-quick", "c-later"].map(async (id) => (await client.call<{ status: string }>("premier.status", [{ executionId: id }])).status));
    let seen = await statuses();
    const deadline = Date.now() + 20_000;
    while ((seen[1] !== "COMPLETED" || seen[2] !== "COMPLETED") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      seen = await statuses();
    }
    assert.deepEqual(seen, ["RUNNING", "COMPLETED", "COMPLETED"], "both finished while a-slow's step was still running");
    while (seen[0] === "RUNNING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      seen = await statuses();
    }
    assert.equal(seen[0], "COMPLETED");
  } finally {
    await mf.dispose();
  }
});

test("workerd: a project create-premier just wrote compiles, bundles and runs with the settings in its cloudflare.config.ts", { timeout: 120_000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "premier-scaffold-"));
  let mf: Miniflare | undefined;
  try {
    const app = path.join(tmp, "my-app");
    scaffoldProject(app);
    const compiled = compileFile(path.join(app, "src", "refund.cell.ts"), path.join(app, "src", "generated", "refund.compiled.ts"));
    assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));

    const config = fs.readFileSync(path.join(app, "cloudflare.config.ts"), "utf8");
    const compatibilityDate = /compatibilityDate: "(\d{4}-\d{2}-\d{2})"/.exec(config)?.[1];
    const compatibilityFlags = JSON.parse(/compatibilityFlags: (\[[^\]]*\])/.exec(config)?.[1] ?? "[]") as string[];
    assert.ok(compatibilityDate, config);
    for (const flag of ["nodejs_compat", "webcrypto_modern_algorithms"]) assert.ok(compatibilityFlags.includes(flag), `${flag} is not in ${config}`);
    assert.match(config, /RefundCell: exports\.durableObject\(\{ storage: "sqlite" \}\)/);
    assert.match(config, /REFUND_CELL: bindings\.durableObject\(\{ worker: name, exportName: "RefundCell" \}\)/);

    // The project has no node_modules: its @premierdev imports are this workspace's sources.
    const bundle = await build({
      entryPoints: [path.join(app, "src", "worker.ts")],
      bundle: true,
      format: "esm",
      target: "esnext",
      platform: "neutral",
      external: ["node:*"],
      write: false,
      logLevel: "silent",
      plugins: [
        {
          name: "premier-workspace",
          setup: (b) => b.onResolve({ filter: /^@premierdev\/[a-z-]+$/ }, (args) => ({ path: path.join(ROOT, "packages", args.path.slice("@premierdev/".length), "src", "index.ts") })),
        },
      ],
    });
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
        compatibilityDate,
        compatibilityFlags,
        durableObjects: { REFUND_CELL: { className: "RefundCell", useSQLite: true } },
        bindings: { PREMIER_RPC_KEY: RPC_KEY, STRIPE_KEY: "sk_test_workerd_scaffold" },
      }),
    );
    const workerd = mf;
    const cellId = "scaffold";
    const client = createPremierClient({
      baseUrl: "http://example.local",
      fetch: ((url: string, init?: RequestInit) => workerd.dispatchFetch(url, init as never)) as unknown as typeof globalThis.fetch,
      headers: (req) => signRpcRequest({ ...req, kid: "k1", secret: RPC_KEY, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId }),
    });
    type State = { status: string; waitKind: string | null; result?: unknown };
    const executionId = "refund:ord_scaffold";

    const started = await client.call<State>("premier.start", [
      { executionId, workflow: "refund-agent", input: { orderId: "ord_scaffold", amountCents: 2500, reason: "Arrived late" } },
    ]);
    assert.deepEqual([started.status, started.waitKind], ["RUNNING", "WaitEvent"]);

    const unsigned = await workerd.dispatchFetch("http://example.local/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-premier-cell": cellId },
      body: JSON.stringify([{ id: 1, method: "premier.status", args: { executionId } }]),
    });
    assert.equal(unsigned.status, 401);
    await unsigned.arrayBuffer();
    const elsewhere = await workerd.dispatchFetch("http://example.local/", { headers: { "x-premier-cell": cellId } });
    assert.equal(elsewhere.status, 404);
    await elsewhere.arrayBuffer();

    const done = await client.call<State>("premier.deliverEvent", [{ executionId, eventName: "manager-approval", payload: { approved: true } }]);
    assert.equal(done.status, "COMPLETED");
    assert.deepEqual(done.result, { status: "refunded", holdId: "h_ord_scaffold", riskScore: 0.1 });
  } finally {
    try {
      await mf?.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
