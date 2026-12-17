# Security Policy

Premier is early v0.1 software. The [release history](https://github.com/itz4blitz/premier/releases) and [published starter](https://www.npmjs.com/package/create-premier) identify available releases.

## Supported versions

We maintain `main` and publish fixes in new releases. Please report issues in published packages with the affected version and platform. Upgrade to the latest patch for fixes. We do not maintain separate backport branches for earlier releases.

## Reporting a vulnerability

Report vulnerabilities through **GitHub private vulnerability reporting**. This is the only reporting channel.

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**, or go straight to <https://github.com/itz4blitz/premier/security/advisories/new>.

Do not report vulnerabilities in public issues, discussions or pull requests.

It helps if the report includes:

- the package or crate and the commit you tested,
- steps to reproduce, or a failing test,
- what an attacker gains and what they need beforehand.

This is a small project. There is no committed response time. Reports are read and answered as soon as a maintainer can, and fixes are credited in the advisory unless you ask otherwise.

## What is in scope

Reports against code that exists in this repository:

- **RPC ingress & manifest signing** (`packages/runtime/src/cloudflare.ts`, `packages/runtime/src/host.ts`, `packages/runtime/src/node-host.ts`, `packages/runtime/src/crypto.ts`): request signing and verification, replay protection, the rule that a cell rejects unsigned requests unless `dangerouslyAllowUnauthenticatedRpc` is set, and `ML-DSA-65` (NIST FIPS 204) manifest signing and verification.
- **The checkpoint codec** (`packages/cde`): decoding untrusted bytes under the `WIRE_EXTERNAL` and `WIRE_SANDBOX` profiles, including depth and size limits.
- **Secrets** (`Secret`, `SecretRef`, `SealedRef` in `packages/core` and `packages/runtime`): a secret value reaching a checkpoint, a stored step result, a stored error or a log; forging or replaying a `SealedRef` token.
- **The compiler** (`crates/`): input that makes it emit code that does something other than what the source says, or that crashes it.
- **The runtime & cell isolation** (`packages/runtime`): a caller who can sign requests for one cell affecting another, corrupting stored executions, or bypassing the AI budget.
- **Worker & external stores** (`packages/runtime/src/worker.ts`, `packages/runtime/src/postgres.ts`, `packages/runtime/src/sqlite.ts`, `packages/runtime/src/cell-image.ts`, `packages/runtime/src/cell.ts`): lease fencing or stale-owner commits, bypassing the flush output gate before provider calls or returns, schema/identifier injection, or corrupt/tampered SQLite image handling.
- **Spillover, disaster recovery & key shredding** (`packages/runtime/src/spillover.ts`, `packages/runtime/src/dr.ts`, `packages/runtime/src/dr-purge.ts`, `packages/runtime/src/dr-recovery.ts`): encryption/AAD handling, blob reference-counting corruption, bypassing `RESTORED_PAUSED` quarantine or registry fencing, and key-shredding/erasure flaws in shipped DR code.
- **Webhooks, uploads & outbound guards** (`packages/runtime/src/webhooks.ts`, `packages/runtime/src/webhooks-inbound.ts`, `packages/runtime/src/webhooks-outbound.ts`, `packages/runtime/src/webhooks-shared.ts`, `packages/runtime/src/uploads.ts`, `packages/runtime/src/uploads-r2.ts`, `packages/runtime/src/security.ts`): signature or replay-window bypasses, SSRF/egress guard bypasses, MIME/size/grant bypasses on staged uploads.
- **Authentication & session cells** (`packages/runtime/src/auth.ts`, `packages/runtime/src/auth-cells.ts`, `packages/runtime/src/auth-tokens.ts`): token/session forgery, revocation bypasses, or privilege escalation in shipped auth helpers and control cells.
- **The lock file check** (`crates/premier_lock`, `premier lock-verify`): accepting a tampered file.

Three known limits are documented and are not vulnerabilities on their own:

- A `SealedRef` token is signed, not encrypted. Anyone who holds the token can read its payload.
- An RPC signature names the cell, not the cell class or the environment. A request signed for one is accepted by any other that shares the key and the cell name. Give each cell class and each environment its own key.
- The compiler's determinism, secret and SQL checks are lints with stated limits (see the [security page](apps/docs/src/content/docs/docs/security.mdx)). Code that gets around a lint through a function call or another module is expected. A way around a rule that the page says is enforced is worth reporting.

## What is out of scope

- Features that exist only in the design documents under `docs/` and have not been implemented in code (for example, the untrusted-code / MCP Code Mode sandbox executor `PREMIER_UNTRUSTED_EXECUTOR` and unshipped hosted `celld` control-plane services). [`docs/specs/SECURITY_VERIFICATION_MATRIX.md`](docs/specs/SECURITY_VERIFICATION_MATRIX.md) is a design document, not a list of tests that run.
- Denial of service that needs more traffic than the target can be expected to absorb, without amplification.
- Social engineering, physical attacks, or a compromised developer machine.
- Vulnerabilities in third-party dependencies or in Cloudflare that cannot be triggered through Premier.
- Findings that need the attacker to already control the host or the build.
- Scanner output with no exploit scenario, such as missing headers on the documentation site.

## Post-quantum cryptography

Premier avoids classical asymmetric signature schemes (RSA, ECDSA, and Ed25519), all of which are broken by Shor's algorithm on a cryptographically relevant quantum computer. Instead, Premier standardizes on two post-quantum-safe primitives backed by native WebCrypto in both `workerd` (`webcrypto_modern_algorithms` / BoringSSL) and Node 24+ (OpenSSL 3.5+):

- **Symmetric authentication & derivation (`HMAC-SHA256`, `HKDF-SHA256`, `AES-256-GCM`):** Used for RPC request signing, `SealedRef` tokens, and designed storage encryption. At 256-bit key/digest sizes, these retain 128-bit post-quantum security against Grover's algorithm.
- **Asymmetric signatures (`ML-DSA-65`, NIST FIPS 204):** Used for manifest signing (`generateSigningKeyPair`, `signManifest`, `verifyManifest`) and all planned asymmetric artifacts (bundle manifests, erasure certificates, and Premier-native webhooks), using algorithm-agile metadata (`alg: "ML-DSA-65"`, JWK `kty: "AKP"`).

## Good-faith research

If you test only against your own copies, do not access or change other people's data, do not degrade a service for others, and report what you find through the channel above, the maintainers will treat your research as authorized and will work with you on a fix.
