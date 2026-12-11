// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the per-tenant HKDF key hierarchy, crypto-shredding and erasure
// certificate of ADR-0007/0013/0025, and the signed bundle manifest of ADR-0009, written out on WebCrypto.
// The functions below are the model and import nothing from packages/.
// Shipped vs design:
//   - The HKDF tenant key hierarchy, crypto-shredding and the erasure certificate are design only.
//   - ML-DSA-65 manifest signing ships as signManifest / verifyManifest in @premierdev/runtime/crypto, checked in
//     shipped_manifest_signing.ts. A loader that refuses a bundle whose code hash differs (part 2 here) is design.
import assert from "node:assert/strict";

const { subtle } = globalThis.crypto;
const te = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

const random = (n: number): Bytes => globalThis.crypto.getRandomValues(new Uint8Array(n));
const utf8 = (s: string): Bytes => new Uint8Array(te.encode(s));
const hex = (buf: ArrayBuffer): string => Buffer.from(buf).toString("hex");

function concatBytes(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((s, a) => s + a.length, 0));
  let off = 0;
  for (const a of parts) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function u32be(n: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

async function hkdfBits(ikm: Bytes, salt: Bytes, info: string): Promise<Bytes> {
  const baseKey = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(info) }, baseKey, 256));
}

async function deriveTenantDek(kMaster: Bytes, tenantSalt: Bytes, tenantId: string, jur: string, ver: number): Promise<Bytes> {
  const kTenantKek = await hkdfBits(kMaster, concatBytes(tenantSalt, utf8(tenantId)), `premier:v3:tenant-kek:${jur}`);
  return hkdfBits(kTenantKek, u32be(ver), `premier:v3:blob-dek:${tenantId}`);
}

async function deriveBlobKey(kDek: Bytes, blobId: string): Promise<CryptoKey> {
  const raw = await hkdfBits(kDek, utf8(blobId), "premier:v4:blob-subkey");
  return subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// 1. Key hierarchy, shredding by destroying the tenant salt, and an erasure certificate with no tenant id in it.
{
  const kMaster = random(32);
  const saltV1 = random(32);
  const blobId = "0193c9d0-7a10-7000-8000-000000000001";
  const aad = concatBytes(utf8(`eu|00112233445566778899aabbccddeeff|${blobId}|`), Uint8Array.of(0x01), u32be(1));
  const iv = random(12);
  const params = { name: "AES-GCM", iv, additionalData: aad };
  const kBlobV1 = await deriveBlobKey(await deriveTenantDek(kMaster, saltV1, "acme-eu", "eu", 1), blobId);
  const ct = await subtle.encrypt(params, kBlobV1, utf8("sensitive EU customer workflow frame"));

  // While the version 1 salt is kept, a version 1 blob still decrypts.
  assert.equal(Buffer.from(await subtle.decrypt(params, kBlobV1, ct)).toString("utf8"), "sensitive EU customer workflow frame");

  // With the salt destroyed, no other salt recovers the key.
  const kBlobWrong = await deriveBlobKey(await deriveTenantDek(kMaster, random(32), "acme-eu", "eu", 1), blobId);
  await assert.rejects(() => subtle.decrypt(params, kBlobWrong, ct));

  const signer = (await subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const certPayload = JSON.stringify({
    alg: "ML-DSA-65",
    cryptoShredDurationMs: 412,
    physicalPurge: { blobsDeleted: 500, dosPurged: 18, tier2VectorsDeleted: 1200 },
    schemaVersion: "premier.erasure.v1",
    tenantIdSha256: hex(await subtle.digest("SHA-256", utf8("acme-eu"))),
  });
  assert.equal(certPayload.includes("acme-eu"), false);
  const certSig = await subtle.sign({ name: "ML-DSA-65" }, signer.privateKey, utf8(certPayload));
  assert.equal(await subtle.verify({ name: "ML-DSA-65" }, signer.publicKey, certSig, utf8(certPayload)), true);
  console.log("PASS [1/2 key hierarchy]: a blob decrypts while its salt exists and not after; the ML-DSA-65 (FIPS 204) erasure certificate verifies and names no tenant");
}

// 2. A bundle is loaded only if its ML-DSA-65 (FIPS 204) manifest signature and its code hash both check out.
{
  const deployKey = (await subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const code = utf8("export default { fetch() { return new Response('ok'); } };");
  const manifest = utf8(JSON.stringify({ abiVersion: 1, alg: "ML-DSA-65", codeSha256: hex(await subtle.digest("SHA-256", code)), version: "v10" }));
  const signature = await subtle.sign({ name: "ML-DSA-65" }, deployKey.privateKey, manifest);

  async function bundleIsValid(manifestBytes: Bytes, codeBytes: Bytes): Promise<boolean> {
    if (!(await subtle.verify({ name: "ML-DSA-65" }, deployKey.publicKey, signature, manifestBytes))) return false;
    const parsed = JSON.parse(Buffer.from(manifestBytes).toString("utf8")) as { abiVersion: number; alg: string; codeSha256: string };
    return parsed.abiVersion === 1 && parsed.alg === "ML-DSA-65" && hex(await subtle.digest("SHA-256", codeBytes)) === parsed.codeSha256;
  }
  const flipBit = (bytes: Bytes, at: number): Bytes => bytes.map((b, i) => (i === at ? b ^ 1 : b));

  assert.equal(await bundleIsValid(manifest, code), true);
  assert.equal(await bundleIsValid(manifest, flipBit(code, 0)), false);
  assert.equal(await bundleIsValid(flipBit(manifest, manifest.length - 2), code), false);
  console.log("PASS [2/2 bundle manifest]: a valid ML-DSA-65 (FIPS 204) signed bundle passes; one flipped bit in the code or the manifest fails");
}

console.log("ALL passed (simulation of a design, no shipped code)");
