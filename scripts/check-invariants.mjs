// SPDX-License-Identifier: MIT OR Apache-2.0
// Hard CI invariant gate: SPDX MIT OR Apache-2.0 headers + zero PRAGMA user_version in runtime/packages
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_DIRS = ["crates", "packages", "scripts"];
const CODE_EXTS = new Set([".rs", ".mjs", ".js", ".ts", ".d.ts"]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "target") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (CODE_EXTS.has(path.extname(entry.name)) || entry.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

let failed = false;
const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)));

for (const f of files) {
  const rel = path.relative(ROOT, f);
  const text = fs.readFileSync(f, "utf8");
  const hasSpdx =
    text.startsWith("// SPDX-License-Identifier: MIT OR Apache-2.0") ||
    text.startsWith("#!/usr/bin/env node\n// SPDX-License-Identifier: MIT OR Apache-2.0") ||
    text.startsWith("#!/usr/bin/env node\r\n// SPDX-License-Identifier: MIT OR Apache-2.0");
  if (!hasSpdx) {
    console.error(`FAIL [SPDX]: missing MIT OR Apache-2.0 SPDX header in ${rel}`);
    failed = true;
  }
  // Ban PRAGMA user_version in runtime packages (compiler/tests may reference it to reject it!)
  if (rel.startsWith("packages" + path.sep) && /PRAGMA\s+user_version/i.test(text)) {
    console.error(`FAIL [NO_USER_VERSION]: forbidden PRAGMA user_version found in ${rel}`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log(`PASS [Invariants]: Verified SPDX MIT OR Apache-2.0 headers & zero PRAGMA user_version across ${files.length} source files!`);
