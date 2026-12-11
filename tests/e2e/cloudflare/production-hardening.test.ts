// SPDX-License-Identifier: MIT OR Apache-2.0
// Cell and Worker handler: crash-safe idempotency, authorization, HTTP hardening, timer isolation and retention.

import test from "node:test";
import assert from "node:assert/strict";
import {
  createPremierCellClass,
  createPremierWorkerHandler,
  sealRef,
  signManifest,
  generateSigningKeyPair,
  signRpcRequest,
  verifyManifest,
  verifyRpcRequest,
  verifySealedRef,
  type CloudflareWebSocketLike,
  type KeyRing,
} from "../../../packages/runtime/src/index.ts";
import { SealedRef } from "../../../packages/core/src/index.ts";
import { load } from "../runtime/helpers.ts";
import { createNamespace, createWorkerdShapedState, rpc, signedRpc } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 10, 12);
const SECRET = "production-hardening-hmac-key-0123";
const keyRing: KeyRing = { activeKid: "k1", keys: { k1: SECRET } };
const signer = { kid: "k1", secret: SECRET, tsMs: NOW, cellId: "default" };
const open = { workflows: [], clock: { now: () => NOW }, dangerouslyAllowUnauthenticatedRpc: true };

type Result = { id: number; ok: boolean; result?: any; error?: { code?: string; message: string } };
const send = async (cell: { fetch(r: Request): Promise<Response> }, batch: unknown): Promise<Result[]> => (await (await cell.fetch(rpc(batch))).json()) as Result[];

/** Run `fn` with a console method captured. */
async function quietly(method: "error" | "warn", fn: () => Promise<void>): Promise<unknown[][]> {
  const real = console[method];
  const logged: unknown[][] = [];
  console[method] = (...args: unknown[]) => void logged.push(args);
  try {
    await fn();
  } finally {
    console[method] = real;
  }
  return logged;
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("an oversized body is 413 and records no nonce, even when its signature would match an empty body", async () => {
  const Cell = createPremierCellClass({ workflows: [], clock: { now: () => NOW }, rpcKeyRing: keyRing, maxRpcBodyBytes: 32 });
  const state = createWorkerdShapedState("default");
  const cell = new Cell(state, {});
  const signature = await signRpcRequest({ ...signer, method: "POST", pathname: "/_premier/rpc", body: "", nonce: "big" });
  const res = await cell.fetch(rpc("x".repeat(100), signature));
  assert.equal(res.status, 413);
  assert.deepEqual(state.rows(`SELECT name FROM sqlite_master`), []);
});

test("a path-prefixed deployment verifies against the whole pathname, in the handler and in the cell", async () => {
  const Cell = createPremierCellClass({ workflows: [], clock: { now: () => NOW }, rpcKeyRing: keyRing, methods: { ping: () => "pong" } });
  const ns = createNamespace((name) => new Cell(createWorkerdShapedState(name), {}));
  const worker = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing: keyRing, clock: { now: () => NOW } });
  const body = JSON.stringify([{ id: 1, method: "ping" }]);
  const request = async (signedPath: string, nonce: string) =>
    new Request("https://app.example/api/v1/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await signRpcRequest({ ...signer, method: "POST", pathname: signedPath, body, nonce })) },
      body,
    });
  const ok = await worker.fetch(await request("/api/v1/_premier/rpc", "p1"), { CELL: ns });
  assert.deepEqual([ok.status, ((await ok.json()) as Result[])[0].result], [200, "pong"]);
  assert.equal((await worker.fetch(await request("/_premier/rpc", "p2"), { CELL: ns })).status, 401);
});

test("authorize sees the signing kid, refuses per call, and answers 403 when nothing is allowed", async () => {
  const seen: unknown[] = [];
  let runs = 0;
  const Cell = createPremierCellClass({
    workflows: [],
    clock: { now: () => NOW },
    rpcKeyRing: keyRing,
    methods: { read: () => "r", write: () => ++runs },
    authorize: ({ cellId, method, keyId }) => {
      seen.push([cellId, method, keyId]);
      return method === "read";
    },
  });
  const cell = new Cell(createWorkerdShapedState("default"), {});
  const mixed = await cell.fetch(await signedRpc([{ id: 1, method: "read" }, { id: 2, method: "write" }], signer));
  assert.deepEqual(
    ((await mixed.json()) as Result[]).map((r) => r.result ?? r.error?.code),
    ["r", "PREMIER_E_FORBIDDEN"],
  );
  assert.deepEqual(seen[0], ["default", "read", "k1"]);
  const none = await cell.fetch(await signedRpc([{ id: 1, method: "write" }], signer));
  assert.equal(none.status, 403);
  assert.equal(((await none.json()) as { error: { code: string } }).error.code, "PREMIER_E_FORBIDDEN");
  assert.equal(runs, 0);
});

test("a cell that stops mid-call finishes premier.start and premier.deliverEvent on retry, without doing them twice", async () => {
  let hang = true;
  const work = () => (hang ? new Promise(() => {}) : "done");
  const mod = await load(
    `export const Start = premier.durable({ name: "crash-start" }, async (ctx) => await ctx.step("work", () => work()));
     export const Gate = premier.durable({ name: "crash-gate" }, async (ctx) => {
       await ctx.waitEvent("gate", "go");
       return await ctx.step("work", () => work());
     });`,
    { work },
  );
  const Cell = createPremierCellClass({ ...open, workflows: [mod.Start, mod.Gate] });

  for (const [name, calls] of [
    ["start", [{ id: 1, method: "premier.start", args: { executionId: "s", workflow: "crash-start" }, idempotencyKey: "start:s" }]],
    ["event", [{ id: 1, method: "premier.deliverEvent", args: { executionId: "g", eventName: "go" }, idempotencyKey: "go:g" }]],
  ] as const) {
    const state = createWorkerdShapedState(name);
    hang = true;
    const first = new Cell(state, {});
    if (name === "event") await send(first, [{ id: 1, method: "premier.start", args: { executionId: "g", workflow: "crash-gate" } }]);
    void first.fetch(rpc(calls)); // never answers: the isolate dies with it
    await settle();
    hang = false;
    const [retried] = await send(new Cell(state, {}), calls);
    assert.deepEqual([retried.ok, retried.result?.status, retried.result?.result], [true, "COMPLETED", "done"], JSON.stringify(retried));
    assert.equal(state.rows(`SELECT 1 FROM _premier_events`).length, name === "event" ? 1 : 0);
  }
});

test("a custom method cut off mid-call is not run again under its key", async () => {
  let runs = 0;
  const Cell = createPremierCellClass({ ...open, methods: { charge: () => (runs++, new Promise(() => {})) } });
  const state = createWorkerdShapedState("cut");
  const call = [{ id: 1, method: "charge", idempotencyKey: "c1" }];
  void new Cell(state, {}).fetch(rpc(call));
  await settle();
  const [retried] = await send(new Cell(state, {}), call);
  assert.equal(retried.error?.code, "PREMIER_E_RPC_OUTCOME_UNKNOWN");
  assert.equal(runs, 1);
});

test("RPC keys are not workflow secrets in any encoding, nor is anything named PREMIER_RPC_KEY*", () => {
  const bytes = new Uint8Array(Array.from({ length: 32 }, (_, i) => 200 + i));
  const Cell = createPremierCellClass({ workflows: [], rpcKeyRing: { activeKid: "k1", keys: { k1: bytes, k2: SECRET } } });
  const cell = new Cell(createWorkerdShapedState("sec"), {
    PREMIER_RPC_KEY_PREVIOUS: "an-older-key",
    A: Buffer.from(bytes).toString("base64"),
    B: Buffer.from(bytes).toString("base64url"),
    C: Buffer.from(SECRET).toString("base64"),
    D: Buffer.from(bytes).toString("hex"),
    KEPT: "sk_live_kept",
  });
  assert.deepEqual(cell.runtime.secrets, { KEPT: "sk_live_kept" });
});

test("batch ids and custom method arguments are validated, and internal failures are not described to the caller", async () => {
  let runs = 0;
  const Cell = createPremierCellClass({
    ...open,
    methods: {
      work: () => ++runs,
      sql: () => {
        throw new Error("no such column: secret_column in _premier_steps");
      },
      bug: () => (undefined as unknown as { x: number }).x,
    },
  });
  const cell = new Cell(createWorkerdShapedState("v"), {});
  for (const batch of [[{ method: "work" }], [{ id: 1, method: "work" }, { id: 1, method: "work" }], [{ id: {}, method: "work" }]]) {
    assert.equal((await cell.fetch(rpc(batch))).status, 400, JSON.stringify(batch));
  }
  let deep: unknown = 1;
  for (let i = 0; i < 70; i++) deep = [deep];
  const refused = await send(cell, `[{"id":1,"method":"work","args":{"a":{"__proto__":{}}}},{"id":2,"method":"work","args":${JSON.stringify(deep)}}]`);
  assert.deepEqual(refused.map((r) => r.error?.code), ["PREMIER_E_RPC_ARGS", "PREMIER_E_RPC_ARGS"]);
  assert.equal(runs, 0);
  let hidden: Result[] = [];
  await quietly("error", async () => {
    hidden = await send(cell, [{ id: 1, method: "sql" }, { id: 2, method: "bug" }]);
  });
  assert.deepEqual(hidden.map((r) => r.error), Array(2).fill({ code: "PREMIER_E_INTERNAL", message: "Internal error" }));
});

test("RPC responses are no-store and nosniff, and CORS preflights are answered without reaching a Durable Object", async () => {
  const cors = { origin: ["https://ui.example"], headers: ["authorization"], maxAge: 600 };
  const Cell = createPremierCellClass({ ...open, cors });
  const ns = createNamespace((name) => new Cell(createWorkerdShapedState(name), {}));
  const worker = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing: keyRing, cors });
  const preflight = (origin: string) => new Request("https://app.example/_premier/rpc", { method: "OPTIONS", headers: { origin } });
  const allowed = await worker.fetch(preflight("https://ui.example"), { CELL: ns });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://ui.example");
  assert.match(allowed.headers.get("access-control-allow-headers")!, /x-premier-sig, authorization/);
  assert.equal((await worker.fetch(preflight("https://evil.example"), { CELL: ns })).headers.get("access-control-allow-origin"), null);
  assert.equal(ns.cells.size, 0);
  const refused = await worker.fetch(rpc([], { origin: "https://ui.example" }), { CELL: ns });
  const served = await new Cell(createWorkerdShapedState("h"), {}).fetch(rpc([], { origin: "https://ui.example" }));
  for (const res of [refused, served]) {
    assert.deepEqual(
      [res.headers.get("cache-control"), res.headers.get("x-content-type-options"), res.headers.get("access-control-allow-origin")],
      ["no-store", "nosniff", "https://ui.example"],
    );
  }
});

test("one throwing timer neither stops the others nor the executions, and a handler may reschedule itself", async () => {
  let now = NOW;
  const fired: string[] = [];
  const mod = await load(`export const Nap = premier.durable({ name: "timer-nap" }, async (ctx) => { await ctx.sleep("nap", "1s"); return "up"; });`);
  const Cell = createPremierCellClass({
    ...open,
    workflows: [mod.Nap],
    clock: { now: () => now },
    onTimer: (timer) => {
      fired.push(timer.timerId);
      if (timer.timerId === "a-bad") throw new Error("boom");
      if (timer.timerId === "b-again") cell.alarms.schedule("b-again", "x", "tick", now + 5000);
    },
  });
  const state = createWorkerdShapedState("iso");
  const cell = new Cell(state, {});
  await send(cell, [{ id: 1, method: "premier.start", args: { executionId: "n", workflow: "timer-nap" } }]);
  cell.alarms.schedule("a-bad", "x", "tick", now + 10);
  cell.alarms.schedule("b-again", "x", "tick", now + 20);
  now += 2000;
  const logged = await quietly("error", () => cell.alarm());
  assert.deepEqual(fired, ["a-bad", "b-again"]);
  assert.equal(logged.length, 1);
  assert.equal(cell.runtime.getExecutionState("n")?.status, "COMPLETED");
  assert.equal(state.alarmAtMs, now + 5000);
});

test("a BigInt can be published without breaking replay, and replay is bounded", () => {
  const Cell = createPremierCellClass(open);
  const cell = new Cell(createWorkerdShapedState("ch"), {});
  for (let i = 0; i < 3; i++) cell.publishChannel("c", { n: 10n });
  const got: string[] = [];
  const ws: CloudflareWebSocketLike = { send: (d) => void got.push(String(d)), close() {}, serializeAttachment() {}, deserializeAttachment: () => null };
  cell.acceptChannelSocket(ws, "c", {}, 0, 2);
  assert.deepEqual(got.map((g) => JSON.parse(g).payload), [{ n: "10" }, { n: "10" }]);
});

test("admin methods are off unless enabled, and alarm() prunes executions past retentionMs", async () => {
  let now = NOW;
  const mod = await load(`export const Done = premier.durable({ name: "admin-done" }, async () => "ok");`);
  const base = { ...open, workflows: [mod.Done], clock: { now: () => now } };
  const closed = new (createPremierCellClass(base))(createWorkerdShapedState("closed"), {});
  assert.equal((await send(closed, [{ id: 1, method: "premier.list" }]))[0].error?.code, "PREMIER_E_RPC_METHOD");

  const cell = new (createPremierCellClass({ ...base, enableAdminMethods: true, retentionMs: 1000 }))(createWorkerdShapedState("admin"), {});
  await send(cell, [{ id: 1, method: "premier.start", args: { executionId: "d", workflow: "admin-done" } }]);
  const [list, inspect, bad] = await send(cell, [
    { id: 1, method: "premier.list" },
    { id: 2, method: "premier.inspect", args: { executionId: "d" } },
    { id: 3, method: "premier.prune" },
  ]);
  assert.deepEqual(list.result.map((e: { executionId: string }) => e.executionId), ["d"]);
  assert.equal(inspect.ok, true, JSON.stringify(inspect.error));
  assert.equal(bad.error?.code, "PREMIER_E_RPC_ARGS");
  now += 2000;
  await cell.alarm();
  assert.equal(cell.runtime.getExecutionState("d"), null);
});

test("over-long nonces, sealed refs and manifests are refused before they are hashed or decoded", async () => {
  const verdict = await verifyRpcRequest({
    headers: { "x-premier-kid": "k1", "x-premier-ts": String(NOW), "x-premier-nonce": "n".repeat(257), "x-premier-sig": "AAAA" },
    method: "POST",
    pathname: "/_premier/rpc",
    body: () => assert.fail("the body must not be read"),
    cellId: "default",
    keyRing,
    nowMs: NOW,
    checkAndRecordNonce: () => assert.fail("the nonce must not be stored"),
  });
  assert.equal(verdict.ok === false && verdict.code, "PREMIER_E_RPC_AUTH_NONCE");

  const huge = "A".repeat(512 * 1024 + 4);
  const aad = { tenantId: "t", workflowId: "w", executionId: "e", stepSeq: 1, purpose: "p" };
  await sealRef("fits", { keyRing, aad, expiresAtMs: NOW });
  await assert.rejects(verifySealedRef(new SealedRef(`${huge}.AAAA`), { keyRing, expectedAad: aad, nowMs: NOW }), /PREMIER_E_SEALED_REF_MALFORMED/);
  const pair = await generateSigningKeyPair();
  const signed = await signManifest({ a: 1 }, { privateKey: pair.privateKey, kid: "m1" });
  await assert.rejects(verifyManifest({ ...signed, payloadBytesB64u: huge }, { publicKeys: { m1: pair.publicKey } }), /too large/);
});
