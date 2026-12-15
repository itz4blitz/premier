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

- **RPC ingress & manifest signing** (`packages/runtime/src/cloudflare.ts`, `packages/runtime/src/crypto.ts`): request signing and verification, replay protection, the rule that a cell rejects unsigned requests unless `dangerouslyAllowUnauthenticatedRpc` is set, and `ML-DSA-65` (NIST FIPS 204) manifest signing and verification.
- **The checkpoint codec** (`packages/cde`): decoding untrusted bytes under the `WIRE_EXTERNAL` and `WIRE_SANDBOX` profiles, including depth and size limits.
- **Secrets** (`Secret`, `SecretRef`, `SealedRef` in `packages/core` and `packages/runtime`): a secret value reaching a checkpoint, a stored step result, a stored error or a log; forging or replaying a `SealedRef` token.
- **The compiler** (`crates/`): input that makes it emit code that does something other than what the source says, or that crashes it.
- **The runtime** (`packages/runtime`): a caller who can sign requests for one cell affecting another, corrupting stored executions, or bypassing the AI budget.
- **The lock file check** (`crates/premier_lock`, `premier lock-verify`): accepting a tampered file.

Three known limits are documented and are not vulnerabilities on their own:

- A `SealedRef` token is signed, not encrypted. Anyone who holds the token can read its payload.
- An RPC signature names the cell, not the cell class or the environment. A request signed for one is accepted by any other that shares the key and the cell name. Give each cell class and each environment its own key.
- The compiler's determinism, secret and SQL checks are lints with stated limits (see the [security page](apps/docs/src/content/docs/docs/security.mdx)). Code that gets around a lint through a function call or another module is expected. A way around a rule that the page says is enforced is worth reporting.

## What is out of scope

- Features that exist only in the design documents under `docs/`: the sandbox for untrusted code, object-storage spillover and its encryption, key shredding, webhooks, uploads, authentication and access control. There is no code to attack. [`docs/specs/SECURITY_VERIFICATION_MATRIX.md`](docs/specs/SECURITY_VERIFICATION_MATRIX.md) is a design document, not a list of tests that run.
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
