// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor.ts";
import { synthesizeProjectConfig, type PremierBindingsConfig, type PremierConfig } from "../src/config.ts";

const projectRoot = mkdtempSync(join(tmpdir(), "premier-doctor-"));
test.after(() => rmSync(projectRoot, { recursive: true, force: true }));
const config = { appId: "orders" };

test("both deployment formats preserve named KV, D1 and queue producer bindings", () => {
  const bindings = {
    kv: { CACHE: { id: "kv-id" } },
    d1: { CATALOG: { databaseId: "db-id" } },
    queues: { ORDERS: { queue: "new-orders" } },
  };
  const cf = synthesizeProjectConfig({ ...config, bindings }).content;
  assert.match(cf, /CACHE: bindings\.kv\(\{ id: "kv-id" \}\)/);
  assert.match(cf, /CATALOG: bindings\.d1\(\{ id: "db-id" \}\)/);
  assert.match(cf, /ORDERS: bindings\.queue\(\{ name: "new-orders" \}\)/);
  const output = synthesizeProjectConfig({ ...config, bindings, deploy: { tool: "wrangler" } }).content;
  const wrangler = JSON.parse(output.slice(output.indexOf("{")));
  assert.deepEqual(wrangler.kv_namespaces, [{ binding: "CACHE", id: "kv-id" }]);
  assert.deepEqual(wrangler.d1_databases, [{ binding: "CATALOG", database_id: "db-id" }]);
  assert.deepEqual(wrangler.queues.producers, [{ binding: "ORDERS", queue: "new-orders" }]);
});

for (const tool of ["cf", "wrangler"] as const) {
  test(`${tool} rejects duplicate environment names, including generated bindings`, () => {
    const cell = { className: "Orders", binding: "ORDERS" };
    const collisions: Partial<PremierConfig>[] = [
      { cells: [cell, { className: "Other", binding: "ORDERS" }] },
      { cells: [cell], bindings: { vars: { ORDERS: "test" } } },
      { assets: { directory: "dist" }, bindings: { r2: { ASSETS: { bucketName: "shop" } } } },
      { blobs: { bucket: "shop" }, bindings: { vars: { PREMIER_BLOBS: "test" } } },
      { cells: [cell], bindings: { queues: { ORDERS: { queue: "shop" } } } },
    ];
    for (const extra of collisions) {
      assert.throws(() => synthesizeProjectConfig({ ...config, ...extra, deploy: { tool } }), {
        code: "PREMIER_E_CONFIG", message: /duplicate binding/i,
      });
    }
  });
  test(`${tool} rejects missing resource identifiers and invalid binding names`, () => {
    const invalid: PremierBindingsConfig[] = [
      { kv: { CACHE: { id: "  " } } }, { d1: { DB: { databaseId: "" } } },
      { queues: { JOBS: { queue: "" } } }, { kv: { "invalid-name": { id: "id" } } },
    ];
    for (const bindings of invalid) {
      assert.throws(() => synthesizeProjectConfig({ ...config, bindings, deploy: { tool } }), { code: "PREMIER_E_CONFIG" });
    }
  });
}

test("a server-only starter inherits build settings and reports unused components as skipped", async () => {
  const report = await runDoctor({ projectRoot, config });
  const status = (id: string) => report.checks.find(c => c.check === id)?.status;
  assert.equal(status("DOC-01"), "pass");
  assert.equal(status("DOC-06"), "skip");
  assert.equal(status("DOC-07"), "skip");
  assert.equal(status("DOC-10"), "skip");
  assert.equal(report.ok, true);
  const regional = await runDoctor({ projectRoot, config: { ...config,
    cells: [{ className: "Order", binding: "ORDERS", jurisdiction: "eu" }],
    blobs: { euBucket: "in-region" }, bundles: { euBucket: "code-eu" },
  } });
  assert.equal(regional.checks.find(c => c.check === "DOC-02")?.status, "pass");
  assert.equal(regional.checks.find(c => c.check === "DOC-07")?.status, "fail");
  assert.equal(regional.checks.find(c => c.check === "DOC-08")?.status, "fail");
});

test("strict projects require a lock and declared client packages must be measurable", async (t) => {
  t.after(() => rmSync(join(projectRoot, "package.json"), { force: true }));
  writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ dependencies: { "@premierdev/client": "*" } }));
  const report = await runDoctor({ projectRoot, config: { ...config, typeOracle: { strictLocks: true } } });
  assert.equal(report.checks.find(c => c.check === "DOC-06")?.status, "fail");
  assert.equal(report.checks.find(c => c.check === "DOC-10")?.status, "fail");
  assert.equal(report.exitCode, 3);
});

test("live checks reject malformed upstream values and invalid local bundle measurements", async () => {
  const nowMs = Date.now();
  const report = await runDoctor({ projectRoot, config, live: true, nowMs,
    bundleMetrics: { clientGzipBytes: NaN, adapterGzipBytes: { hono: -1 } },
    liveProbe: {
      async checkVersionRegistryAndCells() {
        return { drainingStuckCount: -1, restoredPausedOver30mCount: 0, schemaParityOk: true, dlqDepth: NaN };
      },
      async checkKeyRegistryAndBackupDrill() {
        return { keyRegistryHealthy: "no" as unknown as boolean, lastBackupVerifyOk: true, lastBackupVerifyAtMs: nowMs };
      },
    },
  });
  assert.deepEqual(report.checks.filter(c => c.status === "fail").map(c => c.check), ["DOC-10", "DOC-11", "DOC-12"]);
  assert.equal(report.exitCode, 4);
});

test("a project with no bundle loader still fails on private key material", async (t) => {
  t.after(() => rmSync(join(projectRoot, "unsafe.mts"), { force: true }));
  writeFileSync(join(projectRoot, "unsafe.mts"), "export const secret = '-----BEGIN PRIVATE KEY-----';");
  const report = await runDoctor({ projectRoot, config });
  assert.match(report.checks.find(c => c.check === "DOC-07")!.remediation, /unsafe\.mts/);
  assert.equal(report.exitCode, 4);
});

test("a self-hosted project cannot silently emit a worker deployment", () => {
  assert.throws(() => synthesizeProjectConfig({ ...config, runtime: "self-hosted" }), /self-hosted/);
});
