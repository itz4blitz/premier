// SPDX-License-Identifier: MIT OR Apache-2.0
// Encrypted PRMR...RMRP replay container, pre-buffer secret scrubbing, RFC 8785 JCS canonicalization,
// ReplayInterceptor (--live-fork with hard-deny-stub egress firewall), and replay diff (ADR-0020 §4).
// Pure Web APIs only so it runs identically in Cloudflare workerd and Node.

import { deflateRawStream, inflateRawBounded } from "@premierdev/cde";
import { Secret, sha256HexSync } from "@premierdev/core";
import type { KeyRing } from "./crypto.ts";

export const REPLAY_MAGIC = "PRMR";
export const REPLAY_FOOTER_MAGIC = "RMRP";
export const REPLAY_FORMAT_VERSION = 0x0001;
export const REPLAY_FLAG_DEFLATE = 0x0001;
export const MAX_REPLAY_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB hard cap (ADR-0020 §4.1)

const TE = /* @__PURE__ */ new TextEncoder();
const TD = /* @__PURE__ */ new TextDecoder("utf-8", { fatal: true });
const MAGIC_BYTES = new Uint8Array([0x50, 0x52, 0x4d, 0x52]); // "PRMR"
const FOOTER_BYTES = new Uint8Array([0x52, 0x4d, 0x52, 0x50]); // "RMRP"

const VOLATILE_ARG_KEYS = /* @__PURE__ */ new Set([
  "traceparent",
  "tracestate",
  "x-request-id",
  "requestid",
  "timestamp",
  "timestampms",
  "sentat",
  "nonce",
  "idempotencykey",
]);

const SENSITIVE_FIELD_KEYS = /* @__PURE__ */ new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "password",
  "passwd",
  "secret",
  "clientsecret",
  "apikey",
  "xapikey",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "token",
  "bearertoken",
  "sessiontoken",
  "privatekey",
]);

function isSensitiveKeyName(k: string): boolean {
  const norm = k.toLowerCase().replace(/[-_\s]/g, "");
  return SENSITIVE_FIELD_KEYS.has(norm);
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly re: RegExp }> = [
  { rule: "bearer", re: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi },
  { rule: "basic_auth", re: /\bBasic\s+[A-Za-z0-9+/]{4,}={0,2}/gi },
  { rule: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { rule: "api_key", re: /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g },
];

const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^@/\s]+)@/gi;

export type ReplayRecord =
  | { readonly type: "turn_start"; readonly step: number; readonly generation: number; readonly tsMs: number; readonly executionId: string }
  | { readonly type: "cap_call"; readonly step: number; readonly seq: number; readonly capability: string; readonly target: string; readonly argsHash: string; readonly scrubbedArgs: unknown; readonly host?: string }
  | { readonly type: "cap_result"; readonly step: number; readonly seq: number; readonly capability: string; readonly target: string; readonly ok: boolean; readonly result?: unknown; readonly error?: { readonly name: string; readonly message: string; readonly code?: string } }
  | { readonly type: "step_commit"; readonly step: number; readonly label: string; readonly status: "COMPLETED" | "FAILED"; readonly generation: number }
  | { readonly type: "event_rx"; readonly step: number; readonly eventName: string; readonly payload: unknown }
  | { readonly type: "llm_meta"; readonly step: number; readonly label: string; readonly model: string; readonly costNanos: string; readonly inputTokens?: number; readonly outputTokens?: number; readonly status: string }
  | { readonly type: "turn_end"; readonly step: number; readonly generation: number; readonly tsMs: number; readonly status: string };

export interface ReplayAad {
  readonly tenantId: string;
  readonly executionId: string;
  readonly bundleHash: string;
  readonly generation: number;
}

export interface ReplayContainerHeader {
  readonly formatVersion: number;
  readonly flags: number;
  readonly kid: string;
  readonly nonce: Uint8Array;
  readonly decompressedLen: number;
  readonly ciphertextLen: number;
  readonly aadHash: Uint8Array;
}

export class ReplayFormatError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "ReplayFormatError";
    this.code = code;
  }
}

export class ReplayDivergenceError extends Error {
  readonly code = "REPLAY_DIVERGENCE_BEFORE_FORK" as const;
  readonly exitCode = 42 as const;
  readonly step: number;
  readonly expected: { readonly capability: string; readonly target: string; readonly argsHash: string; readonly scrubbedArgs: unknown };
  readonly actual: { readonly capability: string; readonly target: string; readonly argsHash: string; readonly scrubbedArgs: unknown };
  readonly diff: string;
  readonly hint: string;
  constructor(
    step: number,
    expected: { readonly capability: string; readonly target: string; readonly argsHash: string; readonly scrubbedArgs: unknown },
    actual: { readonly capability: string; readonly target: string; readonly argsHash: string; readonly scrubbedArgs: unknown },
  ) {
    const diff = [
      `--- expected (tape step ${step})`,
      `+++ actual (fork prefix step ${step})`,
      `- capability=${expected.capability} target=${expected.target} argsHash=${expected.argsHash}`,
      `- args=${canonicalizeJcs(expected.scrubbedArgs)}`,
      `+ capability=${actual.capability} target=${actual.target} argsHash=${actual.argsHash}`,
      `+ args=${canonicalizeJcs(actual.scrubbedArgs)}`,
    ].join("\n");
    const hint = `Divergence occurred at step ${step} before the requested fork point; re-run with --at-step ${Math.max(0, step - 1)} to fork before this change.`;
    super(`REPLAY_DIVERGENCE_BEFORE_FORK at step ${step}: ${hint}\n${diff}`);
    this.name = "ReplayDivergenceError";
    this.step = step;
    this.expected = expected;
    this.actual = actual;
    this.diff = diff;
    this.hint = hint;
  }
}

export class ReplayEgressDeniedError extends Error {
  readonly code = "PREMIER_E_REPLAY_EGRESS_DENIED" as const;
  readonly capability: string;
  readonly host?: string;
  readonly optInFlag: string;
  constructor(capability: string, host?: string) {
    const optInFlag = host ? `--allow-live-host ${host}` : `--allow-live-cap ${capability}`;
    super(
      `ReplayEgressDeniedError: live ${capability} egress${host ? ` to "${host}"` : ""} is blocked by hard-deny-stub firewall; opt in explicitly with ${optInFlag}`,
    );
    this.name = "ReplayEgressDeniedError";
    this.capability = capability;
    this.host = host;
    this.optInFlag = optInFlag;
  }
}

function assertSafePathSegment(label: string, v: string): void {
  if (typeof v !== "string" || v.length === 0 || v.length > 256 || v.includes("/") || v.includes("\\") || v.includes("..") || v.includes("\0")) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_PATH", `Invalid replay ${label} segment "${String(v)}"`);
  }
}

/** Deterministic R2 object key for replay container segments (ADR-0020 §4.1). */
export function replayObjectKey(aad: ReplayAad): string {
  assertSafePathSegment("tenantId", aad.tenantId);
  assertSafePathSegment("executionId", aad.executionId);
  assertSafePathSegment("bundleHash", aad.bundleHash);
  if (!Number.isInteger(aad.generation) || aad.generation < 0) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_PATH", `Invalid replay generation ${String(aad.generation)}`);
  }
  const genSuffix = aad.generation >= 1 ? `.g${aad.generation}` : "";
  return `replays/v1/${aad.tenantId}/${aad.executionId}/${aad.bundleHash}${genSuffix}.ndjson.zst.enc`;
}

/** Deterministic R2 object key for encrypted `archiveTranscript` snapshots with path-traversal validation (ADR-0020 §2.2). */
export function transcriptObjectKey(tenantId: string, executionId: string, generation: number): string {
  assertSafePathSegment("tenantId", tenantId);
  assertSafePathSegment("executionId", executionId);
  if (!Number.isInteger(generation) || generation < 1) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_PATH", `Invalid transcript generation ${String(generation)}`);
  }
  return `replays/v1/${tenantId}/${executionId}/transcript.g${generation}.enc`;
}

function redactSentinel(rule: string, raw: string): string {
  return `[REDACTED:${rule}:${sha256HexSync(raw).slice(0, 8)}]`;
}

function toBase64Utf8(s: string): string {
  const bytes = TE.encode(s);
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function scrubString(input: string, extraSecrets?: ReadonlySet<string>): string {
  let out = input;
  if (extraSecrets && extraSecrets.size > 0) {
    const needles = Array.from(extraSecrets)
      .filter((s) => typeof s === "string" && s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (let i = 0; i < needles.length; i++) {
      const n = needles[i];
      const sentinel = redactSentinel("secret", n);
      if (out.includes(n)) out = out.split(n).join(sentinel);
      const urlEnc = encodeURIComponent(n);
      if (urlEnc !== n && out.includes(urlEnc)) out = out.split(urlEnc).join(sentinel);
      const b64 = toBase64Utf8(n);
      if (b64.length >= 6 && out.includes(b64)) out = out.split(b64).join(sentinel);
      const b64NoPad = b64.replace(/=+$/, "");
      if (b64NoPad !== b64 && b64NoPad.length >= 6 && out.includes(b64NoPad)) out = out.split(b64NoPad).join(sentinel);
    }
  }
  out = out.replace(URL_USERINFO_RE, (_m, scheme: string, creds: string) => `${scheme}${redactSentinel("url_userinfo", creds)}@`);
  for (let i = 0; i < SECRET_PATTERNS.length; i++) {
    const { rule, re } = SECRET_PATTERNS[i];
    out = out.replace(re, (match) => redactSentinel(rule, match));
  }
  return out;
}

/** Pre-buffer secret scrubber converting raw secrets/tokens into deterministic `[REDACTED:<rule>:<sha256_8>]` sentinels. */
export function scrubReplayValue(value: unknown, extraSecrets?: ReadonlySet<string>, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Secret) {
    const exposed = value.expose("replay-scrub-hash");
    const raw = typeof exposed === "string" ? exposed : new TextDecoder().decode(exposed);
    return redactSentinel("secret", raw);
  }
  if (typeof value === "string") return scrubString(value, extraSecrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (depth > 32) return "[REDACTED:max_depth:00000000]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (let i = 0; i < value.length; i++) out.push(scrubReplayValue(value[i], extraSecrets, seen, depth + 1));
        return out;
      }
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        const bytes =
          value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        let hex = "";
        for (let i = 0; i < Math.min(bytes.byteLength, 32); i++) hex += bytes[i].toString(16).padStart(2, "0");
        return { $bytes: bytes.byteLength, $sha256: sha256HexSync(hex + ":" + String(bytes.byteLength)).slice(0, 16) };
      }
      if (value instanceof Date) return value.toISOString();
      if (value instanceof URL) return scrubString(value.href, extraSecrets);
      if (typeof Headers !== "undefined" && value instanceof Headers) {
        const entries: Array<[string, unknown]> = [];
        value.forEach((v, k) => {
          const sk = scrubString(k, extraSecrets);
          entries.push([
            sk,
            isSensitiveKeyName(k) ? redactSentinel("sensitive_field", v) : scrubString(v, extraSecrets),
          ]);
        });
        entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        return { $type: "Headers", entries };
      }
      if (value instanceof Map) {
        const entries: Array<[unknown, unknown]> = [];
        for (const [mk, mv] of value.entries()) {
          const sk = scrubReplayValue(mk, extraSecrets, seen, depth + 1);
          const sv =
            typeof mk === "string" && isSensitiveKeyName(mk) && mv !== undefined && mv !== null
              ? redactSentinel("sensitive_field", typeof mv === "string" ? mv : canonicalizeJcs(mv))
              : scrubReplayValue(mv, extraSecrets, seen, depth + 1);
          entries.push([sk, sv]);
        }
        return { $type: "Map", entries };
      }
      if (value instanceof Set) {
        const values: unknown[] = [];
        for (const sv of value.values()) values.push(scrubReplayValue(sv, extraSecrets, seen, depth + 1));
        return { $type: "Set", values };
      }
      if (value instanceof Error) {
        const errOut: Record<string, unknown> = Object.create(null);
        errOut.$type = "Error";
        errOut.name = scrubString(value.name || "Error", extraSecrets);
        errOut.message = scrubString(value.message || "", extraSecrets);
        const code = (value as { code?: unknown }).code;
        if (code !== undefined) errOut.code = scrubReplayValue(code, extraSecrets, seen, depth + 1);
        const cause = (value as { cause?: unknown }).cause;
        if (cause !== undefined) errOut.cause = scrubReplayValue(cause, extraSecrets, seen, depth + 1);
        return errOut;
      }
      const out: Record<string, unknown> = Object.create(null);
      const keys = Object.keys(value as Record<string, unknown>);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = (value as Record<string, unknown>)[k];
        const sk = scrubString(k, extraSecrets);
        if (isSensitiveKeyName(k) && v !== undefined && v !== null) {
          out[sk] = redactSentinel("sensitive_field", typeof v === "string" ? v : canonicalizeJcs(v));
        } else {
          out[sk] = scrubReplayValue(v, extraSecrets, seen, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

/** Strip volatile request/tracing fields prior to replay prefix matching. */
export function stripVolatileFields(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth > 32 || seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) out.push(stripVolatileFields(value[i], seen, depth + 1));
      return out;
    }
    const out: Record<string, unknown> = Object.create(null);
    const keys = Object.keys(value as Record<string, unknown>);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (VOLATILE_ARG_KEYS.has(k.toLowerCase().replace(/[-_\s]/g, ""))) continue;
      out[k] = stripVolatileFields((value as Record<string, unknown>)[k], seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** RFC 8785 JCS (JSON Canonicalization Scheme): deterministic UTF-16 code-unit key sort and standard JSON literals. */
export function canonicalizeJcs(value: unknown, seen = new WeakSet<object>(), depth = 0): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "string") return JSON.stringify(value);
  if (depth > 64) return '"[MaxDepth]"';
  if (typeof value === "object") {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const parts: string[] = [];
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          parts.push(item === undefined ? "null" : canonicalizeJcs(item, seen, depth + 1));
        }
        return `[${parts.join(",")}]`;
      }
      if (value instanceof Date) return JSON.stringify(value.toISOString());
      const obj = value as Record<string, unknown>;
      // RFC 8785 §3.2.3: sort property names by UTF-16 code units (standard JS `<` / `>` order).
      const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = obj[k];
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        parts.push(`${JSON.stringify(k)}:${canonicalizeJcs(v, seen, depth + 1)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }
  return "null";
}

/** Deterministic SHA-256 args fingerprint for `--live-fork` prefix matching (ADR-0020 §4.2). */
export function canonicalArgsHash(args: unknown, extraSecrets?: ReadonlySet<string>): { hash: string; scrubbed: unknown } {
  const scrubbed = scrubReplayValue(args, extraSecrets);
  const stable = stripVolatileFields(scrubbed);
  return { hash: sha256HexSync(canonicalizeJcs(stable)), scrubbed };
}

function toKeyBytes(secret: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof secret === "string") return TE.encode(secret) as Uint8Array<ArrayBuffer>;
  const out = new Uint8Array(new ArrayBuffer(secret.byteLength));
  out.set(secret);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function computeAadHash(aad: ReplayAad): Promise<Uint8Array<ArrayBuffer>> {
  const aadCanonical = TE.encode(
    canonicalizeJcs({
      v: 1,
      tenantId: aad.tenantId,
      executionId: aad.executionId,
      bundleHash: aad.bundleHash,
      generation: aad.generation,
    }),
  );
  const digest = await crypto.subtle.digest("SHA-256", aadCanonical);
  return new Uint8Array(digest);
}

async function deriveReplayKeys(
  masterSecret: string | Uint8Array,
  kid: string,
  aadHash: Uint8Array<ArrayBuffer>,
): Promise<{ encKey: CryptoKey; macKey: CryptoKey }> {
  const ikm = await crypto.subtle.importKey("raw", toKeyBytes(masterSecret), "HKDF", false, ["deriveBits"]);
  const encBits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: aadHash, info: TE.encode(`premier:replay:v1:enc:${kid}`) },
    ikm,
    256,
  );
  const macBits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: aadHash, info: TE.encode(`premier:replay:v1:mac:${kid}`) },
    ikm,
    256,
  );
  const encKey = await crypto.subtle.importKey("raw", encBits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const macKey = await crypto.subtle.importKey("raw", macBits, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return { encKey, macKey };
}

/**
 * Encode canonical NDJSON replay records into the encrypted `PRMR...RMRP` binary container (ADR-0020 §4.1).
 * Pre-scrubs all records before buffering, compresses with deflate-raw, encrypts with HKDF-derived AES-256-GCM(AAD),
 * and appends a separate HKDF-derived HMAC-SHA256 footer + `RMRP` trailer.
 */
export async function encodeReplayContainer(
  records: readonly ReplayRecord[],
  opts: {
    keyRing: KeyRing;
    aad: ReplayAad;
    extraSecrets?: ReadonlySet<string>;
    compress?: boolean;
    nonce?: Uint8Array;
  },
): Promise<Uint8Array> {
  const kid = opts.keyRing.activeKid;
  const masterSecret = Object.hasOwn(opts.keyRing.keys, kid) ? opts.keyRing.keys[kid] : undefined;
  const kidBytes = TE.encode(kid);
  if (!masterSecret || (typeof masterSecret === "string" ? masterSecret.length : masterSecret.byteLength) === 0 || kidBytes.byteLength < 1 || kidBytes.byteLength > 255) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_KEY", `Invalid or missing active replay key "${kid}"`);
  }

  // Scrub every record before buffering into canonical JCS NDJSON.
  const lines: string[] = [];
  for (let i = 0; i < records.length; i++) {
    lines.push(canonicalizeJcs(scrubReplayValue(records[i], opts.extraSecrets)));
  }
  const ndjsonBytes = TE.encode(lines.length > 0 ? lines.join("\n") + "\n" : "");
  if (ndjsonBytes.byteLength > MAX_REPLAY_DECOMPRESSED_BYTES) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_TOO_LARGE", `Replay NDJSON size ${ndjsonBytes.byteLength} exceeds 64 MiB cap`);
  }

  const shouldCompress = opts.compress !== false;
  const payloadBytes = shouldCompress ? await deflateRawStream(ndjsonBytes) : ndjsonBytes;
  const flags = shouldCompress ? REPLAY_FLAG_DEFLATE : 0;

  const nonce = new Uint8Array(new ArrayBuffer(12));
  if (opts.nonce) {
    if (opts.nonce.byteLength !== 12) throw new ReplayFormatError("PREMIER_E_REPLAY_NONCE", "Replay nonce must be 12 bytes");
    nonce.set(opts.nonce);
  } else {
    crypto.getRandomValues(nonce);
  }

  const aadHash = await computeAadHash(opts.aad);
  const { encKey, macKey } = await deriveReplayKeys(masterSecret, kid, aadHash);

  // Header layout: magic(4) + version(2) + flags(2) + kid_len(2) + kid(N) + nonce(12) + decompressed_len(4) + ciphertext_len(8) + aad_hash(32)
  const headerLen = 4 + 2 + 2 + 2 + kidBytes.byteLength + 12 + 4 + 8 + 32;
  const header = new Uint8Array(new ArrayBuffer(headerLen));
  const dv = new DataView(header.buffer);
  let off = 0;
  header.set(MAGIC_BYTES, off); off += 4;
  dv.setUint16(off, REPLAY_FORMAT_VERSION, false); off += 2;
  dv.setUint16(off, flags, false); off += 2;
  dv.setUint16(off, kidBytes.byteLength, false); off += 2;
  header.set(kidBytes, off); off += kidBytes.byteLength;
  header.set(nonce, off); off += 12;
  dv.setUint32(off, ndjsonBytes.byteLength, false); off += 4;
  // ciphertext_len written after AES-GCM encrypt (for GCM, ciphertext_len === payloadBytes.byteLength)
  const ctLen = payloadBytes.byteLength;
  dv.setUint32(off, Math.floor(ctLen / 0x100000000), false); off += 4;
  dv.setUint32(off, ctLen >>> 0, false); off += 4;
  header.set(aadHash, off); off += 32;

  const plainCopy = new Uint8Array(new ArrayBuffer(payloadBytes.byteLength));
  plainCopy.set(payloadBytes);
  const sealedBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: header, tagLength: 128 },
    encKey,
    plainCopy,
  );
  const sealed = new Uint8Array(sealedBuf);
  if (sealed.byteLength !== ctLen + 16) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_ENCRYPT", "Unexpected AES-GCM output length");
  }

  // Compute HMAC-SHA256 footer over header || ciphertext || gcm_tag
  const macInput = new Uint8Array(new ArrayBuffer(headerLen + sealed.byteLength));
  macInput.set(header, 0);
  macInput.set(sealed, headerLen);
  const macBuf = await crypto.subtle.sign("HMAC", macKey, macInput);
  const macBytes = new Uint8Array(macBuf);

  // Assemble full container: header || ciphertext || gcm_tag(16) || hmac_footer(32) || footer_magic(4)
  const out = new Uint8Array(new ArrayBuffer(macInput.byteLength + 32 + 4));
  out.set(macInput, 0);
  out.set(macBytes, macInput.byteLength);
  out.set(FOOTER_BYTES, macInput.byteLength + 32);
  return out;
}

/**
 * Verify-before-decompress decoder for `PRMR...RMRP` replay containers (ADR-0020 §4.1).
 * Strictly checks magic, footer magic, version, flags, `decompressed_len <= 64 MiB`, `aad_hash`,
 * constant-time `hmac_footer`, AES-256-GCM(AAD), and bounded inflate before parsing NDJSON.
 */
export async function decodeReplayContainer(
  bytes: Uint8Array,
  opts: { keyRing: KeyRing; aad: ReplayAad },
): Promise<{ header: ReplayContainerHeader; records: ReplayRecord[] }> {
  const minFixed = 4 + 2 + 2 + 2 + 1 + 12 + 4 + 8 + 32 + 16 + 32 + 4;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < minFixed) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_TRUNCATED", "Replay container is shorter than minimum header+footer length");
  }
  if (!constantTimeEqual(bytes.subarray(0, 4), MAGIC_BYTES)) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_MAGIC", "Invalid replay container magic (expected PRMR)");
  }
  if (!constantTimeEqual(bytes.subarray(bytes.byteLength - 4), FOOTER_BYTES)) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_FOOTER", "Invalid replay container footer magic (expected RMRP)");
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 4;
  const formatVersion = dv.getUint16(off, false); off += 2;
  if (formatVersion !== REPLAY_FORMAT_VERSION) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_VERSION", `Unsupported replay format version ${formatVersion}`);
  }
  const flags = dv.getUint16(off, false); off += 2;
  if ((flags & ~REPLAY_FLAG_DEFLATE) !== 0) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_FLAGS", `Unsupported replay flags 0x${flags.toString(16)}`);
  }
  const kidLen = dv.getUint16(off, false); off += 2;
  if (kidLen < 1 || kidLen > 255 || off + kidLen + 12 + 4 + 8 + 32 + 16 + 32 + 4 > bytes.byteLength) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HEADER", `Invalid kid_len ${kidLen}`);
  }
  let kid: string;
  try {
    kid = TD.decode(bytes.subarray(off, off + kidLen));
  } catch (err) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HEADER", `Invalid UTF-8 in replay kid: ${err instanceof Error ? err.message : String(err)}`);
  }
  off += kidLen;
  const nonce = new Uint8Array(new ArrayBuffer(12));
  nonce.set(bytes.subarray(off, off + 12)); off += 12;
  const decompressedLen = dv.getUint32(off, false); off += 4;
  if (decompressedLen > MAX_REPLAY_DECOMPRESSED_BYTES) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_TOO_LARGE", `Replay decompressed_len ${decompressedLen} exceeds 64 MiB limit`);
  }
  const ctHi = dv.getUint32(off, false); off += 4;
  const ctLo = dv.getUint32(off, false); off += 4;
  const ciphertextLen = ctHi * 0x100000000 + ctLo;
  if (!Number.isSafeInteger(ciphertextLen) || ciphertextLen < 0) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_LENGTH", "Invalid ciphertext_len");
  }
  const aadHash = new Uint8Array(new ArrayBuffer(32));
  aadHash.set(bytes.subarray(off, off + 32)); off += 32;

  const headerEnd = off;
  const expectedTotal = headerEnd + ciphertextLen + 16 + 32 + 4;
  if (bytes.byteLength !== expectedTotal) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_LENGTH", `Container byteLength ${bytes.byteLength} does not match header ciphertext_len (${expectedTotal})`);
  }

  // Verify AAD binding BEFORE key lookup/decrypt.
  const expectedAadHash = await computeAadHash(opts.aad);
  if (!constantTimeEqual(aadHash, expectedAadHash)) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_AAD_MISMATCH", "Replay container AAD hash does not match tenant/execution/bundle/generation");
  }

  const masterSecret = Object.hasOwn(opts.keyRing.keys, kid) ? opts.keyRing.keys[kid] : undefined;
  if (!masterSecret || (typeof masterSecret === "string" ? masterSecret.length : masterSecret.byteLength) === 0) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_UNKNOWN_KID", `Unknown replay key id "${kid}"`);
  }
  const { encKey, macKey } = await deriveReplayKeys(masterSecret, kid, aadHash);

  // Verify HMAC-SHA256 footer BEFORE AES-GCM decrypt or decompression!
  const macRegionEnd = headerEnd + ciphertextLen + 16;
  const macInput = new Uint8Array(new ArrayBuffer(macRegionEnd));
  macInput.set(bytes.subarray(0, macRegionEnd));
  const storedMac = bytes.subarray(macRegionEnd, macRegionEnd + 32);
  const expectedMac = new Uint8Array(await crypto.subtle.sign("HMAC", macKey, macInput));
  if (!constantTimeEqual(storedMac, expectedMac)) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HMAC", "Replay container HMAC-SHA256 footer verification failed");
  }

  // Decrypt AES-256-GCM(AAD = header)
  const headerBuf = new Uint8Array(new ArrayBuffer(headerEnd));
  headerBuf.set(bytes.subarray(0, headerEnd));
  const sealedBuf = new Uint8Array(new ArrayBuffer(ciphertextLen + 16));
  sealedBuf.set(bytes.subarray(headerEnd, macRegionEnd));
  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: headerBuf, tagLength: 128 },
      encKey,
      sealedBuf,
    );
  } catch {
    throw new ReplayFormatError("PREMIER_E_REPLAY_DECRYPT", "Replay container AES-256-GCM authentication failed");
  }

  const plainBytes = new Uint8Array(plainBuf);
  let ndjsonBytes: Uint8Array;
  try {
    ndjsonBytes =
      (flags & REPLAY_FLAG_DEFLATE) !== 0
        ? await inflateRawBounded(plainBytes, decompressedLen)
        : plainBytes;
  } catch (err) {
    throw new ReplayFormatError(
      "PREMIER_E_REPLAY_DECOMPRESS",
      `Replay decompression failed or exceeded bound: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (ndjsonBytes.byteLength !== decompressedLen) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_DECOMPRESS_LEN", `Decompressed length ${ndjsonBytes.byteLength} !== header decompressed_len ${decompressedLen}`);
  }

  let text: string;
  try {
    text = TD.decode(ndjsonBytes);
  } catch (err) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_UTF8", `Invalid UTF-8 in replay NDJSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const records: ReplayRecord[] = [];
  if (text.length > 0) {
    const rawLines = text.split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (line.length === 0) continue;
      try {
        records.push(JSON.parse(line) as ReplayRecord);
      } catch (err) {
        throw new ReplayFormatError("PREMIER_E_REPLAY_JSON", `Corrupt NDJSON record at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    header: { formatVersion, flags, kid, nonce, decompressedLen, ciphertextLen, aadHash },
    records,
  };
}

/** Live pre-scrubbing recorder attached to runtime / MCP / Code Mode executions. */
export class ReplayRecorder {
  #records: ReplayRecord[] = [];
  #seq = 0;
  readonly #extraSecrets?: ReadonlySet<string>;

  constructor(extraSecrets?: ReadonlySet<string>) {
    this.#extraSecrets = extraSecrets;
  }

  record(rec: ReplayRecord, extraSecrets?: ReadonlySet<string>): void {
    const merged = extraSecrets ?? this.#extraSecrets;
    this.#records.push(scrubReplayValue(rec, merged) as ReplayRecord);
  }

  recordCapCall(
    step: number,
    capability: string,
    target: string,
    args: unknown,
    host?: string,
    extraSecrets?: ReadonlySet<string>,
  ): number {
    const seq = ++this.#seq;
    const { hash, scrubbed } = canonicalArgsHash(args, extraSecrets ?? this.#extraSecrets);
    this.#records.push({
      type: "cap_call",
      step,
      seq,
      capability,
      target,
      argsHash: hash,
      scrubbedArgs: scrubbed,
      ...(host ? { host } : {}),
    });
    return seq;
  }

  recordCapResult(
    step: number,
    seq: number,
    capability: string,
    target: string,
    outcome: { ok: true; result: unknown } | { ok: false; error: { name: string; message: string; code?: string } },
    extraSecrets?: ReadonlySet<string>,
  ): void {
    const secrets = extraSecrets ?? this.#extraSecrets;
    this.#records.push(
      outcome.ok
        ? { type: "cap_result", step, seq, capability, target, ok: true, result: scrubReplayValue(outcome.result, secrets) }
        : { type: "cap_result", step, seq, capability, target, ok: false, error: scrubReplayValue(outcome.error, secrets) as { name: string; message: string; code?: string } },
    );
  }

  snapshot(): readonly ReplayRecord[] {
    return this.#records.slice();
  }

  flushAndReset(): ReplayRecord[] {
    const out = this.#records;
    this.#records = [];
    this.#seq = 0;
    return out;
  }
}

export interface CapabilityCallRequest {
  readonly step: number;
  readonly capability: "http" | "llm" | "mcp" | "webhook" | "email" | "prod-do" | "container" | "step" | "repo" | string;
  readonly target: string;
  readonly args: unknown;
  /** Target hostname when making outbound network/HTTP/LLM/webhook calls (used by egress firewall). */
  readonly host?: string;
}

export interface CapabilityInterceptor {
  intercept<T>(req: CapabilityCallRequest, liveExecute: () => Promise<T> | T): Promise<T>;
}

/** Pure in-process local workflow step capability is the only non-egress capability; everything else defaults to hard-deny. */
const NON_EGRESS_CAPS = /* @__PURE__ */ new Set(["step"]);
const HOST_REQUIRED_CAPS = /* @__PURE__ */ new Set(["http", "webhook"]);

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "*" || trimmed.includes("*")) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_WILDCARD_HOST", `Wildcard host "${raw}" is forbidden in --allow-live-host`);
  }
  if (!trimmed || /[/@?\\#\s\0]/.test(trimmed)) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HOST", `Invalid hostname "${raw}"`);
  }
  // Parse via WHATWG URL to normalize IPv6 brackets, reject ports/userinfo/paths/queries/fragments, and strip trailing DNS dot.
  let parsed: URL;
  try {
    const hostInput = trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
    parsed = new URL(`https://${hostInput}/`);
  } catch {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HOST", `Invalid hostname "${raw}"`);
  }
  if (
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HOST", `Hostname "${raw}" must not include port, path, query, fragment, or credentials`);
  }
  let hostname = parsed.hostname.toLowerCase();
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  if (!hostname) {
    throw new ReplayFormatError("PREMIER_E_REPLAY_HOST", `Invalid hostname "${raw}"`);
  }
  return hostname;
}

const INVALID_HOST_SENTINEL = "\0invalid-host";

function parseExplicitHost(rawHost: string): string {
  // Reject ANY raw C0 control chars (including `\r`, `\n`, `\t`, `\0`) or `\x7f` BEFORE `.trim()`!
  if (/[\x00-\x1f\x7f]/.test(rawHost)) {
    return INVALID_HOST_SENTINEL;
  }
  const raw = rawHost.trim();
  // Never accept userinfo (`@`), paths (`/`), query (`?`), fragment (`#`), backslash (`\`), or whitespace in `req.host`.
  if (!raw || /[/@?\\#\s]/.test(raw)) {
    return INVALID_HOST_SENTINEL;
  }
  try {
    return normalizeHost(raw);
  } catch {
    // Allow explicit `hostname:port` or `[ipv6]:port` (strictly no `@`, `/`, `?`, `#`, `\`, or credentials), stripping only the port.
    try {
      const u = new URL(`https://${raw}/`);
      if (
        u.username !== "" ||
        u.password !== "" ||
        u.pathname !== "/" ||
        u.search !== "" ||
        u.hash !== ""
      ) {
        return INVALID_HOST_SENTINEL;
      }
      let h = u.hostname.toLowerCase();
      if (h.endsWith(".")) h = h.slice(0, -1);
      return h || INVALID_HOST_SENTINEL;
    } catch {
      return INVALID_HOST_SENTINEL;
    }
  }
}

function parseTargetUrlHost(target: string): string | undefined {
  // Fail closed on ANY raw C0 control chars (`\x00-\x1f`, including `\t`/`\n`/`\r` which WHATWG URL strips!) or `\x7f`.
  if (/[\x00-\x1f\x7f]/.test(target)) {
    return INVALID_HOST_SENTINEL;
  }
  const targetTrim = target.trim();
  // Match protocol-relative & backslash authority prefixes (`//`, `\\`, `/\`, `\/`), any `scheme://...`,
  // OR any WHATWG special scheme even without `//` (`http:`, `https:`, `ws:`, `wss:`, `ftp:`, `file:`).
  // Plain colon-delimited identifiers like `openai:gpt-4o` are NOT treated as URLs!
  const isAuthorityRelative = /^[/\\]{2}/.test(targetTrim);
  const isAuthoritySchemeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(targetTrim);
  const isSpecialSchemeUrl = /^(?:https?|wss?|ftp|file):/i.test(targetTrim);
  if (!isAuthorityRelative && !isAuthoritySchemeUrl && !isSpecialSchemeUrl) return undefined;
  try {
    const parsed = new URL(isAuthorityRelative ? `https:${targetTrim}` : targetTrim);
    let h = parsed.hostname.toLowerCase();
    if (h.endsWith(".")) h = h.slice(0, -1);
    return h || INVALID_HOST_SENTINEL;
  } catch {
    return INVALID_HOST_SENTINEL;
  }
}

function extractHost(req: CapabilityCallRequest): string | undefined {
  const hostFromHost = req.host !== undefined && req.host !== "" ? parseExplicitHost(req.host) : undefined;
  const hostFromTarget = parseTargetUrlHost(req.target);
  if (hostFromHost !== undefined && hostFromTarget !== undefined) {
    // When both `req.host` and a URL-shaped `req.target` are supplied, BOTH must be valid and MUST agree!
    if (hostFromHost === INVALID_HOST_SENTINEL || hostFromTarget === INVALID_HOST_SENTINEL || hostFromHost !== hostFromTarget) {
      return INVALID_HOST_SENTINEL;
    }
    return hostFromHost;
  }
  return hostFromHost ?? hostFromTarget;
}

export interface ReplayInterceptorOptions {
  /** Recorded tape from original production run. */
  readonly tape: readonly ReplayRecord[];
  /** Step number `N` at which to flip from deterministic prefix replay (`step <= N`) to `LIVE_FORK` (`step >= N + 1`). */
  readonly atStep: number;
  /** Exact allowlisted hostnames for live egress after fork (`*` rejected!). */
  readonly allowLiveHosts?: readonly string[];
  /** Explicit capability allowlist (`"llm" | "container" | "http" | ...`) for live egress after fork. */
  readonly allowLiveCaps?: readonly string[];
  /** Optional mock overrides (`target -> result` or function) applied after fork without hitting network. */
  readonly mockOverrides?: Readonly<Record<string, unknown | ((args: unknown) => unknown | Promise<unknown>)>>;
  /** Optional interactive prompt callback for `ctx.waitEvent` HITL approvals during live fork. */
  readonly onWaitEventPrompt?: (eventName: string, label: string) => Promise<unknown>;
  /** Extra secrets to scrub before recording fork tape. */
  readonly extraSecrets?: ReadonlySet<string>;
}

/**
 * `ReplayInterceptor` powering `premier replay --live-fork --at-step N` (ADR-0020 §4.2):
 * - Prefix (`step <= N`): verifies exact `(capability, target, canonicalArgsHash)` match against the recorded tape,
 *   halting immediately with `ReplayDivergenceError` (exit code 42) on any mismatch, and returns the recorded result.
 * - Fork (`step >= N + 1`): executes live under a strict `hard-deny-stub` egress firewall, recording into a fresh fork tape.
 */
export class ReplayInterceptor implements CapabilityInterceptor {
  readonly atStep: number;
  readonly #tapeCalls: Array<{
    call: Extract<ReplayRecord, { type: "cap_call" }>;
    result?: Extract<ReplayRecord, { type: "cap_result" }>;
  }> = [];
  readonly #prefixLlmMeta = new Map<string, Array<Extract<ReplayRecord, { type: "llm_meta" }>>>();
  #cursor = 0;
  #lastInterceptedFromPrefix = false;
  readonly #allowedHosts = new Set<string>();
  readonly #allowedCaps = new Set<string>();
  readonly #mockOverrides: Readonly<Record<string, unknown | ((args: unknown) => unknown | Promise<unknown>)>>;
  readonly #onWaitEventPrompt?: (eventName: string, label: string) => Promise<unknown>;
  readonly #extraSecrets?: ReadonlySet<string>;
  readonly forkRecorder: ReplayRecorder;

  constructor(opts: ReplayInterceptorOptions) {
    if (!Number.isInteger(opts.atStep) || opts.atStep < 0) {
      throw new ReplayFormatError("PREMIER_E_REPLAY_STEP", `Invalid --at-step ${String(opts.atStep)}`);
    }
    this.atStep = opts.atStep;
    this.#mockOverrides = opts.mockOverrides ?? Object.create(null);
    this.#onWaitEventPrompt = opts.onWaitEventPrompt;
    this.#extraSecrets = opts.extraSecrets;
    this.forkRecorder = new ReplayRecorder(opts.extraSecrets);

    for (const h of opts.allowLiveHosts ?? []) {
      this.#allowedHosts.add(normalizeHost(h));
    }
    for (const c of opts.allowLiveCaps ?? []) {
      const norm = c.trim().toLowerCase();
      if (norm === "*" || norm.includes("*")) {
        throw new ReplayFormatError("PREMIER_E_REPLAY_WILDCARD_CAP", `Wildcard capability "${c}" is forbidden in --allow-live-cap`);
      }
      if (norm) this.#allowedCaps.add(norm);
    }

    // Index tape cap_call -> cap_result pairs positionally (FIFO queue per seq) so concatenated multi-gen tapes never collide.
    const pendingBySeq = new Map<number, Array<{ call: Extract<ReplayRecord, { type: "cap_call" }>; result?: Extract<ReplayRecord, { type: "cap_result" }> }>>();
    for (let i = 0; i < opts.tape.length; i++) {
      const r = opts.tape[i];
      if (r.type === "cap_call") {
        const entry: { call: Extract<ReplayRecord, { type: "cap_call" }>; result?: Extract<ReplayRecord, { type: "cap_result" }> } = { call: r };
        this.#tapeCalls.push(entry);
        let q = pendingBySeq.get(r.seq);
        if (!q) pendingBySeq.set(r.seq, (q = []));
        q.push(entry);
      } else if (r.type === "cap_result") {
        const q = pendingBySeq.get(r.seq);
        if (q && q.length > 0) {
          const entry = q.shift()!;
          entry.result = r;
        }
      } else if (r.type === "llm_meta" && r.step <= this.atStep) {
        const k = `${r.step}\0${r.label}`;
        let list = this.#prefixLlmMeta.get(k);
        if (!list) this.#prefixLlmMeta.set(k, (list = []));
        list.push(r);
      }
    }
  }

  get mode(): "PREFIX" | "LIVE_FORK" {
    const next = this.#tapeCalls[this.#cursor];
    return next && next.call.step <= this.atStep ? "PREFIX" : "LIVE_FORK";
  }

  /** True iff the immediately preceding `intercept(...)` call was satisfied deterministically from the recorded prefix. */
  get lastInterceptedFromPrefix(): boolean {
    return this.#lastInterceptedFromPrefix;
  }

  /** Consume recorded prefix `llm_meta` (`costNanos`, `status`) so replayed LLM prefix calls settle identically to live runs. */
  takePrefixLlmMeta(step: number, label: string): { readonly costNanos: bigint; readonly status: string; readonly inputTokens?: number; readonly outputTokens?: number } | undefined {
    const k = `${step}\0${label}`;
    const list = this.#prefixLlmMeta.get(k);
    if (!list || list.length === 0) return undefined;
    const rec = list.shift()!;
    return {
      costNanos: BigInt(rec.costNanos),
      status: rec.status,
      inputTokens: rec.inputTokens,
      outputTokens: rec.outputTokens,
    };
  }

  /** Assert that every recorded prefix call (`step <= atStep`) was replayed (call on execution completion to detect truncated prefixes). */
  assertPrefixConsumed(): void {
    const unconsumed = this.#tapeCalls[this.#cursor];
    if (unconsumed && unconsumed.call.step <= this.atStep) {
      const exp = unconsumed.call;
      throw new ReplayDivergenceError(
        exp.step,
        { capability: exp.capability, target: exp.target, argsHash: exp.argsHash, scrubbedArgs: exp.scrubbedArgs },
        { capability: "<execution-ended>", target: "<none>", argsHash: "<none>", scrubbedArgs: null },
      );
    }
  }

  async resolveWaitEvent(eventName: string, label: string, step: number): Promise<unknown> {
    if (this.#onWaitEventPrompt && step > this.atStep) {
      const payload = await this.#onWaitEventPrompt(eventName, label);
      this.forkRecorder.record({ type: "event_rx", step, eventName, payload });
      return payload;
    }
    throw new ReplayEgressDeniedError("waitEvent");
  }

  async intercept<T>(req: CapabilityCallRequest, liveExecute: () => Promise<T> | T): Promise<T> {
    const res = await this.interceptWithOrigin(req, liveExecute);
    if (!res.ok) throw res.error;
    return res.value;
  }

  /**
   * Like `intercept`, but returns a discriminated `{ ok, value/error, fromPrefix }` so concurrent `ctx.all`
   * calls AND replayed prefix failures preserve their per-call `fromPrefix` origin without shared-flag races.
   */
  async interceptWithOrigin<T>(
    req: CapabilityCallRequest,
    liveExecute: () => Promise<T> | T,
  ): Promise<
    | { readonly ok: true; readonly value: T; readonly fromPrefix: boolean }
    | { readonly ok: false; readonly error: unknown; readonly fromPrefix: boolean }
  > {
    this.#lastInterceptedFromPrefix = false;
    const { hash, scrubbed } = canonicalArgsHash(req.args, this.#extraSecrets);

    if (req.step <= this.atStep) {
      const entry = this.#tapeCalls[this.#cursor];
      if (!entry) {
        throw new ReplayDivergenceError(
          req.step,
          { capability: "<end-of-tape>", target: "<none>", argsHash: "<none>", scrubbedArgs: null },
          { capability: req.capability, target: req.target, argsHash: hash, scrubbedArgs: scrubbed },
        );
      }
      const exp = entry.call;
      if (exp.step !== req.step || exp.capability !== req.capability || exp.target !== req.target || exp.argsHash !== hash) {
        throw new ReplayDivergenceError(
          req.step,
          { capability: exp.capability, target: exp.target, argsHash: exp.argsHash, scrubbedArgs: exp.scrubbedArgs },
          { capability: req.capability, target: req.target, argsHash: hash, scrubbedArgs: scrubbed },
        );
      }
      this.#cursor++;
      this.#lastInterceptedFromPrefix = true;
      const seq = this.forkRecorder.recordCapCall(req.step, req.capability, req.target, req.args, req.host, this.#extraSecrets);
      const res = entry.result;
      if (!res) {
        throw new ReplayFormatError("PREMIER_E_REPLAY_INCOMPLETE_TAPE", `Missing cap_result for seq ${exp.seq} (${exp.capability}:${exp.target})`);
      }
      if (!res.ok) {
        this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, {
          ok: false,
          error: res.error ?? { name: "Error", message: "Recorded failure" },
        });
        const err = new Error(res.error?.message ?? "Recorded capability failure");
        err.name = res.error?.name ?? "Error";
        if (res.error?.code) (err as Error & { code?: string }).code = res.error.code;
        return { ok: false, error: err, fromPrefix: true };
      }
      this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, { ok: true, result: res.result });
      return { ok: true, value: res.result as T, fromPrefix: true };
    }

    // Before entering LIVE_FORK, verify NO recorded prefix call (step <= atStep) was skipped!
    const unconsumedPrefix = this.#tapeCalls[this.#cursor];
    if (unconsumedPrefix && unconsumedPrefix.call.step <= this.atStep) {
      const exp = unconsumedPrefix.call;
      throw new ReplayDivergenceError(
        exp.step,
        { capability: exp.capability, target: exp.target, argsHash: exp.argsHash, scrubbedArgs: exp.scrubbedArgs },
        { capability: req.capability, target: req.target, argsHash: hash, scrubbedArgs: scrubbed },
      );
    }

    // Fork phase (step >= atStep + 1): check mock overrides first, otherwise enforce hard-deny-stub egress firewall!
    const host = extractHost(req);
    const seq = this.forkRecorder.recordCapCall(req.step, req.capability, req.target, req.args, host, this.#extraSecrets);

    if (Object.hasOwn(this.#mockOverrides, req.target)) {
      const mock = this.#mockOverrides[req.target];
      try {
        const value = (typeof mock === "function" ? await (mock as (a: unknown) => unknown)(req.args) : mock) as T;
        this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, { ok: true, result: value });
        return { ok: true, value, fromPrefix: false };
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, {
          ok: false,
          error: { name: e.name, message: e.message, code: (e as { code?: string }).code },
        });
        return { ok: false, error: err, fromPrefix: false };
      }
    }

    // Strict default-deny egress firewall: every capability except pure local `"step"` MUST be explicitly authorized!
    const capLower = req.capability.toLowerCase();
    if (!NON_EGRESS_CAPS.has(capLower)) {
      const capAllowed = this.#allowedCaps.has(capLower);
      const hostAllowed = host !== undefined && this.#allowedHosts.has(host);
      let permitted: boolean;
      if (HOST_REQUIRED_CAPS.has(capLower)) {
        // `http`/`webhook`: fail-closed if host is missing or not in `--allow-live-host`.
        permitted = hostAllowed;
      } else if (host !== undefined) {
        // Any other capability targeting a specific host (e.g., `llm` with `host`): require matching `--allow-live-host`,
        // AND if `--allow-live-cap` is used without `--allow-live-host`, still reject unallowlisted hosts!
        permitted = hostAllowed && (this.#allowedCaps.size === 0 || capAllowed);
      } else {
        // Hostless outbound capability (`mcp`, `container`, `email`, `prod-do`, `llm` without host): requires explicit `--allow-live-cap`.
        permitted = capAllowed;
      }
      if (!permitted) {
        const denied = new ReplayEgressDeniedError(req.capability, host);
        this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, {
          ok: false,
          error: { name: denied.name, message: denied.message, code: denied.code },
        });
        throw denied;
      }
    }

    try {
      const value = await liveExecute();
      this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, { ok: true, result: value });
      return { ok: true, value, fromPrefix: false };
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.forkRecorder.recordCapResult(req.step, seq, req.capability, req.target, {
        ok: false,
        error: { name: e.name, message: e.message, code: (e as { code?: string }).code },
      });
      return { ok: false, error: err, fromPrefix: false };
    }
  }

  /** Export the encrypted `PRMR...RMRP` tape captured during this fork run. */
  async exportForkTape(opts: { keyRing: KeyRing; aad: ReplayAad; compress?: boolean }): Promise<Uint8Array> {
    return encodeReplayContainer(this.forkRecorder.snapshot(), {
      keyRing: opts.keyRing,
      aad: opts.aad,
      extraSecrets: this.#extraSecrets,
      compress: opts.compress,
    });
  }
}

export interface ReplayTapeDiff {
  readonly identical: boolean;
  readonly firstDivergentIndex: number | null;
  readonly firstDivergentStep: number | null;
  readonly diffs: readonly {
    readonly index: number;
    readonly step: number;
    readonly kind: "changed" | "added" | "removed";
    readonly orig?: ReplayRecord;
    readonly fork?: ReplayRecord;
  }[];
  readonly llmDelta: {
    readonly origCostNanos: bigint;
    readonly forkCostNanos: bigint;
    readonly deltaCostNanos: bigint;
    readonly origTokens: number;
    readonly forkTokens: number;
    readonly deltaTokens: number;
  };
}

/** Compare an original production replay tape against a `--live-fork` tape (`premier replay diff`). */
export function diffReplayTapes(origRecords: readonly ReplayRecord[], forkRecords: readonly ReplayRecord[]): ReplayTapeDiff {
  const diffs: Array<{
    readonly index: number;
    readonly step: number;
    readonly kind: "changed" | "added" | "removed";
    readonly orig?: ReplayRecord;
    readonly fork?: ReplayRecord;
  }> = [];

  const maxLen = Math.max(origRecords.length, forkRecords.length);
  for (let i = 0; i < maxLen; i++) {
    const o = origRecords[i];
    const f = forkRecords[i];
    if (!o && f) {
      diffs.push({ index: i, step: f.step, kind: "added", fork: f });
    } else if (o && !f) {
      diffs.push({ index: i, step: o.step, kind: "removed", orig: o });
    } else if (o && f) {
      // Compare structurally while ignoring wall-clock tsMs on turn_start/turn_end.
      const norm = (r: ReplayRecord) =>
        r.type === "turn_start" || r.type === "turn_end" ? { ...r, tsMs: 0 } : r;
      if (canonicalizeJcs(norm(o)) !== canonicalizeJcs(norm(f))) {
        diffs.push({ index: i, step: f.step, kind: "changed", orig: o, fork: f });
      }
    }
  }

  let origCostNanos = 0n;
  let origTokens = 0;
  for (let i = 0; i < origRecords.length; i++) {
    const r = origRecords[i];
    if (r.type === "llm_meta") {
      origCostNanos += BigInt(r.costNanos);
      origTokens += (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
    }
  }
  let forkCostNanos = 0n;
  let forkTokens = 0;
  for (let i = 0; i < forkRecords.length; i++) {
    const r = forkRecords[i];
    if (r.type === "llm_meta") {
      forkCostNanos += BigInt(r.costNanos);
      forkTokens += (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
    }
  }

  return {
    identical: diffs.length === 0,
    firstDivergentIndex: diffs.length > 0 ? diffs[0].index : null,
    firstDivergentStep: diffs.length > 0 ? diffs[0].step : null,
    diffs,
    llmDelta: {
      origCostNanos,
      forkCostNanos,
      deltaCostNanos: forkCostNanos - origCostNanos,
      origTokens,
      forkTokens,
      deltaTokens: forkTokens - origTokens,
    },
  };
}
