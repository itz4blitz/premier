// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/cli - Programmatic bridge to native Rust `premier-compile` + wrangler.jsonc emitter (ADR-0019)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface CompilerEnvelope<T = Record<string, unknown>> {
  schemaVersion: string;
  command: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  data: T;
  diagnostics: Array<{ code: string; message: string }>;
}

/**
 * Where the native compiler is, looked for in this order: `PREMIER_COMPILE_BIN`, the `@premier/compiler-<os>-<cpu>`
 * package installed next to this one, then (inside a clone of the Premier repo only) cargo's build output.
 */
// cargo metadata costs about 70 ms; its answer cannot change while this process lives.
let cargoTargetDir: string | null | undefined;

export function resolveCompilerBinary(): string {
  const exe = process.platform === "win32" ? "premier-compile.exe" : "premier-compile";
  const platformPackage = `@premier/compiler-${process.platform}-${process.arch}`;
  const candidates: Array<string | undefined> = [process.env.PREMIER_COMPILE_BIN];
  try {
    candidates.push(path.join(path.dirname(createRequire(import.meta.url).resolve(`${platformPackage}/package.json`)), exe));
  } catch {
    // not installed: no package exists for this platform, or optional dependencies were skipped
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
    `The Premier compiler binary was not found. It ships in ${platformPackage}, an optional dependency of @premier/cli: ` +
      `reinstall without omitting optional dependencies, or set PREMIER_COMPILE_BIN to a premier-compile binary` +
      (inRepo ? " (in this repo: cargo build -p premier_compiler_cli)." : "."),
  );
}

export function runCompiler(args: string[]): { ok: boolean; exitCode: number; stdout: string; stderr?: string } {
  const bin = resolveCompilerBinary();
  try {
    const stdout = execFileSync(bin, args, { encoding: "utf8" });
    return { ok: true, exitCode: 0, stdout };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: unknown; stderr?: unknown; code?: unknown; message?: string };
    // No exit status means the binary never ran (missing, not executable, wrong platform).
    if (typeof e.status !== "number") throw new Error(`Could not run the Premier compiler at ${bin}: ${e.message ?? String(e.code)}`);
    return {
      ok: false,
      exitCode: e.status ?? 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

export function checkFile(filePath: string): CompilerEnvelope {
  const res = runCompiler(["check", filePath, "--json"]);
  return JSON.parse(res.stdout) as CompilerEnvelope;
}

export function compileFile(filePath: string, outPath?: string): CompilerEnvelope {
  const args = ["compile", filePath, "--json"];
  if (outPath) args.push("-o", outPath);
  const res = runCompiler(args);
  return JSON.parse(res.stdout) as CompilerEnvelope;
}

export function inspectFile(filePath: string, diffPath: string | null = null): CompilerEnvelope {
  const args = ["inspect", filePath, "--json"];
  if (diffPath) args.push("--diff", diffPath);
  const res = runCompiler(args);
  return JSON.parse(res.stdout) as CompilerEnvelope;
}

/**
 * For a build script, before a deploy: can the build of `filePath` resume the executions that the build of
 * `previousPath` left in flight? `changes` says what differs (which checkpoints moved or hold other slots).
 * The runtime blocks such executions with PREMIER_E_VERSION_MISMATCH; this is the same check ahead of time.
 * On the command line: `premier inspect <file> --diff <previous>` exits 1 on a breaking change.
 */
export function checkDeploy(filePath: string, previousPath: string): { compatible: boolean; changes: string[] } {
  const env = inspectFile(filePath, previousPath);
  return { compatible: env.ok, changes: env.diagnostics.map((d) => d.message) };
}

/**
 * Emit idiomatic Cloudflare `cf` 1.0 GA (`Dec 8, 2026`) `cloudflare.config.ts` from Premier project config (ADR-0019):
 * - Uses `import { defineConfig, bindings, exports } from "cf/config"` + `with { type: "cf-worker" }`
 * - Declares SQLite-backed Durable Objects via `exports.durableObject({ storage: "sqlite" })` (zero legacy Wrangler migration arrays!)
 * - Auto-injects `compatibilityFlags: ["nodejs_als"]`
 * - Enforces `placement: { mode: "off" }` when multi-jurisdiction cells exist (ADR-0021)
 * - Forbids `max_instances` under `scheduling_policy: "durable_object"` (Container guardrail)
 */
export function emitCloudflareConfig({
  name,
  entrypoint = "./dist/worker.ts",
  compatibilityDate = "2026-12-08",
  cells = [],
  multiJurisdiction = false,
  containers = [],
}: {
  name: string;
  entrypoint?: string;
  compatibilityDate?: string;
  cells?: Array<{ binding: string; className: string }>;
  multiJurisdiction?: boolean;
  containers?: Array<{ name: string; scheduling_policy?: string; max_instances?: number }>;
}): string {
  for (const ctr of containers) {
    if (ctr.scheduling_policy === "durable_object" && ctr.max_instances !== undefined) {
      throw new Error(`PREMIER_E_CONFIG: Container "${ctr.name}" cannot set max_instances under scheduling_policy="durable_object"`);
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
    `    compatibilityFlags: ["nodejs_als"],`,
    `    placement: { mode: ${JSON.stringify(multiJurisdiction ? "off" : "smart")} },`,
  ];
  if (exportLines.length > 0) {
    lines.push(`    exports: {`, ...exportLines, `    },`);
  }
  if (bindingLines.length > 0) {
    lines.push(`    env: {`, ...bindingLines, `    },`);
  }
  if (containers.length > 0) {
    lines.push(`    containers: ${JSON.stringify(containers, null, 6).replace(/\n/g, "\n    ")},`);
  }
  lines.push(`  },`, `});`, ``);
  return lines.join("\n");
}
