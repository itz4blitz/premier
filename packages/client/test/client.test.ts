// SPDX-License-Identifier: MIT OR Apache-2.0
// What a caller of @premierdev/client sees when a request goes wrong, against a fetch the test controls.

import test from "node:test";
import assert from "node:assert/strict";
import { PremierRpcError, createPremierClient, type StandardSchemaV1 } from "../src/index.ts";

type Sent = Array<{ id: number; method: string; args: unknown }>;

/** A client whose fetch records each request body and answers with `respond`. */
function clientWith(respond: (sent: Sent) => Response | Promise<Response>) {
  const requests: Sent[] = [];
  const client = createPremierClient({
    baseUrl: "https://app.example/",
    fetch: async (_url, init) => {
      const sent = JSON.parse(String(init?.body)) as Sent;
      requests.push(sent);
      return respond(sent);
    },
  });
  return { client, requests };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rpcError = (code: string, status?: number) => (e: unknown) =>
  e instanceof PremierRpcError && e.code === code && (status === undefined || e.status === status);

test("an HTTP error that is not JSON fails every call in the batch with the status", async () => {
  const { client, requests } = clientWith(() => new Response("<html>Bad Gateway</html>", { status: 502 }));
  const settled = await Promise.allSettled([client.call("a.one"), client.call("a.two")]);
  assert.equal(requests.length, 1);
  for (const s of settled) {
    assert.equal(s.status, "rejected");
    assert.ok(rpcError("PREMIER_E_HTTP", 502)((s as PromiseRejectedResult).reason));
    assert.match(((s as PromiseRejectedResult).reason as Error).message, /HTTP 502/);
  }
});

test("a 200 whose body is not a result array is an error, not a silent undefined", async () => {
  const { client } = clientWith(() => json({ hello: "world" }));
  await assert.rejects(() => client.call("a.one"), rpcError("PREMIER_E_HTTP", 200));
});

test("when fetch itself fails, every call in the batch rejects with that failure", async () => {
  const down = new TypeError("fetch failed");
  const { client } = clientWith(() => Promise.reject(down));
  const settled = await Promise.allSettled([client.call("a.one"), client.call("a.two")]);
  assert.deepEqual(settled.map((s) => (s as PromiseRejectedResult).reason), [down, down]);
});

test("a call the server sent no result for rejects on its own", async () => {
  const { client } = clientWith((sent) => json(sent.filter((c) => c.method !== "a.lost").map((c) => ({ id: c.id, ok: true, result: c.method }))));
  const settled = await Promise.allSettled([client.call("a.one"), client.call("a.lost"), client.call("a.three")]);
  assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.ok(rpcError("PREMIER_E_RPC")((settled[1] as PromiseRejectedResult).reason));
  assert.equal((settled[2] as PromiseFulfilledResult<unknown>).value, "a.three");
});

test("input that fails its schema is never sent; output that fails its schema is rejected", async () => {
  const positive: StandardSchemaV1<number> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v) => (typeof v === "number" && v > 0 ? { value: v } : { issues: [{ message: "must be a positive number" }] }),
    },
  };
  const { client, requests } = clientWith((sent) => json(sent.map((c) => ({ id: c.id, ok: true, result: -1 }))));

  await assert.rejects(
    () => client.call("a.charge", [-5], { inputSchema: positive }),
    (e: unknown) => rpcError("PREMIER_E_VALIDATION", 400)(e) && (e as PremierRpcError).issues?.length === 1,
  );
  assert.equal(requests.length, 0, "nothing was sent");

  await assert.rejects(() => client.call("a.charge", [5], { outputSchema: positive }), rpcError("PREMIER_E_VALIDATION", 400));
  assert.equal(requests.length, 1);
});

test("more than one argument is refused before anything is sent", async () => {
  const { client, requests } = clientWith(() => json([]));
  await assert.rejects(() => client.call("a.one", [1, 2] as never), rpcError("PREMIER_E_RPC_ARGS", 400));
  assert.equal(requests.length, 0);
});
