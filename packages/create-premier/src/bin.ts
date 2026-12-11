#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import path from "node:path";
import { parseArgs } from "node:util";
import { scaffoldProject } from "./index.ts";

const USAGE =
  "Usage: create-premier <directory> [--name <name>]\n\n" +
  "Writes a new Premier project into <directory>, which must be missing or empty.\n" +
  "--name sets the package and Worker name (lowercase letters, digits and dashes); it defaults to the directory's name.\n";
let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, options: { name: { type: "string" }, help: { type: "boolean", short: "h" } } });
} catch (err) {
  process.stderr.write(`create-premier: ${(err as Error).message}\n\n${USAGE}`);
  process.exit(1);
}
if (parsed.values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const [target, ...extra] = parsed.positionals;
if (!target || extra.length > 0) {
  process.stderr.write(USAGE);
  process.exit(1);
}

try {
  const { files } = scaffoldProject(path.resolve(target), parsed.values.name === undefined ? {} : { projectName: parsed.values.name });
  // The package manager that ran us, so the next commands are the ones this user types.
  const pm = (process.env.npm_config_user_agent ?? "npm").split("/")[0];
  const cd = path.resolve(target) === process.cwd() ? "" : `  cd ${target}\n`;
  console.log(`Created ${target} (${files.length} files). Next:\n\n${cd}  ${pm} install\n  ${pm} run check\n  ${pm} run compile\n  ${pm} test\n`);
} catch (err) {
  process.stderr.write(`create-premier: ${(err as Error).message}\n`);
  process.exit(1);
}
