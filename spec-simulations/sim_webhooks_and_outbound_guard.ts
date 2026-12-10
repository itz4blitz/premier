// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the webhook signing, wrapped webhook secrets and outbound URL guard
// of ADR-0027, written out on WebCrypto. The functions below are the model; nothing in packages/ implements them.
import assert from "node:assert/strict";

const { subtle } = globalThis.crypto;
type Bytes = Uint8Array<ArrayBuffer>;
const random = (n: number): Bytes => globalThis.crypto.getRandomValues(new Uint8Array(n));
const utf8 = (s: string): Bytes => new Uint8Array(new TextEncoder().encode(s));
const hmacKey = (raw: Bytes): Promise<CryptoKey> => subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

// 1. Standard Webhooks v1: one signature per active secret, checked inside a 300-second window.
async function signWebhook(msgId: string, tsSec: number, body: string, keys: CryptoKey[]): Promise<string> {
  const payload = utf8(`${msgId}.${tsSec}.${body}`);
  const sigs: string[] = [];
  for (const k of keys) sigs.push(`v1,${Buffer.from(await subtle.sign("HMAC", k, payload)).toString("base64")}`);
  return sigs.join(" ");
}

type Verdict = "ok" | "REPLAY_WINDOW_EXCEEDED" | "INVALID_SIGNATURE";
async function verifyWebhook(msgId: string, tsSec: number, body: string, header: string, keys: CryptoKey[], nowSec: number): Promise<Verdict> {
  if (Math.abs(nowSec - tsSec) > 300) return "REPLAY_WINDOW_EXCEEDED";
  const payload = utf8(`${msgId}.${tsSec}.${body}`);
  for (const part of header.trim().split(/\s+/)) {
    if (!part.startsWith("v1,")) continue;
    const sig: Bytes = new Uint8Array(Buffer.from(part.slice(3), "base64"));
    for (const k of keys) if (await subtle.verify("HMAC", k, sig, payload)) return "ok";
  }
  return "INVALID_SIGNATURE";
}

{
  const [current, previous, wrong] = [await hmacKey(random(32)), await hmacKey(random(32)), await hmacKey(random(32))];
  const now = 1765260000;
  const body = JSON.stringify({ invoiceId: "inv_42", amountCents: 4900 });
  const header = await signWebhook("msg_1", now, body, [current, previous]);
  assert.equal(header.split(" ").length, 2);
  assert.equal(await verifyWebhook("msg_1", now, body, header, [current], now + 10), "ok");
  assert.equal(await verifyWebhook("msg_1", now, body, header, [previous], now + 10), "ok");
  assert.equal(await verifyWebhook("msg_1", now, body, header, [wrong], now + 10), "INVALID_SIGNATURE");
  assert.equal(await verifyWebhook("msg_1", now, body.replace("4900", "4901"), header, [current, previous], now + 10), "INVALID_SIGNATURE");
  assert.equal(await verifyWebhook("msg_1", now, body, header, [current], now + 301), "REPLAY_WINDOW_EXCEEDED");
  assert.equal(await verifyWebhook("msg_1", now, body, header, [current], now - 301), "REPLAY_WINDOW_EXCEEDED");
  console.log("PASS [1/4 webhook signing]: either rotated secret verifies; a wrong key, an edited body and a timestamp 301 s off are refused");
}

// 2. ML-DSA-65 (NIST FIPS 204) post-quantum verification of an inbound webhook.
{
  const pair = (await subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const msg = utf8('{"event":"charge.succeeded","id":"evt_1"}');
  const sig = await subtle.sign({ name: "ML-DSA-65" }, pair.privateKey, msg);
  assert.equal(await subtle.verify({ name: "ML-DSA-65" }, pair.publicKey, sig, msg), true);
  assert.equal(await subtle.verify({ name: "ML-DSA-65" }, pair.publicKey, sig, msg.map((b, i) => (i === msg.length - 1 ? b ^ 1 : b))), false);
  console.log("PASS [2/4 ML-DSA-65 (FIPS 204) inbound]: a post-quantum signature verifies and one flipped bit does not");
}

// 3. A stored webhook secret is bound to its tenant, endpoint and slot.
{
  const dek = await subtle.importKey("raw", random(32), "AES-GCM", false, ["encrypt", "decrypt"]);
  const secret = random(32);
  const iv = random(12);
  const params = (aad: string) => ({ name: "AES-GCM", iv, additionalData: utf8(aad) });
  const ct = await subtle.encrypt(params("premier:webhook:v1:tenant_a:ep_1:current"), dek, secret);
  assert.deepEqual(new Uint8Array(await subtle.decrypt(params("premier:webhook:v1:tenant_a:ep_1:current"), dek, ct)), secret);
  for (const other of ["premier:webhook:v1:tenant_b:ep_1:current", "premier:webhook:v1:tenant_a:ep_2:current", "premier:webhook:v1:tenant_a:ep_1:prev"]) {
    await assert.rejects(() => subtle.decrypt(params(other), dek, ct), other);
  }
  console.log("PASS [3/4 wrapped secrets]: a ciphertext moved to another tenant, endpoint or slot does not decrypt");
}

// 4. Outbound URL guard: https on 443 to a public host name only.
function outboundUrlRefusal(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return "INVALID_URL";
  }
  if (u.protocol !== "https:") return "NON_HTTPS";
  if (u.username || u.password) return "EMBEDDED_CREDENTIALS";
  if (u.port && u.port !== "443") return "NON_STANDARD_PORT";
  const host = u.hostname.toLowerCase();
  // The URL parser has already turned decimal, octal and hex addresses into dotted quads.
  if (host.startsWith("[") || host.includes(":")) return "IPV6_LITERAL_BLOCKED";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "IPV4_LITERAL_BLOCKED";
  if (host === "localhost" || /\.(localhost|local|internal|localdomain)$/.test(host)) return "INTERNAL_HOSTNAME_BLOCKED";
  return null;
}

{
  assert.equal(outboundUrlRefusal("https://hooks.stripe.com/v1/receive"), null);
  const hostile = [
    "http://hooks.example.com/in",
    "file:///etc/passwd",
    "https://169.254.169.254/latest/meta-data/",
    "https://2852039166/latest/meta-data/",
    "https://0x7f000001/admin",
    "https://[::1]/admin",
    "https://[::ffff:169.254.169.254]/meta",
    "https://localhost/internal",
    "https://api.svc.cluster.local/hook",
    "https://metadata.google.internal/computeMetadata",
    "https://user:pass@hooks.example.com/in",
    "https://hooks.example.com:8443/in",
  ];
  for (const url of hostile) assert.notEqual(outboundUrlRefusal(url), null, url);
  console.log(`PASS [4/4 outbound URL guard]: ${hostile.length} hostile URLs refused, one public https URL allowed`);
}

console.log("ALL passed (simulation of a design, no shipped code)");
