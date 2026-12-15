// SPDX-License-Identifier: MIT OR Apache-2.0
// Run on each target machine using the exact tarballs from the package job.
// An empty npm cache and --offline make a missing optional binary a hard failure.
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PACKAGE_TARGETS } from "../packages/compiler-binaries/generate.ts";

const [directory, target, thirdParty] = process.argv.slice(2);
assert.ok(directory && target && thirdParty, "Usage: node scripts/verify-platform-install.ts <tarballs-dir> <os-arch> <install-deps-dir>");
assert.equal(process.platform + "-" + process.arch, target, "Run on the requested platform with a native Node binary");
const root = mkdtempSync(path.join(os.tmpdir(), "premier-platform-"));
const env = { ...process.env, npm_config_cache: path.join(root, "cache") } as NodeJS.ProcessEnv;
for (const name of ["PREMIER_NATIVE_BIN", "PREMIER_COMPILE_BIN", "PREMIER_LSP_BIN", "CARGO_TARGET_DIR", "NODE_PATH", "NPM_TOKEN", "NODE_AUTH_TOKEN"]) delete env[name];
const modules = path.join(root, "node_modules");
const app = path.join(root, "orders");
const js = ["create-premier", "cli", "core", "cde", "runtime", "testing", "ai", "client"];
const dependency = (name: string) => [
  name === "create-premier" ? name : "@premierdev/" + name,
  "file:" + path.resolve(directory, name + ".tgz").replaceAll("\\", "/"),
];
const platform = target === "win32-arm64" ? "win32-x64" : target;
const compiler = "@premierdev/compiler-" + platform;
const run = (file: string, args: string[], cwd = root, input?: string) =>
  execFileSync(process.execPath, [file, ...args], { cwd, env, encoding: "utf8", windowsHide: true, timeout: 90_000, input });

try {
  const dependencies = Object.fromEntries(js.map(dependency));
  const overrides = Object.fromEntries(PACKAGE_TARGETS.map(t => dependency("compiler-" + t)));
  overrides.esbuild = "file:" + path.resolve(thirdParty, "esbuild.tgz").replaceAll("\\", "/");
  overrides["@esbuild/" + target] = "file:" + path.resolve(thirdParty, "esbuild-" + target + ".tgz").replaceAll("\\", "/");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true, type: "module", dependencies, overrides }));
  execSync("npm install --offline --include=optional --ignore-scripts --no-fund --no-audit", { cwd: root, env, stdio: "inherit", timeout: 90_000 });
  const cli = path.join(modules, "@premierdev/cli/dist/cli.js");
  const manifest = (name: string) => JSON.parse(readFileSync(path.join(modules, name, "package.json"), "utf8"));
  const version = manifest("@premierdev/cli").version;
  assert.equal(manifest("esbuild").version, manifest("@premierdev/cli").dependencies.esbuild);
  assert.equal(manifest("@esbuild/" + target).version, manifest("esbuild").version);
  assert.equal(manifest(compiler).version, version);
  const native = path.join(modules, compiler, target === "win32-arm64" ? "arm64" : "");
  writeFileSync(path.join(root, "resolve.mjs"), `
    import { resolveCompilerBinary, resolveLspBinary } from "@premierdev/cli";
    process.stdout.write(JSON.stringify([resolveCompilerBinary(), resolveLspBinary()]));
  `);
  const executables: string[] = JSON.parse(run("resolve.mjs", []));
  // macOS exposes the same temporary directory through /var and /private/var.
  // Compare the resolved binaries themselves, including the native Windows ARM subdirectory.
  const suffix = process.platform === "win32" ? ".exe" : "";
  assert.deepEqual(executables.map(file => realpathSync(file)),
    ["premier-compile", "premier-lsp"].map(name => realpathSync(path.join(native, name + suffix))));
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { processId: null, rootUri: null, capabilities: {} } });
  const reply = run(cli, ["lsp"], root, `Content-Length: ${Buffer.byteLength(init)}\r\n\r\n${init}`);
  assert.match(reply, /"name":"premier-lsp"/);
  run(path.join(modules, "create-premier/dist/bin.js"), ["orders"]);
  writeFileSync(path.join(root, "compile.mjs"), `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { createCompilerSession } from "@premierdev/cli";
    const session = createCompilerSession();
    assert.ok(session, "could not load the packaged Node-API addon");
    const file = "orders/src/refund.cell.ts";
    const source = readFileSync(file);
    const result = session.compileSource(source, file, {sourceMap:true});
    assert.ok(result.code.length > 0 && result.metadata.functions.length > 0);
    assert.equal(JSON.parse(result.sourceMap).version, 3);
    assert.equal(session.compileSource(source, file).code, result.code);
    assert.equal(session.stats().hits, 1);
  `);
  run("compile.mjs", []);
  run(cli, ["check", "src/refund.cell.ts"], app);
  run(cli, ["build"], app);
  const tests = run("--test", ["test/refund.test.ts"], app);
  assert.match(tests, /pass [1-9]/);
  assert.match(tests, /fail 0/);
  console.log(`PASS ${target} Premier ${version} offline install, native compiler, language server and starter tests`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
