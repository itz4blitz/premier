// SPDX-License-Identifier: MIT OR Apache-2.0
import { createRequire } from "node:module";
import path from "node:path";
import type { CompileResult, CompilerEnvelope } from "./index.ts";

export interface CompilerSession {
  compileSource(source: Uint8Array, file: string, options?: { strict?: boolean; sourceMap?: boolean }): {
    code: string; sourceMap?: string; metadata: CompileResult;
  };
  verifyLockfile(bytes: Uint8Array): string;
  invalidate(files?: string[]): void;
  stats(): { compilations: number; hits: number; generation: number };
}

interface Binding {
  VERSION: string;
  PremierCompilerSession: new () => {
    compileSource(source: Buffer, file: string, strict: boolean): { code: Buffer; sourceMap: Buffer; metadata: Buffer };
    verifyLockfile(bytes: Buffer): string;
    invalidate(files?: string[]): void;
    stats(): ReturnType<CompilerSession["stats"]>;
  };
}

function asBuffer(bytes: Uint8Array): Buffer {
  // SharedArrayBuffer can be mutated from another worker during a synchronous compile.
  return bytes.buffer instanceof ArrayBuffer
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Buffer.from(bytes);
}

/** One native compiler cache per build. Leave the CLI available on targets without a Node addon. */
export function createCompilerSession(): CompilerSession | null {
  const load = createRequire(import.meta.url);
  let binary = process.env.PREMIER_NATIVE_BIN;
  if (binary === "off" || (!binary && process.env.PREMIER_COMPILE_BIN)) return null;
  if (!binary) {
    if (process.platform === "linux") {
      const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
      if (!report.header?.glibcVersionRuntime) return null;
    }
    const arm = process.platform === "win32" && process.arch === "arm64";
    const pkg = "@premierdev/compiler-" + process.platform + "-" + (arm ? "x64" : process.arch);
    try {
      binary = load.resolve(pkg + (arm ? "/arm64/" : "/") + "premier-native.node");
    } catch { return null; }
  }
  let binding: Binding;
  try {
    binding = load(path.resolve(binary)) as Binding;
  } catch (error) {
    // The static Linux CLI is also supported on musl and older glibc.
    if (!process.env.PREMIER_NATIVE_BIN && (error as NodeJS.ErrnoException).code === "ERR_DLOPEN_FAILED") return null;
    throw error;
  }
  if (binding.VERSION !== load("../package.json").version) throw new Error("Premier native compiler version mismatch");
  const session = new binding.PremierCompilerSession();
  return {
    compileSource(source, file, options) {
      const input = asBuffer(source);
      const result = session.compileSource(input, file, options?.strict ?? false);
      const envelope = JSON.parse(result.metadata.toString("utf8")) as CompilerEnvelope<CompileResult>;
      if (!envelope.ok) {
        throw Object.assign(new Error(envelope.diagnostics.map(d => d.code + ": " + d.message).join("\n")), {
          diagnostics: envelope.diagnostics, dependencies: envelope.data?.dependencies ?? [], exitCode: envelope.exitCode,
        });
      }
      return {
        code: result.code.toString("utf8"), metadata: envelope.data,
        ...(options?.sourceMap ? { sourceMap: result.sourceMap.toString("utf8") } : {}),
      };
    },
    verifyLockfile: bytes => session.verifyLockfile(asBuffer(bytes)),
    invalidate: files => session.invalidate(files),
    stats: () => session.stats(),
  };
}
