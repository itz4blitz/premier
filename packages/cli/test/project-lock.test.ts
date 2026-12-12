// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveCompilerBinary } from "../src/index.ts";

function run(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args, "--json"], {
    cwd, encoding: "utf8", env: { ...process.env, PREMIER_COMPILE_BIN: resolveCompilerBinary() },
  });
  assert.ok(result.stdout, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(result.status, json.exitCode, result.stdout);
  return json;
}

test("strict builds through a directory alias keep nested lock modules relative to the project", t => {
  const outside = mkdtempSync(join(tmpdir(), "premier-lock-alias-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const root = join(outside, "project");
  const alias = join(outside, "alias");
  mkdirSync(join(root, "src"), { recursive: true });
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  const cell = join(root, "src", "order.cell.ts");
  writeFileSync(cell, `export const Order = premier.durable({ name: "order" }, async (ctx) => {
    await ctx.sleep("delay", "1s");
    return "ready";
  });`);
  writeFileSync(join(root, "worker.ts"), "export {};");
  assert.equal(run(root, "lock-gen", "src/order.cell.ts", "-o", "types.lock").ok, true);
  const snapshot = readFileSync(join(root, "types.lock"), "utf8");
  assert.equal(JSON.parse(snapshot).workflows.order.module, "src/order.cell.ts");
  for (const entry of ["./src/order.cell.ts", cell]) {
    writeFileSync(join(root, "premier.config.json"), JSON.stringify({
      appId: "shop", typeOracle: { strictLocks: true },
      cells: [{ className: "Orders", binding: "ORDERS", entry }],
    }));
    const built = run(outside, "build", "--cwd", alias);
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.data.projectRoot, alias);
    assert.equal(readFileSync(join(root, "types.lock"), "utf8"), snapshot);
  }
  assert.ok(existsSync(join(root, ".premier/generated/Orders.compiled.ts")));
});

test("strict builds compare the integrity-checked project lock to the compiled sources before writing artifacts", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-strict-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  const cell = join(root, "src", "order.cell.ts");
  const source = (label: string) => `export const Order = premier.durable({ name: "order" }, async (ctx, input: { id: string }) => {
    await ctx.sleep("${label}", "1s");
    return input.id;
  });`;
  writeFileSync(cell, source("delay"));
  writeFileSync(join(root, "worker.ts"), "export {};");
  writeFileSync(join(root, "premier.config.json"), JSON.stringify({
    appId: "shop", typeOracle: { strictLocks: true },
    cells: [{ className: "Orders", binding: "ORDERS", entry: "./src/order.cell.ts" }],
  }));
  const build = () => run(tmpdir(), "build", "--cwd", root);
  const artifact = join(root, ".premier/generated/Orders.compiled.ts");
  const lock = join(root, "types.lock");
  assert.equal(build().exitCode, 3);
  assert.equal(existsSync(artifact), false);
  const generate = () => run(root, "lock-gen", "src/order.cell.ts", "-o", "types.lock");
  assert.equal(generate().ok, true);
  const good = build();
  assert.equal(good.ok, true, JSON.stringify(good));
  const before = readFileSync(artifact, "utf8");
  const snapshot = readFileSync(lock, "utf8");
  writeFileSync(cell, source("new-delay"));
  assert.equal(build().exitCode, 3);
  assert.equal(readFileSync(artifact, "utf8"), before);
  assert.equal(readFileSync(lock, "utf8"), snapshot);
  const report = run(root, "doctor");
  assert.equal(report.checks.find((c: { check: string }) => c.check === "DOC-06").status, "fail");
  assert.equal(generate().ok, true);
  assert.equal(build().ok, true);
  const current = readFileSync(artifact, "utf8");
  const configPath = join(root, "premier.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.typeOracle.previousLock = "deployed.lock";
  writeFileSync(configPath, JSON.stringify(config));
  assert.equal(build().exitCode, 3, "an explicitly required baseline cannot be missing");
  writeFileSync(join(root, "deployed.lock"), snapshot);
  assert.equal(build().exitCode, 3, "regenerating a current lock must not hide a changed suspension label");
  assert.equal(run(root, "doctor").checks.find((c: { check: string }) => c.check === "DOC-06").status, "fail");
  writeFileSync(join(root, "deployed.lock"), readFileSync(lock));
  assert.equal(build().ok, true, "compatible with the separately kept deployed contract");
  config.typeOracle.previousLock = "./types.lock";
  writeFileSync(configPath, JSON.stringify(config));
  assert.equal(build().exitCode, 3, "comparing the current lock to itself bypasses the gate");
  delete config.typeOracle.previousLock;
  config.cells.push({ className: "Returns", binding: "RETURNS", entry: "src/returns.cell.ts" });
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(cell, source("release-three"));
  const second = join(root, "src/returns.cell.ts");
  writeFileSync(second, `export const Return = premier.durable({name: "returns"}, async (ctx, payload: unknown) => {
    await ctx.sleep("s", "1s");
    return payload;
  });`);
  const regenerate = () => run(root, "lock-gen", "src/order.cell.ts", "src/returns.cell.ts", "-o", "types.lock");
  assert.equal(regenerate().ok, true);
  const migrationPath = join(root, "premier.do-migrations.lock.json");
  const migration = readFileSync(migrationPath, "utf8");
  const beforeFailedBuild = readdirSync(join(root, ".premier"));
  const failed = build();
  assert.equal(failed.ok, false);
  assert.ok(failed.diagnostics.some((d: { message: string }) => /unknown/i.test(d.message)), JSON.stringify(failed));
  assert.equal(readFileSync(artifact, "utf8"), current, "second cell failure must preserve the first artifact");
  assert.deepEqual(readdirSync(join(root, ".premier")), beforeFailedBuild);
  assert.equal(readFileSync(migrationPath, "utf8"), migration);
  writeFileSync(second, readFileSync(second, "utf8").replace("payload: unknown", "payload: number"));
  assert.equal(regenerate().ok, true);
  writeFileSync(migrationPath, "invalid");
  assert.equal(build().ok, false);
  assert.equal(readFileSync(artifact, "utf8"), current, "migration checks must precede publication");
  assert.equal(existsSync(join(root, ".premier/generated/Returns.compiled.ts")), false);
  writeFileSync(migrationPath, migration);
  assert.equal(build().ok, true);
  assert.notEqual(readFileSync(artifact, "utf8"), current);
  assert.ok(existsSync(join(root, ".premier/generated/Returns.compiled.ts")));
  writeFileSync(lock, "{}");
  assert.equal(build().exitCode, 3);
});
