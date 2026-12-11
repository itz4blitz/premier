// SPDX-License-Identifier: MIT OR Apache-2.0
// /_premier/rpc fails closed, a signature belongs to one Durable Object, and a result that cannot be sent is not run twice.

import test from "node:test";
import assert from "node:assert/strict";
import { decode as cdeDecode, encode as cdeEncode } from "../../../packages/cde/src/index.ts";
import { createPremierCellClass, createPremierWorkerHandler, type KeyRing } from "../../../packages/runtime/src/index.ts";
import { createWorkerdShapedState, createNamespace, rpc, signedRpc } from "./helpers.ts";

const keyRing: KeyRing = { activeKid: "k2", keys: { k1: "old-hmac-key-0123456789abcdef!!", k2: "new-hmac-key-fedcba9876543210!!" } };
const NOW = Date.UTC(2026, 11, 9, 15);
const signer = { kid: "k2", secret: String(keyRing.keys.k2), tsMs: NOW };

function setup(opts: Partial<Parameters<typeof createPremierCellClass>[0]> = {}) {
  const calls: string[] = [];
  const Cell = createPremierCellClass({
    workflows: [],
    clock: { now: () => NOW },
    methods: {
      "orders.charge": (args) => {
        calls.push(JSON.stringify(args));
        return { charged: (args as { amount: number }).amount, seq: calls.length };
      },
      "orders.weird": (args) => {
        calls.push("weird");
        return (args as { kind: string }).kind === "bigint" ? { n: 10n } : { fn: () => 1 };
      },
    },
    ...opts,
  });
  const ns = createNamespace((name) => new Cell(createWorkerdShapedState(name), {}));
  // A pass-through handler: these tests are about the cell's own checks.
  const worker = createPremierWorkerHandler({ cellBindingName: "CELL", dangerouslyAllowUnauthenticatedRpc: true });
  const send = (req: Request) => worker.fetch(req, { CELL: ns });
  return { calls, send, ns };
}

const charge = [{ id: 1, method: "orders.charge", args: { amount: 4200 } }];
const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

test("F9: with neither a key ring nor the explicit unsafe option, every RPC call is rejected with 401", async () => {
  const { calls, send } = setup();
  const res = await send(rpc(charge));
  assert.equal(res.status, 401);
  assert.equal((await errorOf(res)).code, "PREMIER_E_RPC_AUTH_REQUIRED");
  // A signature does not help when the cell has no key to check it against.
  const signed = await send(await signedRpc(charge, { ...signer, cellId: "default" }));
  assert.equal(signed.status, 401);
  assert.deepEqual(calls, []);

  // A key ring taken from the environment that is not set there is the same as none.
  const fromEnv = setup({ rpcKeyRing: () => undefined });
  assert.equal((await fromEnv.send(rpc(charge))).status, 401);
  assert.deepEqual(fromEnv.calls, []);
});

test("F9: unauthenticated RPC works only when the option that says so is set", async () => {
  const { calls, send } = setup({ dangerouslyAllowUnauthenticatedRpc: true });
  const res = await send(rpc(charge));
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
});

test("F9: with a key ring, unsigned and wrongly signed requests are 401 and nothing runs", async () => {
  const { calls, send } = setup({ rpcKeyRing: keyRing });
  assert.equal((await errorOf(await send(rpc(charge)))).code, "PREMIER_E_RPC_AUTH_MISSING");
  const wrongKey = await send(await signedRpc(charge, { ...signer, secret: "not-the-key-not-the-key-not-the!", cellId: "default" }));
  assert.equal(wrongKey.status, 401);
  const stale = await send(await signedRpc(charge, { ...signer, tsMs: NOW - 120_000, cellId: "default" }));
  assert.equal((await errorOf(stale)).code, "PREMIER_E_RPC_AUTH_EXPIRED");
  // The body is part of what was signed.
  const good = await signedRpc(charge, { ...signer, cellId: "default" });
  const tampered = new Request(good.url, { method: "POST", headers: good.headers, body: JSON.stringify([{ ...charge[0], args: { amount: 1 } }]) });
  assert.equal((await send(tampered)).status, 401);
  assert.deepEqual(calls, []);

  // Either key in the ring signs (rotation), and the key ring may be built from the environment.
  const rotating = setup({ rpcKeyRing: () => keyRing });
  assert.equal((await rotating.send(await signedRpc(charge, { ...signer, kid: "k1", secret: String(keyRing.keys.k1), cellId: "default" }))).status, 200);
  assert.equal((await rotating.send(await signedRpc(charge, { ...signer, cellId: "default" }))).status, 200);
});

test("M1: a signature binds the request to the Durable Object it was signed for", async () => {
  const { calls, send, ns } = setup({ rpcKeyRing: keyRing });
  const forA = { ...signer, cellId: "tenant-a", nonce: "once" };

  assert.equal((await send(await signedRpc(charge, forA))).status, 200);
  const replay = await send(await signedRpc(charge, forA));
  assert.equal(replay.status, 401);
  assert.equal((await errorOf(replay)).code, "PREMIER_E_RPC_REPLAY");

  // The same signed request sent to another cell by changing only the routing header: that cell's nonce table has never
  // seen the nonce, so only the signature can stop it.
  for (const other of ["tenant-b", "default"]) {
    const rerouted = await send(await signedRpc(charge, { ...forA, headers: { "x-premier-cell": other } }));
    assert.equal(rerouted.status, 401, `cell ${other} accepted a request signed for tenant-a`);
    assert.equal((await errorOf(rerouted)).code, "PREMIER_E_RPC_AUTH_SIG");
  }
  assert.equal(calls.length, 1);
  assert.deepEqual([...ns.cells.keys()].sort(), ["default", "tenant-a", "tenant-b"]);

  // A request signed for a named cell is accepted by that cell.
  assert.equal((await send(await signedRpc(charge, { ...signer, cellId: "tenant-b" }))).status, 200);
  assert.equal(calls.length, 2);
});

test("F9: anything that goes wrong while verifying is a 401, never an exception", async () => {
  const { calls, send } = setup({ rpcKeyRing: keyRing });
  const base = await signedRpc(charge, { ...signer, cellId: "default" });
  const variants: Record<string, string>[] = [
    { "x-premier-kid": "constructor" },
    { "x-premier-kid": "__proto__" },
    { "x-premier-kid": "toString" },
    { "x-premier-kid": "nope" },
    { "x-premier-sig": "%%%not-base64%%%" },
    { "x-premier-sig": "" },
    { "x-premier-ts": "soon" },
    { "x-premier-ts": "1e999" },
    { "x-premier-nonce": "" },
  ];
  for (const override of variants) {
    const headers = new Headers(base.headers);
    for (const [k, v] of Object.entries(override)) headers.set(k, v);
    const res = await send(new Request(base.url, { method: "POST", headers, body: JSON.stringify(charge) }));
    assert.equal(res.status, 401, JSON.stringify(override));
    assert.match((await errorOf(res)).code, /^PREMIER_E_RPC_/);
  }
  assert.deepEqual(calls, []);

  // An authenticated request whose body is not a batch is the caller's mistake: 400, with a code.
  for (const body of ["{not json", JSON.stringify({ calls: [] }), JSON.stringify([null])]) {
    const res = await send(await signedRpc(body, { ...signer, cellId: "default" }));
    assert.equal(res.status, 400, body);
    assert.equal((await errorOf(res)).code, "PREMIER_E_RPC_BODY");
  }
});

test("RPC: a result that cannot be sent back is an error for that call only, and a retry with the same idempotency key does not run it again", async () => {
  const { calls, send } = setup({ dangerouslyAllowUnauthenticatedRpc: true });
  type Item = { id: number; ok: boolean; result?: unknown; error?: { code?: string; message: string } };

  // JSON response: a bigint cannot be serialised. The sibling call in the batch is unaffected.
  const batch = [
    { id: 1, method: "orders.weird", args: { kind: "bigint" }, idempotencyKey: "weird-1" },
    { id: 2, method: "orders.charge", args: { amount: 7 }, idempotencyKey: "charge-7" },
  ];
  const res = await send(rpc(batch));
  assert.equal(res.status, 200);
  const items = (await res.json()) as Item[];
  assert.equal(items[0].ok, false);
  assert.equal(items[0].error?.code, "PREMIER_E_RPC_RESULT");
  assert.deepEqual(items[1], { id: 2, ok: true, result: { charged: 7, seq: 2 } });
  assert.deepEqual(calls, ["weird", JSON.stringify({ amount: 7 })]);

  const retry = (await (await send(rpc(batch))).json()) as Item[];
  assert.equal(retry[0].error?.code, "PREMIER_E_RPC_RESULT");
  assert.deepEqual(retry[1].result, { charged: 7, seq: 2 });
  assert.equal(calls.length, 2, "neither call ran a second time");

  // CDE response: a function is not encodable at all. Same rule.
  const cdeBatch = [
    { id: 1, method: "orders.weird", args: { kind: "fn" }, idempotencyKey: "weird-2" },
    { id: 2, method: "orders.charge", args: { amount: 9 } },
  ];
  const cdeReq = () =>
    new Request("https://app.example/_premier/rpc", {
      method: "POST",
      headers: { "content-type": "application/premier-cde" },
      body: cdeEncode(cdeBatch, "WIRE_EXTERNAL") as Uint8Array<ArrayBuffer>,
    });
  const cdeRes = await send(cdeReq());
  assert.equal(cdeRes.status, 200);
  const cdeItems = cdeDecode(new Uint8Array(await cdeRes.arrayBuffer()), "WIRE_EXTERNAL") as Item[];
  assert.equal(cdeItems[0].error?.code, "PREMIER_E_RPC_RESULT");
  assert.equal(cdeItems[1].ok, true);
  const before = calls.length;
  await send(cdeReq());
  assert.equal(calls.filter((c) => c === "weird").length, 2, "the keyed call ran once per key");
  assert.equal(calls.length, before + 1, "only the call without a key ran again");
});
