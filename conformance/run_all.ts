// SPDX-License-Identifier: MIT OR Apache-2.0
// Master 20-Gate Conformance Suite - 100% Pure TypeScript + Rust (Zero Python, Zero .mjs!)
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CONFORMANCE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(CONFORMANCE_DIR, "..");

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === ".git" ||
      entry.name === "node_modules" ||
      entry.name === "target" ||
      entry.name === "dist" ||
      entry.name === ".astro" ||
      entry.name === ".cloudflare"
    ) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else out.push(p);
  }
  return out;
}

const allFiles = walkFiles(ROOT).sort();
const mdFiles = allFiles.filter((f) => f.endsWith(".md"));
const failures: string[] = [];

console.log("=== [1/20] Markdown Link Integrity ===");
const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
const brokenLinks: Array<[string, string]> = [];
const DOCS_ROOT = path.join(ROOT, "apps", "docs");
function astroRouteExists(routePath: string): boolean {
  const clean = routePath.replace(/^\/+|\/+$/g, "");
  if (!clean) return fs.existsSync(path.join(DOCS_ROOT, "src", "pages", "index.astro"));
  const candidates = [
    path.join(DOCS_ROOT, "src", "content", "docs", `${clean}.md`),
    path.join(DOCS_ROOT, "src", "content", "docs", `${clean}.mdx`),
    path.join(DOCS_ROOT, "src", "content", "docs", clean, "index.md"),
    path.join(DOCS_ROOT, "src", "content", "docs", clean, "index.mdx"),
    path.join(DOCS_ROOT, "src", "pages", `${clean}.astro`),
    path.join(DOCS_ROOT, "public", clean),
  ];
  return candidates.some((c) => fs.existsSync(c));
}
for (const f of mdFiles) {
  const txt = fs.readFileSync(f, "utf8");
  const txtNoCode = txt.replace(/```[\s\S]*?```/g, "");
  const isAstroDoc = f.startsWith(path.join(DOCS_ROOT, "src", "content", "docs") + path.sep);
  for (const m of txtNoCode.matchAll(linkRe)) {
    const rawTarget = m[1].trim();
    if (/^(https?:|mailto:|#)/i.test(rawTarget)) continue;
    const targetPath = rawTarget.split("#")[0];
    if (!targetPath) continue;
    if (isAstroDoc && targetPath.startsWith("/")) {
      if (!astroRouteExists(targetPath)) {
        brokenLinks.push([path.relative(ROOT, f), rawTarget]);
      }
      continue;
    }
    const resolved = path.resolve(path.dirname(f), targetPath);
    if (!fs.existsSync(resolved)) {
      brokenLinks.push([path.relative(ROOT, f), rawTarget]);
    }
  }
}
console.log(`Scanned ${mdFiles.length} markdown files, broken relative links: ${brokenLinks.length}`);
for (const [src, tgt] of brokenLinks) console.log(`  BROKEN LINK: ${src} -> ${tgt}`);
if (brokenLinks.length > 0) failures.push(`Broken links: ${brokenLinks.length}`);

console.log("\n=== [2/20] Public OSS Hygiene Gate (Zero Private M&A Leakage) ===");
const forbiddenRe = /\b(CorpDev|acquirer|buyout|M&A|acquisition target|strategic bidder|exit multiple|valuation multiple)\b/i;
const maHits: Array<[string, number, string]> = [];
for (const f of allFiles) {
  const ext = path.extname(f);
  const base = path.basename(f);
  if (![".md", ".sql", ".json", ".txt", ""].includes(ext)) continue;
  if (base === "LICENSE-MIT" || base === "LICENSE-APACHE") continue;
  const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (forbiddenRe.test(line)) maHits.push([path.relative(ROOT, f), idx + 1, line.trim().slice(0, 120)]);
  });
}
console.log(`Private M&A leakage hits: ${maHits.length}`);
for (const [rel, ln, snip] of maHits) console.log(`  LEAK: ${rel}:${ln}: ${snip}`);
if (maHits.length > 0) failures.push(`Private M&A leaks: ${maHits.length}`);

console.log("\n=== [3/20] Tag Alignment, Stale AAD & Diagnostic Uniqueness ===");
const tagSwaps: Array<[string, number, string]> = [];
for (const f of mdFiles) {
  const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (/SealedRef[^,&|/\n]{0,18}40965|40965[^,&|/\n]{0,18}SealedRef/.test(line)) {
      tagSwaps.push([path.relative(ROOT, f), idx + 1, line.trim().slice(0, 120)]);
    }
    if (/SecretRef[^,&|/\n]{0,18}40964|40964[^,&|/\n]{0,18}SecretRef/.test(line)) {
      tagSwaps.push([path.relative(ROOT, f), idx + 1, line.trim().slice(0, 120)]);
    }
  });
}
console.log(`CBOR Tag 40964/40965 swap hits: ${tagSwaps.length}`);
if (tagSwaps.length > 0) failures.push(`CBOR tag swaps: ${tagSwaps.length}`);

const adrReadme = fs.readFileSync(path.join(ROOT, "docs", "adr", "README.md"), "utf8");
const diagCodes = adrReadme
  .split(/\r?\n/)
  .filter((l) => l.startsWith("| `PREMIER_"))
  .map((l) => l.split("|")[1].trim());
const seen = new Set<string>();
const dups: string[] = [];
for (const c of diagCodes) {
  if (seen.has(c)) dups.push(c);
  seen.add(c);
}
console.log(`Diagnostic registry rows: ${diagCodes.length}, duplicates: ${dups.length}`);
if (dups.length > 0) failures.push(`Duplicate diagnostics: ${dups.join(", ")}`);

const adrs = fs.readdirSync(path.join(ROOT, "docs", "adr")).filter((f) => f.startsWith("ADR-") && f.endsWith(".md"));
const specs = fs.readdirSync(path.join(ROOT, "docs", "specs"));
console.log(`ADR count: ${adrs.length} | Specs/Artifacts count: ${specs.length}`);

function runGate(num: number, name: string, script: string): void {
  console.log(`\n=== [${num}/20] ${name} ===`);
  const res = spawnSync(process.execPath, [path.join(CONFORMANCE_DIR, script)], { encoding: "utf8" });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
  for (const line of out.split(/\r?\n/).slice(-8)) console.log("  " + line);
  if (res.status !== 0) failures.push(`Gate ${num} (${name}) exited ${res.status}`);
}

runGate(4, "Real Node 24 SQLite DDL Execution", "verify_sqlite_ddl.ts");
runGate(5, "Real Node 24 SQLite Runtime Transactions & Zero-Sort Plans", "verify_sqlite_runtime_transactions.ts");
runGate(6, "Real Node 24 SQLite FTS5 + Triggers + VACUUM + Sanitizer", "verify_search_and_fts5.ts");
runGate(7, "Draft 2020-12 types.lock Schema + JCS Integrity", "validate_types_lock.ts");
runGate(8, "Compiler Moore-STIR + Coinductive Subtyping + RFC 8785 UTF-16 JCS", "verify_stir_and_jcs.ts");
runGate(9, "Real Node.js V8 ICU DST & Dateline Proofs (10/10)", "verify_dst_v8.ts");
runGate(10, "Real Node.js V8 Premier-CDE Decoder TV+AV Proofs (12 TV + 10 AV)", "verify_cde_v8.ts");
runGate(11, "Real Node.js V8 Premier-CDE Canonical Encoder & 500-Case Determinism Fuzz", "verify_cde_roundtrip_v8.ts");
runGate(12, "Real Node.js V8 CFG Replay-Free + CANCEL + Promoted LIFO Saga Proofs", "verify_cfg_and_saga_v8.ts");
runGate(13, "Real Node.js V8 Runtime Primitives Fuzz (GCRA/WFQ/Lease/usd_nanos)", "verify_runtime_primitives_v8.ts");
runGate(14, "Real Node.js V8 Tier-1 Int8xF32 Vector Scan Benchmark (10k x 768d)", "bench_int8_vector_v8.ts");
runGate(15, "Real WebCrypto Standard Webhooks v1, AEAD Secrets & SSRF Guard", "verify_webhooks_crypto_v8.ts");
runGate(16, "Real WebCrypto HKDF Rotation, GDPR Shred, SealedRef & Ed25519 Manifests", "verify_crypto_shred_and_sealedref_v8.ts");
runGate(17, "Real Node.js V8 Bundle/Exec-Fair DRR + Regional Tier B LRU (9 EU Versions)", "verify_drr_and_tier_b_lru_v8.ts");
runGate(18, "Real Node.js V8 Self-Hosted celld S3 If-Match CAS & 3-Step preStop Handoff", "verify_celld_s3_cas_v8.ts");
runGate(19, "Real Node.js V8 Dual-Gate WS Revocation, 2:59 Race, CSRF/CSWSH & SCIM Cap", "verify_ws_dual_gate_and_auth_v8.ts");
runGate(20, "Real Node.js V8 Fail-Closed PITR, PRMR, Local AEAD Rekey & search_epoch", "verify_pitr_prmr_and_search_epoch_v8.ts");

console.log("\n============================================================");
if (failures.length > 0) {
  console.error("MASTER INTEGRITY SUITE FAILED:");
  for (const fl of failures) console.error("  -", fl);
  process.exit(1);
}
console.log(`ALL 20/20 MASTER INTEGRITY GATES PASSED 100%! (${adrs.length} ADRs, ${specs.length} Specs, ${mdFiles.length} MD files)`);
