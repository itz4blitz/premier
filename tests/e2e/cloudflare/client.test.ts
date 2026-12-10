// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/client against the real cell class: no fake in between, so the two halves have to speak one protocol.

import test from "node:test";
import assert from "node:assert/strict";
import { createPremierClient, PremierRpcError } from "../../../packages/client/src/index.ts";
import { createPremierCellClass, createPremierWorkerHandler, signRpcRequest, type KeyRing } from "../../../packages/runtime/src/index.ts";
import { load } from "../runtime/helpers.ts";
import { createWorkerdShapedState, createNamespace } from "./helpers.ts";

const keyRing: KeyRing = { activeKid: "k1", keys: { k1: "client-test-hmac-key-0123456789!" } };

async function setup() {
  const mod = await load(
    `export const Approval = premier.durable({ name: "cf-approval" }, async (ctx, req) => {
      const hold = await ctx.step("hold", () => ({ holdId: "h_" + req.order }));
      const decision = await ctx.waitEvent("await-mgr", "manager-approval");
      if (!decision.approved) throw new Error("Declined");
      return { status: "refunded", holdId: hold.holdId, by: decision.by };
    });`,
  );
  const Cell = createPremierCellClass({ workflows: [mod.Approval], rpcKeyRing: keyRing });
  const ns = createNamespace((name) => new Cell(createWorkerdShapedState(name), {}));
  const worker = createPremierWorkerHandler({ cellBindingName: "CELL" });
  let requests = 0;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    requests++;
    return worker.fetch(new Request(url, init), { CELL: ns });
  }) as typeof globalThis.fetch;
  let nonce = 0;
  const sign = (cellId: string) => (req: { method: string; pathname: string; body: string }) =>
    signRpcRequest({ ...req, kid: "k1", secret: keyRing.keys.k1, tsMs: Date.now(), nonce: `c-${++nonce}`, cellId });
  return { fetchFn, sign, requests: () => requests };
}

test("F3: createPremierClient drives the cell class: start, deliver an event, read the result", async () => {
  const { fetchFn, sign } = await setup();
  const client = createPremierClient({ baseUrl: "https://app.example", fetch: fetchFn, headers: sign("tenant-a") });

  const started = await client.call<{ status: string; waitKind: string }>("premier.start", [
    { executionId: "refund:1", workflow: "cf-approval", input: { order: "o1" } },
  ]);
  assert.deepEqual([started.status, started.waitKind], ["RUNNING", "WaitEvent"]);

  const delivered = await client.call<{ status: string }>("premier.deliverEvent", [
    { executionId: "refund:1", eventName: "manager-approval", payload: { approved: true, by: "mgr_7" } },
  ]);
  assert.equal(delivered.status, "COMPLETED");

  const state = await client.call<{ status: string; result: unknown }>("premier.status", [{ executionId: "refund:1" }]);
  assert.deepEqual(state.result, { status: "refunded", holdId: "h_o1", by: "mgr_7" });

  // Another cell has never heard of that execution.
  const elsewhere = createPremierClient({ baseUrl: "https://app.example", fetch: fetchFn, headers: sign("tenant-b") });
  assert.equal(await elsewhere.call("premier.status", [{ executionId: "refund:1" }]), null);
});

test("F3/F12: the server's error code and message reach the caller, and one failed call does not fail its batch", async () => {
  const { fetchFn, sign, requests } = await setup();
  const client = createPremierClient({ baseUrl: "https://app.example", fetch: fetchFn, headers: sign("default") });

  const settled = await Promise.allSettled([
    client.call("premier.start", [{ executionId: "e1", workflow: "cf-approval", input: { order: "o2" } }]),
    client.call("premier.start", [{ executionId: "e2", workflow: "no-such-workflow", input: {} }]),
    client.call("refund.cancel", [{ executionId: "e1" }]),
    client.call("premier.status", [{ executionId: "e1" }]),
  ]);
  assert.equal(requests(), 1, "four calls in one tick are one request");
  assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "rejected", "fulfilled"]);
  const [, unknownWf, unknownMethod] = settled as PromiseRejectedResult[];
  assert.ok(unknownWf.reason instanceof PremierRpcError);
  assert.match(unknownWf.reason.message, /Unknown workflow: no-such-workflow/);
  assert.equal(unknownMethod.reason.code, "PREMIER_E_RPC_METHOD");
  assert.match(unknownMethod.reason.message, /refund\.cancel/);

  // A call whose arguments cannot be sent fails alone as well.
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const mixed = await Promise.allSettled([
    client.call("premier.status", [circular]),
    client.call<{ status: string }>("premier.status", [{ executionId: "e1" }]),
  ]);
  assert.deepEqual(mixed.map((s) => s.status), ["rejected", "fulfilled"]);

  // A workflow that fails reports it in the state, as the server sends it.
  await client.call("premier.deliverEvent", [{ executionId: "e1", eventName: "manager-approval", payload: { approved: false } }]);
  const failed = await client.call<{ status: string; error: { message: string } }>("premier.status", [{ executionId: "e1" }]);
  assert.deepEqual([failed.status, failed.error.message], ["FAILED", "Declined"]);

  // A request the server refuses outright says why: here, no signature.
  const anonymous = createPremierClient({ baseUrl: "https://app.example", fetch: fetchFn });
  await assert.rejects(
    () => anonymous.call("premier.status", [{ executionId: "e1" }]),
    (e: unknown) => e instanceof PremierRpcError && e.status === 401 && e.code === "PREMIER_E_RPC_AUTH_MISSING" && /x-premier/.test(e.message),
  );
});

test("F12: an AbortSignal reaches fetch, and aborting one call leaves the rest of its batch alone", async () => {
  const seen: Array<AbortSignal | null | undefined> = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const hangingFetch = (async (_url: unknown, init?: RequestInit) => {
    seen.push(init?.signal);
    await new Promise<void>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      void gate.then(resolve);
    });
    const calls = JSON.parse(String(init?.body)) as Array<{ id: number; method: string }>;
    return new Response(JSON.stringify(calls.map((c) => ({ id: c.id, ok: true, result: c.method }))), { status: 200 });
  }) as typeof globalThis.fetch;

  // One call, one request: its signal aborts the request itself.
  const solo = createPremierClient({ baseUrl: "https://app.example", fetch: hangingFetch });
  const ac = new AbortController();
  const hung = solo.call("slow.one", [{}], { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(seen.length, 1);
  assert.ok(seen[0], "fetch was given a signal");
  ac.abort();
  await assert.rejects(hung, (e: unknown) => e instanceof PremierRpcError && e.code === "PREMIER_E_ABORTED");
  assert.equal(seen[0]!.aborted, true, "the request was aborted, not just the promise");

  // Two calls share a request: aborting one rejects that one, and the other still gets its answer.
  const ac2 = new AbortController();
  const client = createPremierClient({ baseUrl: "https://app.example", fetch: hangingFetch });
  const aborted = client.call("slow.a", [{}], { signal: ac2.signal });
  const kept = client.call<string>("slow.b", [{}]);
  await new Promise((r) => setTimeout(r, 5));
  ac2.abort();
  await assert.rejects(aborted, (e: unknown) => e instanceof PremierRpcError && e.code === "PREMIER_E_ABORTED");
  assert.equal(seen[1]!.aborted, false);
  release();
  assert.equal(await kept, "slow.b");

  // Already aborted: no request at all.
  const before = seen.length;
  await assert.rejects(client.call("slow.c", [{}], { signal: AbortSignal.abort() }), (e: unknown) => (e as PremierRpcError).code === "PREMIER_E_ABORTED");
  assert.equal(seen.length, before);
});

test("F3: the client has no method without a server route", () => {
  const client = createPremierClient({ baseUrl: "https://app.example" });
  assert.deepEqual(Object.keys(client), ["call"]);
});

test("security R8: more calls in one tick than a cell accepts in a request go out as several requests, and every call is answered", async () => {
  const { fetchFn, sign, requests } = await setup();
  const client = createPremierClient({ baseUrl: "https://app.example", fetch: fetchFn, headers: sign("default") });
  const answers = await Promise.all(Array.from({ length: 250 }, (_, i) => client.call("premier.status", [{ executionId: `none-${i}` }])));
  assert.deepEqual([answers.length, answers.every((a) => a === null), requests()], [250, true, 3]);
});
