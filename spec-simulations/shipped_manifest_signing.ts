// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: signManifest / verifyManifest (packages/runtime/src/crypto.ts), the ML-DSA-65 (FIPS 204) bundle
// manifest that sim_key_hierarchy_and_bundle_manifest.ts models on raw WebCrypto. What ships is the signature over a
// manifest; a loader that refuses a bundle whose code hash differs is still the design's.
import assert from "node:assert/strict";
import { generateSigningKeyPair, sha256Hex, signManifest, verifyManifest, type SignedManifest } from "../packages/runtime/src/crypto.ts";

const code = new TextEncoder().encode("export default { fetch() { return new Response('ok'); } };");
const manifest = { abiVersion: 1, version: "v10", codeSha256: await sha256Hex(code) };
const keys = await generateSigningKeyPair();
const signed = await signManifest(manifest, { privateKey: keys.privateKey, kid: "deploy-1", domain: "bundle" });
const publicKeys = { "deploy-1": keys.publicJwk };

const rejects = async (s: SignedManifest, code: string, expectedDomain: string | undefined) =>
  assert.rejects(verifyManifest(s, { publicKeys, expectedDomain }), (err: { code?: string }) => err.code === code);

// 1. The signed manifest verifies, from a public JWK, and gives back what was signed.
assert.deepEqual(await verifyManifest(signed, { publicKeys, expectedDomain: "bundle" }), manifest);

// 2. One flipped bit in the payload or the signature, an unknown key id, or another domain: refused, and nothing decoded.
const flip = (b64u: string) => (b64u[5] === "A" ? `${b64u.slice(0, 5)}B${b64u.slice(6)}` : `${b64u.slice(0, 5)}A${b64u.slice(6)}`);
await rejects({ ...signed, payloadBytesB64u: flip(signed.payloadBytesB64u) }, "PREMIER_E_MANIFEST_TAMPERED", "bundle");
await rejects({ ...signed, sigB64u: flip(signed.sigB64u) }, "PREMIER_E_MANIFEST_TAMPERED", "bundle");
await rejects({ ...signed, kid: "toString" }, "PREMIER_E_MANIFEST_UNKNOWN_KID", "bundle");
await rejects(signed, "PREMIER_E_MANIFEST_DOMAIN", "other");
await rejects(signed, "PREMIER_E_MANIFEST_DOMAIN_MISMATCH", undefined);
console.log("PASS [manifest signing]: an ML-DSA-65 manifest verifies; a flipped bit, an unknown or inherited kid, or another domain is refused");

// 3. The code hash in the manifest is the hash of the code: a changed bundle no longer matches what was signed.
assert.equal(manifest.codeSha256, await sha256Hex(code));
assert.notEqual(manifest.codeSha256, await sha256Hex(code.map((b, i) => (i === 0 ? b ^ 1 : b))));
console.log("PASS [manifest code hash]: sha256Hex of the bundle is what the manifest pins");
console.log("ALL shipped manifest signing checks passed");
