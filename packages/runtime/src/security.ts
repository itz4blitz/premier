// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0013: Zero-Trust Auth & OCap Kernel, Collision-Proof Tenant DO Keys, Single-Use Event Capability
// Tokens (`evt_cap_`), Stateless Edge-First Webhook Gate (Stripe/GitHub/Svix/Slack/ML-DSA-65),
// External Error Redaction, and Container/Outbound SSRF Guard (IPv4/IPv6 private/CGNAT/link-local/mapped).
// Pure Web APIs only (runs identically on Cloudflare Workers / workerd and Node 24+).

import { importSigningPublicKey, sha256Hex, type KeyRing } from "./crypto.ts";
import { constantTimeEqual } from "./spillover.ts";

const TE = new TextEncoder();
const TD = new TextDecoder("utf-8", { fatal: true });

export const MAX_EDGE_WEBHOOK_BODY_BYTES = 256 * 1024; // 256 KiB (ADR-0013 §2.4)
export const WEBHOOK_REPLAY_WINDOW_MS = 300_000; // 300s (ADR-0013 §2.4)

function secErr(code: string, message: string, httpStatus: number): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code, httpStatus });
}

function toBytes(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof input === "string") {
    const enc = TE.encode(input);
    const out = new Uint8Array(new ArrayBuffer(enc.byteLength));
    out.set(enc);
    return out;
  }
  const out = new Uint8Array(new ArrayBuffer(input.byteLength));
  out.set(input);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(new ArrayBuffer(len));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function uint32Be(n: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, n >>> 0, false);
  return new Uint8Array(buf);
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function toBase32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("invalid base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function fromBase64Std(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/=]+$/.test(s)) throw new Error("invalid base64");
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function fromHex(s: string): Uint8Array<ArrayBuffer> {
  if (s.length === 0 || s.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(s)) throw new Error("invalid hex");
  const out = new Uint8Array(new ArrayBuffer(s.length / 2));
  for (let i = 0; i < out.byteLength; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function hasKeyBytes(secret: string | Uint8Array | undefined): secret is string | Uint8Array {
  return secret !== undefined && (typeof secret === "string" ? secret.length : secret.byteLength) > 0;
}

async function hmacSha256(secret: string | Uint8Array, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", toBytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

// --- 1. Collision-Proof Tenant DO Keys (ADR-0013 §2.2) ---

/**
 * Derive collision-proof tenant-scoped Durable Object name:
 * `doName = "v1:" + base32(SHA256("premier:do-key:v1\0" || u32be(len(tenantId)) || tenantId || "\0" || u32be(len(cellType)) || cellType || "\0" || u32be(len(localId)) || localId))`
 */
export async function deriveTenantDoKey(tenantId: string, cellType: string, localId: string): Promise<string> {
  if (!tenantId || !cellType || !localId) {
    throw secErr("PREMIER_E_DO_KEY", "tenantId, cellType, and localId must all be non-empty strings", 400);
  }
  const tBytes = toBytes(tenantId);
  const cBytes = toBytes(cellType);
  const lBytes = toBytes(localId);
  const nul = new Uint8Array([0]);
  const preimage = concatBytes(
    toBytes("premier:do-key:v1\0"),
    uint32Be(tBytes.byteLength),
    tBytes,
    nul,
    uint32Be(cBytes.byteLength),
    cBytes,
    nul,
    uint32Be(lBytes.byteLength),
    lBytes,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", preimage));
  return `v1:${toBase32Lower(digest)}`;
}

// --- 2. Immutable PrincipalContext, Default-Deny AuthPolicy & AuthResolver Adapters (ADR-0013 §2.1) ---

export interface PrincipalContext {
  readonly principalId: string;
  readonly tenantId: string;
  readonly sessionId?: string;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly authMethod: "jwt" | "api_key" | "cf_access" | "sealed_ref" | "better_auth" | "clerk" | "custom";
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly authEpoch: number;
}

export type AuthPolicy =
  | "internal"
  | "public"
  | "authenticated"
  | {
      readonly scopes?: readonly string[];
      readonly roles?: readonly string[];
      readonly tenantBind?: "ctx.auth.tenantId";
    };

export interface AuthResolver {
  resolve(request: Request, nowMs?: number): Promise<PrincipalContext | null>;
}

/** Deeply freeze a `PrincipalContext` so downstream code cannot mutate identity, tenantId, roles, or scopes. */
export function freezePrincipal(p: PrincipalContext): PrincipalContext {
  return Object.freeze({
    principalId: String(p.principalId),
    tenantId: String(p.tenantId),
    ...(p.sessionId !== undefined ? { sessionId: String(p.sessionId) } : {}),
    roles: Object.freeze([...p.roles]),
    scopes: Object.freeze([...p.scopes]),
    authMethod: p.authMethod,
    issuedAtMs: p.issuedAtMs,
    expiresAtMs: p.expiresAtMs,
    authEpoch: p.authEpoch,
  });
}

/**
 * Default-deny authorization check (ADR-0013 §2.1):
 * - Undefined or `"internal"` policies are ALWAYS rejected on external boundaries (`403`).
 * - `"public"` explicitly opts in.
 * - `"authenticated"` / RBAC object requires non-expired principal, `authEpoch >= minAuthEpoch`,
 *   all required roles & scopes, and matching `targetTenantId` when `tenantBind === "ctx.auth.tenantId"`.
 */
export function authorizeMethodCall(opts: {
  policy?: AuthPolicy;
  principal: PrincipalContext | null | undefined;
  targetTenantId?: string;
  minAuthEpoch?: number;
  nowMs?: number;
}): { ok: true } | { ok: false; code: string; httpStatus: number; message: string } {
  const policy: AuthPolicy = opts.policy ?? "internal";
  if (policy === "internal") {
    return {
      ok: false,
      code: "PREMIER_E_AUTH_INTERNAL",
      httpStatus: 403,
      message: "Method is internal and not externally callable",
    };
  }
  if (policy === "public") return { ok: true };
  const isObjectPolicy = typeof policy === "object" && policy !== null && !Array.isArray(policy);
  if (policy !== "authenticated" && !isObjectPolicy) {
    return {
      ok: false,
      code: "PREMIER_E_AUTH_POLICY_INVALID",
      httpStatus: 403,
      message: "Unrecognized authorization policy (fail closed)",
    };
  }

  const p = opts.principal;
  const nowMs = opts.nowMs ?? Date.now();
  if (!p || typeof p !== "object" || typeof p.principalId !== "string" || !p.principalId || typeof p.tenantId !== "string" || !p.tenantId) {
    return { ok: false, code: "PREMIER_E_UNAUTHENTICATED", httpStatus: 401, message: "Authentication required" };
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(p.expiresAtMs) || nowMs >= p.expiresAtMs) {
    return { ok: false, code: "PREMIER_E_AUTH_EXPIRED", httpStatus: 401, message: "Authentication token expired" };
  }
  if (opts.minAuthEpoch !== undefined && (!Number.isFinite(p.authEpoch) || p.authEpoch < opts.minAuthEpoch)) {
    return { ok: false, code: "PREMIER_E_AUTH_REVOKED", httpStatus: 401, message: "Session auth epoch has been revoked" };
  }
  if (policy === "authenticated") return { ok: true };

  const objPol = policy as Record<string, unknown>;
  const ownPolicyKeys = Object.keys(objPol);
  if (ownPolicyKeys.length === 0) {
    return { ok: false, code: "PREMIER_E_AUTH_POLICY_INVALID", httpStatus: 403, message: "Empty or prototype-only auth policy object (fail closed)" };
  }
  for (const k of ownPolicyKeys) {
    if (k !== "tenantBind" && k !== "roles" && k !== "scopes") {
      return { ok: false, code: "PREMIER_E_AUTH_POLICY_INVALID", httpStatus: 403, message: `Unrecognized authorization policy field "${k}"` };
    }
  }
  const tenantBind = Object.hasOwn(objPol, "tenantBind") ? objPol.tenantBind : undefined;
  const reqRoles = Object.hasOwn(objPol, "roles") ? objPol.roles : undefined;
  const reqScopes = Object.hasOwn(objPol, "scopes") ? objPol.scopes : undefined;

  if (tenantBind !== undefined && tenantBind !== "ctx.auth.tenantId") {
    return { ok: false, code: "PREMIER_E_AUTH_POLICY_INVALID", httpStatus: 403, message: "Unsupported tenantBind policy" };
  }
  if (tenantBind === "ctx.auth.tenantId") {
    if (!opts.targetTenantId || p.tenantId !== opts.targetTenantId) {
      return {
        ok: false,
        code: "PREMIER_E_TENANT_FORBIDDEN",
        httpStatus: 403,
        message: "Caller tenant does not match target tenant",
      };
    }
  }
  const principalRoles = Array.isArray(p.roles) ? p.roles : [];
  const principalScopes = Array.isArray(p.scopes) ? p.scopes : [];
  if (reqRoles !== undefined) {
    if (!Array.isArray(reqRoles)) {
      return { ok: false, code: "PREMIER_E_AUTH_POLICY_INVALID", httpStatus: 403, message: "Invalid policy roles specification" };
    }
    for (const r of reqRoles) {
      if (typeof r !== "string" || !principalRoles.includes(r)) {
        return { ok: false, code: "PREMIER_E_FORBIDDEN_ROLE", httpStatus: 403, message: `Missing required role "${String(r)}"` };
      }
    }
  }
  if (reqScopes !== undefined) {
    if (!Array.isArray(reqScopes)) {
      return { ok: false, code: "PREMIER_E_AUTH_POLICY_INVALID", httpStatus: 403, message: "Invalid policy scopes specification" };
    }
    for (const s of reqScopes) {
      if (typeof s !== "string" || !principalScopes.includes(s)) {
        return { ok: false, code: "PREMIER_E_FORBIDDEN_SCOPE", httpStatus: 403, message: `Missing required scope "${String(s)}"` };
      }
    }
  }
  return { ok: true };
}

const B64U_RE = /^[A-Za-z0-9_-]+$/;

/** Verify an HMAC-SHA256 (HS256) JWT from `Authorization: Bearer <jwt>` and resolve a frozen `PrincipalContext`. */
export function createJwtAuthResolver(opts: {
  keyRing: KeyRing;
  issuer?: string;
  audience?: string;
  headerName?: string;
  authMethod?: PrincipalContext["authMethod"];
}): AuthResolver {
  const headerName = opts.headerName ?? "authorization";
  const authMethod = opts.authMethod ?? "jwt";
  return {
    async resolve(request: Request, nowMs: number = Date.now()): Promise<PrincipalContext | null> {
      const raw = request.headers.get(headerName);
      if (!raw) return null;
      const token =
        headerName.toLowerCase() === "authorization"
          ? raw.startsWith("Bearer ") || raw.startsWith("bearer ")
            ? raw.slice(7).trim()
            : null
          : raw.trim();
      if (!token) return null;
      const parts = token.split(".");
      if (parts.length !== 3 || !B64U_RE.test(parts[0]) || !B64U_RE.test(parts[1]) || !B64U_RE.test(parts[2])) {
        return null;
      }

      let headerRaw: unknown;
      let payloadRaw: unknown;
      let sigBytes: Uint8Array<ArrayBuffer>;
      try {
        headerRaw = JSON.parse(TD.decode(fromBase64Url(parts[0])));
        payloadRaw = JSON.parse(TD.decode(fromBase64Url(parts[1])));
        sigBytes = fromBase64Url(parts[2]);
      } catch {
        return null;
      }
      if (!headerRaw || typeof headerRaw !== "object" || Array.isArray(headerRaw)) return null;
      if (!payloadRaw || typeof payloadRaw !== "object" || Array.isArray(payloadRaw)) return null;
      const header = headerRaw as Record<string, unknown>;
      const payload = payloadRaw as Record<string, unknown>;

      if (!Object.hasOwn(header, "alg") || header.alg !== "HS256") return null; // Reject alg=none or unexpected algorithms!
      const hdrKid = Object.hasOwn(header, "kid") ? header.kid : undefined;
      const kid = typeof hdrKid === "string" && hdrKid.length > 0 ? hdrKid : opts.keyRing.activeKid;
      const secret = Object.hasOwn(opts.keyRing.keys, kid) ? opts.keyRing.keys[kid] : undefined;
      if (!hasKeyBytes(secret)) return null;

      const expectedSig = await hmacSha256(secret, toBytes(`${parts[0]}.${parts[1]}`));
      if (!constantTimeEqual(sigBytes, expectedSig)) return null;

      if (!Number.isFinite(nowMs)) return null;
      const nowSec = nowMs / 1000;
      const exp = Object.hasOwn(payload, "exp") ? payload.exp : undefined;
      const nbf = Object.hasOwn(payload, "nbf") ? payload.nbf : undefined;
      const iss = Object.hasOwn(payload, "iss") ? payload.iss : undefined;
      const aud = Object.hasOwn(payload, "aud") ? payload.aud : undefined;
      const sub = Object.hasOwn(payload, "sub") ? payload.sub : undefined;
      const tid = Object.hasOwn(payload, "tid") ? payload.tid : undefined;
      const sid = Object.hasOwn(payload, "sid") ? payload.sid : undefined;
      const iat = Object.hasOwn(payload, "iat") ? payload.iat : undefined;
      const ep = Object.hasOwn(payload, "ep") ? payload.ep : undefined;
      const rawRoles = Object.hasOwn(payload, "roles") ? payload.roles : undefined;
      const rawScopes = Object.hasOwn(payload, "scopes") ? payload.scopes : undefined;
      const rawScope = Object.hasOwn(payload, "scope") ? payload.scope : undefined;

      if (typeof exp !== "number" || !Number.isFinite(exp) || nowSec >= exp) return null;
      if (nbf !== undefined && (typeof nbf !== "number" || !Number.isFinite(nbf) || nowSec < nbf)) {
        return null;
      }
      if (opts.issuer !== undefined && iss !== opts.issuer) return null;
      if (opts.audience !== undefined) {
        const okAud = Array.isArray(aud) ? aud.includes(opts.audience) : aud === opts.audience;
        if (!okAud) return null;
      }
      if (typeof sub !== "string" || !sub || typeof tid !== "string" || !tid) return null;
      const roles = Array.isArray(rawRoles) ? rawRoles.filter((x): x is string => typeof x === "string") : [];
      const scopes = Array.isArray(rawScopes)
        ? rawScopes.filter((x): x is string => typeof x === "string")
        : typeof rawScope === "string"
          ? rawScope.split(/\s+/).filter(Boolean)
          : [];
      const iatMs = typeof iat === "number" && Number.isFinite(iat) ? iat * 1000 : nowMs;
      const authEpoch = typeof ep === "number" && Number.isSafeInteger(ep) && ep >= 0 ? ep : 0;

      return freezePrincipal({
        principalId: sub,
        tenantId: tid,
        ...(typeof sid === "string" && sid ? { sessionId: sid } : {}),
        roles,
        scopes,
        authMethod,
        issuedAtMs: iatMs,
        expiresAtMs: exp * 1000,
        authEpoch,
      });
    },
  };
}

/** Thin Cloudflare Access (`Cf-Access-Jwt-Assertion`) auth resolver adapter (ADR-0013 §2.1). */
export function createCloudflareAccessAuthResolver(opts: {
  keyRing: KeyRing;
  issuer: string;
  audience: string;
}): AuthResolver {
  return createJwtAuthResolver({
    keyRing: opts.keyRing,
    issuer: opts.issuer,
    audience: opts.audience,
    headerName: "cf-access-jwt-assertion",
    authMethod: "cf_access",
  });
}

export interface ApiKeyRecord {
  readonly keyHashSha256: string;
  readonly principalId: string;
  readonly tenantId: string;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly expiresAtMs: number;
  readonly authEpoch: number;
  readonly revoked?: boolean;
}

/** Constant-time hashed API Key auth resolver (ADR-0013 §2.1). */
export function createApiKeyAuthResolver(opts: {
  lookupByHash: (keyHashSha256: string) => Promise<ApiKeyRecord | null> | ApiKeyRecord | null;
  headerName?: string;
}): AuthResolver {
  const headerName = opts.headerName ?? "x-api-key";
  return {
    async resolve(request: Request, nowMs: number = Date.now()): Promise<PrincipalContext | null> {
      const raw = request.headers.get(headerName)?.trim();
      if (!raw || raw.length < 16) return null;
      const hash = await sha256Hex(TE.encode(raw));
      const rec = await opts.lookupByHash(hash);
      if (!rec || rec.revoked === true) return null;
      if (!constantTimeEqual(toBytes(hash), toBytes(rec.keyHashSha256.toLowerCase()))) return null;
      if (!Number.isFinite(nowMs) || !Number.isFinite(rec.expiresAtMs) || nowMs >= rec.expiresAtMs) return null;
      return freezePrincipal({
        principalId: rec.principalId,
        tenantId: rec.tenantId,
        roles: rec.roles,
        scopes: rec.scopes,
        authMethod: "api_key",
        issuedAtMs: nowMs,
        expiresAtMs: rec.expiresAtMs,
        authEpoch: rec.authEpoch,
      });
    },
  };
}

// --- 3. Single-Use Event Capability Tokens (`evt_cap_...`, ADR-0013 §2.4) ---

export interface MintEventCapOptions {
  readonly keyRing: KeyRing;
  readonly doId: string;
  readonly executionId: string;
  readonly waitNonce: string;
  readonly eventType: string;
  readonly expiresAtMs: number;
}

/**
 * Mint an unguessable single-use Event Capability Token (`evt_cap_<payload>.<mac>`) bound to
 * `{ doId, executionId, waitNonce, eventType, exp }`. Persist ONLY `tokenHash` in `_premier_fibers.wait_event_token_hash`!
 */
export async function mintEventCapabilityToken(opts: MintEventCapOptions): Promise<{ token: string; tokenHash: string }> {
  const kid = opts.keyRing.activeKid;
  const secret = Object.hasOwn(opts.keyRing.keys, kid) ? opts.keyRing.keys[kid] : undefined;
  if (!hasKeyBytes(secret)) throw secErr("PREMIER_E_EVENT_CAP_KID", `Missing active kid "${kid}"`, 500);
  if (!opts.doId || !opts.executionId || !opts.waitNonce || !opts.eventType) {
    throw secErr("PREMIER_E_EVENT_CAP_INVALID", "doId, executionId, waitNonce, and eventType are required", 400);
  }
  if (!Number.isSafeInteger(opts.expiresAtMs) || opts.expiresAtMs <= 0) {
    throw secErr("PREMIER_E_EVENT_CAP_INVALID", "expiresAtMs must be a positive integer", 400);
  }
  const rand = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(rand);
  const bodyObj = {
    v: 1,
    kid,
    r: toBase64Url(rand),
    exp: opts.expiresAtMs,
  };
  const bodyB64u = toBase64Url(toBytes(JSON.stringify(bodyObj)));
  const macInput = toBytes(
    JSON.stringify([
      "premier:evt-cap:v1",
      kid,
      opts.doId,
      opts.executionId,
      opts.waitNonce,
      opts.eventType,
      opts.expiresAtMs,
      bodyB64u,
    ]),
  );
  const sig = await hmacSha256(secret, macInput);
  const token = `evt_cap_${bodyB64u}.${toBase64Url(sig)}`;
  const tokenHash = await sha256Hex(TE.encode(token));
  return { token, tokenHash };
}

/** Verify a single-use Event Capability Token in constant time against stored `wait_event_token_hash` & binding context. */
export async function verifyEventCapabilityToken(
  token: string,
  opts: {
    readonly keyRing: KeyRing;
    readonly expectedDoId: string;
    readonly expectedExecutionId: string;
    readonly expectedWaitNonce: string;
    readonly expectedEventType: string;
    readonly expectedTokenHash: string;
    readonly nowMs: number;
  },
): Promise<{ valid: boolean; reason?: string }> {
  if (typeof token !== "string" || !token.startsWith("evt_cap_")) {
    return { valid: false, reason: "Missing evt_cap_ prefix" };
  }
  if (!Number.isFinite(opts.nowMs)) return { valid: false, reason: "Invalid nowMs" };
  if (typeof opts.expectedTokenHash !== "string" || opts.expectedTokenHash.length !== 64) {
    return { valid: false, reason: "Invalid expectedTokenHash" };
  }

  // Constant-time hash check against persisted `wait_event_token_hash`
  const actualHash = await sha256Hex(TE.encode(token));
  if (!constantTimeEqual(toBytes(actualHash), toBytes(opts.expectedTokenHash.toLowerCase()))) {
    return { valid: false, reason: "Token hash mismatch" };
  }

  const rest = token.slice("evt_cap_".length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1) return { valid: false, reason: "Malformed token structure" };
  const bodyB64u = rest.slice(0, dot);
  const sigB64u = rest.slice(dot + 1);

  let body: { v?: unknown; kid?: unknown; exp?: unknown };
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    body = JSON.parse(TD.decode(fromBase64Url(bodyB64u))) as { v?: unknown; kid?: unknown; exp?: unknown };
    sigBytes = fromBase64Url(sigB64u);
  } catch {
    return { valid: false, reason: "Corrupt token payload" };
  }
  if (body.v !== 1 || typeof body.kid !== "string" || typeof body.exp !== "number" || !Number.isSafeInteger(body.exp)) {
    return { valid: false, reason: "Invalid token fields" };
  }
  const secret = Object.hasOwn(opts.keyRing.keys, body.kid) ? opts.keyRing.keys[body.kid] : undefined;
  if (!hasKeyBytes(secret)) return { valid: false, reason: "Unknown kid" };

  const macInput = toBytes(
    JSON.stringify([
      "premier:evt-cap:v1",
      body.kid,
      opts.expectedDoId,
      opts.expectedExecutionId,
      opts.expectedWaitNonce,
      opts.expectedEventType,
      body.exp,
      bodyB64u,
    ]),
  );
  const expectedSig = await hmacSha256(secret, macInput);
  if (!constantTimeEqual(sigBytes, expectedSig)) return { valid: false, reason: "HMAC verification failed" };
  if (opts.nowMs >= body.exp) return { valid: false, reason: "Event capability token expired" };
  return { valid: true };
}

// --- 4. Stateless Edge-First Webhook Gate (ADR-0013 §2.4) ---

export type EdgeWebhookProvider = "stripe" | "github" | "svix" | "slack" | "premier-pq";

export interface EdgeWebhookVerifyOptions {
  readonly provider: EdgeWebhookProvider;
  readonly headers: Headers | Record<string, string | undefined>;
  readonly rawBody: Uint8Array | string;
  readonly secret?: string | Uint8Array;
  readonly publicKeys?: Record<string, CryptoKey | JsonWebKey>;
  readonly nowMs?: number;
  readonly toleranceMs?: number;
  readonly maxBodyBytes?: number;
  /** Optional replay-deduplication set/callback for providers without signed timestamps (e.g., GitHub `X-GitHub-Delivery`). */
  readonly seenDeliveryIds?: Set<string> | { has(id: string): boolean; add(id: string): unknown };
}

function getHeader(headers: Headers | Record<string, string | undefined>, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function parseUnixSec(raw: string | undefined): number | null {
  if (!raw || !/^\d{1,12}$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Verify inbound webhook authenticity & freshness STATELESSLY at the Edge Worker BEFORE waking any DO (ADR-0013 §2.4).
 * Enforces `<= 256 KiB` body cap (`413`), `<= 300s` replay window (`401`), and constant-time HMAC-SHA256 or ML-DSA-65 verification
 * directly over raw body bytes (zero lossy UTF-8 decoding).
 */
export async function verifyEdgeWebhook(
  opts: EdgeWebhookVerifyOptions,
): Promise<{ ok: true; timestampMs?: number; deliveryId?: string } | { ok: false; httpStatus: number; code: string; message: string }> {
  const rawMax = opts.maxBodyBytes;
  const maxBodyBytes =
    rawMax === undefined
      ? MAX_EDGE_WEBHOOK_BODY_BYTES
      : typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 1
        ? Math.min(MAX_EDGE_WEBHOOK_BODY_BYTES, Math.floor(rawMax))
        : MAX_EDGE_WEBHOOK_BODY_BYTES;
  const bodyBytes = toBytes(opts.rawBody);
  if (bodyBytes.byteLength > maxBodyBytes) {
    return { ok: false, httpStatus: 413, code: "PREMIER_E_WEBHOOK_TOO_LARGE", message: `Webhook body exceeds ${maxBodyBytes} bytes` };
  }
  const nowMs = opts.nowMs ?? Date.now();
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_CLOCK", message: "Invalid clock" };
  }
  const rawTol = opts.toleranceMs;
  const toleranceMs =
    rawTol === undefined
      ? WEBHOOK_REPLAY_WINDOW_MS
      : typeof rawTol === "number" && Number.isFinite(rawTol) && rawTol >= 1_000
        ? Math.min(WEBHOOK_REPLAY_WINDOW_MS, Math.floor(rawTol))
        : WEBHOOK_REPLAY_WINDOW_MS;

  if (opts.provider === "stripe") {
    if (!hasKeyBytes(opts.secret)) return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SECRET", message: "Missing webhook secret" };
    const sigHdr = getHeader(opts.headers, "stripe-signature");
    if (!sigHdr) return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_MISSING", message: "Missing Stripe-Signature" };
    let tsSec: number | null = null;
    const v1Sigs: string[] = [];
    for (const part of sigHdr.split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === "t") tsSec = parseUnixSec(v);
      else if (k === "v1" && v) v1Sigs.push(v);
    }
    if (tsSec === null || v1Sigs.length === 0) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_MALFORMED", message: "Malformed Stripe-Signature" };
    }
    const tsMs = tsSec * 1000;
    if (Math.abs(nowMs - tsMs) > toleranceMs) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_EXPIRED", message: "Stripe webhook timestamp outside replay window" };
    }
    const expected = await hmacSha256(opts.secret, concatBytes(toBytes(`${tsSec}.`), bodyBytes));
    for (const cand of v1Sigs) {
      try {
        if (constantTimeEqual(fromHex(cand), expected)) return { ok: true, timestampMs: tsMs };
      } catch {}
    }
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid Stripe signature" };
  }

  if (opts.provider === "slack") {
    if (!hasKeyBytes(opts.secret)) return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SECRET", message: "Missing webhook secret" };
    const tsSec = parseUnixSec(getHeader(opts.headers, "x-slack-request-timestamp"));
    const sigHdr = getHeader(opts.headers, "x-slack-signature");
    if (tsSec === null || !sigHdr || !sigHdr.startsWith("v0=")) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_MISSING", message: "Missing Slack signature headers" };
    }
    const tsMs = tsSec * 1000;
    if (Math.abs(nowMs - tsMs) > toleranceMs) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_EXPIRED", message: "Slack webhook timestamp outside replay window" };
    }
    const expected = await hmacSha256(opts.secret, concatBytes(toBytes(`v0:${tsSec}:`), bodyBytes));
    try {
      if (constantTimeEqual(fromHex(sigHdr.slice(3)), expected)) return { ok: true, timestampMs: tsMs };
    } catch {}
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid Slack signature" };
  }

  if (opts.provider === "svix") {
    if (!hasKeyBytes(opts.secret)) return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SECRET", message: "Missing webhook secret" };
    const msgId = getHeader(opts.headers, "webhook-id") ?? getHeader(opts.headers, "svix-id");
    const tsSec = parseUnixSec(getHeader(opts.headers, "webhook-timestamp") ?? getHeader(opts.headers, "svix-timestamp"));
    const sigHdr = getHeader(opts.headers, "webhook-signature") ?? getHeader(opts.headers, "svix-signature");
    if (!msgId || tsSec === null || !sigHdr) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_MISSING", message: "Missing Standard Webhooks headers" };
    }
    const tsMs = tsSec * 1000;
    if (Math.abs(nowMs - tsMs) > toleranceMs) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_EXPIRED", message: "Standard Webhook timestamp outside replay window" };
    }
    let rawKey: Uint8Array<ArrayBuffer>;
    try {
      rawKey =
        typeof opts.secret === "string" && opts.secret.startsWith("whsec_")
          ? fromBase64Std(opts.secret.slice("whsec_".length))
          : toBytes(opts.secret);
    } catch {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SECRET", message: "Malformed Standard Webhooks secret" };
    }
    if (rawKey.byteLength === 0) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SECRET", message: "Empty Standard Webhooks secret" };
    }
    const expected = await hmacSha256(rawKey, concatBytes(toBytes(`${msgId}.${tsSec}.`), bodyBytes));
    for (const token of sigHdr.split(/\s+/)) {
      if (!token.startsWith("v1,")) continue;
      try {
        if (constantTimeEqual(fromBase64Std(token.slice(3)), expected)) return { ok: true, timestampMs: tsMs };
      } catch {}
    }
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid Standard Webhooks signature" };
  }

  if (opts.provider === "github") {
    if (!hasKeyBytes(opts.secret)) return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SECRET", message: "Missing webhook secret" };
    const sigHdr = getHeader(opts.headers, "x-hub-signature-256");
    if (!sigHdr || !sigHdr.startsWith("sha256=")) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_MISSING", message: "Missing X-Hub-Signature-256" };
    }
    const expected = await hmacSha256(opts.secret, bodyBytes);
    let sigOk = false;
    try {
      sigOk = constantTimeEqual(fromHex(sigHdr.slice("sha256=".length)), expected);
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid GitHub signature" };
    }
    // GitHub's native protocol does not sign a timestamp: require EITHER a cryptographically signed timestamp
    // (`x-premier-timestamp` + `x-premier-timestamp-sig`) OR delivery-ID deduplication (`x-github-delivery` + `seenDeliveryIds`).
    const deliveryId = getHeader(opts.headers, "x-github-delivery");
    const tsRaw = getHeader(opts.headers, "x-premier-timestamp");
    const tsSig = getHeader(opts.headers, "x-premier-timestamp-sig");
    let verifiedTsMs: number | undefined;
    if (tsRaw !== undefined) {
      const tsSec = parseUnixSec(tsRaw);
      if (tsSec === null || Math.abs(nowMs - tsSec * 1000) > toleranceMs) {
        return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_EXPIRED", message: "GitHub webhook timestamp outside replay window" };
      }
      if (!tsSig) {
        return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_REPLAY_UNPROTECTED", message: "Unsigned x-premier-timestamp rejected; provide x-premier-timestamp-sig or X-GitHub-Delivery dedupe" };
      }
      const expectedTsSig = await hmacSha256(opts.secret, toBytes(`gh-ts:${tsSec}:${sigHdr}`));
      let tsSigOk = false;
      try {
        tsSigOk = constantTimeEqual(fromHex(tsSig), expectedTsSig);
      } catch {
        tsSigOk = false;
      }
      if (!tsSigOk) {
        return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid GitHub timestamp signature" };
      }
      verifiedTsMs = tsSec * 1000;
    }
    if (opts.seenDeliveryIds) {
      if (!deliveryId) {
        return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_REPLAY_UNPROTECTED", message: "Missing X-GitHub-Delivery header for replay protection" };
      }
      if (opts.seenDeliveryIds.has(deliveryId)) {
        return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_REPLAY", message: `Duplicate GitHub delivery "${deliveryId}"` };
      }
      opts.seenDeliveryIds.add(deliveryId);
      return { ok: true, ...(verifiedTsMs !== undefined ? { timestampMs: verifiedTsMs } : {}), deliveryId };
    }
    if (verifiedTsMs !== undefined) {
      return { ok: true, timestampMs: verifiedTsMs, ...(deliveryId ? { deliveryId } : {}) };
    }
    return {
      ok: false,
      httpStatus: 401,
      code: "PREMIER_E_WEBHOOK_REPLAY_UNPROTECTED",
      message: "GitHub webhooks require either seenDeliveryIds (X-GitHub-Delivery) or signed x-premier-timestamp-sig",
    };
  }

  // Premier-native ML-DSA-65 (NIST FIPS 204) webhook verification
  const kid = getHeader(opts.headers, "x-premier-kid");
  const tsSec = parseUnixSec(getHeader(opts.headers, "x-premier-timestamp"));
  const sigB64u = getHeader(opts.headers, "x-premier-signature-pq");
  if (!kid || tsSec === null || !sigB64u || !opts.publicKeys || !Object.hasOwn(opts.publicKeys, kid)) {
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_MISSING", message: "Missing or unknown ML-DSA-65 webhook headers" };
  }
  const tsMs = tsSec * 1000;
  if (Math.abs(nowMs - tsMs) > toleranceMs) {
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_EXPIRED", message: "Premier PQ webhook timestamp outside replay window" };
  }
  const keyEntry = opts.publicKeys[kid];
  try {
    const pubKey =
      typeof CryptoKey !== "undefined" && keyEntry instanceof CryptoKey
        ? keyEntry
        : await importSigningPublicKey(keyEntry as JsonWebKey, "ML-DSA-65");
    const sigBytes = fromBase64Url(sigB64u);
    const payload = concatBytes(toBytes(`premier-webhook-pq-v1:${kid}:${tsSec}:`), bodyBytes);
    const valid = await crypto.subtle.verify(
      { name: "ML-DSA-65" } as unknown as AlgorithmIdentifier,
      pubKey,
      sigBytes,
      payload,
    );
    return valid
      ? { ok: true, timestampMs: tsMs }
      : { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid ML-DSA-65 webhook signature" };
  } catch {
    return { ok: false, httpStatus: 401, code: "PREMIER_E_WEBHOOK_SIG_INVALID", message: "Invalid ML-DSA-65 webhook signature" };
  }
}

// --- 5. External Error Redaction (`onSendError`, ADR-0013 §2.5) ---

const ERROR_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /Basic\s+[A-Za-z0-9+/=]{6,}/gi,
  /(https?:\/\/)[^@\s/]+@/gi,
  /-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:sk_live_|sk_test_|pk_live_|ghp_|gho_|xoxb-|xoxp-|AKIA|evt_cap_|pmr1_|whsec_)[A-Za-z0-9._~+/=-]{6,}\b/g,
  /([?&](?:token|api_?key|secret|sig|signature|X-Amz-Signature|access_token)=)[^&#\s]+/gi,
];

export function redactErrorString(raw: string, maxChars = 256): string {
  let out = raw;
  for (const re of ERROR_SECRET_PATTERNS) {
    out = out.replace(re, (m, p1?: string) => (typeof p1 === "string" && p1.length > 0 ? `${p1}[REDACTED]` : "[REDACTED]"));
  }
  return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

/** Explicit opt-in error class safe to surface on external wire boundaries (ADR-0013 §2.5). */
export class PremierPublicError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly publicMessage: string;

  constructor(code: string, publicMessage: string, httpStatus = 400) {
    super(publicMessage);
    this.name = "PremierPublicError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.publicMessage = publicMessage;
  }
}

export interface SanitizedExternalError {
  readonly code: string;
  readonly publicMessage: string;
  readonly correlationId: string;
  readonly httpStatus: number;
}

/**
 * Strip `stack`, `cause`, `pcMap`, and internal messages from any non-`PremierPublicError` before sending on external wire.
 */
export function sanitizeExternalError(err: unknown, correlationId: string): SanitizedExternalError {
  if (err instanceof PremierPublicError) {
    return {
      code: err.code,
      publicMessage: redactErrorString(err.publicMessage, 256),
      correlationId,
      httpStatus: err.httpStatus,
    };
  }
  return {
    code: "PREMIER_E_INTERNAL",
    publicMessage: "An internal error occurred",
    correlationId,
    httpStatus: 500,
  };
}

// --- 6. Container / Outbound SSRF Guard (ADR-0013 §2.6) ---

export interface OutboundGuardPolicy {
  readonly allowedHosts: readonly string[];
  readonly allowedPorts?: readonly number[];
  readonly allowedMethods?: readonly string[];
  readonly allowHttp?: boolean;
}

function parseIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0[xX][0-9a-fA-F]*$/.test(part)) {
    const digits = part.slice(2);
    if (digits.length === 0) return 0; // WHATWG URL treats bare `0x` as 0!
    const n = parseInt(digits, 16);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const n = parseInt(part, 8);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (/^(?:0|[1-9]\d*)$/.test(part)) {
    const n = Number(part);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * Parse ANY WHATWG / POSIX `inet_aton` IPv4 literal:
 * - 4-part dotted (`127.0.0.1`, octal `0177.0.0.1`, hex `0x7f.0.0.1`)
 * - 3-part (`127.0.1`), 2-part (`127.1`), or single-integer (`2130706433`, `0x7f000001`).
 */
function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const n = parseIpv4Part(p);
    if (n === null) return null;
    nums.push(n);
  }
  let v32 = 0;
  if (nums.length === 1) {
    if (nums[0] > 0xffff_ffff) return null;
    v32 = nums[0];
  } else if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xff_ffff) return null;
    v32 = nums[0] * 0x100_0000 + nums[1];
  } else if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    v32 = nums[0] * 0x100_0000 + nums[1] * 0x1_0000 + nums[2];
  } else {
    if (nums.some((n) => n > 0xff)) return null;
    v32 = nums[0] * 0x100_0000 + nums[1] * 0x1_0000 + nums[2] * 0x100 + nums[3];
  }
  return [(v32 >>> 24) & 0xff, (v32 >>> 16) & 0xff, (v32 >>> 8) & 0xff, v32 & 0xff];
}

function isBlockedIpv4(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 IETF, 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay anycast
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved & broadcast
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const inner = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!inner.includes(":")) return null;
  const parts = inner.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string, allowEmbeddedV4: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".") && allowEmbeddedV4 && i === tokens.length - 1) {
        const v4 = parseIpv4Octets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parseSide(parts[0], parts.length === 1);
  const right = parts.length === 2 ? parseSide(parts[1], true) : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(v6: number[]): boolean {
  // 0000::/8 (unassigned + unspecified :: + loopback ::1 + IPv4-compatible ::/96 + IPv4-mapped ::ffff:0:0/96 + IPv4-translated ::ffff:0:0:0/96)
  if ((v6[0] & 0xff00) === 0x0000) return true;
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0) return true;
  // 64:ff9b:1::/48 (RFC 8215 NAT64 local-use prefix)
  if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0x0001) return true;
  // 100::/64 (RFC 6666 discard-only)
  if (v6[0] === 0x0100 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0) return true;
  // 2001::/32 (Teredo tunneling)
  if (v6[0] === 0x2001 && v6[1] === 0x0000) return true;
  // 2001:2::/48 (RFC 5180 benchmarking)
  if (v6[0] === 0x2001 && v6[1] === 0x0002 && v6[2] === 0x0000) return true;
  // 2001:db8::/32 (documentation)
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true;
  // 2001:10::/28 & 2001:20::/28 (ORCHID / ORCHIDv2)
  if (v6[0] === 0x2001 && ((v6[1] & 0xfff0) === 0x0010 || (v6[1] & 0xfff0) === 0x0020)) return true;
  // 2002::/16 (RFC 3056 / 7526 6to4)
  if (v6[0] === 0x2002) return true;
  // 3fff::/20 (RFC 9637 documentation)
  if (v6[0] === 0x3fff && v6[1] <= 0x0fff) return true;
  // 5f00::/16 (RFC 9602 SRv6 SIDs)
  if (v6[0] === 0x5f00) return true;
  // fc00::/7 (Unique Local Addresses)
  if ((v6[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((v6[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Deprecated site-local)
  if ((v6[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((v6[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function isPrivateOrReservedIp(hostname: string): boolean {
  if (typeof hostname !== "string") return true;
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed) return true;
  // Any IPv6 zone identifier (e.g. fe80::1%eth0, [fe80::1%25eth0]) is strictly link-local/interface-scoped -> block!
  if (trimmed.includes("%")) return true;
  const h = trimmed.replace(/\.+$/, "");
  if (!h || h.includes("..")) return true;
  if (
    h === "localhost" ||
    h === "localhost.localdomain" ||
    h === "ip6-localhost" ||
    h === "ip6-loopback" ||
    h === "metadata.goog" ||
    h.endsWith(".metadata.goog") ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "metadata" ||
    h === "instance-data"
  ) {
    return true;
  }
  const v4 = parseIpv4Octets(h);
  if (v4) return isBlockedIpv4(v4);
  const v6 = expandIpv6Groups(h);
  if (v6) return isBlockedIpv6(v6);
  // Fail closed on bracketed or colon-containing malformed IP literals
  if (h.includes(":") || h.startsWith("[") || h.endsWith("]")) return true;
  return false;
}

/**
 * Validate an outbound Container / Dynamic Worker HTTP request against ADR-0013 §2.6 SSRF rules:
 * domain/port/method allowlist, mandatory `redirect: "manual"`, comprehensive IPv4/IPv6/tunnel/CGNAT/link-local blocklist,
 * DNS-rebinding `resolvedIps` validation, zero credentials in URL, and `SNI === Host` check.
 */
export function validateOutboundUrl(
  rawUrl: string,
  policy: OutboundGuardPolicy,
  opts: { method?: string; redirect?: RequestRedirect; sniHost?: string; resolvedIps?: readonly string[] } = {},
): { ok: true; url: URL; host: string; port: number } | { ok: false; code: string; message: string } {
  if (typeof rawUrl !== "string" || /[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, code: "PREMIER_E_SSRF_URL", message: "Invalid outbound URL" };
  }
  if (opts.redirect !== "manual") {
    return { ok: false, code: "PREMIER_E_SSRF_REDIRECT", message: 'Outbound requests MUST explicitly set redirect: "manual" to prevent 302 credential exfiltration' };
  }
  const method = (opts.method ?? "GET").toUpperCase();
  if (policy.allowedMethods && policy.allowedMethods.length > 0) {
    const allowedM = policy.allowedMethods.map((m) => m.toUpperCase());
    if (!allowedM.includes(method)) {
      return { ok: false, code: "PREMIER_E_SSRF_METHOD", message: `HTTP method "${method}" is not allowlisted` };
    }
  }
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, code: "PREMIER_E_SSRF_URL", message: "Malformed outbound URL" };
  }
  const allowedSchemes = policy.allowHttp ? new Set(["https:", "http:"]) : new Set(["https:"]);
  if (!allowedSchemes.has(u.protocol)) {
    return { ok: false, code: "PREMIER_E_SSRF_SCHEME", message: `Outbound scheme "${u.protocol}" is forbidden` };
  }
  if (u.username !== "" || u.password !== "") {
    return { ok: false, code: "PREMIER_E_SSRF_CREDENTIALS", message: "URL userinfo credentials are forbidden" };
  }
  const rawHost = u.hostname.toLowerCase();
  if (!rawHost || rawHost.includes("..")) {
    return { ok: false, code: "PREMIER_E_SSRF_URL", message: "Invalid outbound hostname" };
  }
  const host = rawHost.replace(/\.+$/, "");
  if (!host || isPrivateOrReservedIp(host)) {
    return { ok: false, code: "PREMIER_E_SSRF_PRIVATE_IP", message: `Outbound target "${host}" is a blocked private/reserved address` };
  }
  if (opts.resolvedIps !== undefined) {
    if (!Array.isArray(opts.resolvedIps) || opts.resolvedIps.length === 0) {
      return { ok: false, code: "PREMIER_E_SSRF_DNS_REBIND", message: "DNS resolution returned no valid IP addresses" };
    }
    for (const ip of opts.resolvedIps) {
      if (typeof ip !== "string" || !ip.trim()) {
        return { ok: false, code: "PREMIER_E_SSRF_DNS_REBIND", message: "Empty or invalid resolved IP" };
      }
      const normIp = ip.trim().toLowerCase();
      if (isPrivateOrReservedIp(normIp)) {
        return { ok: false, code: "PREMIER_E_SSRF_DNS_REBIND", message: `Resolved IP "${ip}" is in a blocked private/reserved range` };
      }
      // Every resolved IP MUST parse as a valid public IPv4 or IPv6 address (fail closed on garbage/zone strings!)
      if (!parseIpv4Octets(normIp) && !expandIpv6Groups(normIp)) {
        return { ok: false, code: "PREMIER_E_SSRF_DNS_REBIND", message: `Resolved IP "${ip}" is not a valid IP address` };
      }
    }
  }
  if (opts.sniHost !== undefined) {
    const rawSni = opts.sniHost.trim().toLowerCase();
    if (rawSni.includes("..")) {
      return { ok: false, code: "PREMIER_E_SSRF_SNI_MISMATCH", message: `Invalid TLS SNI "${rawSni}"` };
    }
    const sni = rawSni.replace(/\.+$/, "");
    if (sni !== host) {
      return { ok: false, code: "PREMIER_E_SSRF_SNI_MISMATCH", message: `TLS SNI "${sni}" does not match Host "${host}"` };
    }
  }
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  const allowedPorts = policy.allowedPorts ?? [443];
  if (!allowedPorts.includes(port)) {
    return { ok: false, code: "PREMIER_E_SSRF_PORT", message: `Port ${port} is not allowlisted` };
  }
  const allowedHosts = new Set(
    policy.allowedHosts
      .map((h) => h.trim().toLowerCase())
      .filter((h) => !h.includes(".."))
      .map((h) => h.replace(/\.+$/, "")),
  );
  if (!allowedHosts.has(host)) {
    return { ok: false, code: "PREMIER_E_SSRF_HOST", message: `Host "${host}" is not in outbound allowlist` };
  }
  return { ok: true, url: u, host, port };
}

export { toHex };
