// SPDX-License-Identifier: MIT OR Apache-2.0
// Repository rules checked on every file: Rust and TypeScript only (no .mjs, .cjs or .py), an SPDX header on every
// source file, no PRAGMA user_version in packages/ (Durable Object SQLite forbids it), no em or en dashes,
// no URL of the old GitHub organisation, and the seven crates in crates/ are exactly the Cargo workspace members.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_DIRS = ["apps", "crates", "packages", "scripts", "tests", "spec-simulations", "examples", "docs"];
const ROOT_FILES = ["README.md", "CONTRIBUTING.md", "SECURITY.md", "Cargo.toml"];
const TEXT_EXTS = new Set([".rs", ".ts", ".md", ".mdx", ".astro", ".css", ".txt", ".sql", ".toml"]);

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "target" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === ".astro" ||
      entry.name === ".cloudflare"
    ) {
      continue;
    }
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

let failed = false;
const allFiles = [
  ...SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d))),
  ...ROOT_FILES.map((f) => path.join(ROOT, f)).filter((p) => fs.existsSync(p)),
];
let checkedCodeFiles = 0;
let checkedTextFiles = 0;

for (const f of allFiles) {
  const rel = path.relative(ROOT, f);
  const ext = path.extname(f);

  // Enforce Pure Rust + Pure TypeScript policy: zero .mjs, zero .cjs, zero .py!
  if (ext === ".mjs" || ext === ".cjs" || ext === ".py") {
    console.error(`FAIL [PURE_TS_RUST]: forbidden non-TS/Rust file found: ${rel}`);
    failed = true;
    continue;
  }

  if (TEXT_EXTS.has(ext)) {
    checkedTextFiles++;
    const text = fs.readFileSync(f, "utf8");
    if (text.includes("\u2014") || text.includes("\u2013")) {
      console.error(`FAIL [NO_EM_DASH]: forbidden em/en dash found in ${rel}`);
      failed = true;
    }
    const staleOrg = "github.com/" + "premier-dev";
    if (text.includes(staleOrg)) {
      console.error(`FAIL [REPO_URL]: outdated ${staleOrg} URL found in ${rel} (use github.com/itz4blitz/premier)`);
      failed = true;
    }

    if ((ext === ".rs" || ext === ".ts") && !rel.startsWith("docs" + path.sep)) {
      checkedCodeFiles++;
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
  }
}

const CRATES = ["premier_analyzer", "premier_compiler_cli", "premier_ir", "premier_lock", "premier_lower", "premier_lsp", "premier_oxc"];
const crateDirs = fs.readdirSync(path.join(ROOT, "crates")).sort();
const members = [...fs.readFileSync(path.join(ROOT, "Cargo.toml"), "utf8").matchAll(/"crates\/([^"]+)"/g)].map((m) => m[1] as string).sort();
if (crateDirs.join() !== CRATES.join() || members.join() !== CRATES.join()) {
  console.error(`FAIL [CRATES]: expected ${CRATES.join(", ")}; crates/ has ${crateDirs.join(", ")}; Cargo.toml lists ${members.join(", ")}`);
  failed = true;
}

if (failed) process.exit(1);
console.log(
  `PASS [invariants]: ${checkedTextFiles} text files have no em or en dash and no old repo URL; ${checkedCodeFiles} source files carry the SPDX header; ` +
    `no .mjs, .cjs or .py file; no PRAGMA user_version in packages/; ${CRATES.length} crates match the Cargo workspace`,
);
