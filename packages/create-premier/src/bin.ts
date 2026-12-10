#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import path from "node:path";
import { scaffoldProject } from "./index.ts";

const USAGE = "Usage: create-premier <directory>\n\nWrites a new Premier project into <directory>, which must be missing or empty.\n";
const target = process.argv[2];
if (target === "--help" || target === "-h") {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (!target || target.startsWith("-")) {
  process.stderr.write(USAGE);
  process.exit(1);
}

try {
  const { files } = scaffoldProject(path.resolve(target));
  // The package manager that ran us, so the next commands are the ones this user types.
  const pm = (process.env.npm_config_user_agent ?? "npm").split("/")[0];
  console.log(`Created ${target} (${files.length} files). Next:\n\n  cd ${target}\n  ${pm} install\n  ${pm} run compile\n  ${pm} test\n`);
} catch (err) {
  process.stderr.write(`create-premier: ${(err as Error).message}\n`);
  process.exit(1);
}
