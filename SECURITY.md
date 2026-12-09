# Security Policy

Security is foundational to **Premier (`premier.dev`)**. We appreciate responsible disclosure from researchers, users, and contributors helping keep Premier and its ecosystem safe.

## Supported Versions

Security fixes are backported and released for the following version lines:

| Version Line | Supported | Notes |
| --- | --- | --- |
| `v1.x` (`N` and `N-1` minor) | Yes | Active security patches and advisories |
| `v0.x` (latest minor only) | Yes | Pre-1.0 security fixes on the latest minor release |
| Older `v0.x` / `< N-1` `v1.x` | No | Please upgrade to a supported minor release |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Use one of the following private channels:

1. **GitHub Private Vulnerability Reporting (Preferred):** Open a private advisory via the **Security -> Advisories -> Report a vulnerability** tab in this repository.
2. **Email:** Send a report to **`security@premier.dev`**. PGP encryption is optional; our current public key fingerprint is published at `https://premier.dev/.well-known/security.txt`.

Include as much of the following as possible to speed up triage:

- Affected crate(s), package(s), version(s), and trust boundary (`B1`–`B6` below).
- Minimal reproduction steps, proof-of-concept payload, or failing test vector.
- Estimated impact, preconditions, and any suggested remediation.

## Response & Disclosure SLAs

We commit to the following target timelines from receipt of an actionable report:

| Milestone | Target SLA |
| --- | --- |
| Initial acknowledgment | **24 hours** |
| Triage, severity rating (CVSS v3.1), and scope confirmation | **72 hours** |
| Patch & release for **Critical** vulnerabilities | **7 days** |
| Patch & release for **High** vulnerabilities | **30 days** |
| Coordinated public disclosure window | **90 days** (or earlier by mutual agreement once patched) |

Validated reports receive a GitHub Security Advisory, CVE assignment where applicable, and public credit in release notes unless you prefer anonymity.

## In-Scope Trust Boundaries

Reports targeting any of Premier's six core security boundaries are explicitly in scope (see [SECURITY_VERIFICATION_MATRIX.md](docs/specs/SECURITY_VERIFICATION_MATRIX.md)):

- **`B1` — Edge, RPC, Webhook & Upload Ingress:** Request framing, signature and replay verification, auth context propagation, multipart/streaming upload limits, and malformed edge transport handling.
- **`B2` — `Premier-CDE` & `DecodeProfile`:** Canonical deterministic CBOR encoding/decoding, strict `DecodeProfile` (`WIRE_EXTERNAL` / `WIRE_SANDBOX` / `STORAGE_LOCAL`) enforcement (depth, byte, and streaming inflate caps), non-canonical smuggling, and Rust/TypeScript (`premier_cde` / `@premier/cde`) parser differentials.
- **`B3` — `Secret<T>`, `SecretRef` (Tag `40965`) & `SealedRef` (Tag `40964`):** Secret exfiltration through logs, errors, traces, checkpoints, or wire serialization; forgery, replay, or cross-tenant/cross-jurisdiction misuse of CBOR Tag `40964` (`SealedRef`) tokens; and secret-handling bypasses.
- **`B4` — Tiered Dynamic Worker / MCP Code Mode Sandbox & `PremierOutboundGuard`:** Sandbox/isolate escapes, capability escalation in `PREMIER_UNTRUSTED_EXECUTOR` / MCP Code Mode execution, DNS rebinding, redirect smuggling, or SSRF bypasses against `PremierOutboundGuard` (loopback, RFC 1918, link-local, CGNAT, and cloud metadata ranges).
- **`B5` — R2 Spillover, Encryption & GDPR Crypto-Shredding:** Envelope encryption flaws, nonce/key reuse, cross-tenant spillover object access, incomplete key destruction, or recovery of data after `<2s` GDPR Art. 17 crypto-shredding.
- **`B6` — `types.lock` & SQLite Repository Safety:** Lockfile tampering or schema-downgrade bypasses, SQL injection or parameter-binding flaws in generated SQLite DDL/queries, and repository isolation escapes.

## Out of Scope

The following are generally out of scope unless chained with an in-scope Premier vulnerability:

- Volumetric DoS or resource exhaustion requiring disproportionate attacker bandwidth without algorithmic amplification.
- Social engineering, phishing, physical attacks, or compromised maintainer/developer endpoints.
- Vulnerabilities exclusively in third-party dependencies or hosting providers that cannot be triggered through Premier's defaults or documented APIs.
- Bugs requiring an attacker to already hold administrative/host execution privileges or modify local build scripts.
- Scanner-only findings lacking a realistic exploit scenario (e.g., missing headers on static documentation pages).

## Safe Harbor

We support good-faith security research conducted in accordance with this policy. If you make a good-faith effort to:

- Test only against your own local instances or dedicated test deployments,
- Avoid accessing, modifying, or exfiltrating data belonging to others,
- Avoid degrading availability for other users, and
- Report findings promptly under our coordinated disclosure process,

then Premier maintainers will treat your research as authorized, will not pursue legal action or DMCA claims against you, and will work transparently with you to validate and resolve the issue.
