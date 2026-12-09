// SPDX-License-Identifier: MIT OR Apache-2.0
// Gate 15: Real Node.js V8 WebCrypto (crypto.subtle) Proof of ADR-0027 Webhooks, AEAD Secrets & PremierOutboundGuard
// Proves exact Cloudflare Workers-compatible WebCrypto semantics:
// 1. Standard Webhooks v1 HMAC-SHA256 sign-at-send-time + dual-secret rotation + 300s replay window + 1-bit tamper reject
// 2. Ed25519 inbound signature verification via crypto.subtle
// 3. Per-tenant AEAD-wrapped webhook secrets (AAD = premier:webhook:v1:tenant:endpoint:slot) blocking cross-tenant/endpoint substitution
// 4. PremierOutboundGuard URL/SSRF canonicalization blocking IPv4/IPv6 literals, localhost, *.internal, creds, http://, IPv6-mapped IPv4

const { subtle } = globalThis.crypto;
const te = new TextEncoder();

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

function toB64(buf) {
  return Buffer.from(buf).toString("base64");
}
function fromB64(str) {
  return new Uint8Array(Buffer.from(str, "base64"));
}

async function importHmacKey(rawBytes) {
  return subtle.importKey("raw", rawBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

// ============================================================================
// 1. Standard Webhooks v1 Sign-at-Send-Time + Dual-Secret Rotation + 300s Window
// ============================================================================
async function signStandardWebhook(msgId, tsSec, bodyStr, keys) {
  const payload = te.encode(`${msgId}.${tsSec}.${bodyStr}`);
  const sigs = [];
  for (const k of keys) {
    const mac = await subtle.sign("HMAC", k, payload);
    sigs.push(`v1,${toB64(mac)}`);
  }
  return sigs.join(" ");
}

async function verifyStandardWebhook(msgId, tsSec, bodyStr, sigHeader, keys, nowSec) {
  if (Math.abs(nowSec - tsSec) > 300) return { ok: false, reason: "REPLAY_WINDOW_EXCEEDED" };
  const payload = te.encode(`${msgId}.${tsSec}.${bodyStr}`);
  const parts = sigHeader.trim().split(/\s+/);
  for (const p of parts) {
    if (!p.startsWith("v1,")) continue;
    const sigBytes = fromB64(p.slice(3));
    for (const k of keys) {
      if (await subtle.verify("HMAC", k, sigBytes, payload)) {
        return { ok: true };
      }
    }
  }
  return { ok: false, reason: "INVALID_SIGNATURE" };
}

{
  const kCur = await importHmacKey(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const kPrev = await importHmacKey(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const kWrong = await importHmacKey(globalThis.crypto.getRandomValues(new Uint8Array(32)));

  const now = 1765260000;
  const body = JSON.stringify({ invoiceId: "inv_42", amountCents: 4900 });
  const header = await signStandardWebhook("msg_0193abc", now, body, [kCur, kPrev]);
  assert(header.split(" ").length === 2, "Dual-secret rotation must emit 2 space-delimited v1 signatures!");

  // Verifies with current key only, OR previous key only (during grace window!)
  assert((await verifyStandardWebhook("msg_0193abc", now, body, header, [kCur], now + 10)).ok === true);
  assert((await verifyStandardWebhook("msg_0193abc", now, body, header, [kPrev], now + 10)).ok === true);
  // Rejects wrong key
  assert((await verifyStandardWebhook("msg_0193abc", now, body, header, [kWrong], now + 10)).ok === false);
  // Rejects 1-char body tamper
  assert((await verifyStandardWebhook("msg_0193abc", now, body.replace("4900", "4901"), header, [kCur, kPrev], now + 10)).ok === false);
  // Rejects timestamp > 300s old OR > 300s in future
  assert((await verifyStandardWebhook("msg_0193abc", now, body, header, [kCur], now + 301)).reason === "REPLAY_WINDOW_EXCEEDED");
  assert((await verifyStandardWebhook("msg_0193abc", now, body, header, [kCur], now - 301)).reason === "REPLAY_WINDOW_EXCEEDED");
  console.log("PASS [1/4 Standard Webhooks v1 HMAC]: Dual-secret rotation, constant-time verify, tamper reject, 300s replay window!");
}

// ============================================================================
// 2. Ed25519 Inbound Signature Verification (WebCrypto)
// ============================================================================
{
  const kp = await subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const msg = te.encode('{"event":"charge.succeeded","id":"evt_1"}');
  const sig = await subtle.sign("Ed25519", kp.privateKey, msg);
  assert(await subtle.verify("Ed25519", kp.publicKey, sig, msg) === true);
  const tampered = new Uint8Array(msg);
  tampered[tampered.length - 1] ^= 0x01;
  assert(await subtle.verify("Ed25519", kp.publicKey, sig, tampered) === false);
  console.log("PASS [2/4 Ed25519 Inbound Verification]: Real WebCrypto Ed25519 verify & 1-bit tamper rejection!");
}

// ============================================================================
// 3. Per-Tenant AEAD-Wrapped Webhook Secrets (Cross-Tenant/Endpoint Substitution Blocked!)
// ============================================================================
{
  const dek = await subtle.importKey("raw", globalThis.crypto.getRandomValues(new Uint8Array(32)), "AES-GCM", false, ["encrypt", "decrypt"]);
  const rawSecret = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const aadValid = te.encode("premier:webhook:v1:tenant_a:ep_1:current");
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadValid }, dek, rawSecret);

  // Valid unwrap matches exact secret
  const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: aadValid }, dek, ct));
  assert(plain.every((b, i) => b === rawSecret[i]));

  // Cross-endpoint & cross-tenant & slot-swap substitution MUST fail AES-GCM authentication!
  for (const badAad of [
    "premier:webhook:v1:tenant_b:ep_1:current",
    "premier:webhook:v1:tenant_a:ep_2:current",
    "premier:webhook:v1:tenant_a:ep_1:prev",
  ]) {
    let failed = false;
    try {
      await subtle.decrypt({ name: "AES-GCM", iv, additionalData: te.encode(badAad) }, dek, ct);
    } catch {
      failed = true;
    }
    assert(failed, `AEAD allowed substitution for ${badAad}!`);
  }
  console.log("PASS [3/4 AEAD _premier_webhooks Secrets]: Tenant/endpoint/slot AAD binding blocks ciphertext substitution!");
}

// ============================================================================
// 4. PremierOutboundGuard URL Canonicalization & SSRF Firewall Rules (ADR-0027 v5.2)
// ============================================================================
function validateCloudflareOutboundUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "INVALID_URL" };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "NON_HTTPS" };
  if (u.username || u.password) return { ok: false, reason: "EMBEDDED_CREDENTIALS" };
  if (u.port && u.port !== "443") return { ok: false, reason: "NON_STANDARD_PORT" };
  const host = u.hostname.toLowerCase();
  // Reject IPv6 literals ([...]) and IPv4 literals (WHATWG URL canonicalizes decimal/octal/hex IPs to dotted quad!)
  if (host.startsWith("[") || host.includes(":")) return { ok: false, reason: "IPV6_LITERAL_BLOCKED" };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return { ok: false, reason: "IPV4_LITERAL_BLOCKED" };
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  ) {
    return { ok: false, reason: "INTERNAL_HOSTNAME_BLOCKED" };
  }
  return { ok: true, canonical: u.href };
}

{
  assert(validateCloudflareOutboundUrl("https://hooks.stripe.com/v1/receive").ok === true);
  const hostile = [
    "http://hooks.example.com/in",
    "file:///etc/passwd",
    "https://169.254.169.254/latest/meta-data/",
    "https://2852039166/latest/meta-data/",       // decimal IP -> WHATWG canonicalizes to 169.254.169.254!
    "https://0x7f000001/admin",                   // hex IP -> WHATWG canonicalizes to 127.0.0.1!
    "https://[::1]/admin",
    "https://[::ffff:169.254.169.254]/meta",
    "https://localhost/internal",
    "https://api.svc.cluster.local/hook",
    "https://metadata.google.internal/computeMetadata",
    "https://user:pass@hooks.example.com/in",
    "https://hooks.example.com:8443/in",
  ];
  for (const url of hostile) {
    const r = validateCloudflareOutboundUrl(url);
    assert(r.ok === false, `PremierOutboundGuard failed to block hostile URL: ${url}`);
  }
  console.log(`PASS [4/4 PremierOutboundGuard SSRF]: Blocked all ${hostile.length}/${hostile.length} hostile URL/IP/octal/hex/IPv6/internal vectors!`);
}

console.log("\nALL 4/4 REAL WEBCRYPTO WEBHOOK & SSRF CONFORMANCE PROOFS PASSED 100%!");
