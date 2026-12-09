#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import { runCompiler } from "./index.mjs";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log("Usage: premier <check|compile|inspect|lock-verify> <file> [--json] [--diff <file>] [-o <out>]");
  process.exit(0);
}
const res = runCompiler(args);
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.exitCode);
