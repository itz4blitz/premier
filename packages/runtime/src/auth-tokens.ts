// SPDX-License-Identifier: MIT OR Apache-2.0
// Credential verification runs before any cell lookup.
import { SealedRef } from "@premierdev/core";
import { freezePrincipal, type AuthResolver, type PrincipalContext } from "./security.ts";
import { readCapped } from "./webhooks-shared.ts";
import type { Jurisdiction } from "./spillover.ts";

export interface AuthScope {
  readonly tenantId: string;
  readonly jurisdiction: Jurisdiction;
}
export interface Grants {
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
}
export interface AuthContext extends AuthScope, Grants {
  readonly method: "session" | "apiKey" | "jwt" | "cfAccess" | "schedule" | "sealedRef";
  readonly subjectId: string;
  readonly sessionId: string | null;
  readonly authEpoch: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export class AuthError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(httpStatus: number, code: string) {
    super(code);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
export function unauthorized(): never { throw new AuthError(401, "PREMIER_E_UNAUTHENTICATED"); }
export function forbidden(code = "PREMIER_E_FORBIDDEN"): never { throw new AuthError(403, code); }
export function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id) && id.trim() === id;
}
export function checkScope(expected: AuthScope, actual: AuthScope) {
  if (actual.tenantId !== expected.tenantId || actual.jurisdiction !== expected.jurisdiction) forbidden();
}
export function grants(values: readonly string[]) {
  if (!Array.isArray(values) || values.length > 128 || !Array.from(values).every(validId)) forbidden();
  return Object.freeze([...new Set<string>(values)]);
}
export function freezeAuth(a: AuthContext): AuthContext {
  if (!validId(a.subjectId) || !validId(a.tenantId) || !Number.isSafeInteger(a.authEpoch) || a.authEpoch < 0 ||
      !Number.isSafeInteger(a.issuedAtMs) || !Number.isSafeInteger(a.expiresAtMs) || a.expiresAtMs <= a.issuedAtMs) unauthorized();
  return Object.freeze({ ...a, roles: grants(a.roles), scopes: grants(a.scopes) });
}

export const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export function b64(bytes: Uint8Array) {
  let bin = "";
  for (const ch of bytes) bin += String.fromCharCode(ch);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function parse64(text: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) unauthorized();
  const bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
  if (b64(bytes) !== text) unauthorized();
  return bytes;
}
const kidPattern = /^[A-Za-z0-9_-]{1,64}$/;

export interface SessionKeys {
  readonly activeKid: string;
  readonly keys: Readonly<Record<string, Uint8Array>>;
}

interface SessionRoute extends AuthScope {
  readonly subjectId: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
}

export function cookieCipher(scope: AuthScope, ring: SessionKeys) {
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [kid, raw] of Object.entries(ring.keys)) {
    if (!kidPattern.test(kid) || !(raw instanceof Uint8Array) || raw.length !== 32) forbidden();
    keys.set(kid, new Uint8Array(raw));
  }
  const kid = ring.activeKid;
  if (!keys.has(kid)) forbidden();
  const key = (id: string) => crypto.subtle.importKey("raw", keys.get(id) ?? unauthorized(), "AES-GCM", false, ["encrypt", "decrypt"]);
  const params = (iv: Uint8Array<ArrayBuffer>, id: string) => ({
    name: "AES-GCM", iv, additionalData: utf8.encode(JSON.stringify([scope.tenantId, scope.jurisdiction, "session-v1", id])),
  });
  return {
    async seal(route: SessionRoute) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt(params(iv, kid), await key(kid), utf8.encode(JSON.stringify(route)));
      return new SealedRef<SessionRoute>([kid, b64(iv), b64(new Uint8Array(ct))].join("."));
    },
    async open(token: string, now: number): Promise<SessionRoute> {
      try {
        const pieces = token.split(".");
        if (token.length > 3900 || pieces.length !== 3) unauthorized();
        const [id, nonce, ciphertext] = pieces;
        const iv = parse64(nonce);
        if (iv.length !== 12) unauthorized();
        const plain = await crypto.subtle.decrypt(params(iv, id), await key(id), parse64(ciphertext));
        const route = JSON.parse(decoder.decode(plain)) as SessionRoute;
        checkScope(scope, route);
        if (!validId(route.subjectId) || !validId(route.sessionId) || !Number.isSafeInteger(route.expiresAtMs) ||
            route.expiresAtMs <= now) unauthorized();
        return route;
      } catch { unauthorized(); }
    },
  };
}

type Algorithm = "EdDSA" | "ES256" | "RS256";
export interface OidcOptions {
  issuer: string;
  jwksUri: string;
  audience: string;
  tenantId: string;
  allowedAlgs: readonly Algorithm[];
  /** A dedicated, tenant-pinned Cloudflare Access audience may omit the tid claim. */
  access?: boolean;
  fetch?: typeof globalThis.fetch;
}

// An AuthResolver alone does not establish its issuer, algorithm or header restrictions.
const verifiedIssuers = new WeakMap<AuthResolver, { tenantId: string; access: boolean }>();
export function pinResolver(resolver: AuthResolver | undefined, tenantId: string, access: boolean) {
  if (!resolver) return;
  const policy = verifiedIssuers.get(resolver);
  if (policy?.tenantId !== tenantId || policy.access !== access) forbidden();
}

async function importPublic(jwk: JsonWebKey, alg: Algorithm) {
  if (jwk.d || jwk.k || jwk.use !== undefined && jwk.use !== "sig" ||
      jwk.alg !== undefined && jwk.alg !== alg || jwk.key_ops && !jwk.key_ops.includes("verify")) unauthorized();
  if (alg === "EdDSA" && jwk.kty === "OKP" && jwk.crv === "Ed25519") {
    return crypto.subtle.importKey("jwk", jwk, "Ed25519", false, ["verify"]);
  }
  if (alg === "ES256" && jwk.kty === "EC" && jwk.crv === "P-256") {
    return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  }
  if (alg === "RS256" && jwk.kty === "RSA") {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if ((key.algorithm as RsaKeyAlgorithm).modulusLength >= 2048) return key;
  }
  unauthorized();
}

/** One resolver per configured issuer and audience. Neither the URL nor the algorithm comes from the caller. */
export function createOidcResolver(options: OidcOptions): AuthResolver {
  const { issuer, audience, tenantId, access = false, fetch: fetcher = globalThis.fetch } = options;
  const url = new URL(options.jwksUri);
  const algorithms = new Set(options.allowedAlgs);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !validId(issuer) || !validId(audience) ||
      !validId(tenantId) || !algorithms.size || [...algorithms].some(a => !["EdDSA", "ES256", "RS256"].includes(a))) forbidden();
  const kidRe = /^[A-Za-z0-9._-]{1,64}$/;
  let current = new Map<string, JsonWebKey>();
  let expires = 0, nextRefresh = 0;
  let pending: Promise<void> | undefined;
  async function refresh(now: number) {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const load = async () => {
        const res = await fetcher(url.href, { redirect: "error", signal: abort.signal, credentials: "omit" });
        if (!res.ok || res.redirected) unauthorized();
        const data = JSON.parse(decoder.decode(await readCapped(res.body, 65_536)));
        if (!Array.isArray(data.keys)) unauthorized();
        const set = new Map<string, JsonWebKey>();
        for (const jwk of data.keys) {
          if (!jwk || typeof jwk.kid !== "string" || !kidRe.test(jwk.kid)) continue;
          if (set.has(jwk.kid)) unauthorized();
          set.set(jwk.kid, jwk);
        }
        return set;
      };
      current = await Promise.race([load(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { abort.abort(); reject(new Error("JWKS timeout")); }, 3000);
      })]);
      expires = now + 900_000;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  const resolver: AuthResolver = {
    async resolve(req, now = Date.now()): Promise<PrincipalContext | null> {
      try {
        const raw = access ? req.headers.get("cf-access-jwt-assertion") :
          /^Bearer ([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
        if (!raw || raw.length > 16_384 || !Number.isSafeInteger(now)) return null;
        const parts = raw.split(".");
        if (parts.length !== 3) return null;
        const h = JSON.parse(decoder.decode(parse64(parts[0])));
        const p = JSON.parse(decoder.decode(parse64(parts[1])));
        const sig = parse64(parts[2]);
        if (!h || !p || ["jku", "x5u", "jwk", "crit", "b64", "x5c"].some(k => Object.hasOwn(h, k)) ||
            typeof h.kid !== "string" || !kidRe.test(h.kid) || !algorithms.has(h.alg) ||
            p.iss !== issuer || !validId(p.sub) || (p.tid !== tenantId && !(access && p.tid === undefined)) ||
            !(p.aud === audience || Array.isArray(p.aud) && p.aud.includes(audience)) ||
            !Number.isSafeInteger(p.exp) || !Number.isSafeInteger(p.iat) || p.exp - p.iat > 300 ||
            p.exp * 1000 <= now || p.iat * 1000 > now ||
            p.nbf !== undefined && (!Number.isSafeInteger(p.nbf) || p.nbf * 1000 > now)) return null;
        if (now >= expires || !current.has(h.kid)) {
          if (!pending && now >= nextRefresh) {
            nextRefresh = now + 5000;
            pending = refresh(now);
          }
          await pending;
        }
        const jwk = current.get(h.kid);
        if (!jwk || now >= expires) return null;
        const key = await importPublic(jwk, h.alg);
        const algorithm = h.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : key.algorithm.name;
        if (!await crypto.subtle.verify(algorithm, key, sig, utf8.encode(parts[0] + "." + parts[1]))) return null;
        return freezePrincipal({
          tenantId, principalId: p.sub, authMethod: access ? "cf_access" : "jwt",
          roles: grants(p.roles ?? []), scopes: grants(p.scopes ?? p.scope?.split(/\s+/).filter(Boolean) ?? []),
          issuedAtMs: p.iat * 1000, expiresAtMs: p.exp * 1000, authEpoch: p.ep ?? 0,
          ...(validId(p.sid) && { sessionId: p.sid }),
        });
      } catch { return null; }
    },
  };
  verifiedIssuers.set(resolver, { tenantId, access });
  return Object.freeze(resolver);
}
