// SPDX-License-Identifier: MIT OR Apache-2.0
// Deterministic JS dependency license audit across all installed workspace node_modules.
// Enforces Premier's permissive OSS license policy (allowlist-only; blocks GPL, AGPL, LGPL, BSL, SSPL, unknown).
// Pass `--strict` to also reject explicit dev/docs-only exceptions, clarifications, and legacy license fields.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STRICT = process.argv.includes("--strict");

/** Permissive SPDX identifiers allowed for all third-party JS dependencies. */
const ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "BlueOak-1.0.0",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
  "Zlib",
  "Python-2.0",
  "MPL-2.0",
]);

interface Clarification {
  version: string;
  license: string;
  licenseFile: string;
  mustContain: string;
  reason: string;
}

/**
 * Packages that omit `package.json#license` despite shipping an unambiguous permissive LICENSE file.
 * Verified against the actual license file on disk (analogous to cargo-deny `[[licenses.clarify]]`).
 */
const CLARIFICATIONS: Readonly<Record<string, Clarification>> = {
  "zod-to-ts": {
    version: "1.2.0",
    license: "MIT",
    licenseFile: "LICENSE",
    mustContain: "MIT License",
    reason: "package.json omits license field; verified MIT LICENSE file on disk (dev/docs-only via astro)",
  },
};

interface DevOnlyException {
  namePrefix: string;
  expectedLicense: string;
  reason: string;
}

/**
 * Tightly scoped dev/docs-only exceptions for prebuilt native binaries (analogous to cargo-deny exceptions).
 * Guarded below so no published `@premierdev/*` package may ever depend on them.
 */
const DEV_ONLY_EXCEPTIONS: readonly DevOnlyException[] = [
  {
    namePrefix: "@img/sharp-",
    expectedLicense: "Apache-2.0 AND LGPL-3.0-or-later",
    reason: "dev/docs-only prebuilt sharp + libvips binary (miniflare/astro); never shipped in published packages",
  },
  {
    namePrefix: "@img/sharp-libvips-",
    expectedLicense: "LGPL-3.0-or-later",
    reason: "dev/docs-only prebuilt libvips binary (miniflare/astro); never shipped in published packages",
  },
];

const FORBIDDEN_IN_PUBLISHED = [/^sharp$/, /^@img\/sharp-/, /^zod-to-ts$/];

interface PackageManifest {
  name?: unknown;
  version?: unknown;
  private?: unknown;
  license?: unknown;
  licenses?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface ScannedPackage {
  name: string;
  version: string;
  dir: string;
  manifest: PackageManifest;
}

interface Failure {
  name: string;
  version: string;
  license: string;
  relPath: string;
  reason: string;
}

// --- Minimal SPDX expression parser (handles `(`, `)`, `OR`, `AND`, `WITH`) ---

type SpdxToken = "(" | ")" | "OR" | "AND" | string;

function tokenizeSpdx(expr: string): SpdxToken[] {
  const tokens: SpdxToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    let start = i;
    while (i < expr.length && !/[\s()]/.test(expr[i])) i++;
    tokens.push(expr.slice(start, i));
  }
  return tokens;
}

function evaluateSpdx(expr: string): boolean {
  const tokens = tokenizeSpdx(expr.trim());
  if (tokens.length === 0) return false;
  let pos = 0;

  function parseOr(): boolean | null {
    let left = parseAnd();
    if (left === null) return null;
    while (pos < tokens.length && tokens[pos] === "OR") {
      pos++;
      const right = parseAnd();
      if (right === null) return null;
      left = left || right;
    }
    return left;
  }

  function parseAnd(): boolean | null {
    let left = parseAtom();
    if (left === null) return null;
    while (pos < tokens.length && tokens[pos] === "AND") {
      pos++;
      const right = parseAtom();
      if (right === null) return null;
      left = left && right;
    }
    return left;
  }

  function parseAtom(): boolean | null {
    if (pos >= tokens.length) return null;
    const tok = tokens[pos];
    if (tok === "(") {
      pos++;
      const inner = parseOr();
      if (inner === null || tokens[pos] !== ")") return null;
      pos++;
      return inner;
    }
    if (tok === ")" || tok === "OR" || tok === "AND" || tok === "WITH") return null;
    pos++;
    let id = tok;
    if (pos + 1 < tokens.length && tokens[pos] === "WITH") {
      pos++;
      const exception = tokens[pos];
      if (!exception || exception === "(" || exception === ")" || exception === "OR" || exception === "AND") {
        return null;
      }
      pos++;
      id = `${id} WITH ${exception}`;
    }
    return ALLOWED_LICENSES.has(id);
  }

  const result = parseOr();
  if (result === null || pos !== tokens.length) return false;
  return result;
}

// --- License extraction ---

function extractRawLicense(manifest: PackageManifest): { expr: string | null; legacy: boolean } {
  if (typeof manifest.license === "string" && manifest.license.trim().length > 0) {
    return { expr: manifest.license.trim(), legacy: false };
  }
  if (manifest.license && typeof manifest.license === "object" && "type" in manifest.license) {
    const type = (manifest.license as { type?: unknown }).type;
    if (typeof type === "string" && type.trim().length > 0) {
      return { expr: type.trim(), legacy: true };
    }
  }
  if (Array.isArray(manifest.licenses) && manifest.licenses.length > 0) {
    const types = manifest.licenses
      .map((entry) =>
        entry && typeof entry === "object" && "type" in entry && typeof (entry as { type?: unknown }).type === "string"
          ? ((entry as { type: string }).type).trim()
          : null,
      )
      .filter((t): t is string => Boolean(t));
    if (types.length === manifest.licenses.length) {
      return { expr: types.length === 1 ? types[0] : `(${types.join(" OR ")})`, legacy: true };
    }
  }
  return { expr: null, legacy: false };
}

// --- Workspace node_modules traversal ---

function collectThirdPartyPackages(): ScannedPackage[] {
  const seen = new Map<string, ScannedPackage>();
  const visitedDirs = new Set<string>();

  function scanNodeModules(nmDir: string): void {
    if (!fs.existsSync(nmDir)) return;
    let realNm: string;
    try {
      realNm = fs.realpathSync(nmDir);
    } catch {
      return;
    }
    if (visitedDirs.has(realNm)) return;
    visitedDirs.add(realNm);

    for (const entry of fs.readdirSync(realNm, { withFileTypes: true })) {
      if (entry.name === ".bin" || entry.name === ".cache" || entry.name === ".modules.yaml") {
        continue;
      }
      const full = path.join(realNm, entry.name);
      if (entry.name === ".pnpm") {
        if (!entry.isDirectory()) continue;
        for (const storeEntry of fs.readdirSync(full, { withFileTypes: true })) {
          if (!storeEntry.isDirectory()) continue;
          const innerNm = path.join(full, storeEntry.name, "node_modules");
          if (fs.existsSync(innerNm)) scanNodeModules(innerNm);
        }
        continue;
      }
      if (entry.name.startsWith("@")) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        let scopedEntries: fs.Dirent[];
        try {
          scopedEntries = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scoped of scopedEntries) {
          inspectPackageDir(path.join(full, scoped.name));
        }
      } else {
        inspectPackageDir(full);
      }
    }
  }

  function inspectPackageDir(pkgDir: string): void {
    let realDir: string;
    try {
      realDir = fs.realpathSync(pkgDir);
    } catch {
      return;
    }
    // Skip symlinked workspace packages living outside any node_modules tree.
    if (!realDir.includes(`${path.sep}node_modules${path.sep}`)) return;

    const manifestPath = path.join(realDir, "package.json");
    if (!fs.existsSync(manifestPath)) return;

    let manifest: PackageManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PackageManifest;
    } catch {
      return;
    }

    if (typeof manifest.name !== "string" || manifest.name.length === 0) return;
    const version = typeof manifest.version === "string" ? manifest.version : "<unknown>";
    const key = `${manifest.name}@${version}`;
    if (!seen.has(key)) {
      seen.set(key, { name: manifest.name, version, dir: realDir, manifest });
    }

    const nestedNm = path.join(realDir, "node_modules");
    if (fs.existsSync(nestedNm)) scanNodeModules(nestedNm);
  }

  // Scan root node_modules and every workspace package's node_modules.
  scanNodeModules(path.join(ROOT, "node_modules"));
  for (const group of ["apps", "packages", "packages/compiler-binaries", "examples", "tests/e2e"]) {
    const groupDir = path.join(ROOT, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      scanNodeModules(path.join(groupDir, entry.name, "node_modules"));
    }
  }

  return [...seen.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

/** Verify no published (non-private) package in packages/* depends on dev-only excepted packages. */
function checkPublishedPackagesClean(): Failure[] {
  const failures: Failure[] = [];
  const pkgsDir = path.join(ROOT, "packages");
  if (!fs.existsSync(pkgsDir)) return failures;

  for (const entry of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(pkgsDir, entry.name, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PackageManifest;
    if (manifest.private === true) continue;

    const depNames = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ];
    for (const dep of depNames) {
      if (FORBIDDEN_IN_PUBLISHED.some((pattern) => pattern.test(dep))) {
        failures.push({
          name: String(manifest.name ?? entry.name),
          version: String(manifest.version ?? ""),
          license: `depends on ${dep}`,
          relPath: path.relative(ROOT, manifestPath),
          reason: `published package must not depend on dev-only excepted package "${dep}"`,
        });
      }
    }
  }

  return failures;
}

// --- Audit execution ---

const packages = collectThirdPartyPackages();
if (packages.length === 0) {
  console.error("FAIL [JS_LICENSE]: no third-party packages found in node_modules (run pnpm install first)");
  process.exit(1);
}

const failures: Failure[] = checkPublishedPackagesClean();
const licenseCounts = new Map<string, number>();
let clarifiedCount = 0;
let exceptionCount = 0;

for (const pkg of packages) {
  const relPath = path.relative(ROOT, pkg.dir);
  const { expr, legacy } = extractRawLicense(pkg.manifest);

  if (legacy && STRICT) {
    failures.push({
      name: pkg.name,
      version: pkg.version,
      license: expr ?? "<MISSING>",
      relPath,
      reason: "legacy non-string license/licenses field rejected in --strict mode",
    });
    continue;
  }

  if (expr === null) {
    const clarification = !STRICT ? CLARIFICATIONS[pkg.name] : undefined;
    if (clarification && clarification.version === pkg.version) {
      const licenseFilePath = path.join(pkg.dir, clarification.licenseFile);
      const fileText = fs.existsSync(licenseFilePath) ? fs.readFileSync(licenseFilePath, "utf8") : "";
      if (fileText.includes(clarification.mustContain) && evaluateSpdx(clarification.license)) {
        clarifiedCount++;
        licenseCounts.set(`${clarification.license} (clarified)`, (licenseCounts.get(`${clarification.license} (clarified)`) ?? 0) + 1);
        continue;
      }
    }
    failures.push({
      name: pkg.name,
      version: pkg.version,
      license: "<MISSING>",
      relPath,
      reason: STRICT ? "missing license field (--strict mode)" : "missing license field and no verified clarification",
    });
    continue;
  }

  if (evaluateSpdx(expr)) {
    licenseCounts.set(expr, (licenseCounts.get(expr) ?? 0) + 1);
    continue;
  }

  if (!STRICT) {
    const exception = DEV_ONLY_EXCEPTIONS.find(
      (ex) => pkg.name.startsWith(ex.namePrefix) && expr === ex.expectedLicense,
    );
    if (exception) {
      exceptionCount++;
      licenseCounts.set(`${expr} (dev-only exception)`, (licenseCounts.get(`${expr} (dev-only exception)`) ?? 0) + 1);
      continue;
    }
  }

  failures.push({
    name: pkg.name,
    version: pkg.version,
    license: expr,
    relPath,
    reason: STRICT ? "disallowed license (--strict mode)" : "license is not in Premier's permissive SPDX allowlist",
  });
}

if (failures.length > 0) {
  for (const f of failures) {
    console.error(`FAIL [JS_LICENSE]: ${f.name}@${f.version} -> ${f.license} (${f.relPath}) [${f.reason}]`);
  }
  console.error(`\nFound ${failures.length} JS license policy violation(s) across ${packages.length} packages.`);
  process.exit(1);
}

const summary = [...licenseCounts.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([lic, count]) => `${lic}: ${count}`)
  .join(", ");

console.log(
  `PASS [js-licenses]: ${packages.length} third-party JS packages verified ` +
    `(${clarifiedCount} clarified, ${exceptionCount} dev-only exception${exceptionCount === 1 ? "" : "s"}) — ${summary}`,
);
