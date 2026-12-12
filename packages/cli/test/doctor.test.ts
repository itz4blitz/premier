// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor.ts";
import { synthesizeProjectConfig } from "../src/config.ts";

const projectRoot = mkdtempSync(join(tmpdir(), "premier-doctor-"));
test.after(() => rmSync(projectRoot, { recursive: true, force: true }));
const config = { appId: "orders" };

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
