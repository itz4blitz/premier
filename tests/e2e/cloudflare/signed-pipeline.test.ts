// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { encode } from "../../../packages/cde/src/index.ts";
import { createPremierClient, type StandardSchemaV1 } from "../../../packages/client/src/index.ts";
import { createPremierCellClass, createPremierWorkerHandler, signRpcRequest } from "../../../packages/runtime/src/index.ts";
import { createNamespace, createWorkerdShapedState } from "./helpers.ts";

function signedClient(dropFirstResponse = false, signing?: (attempt: number) => Promise<void>) {
  const secret = crypto.randomUUID();
  const rpcKeyRing = { activeKid: "k1", keys: { k1: secret } };
  const calls: unknown[] = [];
  const batches: number[][] = [];
  const Cell = createPremierCellClass({
    workflows: [],
    rpcKeyRing,
    methods: { echo: (value) => { calls.push(value); return { value }; } },
  });
  const state = createWorkerdShapedState();
  const CELL = createNamespace(() => new Cell(state, {}));
  const worker = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing });
  const signed: number[][] = [];
  const client = createPremierClient({
    baseUrl: "https://cell.local",
    headers: async (req) => {
      signed.push(JSON.parse(req.body).map((item: { id: number }) => item.id));
      await signing?.(signed.length);
      return signRpcRequest({ ...req, kid: "k1", secret, tsMs: Date.now(), nonce: crypto.randomUUID(), cellId: "default" });
    },
    retry: { maxAttempts: 2, baseDelayMs: 0 },
    fetch: async (input, init) => {
      batches.push(JSON.parse(String(init?.body)).map((item: { id: number }) => item.id));
      const response = await worker.fetch(new Request(input, init), { CELL });
      if (dropFirstResponse && batches.length === 1) {
        await response.arrayBuffer();
        return new Response("gateway unavailable", { status: 503 });
      }
      return response;
    },
  });
  return { client, calls, batches, signed, state };
}

for (const retry of [false, true]) {
  test(`aborting a parent while signing a ${retry ? "retry" : "first request"} re-signs only surviving calls`, async () => {
    const controller = new AbortController();
    const { client, calls, batches, signed } = signedClient(retry, async attempt => {
      if (attempt === (retry ? 2 : 1)) controller.abort();
    });
    const parent = client.pipe("echo", ["parent"], { idempotencyKey: "p", signal: controller.signal });
    const child = client.pipe("echo", [parent.ref("value")], { idempotencyKey: "c" });
    const grandchild = client.call("echo", [child.ref("value")], { idempotencyKey: "g" });
    const sibling = client.call("echo", ["independent"], retry ? { idempotencyKey: "s" } : {});
    await Promise.all([
      assert.rejects(parent, { code: "PREMIER_E_ABORTED" }),
      assert.rejects(child, { code: "PREMIER_E_PIPELINE_UPSTREAM" }),
      assert.rejects(grandchild, { code: "PREMIER_E_PIPELINE_UPSTREAM" }),
      sibling,
    ]);
    assert.deepEqual(await sibling, { value: "independent" });
    assert.deepEqual(signed.at(-1), [3]);
    assert.deepEqual(batches, retry ? [[0, 1, 2, 3], [3]] : [[3]]);
    assert.deepEqual(calls, retry ? ["parent", "parent", "parent", "independent"] : ["independent"]);
  });
}

test("omitted and null arguments have distinct fingerprints and refuse ambiguous old keys", async () => {
  const { client, calls, state } = signedClient();
  for (const first of [undefined, null]) {
    const opts = { idempotencyKey: String(first) };
    const response = await client.call("echo", [first], opts);
    assert.deepEqual(await client.call("echo", [first], opts), response);
    await assert.rejects(client.call("echo", [first === null ? undefined : null], opts), { code: "PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED" });
  }
  const hash = (value: unknown) => createHash("sha256").update(encode(["echo", value], "WIRE_SANDBOX")).digest("hex");
  state.storage.sql.exec("UPDATE _premier_idempotency SET args_hash = ?", hash(null));
  for (const value of [undefined, null]) {
    await assert.rejects(client.call("echo", [value], { idempotencyKey: "null" }), { code: "PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED" });
  }
  await client.call("echo", [{ ok: true }], { idempotencyKey: "other" });
  assert.equal(state.storage.sql.exec("SELECT args_hash FROM _premier_idempotency WHERE idempotency_key = 'other'").one().args_hash, hash({ ok: true }));
  assert.deepEqual(calls, [undefined, null, { ok: true }]);
});

test("signed pipeline preserves call order across async and sync input transforms", async () => {
  const { client, calls, batches } = signedClient();
  const schema = (validate: StandardSchemaV1["~standard"]["validate"]): StandardSchemaV1 =>
    ({ "~standard": { version: 1, vendor: "test", validate } });
  const first = client.pipe("echo", ["hello"], { inputSchema: schema(async (v) => ({ value: String(v).toUpperCase() })) });
  const second = client.pipe("echo", [first.ref("value")], { inputSchema: schema((v) => ({ value: [v] })) });
  const third = client.call("echo", [second.ref("value", 0)]);
  const sibling = client.call("echo", ["other"]);
  assert.deepEqual(await Promise.all([first, second, third, sibling]), [
    { value: "HELLO" }, { value: ["HELLO"] }, { value: "HELLO" }, { value: "other" },
  ]);
  assert.deepEqual(calls, ["HELLO", ["HELLO"], "HELLO", "other"]);
  assert.deepEqual(batches, [[0, 1, 2, 3]]);
});

test("signed retry keeps complete keyed chains and independent siblings after a lost response", async () => {
  const { client, calls, batches } = signedClient(true);
  const unsafe = client.pipe("echo", ["once"]);
  const child = client.pipe("echo", [unsafe.ref("value")], { idempotencyKey: "child" });
  const grandchild = client.call("echo", [child.ref("value")], { idempotencyKey: "grandchild" });
  const safe = client.pipe("echo", ["safe"], { idempotencyKey: "safe" });
  const mixed = client.call("echo", [[safe.ref("value"), unsafe.ref("value")]], { idempotencyKey: "mixed" });
  const independent = client.call("echo", ["other"], { idempotencyKey: "other" });
  const dependent = client.call("echo", [safe.ref("value")], { idempotencyKey: "dependent" });
  await Promise.all([
    ...[unsafe, child, grandchild, mixed].map((call) => assert.rejects(call, { code: "PREMIER_E_HTTP", status: 503 })),
    Promise.all([safe, independent, dependent]).then((results) =>
      assert.deepEqual(results, [{ value: "safe" }, { value: "other" }, { value: "safe" }])),
  ]);
  assert.deepEqual(batches, [[0, 1, 2, 3, 4, 5, 6], [3, 5, 6]]);
  assert.deepEqual(calls, ["once", "once", "once", "safe", ["safe", "once"], "other", "safe"]);
});
