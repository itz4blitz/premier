// SPDX-License-Identifier: MIT OR Apache-2.0
// Shared by the runtime durability tests: compile real TypeScript with the native compiler and crash on demand.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileSource } from "../compiler/harness.ts";
import type { CompiledWorkflow } from "../../../packages/runtime/src/index.ts";

let seq = 0;
// Node resolves the compiled module from its real path, including /private on macOS.
// The compiler harness writes it two directories below the temporary directory.
const tempRoot = fs.realpathSync.native(os.tmpdir());
function harnessImport(file: string): string {
  const relative = path.relative(tempRoot, path.resolve(file));
  return path.isAbsolute(relative) ? pathToFileURL(file).href : `../../${relative.replace(/\\/g, "/")}`;
}
const AI_SPEC_FROM_HARNESS = harnessImport("packages/ai/src/index.ts");
export const CORE_SPEC_FROM_HARNESS = harnessImport("packages/core/src/index.ts");

/** Compile `src` and load the emitted module untouched. `bindings` are imported by name from a sibling module. */
export async function load(src: string, bindings: Record<string, unknown> = {}): Promise<Record<string, CompiledWorkflow>> {
  const key = `__premier_rt_bindings_${++seq}`;
  (globalThis as Record<string, unknown>)[key] = bindings;
  const hasDurableGenerate = Object.prototype.hasOwnProperty.call(bindings, "durableGenerate");
  const names = Object.keys(bindings).filter((k) => k !== "durableGenerate");
  const lib = names.map((k) => `export const ${k} = (globalThis as any)[${JSON.stringify(key)}].${k};`).join("\n");
  // The imports go last so source positions do not move.
  const dgImport = hasDurableGenerate ? `\nimport { durableGenerate } from "${AI_SPEC_FROM_HARNESS}";\n` : "";
  const importLine = names.length ? `\nimport { ${names.join(", ")} } from "./bindings.ts";\n` : "";
  const { envelope, mod } = await compileSource(src + dgImport + importLine, names.length ? { "bindings.ts": lib } : {});
  assert.equal(envelope.ok, true, `compiler refused the source: ${JSON.stringify(envelope.diagnostics)}`);
  return mod!;
}

/** What a crash hook throws: the process dies here, and nothing after it runs. */
export function crash(): never {
  throw Object.assign(new Error("injected crash"), { code: "INJECTED_CRASH" });
}

export const isCrash = (e: unknown): boolean => (e as { code?: string } | null)?.code === "INJECTED_CRASH";
