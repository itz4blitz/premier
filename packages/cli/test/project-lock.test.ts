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

test("a Node build runs without Worker files and independently locks server imports", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-node-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "server.ts"), 'import { port } from "./listen.ts"; console.log(port);');
  writeFileSync(join(root, "listen.ts"), "export const port = 9090;");
  writeFileSync(join(root, "order.ts"), `export const Order = premier.durable({name:"order"}, async ctx => {
    await ctx.sleep("delay", "1s"); return "ok";
  });`);
  const config = { appId: "orders", deploy: { tool: "node" },
    cells: [{ className: "Orders", binding: "ORDERS", entry: "order.ts" }] };
  writeFileSync(join(root, "premier.config.json"), JSON.stringify(config));
  const first = run(root, "build", "--deployment-lock", "init");
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.data.target, "node");
  assert.equal(first.data.tool, "node");
  const started = spawnSync(process.execPath, [first.data.generatedConfig], { cwd: root, encoding: "utf8" });
  assert.equal(started.stdout.trim(), "9090", started.stderr);
  for (const file of ["premier.do-migrations.lock.json", "premier.deployment.lock.json", ".premier/generated/cloudflare.config.ts"]) {
    assert.equal(existsSync(join(root, file)), false);
  }
  const lock = JSON.parse(readFileSync(join(root, "premier.node.deployment.lock.json"), "utf8"));
  assert.ok(lock.deployment.serverSha256);
  assert.ok(lock.sources["listen.ts"]);
  assert.equal(run(root, "build", "--target", "node", "--deployment-lock", "check").ok, true);
  assert.equal(run(root, "build", "--target", "cloudflare").exitCode, 2);
  writeFileSync(join(root, "listen.ts"), "export const port = 8080;");
  assert.equal(run(root, "build", "--deployment-lock", "check").exitCode, 3);
});

test("deployment lock rejects a bucket-only change without publishing or exposing binding values", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-deploy-bucket-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "worker.ts"), "export {};");
  writeFileSync(join(root, "order.ts"), `export const Order = premier.durable({ name: "order" }, async ctx => {
    await ctx.sleep("delay", "1s");
    return "ok";
  });`);
  const setBucket = (bucketName: string) => writeFileSync(join(root, "premier.config.json"), JSON.stringify({
    appId: "shop",
    cells: [{ className: "Orders", binding: "ORDERS", entry: "order.ts" }],
    bindings: { r2: { PREMIER_BLOBS: { bucketName } }, vars: { MODE: "private-binding-value" } },
  }));
  const build = (mode: string) => run(root, "build", "--deployment-lock", mode);
  const lock = "premier.deployment.lock.json";
  const generated = join(root, ".premier/generated/cloudflare.config.ts");
  setBucket("production-checkpoints");
  const first = build("init");
  assert.equal(first.ok, true, JSON.stringify(first));
  const baseline = readFileSync(join(root, lock), "utf8");
  const before = readFileSync(generated, "utf8");
  assert.match(before, /production-checkpoints/);
  assert.doesNotMatch(baseline, /production-checkpoints|private-binding-value/);
  setBucket("empty-checkpoints");
  const rejected = build("check");
  assert.equal(rejected.exitCode, 3);
  assert.doesNotMatch(JSON.stringify(rejected), /empty-checkpoints|private-binding-value/);
  assert.equal(readFileSync(generated, "utf8"), before);
  assert.equal(build("candidate").ok, true);
  const candidate = readFileSync(join(root, ".premier/generated", lock), "utf8");
  assert.notEqual(candidate, baseline);
  assert.doesNotMatch(candidate, /empty-checkpoints|private-binding-value/);
  assert.equal(readFileSync(join(root, lock), "utf8"), baseline);
});

test("deployment lock checks the starter's root Cloudflare config before deploy", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-cf-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "premier.config.json"), JSON.stringify({
    appId: "shop", cells: [{ className: "Orders", binding: "ORDERS", entry: "order.ts" }],
  }));
  writeFileSync(join(root, "worker.ts"), "export {};");
  writeFileSync(join(root, "order.ts"), 'export const Order = premier.durable({ name: "order" }, async (ctx) => { await ctx.sleep("wait", "1s"); return 1; });');
  const wrapper = join(root, "cloudflare.config.ts");
  const original = 'export { default } from "./.premier/generated/cloudflare.config.ts";\n';
  const build = (mode = "check") => run(root, "build", "--deployment-lock", mode);
  writeFileSync(wrapper, original);
  assert.equal(build("init").ok, true);
  assert.equal(build().ok, true);
  writeFileSync(wrapper, 'export { default } from "./other.ts";');
  assert.equal(build().exitCode, 3);
  rmSync(wrapper);
  const missing = build();
  assert.equal(missing.exitCode, 3);
  assert.match(missing.diagnostics[0].message, /cloudflare\.config\.ts/);
  writeFileSync(wrapper, original.replaceAll("\n", "\r\n"));
  assert.equal(build().ok, true);
});

test("deployment lock covers Worker re-exports, installed packages and pending generated modules", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-worker-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  write("premier.config.json", JSON.stringify({
    appId: "shop", cells: [{ className: "Orders", binding: "ORDERS", entry: "order.ts" }],
  }));
  write("order.ts", 'export const Order = premier.durable({ name: "order" }, async (ctx) => { await ctx.sleep("wait", "1s"); return 1; });');
  write("worker.ts", 'export { route } from "./barrel"; import "./.premier/generated/Orders.compiled.ts";');
  write("barrel.ts", 'export { route } from "./routing.js";');
  const routing = 'import { suffix } from "routing"; export const route = () => "orders-" + suffix;';
  write("routing.ts", routing);
  mkdirSync(join(root, "node_modules/routing"), { recursive: true });
  write("node_modules/routing/index.js", "export const suffix = 1;");
  const build = (mode = "check") => run(root, "build", "--deployment-lock", mode);
  const first = build("init");
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(build().ok, true);
  const lock = readFileSync(join(root, "premier.deployment.lock.json"), "utf8");
  assert.doesNotMatch(lock, /orders-|\.build-/);
  write("routing.ts", routing.replace("orders-", "other-"));
  assert.equal(build().exitCode, 3);
  rmSync(join(root, "routing.ts"));
  assert.equal(build().exitCode, 3);
  write("routing.ts", routing);
  write("node_modules/routing/index.js", "export const suffix = 2;");
  assert.equal(build().exitCode, 3);
  write("node_modules/routing/index.js", "export const suffix = 1;");
  assert.equal(build().ok, true);
  write("package-lock.json", "{}");
  assert.equal(build().exitCode, 3);
  assert.equal(readFileSync(join(root, "premier.deployment.lock.json"), "utf8"), lock);
});

test("the deployment lock compares the staged static asset directory before publishing the driver", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-assets-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configure = (directory: string) => writeFileSync(join(root, "premier.config.json"), JSON.stringify({
    appId: "shop", assets: { directory }, cells: [{ className: "Orders", binding: "ORDERS", entry: "order.ts" }],
  }));
  writeFileSync(join(root, "worker.ts"), "export {};");
  writeFileSync(join(root, "order.ts"), 'export const Order = premier.durable({ name: "order" }, async (ctx) => { await ctx.sleep("wait", "1s"); return 1; });');
  const build = (mode = "check") => run(root, "build", "--deployment-lock", mode);
  configure("dist/client");
  assert.equal(build("init").ok, true);
  assert.equal(build().ok, true);
  const driver = join(root, "wrangler.config.ts");
  const prior = readFileSync(driver, "utf8");
  configure("dist/other");
  const check = build();
  assert.equal(check.exitCode, 3);
  assert.match(check.diagnostics[0].message, /wrangler\.config\.ts/);
  assert.equal(readFileSync(driver, "utf8"), prior);
  assert.equal(build("candidate").ok, true);
  assert.equal(build().exitCode, 3);
  const lock = "premier.deployment.lock.json";
  writeFileSync(join(root, lock), readFileSync(join(root, ".premier/generated", lock)));
  assert.equal(build().ok, true);
});

test("deployment builds keep a reviewed baseline across local builds, provider edits and cell remapping", t => {
  const root = mkdtempSync(join(tmpdir(), "premier-deploy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = {
    appId: "shop",
    cells: [{ className: "Orders", binding: "ORDERS", entry: "order.ts" }],
  };
  const configFile = join(root, "premier.config.json");
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(join(root, "worker.ts"), "export {};");
  const provider = join(root, "provider.ts");
  writeFileSync(provider, "export const currency = 'USD';\n");
  const source = `import { currency } from "./provider.ts";
    export const Order = premier.durable({ name: "order" }, async (ctx, input: { id: string }) => {
      await ctx.sleep("delay", "1s");
      return { id: input.id, currency };
    });`;
  const order = join(root, "order.ts");
  writeFileSync(order, source);
  const build = (...args: string[]) => run(tmpdir(), "build", "--cwd", root, ...args);
  const deploy = () => build("--deployment-lock", "check");
  const baseline = join(root, "premier.deployment.lock.json");
  const artifact = join(root, ".premier/generated/Orders.compiled.ts");
  assert.equal(deploy().exitCode, 3, "a clean checkout must not silently become a first deployment");
  assert.equal(existsSync(artifact), false);
  assert.equal(build("--deployment-lock", "other").exitCode, 2);
  assert.equal(build("--deployment-lock", "check", "--deployment-lock", "init").exitCode, 2);
  const init = build("--deployment-lock", "init");
  assert.equal(init.ok, true, JSON.stringify(init));
  const saved = readFileSync(baseline, "utf8");
  assert.match(saved, /rplan:/);
  assert.equal(build("--deployment-lock", "init").exitCode, 3, "no replacement through init");
  assert.equal(deploy().ok, true);
  const first = readFileSync(artifact, "utf8");
  writeFileSync(order, source.replace('"delay"', '"another"'));
  assert.equal(deploy().exitCode, 3);
  assert.equal(readFileSync(artifact, "utf8"), first, "a rejected deploy must not publish the staged build");
  assert.equal(build().ok, true, "local development can still build new plans");
  assert.equal(run(root, "lock-gen", "order.ts", "-o", "types.lock").ok, true);
  assert.equal(deploy().exitCode, 3, "local builds and a regenerated types.lock cannot bless new plans");
  writeFileSync(order, source.replaceAll("\n", "\r\n"));
  writeFileSync(provider, "export const currency = 'USD';\r\n");
  assert.equal(deploy().ok, true, "Git line-ending conversion must not break the baseline");
  writeFileSync(provider, "export const currency = 'EUR';\n");
  const changed = deploy();
  assert.equal(changed.exitCode, 3);
  assert.match(changed.diagnostics[0].message, /provider\.ts/);
  assert.equal(build("--deployment-lock", "candidate").ok, true);
  const proposal = readFileSync(join(root, ".premier/generated/premier.deployment.lock.json"), "utf8");
  assert.notEqual(proposal, saved);
  assert.equal(readFileSync(baseline, "utf8"), saved);
  assert.equal(deploy().exitCode, 3, "generating a proposal never approves it");
  writeFileSync(provider, "export const currency = 'USD';\n");
  config.cells[0].binding = "ANOTHER";
  writeFileSync(configFile, JSON.stringify(config));
  assert.equal(deploy().exitCode, 3);
  assert.equal(readFileSync(baseline, "utf8"), saved);
  writeFileSync(baseline, "{}");
  assert.equal(deploy().exitCode, 3);
});
