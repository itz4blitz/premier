// SPDX-License-Identifier: MIT OR Apache-2.0
// Pack-and-install smoke test: what a user would get from the registry, without a registry.
// Builds the packages, packs them (plus the compiler package for this machine, made from the locally built binary),
// installs the tarballs in an empty project outside the repo, runs the create-premier bin from its tarball, then
// installs, compiles and tests the project it wrote. Third-party dependencies come from the registry or pnpm's store.
// Usage: node scripts/pack-smoke.ts [--keep]   (--keep leaves the temp directory in place)

import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { TARGETS, binaryName } from "../packages/compiler-binaries/generate.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGES = ["cde", "core", "client", "runtime", "ai", "testing", "cli", "vite", "create-premier"];
const HOST = `${process.platform}-${process.arch}`;
assert.ok(TARGETS.includes(HOST), `no compiler package is defined for ${HOST}`);

const compilerBinary = resolveCompilerBinary();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "premier-pack-smoke-"));
const posix = (p: string) => p.replaceAll("\\", "/");
console.log(`Working in ${tmp} (left in place if a step fails)`);

// What the installed packages see: no compiler from the environment, so it can only come from the platform package.
const env: NodeJS.ProcessEnv = { ...process.env };
for (const name of ["PREMIER_COMPILE_BIN", "CARGO_TARGET_DIR", "NODE_TEST_CONTEXT"]) delete env[name];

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

// 2. Pack. The compiler package for this machine is staged outside the repo with the binary in it; the other
//    platforms are packed empty, only so that no install has to ask a registry about them.
const tarballs = path.join(tmp, "tarballs");
fs.mkdirSync(tarballs);
const overrides: Record<string, string> = {};
const pack = (dir: string, name: string) => {
  const file = path.join(tarballs, `${name.replace("@premier/", "")}.tgz`);
  sh(dir, `pnpm pack --out "${file}"`);
  overrides[name] = `file:${posix(file)}`;
};
for (const pkg of PACKAGES) pack(path.join(ROOT, "packages", pkg), readJson(path.join(ROOT, "packages", pkg, "package.json")).name);
for (const target of TARGETS) {
  let dir = path.join(ROOT, "packages", "compiler-binaries", target);
  if (target === HOST) {
    const staged = path.join(tmp, "compiler", target);
    fs.cpSync(dir, staged, { recursive: true });
    fs.copyFileSync(compilerBinary, path.join(staged, binaryName(process.platform)));
    fs.chmodSync(path.join(staged, binaryName(process.platform)), 0o755);
    dir = staged;
  }
  pack(dir, `@premier/compiler-${target}`);
}

// Every Premier name resolves to a tarball, and a lookup of the scope on a registry fails instead of going out.
const offlinePremier = (dir: string) => {
  // Appended, so the settings create-premier wrote for its project stay in force.
  fs.appendFileSync(
    path.join(dir, "pnpm-workspace.yaml"),
    `overrides:\n${Object.entries(overrides).map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}\n`).join("")}`,
  );
  fs.writeFileSync(path.join(dir, ".npmrc"), "@premier:registry=http://127.0.0.1:9/\n");
};

// 3. An empty project that installs every tarball, imports each package by name, and runs the create-premier bin.
const empty = path.join(tmp, "empty");
fs.mkdirSync(empty);
fs.writeFileSync(
  path.join(empty, "package.json"),
  JSON.stringify({ name: "empty", private: true, type: "module", dependencies: Object.fromEntries(PACKAGES.map((p) => [readJson(path.join(ROOT, "packages", p, "package.json")).name, "0.1.0"])) }, null, 2),
);
offlinePremier(empty);
sh(empty, "pnpm install");

for (const pkg of PACKAGES) {
  const { name } = readJson(path.join(ROOT, "packages", pkg, "package.json"));
  const installed = readJson(path.join(empty, "node_modules", name, "package.json"));
  assert.equal(installed.main, "./dist/index.js", `${name}: main`);
  assert.equal(installed.types, "./dist/index.d.ts", `${name}: types`);
  assert.ok(!JSON.stringify(installed).includes("workspace:"), `${name}: a workspace: range was published`);
  assert.deepEqual(fs.readdirSync(path.join(empty, "node_modules", name)).filter((f) => f !== "node_modules").sort(), ["README.md", "dist", "package.json"], `${name}: files`);
}
fs.writeFileSync(
  path.join(empty, "import-all.js"),
  `const names = ${JSON.stringify(PACKAGES.map((p) => readJson(path.join(ROOT, "packages", p, "package.json")).name))};\n` +
    `for (const name of names) console.log(name, Object.keys(await import(name)).length, "exports");\n` +
    `console.log("compiler:", (await import("@premier/cli")).resolveCompilerBinary());\n`,
);
const imported = sh(empty, "node import-all.js");
assert.match(posix(imported), new RegExp(`compiler: .*node_modules/@premier/compiler-${HOST}/`), "the compiler must come from the platform package");

sh(empty, "pnpm exec premier --help");
sh(empty, "pnpm exec create-premier ../my-app");

// 4. The project create-premier wrote: install, compile, test.
const app = path.join(tmp, "my-app");
offlinePremier(app);
sh(app, "pnpm install");
sh(app, "pnpm run compile");
assert.ok(fs.existsSync(path.join(app, "src", "generated", "refund.compiled.ts")), "compile wrote the compiled module");
const tested = sh(app, "pnpm test");
assert.match(tested, /pass 2/);
assert.match(tested, /fail 0/);

if (process.argv.includes("--keep")) console.log(`\nKept ${tmp}: the scaffolded project, installed from the tarballs, is in ${app}`);
else fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nPASS [pack-smoke]: ${PACKAGES.length} packages and the ${HOST} compiler packed, installed from tarballs, scaffolded, compiled and tested.`);
