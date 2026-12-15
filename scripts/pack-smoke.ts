// SPDX-License-Identifier: MIT OR Apache-2.0
// Pack-and-install smoke test: what a user would get from the registry, without a registry.
// Builds the packages, packs them (plus the compiler package for this machine, made from the locally built binaries),
// installs the tarballs in an empty project outside the repo, runs the create-premier bin from its tarball, then
// installs, compiles and tests the project it wrote. Third-party dependencies come from the registry or pnpm's store.
// Usage: node scripts/pack-smoke.ts [--keep] [--tarballs <dir>]
//   --keep            leaves the temp directory in place
//   --tarballs <dir>  after everything passed, copies the tarballs to <dir>: the release workflow publishes those

import assert from "node:assert/strict";
import { execFile, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { startHost } from "../packages/cli/src/host.ts";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { resolveCompilerBinary, resolveLspBinary } from "../packages/cli/src/index.ts";
import { TARGETS, PACKAGE_TARGETS, binaryName, lspBinaryName } from "../packages/compiler-binaries/generate.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGES = ["cde", "core", "client", "runtime", "ai", "testing", "cli", "vite", "create-premier"];
const HOST = `${process.platform}-${process.arch}`;
const HOST_PACKAGE = HOST === "win32-arm64" ? "win32-x64" : HOST;
const HOST_PREFIX = HOST === "win32-arm64" ? "win32-x64/arm64" : HOST;
assert.ok(TARGETS.includes(HOST), `no compiler package is defined for ${HOST}`);
const tarballsOut = process.argv.includes("--tarballs") ? process.argv[process.argv.indexOf("--tarballs") + 1] : undefined;
assert.ok(!process.argv.includes("--tarballs") || tarballsOut, "--tarballs needs a directory");

const compilerBinary = resolveCompilerBinary();
const lspBinary = resolveLspBinary(); // cargo build -p premier_compiler_cli -p premier_lsp -p premier_napi
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "premier-pack-smoke-"));
const posix = (p: string) => p.replaceAll("\\", "/");
console.log(`Working in ${tmp} (left in place if a step fails)`);

// What the installed packages see: no compiler from the environment, so it can only come from the platform package.
const env: NodeJS.ProcessEnv = { ...process.env };
// Nor a registry credential: these installs fetch third-party packages and run workerd's install script.
for (const name of ["PREMIER_NATIVE_BIN", "PREMIER_COMPILE_BIN", "PREMIER_LSP_BIN", "CARGO_TARGET_DIR", "NODE_TEST_CONTEXT", "NPM_TOKEN", "NODE_AUTH_TOKEN"]) delete env[name];

function sh(cwd: string, command: string): string {
  console.log(`\n$ ${command}   (in ${path.relative(tmp, cwd) || path.basename(cwd)})`);
  const out = execSync(command, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  process.stdout.write(out);
  return out;
}
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;

// 1. Build every package from a clean dist.
for (const pkg of PACKAGES) fs.rmSync(path.join(ROOT, "packages", pkg, "dist"), { recursive: true, force: true });
sh(ROOT, "pnpm run build");

// 2. Pack. The compiler package for this machine is staged outside the repo with the binaries in it; the other
//    platforms are packed without them (in a release, with the ones the workflow put there), only so that no install
//    has to ask a registry about them. Each package's prepack script puts the licence texts in its tarball.
const tarballs = path.join(tmp, "tarballs");
fs.mkdirSync(tarballs);
const overrides: Record<string, string> = {};
const pack = (dir: string, name: string) => {
  const file = path.join(tarballs, `${name.replace("@premierdev/", "")}.tgz`);
  sh(dir, `pnpm pack --out "${file}"`);
  overrides[name] = `file:${posix(file)}`;
};
for (const pkg of PACKAGES) pack(path.join(ROOT, "packages", pkg), readJson(path.join(ROOT, "packages", pkg, "package.json")).name);
for (const target of PACKAGE_TARGETS) {
  let dir = path.join(ROOT, "packages", "compiler-binaries", target);
  if (target === HOST_PACKAGE) {
    // Staged at the depth it has in the repo, next to what its prepack script reads: the licence texts and the script.
    const stage = path.join(tmp, "stage");
    const staged = path.join(stage, "packages", "compiler-binaries", target);
    fs.cpSync(dir, staged, { recursive: true });
    for (const rel of ["LICENSE-MIT", "LICENSE-APACHE", "scripts/pack-licences.ts"]) fs.cpSync(path.join(ROOT, rel), path.join(stage, rel));
    const binDir = HOST === "win32-arm64" ? path.join(staged, "arm64") : staged;
    fs.mkdirSync(binDir, { recursive: true });
    const lib = process.platform === "win32" ? "premier_napi.dll" : process.platform === "darwin" ? "libpremier_napi.dylib" : "libpremier_napi.so";
    const built = path.join(path.dirname(compilerBinary), lib);
    const addon = fs.existsSync(built) ? built : path.join(path.dirname(compilerBinary), "premier-native.node");
    fs.copyFileSync(addon, path.join(binDir, "premier-native.node"));
    for (const [from, name] of [[compilerBinary, binaryName(process.platform)], [lspBinary, lspBinaryName(process.platform)]]) {
      fs.copyFileSync(from, path.join(binDir, name));
      fs.chmodSync(path.join(binDir, name), 0o755);
    }
    dir = staged;
  }
  pack(dir, `@premierdev/compiler-${target}`);
}

// Every tarball carries both licence texts, and the copies made for packing are gone from the repo again.
const LICENCES = ["LICENSE-MIT", "LICENSE-APACHE"];
assert.equal(fs.readdirSync(tarballs).length, PACKAGES.length + PACKAGE_TARGETS.length);
for (const tarball of fs.readdirSync(tarballs)) {
  // A relative name: GNU tar, first on the PATH of a Windows runner's bash, reads "C:" as a remote host.
  const entries = execSync(`tar -tzf ${tarball}`, { cwd: tarballs, encoding: "utf8" }).split(/\r?\n/);
  for (const licence of LICENCES) assert.ok(entries.includes(`package/${licence}`), `${tarball}: ${licence} is missing`);
}
for (const dir of [...PACKAGES, ...PACKAGE_TARGETS.map((t) => `compiler-binaries/${t}`)]) {
  for (const licence of LICENCES) assert.ok(!fs.existsSync(path.join(ROOT, "packages", dir, licence)), `packages/${dir}/${licence} was left behind by postpack`);
}
console.log(`\nAll ${PACKAGES.length + PACKAGE_TARGETS.length} tarballs carry ${LICENCES.join(" and ")}.`);

// Every Premier name resolves to a tarball, and a lookup of the scope on a registry fails instead of going out.
const offlinePremier = (dir: string) => {
  // Appended, so the settings create-premier wrote for its project stay in force.
  fs.appendFileSync(
    path.join(dir, "pnpm-workspace.yaml"),
    `overrides:\n${Object.entries(overrides).map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}\n`).join("")}`,
  );
  fs.writeFileSync(path.join(dir, ".npmrc"), "@premierdev:registry=http://127.0.0.1:9/\n");
};

// 3. An empty project that installs every tarball, imports each package by name, and runs the create-premier bin.
const empty = path.join(tmp, "empty");
fs.mkdirSync(empty);
fs.writeFileSync(path.join(empty, "pnpm-workspace.yaml"), "allowBuilds:\n  esbuild: true\n");
const manifests = PACKAGES.map((pkg) => readJson(path.join(ROOT, "packages", pkg, "package.json")));
fs.writeFileSync(
  path.join(empty, "package.json"),
  JSON.stringify({ name: "empty", private: true, type: "module", dependencies: Object.fromEntries(manifests.map(({ name, version }) => [name, version])) }, null, 2),
);
offlinePremier(empty);
sh(empty, "pnpm install");

const entries: Record<string, string> = {};
for (const { name, version, exports: sourceExports } of manifests) {
  const installedDir = path.join(empty, "node_modules", name);
  const installed = readJson(path.join(installedDir, "package.json"));
  assert.equal(installed.version, version, `${name}: installed tarball version`);
  assert.equal(installed.main, "./dist/index.js", `${name}: main`);
  assert.equal(installed.types, "./dist/index.d.ts", `${name}: types`);
  assert.ok(!JSON.stringify(installed).includes("workspace:"), `${name}: a workspace: range was published`);
  const expected = ["LICENSE-APACHE", "LICENSE-MIT", "README.md", "dist", "package.json"];
  if (name === "create-premier") {
    expected.push("templates");
    assert.deepEqual(fs.readdirSync(path.join(installedDir, "templates")).sort(),
      ["Dockerfile", "dockerignore", "lib.ts", "refund.cell.ts", "refund.test.ts", "server.ts", "worker.ts"].map(f => f + ".tmpl"));
  }
  assert.deepEqual(fs.readdirSync(installedDir).filter((f) => f !== "node_modules").sort(), expected, `${name}: files`);
  // Catch both a subpath omitted from publishConfig and a published subpath pointing at a missing build artifact.
  assert.deepEqual(Object.keys(installed.exports).sort(), Object.keys(sourceExports).sort(), `${name}: public entry points`);
  for (const subpath of Object.keys(installed.exports)) {
    const specifier = name + subpath.slice(1);
    const target = installed.exports[subpath];
    assert.match(target.default, /^\.\/dist\/.+\.js$/, `${specifier}: JavaScript`);
    assert.match(target.types, /^\.\/dist\/.+\.d\.ts$/, `${specifier}: declarations`);
    assert.ok(fs.statSync(path.join(installedDir, target.types)).isFile(), `${specifier}: declarations missing`);
    entries[specifier] = fs.realpathSync(path.join(installedDir, target.default));
  }
}
// A public example can name a subpath missing from both source and publishConfig.
const docs = path.join(ROOT, "apps/docs/src/content/docs/docs");
for (const name of fs.readdirSync(docs, { recursive: true, encoding: "utf8" })) {
  if (!name.endsWith(".mdx")) continue;
  const source = fs.readFileSync(path.join(docs, name), "utf8");
  for (const match of source.matchAll(/\b(?:from\s+|import\s*\(\s*)["'](@premierdev\/[\w/-]+)["']/g)) {
    assert.ok(entries[match[1]], `${name} imports an unpublished path: ${match[1]}`);
  }
}
fs.writeFileSync(
  path.join(empty, "import-all.js"),
  `import assert from "node:assert/strict";
import fs from "node:fs";
for (const [name, target] of Object.entries(${JSON.stringify(entries)})) {
  assert.equal(fs.realpathSync(new URL(import.meta.resolve(name))), target, name);
  const count = Object.keys(await import(name)).length;
  assert.ok(count > 0, name + " has no runtime exports");
  console.log(name, count, "exports");
}
assert.equal(typeof (await import("@premierdev/runtime/router")).createAppRouter, "function");
assert.equal(typeof (await import("@premierdev/runtime/node-sqlite")).openNodeSqliteStorage, "function");
assert.equal(typeof (await import("@premierdev/runtime/node-host")).startNodeHost, "function");
assert.equal(typeof (await import("@premierdev/runtime/host")).openCellHost, "function");
assert.equal(typeof (await import("@premierdev/client/http")).createHttpAdapter, "function");
const transitions = await import("@premierdev/runtime/transitions");
assert.equal(typeof (await import("@premierdev/runtime/transition-waits")).createVersionedWorker, "function");
assert.equal(typeof (await import("@premierdev/runtime/sqlite-group")).createGroupedSqliteTransitionStore, "function");
assert.equal(typeof (await import("@premierdev/runtime/postgres-group")).createGroupedPostgresTransitionStore, "function");
assert.equal(typeof (await import("@premierdev/runtime/transition-scheduler")).startTransitionScheduler, "function");
for (const fn of ["createTransitionWorker", "pinTransitionBuild", "createSqliteTransitionStore", "createPostgresTransitionStore", "DynamoTransitionStore"]) {
  assert.equal(typeof transitions[fn], "function", fn);
}
assert.equal(typeof (await import("@premierdev/runtime")).startCellAlarms, "function");
const { createCompilerSession, resolveCompilerBinary, resolveLspBinary } = await import("@premierdev/cli");
assert.ok(createCompilerSession(), "packaged Node-API addon unavailable");
console.log("compiler:", resolveCompilerBinary());
console.log("lsp:", resolveLspBinary());

// Exercise the lazy Node loader too. A successful root import can't detect a stale .ts specifier inside load().
const { createNodeCodeModeLoader, sealRef } = await import("@premierdev/runtime");
const sealedRef = await sealRef(
  { server: "smoke", allowedTools: [], maxInvocations: 0, tenantId: "t", principalId: "p", scopes: [], requestId: "r" },
  {
    keyRing: { activeKid: "smoke", keys: { smoke: crypto.randomUUID() } },
    aad: { tenantId: "t", workflowId: "mcp", executionId: "e", stepSeq: 1, purpose: "mcp" },
    expiresAtMs: Date.now() + 60_000,
  },
);
const run = await createNodeCodeModeLoader().load({
  code: "return 6 * 7;", allowedToolNames: [], globalOutbound: null,
  timeoutMs: 10_000, maxConsoleBytes: 512, sealedRef,
  env: { HOST: { invocationsUsed: 0, maxInvocations: 0, async invoke() { throw new Error("No tools allowed"); } } },
});
assert.equal(run.result, 42);
console.log("Node Code Mode loader returned", run.result);
`,
);
const imported = sh(empty, "node import-all.js");
assert.match(posix(imported), new RegExp(`compiler: .*node_modules/@premierdev/compiler-${HOST_PREFIX}/`), "the compiler must come from the platform package");
assert.match(posix(imported), new RegExp(`lsp: .*node_modules/@premierdev/compiler-${HOST_PREFIX}/`), "the language server must come from the platform package");

sh(empty, "pnpm exec premier --help");
// A real initialize request: the installed language server must answer it. Content-Length counts bytes, not UTF-16 units.
const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { processId: null, rootUri: null, capabilities: {}, clientInfo: { name: "pack-smöke" } } });
console.log("\n$ pnpm exec premier lsp   (an initialize request on stdin)");
const lspReply = execSync("pnpm exec premier lsp", { cwd: empty, env, encoding: "utf8", input: `Content-Length: ${Buffer.byteLength(initialize)}\r\n\r\n${initialize}`, stdio: ["pipe", "pipe", "inherit"] });
assert.match(lspReply, /^Content-Length: \d+\r\n\r\n/, "the reply is a framed LSP message");
assert.match(lspReply, /"id":1/);
assert.match(lspReply, /"name":"premier-lsp"/);
sh(empty, "pnpm exec create-premier ../my-app");

// 4. The project create-premier wrote: install, compile, test.
const app = path.join(tmp, "my-app");
offlinePremier(app);
sh(app, "pnpm install");
sh(app, "pnpm run check");
// A fresh Docker build has never generated the module or its parent directory.
sh(app, "pnpm run lock:node");
sh(app, "pnpm run check:node");
sh(app, "pnpm run compile");
assert.ok(fs.existsSync(path.join(app, ".premier", "generated", "RefundCell.compiled.ts")), "compile wrote the compiled module");
sh(app, "pnpm run build");
assert.ok(fs.existsSync(path.join(app, ".premier", "generated", "cloudflare.config.ts")), "build wrote the deployed configuration");
assert.ok(fs.existsSync(path.join(app, ".premier", "generated", "node.mjs")), "build wrote the Node entrypoint");
sh(app, "pnpm exec premier build --deployment-lock init");
sh(app, "pnpm exec premier build --deployment-lock check");
const lock = readJson(path.join(app, "premier.deployment.lock.json"));
assert.ok(lock.sources["cloudflare.config.ts"], "starter tracks the config used by cf deploy");
assert.match(lock.deployment.workerSha256, /^[a-f0-9]{64}$/);
const workerFile = path.join(app, "src/worker.ts");
const workerSource = fs.readFileSync(workerFile, "utf8");
const helper = path.join(app, "src/routing.ts");
fs.writeFileSync(workerFile, 'import { route } from "./routing.ts";\n' + workerSource.replace(
  "createPremierWorkerHandler({", "createPremierWorkerHandler({ resolveCellKey: route,",
));
fs.writeFileSync(helper, 'export const route = () => "orders-1";');
sh(app, "pnpm exec premier build --deployment-lock candidate");
const candidate = readJson(path.join(app, ".premier/generated/premier.deployment.lock.json"));
assert.ok(candidate.sources["src/routing.ts"]);
fs.writeFileSync(path.join(app, "premier.deployment.lock.json"), JSON.stringify(candidate));
sh(app, "pnpm exec premier build --deployment-lock check");
fs.writeFileSync(helper, 'export const route = () => "orders-2";');
assert.throws(() => execSync("node node_modules/@premierdev/cli/dist/cli.js build --deployment-lock check --json", { cwd: app, env, stdio: "pipe" }),
  (error: { status?: number; stdout?: Buffer }) => error.status === 3 && Boolean(error.stdout?.includes("routing.ts")));
fs.writeFileSync(workerFile, workerSource);
fs.rmSync(helper);
fs.writeFileSync(path.join(app, "premier.deployment.lock.json"), JSON.stringify(lock));
sh(app, "pnpm exec premier build --deployment-lock check");
sh(app, "pnpm run doctor");
// With the real cf installed, so cloudflare.config.ts is checked against its types too.
sh(app, "pnpm run typecheck");
const tested = sh(app, "pnpm test");
assert.match(tested, /pass [1-9]/);
assert.match(tested, /fail 0/);

// Exercise the README's approval workflow and restart test with only the starter's dependencies.
const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replaceAll("\r\n", "\n");
const snippets = [...readme.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map(m => m[1]);
for (const [file, marker] of [["src/approval.cell.ts", "export const approval ="], ["test/approval.test.ts", "approval survives a restart"]]) {
  const snippet = snippets.find(code => code.includes(marker));
  assert.ok(snippet, `README is missing the snippet for ${file}`);
  fs.writeFileSync(path.join(app, file), snippet);
}
sh(app, "pnpm exec premier compile src/approval.cell.ts -o .premier/generated/approval.compiled.ts");
sh(app, "pnpm exec tsc --noEmit");
assert.match(sh(app, "node --test test/approval.test.ts"), /pass 1\b/);

// 5. The actual server snippets must run against the Worker from the installed starter.
// A production-only caller also catches dependencies present only through @premierdev/testing.
const server = path.join(tmp, "caller");
fs.mkdirSync(path.join(server, "lib"), { recursive: true });
const guide = fs.readFileSync(path.join(ROOT, "apps/docs/src/content/docs/docs/calling-from-your-app.mdx"), "utf8").replaceAll("\r\n", "\n");
const install = guide.match(/^npm install (.*)$/m);
assert.ok(install, "server dependencies in the calling guide");
const dependencies: Record<string, string> = {};
for (const name of install[1].split(" ")) {
  const manifest = manifests.find((item) => item.name === name);
  assert.ok(manifest, `unexpected server dependency ${name}`);
  dependencies[name] = manifest.version;
}
fs.writeFileSync(path.join(server, "package.json"), JSON.stringify({ name: "caller", private: true, dependencies }));
offlinePremier(server);
sh(server, "pnpm install --prod");
for (const file of ["lib/premier.mts", "refund.mts"]) {
  const snippet = guide.split('```ts title="' + file + '"\n')[1]?.split("\n```")[0];
  assert.ok(snippet, `missing ${file} in the calling guide`);
  fs.writeFileSync(path.join(server, file), snippet);
}
// A direct esbuild bundle would bypass the cf build driver and the generated deployment config.
// Run the actual Cloudflare build locally, then exercise its output without publishing anything.
sh(app, "pnpm exec cf build");
const output = path.join(app, ".cloudflare", "output", "v1", "workers", "default");
const config = readJson(path.join(output, "worker.config.json"));
assert.equal(config.env.REFUND_CELL.exportName, "RefundCell");
assert.equal(config.exports.RefundCell.storage, "sqlite");
const bundle = fs.readFileSync(path.join(output, "bundle", config.manifest.mainModule), "utf8");
const key = crypto.randomUUID();
const worker = new Miniflare(convertV4MiniflareOptions({
  modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle }],
  compatibilityDate: config.compatibilityDate,
  compatibilityFlags: config.compatibilityFlags,
  durableObjects: { REFUND_CELL: { className: "RefundCell", useSQLite: true } },
  bindings: { PREMIER_RPC_KEY: key, STRIPE_KEY: "sk_test_scaffold" },
}));
try {
  const origin = (await worker.ready).origin;
  const { stdout } = await promisify(execFile)(process.execPath, ["refund.mts"], {
    cwd: server, timeout: 30_000, windowsHide: true,
    env: { ...env, PREMIER_URL: origin, PREMIER_RPC_KEY: key },
  });
  assert.match(stdout, /RUNNING WaitEvent\r?\nCOMPLETED refunded/);
  console.log("Signed refund guide passed against the packed Worker.");
} finally {
  await worker.dispose();
}

// Exercise the self-host build independently of the Cloudflare build and the workspace binaries.
fs.rmSync(path.join(app, ".premier", "generated"), {recursive: true, force: true});
sh(app, "pnpm exec premier build --target self-host");
const host = await startHost({cwd: app, port: 0, bindings: {PREMIER_RPC_KEY: key, STRIPE_KEY: "sk_test_scaffold"}});
try {
  const { stdout } = await promisify(execFile)(process.execPath, ["refund.mts"], {
    cwd: server, timeout: 30_000, windowsHide: true,
    env: { ...env, PREMIER_URL: host.origin, PREMIER_RPC_KEY: key },
  });
  assert.match(stdout, /RUNNING WaitEvent\r?\nCOMPLETED refunded/);
  console.log("Signed refund guide passed against the self-hosted Worker.");
} finally {
  await host.close();
}
if (tarballsOut) fs.cpSync(tarballs, tarballsOut, { recursive: true });
if (process.argv.includes("--keep")) console.log(`\nKept ${tmp}: the scaffolded project, installed from the tarballs, is in ${app}`);
else fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nPASS [pack-smoke]: ${PACKAGES.length} packages and the ${HOST} compiler and language server packed, installed from tarballs, scaffolded, compiled and tested.`);
