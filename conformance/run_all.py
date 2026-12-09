import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRATCH = Path(__file__).resolve().parent

failures = []

print("=== [1/20] Markdown Link Integrity ===")
md_files = sorted(ROOT.rglob("*.md"))
link_re = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
broken_links = []
for f in md_files:
    txt = f.read_text(encoding="utf-8")
    # Strip fenced code blocks before scanning links
    txt_no_code = re.sub(r"```[\s\S]*?```", "", txt)
    for m in link_re.finditer(txt_no_code):
        raw_target = m.group(1).strip()
        if raw_target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        target_path = raw_target.split("#")[0]
        if not target_path:
            continue
        resolved = (f.parent / target_path).resolve()
        if not resolved.exists():
            broken_links.append((str(f.relative_to(ROOT)), raw_target))
print(f"Scanned {len(md_files)} markdown files, broken relative links: {len(broken_links)}")
for src, tgt in broken_links:
    print(f"  BROKEN LINK: {src} -> {tgt}")
if broken_links:
    failures.append(f"Broken links: {len(broken_links)}")

print("\n=== [2/20] Public OSS Hygiene Gate (Zero Private M&A Leakage) ===")
# Check case-insensitive forbidden private strategy terms in public Premier repo
forbidden_re = re.compile(r"\b(CorpDev|acquirer|buyout|M&A|acquisition target|strategic bidder|exit multiple|valuation multiple)\b", re.IGNORECASE)
ma_hits = []
for f in sorted(ROOT.rglob("*")):
    if f.is_file() and f.suffix in (".md", ".sql", ".json", ".txt", ""):
        if f.name in ("LICENSE-MIT", "LICENSE-APACHE"):
            continue
        txt = f.read_text(encoding="utf-8", errors="ignore")
        for i, line in enumerate(txt.splitlines(), 1):
            if forbidden_re.search(line):
                ma_hits.append((str(f.relative_to(ROOT)), i, line.strip()[:120]))
print(f"Private M&A leakage hits: {len(ma_hits)}")
for rel, ln, snippet in ma_hits:
    print(f"  LEAK: {rel}:{ln}: {snippet}")
if ma_hits:
    failures.append(f"Private M&A leaks: {len(ma_hits)}")

print("\n=== [3/20] Tag Alignment, Stale AAD & Diagnostic Uniqueness ===")
tag_swaps = []
for f in md_files:
    txt = f.read_text(encoding="utf-8")
    for i, line in enumerate(txt.splitlines(), 1):
        if re.search(r"SealedRef[^,&|/\n]{0,18}40965|40965[^,&|/\n]{0,18}SealedRef", line):
            tag_swaps.append((str(f.relative_to(ROOT)), i, line.strip()[:120]))
        if re.search(r"SecretRef[^,&|/\n]{0,18}40964|40964[^,&|/\n]{0,18}SecretRef", line):
            tag_swaps.append((str(f.relative_to(ROOT)), i, line.strip()[:120]))
print(f"CBOR Tag 40964/40965 swap hits: {len(tag_swaps)}")
for rel, ln, snippet in tag_swaps:
    print(f"  TAG SWAP: {rel}:{ln}: {snippet}")
if tag_swaps:
    failures.append(f"CBOR tag swaps: {len(tag_swaps)}")

# Check diagnostic code duplicates in docs/adr/README.md
adr_readme = (ROOT / "docs" / "adr" / "README.md").read_text(encoding="utf-8")
diag_codes = []
for line in adr_readme.splitlines():
    if line.startswith("| `PREMIER_"):
        first_cell = line.split("|")[1].strip()
        diag_codes.append(first_cell)
dups = [c for c in set(diag_codes) if diag_codes.count(c) > 1]
print(f"Diagnostic registry rows: {len(diag_codes)}, duplicates: {len(dups)}")
if dups:
    failures.append(f"Duplicate diagnostics: {dups}")

# Count ADRs and Specs
adrs = sorted((ROOT / "docs" / "adr").glob("ADR-*.md"))
specs = sorted((ROOT / "docs" / "specs").iterdir())
print(f"ADR count: {len(adrs)} | Specs/Artifacts count: {len(specs)}")

def run_gate(num, name, cmd):
    print(f"\n=== [{num}/20] {name} ===")
    res = subprocess.run(cmd, capture_output=True, text=True)
    out = (res.stdout + res.stderr).strip()
    for line in out.splitlines()[-8:]:
        print("  " + line)
    if res.returncode != 0:
        failures.append(f"Gate {num} ({name}) exited {res.returncode}")

run_gate(4, "Real SQLite 3.50.4 DDL Execution", [sys.executable, str(SCRATCH / "verify_sqlite_ddl.py")])
run_gate(5, "Real SQLite 3.50.4 Runtime Transactions & Zero-Sort Plans", [sys.executable, str(SCRATCH / "verify_sqlite_runtime_transactions.py")])
run_gate(6, "Real SQLite 3.50.4 FTS5 + Triggers + VACUUM + Sanitizer", [sys.executable, str(SCRATCH / "verify_search_and_fts5.py")])
run_gate(7, "Draft 2020-12 types.lock Schema + JCS Integrity", [sys.executable, str(SCRATCH / "validate_types_lock.py")])
run_gate(8, "Compiler Moore-STIR + Coinductive Subtyping + RFC 8785 UTF-16 JCS", [sys.executable, str(SCRATCH / "verify_stir_and_jcs.py")])
run_gate(9, "Real Node.js V8 ICU DST & Dateline Proofs (10/10)", ["node", str(SCRATCH / "verify_dst_v8.mjs")])
run_gate(10, "Real Node.js V8 Premier-CDE Decoder TV+AV Proofs (12 TV + 10 AV)", ["node", str(SCRATCH / "verify_cde_v8.mjs")])
run_gate(11, "Real Node.js V8 Premier-CDE Canonical Encoder & 500-Case Determinism Fuzz", ["node", str(SCRATCH / "verify_cde_roundtrip_v8.mjs")])
run_gate(12, "Real Node.js V8 CFG Replay-Free + CANCEL + Promoted LIFO Saga Proofs", ["node", str(SCRATCH / "verify_cfg_and_saga_v8.mjs")])
run_gate(13, "Real Node.js V8 Runtime Primitives Fuzz (GCRA/WFQ/Lease/usd_nanos)", ["node", str(SCRATCH / "verify_runtime_primitives_v8.mjs")])
run_gate(14, "Real Node.js V8 Tier-1 Int8xF32 Vector Scan Benchmark (10k x 768d)", ["node", str(SCRATCH / "bench_int8_vector_v8.mjs")])
run_gate(15, "Real WebCrypto Standard Webhooks v1, AEAD Secrets & SSRF Guard", ["node", str(SCRATCH / "verify_webhooks_crypto_v8.mjs")])
run_gate(16, "Real WebCrypto HKDF Rotation, GDPR Shred, SealedRef & Ed25519 Manifests", ["node", str(SCRATCH / "verify_crypto_shred_and_sealedref_v8.mjs")])
run_gate(17, "Real Node.js V8 Bundle/Exec-Fair DRR + Regional Tier B LRU (9 EU Versions)", ["node", str(SCRATCH / "verify_drr_and_tier_b_lru_v8.mjs")])
run_gate(18, "Real Node.js V8 Self-Hosted celld S3 If-Match CAS & 3-Step preStop Handoff", ["node", str(SCRATCH / "verify_celld_s3_cas_v8.mjs")])
run_gate(19, "Real Node.js V8 Dual-Gate WS Revocation, 2:59 Race, CSRF/CSWSH & SCIM Cap", ["node", str(SCRATCH / "verify_ws_dual_gate_and_auth_v8.mjs")])
run_gate(20, "Real Node.js V8 Fail-Closed PITR, PRMR, Local AEAD Rekey & search_epoch", ["node", str(SCRATCH / "verify_pitr_prmr_and_search_epoch_v8.mjs")])

print("\n============================================================")
if failures:
    print("MASTER INTEGRITY SUITE FAILED:")
    for fl in failures:
        print("  -", fl)
    raise SystemExit(1)
print(f"ALL 20/20 MASTER INTEGRITY GATES PASSED 100%! ({len(adrs)} ADRs, {len(specs)} Specs, {len(md_files)} MD files)")
