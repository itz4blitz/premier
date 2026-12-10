// SPDX-License-Identifier: MIT OR Apache-2.0
// Native WebCrypto NIST FIPS 204 ML-DSA-65 post-quantum manifest signing & verification tests.

import test from "node:test";
import assert from "node:assert/strict";
import {
  generateSigningKeyPair,
  importSigningPrivateKey,
  importSigningPublicKey,
  signManifest,
  verifyManifest,
  type SignedManifest,
} from "../../../packages/runtime/src/index.ts";

test("PQ ML-DSA-65: signManifest & verifyManifest round-trip with CryptoKey and JWK", async () => {
  const kp = await generateSigningKeyPair();
  assert.equal(kp.alg, "ML-DSA-65");
  assert.equal(kp.publicJwk.alg, "ML-DSA-65");

  const payload = {
    workflow: "refund-agent",
    bundleHash: "sha256:abc123",
    replayPlanHash: "sha256:plan456",
    checkpoints: [0, 1, 2, 3],
    createdAtMs: 1796870000000,
  };

  const importedPriv = await importSigningPrivateKey(kp.privateJwk);
  const importedPub = await importSigningPublicKey(kp.publicJwk);

  const signed = await signManifest(payload, {
    privateKey: importedPriv,
    kid: "pq-2026-q4",
    domain: "premier:workflow-manifest:v1",
  });
  assert.equal(signed.v, 1);
  assert.equal(signed.alg, "ML-DSA-65");
  assert.equal(signed.kid, "pq-2026-q4");
  assert.equal(signed.domain, "premier:workflow-manifest:v1");

  // Verify using CryptoKey directly
  const verifiedFromKey = await verifyManifest<typeof payload>(signed, {
    publicKeys: { "pq-2026-q4": importedPub },
    expectedDomain: "premier:workflow-manifest:v1",
  });
  assert.deepEqual(verifiedFromKey, payload);

  // Verify using JWK directly
  const verifiedFromJwk = await verifyManifest<typeof payload>(signed, {
    publicKeys: { "pq-2026-q4": kp.publicJwk },
    expectedDomain: "premier:workflow-manifest:v1",
  });
  assert.deepEqual(verifiedFromJwk, payload);
});

test("PQ ML-DSA-65: rejects tampered payload/signature, wrong kid, prototype keys, wrong domain, unsupported alg, and verifies BEFORE cdeDecode", async () => {
  const kp = await generateSigningKeyPair("ML-DSA-65");
  const kp2 = await generateSigningKeyPair("ML-DSA-65");
  const signed = await signManifest(
    { name: "agent", version: 2 },
    { privateKey: kp.privateKey, kid: "k1", domain: "premier:bundle:v1" },
  );

  // Tampered payload byte
  const flippedPayload: SignedManifest = {
    ...signed,
    payloadBytesB64u: (signed.payloadBytesB64u[0] === "A" ? "B" : "A") + signed.payloadBytesB64u.slice(1),
  };
  await assert.rejects(
    () => verifyManifest(flippedPayload, { publicKeys: { k1: kp.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_TAMPERED",
  );

  // Tampered signature byte
  const flippedSig: SignedManifest = {
    ...signed,
    sigB64u: (signed.sigB64u[0] === "A" ? "B" : "A") + signed.sigB64u.slice(1),
  };
  await assert.rejects(
    () => verifyManifest(flippedSig, { publicKeys: { k1: kp.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_TAMPERED",
  );

  // Wrong key for kid
  await assert.rejects(
    () => verifyManifest(signed, { publicKeys: { k1: kp2.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_TAMPERED",
  );

  // Unknown kid and prototype-inherited kid names must be rejected via Object.hasOwn
  for (const badKid of ["unknown", "toString", "constructor", "__proto__", "valueOf"]) {
    await assert.rejects(
      () => verifyManifest({ ...signed, kid: badKid }, { publicKeys: { k1: kp.publicKey } }),
      (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_UNKNOWN_KID",
      badKid,
    );
  }

  // Outer domain mismatch
  await assert.rejects(
    () => verifyManifest({ ...signed, domain: "premier:other:v1" }, { publicKeys: { k1: kp.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_TAMPERED",
  );

  // Wrong expectedDomain
  await assert.rejects(
    () => verifyManifest(signed, { publicKeys: { k1: kp.publicKey }, expectedDomain: "premier:other:v1" }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_DOMAIN",
  );

  // Unsupported algorithm & wrong version
  await assert.rejects(
    () => verifyManifest({ ...signed, alg: "Ed25519" as never }, { publicKeys: { k1: kp.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_ALG",
  );
  await assert.rejects(
    () => verifyManifest({ ...signed, v: 2 as never }, { publicKeys: { k1: kp.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_VERSION",
  );

  // Signature MUST be verified BEFORE cdeDecode: invalid CDE bytes with invalid sig fail with TAMPERED, not CDE error
  const garbageCde: SignedManifest = {
    v: 1,
    alg: "ML-DSA-65",
    kid: "k1",
    payloadBytesB64u: "Zm9vYmFy", // "foobar" (not valid Premier-CDE magic)
    sigB64u: signed.sigB64u,
  };
  await assert.rejects(
    () => verifyManifest(garbageCde, { publicKeys: { k1: kp.publicKey } }),
    (e: unknown) => (e as { code?: string }).code === "PREMIER_E_MANIFEST_TAMPERED",
  );
});
