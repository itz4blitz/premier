// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

test("tenant isolation example checks the signer, shard and execution together", async () => {
  const page = readFileSync(new URL("../src/content/docs/docs/production-operations.mdx", import.meta.url), "utf8");
  const snippet = page.split("### Tenant isolation")[1].split("\x60\x60\x60")[1].split("\n").slice(1).join("\n");
  const bindings = `
    const rpcKeyRing = {}, OrderFlow = {};
    const createPremierCellClass = options => options;
    const createPremierWorkerHandler = options => ({
      fetch: request => new Response(options.resolveCellKey(request))
    });
  `;
  const example = await import("data:text/javascript;base64," + Buffer.from(bindings + stripTypeScriptTypes(snippet)).toString("base64"));
  const authorize = example.TenantCell.authorize;
  const call = { cellId: "tenant:acme", executionId: "tenant:acme:order:1", method: "premier.start" };
  assert.equal(authorize({ ...call, keyId: "acme-k1" }), true);
  assert.equal(authorize({ ...call, keyId: "beta-k1" }), false);
  assert.equal(authorize({ ...call, keyId: "acme-k1", executionId: "tenant:beta:order:1" }), false);
  assert.equal(authorize({ ...call, keyId: "acme-k1", method: "premier.list" }), false);
  assert.equal(authorize({ ...call, keyId: "admin-k1", method: "premier.list" }), true);
  const route = (cell: string) => example.default.fetch(new Request("https://example.org", { headers: { "x-premier-cell": cell } }), {});
  assert.equal(await (await route("tenant:acme")).text(), "tenant:acme");
  assert.equal((await route("tenant:bad/path")).status, 400);
});
import { pathToFileURL } from "node:url";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { compileSource } from "../../../tests/e2e/compiler/harness.ts";
import playground from "../src/data/playground.json" with { type: "json" };

async function compileExample(id: string, files: Record<string, string> = {}) {
  const example = playground.examples.find((item) => item.id === id);
  assert.ok(example?.ok, `Missing successful compiler example: ${id}`);
  const { mod, envelope, outPath } = await compileSource(example.source, {
    // Resolve the published import in the harness's temporary project.
    "node_modules/@premierdev/core/package.json": JSON.stringify({ type: "module", exports: "./index.js" }),
    "node_modules/@premierdev/core/index.js": `export * from "${new URL("../../../packages/core/src/index.ts", import.meta.url).href}";`,
    ...files,
  });
  assert.ok(mod, JSON.stringify(envelope.diagnostics));
  return { mod, outPath };
}

const adapter = `
  export const payments = {
    async hold(orderId: string, key: string) { return { id: "receipt-17" }; },
    async capture(holdId: string, key: string) { return { status: "refunded", holdId }; },
    async release(orderId: string, holdId: string | undefined, key: string) {},
  };
`;

for (const outcome of ["approval", "decline", "timeout"]) {
  test(`homepage refund after eviction: ${outcome}`, async (t) => {
    const { mod, outPath } = await compileExample("refund", { "payments.ts": adapter });
    const { payments } = await import(new URL("./payments.ts", pathToFileURL(outPath)).href);
    const hold = t.mock.method(payments, "hold");
    const capture = t.mock.method(payments, "capture");
    const release = t.mock.method(payments, "release");
    const rt = await createTestRuntime();
    t.after(() => rt.close());

    const run = await rt.start(mod.Refund, { id: "order-42" });
    assert.equal(run.status()?.waitKind, "WaitEvent");
    assert.equal(hold.mock.callCount(), 1);
    const [orderId, holdKey] = hold.mock.calls[0].arguments;
    assert.equal(orderId, "order-42");
    assert.ok(holdKey);
    await rt.simulateEviction(run);
    await rt.clock.advance("6d");
    assert.equal(run.status()?.waitKind, "WaitEvent");
    assert.equal(capture.mock.callCount(), 0);
    assert.equal(release.mock.callCount(), 0);

    if (outcome === "timeout") {
      await rt.clock.advance("1d");
    } else {
      assert.equal(await rt.deliverEvent(run, "manager-approval", { approved: outcome === "approval" }), true);
    }
    assert.equal(hold.mock.callCount(), 1);
    if (outcome === "approval") {
      assert.deepEqual(await run.result(), { status: "refunded", holdId: "receipt-17" });
      assert.equal(capture.mock.callCount(), 1);
      assert.equal(capture.mock.calls[0].arguments[0], "receipt-17");
      assert.ok(capture.mock.calls[0].arguments[1]);
      assert.equal(release.mock.callCount(), 0);
    } else {
      await assert.rejects(run.result(), outcome === "timeout" ? { code: "PREMIER_E_WAIT_TIMEOUT" } : /Declined/);
      assert.equal(run.status()?.status, "FAILED");
      assert.equal(capture.mock.callCount(), 0);
      assert.equal(release.mock.callCount(), 1);
      const [order, holdId, undoKey] = release.mock.calls[0].arguments;
      assert.equal(order, "order-42");
      assert.equal(holdId, "receipt-17");
      assert.ok(undoKey);
      assert.notEqual(undoKey, holdKey);
    }
  });
}

test("compiler example: ctx.all waits for its sleeping branch across eviction", async (t) => {
  const { mod } = await compileExample("wait-in-branch");
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const run = await rt.start(mod.ParallelWait, {});
  await rt.simulateEviction(run);
  await rt.clock.advance("59s");
  assert.equal(run.status()?.status, "RUNNING");
  await rt.clock.advance("1s");
  assert.equal(await run.result(), true);
});
