// SPDX-License-Identifier: MIT OR Apache-2.0
// Keep the compiler outside the deployed Worker. Only browsers opening the
// compiler or editing a template download it.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const app = resolve(import.meta.dirname, "..");
const root = resolve(app, "../..");
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? "target");
const output = resolve(app, "dist/compiler");

const cargo = spawnSync("cargo", [
  "rustc", "--locked", "--profile", "wasm", "--target", "wasm32-unknown-unknown",
  "-p", "premier_wasm", "--lib", "--target-dir", target, "--",
  "-C", "link-arg=--max-memory=134217728", "-C", "link-arg=-zstack-size=4194304",
], { cwd: root, stdio: "inherit" });
if (cargo.error) throw cargo.error;
if (cargo.status !== 0) process.exit(cargo.status ?? 1);
mkdirSync(output, { recursive: true });
copyFileSync(resolve(target, "wasm32-unknown-unknown/wasm/premier_wasm.wasm"), resolve(output, "premier.wasm"));
await build({
  entryPoints: [resolve(app, "src/compiler-worker.ts")],
  outfile: resolve(output, "worker.js"),
  bundle: true,
  minify: true,
  platform: "browser",
  target: "es2022",
});
