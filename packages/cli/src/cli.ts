#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stageBuild } from "./build-output.ts";
import { deploymentLock } from "./deployment-lock.ts";
import {
  inspectFile,
  loadPremierConfig,
  redactDoctorText,
  resolveLspBinary,
  runCompiler,
  runDoctor,
  verifyProjectLock,
  writeSynthesizedConfig,
  type CompilerEnvelope,
} from "./index.ts";

const HELP = `Usage: premier <command> [file...] [options]

Commands:
  check <file...>                 Report every diagnostic the compiler has for one or more cell files
  compile <file...> [-o <out>]    Compile cell files to their durable state machines (TypeScript), written to <out>
                                  (one file only) or printed. --sourcemap also writes <out>.map
  build [--config <path>]         Compile cells for node, cloudflare or self-host. Add --target self-host
                                  to bundle the Worker and SQLite cells for native workerd
  serve [--bundle dist]           Serve a self-host build on loopback with persistent state
  versions <command> --db <file>  Inspect and manage versions. Repeat --db for multiple cells.
                                  Use reconcile to refresh presence and --timeout-ms for lock waits.
  replay <executionId>            Verify a recorded execution or compare two authenticated tapes
  doctor [--config <path>]        Run DOC-01..DOC-12 static & optional --live health checks (exit 4>3>2>1>0)
  inspect <file> [--diff <prev>]  Show checkpoints and hashes. With --diff, exit 1 when <file> cannot resume
                                  executions that were started on <prev>
  lock-gen <file...> [-o <out>]   Generate a canonical types.lock v1 file from one or more source files
  lock-diff <new> --diff <old>    Classify lockfile evolution (Class A/B/C), plus optional --db and --security gates
  lock-fix <file> [-o <out>]      Recompute canonical formatting and integrity hash of a types.lock file
  lock-verify <file>              Check the integrity hash of a types.lock file
  lsp                             Run the language server (premier-lsp) on stdin and stdout, for an editor

Options:
  --json         Print the result as one JSON object (a JSON array of them for several files)
  --strict       Fail closed on unknown/any types during check or compile
  --config <p>   Path to premier.config.ts (for build / doctor)
  --deployment-lock <init|check|candidate>  Create, verify or preview a deployment baseline during build
  --cwd <dir>    Working directory override
  --live         Enable read-only live checks DOC-11 & DOC-12 in doctor
  --probe-write  Enable active __premier_doctor_probe/ write canary in doctor --live
  --db           Enable Expand-and-Contract DB gate on lock-diff (PREMIER_E404 / PREMIER_W302)
  --security     Enable security gate on lock-diff (PREMIER_E301 / PREMIER_E306)
  --tsconfig <path>  Use the project's TypeScript 7 checker for check, compile or lock-gen
  -h, --help     Show this help
  -v, --version  Print the version of @premierdev/cli

Exit codes: 0 ok, 1 diagnostics/runtime, 2 usage/config/I/O, 3 lock/DB gate, 4 security gate, 42 replay divergence.
`;
const COMMANDS = ["check", "compile", "build", "doctor", "inspect", "lock-gen", "lock-diff", "lock-fix", "lock-verify"];
// The commands that take several files: each is run on its own, and the worst exit code wins.
const MULTI_FILE = ["check", "compile"];

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (args[0] === "--version" || args[0] === "-v") {
  // One level up from both src/ and the published dist/.
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  process.stdout.write(`${pkg.version}\n`);
  process.exit(0);
}
const usage = (problem: string): never => {
  process.stderr.write(`${problem}\n\n${HELP}`);
  process.exit(2);
};
if (args.length === 0) usage("No command given.");
if (args[0] === "lsp") {
  let bin: string;
  try {
    bin = resolveLspBinary();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  // Further arguments go through: some editors add --stdio. Use async spawn so signals forward cleanly and Windows GUI editors do not flash a console window.
  const child = spawn(path.toNamespacedPath(bin), args.slice(1), { stdio: "inherit", windowsHide: true });
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const fn = () => {
      try {
        child.kill(sig);
      } catch {
        // child already exited
      }
    };
    handlers.set(sig, fn);
    process.on(sig, fn);
  }
  const detach = () => {
    for (const [sig, fn] of handlers) process.off(sig, fn);
  };
  child.on("error", (err) => {
    detach();
    process.stderr.write(`Could not run the Premier language server at ${bin}: ${err.message}\n`);
    process.exit(2);
  });
  child.on("exit", (code, signal) => {
    detach();
    if (signal) {
      try {
        process.kill(process.pid, signal);
        return;
      } catch {
        process.exit(128);
      }
    }
    process.exit(code ?? 2);
  });
  // Keep running asynchronously until the child language server exits.
  await new Promise<never>(() => {});
}
if (args[0] === "replay") {
  try {
    process.exit(await (await import("./replay.ts")).replayCommand(args.slice(1)));
  } catch (err) {
    process.stderr.write(redactDoctorText((err as Error).message) + "\n");
    process.exit(2);
  }
}
if (args[0] === "versions") {
  try {
    process.exit(await (await import("./versions.ts")).versionsCommand(args.slice(1)));
  } catch (err) {
    process.stderr.write(redactDoctorText((err as Error).message) + "\n");
    process.exit(2);
  }
}
if (args[0] === "serve") {
  try {
    await (await import("./host.ts")).serveCommand(args.slice(1));
    process.exit(0);
  } catch (err) {
    process.stderr.write(redactDoctorText((err as Error).message) + "\n");
    process.exit(2);
  }
}
if (!COMMANDS.includes(args[0])) usage(`Unknown command: ${args[0]}`);
if (args[0] === "doctor") {
  const asJson = args.includes("--json");
  const live = args.includes("--live");
  const probeWrite = args.includes("--probe-write");
  let cwd = process.cwd();
  let configPath: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--live" || a === "--probe-write") continue;
    if (a === "--config" && args[i + 1]) {
      configPath = args[++i];
      continue;
    }
    if (a === "--cwd" && args[i + 1]) {
      cwd = path.resolve(args[++i]);
      continue;
    }
    usage(`Unexpected argument for doctor: ${a}`);
  }
  try {
    const loaded = await loadPremierConfig(cwd, configPath);
    const projectRoot = path.dirname(loaded.path);
    const liveUrl = process.env.PREMIER_DOCTOR_LIVE_URL?.replace(/\/+$/, "");
    const liveAuth = process.env.PREMIER_DOCTOR_TOKEN;
    const liveProbe = live && liveUrl
      ? {
          async checkVersionRegistryAndCells() {
            const r = await fetch(`${liveUrl}/__premier/doctor/version-registry`, {
              headers: liveAuth ? { authorization: `Bearer ${liveAuth}` } : {},
            });
            if (!r.ok) throw new Error(`HTTP ${r.status} from version-registry probe`);
            return (await r.json()) as {
              drainingStuckCount: number;
              restoredPausedOver30mCount: number;
              schemaParityOk: boolean;
              dlqDepth: number;
            };
          },
          async checkKeyRegistryAndBackupDrill() {
            const r = await fetch(`${liveUrl}/__premier/doctor/key-registry`, {
              headers: liveAuth ? { authorization: `Bearer ${liveAuth}` } : {},
            });
            if (!r.ok) throw new Error(`HTTP ${r.status} from key-registry probe`);
            return (await r.json()) as {
              keyRegistryHealthy: boolean;
              lastBackupVerifyAtMs: number | null;
              lastBackupVerifyOk: boolean;
            };
          },
          ...(probeWrite
            ? {
                async writeCanary(key: string, value: string) {
                  const r = await fetch(`${liveUrl}/__premier/doctor/probe-write`, {
                    method: "PUT",
                    headers: {
                      "content-type": "application/json",
                      ...(liveAuth ? { authorization: `Bearer ${liveAuth}` } : {}),
                    },
                    body: JSON.stringify({ key, value }),
                  });
                  if (!r.ok) throw new Error(`HTTP ${r.status} from probe-write PUT`);
                  return (await r.json()) as { readBack: string };
                },
                async deleteCanary(key: string) {
                  const r = await fetch(`${liveUrl}/__premier/doctor/probe-write`, {
                    method: "DELETE",
                    headers: {
                      "content-type": "application/json",
                      ...(liveAuth ? { authorization: `Bearer ${liveAuth}` } : {}),
                    },
                    body: JSON.stringify({ key }),
                  });
                  if (!r.ok) throw new Error(`HTTP ${r.status} from probe-write DELETE`);
                },
              }
            : {}),
        }
      : undefined;
    const report = await runDoctor({ projectRoot, config: loaded.config, live, probeWrite, liveProbe });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      for (const c of report.checks) {
        const tag = c.status === "pass" ? "PASS" : c.status === "skip" ? "SKIP" : "FAIL";
        process.stdout.write(`[${tag}] ${c.check} (${c.binding_name})${c.remediation ? `: ${c.remediation}` : ""}\n`);
      }
      process.stdout.write(`[premier doctor] ${report.ok ? "OK" : `FAILED (exit ${report.exitCode})`}\n`);
    }
    process.exit(report.exitCode);
  } catch (err) {
    const message = redactDoctorText(err instanceof Error ? err.message : String(err));
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ schemaVersion: "premier.doctor.v1", ok: false, exitCode: 2, mode: live ? "live" : "static", probeWrite, error: message, checks: [] }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`${message}\n`);
    }
    process.exit(2);
  }
}
if (args[0] === "build") {
  const startMs = Date.now();
  const asJson = args.includes("--json");
  let cwd = process.cwd();
  let configPath: string | undefined;
  let target = "cloudflare";
  let lockMode: "init" | "check" | "candidate" | undefined;
  const emitBuildError = (exitCode: number, code: string, message: string, diags?: unknown[], data: unknown = null): never => {
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ schemaVersion: "2.0", command: "build", ok: false, exitCode, durationMs: Date.now() - startMs, data, diagnostics: diags ?? [{ code, severity: "error", message }] }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`${message}\n`);
    }
    process.exit(exitCode);
  };
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--no-color" || a === "--quiet" || a === "--verbose") continue;
    if (a === "--config" && args[i + 1]) {
      configPath = args[++i];
      continue;
    }
    if (a === "--cwd" && args[i + 1]) {
      cwd = path.resolve(args[++i]);
      continue;
    }
    if (a === "--target" && args[i + 1]) {
      target = args[++i];
      continue;
    }
    if (a === "--deployment-lock" && !lockMode) {
      const mode = args[++i];
      if (mode === "init" || mode === "check" || mode === "candidate") {
        lockMode = mode;
        continue;
      }
      emitBuildError(2, "PREMIER_E_CLI_USAGE", "--deployment-lock requires init, check or candidate");
    }
    emitBuildError(2, "PREMIER_E_CLI_USAGE", `Unexpected argument for build: ${a}`);
  }
  if (!["node", "cloudflare", "self-host"].includes(target)) {
    emitBuildError(2, "PREMIER_E_UNSUPPORTED_TARGET", `Unsupported build target "${target}". Supported targets: "node", "cloudflare", "self-host".`);
  }
  try {
    if (target === "node" && !configPath && fs.existsSync(path.join(cwd, "premier.node.config.ts"))) {
      configPath = "premier.node.config.ts";
    }
    const loaded = await loadPremierConfig(cwd, configPath);
    const projectRoot = path.dirname(loaded.path);
    const compiledCells: Array<{ className: string; entry: string; outPath: string }> = [];
    if (loaded.config.runtime === "self-hosted" && !args.includes("--target")) target = "self-host";
    if (loaded.config.deploy?.tool === "node" && !args.includes("--target")) target = "node";
    if (target === "node" && !loaded.config.deploy?.tool) loaded.config = { ...loaded.config, deploy: { tool: "node" } };
    if ((target === "node") !== (loaded.config.deploy?.tool === "node")) {
      emitBuildError(2, "PREMIER_E_CONFIG", "Build target conflicts with deploy.tool. Select a matching --config.");
    }
    if (target === "node" && !fs.statSync(path.resolve(projectRoot, loaded.config.entrypoint ?? "./server.ts"), { throwIfNoEntry: false })?.isFile()) {
      emitBuildError(2, "PREMIER_E_CONFIG", "Node server entrypoint missing. Set entrypoint to a local server module.");
    }
    if (loaded.config.typeOracle?.strictLocks) verifyProjectLock(projectRoot, loaded.config);
    const deployment = lockMode && deploymentLock(projectRoot, loaded.config, lockMode);
    const staged = stageBuild(projectRoot);
    const strictFlag = loaded.config.typeOracle?.strictLocks || deployment ? ["--strict"] : [];
    const typeOracle = loaded.config.typeOracle;
    const tsconfig = typeOracle?.mode === "tsgo-ipc" ? path.resolve(projectRoot, typeOracle.tsconfig ?? "tsconfig.json") : undefined;
    for (const cell of loaded.config.cells ?? []) {
      if (!cell.entry) continue;
      const entryAbs = path.resolve(projectRoot, cell.entry);
      const outAbs = path.resolve(projectRoot, ".premier/generated", `${cell.className}.compiled.ts`);
      const res = runCompiler(["compile", entryAbs, "-o", staged.reserve(outAbs), "--json", ...strictFlag], undefined, undefined, tsconfig);
      if (res.exitCode !== 0) {
        let diags: unknown[] = [];
        try {
          diags = (JSON.parse(res.stdout) as { diagnostics?: unknown[] }).diagnostics ?? [];
        } catch {
          // ignore
        }
        const codes = diags.map((d) => String((d as { code?: string }).code ?? ""));
        const exitCode = codes.some((c) => c === "PREMIER_E306" || c === "PREMIER_E304" || c === "PREMIER_E509")
          ? 4
          : codes.some((c) => c.startsWith("PREMIER_E40"))
            ? 3
            : 2;
        emitBuildError(
          exitCode,
          codes[0] ?? "PREMIER_E_COMPILE",
          `premier build failed compiling ${cell.entry} (exit ${exitCode})\n${res.stdout || res.stderr}`,
          diags,
          { configPath: loaded.path, target },
        );
      }
      deployment?.record(cell, JSON.parse(res.stdout).data);
      compiledCells.push({ className: cell.className, entry: cell.entry, outPath: outAbs });
    }
    const synthesized = target === "self-host"
      ? await (await import("./host.ts")).bundleHost(projectRoot, loaded.config, compiledCells, staged)
      : writeSynthesizedConfig(projectRoot, loaded.config, { compiledCells }, staged.write);
    await deployment?.finish(staged, synthesized.artifact);
    staged.publish();
    const envelope = {
      schemaVersion: "2.0",
      command: "build",
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - startMs,
      data: {
        configPath: loaded.path,
        projectRoot,
        target,
        tool: synthesized.artifact.tool,
        generatedConfig: synthesized.outPath,
        ...(synthesized.cellsBarrelPath ? { cellsBarrel: synthesized.cellsBarrelPath } : {}),
        compiledCells,
      },
      diagnostics: [],
    };
    if (asJson) process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    else process.stdout.write(`[premier build] OK (${envelope.durationMs} ms) -> ${synthesized.artifact.relativePath}\n`);
    process.exit(0);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "PREMIER_E_CONFIG";
    const isFsIo = code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EISDIR";
    const exitCode =
      err && typeof err === "object" && "exitCode" in err
        ? Number((err as { exitCode?: unknown }).exitCode) || 2
        : isFsIo
          ? 1
          : 2;
    const message = err instanceof Error ? err.message : String(err);
    emitBuildError(exitCode, code, message);
  }
}
if (args[1] === undefined || args[1].startsWith("-")) usage(`${args[0]} needs a file.`);
const files = [args[1]];
const opts: string[] = [];
let tsconfig: string | undefined;
// The compiler ignores what it does not know, so `--diff` with no value, `--diff=<prev>` or `--dif <prev>` would print OK having compared nothing.
for (let i = 2; i < args.length; i++) {
  const opt = args[i];
  if (opt === "--tsconfig") {
    if ((!MULTI_FILE.includes(args[0]) && args[0] !== "lock-gen") || tsconfig !== undefined) usage("--tsconfig is only accepted once for check, compile or lock-gen.");
    tsconfig = args[++i];
    if (!tsconfig || tsconfig.startsWith("-")) usage("--tsconfig needs a TypeScript project file.");
    continue;
  }
  if (!opt.startsWith("-") && (MULTI_FILE.includes(args[0]) || args[0] === "lock-gen")) {
    files.push(opt);
    continue;
  }
  const takesValue = ["--diff", "-o", "--out"].includes(opt);
  if (!takesValue && opt !== "--json" && opt !== "--sourcemap" && opt !== "--db" && opt !== "--security" && opt !== "--strict") {
    usage(`Unexpected argument: ${opt}`);
  }
  if (opt === "--strict" && args[0] !== "check" && args[0] !== "compile") usage("--strict is only for check or compile");
  if (opt === "--diff" && args[0] !== "inspect" && args[0] !== "lock-diff") usage(`${opt} is only for inspect or lock-diff`);
  if ((opt === "-o" || opt === "--out") && args[0] !== "compile" && args[0] !== "lock-gen" && args[0] !== "lock-fix") {
    usage(`${opt} is only for compile, lock-gen or lock-fix`);
  }
  if (opt === "--sourcemap" && args[0] !== "compile") usage("--sourcemap is only for compile");
  if ((opt === "--db" || opt === "--security") && args[0] !== "lock-diff") usage(`${opt} is only for lock-diff`);
  opts.push(opt);
  if (takesValue) {
    opts.push(args[i + 1]);
    const val = args[++i];
    if (!val || val.startsWith("-")) {
      usage(
        opt === "--diff"
          ? "--diff needs the previous file. On a first deploy, with no previous build to compare against, leave --diff out."
          : `${opt} needs an output file.`,
      );
    }
  }
}
const hasOut = opts.includes("-o") || opts.includes("--out");
if (files.length > 1 && hasOut && args[0] === "compile") usage("-o names one output file, so it takes one cell file: run compile once per file, or leave -o out to print every module.");
if (opts.includes("--sourcemap") && !hasOut) usage("--sourcemap needs -o <out>: the map is written next to it as <out>.map.");

// `lock-gen` passes all input files together in one invocation so cross-file types & registries merge into one types.lock.
if (args[0] === "lock-gen") {
  const res = runCompiler(["lock-gen", ...files, ...opts], undefined, undefined, tsconfig);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

interface InspectedFunction {
  exportName: string;
  durableName: string;
  replayPlanHash: string;
  bundleHash: string;
  checkpoints: Array<{ pc: number; kind: string; label: string; resume_pc: number; live_slots: string[] }>;
}

/**
 * What plain `inspect` prints for each workflow. Empty for a file the compiler refuses: its hashes describe code that
 * cannot run. A breaking `--diff` is not a refusal, so the new build is still listed.
 */
function listing(env: CompilerEnvelope): string {
  // A failure may carry no data at all: nothing to list, and not a reason to report a broken compiler.
  if (!env.data || !Array.isArray(env.data.functions)) return "";
  if (!env.ok && !env.diagnostics.every((d) => d.code === "PREMIER_E_VERSION_MISMATCH")) return "";
  return (env.data.functions as InspectedFunction[])
    .map((f) => {
      const rows = f.checkpoints.map((c) => [String(c.pc), c.kind, JSON.stringify(c.label), `resumes at ${c.resume_pc}${c.live_slots.length > 0 ? `, keeps ${c.live_slots.join(", ")}` : ""}`]);
      const width = (col: number) => Math.max(...rows.map((r) => r[col].length));
      const lines = rows.map((r) => `    ${r[0].padStart(width(0))}  ${r[1].padEnd(width(1))}  ${r[2].padEnd(width(2))}  ${r[3]}`);
      return [`${f.exportName} (${JSON.stringify(f.durableName)})`, `  replay hash  ${f.replayPlanHash}`, `  bundle hash  ${f.bundleHash}`, `  checkpoints  ${rows.length}`, ...lines, ""].join("\n");
    })
    .join("\n");
}

/** The status line and diagnostics the compiler prints without --json, rebuilt from its envelope. */
function status(env: CompilerEnvelope): string {
  if (env.ok) return `[premier-compile ${env.command}] OK (${env.durationMs} ms)\n`;
  const lines = env.diagnostics.flatMap((d) => {
    // Positions are stored zero-based; people and editors count from one.
    const at = d.start?.line != null && d.start.col_utf16 != null ? `${d.start.line + 1}:${d.start.col_utf16 + 1}: ` : "";
    return [`  - ${at}${JSON.stringify(d.code)}: ${JSON.stringify(d.message)}`, ...(d.suggested_fix ? [`      fix: ${d.suggested_fix}`] : [])];
  });
  return [`[premier-compile ${env.command}] FAILED (exit ${env.exitCode})`, ...lines, ""].join("\n");
}

function run(): { exitCode: number; stdout: string; stderr: string } {
  if (files.length > 1) {
    const results = files.map((file) => runCompiler([args[0], file, ...opts], undefined, undefined, tsconfig));
    const exitCode = Math.max(...results.map((r) => r.exitCode));
    // Each run prints a whole JSON document, so several become one array; the plain status lines say which file they are for.
    if (opts.includes("--json")) {
      return { exitCode, stdout: `${JSON.stringify(results.map((r) => JSON.parse(r.stdout)), null, 2)}\n`, stderr: results.map((r) => r.stderr).join("") };
    }
    return { exitCode, stdout: results.map((r) => r.stdout).join(""), stderr: results.map((r, i) => (r.stderr ? `${files[i]}: ${r.stderr}` : "")).join("") };
  }
  if (tsconfig) return runCompiler([args[0], files[0], ...opts], undefined, undefined, tsconfig);
  if (args[0] !== "inspect" || args.includes("--json")) return runCompiler(args);
  // The compiler's own plain output for inspect is one status line; the checkpoints and hashes are in its JSON.
  // One run gives both.
  const diff = args.indexOf("--diff");
  const env = inspectFile(args[1], diff === -1 ? null : args[diff + 1]);
  return { exitCode: env.exitCode, stdout: listing(env), stderr: status(env) };
}

let res: ReturnType<typeof run>;
try {
  res = run();
} catch (err) {
  // The compiler is missing or does not run on this machine: say so without a stack trace.
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(2);
}
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
// Not process.exit: a compiled module of several megabytes written to a pipe would be cut short.
process.exitCode = res.exitCode;
