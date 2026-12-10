// SPDX-License-Identifier: MIT OR Apache-2.0
// Runs everything in this directory and reports three kinds of result separately:
//   documentation checks  links and tag numbers in the Markdown files
//   shipped_*.ts          checks that import and run shipped code (packages/, the compiler binary)
//   sim_*.ts              simulations of a design, no shipped code: a model written from a design document
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", ".astro", ".cloudflare", ".wrangler"]);

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else out.push(p);
  }
  return out;
}

const mdFiles = walkFiles(ROOT).filter((f) => f.endsWith(".md")).sort();
const failures: string[] = [];

console.log("=== Documentation: relative links ===");
const DOCS_ROOT = path.join(ROOT, "apps", "docs");
function astroRouteExists(routePath: string): boolean {
  const clean = routePath.replace(/^\/+|\/+$/g, "");
  if (!clean) return fs.existsSync(path.join(DOCS_ROOT, "src", "pages", "index.astro"));
  const content = path.join(DOCS_ROOT, "src", "content", "docs");
  return [
    path.join(content, `${clean}.md`),
    path.join(content, `${clean}.mdx`),
    path.join(content, clean, "index.md"),
    path.join(content, clean, "index.mdx"),
    path.join(DOCS_ROOT, "src", "pages", `${clean}.astro`),
    path.join(DOCS_ROOT, "public", clean),
  ].some((c) => fs.existsSync(c));
}
const brokenLinks: string[] = [];
for (const f of mdFiles) {
  const text = fs.readFileSync(f, "utf8").replace(/```[\s\S]*?```/g, "");
  const isAstroDoc = f.startsWith(path.join(DOCS_ROOT, "src", "content", "docs") + path.sep);
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = (m[1] as string).trim();
    if (/^(https?:|mailto:|#)/i.test(target)) continue;
    const targetPath = target.split("#")[0];
    if (!targetPath) continue;
    const exists = isAstroDoc && targetPath.startsWith("/") ? astroRouteExists(targetPath) : fs.existsSync(path.resolve(path.dirname(f), targetPath));
    if (!exists) brokenLinks.push(`${path.relative(ROOT, f)} -> ${target}`);
  }
}
console.log(`  ${mdFiles.length} Markdown files, ${brokenLinks.length} broken relative links`);
for (const b of brokenLinks) console.log(`  BROKEN LINK: ${b}`);
if (brokenLinks.length > 0) failures.push(`documentation: ${brokenLinks.length} broken links`);

console.log("\n=== Documentation: tag numbers and diagnostic codes ===");
const tagSwaps: string[] = [];
for (const f of mdFiles) {
  fs.readFileSync(f, "utf8").split(/\r?\n/).forEach((line, idx) => {
    // SealedRef is tag 40964 and SecretRef is tag 40965; a line that pairs them the other way round is a typo.
    if (/SealedRef[^,&|/\n]{0,18}40965|40965[^,&|/\n]{0,18}SealedRef|SecretRef[^,&|/\n]{0,18}40964|40964[^,&|/\n]{0,18}SecretRef/.test(line)) {
      tagSwaps.push(`${path.relative(ROOT, f)}:${idx + 1}`);
    }
  });
}
const diagCodes = fs
  .readFileSync(path.join(ROOT, "docs", "adr", "README.md"), "utf8")
  .split(/\r?\n/)
  .filter((l) => l.startsWith("| `PREMIER_"))
  .map((l) => (l.split("|")[1] as string).trim());
const duplicates = diagCodes.filter((c, i) => diagCodes.indexOf(c) !== i);
console.log(`  ${tagSwaps.length} swapped SealedRef/SecretRef tag numbers; ${diagCodes.length} diagnostic codes listed, ${duplicates.length} listed twice`);
for (const t of tagSwaps) console.log(`  SWAPPED TAG: ${t}`);
if (tagSwaps.length > 0) failures.push(`documentation: ${tagSwaps.length} swapped tag numbers`);
if (duplicates.length > 0) failures.push(`documentation: duplicate diagnostic codes ${duplicates.join(", ")}`);
const docFailures = failures.length;

function runKind(prefix: string, title: string): { passed: number; total: number } {
  const scripts = fs.readdirSync(HERE).filter((f) => f.startsWith(prefix) && f.endsWith(".ts")).sort();
  let passed = 0;
  for (const script of scripts) {
    console.log(`\n=== ${title}: ${script} ===`);
    const res = spawnSync(process.execPath, [path.join(HERE, script)], { encoding: "utf8" });
    const lines = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().split(/\r?\n/);
    for (const line of res.status === 0 ? lines.slice(-8) : lines) console.log("  " + line);
    if (res.status === 0) passed++;
    else failures.push(`${script} exited ${res.status}`);
  }
  return { passed, total: scripts.length };
}

const shipped = runKind("shipped_", "Shipped code");
const sims = runKind("sim_", "Simulation of a design, no shipped code");

console.log("\n============================================================");
console.log(
  `Documentation checks: ${docFailures === 0 ? "passed" : "FAILED"}. ` +
    `Checks of shipped code: ${shipped.passed} of ${shipped.total} passed. ` +
    `Simulations of a design, no shipped code: ${sims.passed} of ${sims.total} passed.`,
);
if (failures.length > 0) {
  for (const f of failures) console.error("  FAILED:", f);
  process.exit(1);
}
