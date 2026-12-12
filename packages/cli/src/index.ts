// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/cli - Programmatic bridge to native Rust `premier-compile` + wrangler.jsonc emitter (ADR-0019)

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PremierConfig } from "./config.ts";
export { createCompilerSession, type CompilerSession } from "./compiler-session.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export {
  defineConfig,
  loadPremierConfig,
  synthesizeAppendOnlyDoMigrations,
  synthesizeProjectConfig,
  validatePremierConfig,
  writeSynthesizedConfig,
  type PremierBindingsConfig,
  type PremierCellConfig,
  type PremierConfig,
  type PremierContainerConfig,
  type SynthesizedArtifact,
  type WranglerDoMigrationEntry,
} from "./config.ts";
export {
  redactDoctorText,
  runDoctor,
  type DoctorCheckResult,
  type DoctorExitCode,
  type DoctorLiveProbe,
  type DoctorReport,
  type RunDoctorOptions,
} from "./doctor.ts";

export interface CompilerEnvelope<T = Record<string, unknown>> {
  schemaVersion: string;
  command: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  data: T;
  diagnostics: Array<{ code: string; message: string; start?: { line?: number; col_utf16?: number }; suggested_fix?: string | null }>;
}

/** `data` of a compile envelope. A refused file has none of it. */
export type CompileResult = {
  file?: string;
  /** Source files consulted by the compiler, including type-only imports. */
  dependencies?: string[];
  functions?: unknown[];
  jsCode?: string;
  outPath?: string | null;
  sourceMap?: string;
};

// cargo metadata costs about 70 ms; its answer cannot change while this process lives.
let cargoTargetDir: string | null | undefined;

/** The platform packages that can hold a binary for this machine, best first. */
export function platformPackages(platform: string = process.platform, arch: string = process.arch): string[] {
  // The Windows package ships both architectures under its original x64 name.
  const packageArch = platform === "win32" && arch === "arm64" ? "x64" : arch;
  return [`@premierdev/compiler-${platform}-${packageArch}`];
}

function resolveBinary(base: string, what: string, envVar: string, crate: string): string {
  const exe = process.platform === "win32" ? `${base}.exe` : base;
  const packages = platformPackages();
  const candidates: Array<string | undefined> = [process.env[envVar]];
  for (const name of packages) {
    try {
      const dir = path.dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));
      // Windows on ARM can run the root x64 binary under emulation if the native one is missing.
      if (process.platform === "win32" && process.arch === "arm64") candidates.push(path.join(dir, "arm64", exe));
      candidates.push(path.join(dir, exe));
    } catch {
      // not installed: no package exists for this platform, or optional dependencies were skipped
    }
  }
  const inRepo = fs.existsSync(path.join(REPO_ROOT, "Cargo.toml"));
  const inTargetDir = (dir: string) => [path.join(dir, "debug", exe), path.join(dir, "release", exe)];
  if (inRepo) {
    if (process.env.CARGO_TARGET_DIR) candidates.push(...inTargetDir(process.env.CARGO_TARGET_DIR));
    candidates.push(...inTargetDir(path.join(REPO_ROOT, "target")));
  }
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (found) return found;
  if (inRepo) {
    // A target-dir set in a cargo config file (not the environment) is only known to cargo itself.
    if (cargoTargetDir === undefined) {
      try {
        const meta = JSON.parse(
          execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
        ) as { target_directory: string };
        cargoTargetDir = meta.target_directory;
      } catch {
        cargoTargetDir = null; // cargo not installed: fall through to the error below
      }
    }
    const viaCargo = cargoTargetDir ? inTargetDir(cargoTargetDir).find((p) => fs.existsSync(p)) : undefined;
    if (viaCargo) return viaCargo;
  }
  throw new Error(
    `The Premier ${what} binary was not found. It ships in ${packages[0]}, an optional dependency of @premierdev/cli: ` +
      `reinstall without omitting optional dependencies, or set ${envVar} to a ${base} binary` +
      (inRepo ? ` (in this repo: cargo build -p ${crate}).` : "."),
  );
}

/**
 * Where the native compiler is, looked for in this order: `PREMIER_COMPILE_BIN`, the `@premierdev/compiler-<os>-<cpu>`
 * package installed next to this one, then (inside a clone of the Premier repo only) cargo's build output.
 */
export function resolveCompilerBinary(): string {
  return resolveBinary("premier-compile", "compiler", "PREMIER_COMPILE_BIN", "premier_compiler_cli");
}

/** Where the language server is: `PREMIER_LSP_BIN`, then the same places as the compiler. */
export function resolveLspBinary(): string {
  return resolveBinary("premier-lsp", "language server", "PREMIER_LSP_BIN", "premier_lsp");
}

// The most the compiler may print for one file. Its JSON result is about 16 times the size of workflow source,
// so this is some megabytes of source in one file; Node's default of 1 MiB was passed by about 1,500 lines.
const MAX_OUTPUT_MIB = 64;

function compilerDied(bin: string, how: string, stderr: string): Error {
  return new Error(
    `The Premier compiler at ${bin} ${how}.\n` +
      (stderr.trim() ? `${stderr.trim()}\n` : "") +
      `The binary does not run on this machine, or it crashed. Reinstall @premierdev/cli so that the compiler package for ` +
      `this platform is installed, or set PREMIER_COMPILE_BIN to a premier-compile binary that runs here.`,
  );
}

/** Runs the compiler and hands back what it printed. Throws when it could not run, died, or printed more than 64 MiB. */
export function runCompiler(args: string[], bin: string = resolveCompilerBinary(), cwd?: string, tsconfig?: string): { ok: boolean; exitCode: number; stdout: string; stderr: string } {
  return runCompilerWithEnv(args, bin, cwd, compilerEnvironment(cwd, tsconfig));
}

function compilerEnvironment(cwd?: string, tsconfig?: string): NodeJS.ProcessEnv | undefined {
  return tsconfig ? {
    ...process.env,
    PREMIER_TSGO_NODE: process.execPath,
    PREMIER_TSGO_PROJECT: path.resolve(cwd ?? process.cwd(), tsconfig),
    PREMIER_TSGO_SCRIPT: fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./tsgo-bridge.ts" : "./tsgo-bridge.js", import.meta.url)),
  } : undefined;
}

function runCompilerWithEnv(args: string[], bin: string, cwd?: string, env?: NodeJS.ProcessEnv) {
  // Keep compiler stderr private until the caller chooses how to render it.
  // Namespaced paths also support long Windows binary locations.
  const res = spawnSync(path.toNamespacedPath(bin), args, { cwd, env, encoding: "utf8", maxBuffer: MAX_OUTPUT_MIB * 1024 * 1024, windowsHide: true });
  if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
    throw new Error(`The Premier compiler printed more than ${MAX_OUTPUT_MIB} MiB for "${args.join(" ")}", which @premierdev/cli does not read. Split the file into smaller cell files.`);
  }
  // An error here means the binary never started (missing, not executable, wrong platform).
  if (res.error) throw new Error(`Could not run the Premier compiler at ${bin}: ${res.error.message}`);
  // The compiler exits 0, 1 or 2, and on 1 or 2 it prints why. A signal, any other status, or a failure with
  // nothing printed is the loader or a crash.
  if (res.status === null) throw compilerDied(bin, `was stopped by ${res.signal}`, res.stderr);
  const silent = res.status !== 0 && !res.stdout && !res.stderr;
  if (res.status > 2 || silent) {
    // Windows reports a failed start as a 32-bit status, which only reads as one in hex.
    const hex = res.status > 255 ? ` (0x${res.status.toString(16).toUpperCase()}${res.status === 0xc0000135 ? ": Windows could not find a DLL it needs" : ""})` : "";
    throw compilerDied(bin, `exited with status ${res.status}${hex}${silent ? " and printed nothing" : ""}`, res.stderr);
  }
  return { ok: res.status === 0, exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
}

function envelope(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): CompilerEnvelope {
  const bin = resolveCompilerBinary();
  const res = runCompilerWithEnv(args, bin, cwd, env);
  try {
    return JSON.parse(res.stdout) as CompilerEnvelope;
  } catch {
    // With --json the compiler always prints an envelope, so anything else means it died before it could.
    throw compilerDied(bin, `exited with status ${res.exitCode} without printing a result`, res.stderr);
  }
}

export function checkFile(filePath: string): CompilerEnvelope {
  return envelope(["check", filePath, "--json"]);
}

export function compileFile(filePath: string, outPath?: string): CompilerEnvelope<CompileResult> {
  const args = ["compile", filePath, "--json"];
  if (outPath) args.push("-o", outPath);
  return envelope(args) as CompilerEnvelope<CompileResult>;
}

export function inspectFile(filePath: string, diffPath: string | null = null): CompilerEnvelope {
  const args = ["inspect", filePath, "--json"];
  // An empty path is passed on, so the compiler refuses it: dropped, the result would read as a comparison that passed.
  if (diffPath !== null) args.push("--diff", diffPath);
  return envelope(args);
}

/** Generate a canonical `types.lock` v1 document from one or more TypeScript source files (`ADR-0008`). */
export function generateLockfile(
  filePaths: string | readonly string[],
  outPath?: string,
): CompilerEnvelope<{ files: string[]; outPath: string | null; integrity: string; lockfile: Record<string, unknown> }> {
  const list = typeof filePaths === "string" ? [filePaths] : [...filePaths];
  if (list.length === 0) throw new TypeError("generateLockfile requires at least one source file path");
  const args = ["lock-gen", ...list, "--json"];
  if (outPath) args.push("-o", outPath);
  return envelope(args) as CompilerEnvelope<{ files: string[]; outPath: string | null; integrity: string; lockfile: Record<string, unknown> }>;
}

/** Compare two `types.lock` v1 files (Class A/B/C + optional `--db` Expand-and-Contract + `--security` gates). */
export function diffLockfiles(
  newLockPath: string,
  previousLockPath: string,
  opts?: { db?: boolean; security?: boolean },
): CompilerEnvelope<{
  file: string;
  previousFile: string;
  overallClass: "ClassA_AutoUpgrade" | "ClassB_LensResolved" | "ClassB_TransformRequired" | "ClassC_ControlFlowBreaking";
  entries: Array<{ registry: string; symbol: string; evolutionClass: string; breaking: boolean; reasons: string[] }>;
}> {
  const args = ["lock-diff", newLockPath, "--diff", previousLockPath, "--json"];
  if (opts?.db) args.push("--db");
  if (opts?.security) args.push("--security");
  return envelope(args) as CompilerEnvelope<{
    file: string;
    previousFile: string;
    overallClass: "ClassA_AutoUpgrade" | "ClassB_LensResolved" | "ClassB_TransformRequired" | "ClassC_ControlFlowBreaking";
    entries: Array<{ registry: string; symbol: string; evolutionClass: string; breaking: boolean; reasons: string[] }>;
  }>;
}

/** Verify the RFC 8785 UTF-16 JCS SHA-256 `integrity` hash of a `types.lock` file. */
export function verifyLockfile(lockPath: string): CompilerEnvelope<{ file: string; integrity: string }> {
  return envelope(["lock-verify", lockPath, "--json"]) as CompilerEnvelope<{ file: string; integrity: string }>;
}

/** Check the committed snapshot without replacing it. Strict mode binds it to the configured cell entries. */
export function verifyProjectLock(projectRoot: string, config: PremierConfig, lockPath = path.join(projectRoot, "types.lock")): void {
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { code: "PREMIER_E_PROJECT_LOCK", exitCode: 3 });
  };
  if (!fs.existsSync(lockPath)) fail("Missing types.lock. Run premier lock-gen on the configured cell entries.");
  const verified = verifyLockfile(lockPath);
  if (!verified.ok) fail(verified.diagnostics.map(d => d.message).join(" | ") || "Invalid types.lock integrity");
  if (!config.typeOracle?.strictLocks) return;
  const entries = new Set<string>();
  // Native current_dir() can resolve a directory alias even if --cwd uses its
  // logical path. Keep in-project module names relative to that same directory.
  const outside = (relative: string) => path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`);
  for (const { entry } of config.cells ?? []) {
    if (!entry) continue;
    const absolute = path.resolve(projectRoot, entry);
    let relative = path.relative(projectRoot, absolute);
    if (outside(relative) && fs.existsSync(absolute)) {
      // An absolute config entry can name the physical project under an alias.
      relative = path.relative(fs.realpathSync(projectRoot), fs.realpathSync(absolute));
    }
    entries.add(outside(relative) ? absolute : `./${relative}`);
  }
  if (!entries.size) fail("Strict lock verification requires a cell entry in premier.config.ts");
  // lock-gen records paths relative to its working directory, also when invoked via build --cwd.
  const tsconfig = config.typeOracle?.mode === "tsgo-ipc" ? config.typeOracle.tsconfig ?? "tsconfig.json" : undefined;
  const generated = envelope(["lock-gen", ...entries, "--json"], projectRoot, compilerEnvironment(projectRoot, tsconfig));
  if (!generated.ok) fail(generated.diagnostics.map(d => d.message).join(" | ") || "Could not generate the project contract");
  if (generated.data.integrity !== verified.data.integrity) {
    fail("Stale types.lock. Generate a candidate with premier lock-gen, review it with premier lock-diff, then update types.lock.");
  }
  if (config.typeOracle.previousLock !== undefined) {
    const previous = path.resolve(projectRoot, config.typeOracle.previousLock);
    if (!fs.existsSync(previous)) fail("The configured previous release lock is missing.");
    const baseline = fs.statSync(previous, { bigint: true });
    const current = fs.statSync(lockPath, { bigint: true });
    if (!baseline.isFile() || (baseline.dev === current.dev && baseline.ino === current.ino)) {
      fail("previousLock must refer to a separate file from types.lock.");
    }
    const diff = envelope(["lock-diff", lockPath, "--diff", previous, "--db", "--security", "--json"], projectRoot);
    if (!diff.ok || !["ClassA_AutoUpgrade", "ClassB_LensResolved"].includes(String(diff.data?.overallClass))) {
      const details = diff.diagnostics.map(d => d.message).join(" | ");
      fail(`Previous release contract check failed. ${details || "Review the migration with premier lock-diff."}`);
    }
  }
}

/** Recompute canonical UTF-16 key ordering and `integrity` hash on a `types.lock` file. */
export function fixLockfile(lockPath: string, outPath?: string): CompilerEnvelope<{ file: string; integrity: string }> {
  const args = ["lock-fix", lockPath, "--json"];
  if (outPath) args.push("-o", outPath);
  return envelope(args) as CompilerEnvelope<{ file: string; integrity: string }>;
}

/**
 * For a build script, before a deploy: can the build of `filePath` resume the executions that the build of
 * `previousPath` left in flight? `changes` says what differs (which checkpoints moved or hold other slots).
 * The runtime blocks such executions with PREMIER_E_VERSION_MISMATCH; this is the same check ahead of time.
 * On the command line: `premier inspect <file> --diff <previous>` exits 1 on a breaking change.
 * Throws when `previousPath` is empty or missing. On a first deploy there is no previous build: do not call it.
 */
export function checkDeploy(filePath: string, previousPath: string): { compatible: boolean; changes: string[] } {
  if (typeof previousPath !== "string" || previousPath === "") {
    throw new TypeError(
      `checkDeploy needs the path of the previous build and got ${JSON.stringify(previousPath)}, so nothing would be compared. ` +
        `On a first deploy, with no previous build to compare against, skip this check.`,
    );
  }
  const env = inspectFile(filePath, previousPath);
  return { compatible: env.ok, changes: env.diagnostics.map((d) => d.message) };
}

/**
 * Emit idiomatic Cloudflare `cf` 1.0 GA (`Dec 8, 2026`) `cloudflare.config.ts` from Premier project config (ADR-0019):
 * - Uses `import { defineConfig, bindings, exports } from "cf/config"` + `with { type: "cf-worker" }`
 * - Declares SQLite-backed Durable Objects via `exports.durableObject({ storage: "sqlite" })` (zero legacy Wrangler migration arrays!)
 * - Auto-injects `compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"]`
 * - Enforces `placement: { mode: "off" }` when multi-jurisdiction cells exist (ADR-0021)
 * - Emits top-level `containers` aligned with `@cloudflare/config@1.0.0` (camelCase `schedulingPolicy` / `maxInstances`)
 * - Forbids `maxInstances` under `schedulingPolicy: "durable-object"` (Container guardrail)
 */
export interface CloudflareContainerInput {
  name: string;
  schedulingPolicy?: "durable-object" | "default" | "regional";
  maxInstances?: number;
  image?: { dockerfile: string; buildContext?: string; buildVars?: Record<string, string> } | { reference: string };
  images?: Record<string, { dockerfile: string; buildContext?: string; buildVars?: Record<string, string> } | { reference: string }>;
  /** @deprecated Use camelCase `schedulingPolicy: "durable-object"`. */
  scheduling_policy?: string;
  /** @deprecated Use camelCase `maxInstances`. */
  max_instances?: number;
}

export function emitCloudflareConfig({
  name,
  entrypoint = "./dist/worker.ts",
  compatibilityDate = "2026-12-08",
  compatibilityFlags = ["nodejs_compat", "webcrypto_modern_algorithms"],
  cells = [],
  multiJurisdiction = false,
  containers = [],
}: {
  name: string;
  entrypoint?: string;
  compatibilityDate?: string;
  compatibilityFlags?: readonly string[];
  cells?: Array<{ binding: string; className: string }>;
  multiJurisdiction?: boolean;
  containers?: CloudflareContainerInput[];
}): string {
  const normalizedContainers: Array<Record<string, unknown>> = [];
  for (const ctr of containers) {
    const rawPolicy = ctr.schedulingPolicy ?? ctr.scheduling_policy;
    const schedulingPolicy = rawPolicy === "durable_object" ? "durable-object" : rawPolicy;
    const maxInstances = ctr.maxInstances ?? ctr.max_instances;
    if (schedulingPolicy === "durable-object" && maxInstances !== undefined) {
      throw new Error(`PREMIER_E_CONFIG: Container "${ctr.name}" cannot set maxInstances under schedulingPolicy="durable-object"`);
    }
    const entry: Record<string, unknown> = { name: ctr.name };
    if (schedulingPolicy !== undefined) entry.schedulingPolicy = schedulingPolicy;
    if (maxInstances !== undefined) entry.maxInstances = maxInstances;
    if (ctr.image !== undefined) entry.image = ctr.image;
    if (ctr.images !== undefined) entry.images = ctr.images;
    normalizedContainers.push(entry);
  }

  // Both are written into the file as bare code, so anything but an identifier would be broken or injected source.
  for (const c of cells) {
    for (const key of ["className", "binding"] as const) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(c[key])) {
        throw new Error(`PREMIER_E_CONFIG: cell ${key} ${JSON.stringify(c[key])} is not a JavaScript identifier`);
      }
    }
  }

  const exportLines = cells.map(
    (c) => `      ${c.className}: exports.durableObject({ storage: "sqlite" }),`,
  );
  const bindingLines = cells.map(
    (c) =>
      `      ${c.binding}: bindings.durableObject({ worker: ${JSON.stringify(name)}, exportName: ${JSON.stringify(c.className)} }),`,
  );

  const lines = [
    `// Generated by Premier for Cloudflare CLI (\`cf\` 1.0 GA)`,
    `import { defineConfig, bindings, exports } from "cf/config";`,
    `import * as entrypoint from ${JSON.stringify(entrypoint)} with { type: "cf-worker" };`,
    ``,
    `export default defineConfig({`,
    `  worker: {`,
    `    name: ${JSON.stringify(name)},`,
    `    entrypoint,`,
    `    compatibilityDate: ${JSON.stringify(compatibilityDate)},`,
    `    compatibilityFlags: ${JSON.stringify([...compatibilityFlags])},`,
    `    placement: { mode: ${JSON.stringify(multiJurisdiction ? "off" : "smart")} },`,
  ];
  if (exportLines.length > 0) {
    lines.push(`    exports: {`, ...exportLines, `    },`);
  }
  if (bindingLines.length > 0) {
    lines.push(`    env: {`, ...bindingLines, `    },`);
  }
  lines.push(`  },`);
  if (normalizedContainers.length > 0) {
    lines.push(`  containers: ${JSON.stringify(normalizedContainers, null, 2).replace(/\n/g, "\n  ")},`);
  }
  lines.push(`});`, ``);
  return lines.join("\n");
}

/** Write build-time MCP catalog artifacts (`premier.d.ts`, `catalogIndex.json`, `catalog.json`) under `.premier/mcp/<name>/` (ADR-0020 §1.1). */
export function writeMcpCatalogArtifacts(
  projectRoot: string,
  catalog: { readonly name: string; readonly premierDts: string; readonly catalogIndex: unknown; readonly tools: readonly unknown[] },
): { readonly dir: string; readonly dtsPath: string; readonly indexPath: string; readonly catalogPath: string } {
  const safeName = catalog.name.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safeName || safeName === "." || safeName === ".." || safeName.includes("..")) {
    throw new Error(`PREMIER_E_MCP_PATH: invalid MCP catalog name "${catalog.name}"`);
  }
  const mcpRoot = path.resolve(projectRoot, ".premier", "mcp");
  const dir = path.resolve(mcpRoot, safeName);
  if (!dir.startsWith(mcpRoot + path.sep)) {
    throw new Error(`PREMIER_E_MCP_PATH: catalog directory escapes .premier/mcp ("${catalog.name}")`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const dtsPath = path.join(dir, "premier.d.ts");
  const indexPath = path.join(dir, "catalogIndex.json");
  const catalogPath = path.join(dir, "catalog.json");
  fs.writeFileSync(dtsPath, catalog.premierDts + "\n", "utf8");
  fs.writeFileSync(indexPath, JSON.stringify(catalog.catalogIndex, null, 2) + "\n", "utf8");
  fs.writeFileSync(catalogPath, JSON.stringify({ name: catalog.name, tools: catalog.tools }, null, 2) + "\n", "utf8");
  return { dir, dtsPath, indexPath, catalogPath };
}

/** Write an encrypted `--live-fork` replay tape to `.premier/replays/<executionId>.fork-<forkId>.ndjson.zst.enc` (ADR-0020 §4.2). */
export function writeForkReplayArtifact(
  projectRoot: string,
  executionId: string,
  forkId: string,
  containerBytes: Uint8Array,
): string {
  for (const [label, v] of [["executionId", executionId], ["forkId", forkId]] as const) {
    if (!v || v.includes("/") || v.includes("\\") || v.includes("..")) {
      throw new Error(`PREMIER_E_REPLAY_PATH: invalid ${label} "${v}"`);
    }
  }
  const dir = path.join(projectRoot, ".premier", "replays");
  fs.mkdirSync(dir, { recursive: true });
  const outPath = path.join(dir, `${executionId}.fork-${forkId}.ndjson.zst.enc`);
  fs.writeFileSync(outPath, containerBytes);
  return outPath;
}
