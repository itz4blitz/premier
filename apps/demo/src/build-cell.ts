// SPDX-License-Identifier: MIT OR Apache-2.0
// Compiles `src/demo.cell.ts` through the native Rust `premier-compile` compiler into
// `src/generated/demo.compiled.ts` so Cloudflare `cf dev` / `cf deploy` / `workerd` runs zero-replay JS.

import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveCompilerBinary } from "@premierdev/cli";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DIR, "..", "..");
const COMPILER_BIN = resolveCompilerBinary();

const srcFile = path.join(DIR, "src", "demo.cell.ts");
const outFile = path.join(DIR, "src", "generated", "demo.compiled.ts");

execFileSync(COMPILER_BIN, ["compile", srcFile, "--out", outFile], { cwd: ROOT, stdio: "inherit" });
console.log(`Compiled ${path.relative(ROOT, srcFile)} -> ${path.relative(ROOT, outFile)}`);
