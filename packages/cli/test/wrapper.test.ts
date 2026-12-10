// SPDX-License-Identifier: MIT OR Apache-2.0
// What the wrapper adds around the compiler binary: large output, a compiler that starts and dies, diagnostics
// printed once, and the plain listing of `premier inspect`.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkFile, compileFile, inspectFile, resolveCompilerBinary, runCompiler } from "../src/index.ts";

const PKG = path.resolve(import.meta.dirname, "..");
const COMPILER = resolveCompilerBinary();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "premier-cli-wrap-"));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const write = (name: string, content: string) => {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, content);
  return file;
};
const cell = (name: string, body: string) => write(name, `export const Job = premier.durable({ name: "job" }, async (ctx, input) => {\n${body}\n});\n`);
const premier = (bin: string, ...args: string[]) =>
  spawnSync(process.execPath, [path.join(PKG, "src", "cli.ts"), ...args], { encoding: "utf8", cwd: TMP, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PREMIER_COMPILE_BIN: bin } });
/** Runs `fn` with `bin` as the compiler. Node itself stands in for a compiler that misbehaves. */
const withCompiler = (bin: string, fn: () => void) => {
  const before = process.env.PREMIER_COMPILE_BIN;
  process.env.PREMIER_COMPILE_BIN = bin;
  try {
    fn();
  } finally {
    if (before === undefined) delete process.env.PREMIER_COMPILE_BIN;
    else process.env.PREMIER_COMPILE_BIN = before;
  }
};

test("a result larger than 1 MiB comes back whole", () => {
  const steps = Array.from({ length: 400 }, (_, i) => `  const s${i} = await ctx.step("s${i}", () => ${i});`);
  const file = cell("large.cell.ts", `${steps.join("\n")}\n  return [${steps.map((_, i) => `s${i}`).join(", ")}];`);
  assert.ok(runCompiler(["compile", file, "--json"]).stdout.length > 1024 * 1024, "the result must pass the old 1 MiB limit for this test to mean anything");
  assert.equal(compileFile(file).ok, true);
  const printed = premier(COMPILER, "compile", file);
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /switch \(\$f\.\$pc\)/);
  assert.doesNotMatch(printed.stdout, /\[premier-compile/);
});

test("output past the stated bound is refused by size, not as a compiler that could not run", () => {
  const flood = write("flood.cjs", `const mib = Buffer.alloc(1024 * 1024, 32);\nfor (let i = 0; i < 66; i++) process.stdout.write(mib);\n`);
  withCompiler(process.execPath, () => {
    assert.throws(() => runCompiler([flood]), (e: Error) => /64 MiB/.test(e.message) && !/Could not run/.test(e.message));
  });
});

test("a compiler that starts and dies is reported with its path, its exit status and what to do", () => {
  // `node check <file> --json` finds no script named "check": it prints to stderr only and exits 1, as a loader
  // that cannot find a library does. (inspectFile reads the result the same way; `node inspect` is Node's debugger.)
  withCompiler(process.execPath, () => {
    for (const call of [() => checkFile("x.cell.ts"), () => compileFile("x.cell.ts")]) {
      assert.throws(call, (e: Error) => {
        assert.ok(!(e instanceof SyntaxError), "not a JSON parse error");
        assert.ok(e.message.includes(process.execPath), e.message);
        assert.match(e.message, /status 1\b/);
        assert.match(e.message, /Cannot find module/, "the compiler's own stderr is kept");
        assert.match(e.message, /PREMIER_COMPILE_BIN/);
        return true;
      });
    }
  });

  // A status the compiler never returns: on Windows the one a missing DLL gives, elsewhere a signal.
  const windows = process.platform === "win32";
  const die = write("die.cjs", windows ? `process.exit(0xC0000135);\n` : `process.kill(process.pid, "SIGKILL");\n`);
  // And a status the compiler does return, with nothing printed: a refusal always says why.
  const silent = write("silent.cjs", `process.exit(1);\n`);
  withCompiler(process.execPath, () => {
    assert.throws(() => runCompiler([die]), (e: Error) => e.message.includes(process.execPath) && (windows ? /0xC0000135/ : /SIGKILL/).test(e.message));
    assert.throws(() => runCompiler([silent]), /status 1 and printed nothing/);
  });

  // The command itself: `node check x.cell.ts` runs the script below, which dies silently.
  fs.copyFileSync(die, path.join(TMP, "check.js"));
  const res = premier(process.execPath, "check", "x.cell.ts");
  assert.equal(res.status, 2);
  assert.equal(res.stdout, "");
  assert.ok(res.stderr.includes(process.execPath), res.stderr);
  assert.match(res.stderr, windows ? /0xC0000135/ : /SIGKILL/);
});

test("a compiler at a path of 260 characters or more still runs on Windows", () => {
  // A file that is not there is still reported as that, on every platform.
  const missing = path.join(TMP, "no-such-compiler");
  assert.throws(() => runCompiler(["check", "x.cell.ts"], missing), (e: Error) => e.message.includes(`Could not run the Premier compiler at ${missing}`) && /ENOENT/.test(e.message));

  if (process.platform !== "win32") return;
  const dir = path.join(TMP, ...Array.from({ length: 6 }, (_, i) => `${i}`.padEnd(50, "d")));
  fs.mkdirSync(dir, { recursive: true });
  const far = path.join(dir, "premier-compile.exe");
  assert.ok(far.length >= 260);
  fs.copyFileSync(COMPILER, far);
  const file = cell("short.cell.ts", "  return 1;");
  const ran = runCompiler(["check", file, "--json"], far);
  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout).ok, true);
  const res = premier(far, "check", file);
  assert.equal(res.status, 0, res.stderr);
});

test("each diagnostic is printed once", () => {
  const good = cell("good.cell.ts", `  const a = await ctx.step("a", () => input.n + 1);\n  return a;`);
  const renamed = cell("renamed.cell.ts", `  const b = await ctx.step("a", () => input.n + 1);\n  return b;`);
  const bad = cell("bad.cell.ts", `  return Math.random();`);
  for (const args of [["check", bad], ["compile", bad], ["inspect", bad], ["inspect", renamed, "--diff", good]]) {
    const res = premier(COMPILER, ...args);
    assert.equal(res.status, 1, args.join(" "));
    assert.equal(res.stderr.match(/FAILED/g)?.length, 1, `premier ${args.join(" ")} printed:\n${res.stderr}`);
  }
});

test("inspect prints each workflow's checkpoints and hashes, and --json is still only the envelope", () => {
  const file = cell("two.cell.ts", `  const a = await ctx.step("first", () => input.n + 1);\n  await ctx.sleep("nap", "1d");\n  return a;`);
  const env = inspectFile(file);
  const fn = (env.data.functions as Array<{ replayPlanHash: string; bundleHash: string }>)[0];

  const plain = premier(COMPILER, "inspect", file);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Job \("job"\)/);
  assert.ok(plain.stdout.includes(fn.replayPlanHash) && plain.stdout.includes(fn.bundleHash), plain.stdout);
  assert.match(plain.stdout, /0 +Step +"first"/);
  assert.match(plain.stdout, /1 +Sleep +"nap".*keeps a/);

  assert.deepEqual(JSON.parse(premier(COMPILER, "inspect", file, "--json").stdout).data, env.data);

  // A file the compiler refuses has no listing: its hashes would describe code that cannot run.
  const refused = premier(COMPILER, "inspect", cell("refused.cell.ts", `  return Date.now();`));
  assert.equal(refused.status, 1);
  assert.doesNotMatch(refused.stdout, /rplan:/);
});
