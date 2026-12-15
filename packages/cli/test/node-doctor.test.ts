// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PremierConfig } from "../src/config.ts";
import { runDoctor, type DoctorReport } from "../src/doctor.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "node-doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, body: string) => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  const config: PremierConfig = {
    appId: "orders", deploy: { tool: "node" }, entrypoint: "./src/server.ts",
    cells: [{ className: "Orders", binding: "ORDERS", entry: "./src/orders.cell.ts" }],
  };
  const failIfLoaded = 'throw new Error("doctor should not execute application modules");';
  write("src/server.ts", failIfLoaded);
  write("src/orders.cell.ts", failIfLoaded);
  write(".premier/generated/Orders.compiled.ts", failIfLoaded);
  write("node_modules/@premierdev/runtime/package.json", JSON.stringify({ exports: { "./node-host": "./host.js" } }));
  write("node_modules/@premierdev/runtime/host.js", failIfLoaded);
  return { root, config, write };
}

test("doctor --config selects the Node host and resolves it from the project without executing the server", t => {
  const { root, config, write } = fixture(t);
  write("premier.node.config.ts", "export default " + JSON.stringify(config));
  const result = spawnSync(process.execPath, [
    join(import.meta.dirname, "../src/cli.ts"), "doctor", "--config", join(root, "premier.node.config.ts"), "--json",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report: DoctorReport = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.checks.length, 12);
  assert.deepEqual(report.checks.slice(0, 4).map(c => c.binding_name),
    ["node:sqlite", "entrypoint", "@premierdev/runtime/node-host", "compiledCells"]);
  assert.ok(report.checks.slice(0, 4).every(c => c.status === "pass"));
  assert.doesNotMatch(result.stdout, /compatibilityFlags|placement.mode|jurisdictional_r2|Cloudflare/);
});

test("Node doctor checks every compiled cell, entry file and host export and preserves lock severity", async t => {
  const { root, config, write } = fixture(t);
  write("src/server.ts", "");
  write("node_modules/@premierdev/runtime/package.json", JSON.stringify({ exports: { ".": "./host.js" } }));
  const cells = [...config.cells!, { className: "Other", binding: "OTHER", entry: "./src/other.cell.ts" }];
  const opts = { projectRoot: root, config: { ...config, cells } };
  const report = await runDoctor(opts);
  assert.equal(report.exitCode, 2);
  assert.deepEqual(report.checks.filter(c => c.status === "fail").map(c => c.check), ["DOC-02", "DOC-03", "DOC-04"]);
  assert.match(report.checks[3].remediation, /Other\.compiled\.ts/);
  const strict = await runDoctor({ ...opts, lockfilePath: join(root, "missing.lock") });
  assert.equal(strict.exitCode, 3);
  assert.equal(strict.checks[5].status, "fail");
});
