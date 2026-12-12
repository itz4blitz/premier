// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0030. Edge authentication and host-only lifecycle operations.
import type { SealedRef } from "@premierdev/core";
import { sealRef, sha256Hex, verifySealedRef, type KeyRing, type SealedRefAad } from "./crypto.ts";
import { authorizeMethodCall, freezePrincipal, type AuthPolicy, type AuthResolver } from "./security.ts";
import { constantTimeEqual, normalizeJurisdiction } from "./spillover.ts";
import type { ChannelAuthContext } from "./channel.ts";
import { readCapped } from "./webhooks-shared.ts";
import type { VerifiedWebhook } from "./webhooks-inbound.ts";
import type { ApiKeyCell, UserSessionCell, RateLimit } from "./auth-cells.ts";
import {
  AuthError, b64, checkScope, cookieCipher, forbidden, freezeAuth, grants, pinResolver, unauthorized, utf8, validId,
  type AuthContext, type AuthScope, type Grants, type SessionKeys,
} from "./auth-tokens.ts";

export { ApiKeyCell, UserSessionCell, revokeExecution, type RateLimit, type KeyGrant, type RevocationTargets } from "./auth-cells.ts";
export {
  AuthError, createOidcResolver, type AuthContext, type AuthScope, type SessionKeys, type OidcOptions, type Grants,
} from "./auth-tokens.ts";

type Port<T, K extends keyof T> = {
  [P in K]: T[P] extends (...args: infer Args) => infer R ? (...args: Args) => R | Promise<R> : never;
};
type Users = Port<UserSessionCell, "session" | "createSession" | "logout" | "checkIdentity" | "registerLease" |
  "linkKey" | "unlinkKey" | "checkKey" | "provision" | "revokeAll"> & Pick<UserSessionCell, "scope" | "subjectId">;
type Keys = Port<ApiKeyCell, "store" | "verify" | "revoke"> & Pick<ApiKeyCell, "scope" | "prefix">;
export type CapabilityBinding = Omit<SealedRefAad, "tenantId" | "jurisdiction">;

export interface AuthOptions extends AuthScope {
  clock?: { now(): number };
  sessionKeys?: SessionKeys;
  capabilityKeys?: KeyRing;
  allowedOrigins?: readonly string[];
  /** Host-owned routes. Resolve only dedicated control cells in the configured jurisdiction. */
  user(subjectId: string, scope: AuthScope): Users;
  keys?(prefix: string, scope: AuthScope): Keys;
  oidc?: AuthResolver;
  access?: AuthResolver;
}

export interface RoutePolicy {
  policy?: AuthPolicy;
  /** Set on every operation that can change state, even when the transport uses GET. */
  mutating?: boolean;
  allowUnauthenticatedMutation?: boolean;
  revocationCheck?: boolean;
  /** Close over host-loaded resource attributes. */
  when?: (auth: AuthContext) => boolean | Promise<boolean>;
}

const sidName = "__Host-premier_sid";
const attributes = "; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=";
const jurisdictionCode = { global: "gl", eu: "eu", fedramp: "fr" };
const keyPattern = /^prm_live_(gl|eu|fr)_([A-Za-z0-9_-]{8})_([A-Za-z0-9_-]{43})$/;
const readOnly = (req: Request) => req.method === "GET" || req.method === "HEAD";

function pinned(o: AuthScope) {
  if (!validId(o.tenantId) || normalizeJurisdiction(o.jurisdiction) !== o.jurisdiction) forbidden();
  return Object.freeze({ tenantId: o.tenantId, jurisdiction: o.jurisdiction });
}

function resolveUser(route: AuthOptions["user"], scope: AuthScope, id: string) {
  const cell = route(id, scope);
  checkScope(scope, cell.scope);
  if (id !== cell.subjectId) forbidden();
  return cell;
}

function checkBrowser(req: Request, allowed: Set<string>) {
  const upgrade = req.headers.get("upgrade")?.split(",").some(value => value.trim().toLowerCase() === "websocket");
  if (readOnly(req) && !upgrade) return;
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (!origin || !allowed.has(origin) || site !== null && site !== "same-origin") forbidden("PREMIER_E_ORIGIN");
  const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!readOnly(req) && contentType !== "application/json" && req.headers.get("x-premier-rpc") !== "1") {
    forbidden("PREMIER_E_CSRF");
  }
}

function withoutCredentials(req: Request) {
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) {
    if (/^(x-premier-|premier-|cf-access-)/.test(name) || ["cookie", "authorization", "x-api-key"].includes(name)) {
      headers.delete(name);
    }
  }
  return new Request(req, { headers });
}

function failure(error: unknown) {
  if (!(error instanceof AuthError)) throw error;
  return Response.json({ code: error.code }, { status: error.httpStatus, headers: { "cache-control": "no-store" } });
}

export function createAuthProvider(options: AuthOptions) {
  const scope = pinned(options);
  const { clock = Date, user, keys, oidc, access, capabilityKeys } = options;
  pinResolver(oidc, scope.tenantId, false);
  pinResolver(access, scope.tenantId, true);
  const cipher = options.sessionKeys && cookieCipher(scope, options.sessionKeys);
  const origins = new Set(options.allowedOrigins);
  for (const value of origins) {
    const url = new URL(value);
    if (url.origin !== value || url.protocol !== "https:") forbidden("PREMIER_E_ORIGIN");
  }
  const code = jurisdictionCode[scope.jurisdiction];
  const cache = new Map<string, { auth: AuthContext; expiresAt: number }>();
  const verified = new WeakSet<AuthContext>();
  const local = (id: string) => resolveUser(user, scope, id);
  function keyCell(prefix: string) {
    if (!keys) forbidden();
    const cell = keys(prefix, scope);
    checkScope(scope, cell.scope);
    if (prefix !== cell.prefix) unauthorized();
    return cell;
  }
  function trust(auth: AuthContext) {
    checkScope(scope, auth);
    const now = clock.now();
    if (!Number.isSafeInteger(now) || auth.expiresAtMs <= now || auth.issuedAtMs > now) unauthorized();
    const frozen = freezeAuth(auth);
    verified.add(frozen);
    return frozen;
  }
  function assertIssued(auth: AuthContext) {
    if (!verified.has(auth) || auth.expiresAtMs <= clock.now()) unauthorized();
  }
  function expiry(ttlMs: number) {
    const exp = clock.now() + ttlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || !Number.isSafeInteger(exp)) forbidden();
    return exp;
  }

  async function resolveKey(token: string, now: number) {
    const match = keyPattern.exec(token);
    if (!keys || !match || match[1] !== code) unauthorized();
    const hash = await sha256Hex(utf8.encode(token));
    const cached = cache.get(hash);
    if (cached) {
      cache.delete(hash);
      if (cached.expiresAt > clock.now()) {
        cache.set(hash, cached);
        return cached.auth;
      }
    }
    const { auth, limited } = await keyCell(match[2]).verify(hash, scope);
    checkScope(scope, auth);
    if (auth.method !== "apiKey" || auth.sessionId !== hash) unauthorized();
    await local(auth.subjectId).checkKey(auth);
    if (!limited && now + 1000 > clock.now()) {
      while (cache.size >= 2000) cache.delete(cache.keys().next().value!);
      cache.set(hash, { auth: freezeAuth(auth), expiresAt: Math.min(auth.expiresAtMs, now + 1000) });
    }
    return auth;
  }

  async function resolve(req: Request, revocationCheck: boolean) {
    const now = clock.now();
    const bearer = req.headers.get("authorization");
    const assertion = access && req.headers.has("cf-access-jwt-assertion");
    if (assertion && bearer !== null) unauthorized();
    if (bearer !== null || assertion) {
      const token = /^Bearer ([^\s,]+)$/i.exec(bearer ?? "")?.[1];
      if (!assertion && !token) unauthorized();
      if (token?.startsWith("prm_live_")) return trust(await resolveKey(token, now));
      const principal = await (assertion ? access : oidc)?.resolve(req, now);
      if (!principal || principal.tenantId !== scope.tenantId || principal.authMethod !== (assertion ? "cf_access" : "jwt") ||
          !validId(principal.principalId) || principal.issuedAtMs > now || principal.expiresAtMs <= now ||
          principal.expiresAtMs - principal.issuedAtMs > 300_000) unauthorized();
      const authEpoch = revocationCheck ? await local(principal.principalId).checkIdentity(principal.issuedAtMs) : principal.authEpoch;
      return trust({
        ...scope, subjectId: principal.principalId, sessionId: principal.sessionId ?? null, authEpoch,
        roles: principal.roles, scopes: principal.scopes, issuedAtMs: principal.issuedAtMs, expiresAtMs: principal.expiresAtMs,
        method: assertion ? "cfAccess" : "jwt",
      });
    }
    const cookies = req.headers.get("cookie")?.split(";").map(c => c.trim()).filter(c => c.startsWith(sidName + "="));
    if (!cipher || cookies?.length !== 1) unauthorized();
    checkBrowser(req, origins);
    const route = await cipher.open(cookies[0].slice(sidName.length + 1), now);
    const auth = await local(route.subjectId).session(route.sessionId);
    if (auth.method !== "session" || auth.subjectId !== route.subjectId || auth.sessionId !== route.sessionId ||
        auth.expiresAtMs !== route.expiresAtMs) unauthorized();
    return trust(auth);
  }

  async function authorize(req: Request, rule: RoutePolicy) {
    if (!rule.policy || rule.policy === "internal") forbidden("PREMIER_E306");
    if (rule.mutating && readOnly(req)) forbidden("PREMIER_E_METHOD");
    if (rule.policy === "public") {
      if (rule.when || (!readOnly(req) && rule.allowUnauthenticatedMutation !== true)) forbidden("PREMIER_E317");
      return null;
    }
    const auth = await resolve(req, rule.revocationCheck === true);
    const decision = authorizeMethodCall({
      policy: rule.policy, targetTenantId: scope.tenantId, nowMs: clock.now(),
      principal: freezePrincipal({
        ...auth, principalId: auth.subjectId, sessionId: auth.sessionId ?? undefined,
        authMethod: auth.method === "apiKey" ? "api_key" : auth.method === "cfAccess" ? "cf_access" :
          auth.method === "jwt" ? "jwt" : "custom",
      }),
    });
    if (!decision.ok) forbidden(decision.code);
    if (rule.when && await rule.when(auth) !== true) forbidden();
    assertIssued(auth);
    return auth;
  }

  return Object.freeze({
    get cachedKeys() { return cache.size; },
    async require(req: Request, rule: RoutePolicy) {
      return await authorize(req, rule) ?? unauthorized();
    },
    async handle(req: Request, rule: RoutePolicy,
      handler: (clean: Request, props: Readonly<{ auth: AuthContext | null }>) => Response | Promise<Response>) {
      let auth: AuthContext | null;
      try { auth = await authorize(req, rule); } catch (error) { return failure(error); }
      return handler(withoutCredentials(req), Object.freeze({ auth }));
    },
    async createSession(subjectId: string, ttlMs: number) {
      if (!cipher || !validId(subjectId)) forbidden();
      const expiresAtMs = expiry(ttlMs);
      const auth = await local(subjectId).createSession(expiresAtMs);
      checkScope(scope, auth);
      if (auth.subjectId !== subjectId || !auth.sessionId || auth.expiresAtMs !== expiresAtMs) unauthorized();
      const ref = await cipher.seal({ ...scope, subjectId, sessionId: auth.sessionId, expiresAtMs });
      return { setCookie: sidName + "=" + ref.token + attributes + Math.floor(ttlMs / 1000), expiresAtMs };
    },
    async logout(auth: AuthContext) {
      assertIssued(auth);
      if (auth.method !== "session" || !auth.sessionId) forbidden();
      await local(auth.subjectId).logout(auth.sessionId);
      return sidName + "=" + attributes + "0";
    },
    async issueKey(auth: AuthContext, requested: readonly string[], ttlMs: number, rateLimit?: RateLimit) {
      assertIssued(auth);
      if (!keys) forbidden();
      const prefix = b64(crypto.getRandomValues(new Uint8Array(6)));
      const token = `prm_live_${code}_${prefix}_${b64(crypto.getRandomValues(new Uint8Array(32)))}`;
      const hash = await sha256Hex(utf8.encode(token));
      const owner = local(auth.subjectId);
      const grant = await owner.linkKey(auth, prefix, hash, grants(requested), expiry(ttlMs));
      checkScope(scope, grant);
      try {
        await keyCell(prefix).store(hash, { ...grant, rateLimit });
        return token;
      } catch (error) {
        await owner.unlinkKey(hash);
        throw error;
      }
    },
    async revokeKey(auth: AuthContext) {
      assertIssued(auth);
      if (auth.method !== "apiKey" || !auth.sessionId) forbidden();
      await local(auth.subjectId).unlinkKey(auth.sessionId);
      cache.delete(auth.sessionId);
    },
    /** Internal capability only. The signed payload contains no secrets and cannot authenticate HTTP requests. */
    async delegate(auth: AuthContext, binding: CapabilityBinding, requested: readonly string[], ttlMs: number) {
      assertIssued(auth);
      const scopes = grants(requested);
      if (!capabilityKeys || auth.method !== "session" || !auth.sessionId ||
          !scopes.length || scopes.some(s => !auth.scopes.includes(s))) forbidden();
      const expiresAtMs = Math.min(expiry(ttlMs), auth.expiresAtMs);
      const payload = freezeAuth({ ...auth, scopes, roles: [], method: "sealedRef", expiresAtMs });
      return sealRef(payload, { keyRing: capabilityKeys, aad: { ...binding, ...scope }, expiresAtMs });
    },
    async openCapability(ref: SealedRef<AuthContext>, binding: CapabilityBinding) {
      if (!capabilityKeys) forbidden();
      let delegated: AuthContext;
      try {
        delegated = await verifySealedRef(ref, {
          keyRing: capabilityKeys, expectedAad: { ...binding, ...scope }, nowMs: clock.now(),
        });
      } catch { unauthorized(); }
      checkScope(scope, delegated);
      if (delegated.method !== "sealedRef" || !delegated.sessionId) unauthorized();
      const session = await local(delegated.subjectId).session(delegated.sessionId);
      if (session.authEpoch !== delegated.authEpoch || delegated.scopes.some(s => !session.scopes.includes(s))) unauthorized();
      return trust(delegated);
    },
    async channel(auth: AuthContext, channelId: string): Promise<ChannelAuthContext> {
      assertIssued(auth);
      if (!auth.sessionId) unauthorized();
      const until = await local(auth.subjectId).registerLease(auth, channelId);
      return {
        ...scope, principalId: auth.subjectId, sessionId: auth.sessionId, authEpoch: auth.authEpoch,
        kind: auth.method === "apiKey" ? "apikey" : "user", authExpMs: Math.min(auth.expiresAtMs, until),
      };
    },
  });
}

export interface DirectoryOptions extends AuthScope {
  user: AuthOptions["user"];
}

/** Pass events here from a verified inbound webhook dispatcher, never directly from a client. */
export async function onIdentityRevoked(options: DirectoryOptions, event: VerifiedWebhook<{ subjectId: string }>) {
  const scope = pinned(options);
  checkScope(scope, event);
  const id = event.payload.subjectId;
  if (!validId(id)) forbidden();
  await resolveUser(options.user, scope, id).revokeAll(true);
}

/** A tenant-pinned SCIM Users endpoint for provisioning, replacement and deactivation. */
export function createScimHandler(options: DirectoryOptions & { bearerHash: string }) {
  const scope = pinned(options);
  if (!/^[a-f0-9]{64}$/.test(options.bearerHash)) forbidden();
  const expected = utf8.encode(options.bearerHash);
  return async (req: Request) => {
    try {
      const raw = /^Bearer ([^\s,]{16,1024})$/i.exec(req.headers.get("authorization") ?? "")?.[1];
      if (!raw || !constantTimeEqual(utf8.encode(await sha256Hex(utf8.encode(raw))), expected)) unauthorized();
      const match = /^\/Users(?:\/([^/]+))?$/.exec(new URL(req.url).pathname);
      if (!match || !["DELETE", "POST", "PUT", "PATCH"].includes(req.method) ||
          (req.method === "POST") !== !match[1]) return new Response(null, { status: 404 });
      let body: Record<string, unknown> = {};
      if (req.method !== "DELETE") {
        try {
          body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readCapped(req.body, 65_536)));
        } catch { throw new AuthError(400, "PREMIER_E_SCIM_INPUT"); }
        if (!body || Array.isArray(body) || typeof body !== "object" ||
            body.tenantId !== undefined && body.tenantId !== scope.tenantId ||
            body.jurisdiction !== undefined && body.jurisdiction !== scope.jurisdiction) forbidden();
      }
      const id = match[1] ?? body.id ?? body.externalId;
      if (!validId(id) || body.id !== undefined && body.id !== id) forbidden();
      if (req.method === "PATCH") {
        const ops = body.Operations;
        if (!Array.isArray(ops) || ops.length !== 1 || ops[0]?.op?.toLowerCase?.() !== "replace" ||
            ops[0]?.path !== "active" || ops[0]?.value !== false) throw new AuthError(400, "PREMIER_E_SCIM_INPUT");
        body.active = false;
      }
      if (req.method === "DELETE" || body.active === false) {
        await resolveUser(options.user, scope, id).revokeAll(true);
        return new Response(null, { status: 204 });
      }
      if (body.active !== true) throw new AuthError(400, "PREMIER_E_SCIM_INPUT");
      const input: Grants = {
        roles: grants((body.roles ?? []) as string[]), scopes: grants((body.scopes ?? []) as string[]),
      };
      await resolveUser(options.user, scope, id).provision(input);
      return Response.json({ id, active: true }, {
        status: req.method === "POST" ? 201 : 200, headers: { "content-type": "application/scim+json" },
      });
    } catch (error) { return failure(error); }
  };
}
