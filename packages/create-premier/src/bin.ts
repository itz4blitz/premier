#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
import path from "node:path";
import { parseArgs } from "node:util";
import { parseTarget, scaffoldProject } from "./index.ts";

const USAGE =
  "Usage: create-premier <directory> [--target node|cloudflare|both|postgres] [--name <name>]\n\n" +
  "Writes a new Premier project into <directory>, which must be missing or empty.\n" +
  "--target selects a persistent Node service, a Cloudflare Worker, both (default), or a PostgreSQL worker.\n" +
  "--name sets the project name (lowercase letters, digits and dashes). It defaults to the directory's name.\n";
let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, options: { name: { type: "string" }, target: { type: "string", default: "both" }, help: { type: "boolean", short: "h" } } });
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
  const host = parseTarget(parsed.values.target);
  const { files } = scaffoldProject(path.resolve(target), { target: host, projectName: parsed.values.name });
  // The package manager that ran us, so the next commands are the ones this user types.
  const pm = (process.env.npm_config_user_agent ?? "npm").split("/")[0];
  const cd = path.resolve(target) === process.cwd() ? "" : `  cd ${target}\n`;
  console.log(`Created ${target} (${files.length} files). Next:\n\n${cd}  ${pm} install\n  ${pm} run check\n  ${pm} run compile\n  ${pm} test\n`);
  if (host === "postgres") {
    console.log(`Run ${pm} run dev to start with dev.sqlite locally, or set DATABASE_URL to use PostgreSQL.`);
  } else {
    if (host !== "cloudflare") console.log(`For Node, set PREMIER_RPC_KEY and STRIPE_KEY in the environment, then run ${pm} run dev:node.`);
    if (host !== "node") console.log(`For Cloudflare, set PREMIER_RPC_KEY and STRIPE_KEY in .dev.vars, then run ${pm} run dev.`);
  }
} catch (err) {
  process.stderr.write(`create-premier: ${(err as Error).message}\n`);
  process.exit(1);
}
