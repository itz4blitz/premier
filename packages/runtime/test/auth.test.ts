// SPDX-License-Identifier: MIT OR Apache-2.0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createMockCloudflareDoState, createTestRuntime } from "../../testing/src/index.ts";
import { PremierChannelHub } from "../src/channel.ts";
import { createJwtAuthResolver } from "../src/security.ts";
import { sha256Hex } from "../src/crypto.ts";
import {
  ApiKeyCell, UserSessionCell, createAuthProvider, createScimHandler, createOidcResolver, revokeExecution,
  type AuthOptions, type RevocationTargets,
} from "../src/auth.ts";

const origin = "https://app.example";
const scope = { tenantId: "acme", jurisdiction: "eu" as const };
const permissions = { roles: ["admin"], scopes: ["read", "write"] };
const settings = { ...scope, allowedOrigins: [origin],
  sessionKeys: { activeKid: "k1", keys: { k1: crypto.getRandomValues(new Uint8Array(32)) } } };
const request = (headers: Record<string, string>, method = "GET") => new Request(origin + "/rpc", { headers, method });
const bearer = (token: string) => request({ authorization: "Bearer " + token });
const authRule = { policy: "authenticated" as const };
const unauthorized = { httpStatus: 401 };
const forbidden = { httpStatus: 403 };

async function fixture(t: TestContext, targets: Partial<RevocationTargets> = {}) {
  const rt = await createTestRuntime({ ...scope, doId: "users/acme/u" });
  const kt = await createTestRuntime({ ...scope, doId: "keys/acme/a" });
  t.after(() => { rt.close(); kt.close(); });
  let shard: ApiKeyCell | undefined;
  let reads = 0;
  const keys = (prefix: string) => {
    reads++;
    return shard ??= new ApiKeyCell(kt.runtime, prefix);
  };
  const delivery: RevocationTargets = {
    kick() {}, cancel() {}, suspend() {},
    revokeKey: (prefix, hash) => keys(prefix).revoke(hash),
    ...targets,
  };
  let user = new UserSessionCell(rt.runtime, "u", delivery);
  user.provision(permissions);
  const config: AuthOptions = {
    capabilityKeys: { activeKid: "cap", keys: { cap: crypto.getRandomValues(new Uint8Array(32)) } },
    ...settings, clock: rt.clock, keys,
    user: (id) => { reads++; assert.equal(id, "u"); return user; },
  };
  const provider = createAuthProvider(config);
  const session = await provider.createSession("u", 60_000);
  const cookie = session.setCookie.split(";")[0];
  const req = request({ cookie });
  const auth = await provider.require(req, authRule);
  reads = 0;
  return {
    rt, kt, config, provider, auth, session, cookie, req, get user() { return user; }, get reads() { return reads; },
    async restart() { await rt.simulateEviction(); user = new UserSessionCell(rt.runtime, "u", delivery); },
  };
}

test("session cookies are opaque, tenant-bound, rotatable, and checked before domain routing", async t => {
  const f = await fixture(t);
  assert.match(f.session.setCookie, /^__Host-premier_sid=.+; HttpOnly; Secure; Path=\/; SameSite=Lax; Max-Age=60$/);
  assert.ok(!f.cookie.includes(f.auth.sessionId!));
  assert.ok(Object.isFrozen(f.auth) && Object.isFrozen(f.auth.scopes));
  assert.equal(f.auth.subjectId, "u");
  assert.equal(f.auth.method, "session");
  const alternative = createAuthProvider({ ...f.config, tenantId: "different" });
  await assert.rejects(alternative.require(f.req, authRule), unauthorized);
  await assert.rejects(f.provider.require(request({ cookie: f.cookie + "; " + f.cookie }), authRule), unauthorized);
  await assert.rejects(f.provider.require(request({ cookie: f.cookie + "a" }), authRule), unauthorized);
  assert.equal(f.reads, 0);
  const rolled = createAuthProvider({ ...f.config, sessionKeys: {
    activeKid: "k2", keys: { ...settings.sessionKeys.keys, k2: crypto.getRandomValues(new Uint8Array(32)) },
  } });
  await f.restart();
  assert.equal((await rolled.require(f.req, authRule)).sessionId, f.auth.sessionId);
  await f.rt.clock.advance("1m");
  await assert.rejects(rolled.require(f.req, authRule), unauthorized);
});

test("cookie mutations and WebSocket upgrades enforce origin and fetch metadata before any lookup", async t => {
  const f = await fixture(t);
  const rpc = { cookie: f.cookie, origin, "x-premier-rpc": "1" };
  for (const req of [
    request({ cookie: f.cookie }, "POST"), request({ cookie: f.cookie, origin }, "POST"),
    request({ ...rpc, origin: "https://app.example.attacker.invalid" }, "POST"),
    request({ ...rpc, "sec-fetch-site": "cross-site" }, "POST"),
    request({ cookie: f.cookie, upgrade: "websocket" }),
    request({ cookie: f.cookie, origin: "null", upgrade: "websocket" }),
  ]) await assert.rejects(f.provider.require(req, authRule), forbidden);
  await assert.rejects(f.provider.require(f.req, { ...authRule, mutating: true }), forbidden);
  assert.equal(f.reads, 0);
  assert.equal((await f.provider.require(request(rpc, "POST"), authRule)).subjectId, "u");
  assert.equal((await f.provider.require(request({ cookie: f.cookie, origin, upgrade: "websocket" }), authRule)).subjectId, "u");
});

test("policy enforcement strips client identity, checks scopes and host attributes, and defaults to denial", async t => {
  const f = await fixture(t);
  const req = request({ cookie: f.cookie, "x-premier-tenant": "other", "cf-access-jwt-assertion": "fake" });
  const handler = () => new Response("unexpected");
  assert.equal((await f.provider.handle(req, {}, handler)).status, 403);
  assert.equal((await f.provider.handle(request({}, "POST"), { policy: "public" }, handler)).status, 403);
  assert.equal((await f.provider.handle(request({}, "POST"), { policy: "public", allowUnauthenticatedMutation: true },
    () => new Response(null, { status: 204 }))).status, 204);
  assert.equal((await f.provider.handle(bearer("invalid"), authRule, handler)).status, 401);
  await assert.rejects(f.provider.require(req, { policy: { roles: ["staff"] } }), forbidden);
  await assert.rejects(f.provider.require(req, { policy: { scopes: ["manage"] } }), forbidden);
  await assert.rejects(f.provider.require(req, { ...authRule, when: () => false }), forbidden);
  const res = await f.provider.handle(req, {
    policy: { roles: ["admin"], scopes: ["read"] }, when: auth => auth.subjectId === "u",
  }, (clean, props) => {
    assert.equal(clean.headers.get("x-premier-tenant"), null);
    assert.equal(clean.headers.get("cf-access-jwt-assertion"), null);
    assert.equal(clean.headers.get("cookie"), null);
    assert.ok(Object.isFrozen(props));
    return Response.json(props.auth?.tenantId);
  });
  assert.equal(await res.json(), "acme");
});

test("API keys are hash-only, prefix collisions miss the bounded positive cache, and privileges cannot grow", async t => {
  const f = await fixture(t);
  await assert.rejects(f.provider.issueKey(f.auth, ["superuser"], 30_000), forbidden);
  const token = await f.provider.issueKey(f.auth, ["read"], 30_000);
  assert.match(token, /^prm_live_eu_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(f.kt.storage.all("SELECT * FROM _api_keys")).includes(token));
  const key = await f.provider.require(bearer(token), { policy: { scopes: ["read"] } });
  assert.deepEqual(key.roles, []);
  const reads = f.reads;
  await assert.rejects(f.provider.require(bearer(token), { policy: { scopes: ["write"] } }), forbidden);
  await assert.rejects(f.provider.require(bearer(token.replace("_eu_", "_gl_")), authRule), unauthorized);
  await assert.rejects(f.provider.require(bearer("prm_live_eu_bad"), authRule), unauthorized);
  assert.equal(f.reads, reads);
  for (let i = 0; i < 50; i++) {
    const suffix = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await assert.rejects(f.provider.require(bearer(token.slice(0, -43) + suffix), authRule), unauthorized);
  }
  assert.equal(f.provider.cachedKeys, 1);
  await f.provider.revokeKey(key);
  await assert.rejects(f.provider.require(bearer(token), authRule), unauthorized);
  assert.equal(f.provider.cachedKeys, 0);
});

test("SCIM deprovision fences sessions, leases, keys, delegated schedules and tracked executions across eviction", async t => {
  const kicked: string[] = [], cancelled: string[] = [], suspended: string[] = [];
  const f = await fixture(t, {
    kick: (channel, uid, sid, epoch) => { kicked.push([channel, uid, sid, epoch].join(":")); },
    cancel: (cell, execution) => { cancelled.push(cell + "/" + execution); },
    suspend: id => { suspended.push(id); },
  });
  const token = await f.provider.issueKey(f.auth, ["read"], 30_000);
  await f.provider.require(bearer(token), authRule);
  const channel = await f.provider.channel(f.auth, "chat");
  assert.equal(channel.sessionId, f.auth.sessionId);
  f.user.registerExecution(f.auth, "exec", "workflow");
  f.user.registerSchedule(f.auth, "daily", ["read"], "user");
  f.user.registerSchedule(f.auth, "weekly", ["read"], "tenant");
  const secret = crypto.randomUUID();
  const scim = createScimHandler({ ...f.config, bearerHash: await sha256Hex(new TextEncoder().encode(secret)) });
  const patch = (id: string, body: unknown, key: string = secret) => scim(new Request(origin + "/Users/" + id, {
    method: "PATCH", headers: { authorization: "Bearer " + key, "content-type": "application/scim+json" },
    body: JSON.stringify(body),
  }));
  const deactivate = { Operations: [{ op: "replace", path: "active", value: false }] };
  assert.equal((await patch("u", deactivate, crypto.randomUUID())).status, 401);
  assert.equal((await patch("u", { ...deactivate, tenantId: "other" })).status, 403);
  assert.equal((await patch("u", deactivate)).status, 204);
  assert.equal((await patch("u", deactivate)).status, 204);
  await assert.rejects(f.provider.require(f.req, authRule), unauthorized);
  await assert.rejects(f.provider.channel(f.auth, "chat"), unauthorized);
  assert.throws(() => f.user.registerExecution(f.auth, "escape", "workflow"), unauthorized);
  await f.restart();
  await f.rt.clock.advance("1s");
  await assert.rejects(f.provider.require(bearer(token), authRule), unauthorized);
  assert.deepEqual(kicked, ["chat:u:" + f.auth.sessionId + ":" + (f.auth.authEpoch + 1)]);
  assert.deepEqual(cancelled, ["workflow/exec"]);
  assert.deepEqual(suspended, ["daily"]);
  assert.equal(f.user.schedule("weekly").method, "schedule");
  assert.throws(() => f.user.schedule("daily"), unauthorized);
  f.user.provision(permissions);
  await assert.rejects(f.provider.require(f.req, authRule), unauthorized);
  const fresh = await f.provider.createSession("u", 5000);
  assert.ok(fresh.setCookie !== f.session.setCookie);
});

test("deprovision before start survives cancellation delivery, workflow cell eviction and retry", async t => {
  await using workflow = await createTestRuntime({ ...scope, doId: "orders" });
  const cancel = (id: string) => revokeExecution(workflow.runtime, scope, id);
  const f = await fixture(t, { cancel(cell, id) {
    assert.equal(cell, "orders");
    cancel(id);
  } });
  const start = (id: string) => workflow.runtime.startExecution(id, {
    $kind: "premier.compiled", name: "order", bundleHash: "v1", inputSlot: null, exTable: [], meta: {},
    step: () => ({ kind: "RETURN" }),
  }, {});
  f.user.registerExecution(f.auth, "early", "orders");
  f.user.registerExecution(f.auth, "late", "orders");
  start("early");
  f.user.revokeAll(true);
  await f.rt.runtime.alarm();
  assert.equal(f.rt.storage.all("SELECT * FROM _premier_outbox").length, 0);
  assert.equal(workflow.storage.get("SELECT status FROM _premier_fibers WHERE execution_id='early'")?.status, "CANCELLING");
  await workflow.simulateEviction();
  assert.throws(() => start("late"), /PREMIER_E_EXECUTION_REVOKED/);
  assert.equal(workflow.runtime.getExecutionState("late"), null);
  cancel("late");
  assert.throws(() => start("late"), /PREMIER_E_EXECUTION_REVOKED/);
  assert.throws(() => revokeExecution(workflow.runtime, { ...scope, tenantId: "other" }, "fresh"), forbidden);
  assert.throws(() => revokeExecution(workflow.runtime, { ...scope, jurisdiction: "global" }, "fresh"), forbidden);
  start("fresh");
});

test("execution admission cannot bypass the hard cap and single-session logout refuses later renewals", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 256; i++) f.user.registerExecution(f.auth, "e" + i, "wf");
  f.user.registerExecution(f.auth, "e0", "wf");
  assert.throws(() => f.user.registerExecution(f.auth, "next", "wf"), { code: "ERR_USER_ACTIVE_EXECUTION_LIMIT", httpStatus: 429 });
  f.user.unregisterExecution("e0", "wf");
  f.user.registerExecution(f.auth, "next", "wf");
  assert.throws(() => f.user.registerSchedule(f.auth, "bad", ["elevated"], "user"), forbidden);
  assert.match(await f.provider.logout(f.auth), /Max-Age=0/);
  await assert.rejects(f.provider.require(f.req, authRule), unauthorized);
  await assert.rejects(f.provider.channel(f.auth, "late"), unauthorized);
});

test("pinned asymmetric JWT verification coalesces JWKS refreshes and ignores unconfigured Access headers", async t => {
  const f = await fixture(t);
  const now = Math.floor(f.rt.clock.now() / 1000);
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", pair.publicKey), kid: "current", alg: "EdDSA" };
  const issuer = "https://issuer.example";
  const body = { tid: "acme", sub: "u", iat: now, exp: now + 300, iss: issuer, aud: "app", scope: "read" };
  const header = { alg: "EdDSA", kid: "current" };
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const sign = async (h: object, claims: object = body) => {
    const input = enc(h) + "." + enc(claims);
    const sig = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(input));
    return input + "." + Buffer.from(sig).toString("base64url");
  };
  const good = await sign(header);
  const assertion = request({ "cf-access-jwt-assertion": good });
  await assert.rejects(f.provider.require(assertion, authRule), unauthorized);
  let fetches = 0;
  const config = {
    issuer, jwksUri: issuer + "/keys", audience: "app", tenantId: "acme", allowedAlgs: ["EdDSA"] as const,
    fetch: async () => { fetches++; return Response.json({ keys: [jwk] }); },
  };
  const oidc = createOidcResolver(config);
  const external = createAuthProvider({ ...f.config, oidc, access: createOidcResolver({ ...config, access: true }) });
  for (const h of [{ ...header, alg: "none" }, { ...header, alg: "HS256" }, { ...header, jwk },
    { ...header, kid: "../secret" }, { ...header, jku: issuer }, { ...header, x5u: issuer }]) {
    await assert.rejects(external.require(bearer(await sign(h)), authRule), unauthorized);
  }
  for (const claims of [{ ...body, exp: now }, { ...body, exp: now + 301 }, { ...body, iss: "wrong" },
    { ...body, tid: "other" }, { ...body, aud: "other" }]) {
    await assert.rejects(external.require(bearer(await sign(header, claims)), authRule), unauthorized);
  }
  assert.equal(fetches, 0);
  assert.equal(f.reads, 0);
  const results = await Promise.all(Array.from({ length: 12 }, () => external.require(bearer(good), authRule)));
  assert.equal(results[0].method, "jwt");
  assert.equal(fetches, 1);
  const wrongKid = await sign({ ...header, kid: "unknown" });
  await assert.rejects(external.require(bearer(wrongKid), authRule), unauthorized);
  assert.equal(fetches, 1);
  assert.equal((await external.require(assertion, authRule)).method, "cfAccess");
  f.user.revokeAll();
  await assert.rejects(external.require(bearer(good), { ...authRule, revocationCheck: true }), unauthorized);
});

test("host configuration rejects a shared-secret resolver and fails closed when tenant routing is wrong", async t => {
  const f = await fixture(t);
  assert.throws(() => createAuthProvider({ ...f.config,
    oidc: createJwtAuthResolver({ keyRing: f.config.capabilityKeys! }),
  }), forbidden);
  const wrong = createAuthProvider({ ...f.config, tenantId: "other" });
  await assert.rejects(wrong.createSession("u", 30_000), forbidden);
  assert.equal(f.rt.storage.get("SELECT count(*) n FROM _session_records")?.n, 1);
  const secret = crypto.randomUUID();
  const scim = createScimHandler({ ...f.config, jurisdiction: "global", bearerHash: await sha256Hex(new TextEncoder().encode(secret)) });
  assert.equal((await scim(new Request(origin + "/Users/u", {
    method: "DELETE", headers: { authorization: "Bearer " + secret },
  }))).status, 403);
  assert.equal((await f.provider.require(f.req, authRule)).subjectId, "u");
  assert.throws(() => new UserSessionCell(f.rt.runtime, "other", {
    kick() {}, cancel() {}, suspend() {}, revokeKey() {},
  }), forbidden);
});

test("internal capabilities cannot change operation, increase scope or outlive a revocation epoch", async t => {
  const f = await fixture(t);
  const binding = { workflowId: "billing", executionId: "charge", stepSeq: 1, purpose: "settle" };
  await assert.rejects(f.provider.delegate(f.auth, binding, ["admin"], 5000), forbidden);
  const cap = await f.provider.delegate(f.auth, binding, ["read"], 5000);
  const limited = await f.provider.openCapability(cap, binding);
  assert.deepEqual(limited.scopes, ["read"]);
  assert.deepEqual(limited.roles, []);
  assert.equal(limited.method, "sealedRef");
  await assert.rejects(f.provider.openCapability(cap, { ...binding, stepSeq: 2 }), unauthorized);
  await assert.rejects(f.provider.require(bearer(cap.token), authRule), unauthorized);
  f.user.revokeAll();
  await assert.rejects(f.provider.openCapability(cap, binding), unauthorized);
});

test("a rate-limited API key never bypasses the persisted GCRA check via cache", async t => {
  const f = await fixture(t);
  const token = await f.provider.issueKey(f.auth, ["read"], 30_000, { burst: 1, emissionMs: 1000 });
  await f.provider.require(bearer(token), authRule);
  assert.equal(f.provider.cachedKeys, 0);
  await assert.rejects(f.provider.require(bearer(token), authRule), { httpStatus: 429 });
  await f.kt.clock.advance("1s");
  await f.rt.clock.advance("1s");
  assert.equal((await f.provider.require(bearer(token), authRule)).subjectId, "u");
});

test("a failed channel kick retries after eviction, closes an idle socket and preserves a newer login", async t => {
  const state = createMockCloudflareDoState();
  t.after(() => state.close());
  const channelCell = await createTestRuntime({ ...scope, doId: "chat" });
  t.after(() => channelCell.close());
  const hub = new PremierChannelHub({ actorName: "chat", state, storage: channelCell.runtime.storage, clock: channelCell.clock });
  let attempts = 0;
  const f = await fixture(t, { kick: (_cell, user, sid, minEpoch) => {
    if (++attempts === 1) throw new Error("offline");
    hub.kick(user, sid, minEpoch);
  } });
  const old = state.createMockSocket(), fresh = state.createMockSocket();
  const channel = await f.provider.channel(f.auth, "chat");
  hub.acceptConnection(old, channel);
  f.user.revokeAll();
  await f.rt.runtime.alarm();
  assert.equal(attempts, 1);
  assert.equal(old.closed, false);
  await f.restart();
  const session = await f.provider.createSession("u", 30_000);
  const auth = await f.provider.require(request({ cookie: session.setCookie.split(";")[0] }), authRule);
  hub.acceptConnection(fresh, await f.provider.channel(auth, "chat"));
  await f.rt.clock.advance("1s");
  assert.equal(old.closed, true);
  assert.equal(fresh.closed, false);
  assert.throws(() => hub.acceptConnection(state.createMockSocket(), channel), { code: "PREMIER_E_SESSION_REVOKED" });
});

test("workerd reconstructs a user control cell, decrypts its session and rejects it after logout", async t => {
  const worker = `
    import { PremierCellRuntime, createWorkerdStorageAdapter } from "../src/index.ts";
    import { approvalDemo } from "../../../apps/demo/src/generated/demo.compiled.ts";
    import { UserSessionCell, createAuthProvider, revokeExecution } from "../src/auth.ts";
    const binding = { tenantId: "shop", jurisdiction: "global" };
    export class Orders {
      constructor(ctx) { this.storage = createWorkerdStorageAdapter(ctx.storage); }
      fetch(req) {
        const runtime = new PremierCellRuntime({ ...binding, storage: this.storage, clock: Date, doId: "orders" });
        if (req.method === "POST") {
          revokeExecution(runtime, binding, "delayed");
          return new Response(null, { status: 204 });
        }
        try {
          runtime.startExecution("delayed", approvalDemo, { orderId: "delayed", amountCents: 1 });
          return new Response("started");
        } catch (error) {
          if (!String(error).includes("PREMIER_E_EXECUTION_REVOKED")) throw error;
          return new Response("denied", { status: 403 });
        }
      }
    }
    const sessionKeys = { activeKid: "a", keys: { a: new Uint8Array(${JSON.stringify([...crypto.getRandomValues(new Uint8Array(32))])}) } };
    export class Users {
      constructor(ctx) { this.storage = createWorkerdStorageAdapter(ctx.storage); }
      async fetch(req) {
        const runtime = new PremierCellRuntime({ ...binding, storage: this.storage, clock: Date, doId: "user-1" });
        const user = new UserSessionCell(runtime, "u", {});
        const provider = createAuthProvider({ ...binding, sessionKeys, user: () => user, allowedOrigins: ["https://app.example"] });
        if (new URL(req.url).pathname === "/fixture") {
          user.provision({ roles: ["buyer"], scopes: ["shop"] });
          return new Response((await provider.createSession("u", 60_000)).setCookie);
        }
        return provider.handle(req, { policy: { roles: ["buyer"] } }, async (_, { auth }) => {
          if (req.method === "POST") await provider.logout(auth);
          return new Response(auth.subjectId);
        });
      }
    }
    export default { fetch(req, env) {
      const ns = new URL(req.url).pathname === "/delayed" ? env.ORDERS : env.USERS;
      return ns.get(ns.idFromName("u")).fetch(req);
    } };
  `;
  const bundle = await build({
    stdin: { contents: worker, resolveDir: import.meta.dirname },
    bundle: true, write: false, format: "esm", platform: "neutral", target: "esnext", external: ["node:*"],
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "auth.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-12-08", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { USERS: { className: "Users", useSQLite: true }, ORDERS: { className: "Orders", useSQLite: true } },
  }));
  t.after(() => mf.dispose());
  const issued = await mf.dispatchFetch(origin + "/fixture");
  const body = await issued.text();
  assert.equal(issued.status, 200, body.slice(0, 400));
  const headers = { cookie: body.split(";")[0], origin, "x-premier-rpc": "1" };
  assert.equal(await (await mf.dispatchFetch(origin, { headers })).text(), "u");
  assert.equal((await mf.dispatchFetch(origin, { headers, method: "POST" })).status, 200);
  assert.equal((await mf.dispatchFetch(origin, { headers })).status, 401);
  assert.equal((await mf.dispatchFetch(origin + "/delayed", { method: "POST" })).status, 204);
  const denied = await mf.dispatchFetch(origin + "/delayed");
  assert.equal(denied.status, 403, (await denied.text()).slice(0, 600));
});
