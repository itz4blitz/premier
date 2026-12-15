// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const HEX_64 = /^[0-9a-f]{64}$/;

interface Optimizations {
  terminalSteps: boolean;
  dispatchSteps: boolean;
  returnClears: boolean;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function expectedCompilerMeta() {
  const compilerBin = resolveCompilerBinary();
  return {
    compilerBinary: path.basename(compilerBin),
    compilerSha256: sha256File(compilerBin),
  };
}

test("discarded step comparison verifies all receipts with one durable commit per effect plus completion", () => {
  const stdout = execFileSync(process.execPath, ["benchmarks/dispatch-comparison.ts", "--discarded", "--smoke"], {
    cwd: ROOT, encoding: "utf8",
  });
  const report = JSON.parse(stdout);
  assert.equal(report.smoke, true);
  assert.equal(report.compilerSha256, expectedCompilerMeta().compilerSha256);
  const cases = new Set<string>();
  for (const row of report.rows) {
    assert.match(row.moduleSha256, HEX_64);
    assert.equal(row.verifiedCallsAndUniqueKeysPerTrial, row.steps);
    assert.equal(row.enabled.counts.writeCommits, row.steps + 1);
    assert.equal(row.enabled.samplesMs.length, 2);
    assert.equal(row.disabled.samplesMs.length, 2);
    cases.add(row.steps + "/" + row.mode);
  }
  assert.equal(report.rows.length, 6);
  assert.deepEqual(cases, new Set([3, 8].flatMap(steps =>
    ["memory-reused", "memory-cleared", "node-reopen"].map(mode => steps + "/" + mode))));
});

test("benchmarks/run.ts --check-resume-sql records compiler, module, and optimization metadata", () => {
  const expected = expectedCompilerMeta();
  execFileSync(process.execPath, [path.join(ROOT, "benchmarks", "run.ts"), "--check-resume-sql"], {
    cwd: ROOT,
    encoding: "utf8",
  });

  const reportPath = path.join(ROOT, "target", "benchmarks", "resume-sql.json");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
    environment: { compilerBinary: string; compilerSha256: string };
    runs: Array<{
      driver: "terminal" | "ordinary";
      cache: "reused" | "cleared";
      bundleHash: string;
      moduleSha256: string;
      optimizations: Optimizations;
    }>;
  };

  assert.equal(report.environment.compilerBinary, expected.compilerBinary);
  assert.equal(report.environment.compilerSha256, expected.compilerSha256);
  assert.equal(report.runs.length, 4);

  const moduleHashes = new Set<string>();
  for (const run of report.runs) {
    assert.match(run.bundleHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(run.moduleSha256, HEX_64);
    moduleHashes.add(run.moduleSha256);
    assert.deepEqual(run.optimizations, {
      terminalSteps: run.driver === "terminal",
      dispatchSteps: true,
      returnClears: true,
    });
  }
  assert.equal(moduleHashes.size, 1, "all control runs compile the same module");
});

test("the separate transition smoke benchmark verifies all four controls", () => {
  execFileSync(process.execPath, [path.join(ROOT, "benchmarks", "run.ts"), "--transition-smoke"], { cwd: ROOT });
  const file = path.join(ROOT, "target", "benchmarks", "transition-smoke.json");
  const report = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(report.engine, "transition-worker");
  assert.equal(report.environment.compilerSha256, expectedCompilerMeta().compilerSha256);
  assert.equal(report.runs.length, 4);
  for (const run of report.runs) {
    assert.equal(run.optimizations.terminalSteps, run.driver === "terminal");
    assert.equal(run.rows.length, 1);
    assert.equal(run.rows[0].worker.trials, 1);
    assert.equal(run.rows[0].replayBaseline.trials, 1);
  }
});

test("precompiled smoke runs preserve provenance and reject mixed sources or modules", t => {
  // Each script writes to its own checkout-relative target directory.
  fs.mkdirSync(path.join(ROOT, "target"), { recursive: true });
  const dir = fs.mkdtempSync(path.join(ROOT, "target", "resume-fixtures-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["packages", "tests"]) fs.symlinkSync(path.join(ROOT, name), path.join(dir, name), "junction");
  fs.mkdirSync(path.join(dir, "benchmarks"));
  for (const name of ["run", "worker-reopen", "resume-artifacts", "host-workflow", "hosts-cell"]) {
    const file = "benchmarks/" + name + ".ts";
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }

  const output = (name: string) => path.join(dir, "target", "benchmarks", name + ".json");
  const manifest = output("resume-artifacts");
  const run = (script: string, flag: string) => execFileSync(process.execPath, ["benchmarks/" + script + ".ts", flag], {
    cwd: dir, stdio: "pipe", env: {
      ...process.env,
      PREMIER_COMPILE_BIN: flag === "--prepare-resume" ? path.resolve(resolveCompilerBinary()) : process.execPath,
      PREMIER_RESUME_ARTIFACTS: flag === "--prepare-resume" ? "" : manifest,
    },
  });

  run("run", "--prepare-resume");
  const build = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const expected = expectedCompilerMeta();
  const provenance = { buildPlatform: process.platform + "/" + process.arch, manifestSha256: sha256File(manifest) };
  for (const [script, flag, report, fixture] of [
    ["run", "--transition-smoke", "transition-smoke", build.step],
    ["worker-reopen", "--smoke", "worker-reopen-smoke", build.host],
  ] as const) {
    run(script, flag);
    const result = JSON.parse(fs.readFileSync(output(report), "utf8"));
    const env = result.environment ?? result;
    assert.deepEqual(env.precompiled, provenance);
    assert.equal(env.compilerBinary, expected.compilerBinary);
    assert.equal(env.compilerSha256, expected.compilerSha256);
    assert.equal(env.compilerProfile, build.compilerProfile);
    assert.equal(result.moduleSha256, fixture.moduleSha256);
    assert.equal(result.bundleHash, fixture.bundleHash);
  }

  build.step.sourceSha256 = build.host.sourceSha256;
  build.host.code += "\n// changed";
  fs.writeFileSync(manifest, JSON.stringify(build));
  assert.throws(() => run("run", "--transition-smoke"), /precompiled fixture source changed/);
  assert.throws(() => run("worker-reopen", "--smoke"), /precompiled module changed/);
});

test("benchmarks/hosts.ts --smoke records compiler, module, and optimization metadata", () => {
  const expected = expectedCompilerMeta();
  const runHost = (args: string[]) => {
    const out = execFileSync(process.execPath, [path.join(ROOT, "benchmarks", "hosts.ts"), ...args], {
      cwd: ROOT,
      encoding: "utf8",
    });
    return JSON.parse(out) as {
      smoke: boolean;
      ordinary: boolean;
      compilerBinary: string;
      compilerSha256: string;
      bundleHash: string;
      moduleSha256: string;
      optimizations: Optimizations;
      verified: boolean;
    };
  };

  const terminal = runHost(["--smoke"]);
  const ordinary = runHost(["--smoke", "--ordinary"]);

  for (const [label, report, wantTerminal] of [
    ["terminal", terminal, true],
    ["ordinary", ordinary, false],
  ] as const) {
    assert.equal(report.smoke, true, label);
    assert.equal(report.verified, true, label);
    assert.equal(report.compilerBinary, expected.compilerBinary, label);
    assert.equal(report.compilerSha256, expected.compilerSha256, label);
    assert.match(report.bundleHash, /^sha256:[0-9a-f]{64}$/, label);
    assert.match(report.moduleSha256, HEX_64, label);
    assert.deepEqual(
      report.optimizations,
      { terminalSteps: wantTerminal, dispatchSteps: true, returnClears: true },
      label,
    );
  }
  assert.equal(terminal.bundleHash, ordinary.bundleHash);
  assert.equal(terminal.moduleSha256, ordinary.moduleSha256);
});
