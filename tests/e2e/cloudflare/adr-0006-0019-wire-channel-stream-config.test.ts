// SPDX-License-Identifier: MIT OR Apache-2.0
/**
 * ADR-0006 & ADR-0019 End-to-End Verification:
 *   1. Compiled `premier.schema<T>()` -> Dual `StandardSchemaV1` & `StandardJSONSchemaV1`
 *      (draft-2020-12, draft-07, openapi-3.0, UnsupportedJsonSchemaTypeError, cyclic wire guard) + `PREMIER_E304`.
 *   2. 1-RTT HTTP Batch Promise Pipelining (`client.pipe(...).ref(...)` -> `$premierPipeRef`),
 *      resolved-arg `authorize` re-check, prototype-pollution block, `maxJsonDepth` & `redactErrors`.
 *   3. Hibernatable WebSocket `channel` v2 (`setWebSocketAutoResponse`, single-use tickets, CSWSH Origin check,
 *      2 KiB attachment cap, Dual-Gate inbound/outbound revocation + `4401` refresh, bounded SQLite ring buffer,
 *      `<epoch>:<seq>` cursors, `gap_resync`, `4008`/`4013`/`4029`/`4500`, and `ActorSocketPool`).
 *   4. Stateless Edge Worker `stream` protocol: WS credit-based backpressure + timeout + automatic SSE fallback
 *      (`ByteLengthQueuingStrategy`) + HMAC-signed `POST /__premier/stream/cancel`.
 *   5. `premier.config.ts` (`defineConfig`), `cf` 1.0 `cloudflare.config.ts` & legacy `wrangler.jsonc` synthesis,
 *      container `maxInstances` guardrail, and `premier build --json` deterministic exit codes (`0`/`2`/`4`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  createPremierSchema,
  premier,
  UnsupportedJsonSchemaTypeError,
  type PremierSchema,
} from "../../../packages/core/src/index.ts";
import { createPremierClient, PremierRpcError } from "../../../packages/client/src/index.ts";
import { ActorSocketPool, type ClientWebSocketLike } from "../../../packages/client/src/channel.ts";
import { createStreamClient } from "../../../packages/client/src/stream.ts";
import {
  createPremierCellClass,
  createPremierStreamHandler,
  PremierChannelHub,
  WS_CLOSE,
  type ChannelWebSocketLike,
} from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { resolveCompilerBinary, synthesizeProjectConfig, validatePremierConfig } from "../../../packages/cli/src/index.ts";
import { compileSource } from "../compiler/harness.ts";

// Make `premier` available globally for compiled modules that reference it ambiently
(globalThis as Record<string, unknown>).premier = premier;

interface MockWsPair {
  server: ChannelWebSocketLike & { closed?: { code?: number; reason?: string }; sent: Array<string | Uint8Array> };
  client: ClientWebSocketLike & { sent: string[]; closed?: { code?: number; reason?: string } };
  open(): void;
}

function createMockWsPair(hub: PremierChannelHub): MockWsPair {
  let attachment: unknown = null;
  const clientListeners: Record<string, Array<(ev: any) => void>> = { open: [], message: [], close: [], error: [] };
  const serverSent: Array<string | Uint8Array> = [];
  const clientSent: string[] = [];
  let state = 0; // CONNECTING

  const server: MockWsPair["server"] = {
    sent: serverSent,
    send(data) {
      serverSent.push(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      if (state === 1) {
        const payload = typeof data === "string" ? data : new Uint8Array(data instanceof ArrayBuffer ? data : data);
        for (const fn of clientListeners.message) fn({ data: payload });
      }
    },
    close(code, reason) {
      if (state === 3) return;
      state = 3;
      server.closed = { code, reason };
      client.closed = { code, reason };
      for (const fn of clientListeners.close) fn({ code, reason });
    },
    serializeAttachment(v) {
      attachment = JSON.parse(JSON.stringify(v));
    },
    deserializeAttachment() {
      return attachment ? JSON.parse(JSON.stringify(attachment)) : null;
    },
  };

  const client: MockWsPair["client"] = {
    sent: clientSent,
    get readyState() {
      return state;
    },
    send(data: string) {
      clientSent.push(data);
      void hub.handleMessage(server, data);
    },
    close(code, reason) {
      if (state === 3) return;
      state = 3;
      client.closed = { code, reason };
      server.closed = { code, reason };
      for (const fn of clientListeners.close) fn({ code, reason });
    },
    addEventListener(type, fn) {
      clientListeners[type].push(fn);
    },
  };

  return {
    server,
    client,
    open() {
      state = 1;
      for (const fn of clientListeners.open) fn({});
    },
  };
}

test("ADR-0006: compiled premier.schema<T>() dual StandardSchemaV1 + StandardJSONSchemaV1 & PREMIER_E304", async () => {
  const { mod, envelope } = await compileSource(`
    interface User {
      id: string;
      age: number;
      createdAt: Date;
      homepage: URL;
      avatar: Uint8Array;
      role?: "admin" | "member";
    }
    export const UserSchema = premier.schema<User>();
    export const MapSchema = premier.schema<Map<string, number>>();
  `);
  assert.ok(mod, JSON.stringify(envelope.diagnostics));
  const UserSchema = mod!.UserSchema as unknown as PremierSchema;
  const MapSchema = mod!.MapSchema as unknown as PremierSchema;

  assert.equal(UserSchema["~standard"].vendor, "premier");
  assert.equal(UserSchema["~standard"].version, 1);

  // Valid payload passes synchronously
  const valid = {
    id: "u_1",
    age: 34,
    createdAt: new Date("2026-12-10T00:00:00Z"),
    homepage: new URL("https://premier.dev"),
    avatar: new Uint8Array([1, 2, 3]),
    role: "admin",
  };
  const okRes = UserSchema["~standard"].validate(valid);
  assert.equal(okRes.issues, undefined);
  assert.deepEqual(okRes.value, valid);

  // ISO string / URI string / base64 string wire forms also validate cleanly
  const wireOk = UserSchema["~standard"].validate({
    id: "u_2",
    age: 28,
    createdAt: "2026-12-10T12:34:56Z",
    homepage: "https://premier.dev/docs",
    avatar: "AQID",
  });
  assert.equal(wireOk.issues, undefined);

  // Invalid fields report exact paths
  const badRes = UserSchema["~standard"].validate({
    id: 123,
    age: Number.NaN,
    createdAt: "not-a-date",
    homepage: "not-a-url",
    avatar: "!!!not-base64!!!",
    role: "superadmin",
  });
  assert.ok(badRes.issues && badRes.issues.length >= 5, JSON.stringify(badRes));
  const paths = badRes.issues.map((i) => i.path?.join("."));
  assert.ok(paths.includes("id"));
  assert.ok(paths.includes("age"));
  assert.ok(paths.includes("createdAt"));
  assert.ok(paths.includes("homepage"));
  assert.ok(paths.includes("role"));

  // Cyclic object graph rejected
  const cyc: Record<string, unknown> = { id: "u", age: 1, createdAt: "2026-12-10", homepage: "https://a.co", avatar: "AQID" };
  cyc.self = cyc;
  const cycSchema = premier.schema({ k: "object", p: [{ n: "self", s: { k: "unknown" } }] });
  const cycRes = cycSchema["~standard"].validate(cyc);
  assert.ok(cycRes.issues?.some((i) => i.message.includes("PREMIER_E_CYCLIC_WIRE")), JSON.stringify(cycRes));

  // All 3 Standard JSON Schema v1.1 targets
  const d2020 = UserSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
  assert.equal(d2020.$schema, "https://json-schema.org/draft/2020-12/schema");
  const props2020 = d2020.properties as Record<string, Record<string, unknown>>;
  assert.equal(props2020.createdAt.format, "date-time");
  assert.equal(props2020.homepage.format, "uri");
  assert.equal(props2020.avatar.contentEncoding, "base64");

  const d07 = UserSchema["~standard"].jsonSchema.output({ target: "draft-07" });
  assert.equal(d07.$schema, "http://json-schema.org/draft-07/schema#");

  const oas = UserSchema["~standard"].jsonSchema.input({ target: "openapi-3.0" });
  assert.equal(oas.$schema, undefined);
  assert.equal((oas.properties as Record<string, Record<string, unknown>>).avatar.format, "byte");

  // Unsupported target MUST throw Error
  assert.throws(() => UserSchema["~standard"].jsonSchema.input({ target: "draft-99" }), /Unsupported JSON Schema target/);

  // Non-JSON Storable type (`Map`) validates at runtime AND throws UnsupportedJsonSchemaTypeError for jsonSchema
  assert.equal(MapSchema["~standard"].validate(new Map([["a", 1]])).issues, undefined);
  assert.ok(MapSchema["~standard"].validate({ a: 1 }).issues);
  assert.throws(() => MapSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" }), UnsupportedJsonSchemaTypeError);

  // PREMIER_E304: TS `private`/`protected` methods & fields on `RpcTarget` are refused; `#private()` passes!
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-e304-"));
  try {
    const fBad = path.join(dir, "bad-rpc.ts");
    fs.writeFileSync(
      fBad,
      `export class MyRpc extends RpcTarget {
  private secretAdmin() { return "oops"; }
  protected internalKey = "k";
  public ok(): string { return "ok"; }
}
export const W = premier.durable({ name: "ok" }, async (ctx) => 1);
`,
    );
    const resBad = spawnSync(resolveCompilerBinary(), ["check", fBad, "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(resBad.stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.diagnostics.filter((d) => d.code === "PREMIER_E304").length, 2, JSON.stringify(parsed));

    const fGood = path.join(dir, "good-rpc.ts");
    fs.writeFileSync(
      fGood,
      `export class MyRpc extends RpcTarget {
  #secretAdmin() { return "safe"; }
  ok(): string { return this.#secretAdmin(); }
}
export const W = premier.durable({ name: "ok" }, async (ctx) => 1);
`,
    );
    const resGood = spawnSync(resolveCompilerBinary(), ["check", fGood, "--json"], { encoding: "utf8" });
    assert.equal(JSON.parse(resGood.stdout).ok, true, resGood.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0006: 1-RTT HTTP batch promise pipelining, resolved authz re-check, depth cap, and error redaction", async () => {
  const rt = await createTestRuntime();
  let ordersCalls = 0;
  const Cell = createPremierCellClass({
    workflows: [],
    dangerouslyAllowUnauthenticatedRpc: true,
    rpcLimits: { maxBatchCalls: 8, maxJsonDepth: 6, redactErrors: true },
    authorize: ({ method, args }) => {
      if (method === "getOrders" && (args as { userId?: string })?.userId === "forbidden-user") return false;
      return true;
    },
    methods: {
      getUser: (arg: unknown) => {
        const email = (arg as { email: string }).email;
        if (email === "fail@x") throw Object.assign(new Error("user lookup failed"), { code: "PREMIER_E_USER_MISSING" });
        if (email === "bad@x") return { id: "forbidden-user", meta: { org: "acme" } };
        return { id: "u_42", meta: { org: "acme" } };
      },
      getOrders: (arg: unknown) => {
        ordersCalls++;
        const a = arg as { userId: string; org: string };
        return [{ orderId: `ord_${a.userId}_${a.org}` }];
      },
      internalCrash: () => {
        throw new Error("SELECT * FROM secret_internal_table failed at line 99");
      },
    },
  });
  const cell = new Cell({ id: { name: "pipe-cell" }, storage: rt.storage, blockConcurrencyWhile: async (fn) => await fn() }, {});

  let fetchCount = 0;
  const client = createPremierClient({
    baseUrl: "https://cell.local",
    fetch: async (input, init) => {
      fetchCount++;
      return cell.fetch(new Request(input, init));
    },
  });

  // 1. 1-RTT Promise Pipelining: `getUser` -> `getOrders` in ONE HTTP POST!
  const u = client.pipe<{ id: string; meta: { org: string } }>("getUser", [{ email: "alice@premier.dev" }]);
  const o = client.pipe<Array<{ orderId: string }>>("getOrders", [{ userId: u.ref("id"), org: u.ref("meta", "org") }]);
  const [user, orders] = await Promise.all([u, o]);
  assert.equal(fetchCount, 1, "both pipelined calls must travel in 1 RTT");
  assert.deepEqual(user, { id: "u_42", meta: { org: "acme" } });
  assert.deepEqual(orders, [{ orderId: "ord_u_42_acme" }]);

  // 2. Upstream failure propagates PREMIER_E_PIPELINE_UPSTREAM without running downstream call!
  const beforeCalls = ordersCalls;
  const uFail = client.pipe("getUser", [{ email: "fail@x" }]);
  const oFail = client.pipe("getOrders", [{ userId: uFail.ref("id"), org: "acme" }]);
  const [r1, r2] = await Promise.allSettled([uFail, oFail]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.equal((r2.reason as PremierRpcError).code, "PREMIER_E_PIPELINE_UPSTREAM");
  assert.equal(ordersCalls, beforeCalls, "downstream call must not run when upstream failed");

  // 3. Resolved-arg authz re-check blocks pipelined smuggling of `forbidden-user`!
  const uBad = client.pipe("getUser", [{ email: "bad@x" }]);
  const oBad = client.pipe("getOrders", [{ userId: uBad.ref("id"), org: "acme" }]);
  const [, rBad] = await Promise.allSettled([uBad, oBad]);
  assert.equal(rBad.status, "rejected");
  assert.equal((rBad.reason as PremierRpcError).code, "PREMIER_E_FORBIDDEN");

  // 4. Prototype-pollution path segment `__proto__` refused!
  const uOk = client.pipe("getUser", [{ email: "alice@premier.dev" }]);
  const oProto = client.pipe("getOrders", [{ userId: uOk.ref("__proto__"), org: "acme" }]);
  const [, rProto] = await Promise.allSettled([uOk, oProto]);
  assert.equal(rProto.status, "rejected");
  assert.equal((rProto.reason as PremierRpcError).code, "PREMIER_E_PIPELINE_REF");

  // 5. `redactErrors: true` strips internal raw SQL error message & attaches structured UUID correlationId!
  await assert.rejects(
    client.call("internalCrash", [{}]),
    (err: unknown) => {
      assert.ok(err instanceof PremierRpcError);
      assert.equal(err.code, "PREMIER_E_INTERNAL");
      assert.equal(err.message, "Internal error");
      assert.ok(!err.message.includes("secret_internal_table"), err.message);
      assert.match(err.correlationId ?? "", /^[0-9a-f-]{36}$/i);
      return true;
    },
  );

  // 6. `maxJsonDepth: 6` rejects deeply nested batch body with 400 PREMIER_E_RPC_DEPTH!
  const deepRes = await cell.fetch(
    new Request("https://cell.local/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ id: 1, method: "getUser", args: { a: { b: { c: { d: { e: { f: 1 } } } } } } }]),
    }),
  );
  assert.equal(deepRes.status, 400);
  assert.equal(((await deepRes.json()) as { error: { code: string } }).error.code, "PREMIER_E_RPC_DEPTH");
});

test("channel ticket identity survives redemption, scope checks and hibernation", async () => {
  const { storage } = await createTestRuntime();
  const observed: unknown[] = [];
  const makeHub = () => new PremierChannelHub({
    storage, actorName: "room", state: {}, clock: { now: () => 1000 },
    requiredAuthFields: ["kind", "tenantId", "jurisdiction"],
    authorizeSubscribe(att) {
      observed.push([att.uid, att.k, att.tid, att.j]);
      return true;
    },
  });
  const hub = makeHub();
  const auth = {
    principalId: "client", sessionId: "session", authEpoch: 3, authExpMs: 50000,
    kind: "apikey" as const, tenantId: "org", jurisdiction: "eu",
  };
  await assert.rejects(hub.mintTicket("room", "42", { ...auth, tenantId: undefined }), { code: "PREMIER_E_UNAUTHORIZED" });
  const legacy = await hub.mintTicket("room", "42", auth);
  storage.run("UPDATE _premier_channel_tickets SET auth_scope = NULL");
  assert.equal(await hub.redeemTicket(legacy.ticket, "room", "42"), null);
  const { ticket } = await hub.mintTicket("room", "42", auth);
  const restored = await makeHub().redeemTicket(ticket, "room", "42");
  assert.deepEqual(restored, auth);
  const { server } = createMockWsPair(hub);
  hub.acceptConnection(server, restored!);
  await makeHub().handleMessage(server, JSON.stringify({ t: "sub", channel: "room", id: 1 }));
  assert.deepEqual(observed, [["client", "apikey", "org", "eu"]]);
});

test("ADR-0006 & ADR-0019: hibernatable WS channel v2 hub, Dual-Gate revocation, ring buffer, gap_resync & ActorSocketPool", async () => {
  const rt = await createTestRuntime();
  let now = 1_700_000_000_000;
  const clock = { now: () => now };
  const sockets: Array<ChannelWebSocketLike & { close(code?: number, reason?: string): void }> = [];
  let autoResp: unknown = null;
  const mockState = {
    id: { name: "room-42" },
    storage: rt.storage,
    blockConcurrencyWhile: async <T>(fn: () => Promise<T> | T) => await fn(),
    setWebSocketAutoResponse(pair: unknown) {
      autoResp = pair;
    },
    acceptWebSocket(ws: ChannelWebSocketLike & { close(code?: number, reason?: string): void }) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets;
    },
  };

  let refreshAllows = true;
  const Cell = createPremierCellClass({
    workflows: [],
    clock,
    dangerouslyAllowUnauthenticatedRpc: true,
    channels: {
      allowedOrigins: ["https://app.premier.dev"],
      defaultMaxEvents: 32,
      authenticate: (req) => {
        if (req.headers.get("authorization") === "Bearer valid-tok") {
          return { principalId: "user_1", sessionId: "sess_1", authEpoch: 1, authExpMs: now + 300_000 };
        }
        return null;
      },
      onAuthRefresh: (_att, tok) => {
        if (!refreshAllows || tok === "revoked") return { ok: false, revoked: true };
        return { ok: true, authExpMs: now + 360_000, leaseExpMs: now + 360_000, authEpoch: 1 };
      },
    },
  });
  const cell = new Cell(mockState, {});

  // 1. Zero-wake auto-response pair matches ADR-0019 §1.1 exact JSON frames
  assert.deepEqual(autoResp, { request: '{"t":"ping"}', response: '{"t":"pong"}' });

  // 2. Ticket endpoint mints single-use 30s ticket; 2nd redemption fails; CSWSH bad origin -> 403
  const ticketRes = await cell.fetch(
    new Request("https://cell.local/__premier/ch-ticket", {
      method: "POST",
      headers: { authorization: "Bearer valid-tok", "content-type": "application/json" },
      body: JSON.stringify({ actorKind: "room", actorId: "room-42" }),
    }),
  );
  assert.equal(ticketRes.status, 200);
  const { ticket } = (await ticketRes.json()) as { ticket: string; expiresAtMs: number };
  assert.ok(ticket.length >= 20);
  const auth1 = await cell.channels.redeemTicket(ticket, "room", "room-42");
  assert.equal(auth1?.principalId, "user_1");
  assert.equal(await cell.channels.redeemTicket(ticket, "room", "room-42"), null, "ticket must be single-use");

  const badOriginRes = await cell.fetch(
    new Request("https://cell.local/__premier/ch/room/room-42?v=2", {
      method: "GET",
      headers: { upgrade: "websocket", origin: "https://evil.example" },
    }),
  );
  assert.equal(badOriginRes.status, 403);

  // 3. Connect two sockets via ActorSocketPool (logical refcounting -> 1 physical WS!)
  const receivedA: unknown[] = [];
  const receivedB: unknown[] = [];
  const gaps: unknown[] = [];
  let createdWsCount = 0;
  let lastPair: MockWsPair | null = null;

  const pool = new ActorSocketPool({
    unsubGraceMs: 40,
    idleCloseMs: 60,
    pingIntervalMs: 0,
    refreshAuth: async () => "fresh-token",
    createWebSocket: () => {
      createdWsCount++;
      const pair = createMockWsPair(cell.channels);
      lastPair = pair;
      cell.channels.acceptConnection(pair.server, {
        principalId: "user_1",
        sessionId: "sess_1",
        authEpoch: 1,
        authExpMs: now + 300_000,
      });
      queueMicrotask(() => pair.open());
      return pair.client;
    },
  });

  const unsubA = pool.subscribe(
    { origin: "https://cell.local", actorKind: "room", actorId: "room-42" },
    { channel: "chat", onEvent: (e) => receivedA.push(e.payload), onGapResync: (g) => gaps.push(g) },
  );
  const unsubB = pool.subscribe(
    { origin: "https://cell.local", actorKind: "room", actorId: "room-42" },
    { channel: "chat", onEvent: (e) => receivedB.push(e.payload) },
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(createdWsCount, 1, "ActorSocketPool must multiplex logical subs onto 1 physical WS");
  assert.equal(pool.connectionCount(), 1);

  // Publish events -> both logical subscribers receive in order
  const pub1 = cell.channels.publish("chat", { text: "hello" });
  const pub2 = cell.channels.publish("chat", { text: "world" });
  assert.match(pub1.cursor, /^[0-9a-z]{8}:1$/);
  assert.match(pub2.cursor, /^[0-9a-z]{8}:2$/);
  assert.deepEqual(receivedA, [{ text: "hello" }, { text: "world" }]);
  assert.deepEqual(receivedB, [{ text: "hello" }, { text: "world" }]);

  // 4. In-band `4401 auth_required` + `auth_refresh` when within 60s of expiry!
  now += 250_000; // 50s left -> triggers 4401 prompt on outbound publish, pool auto-sends auth_refresh!
  cell.channels.publish("chat", { text: "near-expiry" });
  await new Promise((r) => setTimeout(r, 20));
  const attAfterRefresh = lastPair!.server.deserializeAttachment() as { exp: number };
  assert.ok(attAfterRefresh.exp > now + 300_000, "auth_refresh must extend socket lease cleanly");

  // 5. Bounded SQLite ring buffer eviction + `gap_resync` on stale `sinceCursor`!
  for (let i = 0; i < 80; i++) cell.channels.publish("chat", { i }, { maxEvents: 32 });
  const wm = cell.channels.getWatermark("chat");
  assert.ok(wm && wm.eventCount <= 64, `ring buffer must prune deterministically: ${JSON.stringify(wm)}`);

  // New socket subscribing with evicted `pub1.cursor` gets `gap_resync` WITHOUT dropping socket!
  const pairGap = createMockWsPair(cell.channels);
  cell.channels.acceptConnection(pairGap.server, {
    principalId: "user_2",
    sessionId: "sess_2",
    authEpoch: 2,
    authExpMs: now + 300_000,
  });
  pairGap.open();
  await cell.channels.handleMessage(
    pairGap.server,
    JSON.stringify({ t: "sub", id: 9, subId: "sg", channel: "chat", sinceCursor: pub1.cursor }),
  );
  const gapFrames = pairGap.server.sent.map((s) => JSON.parse(String(s)) as { t: string; reason?: string });
  assert.ok(gapFrames.some((f) => f.t === "gap_resync" && f.reason === "evicted_from_ring"), JSON.stringify(gapFrames));
  assert.ok(gapFrames.some((f) => f.t === "sub_ok"), JSON.stringify(gapFrames));
  assert.equal(pairGap.server.closed, undefined, "gap_resync must NOT drop the WebSocket");

  // 6. Dual-Gate Outbound Revocation: `kick("user_1", undefined, 2)` closes epoch-1 socket (`4003`),
  //    preserves epoch-2 `user_2` socket, and never pushes sensitive broadcasts to revoked listener!
  const revokedMsgsBefore = receivedA.length;
  cell.channels.kick("user_1", undefined, 2);
  assert.equal(lastPair!.server.closed?.code, WS_CLOSE.SESSION_REVOKED);
  assert.equal(pairGap.server.closed, undefined, "newer/other user socket must stay open");
  cell.channels.publish("chat", { secret: "post-revoke" });
  assert.equal(receivedA.length, revokedMsgsBefore, "revoked listener must receive ZERO post-revocation data");

  // 7. Inbound size cap (`4013`) & rate limit (`4029`)
  const pairBig = createMockWsPair(cell.channels);
  cell.channels.acceptConnection(pairBig.server, {
    principalId: "user_3",
    sessionId: "sess_3",
    authEpoch: 2,
    authExpMs: now + 300_000,
  });
  await cell.channels.handleMessage(pairBig.server, "x".repeat(70_000));
  assert.equal(pairBig.server.closed?.code, WS_CLOSE.PAYLOAD_TOO_LARGE);

  const pairRl = createMockWsPair(cell.channels);
  cell.channels.acceptConnection(pairRl.server, {
    principalId: "user_4",
    sessionId: "sess_4",
    authEpoch: 2,
    authExpMs: now + 300_000,
  });
  for (let i = 0; i < 61; i++) await cell.channels.handleMessage(pairRl.server, '{"t":"ping"}');
  assert.equal(pairRl.server.closed?.code, WS_CLOSE.RATE_LIMITED);

  // 8. `resetEpoch()` rotates epoch and closes active sockets with `4500 ActorReset`!
  const oldEpoch = cell.channels.getEpoch();
  const newEpoch = cell.channels.resetEpoch();
  assert.notEqual(newEpoch, oldEpoch);
  assert.equal((pairGap.server.closed as { code?: number } | undefined)?.code, WS_CLOSE.ACTOR_RESET);

  unsubA();
  unsubB();
  pool.closeAll();
});

test("ADR-0019: stateless Edge Worker stream protocol (WS credit backpressure + timeout + SSE fallback & signed cancel)", async () => {
  let producedCount = 0;
  let cancelledServer = false;
  const handler = createPremierStreamHandler({
    cancelSecret: "stream-hmac-secret-key-0123456789",
    backpressureTimeoutMs: 120,
    sseKeepaliveMs: 0,
    procedures: {
      "ai.tokens": async function* (input: { count: number }) {
        for (let i = 1; i <= input.count; i++) {
          producedCount = i;
          yield { token: `t${i}` };
        }
      },
      "ai.slow": async function* (_input, { signal }) {
        try {
          for (let i = 1; i <= 100; i++) {
            if (signal.aborted) break;
            yield { i };
            await new Promise((r) => setTimeout(r, 80));
          }
        } finally {
          if (signal.aborted) cancelledServer = true;
        }
      },
    },
  });

  // 1. WS credit-based backpressure: producer MUST stop at 4 credits until client replenishes!
  const wsFrames: Array<Record<string, unknown>> = [];
  const sess = handler.createWsSession({
    send(data) {
      wsFrames.push(JSON.parse(data) as Record<string, unknown>);
    },
  });
  producedCount = 0;
  sess.onMessage(JSON.stringify({ t: "open", sid: "s1", proc: "ai.tokens", input: { count: 10 }, credits: 4 }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(wsFrames.filter((f) => f.t === "chunk").length, 4, "must pause at exactly 4 credits");
  assert.equal(producedCount, 4, "producer iterator.next() must not outrun credit window");

  // Replenish 8 more credits -> receives remaining 6 chunks + final done!
  sess.onMessage(JSON.stringify({ t: "credit", sid: "s1", n: 8 }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(wsFrames.filter((f) => f.t === "chunk").length, 10);
  assert.ok(wsFrames.some((f) => f.t === "done" && f.sid === "s1"));

  // 2. Backpressure timeout aborts stalled consumer cleanly!
  const bpFrames: Array<Record<string, unknown>> = [];
  const bpSess = handler.createWsSession({
    send(data) {
      bpFrames.push(JSON.parse(data) as Record<string, unknown>);
    },
  });
  bpSess.onMessage(JSON.stringify({ t: "open", sid: "stalled", proc: "ai.tokens", input: { count: 20 }, credits: 4 }));
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(
    bpFrames.some((f) => f.t === "error" && f.code === "PREMIER_E_STREAM_BACKPRESSURE_TIMEOUT"),
    JSON.stringify(bpFrames),
  );

  // 3. Automatic SSE fallback when WS connect fails + signed out-of-band cancel!
  const client = createStreamClient({
    baseUrl: "https://edge.local",
    fetch: (input, init) => handler.fetch(new Request(input, init)),
    createWebSocket: () => {
      throw new Error("Corporate proxy blocked WS");
    },
  });

  const gotTokens: Array<{ token: string }> = [];
  for await (const chunk of client.stream<{ token: string }>("ai.tokens", { count: 5 })) {
    gotTokens.push(chunk);
  }
  assert.equal(client.isSsePreferred(), true, "must cache SSE fallback after WS failure");
  assert.deepEqual(
    gotTokens.map((x) => x.token),
    ["t1", "t2", "t3", "t4", "t5"],
  );

  // Aborting an in-flight SSE stream fires signed `POST /__premier/stream/cancel` and aborts upstream producer!
  cancelledServer = false;
  const ac = new AbortController();
  const slowItems: unknown[] = [];
  try {
    for await (const item of client.stream("ai.slow", {}, { signal: ac.signal })) {
      slowItems.push(item);
      if (slowItems.length === 2) ac.abort();
    }
  } catch {
    // AbortError expected on client reader
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(cancelledServer, true, "signed POST /__premier/stream/cancel must abort server producer promptly");

  // Tampered cancel token MUST be rejected with 401!
  const badCancel = await handler.fetch(
    new Request("https://edge.local/__premier/stream/cancel", {
      method: "POST",
      headers: { "x-premier-cancel-token": "st_123.9999999999999.deadbeef" },
    }),
  );
  assert.equal(badCancel.status, 401);
});

test("ADR-0019: premier.config.ts synthesis (cf 1.0 + wrangler), container guardrail, and `premier build --json` exit codes", async () => {
  // Use the demo's real cf/config and Premier dependencies for both tsc and the cf config parser.
  const dir = fs.mkdtempSync(path.resolve("apps/demo/.premier-build-cfg-"));
  const cliEntry = path.resolve("packages/cli/src/cli.ts");
  const cliIdxUrl = pathToFileURL(path.resolve("packages/cli/src/index.ts")).href;
  try {
    // 1. Valid project with EU jurisdiction cell + container (`schedulingPolicy: "durable_object"`, no `maxInstances`)
    fs.writeFileSync(
      path.join(dir, "orders.cell.ts"),
      `import { premier } from "@premierdev/core";
export const OrderFlow = premier.durable({ name: "order-flow", jurisdiction: "eu" }, async (ctx, req: { id: string }) => {
  const x = await ctx.step("a", () => req.id);
  return x;
});
`,
    );
    fs.writeFileSync(
      path.join(dir, "worker.ts"),
      `import { createPremierCellClass, createPremierWorkerHandler } from "@premierdev/runtime";
import { OrdersCellModule } from "./.premier/generated/cells.ts";
export const OrdersCell = createPremierCellClass({ workflows: [OrdersCellModule.OrderFlow] });
export default createPremierWorkerHandler({ cellBindingName: "ORDERS_CELL" });
`,
    );
    fs.writeFileSync(
      path.join(dir, "premier.config.ts"),
      `import { defineConfig } from ${JSON.stringify(cliIdxUrl)};
export default defineConfig({
  appId: "premier-orders",
  entrypoint: "./worker.ts",
  cells: [{ className: "OrdersCell", binding: "ORDERS_CELL", entry: "./orders.cell.ts", jurisdiction: "eu" }],
  blobs: { bucket: "premier-blobs", euBucket: "premier-blobs-eu" },
  bundles: { euBucket: "premier-bundles-eu", fedrampBucket: "premier-bundles-fed" },
  bindings: { vars: { REGION: "eu" } },
  containers: [{ name: "sandbox", schedulingPolicy: "durable_object", images: { default: { dockerfile: "./Dockerfile" } } }],
});
`,
    );

    const buildRes = spawnSync(process.execPath, [cliEntry, "build", "--cwd", dir, "--json"], { encoding: "utf8" });
    assert.equal(buildRes.status, 0, buildRes.stdout + buildRes.stderr);
    const buildJson = JSON.parse(buildRes.stdout) as {
      schemaVersion: string;
      ok: boolean;
      data: { tool: string; generatedConfig: string; compiledCells: Array<{ outPath: string }> };
    };
    assert.equal(buildJson.schemaVersion, "2.0");
    assert.equal(buildJson.ok, true);
    assert.equal(buildJson.data.tool, "cf");
    assert.equal(buildJson.data.compiledCells.length, 1);
    assert.ok(fs.existsSync(buildJson.data.compiledCells[0].outPath));

    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
      extends: "../../../tsconfig.json",
      include: [".premier/generated/cloudflare.config.ts"],
    }));
    const typed = spawnSync(process.execPath, [path.resolve("node_modules/typescript/bin/tsc"), "-p", dir], { encoding: "utf8" });
    assert.equal(typed.status, 0, typed.stdout + typed.stderr);
    const cf = fs.realpathSync(path.resolve("apps/demo/node_modules/cf"));
    const { loadAndParseConfig } = await import(pathToFileURL(path.resolve(cf, "../@cloudflare/config/dist/index.mjs")).href);
    const { worker } = (await loadAndParseConfig(buildJson.data.generatedConfig, { mode: "production" })).config;
    assert.equal(path.resolve(worker.entrypoint), path.join(dir, "worker.ts"));
    assert.equal(worker.exports.OrdersCell.storage, "sqlite");
    assert.equal(worker.env.ORDERS_CELL.exportName, "OrdersCell");
    assert.ok(worker.compatibilityFlags.includes("nodejs_als"));
    assert.equal(worker.placement.mode, "off");
    assert.equal(worker.env.SANDBOX_TRANSPORT.value, "rpc");
    assert.equal(worker.env.REGION.value, "eu");
    assert.equal(worker.env.PREMIER_BLOBS.name, "premier-blobs");
    assert.equal(worker.env.PREMIER_BLOBS_EU.name, "premier-blobs-eu");
    assert.equal(worker.env.PREMIER_BLOBS_EU.jurisdiction, "eu");
    assert.equal(worker.env.PREMIER_BUNDLES_EU.name, "premier-bundles-eu");
    assert.equal(worker.env.PREMIER_BUNDLES_EU.jurisdiction, "eu");
    assert.equal(worker.env.PREMIER_BUNDLES_FEDRAMP.name, "premier-bundles-fed");
    assert.equal(worker.env.PREMIER_BUNDLES_FEDRAMP.jurisdiction, "fedramp");

    // 2. Legacy Wrangler synthesis (`deploy: { tool: "wrangler" }`)
    const wr = synthesizeProjectConfig({
      appId: "premier-legacy",
      cells: [{ className: "OrdersCell", binding: "ORDERS_CELL" }],
      bundles: { euBucket: "premier-bundles-eu" },
      deploy: { tool: "wrangler" },
    });
    assert.equal(wr.tool, "wrangler");
    assert.equal(wr.relativePath, ".premier/generated/wrangler.jsonc");
    assert.ok(wr.content.includes('"new_sqlite_classes"'));
    assert.ok(wr.content.includes('"nodejs_als"'));
    const wrangler = JSON.parse(wr.content.slice(wr.content.indexOf("{")));
    assert.deepEqual(wrangler.r2_buckets, [
      { binding: "PREMIER_BUNDLES_EU", bucket_name: "premier-bundles-eu", jurisdiction: "eu" },
    ]);
    assert.equal(wrangler.placement.mode, "off");

    // 3. Container guardrail: `schedulingPolicy: "durable_object"` + `maxInstances` -> exit code 2!
    fs.writeFileSync(
      path.join(dir, "bad.config.ts"),
      `export default {
  appId: "bad-app",
  containers: [{ name: "box", schedulingPolicy: "durable_object", maxInstances: 4 }],
};
`,
    );
    const badCfgRes = spawnSync(process.execPath, [cliEntry, "build", "--cwd", dir, "--config", "bad.config.ts", "--json"], {
      encoding: "utf8",
    });
    assert.equal(badCfgRes.status, 2, badCfgRes.stdout + badCfgRes.stderr);
    assert.match(badCfgRes.stdout, /PREMIER_E_CONFIG/);

    // 4. Deterministic security exit code `4` on `PREMIER_E304` during `premier build --json`!
    fs.writeFileSync(
      path.join(dir, "sec.cell.ts"),
      `export class BadRpc extends RpcTarget {
  private leak() { return 1; }
}
export const W = premier.durable({ name: "sec" }, async (ctx) => 1);
`,
    );
    fs.writeFileSync(
      path.join(dir, "sec.config.ts"),
      `export default {
  appId: "sec-app",
  cells: [{ className: "SecCell", binding: "SEC", entry: "./sec.cell.ts" }],
};
`,
    );
    const secRes = spawnSync(process.execPath, [cliEntry, "build", "--cwd", dir, "--config", "sec.config.ts", "--json"], {
      encoding: "utf8",
    });
    assert.equal(secRes.status, 4, secRes.stdout + secRes.stderr);
    assert.match(secRes.stdout, /PREMIER_E304/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ADR-0006 & ADR-0019 Round-1 audit regressions: recursive schemas, RPC isolation/redaction, channel fail-closed, stream wiring & CLI paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr0619-r1-"));
  try {
    // 1. Recursive schema compiled end-to-end rejects invalid nested nodes & emits $defs JSON Schema; uncompiled throws!
    assert.throws(() => premier.schema(), (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_SCHEMA_UNCOMPILED");

    const treeSrc = path.join(dir, "tree.ts");
    const treeOut = path.join(dir, "tree.out.ts");
    fs.writeFileSync(
      treeSrc,
      `interface Tree { val: number; kids: Tree[]; }
export const TreeSchema = premier.schema<Tree>();
`,
    );
    const comp = spawnSync(resolveCompilerBinary(), ["compile", treeSrc, "-o", treeOut], { encoding: "utf8" });
    assert.equal(comp.status, 0, comp.stdout + comp.stderr);
    const body = fs.readFileSync(treeOut, "utf8");
    const coreUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../../packages/core/src/index.ts")).href;
    fs.writeFileSync(treeOut, `import { premier } from ${JSON.stringify(coreUrl)};\n${body}`);
    const treeMod = (await import(pathToFileURL(treeOut).href)) as { TreeSchema: ReturnType<typeof createPremierSchema> };

    assert.equal(treeMod.TreeSchema["~standard"].validate({ val: 1, kids: [{ val: 2, kids: [] }] }).issues, undefined);
    const badTree = treeMod.TreeSchema["~standard"].validate({ val: 1, kids: ["garbage", 42] });
    assert.ok(badTree.issues && badTree.issues.length >= 2, "recursive Tree must reject invalid kids");
    const treeJs = treeMod.TreeSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    assert.ok("$defs" in treeJs, "recursive JSON Schema must emit $defs");

    // Wire decoding (Date/URL/Uint8Array), impossible dates, unsafe URL, deep input, exact intersection, optional tuple, required undefined
    const dateSchema = createPremierSchema<Date>({ k: "date" });
    const dOk = dateSchema["~standard"].validate("2026-12-11T00:00:00.000Z");
    assert.ok(!dOk.issues && dOk.value instanceof Date);
    assert.ok(dateSchema["~standard"].validate("2026-02-30").issues, "Feb 30 must be rejected");
    const urlSchema = createPremierSchema<URL>({ k: "url" });
    assert.ok(!urlSchema["~standard"].validate("https://premier.dev").issues);
    assert.ok(urlSchema["~standard"].validate("javascript:alert(1)").issues, "javascript: URL must be rejected");
    const bytesSchema = createPremierSchema<Uint8Array>({ k: "bytes" });
    const bOk = bytesSchema["~standard"].validate("aGk=");
    assert.ok(!bOk.issues && bOk.value instanceof Uint8Array && bOk.value.length === 2);

    let deep: unknown = 1;
    for (let i = 0; i < 300; i++) deep = { a: deep };
    assert.ok(createPremierSchema({ k: "unknown" })["~standard"].validate(deep).issues, "deep input returns issues, not RangeError");

    const exactInter = createPremierSchema({
      k: "intersection",
      m: [
        { k: "object", exact: true, p: [{ n: "a", s: { k: "string" } }] },
        { k: "object", exact: true, p: [{ n: "b", s: { k: "number" } }] },
      ],
    });
    assert.equal(exactInter["~standard"].validate({ a: "x", b: 1 }).issues, undefined);
    assert.ok(exactInter["~standard"].validate({ a: "x", b: 1, c: 2 }).issues);

    const optTuple = createPremierSchema({
      k: "tuple",
      e: [{ k: "string" }, { k: "union", m: [{ k: "number" }, { k: "undefined" }] }],
    });
    assert.equal(optTuple["~standard"].validate(["a"]).issues, undefined);
    assert.equal(optTuple["~standard"].validate(["a", 1]).issues, undefined);

    const reqUndef = createPremierSchema({
      k: "object",
      p: [{ n: "x", s: { k: "union", m: [{ k: "string" }, { k: "undefined" }] } }],
    });
    assert.equal(reqUndef["~standard"].validate({ x: undefined }).issues, undefined);
    assert.ok(reqUndef["~standard"].validate({}).issues);

    // 2. RPC pipelining: __proto__ sibling rejected, toJSON hidden field unreachable, mutation isolated, Date/URL preserved, fake PREMIER_E_ redacted vs RegisteredError preserved
    const PublicErr = premier.error("PublicQuotaError", "QUOTA_EXCEEDED");
    const Cell = createPremierCellClass({
      workflows: [],
      dangerouslyAllowUnauthenticatedRpc: true,
      rpcLimits: { redactErrors: true },
      methods: {
        getSecretUser: () => {
          const obj = {
            id: "u1",
            passwordHash: "TOP_SECRET_HASH",
            nested: { count: 1 },
            toJSON() {
              return { id: obj.id, nested: obj.nested };
            },
          };
          return obj;
        },
        mutateRef: (args) => {
          const a = args as { nested: { count: number }; secret?: string };
          if (a.nested) a.nested.count = 999;
          return { sawSecret: a.secret ?? null };
        },
        echoDate: (args) => args,
        fakePremierErr: () => {
          throw Object.assign(new Error("raw DB password leak"), { code: "PREMIER_E_FAKE_USER" });
        },
        publicErr: () => {
          throw new PublicErr("Quota exceeded for plan");
        },
      },
    });
    const rt = await createTestRuntime();
    const cell = new Cell({ storage: rt.storage, id: { name: "r1-cell", toString: () => "r1-cell" }, blockConcurrencyWhile: (fn) => Promise.resolve(fn()) }, {});

    // Raw __proto__ next to $premierPipeRef must be rejected
    const protoBatch = await cell.fetch(
      new Request("https://cell.local/_premier/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '[{"id":0,"method":"getSecretUser","args":{}},{"id":1,"method":"echoDate","args":{"__proto__":{"isAdmin":true},"u":{"$premierPipeRef":0,"path":["id"]}}}]',
      }),
    );
    const protoJson = (await protoBatch.json()) as Array<{ ok: boolean; error?: { code?: string } }>;
    assert.equal(protoJson[1].ok, false);
    assert.equal(protoJson[1].error?.code, "PREMIER_E_RPC_ARGS");

    const client = createPremierClient({ baseUrl: "https://cell.local", fetch: (r, init) => cell.fetch(new Request(r, init)) });
    // toJSON hides passwordHash AND downstream mutation doesn't corrupt call 0's response
    const uH = client.pipe<{ id: string; nested: { count: number } }>("getSecretUser", [{}]);
    const mH = client.pipe<{ sawSecret: string | null }>("mutateRef", [{ nested: uH.ref("nested"), secret: uH.ref("passwordHash") }]);
    const [uRes, mRes] = await Promise.all([uH, mH]);
    assert.equal(mRes.sawSecret, null, "toJSON-hidden passwordHash must not be readable via pipe ref");
    assert.equal(uRes.nested.count, 1, "downstream handler mutating ref'd object must not mutate call 0 result");

    // Date and URL args are preserved (not turned into `{}`)
    const now = new Date("2026-12-11T12:00:00.000Z");
    const echoed = (await client.call("echoDate", [{ at: now, link: new URL("https://premier.dev/x") }])) as { at: string; link: string };
    assert.equal(echoed.at, now.toISOString());
    assert.equal(echoed.link, "https://premier.dev/x");

    // Fake user PREMIER_E_* is redacted; RegisteredError is preserved
    await assert.rejects(client.call("fakePremierErr", [{}]), (e: unknown) => {
      assert.ok(e instanceof PremierRpcError);
      assert.equal(e.code, "PREMIER_E_INTERNAL");
      assert.equal(e.message, "Internal error");
      assert.ok(e.correlationId);
      return true;
    });
    await assert.rejects(client.call("publicErr", [{}]), (e: unknown) => {
      assert.ok(e instanceof PremierRpcError);
      assert.equal(e.code, "QUOTA_EXCEEDED");
      assert.equal(e.message, "Quota exceeded for plan");
      return true;
    });

    // 3. Channel v2: client scopeHash ignored, authzTag fails closed when matchAuthzTag unset, auth_refresh rejects empty token / past grace, legacy replay isolates v2 rows, missing Origin 403, bad %ZZ 400
    let nowMs = 1_000_000;
    const sockets: MockWsPair["server"][] = [];
    const hub = new PremierChannelHub({
      actorName: "r1-cell",
      storage: rt.storage,
      clock: { now: () => nowMs },
      state: {
        acceptWebSocket(ws) {
          sockets.push(ws as MockWsPair["server"]);
        },
        getWebSockets() {
          return sockets.filter((s) => !s.closed);
        },
      },
      onAuthRefresh: () => ({ ok: true, authExpMs: nowMs + 60_000 }),
    });
    hub.publish("dm", { secret: "victim DM" }, { scopeHash: "victim-scope" });
    hub.publish("alerts", { secret: "admin-only" }, { authzTag: "role:admin" });

    const attackerPair = createMockWsPair(hub);
    const attackerWs = attackerPair.server;
    hub.acceptConnection(attackerWs, {
      principalId: "attacker",
      sessionId: "s-att",
      authEpoch: 1,
      authExpMs: nowMs + 10_000,
    });
    await hub.handleMessage(attackerWs, JSON.stringify({ t: "sub", id: 1, subId: "s1", channel: "dm", scopeHash: "victim-scope", sinceCursor: "1:0" }));
    await hub.handleMessage(attackerWs, JSON.stringify({ t: "sub", id: 2, subId: "s2", channel: "alerts", sinceCursor: "1:0" }));
    assert.ok(!attackerWs.sent.some((m) => typeof m === "string" && m.includes("victim DM")), "client must not choose scopeHash to read victim DM");
    assert.ok(!attackerWs.sent.some((m) => typeof m === "string" && m.includes("admin-only")), "tagged events must fail closed when matchAuthzTag is unset");

    // Empty token on auth_refresh closes 4001; expired past 30s grace closes 4001
    const expPair = createMockWsPair(hub);
    const expWs = expPair.server;
    hub.acceptConnection(expWs, { principalId: "u2", sessionId: "s-exp", authEpoch: 1, authExpMs: nowMs + 10_000 });
    nowMs += 50_000; // 40s past expiry (> 30s grace)
    await hub.handleMessage(expWs, JSON.stringify({ t: "auth_refresh", id: 9, token: "valid-token" }));
    assert.equal(expWs.closed?.code, 4001, "expired socket past grace window must not resurrect");

    // Legacy replay isolates v2 scoped & tagged rows
    const legacyPair = createMockWsPair(hub);
    const legacyWs = legacyPair.server;
    cell.acceptChannelSocket(legacyWs as unknown as Parameters<typeof cell.acceptChannelSocket>[0], "dm", {}, 0);
    assert.equal(legacyWs.sent.length, 0, "legacy replay must not leak v2 scoped rows");

    // Missing Origin -> 403; malformed %ZZ -> 400
    const noOriginRes = await cell.fetch(new Request("https://cell.local/__premier/ch/cell/r1-cell", { headers: { upgrade: "websocket" } }));
    assert.equal(noOriginRes.status, 403);
    const badPctRes = await cell.fetch(
      new Request("https://cell.local/__premier/ch/cell/%ZZ", { headers: { upgrade: "websocket", origin: "https://cell.local" } }),
    );
    assert.equal(badPctRes.status, 400);

    // 4. Stream v2 wired into createPremierCellClass + truncated SSE throws + prototype key blocked + bad %ZZ 400
    const StreamCell = createPremierCellClass({
      workflows: [],
      dangerouslyAllowUnauthenticatedRpc: true,
      streams: {
        cancelSecret: "test-secret",
        procedures: {
          async *ping() {
            yield "ok";
          },
        },
      },
    });
    const streamRt = await createTestRuntime();
    const streamCell = new StreamCell({ storage: streamRt.storage, id: { name: "sc", toString: () => "sc" }, blockConcurrencyWhile: (fn) => Promise.resolve(fn()) }, {});
    const protoProcRes = await streamCell.fetch(new Request("https://cell.local/__premier/stream/toString", { method: "POST", body: "{}" }));
    assert.equal(protoProcRes.status, 404, "prototype key must not resolve as a stream procedure");
    const badStreamPct = await streamCell.fetch(new Request("https://cell.local/__premier/stream/%ZZ", { method: "POST", body: "{}" }));
    assert.equal(badStreamPct.status, 400);

    // Truncated SSE stream (no `event: done`) must throw PREMIER_E_STREAM_TRUNCATED instead of clean end
    const truncClient = createStreamClient({
      baseUrl: "https://edge.local",
      createWebSocket: () => {
        throw new Error("no ws");
      },
      fetch: async () =>
        new Response('event: chunk\ndata: "partial"\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const gotPartial: string[] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of truncClient.stream<string>("ping", {})) gotPartial.push(chunk);
      },
      (err: unknown) => (err as { code?: string })?.code === "PREMIER_E_STREAM_TRUNCATED",
    );
    assert.deepEqual(gotPartial, ["partial"]);

    // 5. CLI validatePremierConfig rejects missing/undefined className & binding; relative entrypoint from .premier/generated/
    assert.throws(
      () => validatePremierConfig({ appId: "ok-app", cells: [{ className: undefined as unknown as string, binding: "B" }] }),
      (e: unknown) => (e as { code?: string })?.code === "PREMIER_E_CONFIG",
    );
    const synthRel = synthesizeProjectConfig({ appId: "rel-app", entrypoint: "./src/worker.ts" }, { projectRoot: dir });
    assert.ok(synthRel.content.includes(`"../../src/worker.ts"`), synthRel.content);

    // 6. Round-2 regressions (N1..N4 + Stream CSWSH Origin):
    // N1: channel `ack` with `__proto__` must NOT pollute Object.prototype and closes 4000
    const protoWs = createMockWsPair(hub).server;
    hub.acceptConnection(protoWs, { principalId: "u-proto", sessionId: "s-proto", authEpoch: 1, authExpMs: nowMs + 60_000 });
    await hub.handleMessage(protoWs, JSON.stringify({ t: "ack", subId: "__proto__", cursor: "1:99" }));
    assert.equal(({} as { cur?: unknown }).cur, undefined, "Object.prototype must not be polluted by ack __proto__");
    assert.equal(protoWs.closed?.code, WS_CLOSE.PROTOCOL_ERROR);

    // N2: POST /__premier/ch-revoke rejects revoking another user's session (403) while allowing self-revoke (200)
    const AuthCell = createPremierCellClass({
      workflows: [],
      dangerouslyAllowUnauthenticatedRpc: true,
      channels: {
        authenticate: (req) => {
          const sid = req.headers.get("x-sid");
          return sid ? { principalId: sid, sessionId: sid, authEpoch: 1, authExpMs: Date.now() + 60_000 } : null;
        },
      },
    });
    const authRt = await createTestRuntime();
    const authCell = new AuthCell({ storage: authRt.storage, id: { name: "ac", toString: () => "ac" }, blockConcurrencyWhile: (fn) => Promise.resolve(fn()) }, {});
    const crossRevoke = await authCell.fetch(
      new Request("https://cell.local/__premier/ch-revoke", {
        method: "POST",
        headers: { "x-sid": "mallory" },
        body: JSON.stringify({ sessionId: "bob", ttlMs: 1e15 }),
      }),
    );
    assert.equal(crossRevoke.status, 403, "mallory must not revoke bob's session");
    const selfRevoke = await authCell.fetch(
      new Request("https://cell.local/__premier/ch-revoke", {
        method: "POST",
        headers: { "x-sid": "mallory" },
        body: JSON.stringify({ sessionId: "mallory" }),
      }),
    );
    assert.equal(selfRevoke.status, 200);

    // N3: depth-24 recursive discriminated union validates in linear time (<50ms, not exponential!)
    const recUnion = createPremierSchema({
      k: "ref",
      id: "$d0",
      defs: {
        $d0: {
          k: "union",
          m: [
            { k: "object", p: [{ n: "kids", s: { k: "array", e: { k: "ref", id: "$d0" } } }, { n: "kind", s: { k: "literal", v: "a" } }] },
            { k: "object", p: [{ n: "kids", s: { k: "array", e: { k: "ref", id: "$d0" } } }, { n: "kind", s: { k: "literal", v: "b" } }] },
          ],
        },
      },
    });
    let nestedUnion: Record<string, unknown> = { kind: "b", kids: [] };
    for (let i = 0; i < 24; i++) nestedUnion = { kind: "b", kids: [nestedUnion] };
    const tUnion = performance.now();
    assert.equal(recUnion["~standard"].validate(nestedUnion).issues, undefined);
    assert.ok(performance.now() - tUnion < 100, "recursive union validation must be linear time");

    // N4: closing 10 WS streams mid-flight must NOT leak session slots (11th open still succeeds!)
    const leakHandler = createPremierStreamHandler({
      cancelSecret: "s",
      maxOpenStreamsPerSession: 4,
      procedures: {
        async *neverEnding(_in, { signal }) {
          yield 1;
          await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        },
      },
    });
    for (let i = 0; i < 10; i++) {
      const sent: string[] = [];
      const sess = leakHandler.createWsSession({ send: (d) => sent.push(d) }, { sessionId: "alice" });
      sess.onMessage(JSON.stringify({ t: "open", sid: `s${i}`, proc: "neverEnding", credits: 4 }));
      await new Promise((r) => setTimeout(r, 2));
      assert.ok(!sent.some((m) => m.includes("PREMIER_E_STREAM_LIMIT")), `iteration ${i} hit leaked stream limit: ${sent.join(",")}`);
      sess.onClose();
    }

    // Stream WS upgrade CSWSH Origin check fails closed (403) on missing or cross-site Origin
    const badStreamOrigin = await leakHandler.fetch(
      new Request("https://edge.local/__premier/stream", { headers: { upgrade: "websocket", origin: "https://evil.example" } }),
    );
    assert.equal(badStreamOrigin.status, 403);
    const missingStreamOrigin = await leakHandler.fetch(
      new Request("https://edge.local/__premier/stream", { headers: { upgrade: "websocket" } }),
    );
    assert.equal(missingStreamOrigin.status, 403);

    rt.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
