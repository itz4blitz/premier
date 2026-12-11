// SPDX-License-Identifier: MIT OR Apache-2.0
// The cell's RPC boundary and the crypto it rests on: authorize sees arguments, no key leaks into secrets or errors,
// the worker handler fails closed, only JSON or Premier-CDE bodies are read, and malformed signatures or keys are refused.

import test from "node:test";
import assert from "node:assert/strict";
import { SealedRef } from "../../../packages/core/src/index.ts";
import {
  createPremierCellClass,
  createPremierWorkerHandler,
  generateSigningKeyPair,
  sealRef,
  signManifest,
  signRpcRequest,
  verifyManifest,
  verifyRpcRequest,
  verifySealedRef,
  type KeyRing,
} from "../../../packages/runtime/src/index.ts";
import { createNamespace, createWorkerdShapedState, rpc, signedRpc } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 10, 12);
const keyRing: KeyRing = { activeKid: "k1", keys: { k1: "primetime-hmac-key-0123456789abcdef" } };
const signer = { kid: "k1", secret: String(keyRing.keys.k1), tsMs: NOW };
type Result = { id: number; ok: boolean; result?: unknown; error?: { code?: string; message: string } };

test("authorize gets the call's arguments and the executionId / workflow of a built-in call", async () => {
  const seen: unknown[] = [];
  const Cell = createPremierCellClass({
    workflows: [],
    clock: { now: () => NOW },
    rpcKeyRing: keyRing,
    methods: { "orders.get": () => "order" },
    authorize: ({ method, args, executionId, workflow, keyId }) => {
      seen.push({ method, args, executionId, workflow, keyId });
      return executionId === undefined || executionId.startsWith("mine-");
    },
  });
  const cell = new Cell(createWorkerdShapedState("authz"), {});
  const batch = [
    { id: 1, method: "premier.status", args: { executionId: "theirs-1" } },
    { id: 2, method: "premier.start", args: { executionId: "mine-1", workflow: "nope" } },
    { id: 3, method: "orders.get", args: { executionId: "not-a-built-in" } },
  ];
  const res = await cell.fetch(await signedRpc(batch, { ...signer, cellId: "authz" }));
  const items = (await res.json()) as Result[];
  assert.deepEqual(items.map((r) => r.error?.code ?? "ok"), ["PREMIER_E_FORBIDDEN", "PREMIER_E_UNKNOWN_WORKFLOW", "ok"]);
  assert.deepEqual(seen, [
    { method: "premier.status", args: { executionId: "theirs-1" }, executionId: "theirs-1", workflow: undefined, keyId: "k1" },
    { method: "premier.start", args: { executionId: "mine-1", workflow: "nope" }, executionId: "mine-1", workflow: "nope", keyId: "k1" },
    // Only a built-in call's arguments are read for the convenience fields: a custom method's are its own business.
    { method: "orders.get", args: { executionId: "not-a-built-in" }, executionId: undefined, workflow: undefined, keyId: "k1" },
  ]);
});

test("a key is kept out of workflow secrets in any case and inside any binding, and out of error messages", async () => {
  const key = String(keyRing.keys.k1);
  const Cell = createPremierCellClass({
    workflows: [],
    rpcKeyRing: keyRing,
    clock: { now: () => NOW },
    methods: {
      "leak.key": () => {
        throw Object.assign(new Error(`upstream said: bad key ${key}`), { code: "APP_E" });
      },
      "leak.secret": () => {
        throw new Error("token sk_live_workflow_secret_42 rejected");
      },
    },
  });
  const env = {
    premier_rpc_key_old: "anything-at-all",
    RPC_KEYRING: JSON.stringify(keyRing),
    WRAPPED: `Bearer ${key}`,
    STRIPE_KEY: "sk_live_workflow_secret_42",
    SHORT: "k1",
  };
  const cell = new Cell(createWorkerdShapedState("leaks"), env);
  assert.deepEqual(Object.keys(cell.runtime.secrets).sort(), ["SHORT", "STRIPE_KEY"]);

  const res = await cell.fetch(await signedRpc([{ id: 1, method: "leak.key" }, { id: 2, method: "leak.secret" }], { ...signer, cellId: "leaks" }));
  const items = (await res.json()) as Result[];
  assert.deepEqual(items.map((r) => r.error), [
    { code: "APP_E", message: "upstream said: bad key [redacted]" },
    { message: "token [redacted] rejected" },
  ]);
});

test("idempotency keys are capped, a path in an executionId is refused, and a WebSocket attachment cannot rename its channel", async () => {
  const Cell = createPremierCellClass({ workflows: [], clock: { now: () => NOW }, dangerouslyAllowUnauthenticatedRpc: true, methods: { ping: () => "pong" } });
  const cell = new Cell(createWorkerdShapedState("bounds"), {});
  const call = async (item: object) => ((await (await cell.fetch(rpc([{ id: 1, ...item }]))).json()) as Result[])[0];
  assert.equal((await call({ method: "ping", idempotencyKey: "k".repeat(256) })).ok, true);
  assert.equal((await call({ method: "ping", idempotencyKey: "k".repeat(257) })).error?.code, "PREMIER_E_RPC_ARGS");
  for (const executionId of ["a/b", "..", "a\\b", "a\0b"]) {
    assert.equal((await call({ method: "premier.status", args: { executionId } })).error?.code, "PREMIER_E_RPC_ARGS", JSON.stringify(executionId));
  }
  // A namespaced id is fine.
  assert.deepEqual(await call({ method: "premier.status", args: { executionId: "checkout:ord_42" } }), { id: 1, ok: true, result: null });

  const stored: unknown[] = [];
  const ws = { send() {}, close() {}, serializeAttachment: (a: unknown) => void stored.push(a), deserializeAttachment: () => null };
  cell.acceptChannelSocket(ws, "room-a", { channelName: "room-b", user: "u1" });
  assert.deepEqual(stored, [{ channelName: "room-a", user: "u1" }]);
});

test("only an application/json or application/premier-cde body is read: anything else is 415", async () => {
  const Cell = createPremierCellClass({ workflows: [], clock: { now: () => NOW }, dangerouslyAllowUnauthenticatedRpc: true, methods: { ping: () => "pong" } });
  const cell = new Cell(createWorkerdShapedState("types"), {});
  const body = JSON.stringify([{ id: 1, method: "ping" }]);
  const post = (headers: Record<string, string>) => cell.fetch(new Request("https://app.example/_premier/rpc", { method: "POST", headers, body }));
  for (const type of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) {
    assert.equal((await post({ "content-type": type })).status, 200, type);
  }
  for (const type of ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"]) {
    const res = await post({ "content-type": type });
    assert.deepEqual([res.status, ((await res.json()) as { error: { code: string } }).error.code], [415, "PREMIER_E_RPC_CONTENT_TYPE"], type);
  }
  // A string body with no type is sent as text/plain; no body type at all is refused too.
  assert.equal((await cell.fetch(new Request("https://app.example/_premier/rpc", { method: "POST", body }))).status, 415);
  assert.equal((await cell.fetch(new Request("https://app.example/_premier/rpc", { method: "POST", body: new TextEncoder().encode(body) }))).status, 415);
});

test("a worker handler with no key ring fails closed unless told to forward unchecked", async () => {
  const Cell = createPremierCellClass({ workflows: [], clock: { now: () => NOW }, rpcKeyRing: keyRing, methods: { ping: () => "pong" } });
  const ns = createNamespace((name) => new Cell(createWorkerdShapedState(name), {}));
  const closed = createPremierWorkerHandler({ cellBindingName: "CELL" });
  const signed = await signedRpc([{ id: 1, method: "ping" }], { ...signer, cellId: "tenant-a" });
  const refused = await closed.fetch(signed.clone(), { CELL: ns });
  assert.deepEqual([refused.status, ((await refused.json()) as { error: { code: string } }).error.code], [401, "PREMIER_E_RPC_AUTH_REQUIRED"]);
  assert.equal((await closed.fetch(new Request("https://app.example/other", { headers: { "x-premier-cell": "made-up" } }), { CELL: ns })).status, 404);
  assert.equal(ns.cells.size, 0, "no Durable Object was reached");

  const forwarding = createPremierWorkerHandler({ cellBindingName: "CELL", dangerouslyAllowUnauthenticatedRpc: true });
  const ok = await forwarding.fetch(signed, { CELL: ns });
  assert.deepEqual([ok.status, ((await ok.json()) as Result[])[0].result], [200, "pong"]);
});

test("crypto: empty keys, loose base64url, loose timestamps and a domain nobody asked about are refused", async () => {
  const aad = { tenantId: "t", workflowId: "w", executionId: "e", stepSeq: 1, purpose: "p" };
  const expiresAtMs = NOW + 60_000;
  const empty: KeyRing = { activeKid: "k0", keys: { k0: new Uint8Array(0) } };
  await assert.rejects(sealRef("x", { keyRing: empty, aad, expiresAtMs }), /PREMIER_E_SEALED_REF_KID/);
  await assert.rejects(signRpcRequest({ method: "POST", pathname: "/p", body: "", cellId: "c", kid: "k0", secret: new Uint8Array(0), tsMs: NOW, nonce: "n" }), /empty/);

  // A token sealed with a real key does not verify against a ring whose entry for that kid is empty.
  const real: KeyRing = { activeKid: "k0", keys: { k0: "a-real-sealing-key-0123456789" } };
  const sealed = await sealRef({ amount: 5 }, { keyRing: real, aad, expiresAtMs });
  await assert.rejects(verifySealedRef(sealed, { keyRing: empty, expectedAad: aad, nowMs: NOW }), /UNKNOWN_KID/);
  assert.deepEqual(await verifySealedRef(sealed, { keyRing: real, expectedAad: aad, nowMs: NOW }), { amount: 5 });
  // The same bytes in standard base64 (or with whitespace) are not the token.
  const token = (sealed as unknown as { token: string }).token;
  for (const variant of [token.replace(/-/g, "+").replace(/_/g, "/"), `${token.slice(0, 8)} ${token.slice(8)}`]) {
    if (variant === token) continue;
    await assert.rejects(verifySealedRef(new SealedRef(variant), { keyRing: real, expectedAad: aad, nowMs: NOW }), /MALFORMED/);
  }

  const body = "[]";
  const headers = await signRpcRequest({ method: "POST", pathname: "/_premier/rpc", body, cellId: "c", kid: "k1", secret: String(keyRing.keys.k1), tsMs: NOW, nonce: "n1" });
  const verify = (h: Record<string, string>, ring: KeyRing = keyRing) =>
    verifyRpcRequest({ headers: h, method: "POST", pathname: "/_premier/rpc", body, cellId: "c", keyRing: ring, nowMs: NOW, checkAndRecordNonce: () => true });
  assert.deepEqual(await verify(headers), { ok: true, kid: "k1" });
  for (const ts of [` ${NOW}`, `${NOW}.0`, `0x${NOW.toString(16)}`, `${NOW / 1000}e3`, `+${NOW}`]) {
    assert.equal((await verify({ ...headers, "x-premier-ts": ts })).ok, false, ts);
  }
  assert.equal((await verify({ ...headers, "x-premier-sig": `${headers["x-premier-sig"]}=` })).ok, false, "padding is not base64url");
  assert.equal((await verify(headers, { activeKid: "k1", keys: { k1: new Uint8Array(0) } })).ok, false, "an empty key verifies nothing");

  const pair = await generateSigningKeyPair();
  const scoped = await signManifest({ v: 1 }, { privateKey: pair.privateKey, kid: "m1", domain: "premier:manifest:v1" });
  await assert.rejects(verifyManifest(scoped, { publicKeys: { m1: pair.publicKey } }), (e: Error & { code?: string }) => e.code === "PREMIER_E_MANIFEST_DOMAIN_MISMATCH");
  assert.deepEqual(await verifyManifest(scoped, { publicKeys: { m1: pair.publicKey }, expectedDomain: "premier:manifest:v1" }), { v: 1 });
  const unscoped = await signManifest({ v: 2 }, { privateKey: pair.privateKey, kid: "m1" });
  assert.deepEqual(await verifyManifest(unscoped, { publicKeys: { m1: pair.publicKey } }), { v: 2 });
});
