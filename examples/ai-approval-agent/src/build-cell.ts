// SPDX-License-Identifier: MIT OR Apache-2.0
// Compiles `src/refund.cell.ts` through the native Rust `premier-compile` compiler into
// `src/generated/refund.compiled.ts` so Cloudflare `cf dev` / `workerd` bundles zero-replay JS.

import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveCompilerBinary } from "../../../packages/cli/src/index.ts";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DIR, "..", "..");
const COMPILER_BIN = resolveCompilerBinary();

const srcFile = path.join(DIR, "src", "refund.cell.ts");
const outFile = path.join(DIR, "src", "generated", "refund.compiled.ts");

// The compiler carries the cell's own imports and helpers through, so its output is the module.
execFileSync(COMPILER_BIN, ["compile", srcFile, "--out", outFile], { cwd: ROOT, stdio: "inherit" });
console.log(`Compiled ${path.relative(ROOT, srcFile)} -> ${path.relative(ROOT, outFile)}`);
