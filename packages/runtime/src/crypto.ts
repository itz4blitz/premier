// SPDX-License-Identifier: MIT OR Apache-2.0
// Real WebCrypto HMAC-SHA256 SealedRef (Tag 40964) & Signed HTTP Batch RPC with dual-kid rotation

import { SealedRef } from "../../core/src/index.ts";
import { type Tagged, decode as cdeDecode, encode as cdeEncode, tagOf } from "../../cde/src/index.ts";

const TE = new TextEncoder();

export interface SealedRefAad {
  tenantId: string;
  workflowId: string;
  executionId: string;
  stepSeq: number;
  purpose: string;
}

export interface KeyRing {
  /** Map of key ID (`kid`) -> raw HMAC secret bytes or UTF-8 secret string (supports dual-kid zero-downtime rotation). */
  keys: Record<string, string | Uint8Array>;
  activeKid: string;
}

function toBytes(secret: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof secret === "string") return TE.encode(secret) as Uint8Array<ArrayBuffer>;
  const out = new Uint8Array(new ArrayBuffer(secret.byteLength));
  out.set(secret);
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function importHmacKey(secret: string | Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    toBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function canonicalAadBytes(aad: SealedRefAad, expiresAtMs: number): Uint8Array {
  return cdeEncode([
    "premier:sealed-ref:v1",
    aad.tenantId,
    aad.workflowId,
    aad.executionId,
    aad.stepSeq,
    aad.purpose,
    expiresAtMs,
  ], "WIRE_EXTERNAL");
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(a.length + b.length));
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// A sealed body is the canonical wire map { v: 1, exp, kid, payload }: magic, flags 0, map(4), "v": 1, "exp": uint64, "kid": text.
// exp and kid therefore sit at fixed offsets, and verifySealedRef reads only those two before the HMAC is checked.
const BODY_HEAD = [0x50, 0x43, 0x01, 0x00, 0xa4, 0x61, 0x76, 0x01, 0x63, 0x65, 0x78, 0x70, 0x1b];
const KID_KEY = [0x63, 0x6b, 0x69, 0x64];
const KID_AT = BODY_HEAD.length + 8;

function readExpAndKid(body: Uint8Array): { exp: number; kid: string } | null {
  const has = (bytes: number[], off: number): boolean => bytes.every((b, i) => body[off + i] === b);
  if (body.length < KID_AT + 6 || !has(BODY_HEAD, 0) || !has(KID_KEY, KID_AT)) return null;
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const exp = dv.getUint32(BODY_HEAD.length) * 2 ** 32 + dv.getUint32(BODY_HEAD.length + 4);
  // kid is a text string of 1..255 UTF-8 bytes in its shortest CBOR form
  const h = body[KID_AT + 4], long = h === 0x78, len = long ? body[KID_AT + 5] : h - 0x60, start = KID_AT + (long ? 6 : 5);
  if ((long ? len < 24 : len < 1 || len > 23) || start + len > body.length) return null;
  return { exp, kid: new TextDecoder().decode(body.subarray(start, start + len)) };
}

/** Seal an application value into an authenticated `SealedRef<T>` (`Tag 40964`) bound to execution AAD. */
export async function sealRef<T>(
  payload: T,
  opts: { keyRing: KeyRing; aad: SealedRefAad; expiresAtMs: number },
): Promise<SealedRef<T>> {
  const kid = opts.keyRing.activeKid;
  const secret = Object.hasOwn(opts.keyRing.keys, kid) ? opts.keyRing.keys[kid] : undefined;
  const kidLen = TE.encode(kid).length;
  if (!secret || kidLen < 1 || kidLen > 255) throw new Error(`PREMIER_E_SEALED_REF_KID: missing or over-long active kid "${kid}"`);
  // An epoch-millisecond integer always takes the 8-byte form readExpAndKid expects.
  if (!Number.isSafeInteger(opts.expiresAtMs) || opts.expiresAtMs < 2 ** 32) {
    throw new Error("PREMIER_E_SEALED_REF_EXPIRY: expiresAtMs must be an integer epoch-millisecond timestamp");
  }
  const key = await importHmacKey(secret);
  const bodyBytes = cdeEncode({ v: 1, kid, exp: opts.expiresAtMs, payload }, "WIRE_EXTERNAL");
  const macInput = concatBytes(canonicalAadBytes(opts.aad, opts.expiresAtMs), bodyBytes);
  const sigBuf = await crypto.subtle.sign("HMAC", key, macInput);
  const sigBytes = new Uint8Array(sigBuf);
  return new SealedRef<T>(`${toBase64Url(bodyBytes)}.${toBase64Url(sigBytes)}`);
}

/** Verify a `SealedRef<T>` using constant-time `crypto.subtle.verify` against expected execution AAD & expiry. */
export async function verifySealedRef<T>(
  ref: SealedRef<T> | Tagged,
  opts: { keyRing: KeyRing; expectedAad: SealedRefAad; nowMs: number },
): Promise<T> {
  // A live SealedRef or one restored from a checkpoint; a plain { $tag: 40964 } object is not one.
  const t = tagOf(ref);
  const token = t?.[0] === 40964 ? (t[1] as { token?: unknown } | null)?.token : null;
  if (typeof token !== "string") throw new Error("PREMIER_E_SEALED_REF_INVALID: expected Tag 40964");
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) throw new Error("PREMIER_E_SEALED_REF_MALFORMED");

  let bodyBytes: Uint8Array<ArrayBuffer>;
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    bodyBytes = fromBase64Url(token.slice(0, dot));
    sigBytes = fromBase64Url(token.slice(dot + 1));
  } catch {
    throw new Error("PREMIER_E_SEALED_REF_MALFORMED");
  }
  const head = readExpAndKid(bodyBytes);
  if (!head) throw new Error("PREMIER_E_SEALED_REF_ENVELOPE");
  if (!Object.hasOwn(opts.keyRing.keys, head.kid)) throw new Error(`PREMIER_E_SEALED_REF_UNKNOWN_KID: ${head.kid}`);

  const key = await importHmacKey(opts.keyRing.keys[head.kid]);
  const macInput = concatBytes(canonicalAadBytes(opts.expectedAad, head.exp), bodyBytes);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, macInput);
  if (!valid) throw new Error("PREMIER_E_SEALED_REF_TAMPERED: signature or AAD mismatch");
  // Authentic from here on: only now is the expiry trusted and the body decoded.
  if (opts.nowMs > head.exp) throw new Error("PREMIER_E_SEALED_REF_EXPIRED");
  return (cdeDecode(bodyBytes, "WIRE_EXTERNAL") as { payload: T }).payload;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  buf.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Sign an HTTP Batch RPC request with canonical CBOR domain-separated HMAC-SHA256 + kid + cellId + timestamp + nonce. */
export async function signRpcRequest(opts: {
  method: string;
  pathname: string;
  body: Uint8Array | string;
  kid: string;
  secret: string | Uint8Array;
  tsMs: number;
  nonce: string;
  cellId?: string;
}): Promise<Record<string, string>> {
  const bodyBytes = typeof opts.body === "string" ? TE.encode(opts.body) : opts.body;
  const bodyHash = await sha256Hex(bodyBytes);
  const cellId = opts.cellId ?? "default";
  const canonical = cdeEncode([
    "premier-rpc-v1",
    opts.kid,
    opts.method.toUpperCase(),
    opts.pathname,
    cellId,
    opts.tsMs,
    opts.nonce,
    bodyHash,
  ], "WIRE_EXTERNAL");
  const key = await importHmacKey(opts.secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, toBytes(canonical));
  return {
    "x-premier-kid": opts.kid,
    "x-premier-cell": cellId,
    "x-premier-ts": String(opts.tsMs),
    "x-premier-nonce": opts.nonce,
    "x-premier-sig": toBase64Url(new Uint8Array(sigBuf)),
  };
}

/** Verify a signed HTTP Batch RPC request: ±60s window, cross-cell binding, dual-kid lookup, constant-time HMAC, and future-ts-safe nonce replay check. */
export async function verifyRpcRequest(opts: {
  headers: Headers | Record<string, string | undefined>;
  method: string;
  pathname: string;
  body: Uint8Array | string;
  keyRing: KeyRing;
  nowMs: number;
  cellId?: string;
  windowMs?: number;
  checkAndRecordNonce: (nonce: string, expiresAtMs: number) => boolean;
}): Promise<{ ok: true; kid: string } | { ok: false; code: string; message: string }> {
  const getH = (k: string): string | undefined =>
    opts.headers instanceof Headers ? (opts.headers.get(k) ?? undefined) : opts.headers[k] ?? opts.headers[k.toLowerCase()];

  const kid = getH("x-premier-kid");
  const tsRaw = getH("x-premier-ts");
  const nonce = getH("x-premier-nonce");
  const sig = getH("x-premier-sig");
  if (!kid || !tsRaw || !nonce || !sig) {
    return { ok: false, code: "PREMIER_E_RPC_AUTH_MISSING", message: "Missing required x-premier-* auth headers" };
  }
  const tsMs = Number(tsRaw);
  const windowMs = opts.windowMs ?? 60_000;
  if (!Number.isFinite(tsMs) || Math.abs(opts.nowMs - tsMs) > windowMs) {
    return { ok: false, code: "PREMIER_E_RPC_AUTH_EXPIRED", message: "RPC timestamp outside ±60s replay window" };
  }
  const secret = opts.keyRing.keys[kid];
  if (!secret) {
    return { ok: false, code: "PREMIER_E_RPC_AUTH_KID", message: `Unknown RPC signing kid: ${kid}` };
  }

  const expectedCellId = opts.cellId ?? getH("x-premier-cell") ?? "default";
  const bodyBytes = typeof opts.body === "string" ? TE.encode(opts.body) : opts.body;
  const bodyHash = await sha256Hex(bodyBytes);
  const canonical = cdeEncode([
    "premier-rpc-v1",
    kid,
    opts.method.toUpperCase(),
    opts.pathname,
    expectedCellId,
    tsMs,
    nonce,
    bodyHash,
  ], "WIRE_EXTERNAL");
  const key = await importHmacKey(secret);
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = fromBase64Url(sig);
  } catch {
    return { ok: false, code: "PREMIER_E_RPC_AUTH_SIG", message: "Malformed RPC signature encoding" };
  }
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, toBytes(canonical));
  if (!valid) {
    return { ok: false, code: "PREMIER_E_RPC_AUTH_SIG", message: "Invalid RPC HMAC signature (or cross-cell replay)" };
  }
  // Retain nonce until AFTER the signed timestamp itself expires (prevents future-ts 58s replay window!)
  const expiresAtMs = Math.max(opts.nowMs, tsMs) + windowMs + 5_000;
  const fresh = opts.checkAndRecordNonce(nonce, expiresAtMs);
  if (!fresh) {
    return { ok: false, code: "PREMIER_E_RPC_REPLAY", message: `Duplicate RPC nonce rejected: ${nonce}` };
  }
  return { ok: true, kid };
}
