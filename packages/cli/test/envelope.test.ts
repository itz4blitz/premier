// SPDX-License-Identifier: MIT OR Apache-2.0
// The library functions of @premier/cli: what they hand back when the compiler refuses or cannot read a file,
// and that a PREMIER_COMPILE_BIN pointing at nothing does not stop the compiler from being found.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkDeploy, checkFile, compileFile, inspectFile, resolveCompilerBinary, runCompiler } from "../src/index.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "premier-cli-env-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const write = (name: string, body: string) => {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, `export const Job = premier.durable({ name: "job" }, async (ctx, input) => {\n${body}\n});\n`);
  return file;
};

test("a refusal comes back as an envelope with its diagnostics, not as a thrown error", () => {
  const refused = checkFile(write("bad.cell.ts", "  return Math.random();"));
  assert.equal(refused.ok, false);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.command, "check");
  assert.ok(refused.diagnostics.some((d) => d.code === "PREMIER_E243"), JSON.stringify(refused.diagnostics));

  const out = path.join(TMP, "out", "bad.compiled.ts");
  assert.equal(compileFile(write("bad2.cell.ts", "  return Date.now();"), out).ok, false);
  assert.equal(fs.existsSync(out), false, "a refused compile writes no output file");
});

test("a file that cannot be read is an envelope with exit code 2 and an IO diagnostic", () => {
  const missing = path.join(TMP, "missing.cell.ts");
  for (const env of [checkFile(missing), compileFile(missing), inspectFile(missing)]) {
    assert.equal(env.ok, false);
    assert.equal(env.exitCode, 2);
    assert.deepEqual(env.diagnostics.map((d) => d.code), ["IO"]);
  }
  const good = write("good.cell.ts", `  return await ctx.step("a", () => input.n + 1);`);
  const verdict = checkDeploy(good, missing);
  assert.equal(verdict.compatible, false);
  assert.equal(verdict.changes.length, 1);
});

test("runCompiler reports the exit code and keeps stdout when the compiler fails", () => {
  const res = runCompiler(["frobnicate", "--json"]);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.match(res.stdout, /Unknown command: frobnicate/);
  const ok = runCompiler(["check", write("fine.cell.ts", "  return 1;"), "--json"]);
  assert.deepEqual([ok.ok, ok.exitCode], [true, 0]);
});

test("a PREMIER_COMPILE_BIN that points at nothing is skipped", () => {
  const before = process.env.PREMIER_COMPILE_BIN;
  delete process.env.PREMIER_COMPILE_BIN;
  try {
    const real = resolveCompilerBinary();
    process.env.PREMIER_COMPILE_BIN = path.join(TMP, "no-such-compiler");
    assert.equal(resolveCompilerBinary(), real);
  } finally {
    if (before === undefined) delete process.env.PREMIER_COMPILE_BIN;
    else process.env.PREMIER_COMPILE_BIN = before;
  }
});
