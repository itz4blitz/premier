// SPDX-License-Identifier: MIT OR Apache-2.0
// Hard CI invariant gate: Pure Rust (.rs) + Pure TypeScript (.ts) policy (ZERO .mjs / ZERO .py),
// MIT OR Apache-2.0 SPDX headers, and zero PRAGMA user_version in runtime packages.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_DIRS = ["apps", "crates", "packages", "scripts", "tests", "conformance", "examples"];

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "target" || entry.name === ".git" || entry.name === "dist" || entry.name === ".astro") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

let failed = false;
const allFiles = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
let checkedCodeFiles = 0;

for (const f of allFiles) {
  const rel = path.relative(ROOT, f);
  const ext = path.extname(f);

  // Enforce Pure Rust + Pure TypeScript policy: zero .mjs, zero .cjs, zero .py!
  if (ext === ".mjs" || ext === ".cjs" || ext === ".py") {
    console.error(`FAIL [PURE_TS_RUST]: forbidden non-TS/Rust file found: ${rel}`);
    failed = true;
    continue;
  }

  if (ext !== ".rs" && ext !== ".ts") continue;
  checkedCodeFiles++;
  const text = fs.readFileSync(f, "utf8");
  const hasSpdx =
    text.startsWith("// SPDX-License-Identifier: MIT OR Apache-2.0") ||
    text.startsWith("#!/usr/bin/env node\n// SPDX-License-Identifier: MIT OR Apache-2.0") ||
    text.startsWith("#!/usr/bin/env node\r\n// SPDX-License-Identifier: MIT OR Apache-2.0");

  if (!hasSpdx) {
    console.error(`FAIL [SPDX]: missing MIT OR Apache-2.0 SPDX header in ${rel}`);
    failed = true;
  }
  if (rel.startsWith("packages" + path.sep) && /PRAGMA\s+user_version/i.test(text)) {
    console.error(`FAIL [NO_USER_VERSION]: forbidden PRAGMA user_version found in ${rel}`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log(
  `PASS [Invariants]: Pure Rust+TS verified (0 .mjs / 0 .py), SPDX MIT OR Apache-2.0 headers & 0 PRAGMA user_version across ${checkedCodeFiles} source files!`,
);
