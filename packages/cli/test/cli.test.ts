// SPDX-License-Identifier: MIT OR Apache-2.0
// The `premier` bin: the commands it offers, its exit codes, and where the compiler binary comes from.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emitCloudflareConfig, platformPackages, resolveCompilerBinary, resolveLspBinary } from "../src/index.ts";
import { PACKAGE_TARGETS, TARGETS, binaryName, lspBinaryName, platformPackageFiles } from "../../compiler-binaries/generate.ts";

const PKG = path.resolve(import.meta.dirname, "..");
// Resolved once and handed to every child, so none of them has to ask cargo where the binary is.
const COMPILER = resolveCompilerBinary();
const premier = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, PREMIER_COMPILE_BIN: COMPILER } });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "premier-cli-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const cell = (name: string, body: string) => {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, `export const Job = premier.durable({ name: "job" }, async (ctx, input) => {\n${body}\n});\n`);
  return file;
};

test("--help lists exactly the commands that exist", () => {
  for (const flag of ["--help", "-h"]) {
    const res = premier(flag);
    assert.equal(res.status, 0, res.stderr);
    const commands = [...res.stdout.matchAll(/^ {2}([a-z][a-z-]*) /gm)].map((m) => m[1]);
    assert.deepEqual(commands, ["check", "compile", "build", "serve", "versions", "replay", "doctor", "inspect", "lock-gen", "lock-diff", "lock-fix", "lock-verify", "lsp"]);
    assert.match(res.stdout, /--target self-host/);
    assert.match(res.stdout, /--diff/);
    assert.match(res.stdout, /--json/);
  }
  // Help for one command is the same help, not a compiler run on a file named "--help".
  assert.equal(premier("compile", "--help").status, 0);
});

test("--version and -v print the package's version", () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")) as { version: string };
  for (const flag of ["--version", "-v"]) {
    const res = premier(flag);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, `${version}\n`);
  }
});

test("a flag that belongs to another command is a usage error", () => {
  for (const args of [["check", "x.cell.ts", "--diff", "y"], ["compile", "x.cell.ts", "--diff", "y"], ["check", "x.cell.ts", "-o", "y"], ["inspect", "x.cell.ts", "--out", "y"]]) {
    const res = premier(...args);
    assert.equal(res.status, 2, `premier ${args.join(" ")}`);
    assert.match(res.stderr, /is only for (inspect|compile)/);
    assert.equal(res.stdout, "");
  }
});

test("emitCloudflareConfig refuses a cell name or binding that is not an identifier", () => {
  for (const cell of [{ binding: "A-B", className: "Cell" }, { binding: "CELL", className: "x: 1, y" }]) {
    assert.throws(() => emitCloudflareConfig({ name: "app", cells: [cell] }), /PREMIER_E_CONFIG.*not a JavaScript identifier/);
  }
  assert.match(emitCloudflareConfig({ name: "app", cells: [{ binding: "$CELL_1", className: "_Cell" }] }), /\$CELL_1: bindings/);
});

test("anything else is a usage error and never reaches the compiler", () => {
  for (const args of [[], ["dev"], ["deploy"], ["server"], ["replays"], ["config", "emit"], ["check"], ["compile", "--json"]]) {
    const res = premier(...args);
    assert.equal(res.status, 2, `premier ${args.join(" ")}`);
    assert.match(res.stderr, /Usage: premier/);
    assert.doesNotMatch(res.stderr, /premier-compile/);
    assert.equal(res.stdout, "");
  }
  assert.match(premier("deploy").stderr, /Unknown command: deploy/);
  assert.match(premier("check").stderr, /check needs a file/);
});

test("check, compile, inspect --diff and lock-verify run the compiler and pass its exit code through", () => {
  const good = cell("good.cell.ts", `  const a = await ctx.step("a", () => input.n + 1);\n  return a;`);
  const renamed = cell("renamed.cell.ts", `  const b = await ctx.step("a", () => input.n + 1);\n  return b;`);
  const bad = cell("bad.cell.ts", `  return Math.random();`);

  assert.equal(premier("check", good).status, 0);
  const refused = premier("check", bad);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /PREMIER_E243/);

  const out = path.join(TMP, "generated", "good.compiled.ts");
  assert.equal(premier("compile", good, "-o", out).status, 0);
  assert.match(fs.readFileSync(out, "utf8"), /switch \(\$f\.\$pc\)/);

  const same = JSON.parse(premier("inspect", good, "--diff", good, "--json").stdout) as { ok: boolean };
  assert.equal(same.ok, true);
  const breaking = premier("inspect", renamed, "--diff", good);
  assert.equal(breaking.status, 1);
  assert.match(breaking.stderr, /PREMIER_E_VERSION_MISMATCH/);

  assert.equal(premier("lock-verify", good).status, 1, "a cell file is not a lock file");
});

test("check and compile take several files, run each, and exit with the worst code", () => {
  const a = cell("multi-a.cell.ts", `  return await ctx.step("a", () => 1);`);
  const b = cell("multi-b.cell.ts", `  return await ctx.step("b", () => 2);`);
  const bad = cell("multi-bad.cell.ts", `  return Math.random();`);

  const both = premier("check", a, b);
  assert.equal(both.status, 0, both.stderr);
  assert.ok(both.stderr.includes(`${a}: [premier-compile check] OK`) && both.stderr.includes(`${b}: [premier-compile check] OK`), both.stderr);
  const mixed = premier("check", a, bad, b);
  assert.equal(mixed.status, 1);
  assert.ok(mixed.stderr.includes(`${bad}: [premier-compile check] FAILED`), mixed.stderr);
  assert.match(mixed.stderr, /PREMIER_E243/);

  const json = premier("check", a, bad, "--json");
  assert.equal(json.status, 1);
  const envs = JSON.parse(json.stdout) as Array<{ ok: boolean }>;
  assert.deepEqual(envs.map((e) => e.ok), [true, false]);

  const printed = premier("compile", a, b);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout.match(/switch \(\$f\.\$pc\)/g)?.length, 2, "both modules are printed");

  const out = premier("compile", a, b, "-o", path.join(TMP, "generated", "two.ts"));
  assert.equal(out.status, 2);
  assert.match(out.stderr, /-o names one output file/);
  assert.equal(fs.existsSync(path.join(TMP, "generated", "two.ts")), false);
  // inspect still takes one file.
  assert.match(premier("inspect", a, b).stderr, /Unexpected argument/);
});

test("compile --sourcemap writes <out>.map next to the module and points the module at it", () => {
  const a = cell("mapped.cell.ts", `  return await ctx.step("a", () => 1);`);
  const out = path.join(TMP, "generated", "mapped.compiled.ts");
  const res = premier("compile", a, "-o", out, "--sourcemap");
  assert.equal(res.status, 0, res.stderr);
  assert.match(fs.readFileSync(out, "utf8"), /\/\/# sourceMappingURL=mapped\.compiled\.ts\.map\n$/);
  const map = JSON.parse(fs.readFileSync(`${out}.map`, "utf8")) as { version: number; mappings: string };
  assert.equal(map.version, 3);
  assert.ok(map.mappings.length > 0);

  assert.match(premier("compile", a, "--sourcemap").stderr, /--sourcemap needs -o/);
  assert.match(premier("check", a, "--sourcemap").stderr, /--sourcemap is only for compile/);
});

test("inspect --diff with no previous file, or an argument the command does not know, is a usage error and not an OK", () => {
  const good = cell("prev.cell.ts", `  const a = await ctx.step("a", () => input.n + 1);\n  return a;`);
  const breaking = cell("next.cell.ts", `  const b = await ctx.step("first", () => input.n + 1);\n  return b;`);
  assert.equal(premier("inspect", breaking, "--diff", good).status, 1, "the pair is a breaking change");

  // An unset $PREV in a deploy script, unquoted and quoted, and --diff followed by another option.
  for (const args of [["--diff"], ["--diff", ""], ["--diff", "--json"], ["--json", "--diff"]]) {
    const res = premier("inspect", breaking, ...args);
    assert.equal(res.status, 2, `premier inspect <file> ${args.join(" ")}\n${res.stdout}`);
    assert.match(res.stderr, /--diff needs the previous file/);
    assert.match(res.stderr, /first deploy/);
    assert.equal(res.stdout, "");
  }
  // Spellings the compiler would ignore, which made the check pass without comparing.
  for (const args of [[`--diff=${good}`], ["--dif", good], [good]]) {
    const res = premier("inspect", breaking, ...args);
    assert.equal(res.status, 2, `premier inspect <file> ${args.join(" ")}\n${res.stdout}`);
    assert.ok(res.stderr.startsWith(`Unexpected argument: ${args[0]}\n`), res.stderr);
    assert.equal(res.stdout, "");
  }
  // Missing or flag value for -o / --out is also a usage error.
  for (const args of [["-o"], ["-o", ""], ["-o", "--json"], ["--out"], ["--out", ""], ["--out", "--json"]]) {
    const res = premier("compile", good, ...args);
    assert.equal(res.status, 2, `premier compile <file> ${args.join(" ")}\n${res.stdout}`);
    assert.match(res.stderr, /needs an output file/);
    assert.equal(res.stdout, "");
  }
  assert.equal(premier("check", good, "--verbose").status, 2);
  // What worked before still does: --json before or after, -o and --out with a value.
  assert.equal(premier("inspect", good, "--json", "--diff", good).status, 0);
  assert.equal(premier("compile", good, "--out", path.join(TMP, "generated", "out.ts"), "--json").status, 0);
});

test("the release workflow gives npm tarball paths it reads as files and sets --tag for prereleases", () => {
  const release = fs.readFileSync(path.resolve(PKG, "..", "..", ".github", "workflows", "release.yml"), "utf8");
  // `tarballs/x.tgz` is a GitHub repository to npm; only a leading `./` or `/` makes it a file.
  const published = [...release.matchAll(/npm publish (\S+)/g)].map((m) => m[1]);
  assert.ok(published.length > 0);
  for (const arg of published) assert.match(arg, /^"\.\//, `npm publish ${arg}`);
  // Prerelease versions must get --tag next while stable versions (even scoped/hyphenated names) get --tag latest.
  assert.match(release, /case "\$\{id##\*@\}" in \*-\*\) tag=next ;; \*\) tag=latest ;; esac/);
  assert.match(release, /npm publish "\.\/\$1" --access public --provenance --tag "\$tag"/);
});

test("the release workflow checks the Cargo version, tests before publishing and publishes dependencies first", () => {
  const root = path.resolve(PKG, "..", "..");
  const release = fs.readFileSync(path.join(root, ".github", "workflows", "release.yml"), "utf8");
  const [building, publishing] = release.split(/^  publish:$/m);
  assert.match(building, /Cargo\.toml/);
  assert.match(building, /cargo test --workspace/);
  assert.match(building, /node --test "tests\/e2e/);

  const order = /for name in ([a-z -]+); do publish "tarballs\/\$name\.tgz"; done/.exec(publishing)?.[1].split(" ") ?? [];
  const packages = fs.readdirSync(path.join(root, "packages")).filter((d) => d !== "compiler-binaries");
  assert.deepEqual([...order].sort(), packages.sort(), "every package is published");
  for (const [i, name] of order.entries()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "packages", name, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    for (const dep of Object.keys(pkg.dependencies ?? {}).filter((d) => d.startsWith("@premierdev/"))) {
      assert.ok(order.slice(0, i).includes(dep.slice("@premierdev/".length)), `${name} is published before its dependency ${dep}`);
    }
  }
});

test("PREMIER_COMPILE_BIN is looked at first", () => {
  const fake = path.join(TMP, "my-compiler");
  fs.writeFileSync(fake, "");
  const before = process.env.PREMIER_COMPILE_BIN;
  process.env.PREMIER_COMPILE_BIN = fake;
  try {
    assert.equal(resolveCompilerBinary(), fake);
  } finally {
    if (before === undefined) delete process.env.PREMIER_COMPILE_BIN;
    else process.env.PREMIER_COMPILE_BIN = before;
  }
});

test("PREMIER_LSP_BIN is looked at first", () => {
  const fake = path.join(TMP, "my-lsp");
  fs.writeFileSync(fake, "");
  const before = process.env.PREMIER_LSP_BIN;
  process.env.PREMIER_LSP_BIN = fake;
  try {
    assert.equal(resolveLspBinary(), fake);
  } finally {
    if (before === undefined) delete process.env.PREMIER_LSP_BIN;
    else process.env.PREMIER_LSP_BIN = before;
  }
});

test("Windows ARM64 resolves both native tools from the shared package and falls back per executable", () => {
  const root = path.join(TMP, "windows");
  const pkg = path.join(root, "node_modules", "@premierdev", "compiler-win32-x64");
  fs.cpSync(path.join(PKG, "src"), path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  fs.mkdirSync(path.join(pkg, "arm64"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@premierdev/compiler-win32-x64"}');
  const compiler = "premier-compile.exe";
  const lsp = "premier-lsp.exe";
  for (const exe of [compiler, lsp]) {
    fs.writeFileSync(path.join(pkg, exe), "");
    fs.writeFileSync(path.join(pkg, "arm64", exe), "");
  }
  // Keep simulated platform settings in a child process. Resolve real package
  // files without attempting to run a Windows executable on non-Windows CI.
  const probe = path.join(root, "resolve.ts");
  fs.writeFileSync(probe, `
    import { resolveCompilerBinary, resolveLspBinary } from "./src/index.ts";
    Object.defineProperty(process, "platform", { value: "win32" });
    Object.defineProperty(process, "arch", { value: process.argv[2] });
    delete process.env.PREMIER_COMPILE_BIN;
    delete process.env.PREMIER_LSP_BIN;
    console.log(JSON.stringify([resolveCompilerBinary(), resolveLspBinary()]));
  `);
  const resolve = (arch: string) => {
    const child = spawnSync(process.execPath, [probe, arch], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return (JSON.parse(child.stdout) as string[]).map((file) => path.relative(fs.realpathSync(pkg), file));
  };
  assert.deepEqual(resolve("arm64"), [path.join("arm64", compiler), path.join("arm64", lsp)]);
  assert.deepEqual(resolve("x64"), [compiler, lsp]);
  fs.unlinkSync(path.join(pkg, "arm64", compiler));
  assert.deepEqual(resolve("arm64"), [compiler, path.join("arm64", lsp)]);
  fs.unlinkSync(path.join(pkg, "arm64", lsp));
  assert.deepEqual(resolve("arm64"), [compiler, lsp]);
  assert.deepEqual(platformPackages("win32", "arm64"), ["@premierdev/compiler-win32-x64"]);
  assert.deepEqual(platformPackages("win32", "x64"), ["@premierdev/compiler-win32-x64"]);
  assert.deepEqual(platformPackages("linux", "arm64"), ["@premierdev/compiler-linux-arm64"]);
});

test("premier lsp runs the language server on its own stdio and passes its exit code through", () => {
  const run = (args: string[], bin: string, input = "") =>
    spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), "lsp", ...args], { encoding: "utf8", input, env: { ...process.env, PREMIER_LSP_BIN: bin } });
  // Content-Length counts bytes: measured in UTF-16 units, the non-ASCII client name would cut the frame short.
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "éditeur" } } });
  const real = run(["--stdio"], resolveLspBinary(), `Content-Length: ${Buffer.byteLength(request)}\r\n\r\n${request}`);
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /"name":"premier-lsp"/);
  // Node as a stand-in server, to choose the exit code.
  assert.equal(run(["-e", "process.exit(7)"], process.execPath).status, 7);
});

test("premier lsp with no language server installed exits 2 and says how to get one", () => {
  // A copy outside the repo and outside any node_modules: no platform package and no cargo output to find.
  const src = path.join(TMP, "bare", "cli", "src");
  fs.cpSync(path.join(PKG, "src"), src, { recursive: true });
  fs.writeFileSync(path.join(TMP, "bare", "cli", "package.json"), '{ "type": "module" }');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PREMIER_LSP_BIN;
  const res = spawnSync(process.execPath, [path.join(src, "cli.ts"), "lsp"], { encoding: "utf8", env });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /language server binary was not found.*PREMIER_LSP_BIN/);
  assert.doesNotMatch(res.stderr, /\n {4}at /);
});

test("the platform compiler packages on disk are what the generator writes, and the CLI lists every one as optional", () => {
  const dir = path.resolve(PKG, "..", "compiler-binaries");
  assert.deepEqual([...TARGETS].sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
  assert.deepEqual([...PACKAGE_TARGETS].sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
  assert.deepEqual([lspBinaryName("win32"), lspBinaryName("linux")], ["premier-lsp.exe", "premier-lsp"]);
  for (const [rel, content] of Object.entries(platformPackageFiles())) {
    assert.equal(
      fs.readFileSync(path.join(dir, rel), "utf8").replace(/\r\n/g, "\n"),
      content,
      `${rel} is stale: run node packages/compiler-binaries/generate.ts`,
    );
  }
  const cli = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")) as { optionalDependencies: Record<string, string> };
  assert.deepEqual(Object.keys(cli.optionalDependencies).sort(), PACKAGE_TARGETS.map((t) => `@premierdev/compiler-${t}`).sort());
  for (const target of TARGETS) {
    const [os, arch] = target.split("-");
    const packageTarget = target === "win32-arm64" ? "win32-x64" : target;
    assert.deepEqual(platformPackages(os, arch), [`@premierdev/compiler-${packageTarget}`]);
  }
  const release = fs.readFileSync(path.resolve(PKG, "..", "..", ".github", "workflows", "release.yml"), "utf8");
  for (const job of ["compiler", "install"]) {
    const body = release.split(new RegExp(`^  ${job}:$`, "m"))[1]?.split(/^  [\w-]+:$/m)[0];
    assert.ok(body, `release workflow requires a ${job} job`);
    const targets = [...body.matchAll(/\{ target: ([a-z0-9-]+),/g)].map(m => m[1]).sort();
    assert.deepEqual(targets, [...TARGETS].sort(), `${job} job covers every native target once`);
    if (job === "install") {
      assert.match(body, /^    needs: package\s*$/m);
      assert.match(body, /node scripts\/verify-platform-install\.ts tarballs "\$\{\{ matrix\.target \}\}"/);
    }
  }
  // Only the last job, publish, can read the npm token or ask for an OIDC token, and it installs and builds nothing.
  const [building, publishing] = release.replace(/^\s*#.*$/gm, "").split(/^  publish:$/m);
  assert.ok(publishing, "the release workflow has a publish job");
  assert.match(publishing, /^    needs: \[package, install\]\s*$/m, "all native installs must pass before publication");
  assert.match(publishing, /^    if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)\s*$/m,
    "release branch builds must never publish to npm");
  assert.doesNotMatch(building, /secrets\.|id-token|NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.match(publishing, /id-token: write/);
  assert.doesNotMatch(publishing, /pnpm|actions\/checkout|npm (install|ci)|cargo/);
  for (const target of PACKAGE_TARGETS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, target, "package.json"), "utf8")) as { os: string[]; cpu: string[]; files: string[] };
    const [os, arch] = target.split("-");
    assert.deepEqual(pkg.os, [os]);
    assert.deepEqual(pkg.cpu, target === "win32-x64" ? ["x64", "arm64"] : [arch]);
    const tools = [binaryName(os), lspBinaryName(os)];
    const nested = target === "win32-x64" ? tools.map((name) => `arm64/${name}`) : [];
    assert.deepEqual(pkg.files, [...tools, ...nested, "LICENSE-MIT", "LICENSE-APACHE"]);
  }
});

test("inspect reports a failure that carries no data and no diagnostics as that failure, not as a crash", () => {
  // A stand-in compiler: Node itself, with a preload that answers when it is run as `<bin> inspect ...`.
  const preload = path.join(TMP, "empty-failure.cjs");
  fs.writeFileSync(preload, `if (/inspect$/.test(process.argv[1] ?? "")) {
  require("node:fs").writeSync(1, JSON.stringify({ ok: false, command: "inspect", exitCode: 1, durationMs: 0, diagnostics: [] }));
  process.exit(1);
}\n`);
  const res = spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), "inspect", "x.cell.ts"], {
    encoding: "utf8",
    env: { ...process.env, PREMIER_COMPILE_BIN: process.execPath, NODE_OPTIONS: `--require ${JSON.stringify(preload.replaceAll("\\", "/"))}` },
  });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /\[premier-compile inspect\] FAILED \(exit 1\)/);
  assert.doesNotMatch(res.stderr, /TypeError|Cannot read/);
});
