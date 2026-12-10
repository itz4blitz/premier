// SPDX-License-Identifier: MIT OR Apache-2.0
// The `premier` bin: the commands it offers, its exit codes, and where the compiler binary comes from.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCompilerBinary } from "../src/index.ts";
import { TARGETS, platformPackageFiles } from "../../compiler-binaries/generate.ts";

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
    const commands = [...res.stdout.matchAll(/^ {2}([a-z-]+) </gm)].map((m) => m[1]);
    assert.deepEqual(commands, ["check", "compile", "inspect", "lock-verify"]);
    assert.match(res.stdout, /--diff/);
    assert.match(res.stdout, /--json/);
  }
  // Help for one command is the same help, not a compiler run on a file named "--help".
  assert.equal(premier("compile", "--help").status, 0);
});

test("anything else is a usage error and never reaches the compiler", () => {
  for (const args of [[], ["dev"], ["deploy"], ["serve"], ["replay"], ["config", "emit"], ["check"], ["compile", "--json"]]) {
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

test("the platform compiler packages on disk are what the generator writes, and the CLI lists every one as optional", () => {
  const dir = path.resolve(PKG, "..", "compiler-binaries");
  for (const [rel, content] of Object.entries(platformPackageFiles())) {
    assert.equal(fs.readFileSync(path.join(dir, rel), "utf8"), content, `${rel} is stale: run node packages/compiler-binaries/generate.ts`);
  }
  const cli = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")) as { optionalDependencies: Record<string, string> };
  assert.deepEqual(Object.keys(cli.optionalDependencies).sort(), TARGETS.map((t) => `@premier/compiler-${t}`).sort());
  const release = fs.readFileSync(path.resolve(PKG, "..", "..", ".github", "workflows", "release.yml"), "utf8");
  assert.deepEqual([...release.matchAll(/\{ target: ([a-z0-9-]+),/g)].map((m) => m[1]).sort(), [...TARGETS].sort(), "the release workflow builds a binary for every platform package");
  // Only the last job, publish, can read the npm token or ask for an OIDC token, and it installs and builds nothing.
  const [building, publishing] = release.replace(/^\s*#.*$/gm, "").split(/^  publish:$/m);
  assert.ok(publishing, "the release workflow has a publish job");
  assert.doesNotMatch(building, /secrets\.|id-token|NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.match(publishing, /id-token: write/);
  assert.doesNotMatch(publishing, /pnpm|actions\/checkout|npm (install|ci)|cargo/);
  for (const target of TARGETS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, target, "package.json"), "utf8")) as { os: string[]; cpu: string[]; files: string[] };
    assert.deepEqual([pkg.os.join(), pkg.cpu.join()], target.split("-"));
    assert.deepEqual(pkg.files, [pkg.os[0] === "win32" ? "premier-compile.exe" : "premier-compile", "LICENSE-MIT", "LICENSE-APACHE"]);
  }
});
