// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { signedRpc } from "./helpers.ts";

// The registry lives in a separate SQLite Durable Object. Only its public status crosses this test bridge.
const worker = `
import { createPremierCellClass, createWorkerdStorageAdapter } from "./packages/runtime/src/index.ts";
import { TenantKeyRegistry } from "./packages/runtime/src/dr.ts";

export class Registry {
  constructor(ctx) {
    this.registry = new TenantKeyRegistry(createWorkerdStorageAdapter(ctx.storage));
    this.registry.provisionTenant("tenant", "global", Date.now());
  }
  async fetch(req) {
    const { op, args } = await req.json();
    if (op === "arm") {
      this.registry.armRestoreIntent({ tenantId: "tenant", cellId: "orders",
        restoreId: "restore", preRestoreBootEpoch: 9, targetTs: Date.now() - 1000, bookmark: "bookmark", nowMs: Date.now() });
    } else if (op === "check") {
      const status = this.registry.coldBootCheck(...args);
      return Response.json({ ...status, keyVersions: [] });
    } else if (op === "ack") {
      this.registry.markRestoreApplied(...args);
    } else if (op === "attest") {
      this.registry.attestCellMinActiveKid(...args);
    }
    return Response.json(true);
  }
}
async function call(env, op, ...args) {
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName("regional"));
  const response = await stub.fetch("https://registry/", { method: "POST", body: JSON.stringify({ op, args }) });
  if (!response.ok) throw new Error("Registry call failed");
  return response.json();
}
const RuntimeCell = createPremierCellClass({
  workflows: [], tenantId: "tenant",
  rpcKeyRing: (env) => ({ activeKid: "test", keys: { test: env.RPC_KEY } }),
  tenantKeyRegistry: env => ({
    coldBootCheck: (...args) => call(env, "check", ...args),
    markRestoreApplied: (...args) => call(env, "ack", ...args),
    attestCellMinActiveKid: (...args) => call(env, "attest", ...args),
  }),
  methods: { echo: x => x },
});
export class Cell {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.runtimeCell = new RuntimeCell(ctx, env); }
  async fetch(req) {
    if (new URL(req.url).pathname === "/restart") {
      // Reconstruct from exactly the same Durable Object storage with no in-memory boot state.
      this.runtimeCell = new RuntimeCell(this.ctx, this.env);
      return new Response("restarted");
    }
    if (new URL(req.url).pathname === "/resume") {
      const rt = this.runtimeCell.runtime;
      await rt.resumeFromRestoredPaused({ verifyBundlePresent: () => true });
      return Response.json(rt.restoreAudit().map(entry => entry.action));
    }
    return this.runtimeCell.fetch(req);
  }
}
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/arm") return Response.json(await call(env, "arm"));
    if (path === "/pending") return Response.json((await call(env, "check", "tenant", "orders", Date.now())).pendingRestore);
    return env.ORDERS.get(env.ORDERS.idFromName("orders")).fetch(req);
  }
};`;

test("workerd rechecks a separate SQLite registry on reconstruction and refuses signed calls after a restore", { timeout: 60_000 }, async t => {
  const result = await build({
    stdin: { contents: worker, resolveDir: process.cwd() },
    bundle: true, write: false, format: "esm", platform: "neutral", target: "esnext", external: ["node:*"],
  });
  const secret = "local-test-registry-signing-key";
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "registry-worker.mjs", contents: result.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_als"],
    durableObjects: { REGISTRY: { className: "Registry", useSQLite: true }, ORDERS: { className: "Cell", useSQLite: true } },
    bindings: { RPC_KEY: secret },
  }));
  t.after(() => mf.dispose());
  const invoke = async () => {
    const req = await signedRpc([{ id: 1, method: "echo", args: { id: "order" } }], {
      cellId: "orders", secret, tsMs: Date.now(), kid: "test",
    });
    return mf.dispatchFetch(req.url, { method: req.method, body: await req.text(), headers: Object.fromEntries(req.headers) });
  };
  const original = await invoke();
  assert.equal(original.status, 200);
  assert.deepEqual(await original.json(), [{ id: 1, ok: true, result: { id: "order" } }]);
  assert.equal(await (await mf.dispatchFetch("https://app.example/arm")).json(), true);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await (await mf.dispatchFetch("https://app.example/restart")).text(), "restarted");
    const refused = await invoke();
    assert.equal(refused.status, 503);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "PREMIER_E_RESTORED_PAUSED");
    assert.equal(await (await mf.dispatchFetch("https://app.example/pending")).json(), null);
  }
  assert.deepEqual(await (await mf.dispatchFetch("https://app.example/resume")).json(), ["paused", "acknowledged", "resumed"]);
  assert.equal(await (await mf.dispatchFetch("https://app.example/restart")).text(), "restarted");
  const resumed = await invoke();
  assert.equal(resumed.status, 200);
  assert.deepEqual(await resumed.json(), [{ id: 1, ok: true, result: { id: "order" } }]);
});
