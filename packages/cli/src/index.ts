// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/cli — Programmatic bridge to native Rust `premier-compile` + wrangler.jsonc emitter (ADR-0019)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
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

export function resolveCompilerBinary(): string {
  const exe = process.platform === "win32" ? "premier-compile.exe" : "premier-compile";
  const candidates = [
    process.env.PREMIER_COMPILE_BIN,
    path.join("R:", "cargo-target", "debug", exe),
    path.join("R:", "cargo-target", "release", exe),
    path.join(REPO_ROOT, "target", "debug", exe),
    path.join(REPO_ROOT, "target", "release", exe),
  ].filter((p): p is string => Boolean(p));

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("Native `premier-compile` binary not found. Run `cargo build -p premier_compiler_cli` first.");
}

export function runCompiler(args: string[]): { ok: boolean; exitCode: number; stdout: string; stderr?: string } {
  const bin = resolveCompilerBinary();
  try {
    const stdout = execFileSync(bin, args, { encoding: "utf8" });
    return { ok: true, exitCode: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: unknown; stderr?: unknown };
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

export function emitWranglerConfig({
  name,
  main = "dist/worker.ts",
  compatibilityDate = "2026-12-01",
  cells = [],
  multiJurisdiction = false,
  containers = [],
}: {
  name: string;
  main?: string;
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
  const cfg: Record<string, unknown> = {
    name,
    main,
    compatibility_date: compatibilityDate,
    compatibility_flags: ["nodejs_als"],
    placement: { mode: multiJurisdiction ? "off" : "smart" },
    durable_objects: {
      bindings: cells.map((c) => ({ name: c.binding, class_name: c.className })),
    },
    migrations: cells.length
      ? [{ tag: "v1", new_sqlite_classes: cells.map((c) => c.className) }]
      : [],
  };
  if (containers.length > 0) cfg.containers = containers;
  return JSON.stringify(cfg, null, 2);
}
