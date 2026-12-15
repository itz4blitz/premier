// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { createPremierClient } from "@premierdev/client";
import { ActorSocketPool, type ClientWebSocketLike } from "@premierdev/client/channel";
import {
  createActionHandler, createChannelStore, createWorkflowClient, premierQueryOptions,
  type ChannelSnapshot,
} from "@premierdev/client/adapters";
import { premier } from "../../core/src/index.ts";
import { createPremierCellClass, signRpcRequest } from "../../runtime/src/index.ts";
import { createMockCloudflareDoState } from "../../testing/src/index.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";

const amount = premier.schema<number>({ k: "number", int: true, min: 1 });
const approved = premier.schema<boolean>({ k: "boolean" });

test("typed handles use real signed RPC, stable receipts and fresh reads for SSR", async t => {
  const { Refund } = await load(`
    export const Refund = premier.durable({ name: "refund-agent" }, async (ctx, cents) => {
      const ok = await ctx.waitEvent("await-mgr", "manager-approval");
      return ok ? cents : 0;
    });
  `);
  const secret = crypto.randomUUID();
  const Cell = createPremierCellClass({ workflows: [Refund], rpcKeyRing: { activeKid: "k1", keys: { k1: secret } } });
  const state = createMockCloudflareDoState();
  t.after(() => state.close());
  const cell = new Cell(state, {});
  const batches: Array<Array<{ method: string; idempotencyKey?: string }>> = [];
  const client = createPremierClient({
    baseUrl: "https://cell.local",
    headers(request) {
      batches.push(JSON.parse(request.body));
      return signRpcRequest({ ...request, cellId: "default", kid: "k1", secret, tsMs: Date.now(), nonce: crypto.randomUUID() });
    },
    fetch: (url, init) => cell.fetch(new Request(url, init)),
  });
  const refunds = createWorkflowClient(client, {
    name: "refund-agent", input: amount, result: amount, events: { "manager-approval": approved },
  });
  assert.throws(() => refunds.get("../other"), /execution ID/);
  const h = refunds.get("refund:001");
  await assert.rejects(h.start(-1), { code: "PREMIER_E_VALIDATION" });
  // @ts-expect-error the input schema declares a number
  await assert.rejects(h.start("10"), { code: "PREMIER_E_VALIDATION" });
  // @ts-expect-error the event schema declares a boolean
  await assert.rejects(h.send("manager-approval", "yes", { idempotencyKey: "approval:1" }), { code: "PREMIER_E_VALIDATION" });
  // @ts-expect-error an undeclared event is not a valid operation
  await assert.rejects(h.send("typo", true, { idempotencyKey: "approval:1" }), /Unknown workflow event/);
  // @ts-expect-error a persisted event key is required
  await assert.rejects(h.send("manager-approval", true), /idempotency key/);
  assert.equal(batches.length, 0);
  const receipt = await h.start(2500);
  assert.equal(receipt.waitKind, "WaitEvent");
  assert.equal(batches[0][0].idempotencyKey, "refund:001:start");
  const wrong = createWorkflowClient(client, { name: "another", events: { "manager-approval": approved } }).get(h.executionId);
  const before = () => ["executions", "events", "idempotency"].map(table => state.storage.all("SELECT * FROM _premier_" + table));
  const original = before();
  await assert.rejects(wrong.cancel(), { code: "PREMIER_E_WORKFLOW_MISMATCH" });
  await assert.rejects(wrong.send("manager-approval", false, { idempotencyKey: "approval:1" }), { code: "PREMIER_E_WORKFLOW_MISMATCH" });
  assert.deepEqual(before(), original);
  const action = createActionHandler({
    schema: approved, authorize: req => req.headers.get("x-test-role") === "manager",
    run: (ok, request) => h.send("manager-approval", ok, { idempotencyKey: "approval:1", signal: request.signal }),
  });
  const post = () => action(new Request("https://app.local/decision", {
    method: "POST", headers: { "content-type": "application/json", "x-test-role": "manager" }, body: "true",
  }));
  const done = await (await post()).json();
  assert.equal(done.result, 2500);
  assert.deepEqual(await (await post()).json(), done);
  assert.deepEqual(await h.start(2500), receipt);
  const query = premierQueryOptions(h, "cell:viewer");
  assert.deepEqual(query.queryKey, ["premier", "cell:viewer", "refund-agent", "refund:001"]);
  const [latest, missing] = await Promise.all([query.queryFn(), refunds.get("missing").status()]);
  assert.equal(missing, null);
  assert.ok(latest?.status === "COMPLETED");
  const value: number = latest.result;
  assert.equal(value, 2500);
  assert.deepEqual(batches.at(-1)?.map(item => item.idempotencyKey), [undefined, undefined]);
  const sent = batches.length;
  await assert.rejects(query.queryFn({ signal: AbortSignal.abort() }), { code: "PREMIER_E_ABORTED" });
  assert.equal(batches.length, sent);
  const another = refunds.get("refund:002");
  await another.start(10);
  assert.equal((await another.cancel()).status, "CANCELLED");
  assert.equal(batches.at(-1)?.[0].idempotencyKey, "refund:002:cancel");
});

test("reject invalid output, cross-workflow and cross-execution receipts", async () => {
  for (const [executionId, durableName, result] of [["a", "pay", -1], ["b", "pay", 1], ["a", "other", 1]]) {
    const client = createPremierClient({ fetch: async () => Response.json([
      { id: 0, ok: true, result: { executionId, durableName, status: "COMPLETED", result } },
    ]) });
    const h = createWorkflowClient(client, { name: "pay", result: amount }).get("a");
    await assert.rejects(h.status(), { code: "PREMIER_E_SCHEMA_OUTPUT" });
  }
});

test("fetch actions require validated JSON and explicit access before invoking application code", async () => {
  let calls = 0;
  const action = createActionHandler({
    schema: amount,
    authorize: async (_req, v) => v !== 3,
    maxBodyBytes: 4,
    run(value) { calls++; if (value === 4) throw Error("internal-only"); return value; },
  });
  const post = (body: string, type = "application/json") => action(new Request("https://app.local/pay", {
    method: "POST", body, headers: { "content-type": type, "content-length": "1" },
  }));
  const get = await action(new Request("https://app.local/pay"));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal((await post("2", "text/plain")).status, 415);
  assert.equal((await post("12345")).status, 413);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("-1")).status, 400);
  assert.equal((await post("3")).status, 403);
  assert.equal(calls, 0);
  const error = await post("4");
  assert.equal(error.status, 500);
  assert.doesNotMatch(await error.text(), /internal-only/);
  const success = await post("2", "application/json; charset=utf-8");
  assert.equal(success.headers.get("cache-control"), "no-store");
  assert.equal(await success.json(), 2);
});

function makePool() {
  const frames: Array<{ t: string; subId: string; sinceCursor?: string }> = [];
  const events = new EventTarget();
  const ws: ClientWebSocketLike = {
    readyState: 0,
    addEventListener: (type, listener) => events.addEventListener(type, listener),
    send: data => frames.push(JSON.parse(data)),
    close() {},
  };
  const pool = new ActorSocketPool({ pingIntervalMs: 0, createWebSocket: () => ws });
  return {
    pool, frames,
    open() {
      Object.assign(ws, { readyState: 1 });
      events.dispatchEvent(new Event("open"));
    },
    receive(frame: unknown) { events.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); },
  };
}
const target = { origin: "https://cell.local", actorKind: "cell", actorId: "orders", authPartition: "user-1" };

test("SSR snapshots hydrate on demand with independent replay cursors, deduplication and abortable subscriptions", t => {
  const { pool, frames, open, receive } = makePool();
  t.after(() => pool.closeAll());
  const make = (n: number) => createChannelStore<number, number>({
    pool, target, channel: "status", initial: { snapshot: n, cursor: "abcdefgh:" + n },
    reduce: (state, event) => state + event.payload,
    reload: async () => assert.fail("unexpected gap"), onError: error => assert.fail(String(error)),
  });
  const first = make(1);
  const second = make(2);
  assert.equal(first.getSnapshot(), first.getServerSnapshot());
  assert.equal(pool.connectionCount(), 0);
  const controller = new AbortController();
  let updates = 0;
  const off = first.subscribe(() => updates++, controller.signal);
  const stop = second.subscribe(() => {});
  open();
  assert.equal(pool.connectionCount(), 1);
  assert.deepEqual(frames.map(f => f.sinceCursor), ["abcdefgh:1", "abcdefgh:2"]);
  receive({ t: "events", subId: frames[0].subId, items: [
    { cursor: "abcdefgh:2", payload: 1 }, { cursor: "abcdefgh:2", payload: 10 }, { cursor: "abcdefgh:5", payload: 3 },
  ] });
  assert.equal(updates, 2);
  assert.equal(first.getSnapshot().snapshot, 5);
  assert.equal(first.getServerSnapshot().snapshot, 1);
  assert.equal(second.getSnapshot().snapshot, 2);
  controller.abort();
  off();
  assert.equal(frames.filter(f => f.t === "unsub").length, 1);
  receive({ t: "event", subId: frames[0].subId, cursor: "abcdefgh:7", payload: 10 });
  assert.equal(first.getSnapshot().snapshot, 5);
  const remount = first.subscribe(() => {});
  assert.equal(frames.at(-1)?.sinceCursor, "abcdefgh:5");
  remount();
  stop();
});

test("gap recovery uses the new cursor and drops a stale reload after unmount", async t => {
  const { pool, frames, open, receive } = makePool();
  t.after(() => pool.closeAll());
  const pending: Array<{ signal: AbortSignal; resolve: (s: ChannelSnapshot<number>) => void }> = [];
  const store = createChannelStore<number, number>({
    pool, target, channel: "status", initial: { snapshot: 1, cursor: "abcdefgh:1" },
    reduce: (s, e) => s + e.payload,
    reload: signal => new Promise(resolve => pending.push({ signal, resolve })), onError: error => assert.fail(String(error)),
  });
  let events = 0;
  const off = store.subscribe(() => events++);
  open();
  receive({ t: "gap_resync", subId: frames[0].subId, latestCursor: "abcdefgh:6" });
  assert.equal(frames.at(-1)?.t, "unsub");
  pending[0].resolve({ snapshot: 7, cursor: "abcdefgh:7" });
  await Promise.resolve();
  const next = frames.at(-1)!;
  assert.equal(next.sinceCursor, "abcdefgh:7");
  receive({ t: "event", subId: next.subId, cursor: "abcdefgh:8", payload: 1 });
  assert.equal(store.getSnapshot().snapshot, 8);
  receive({ t: "gap_resync", subId: next.subId, latestCursor: "abcdefgh:10" });
  off();
  assert.equal(pending[1].signal.aborted, true);
  pending[1].resolve({ snapshot: 10, cursor: "abcdefgh:10" });
  await Promise.resolve();
  assert.equal(events, 2);
  assert.equal(store.getSnapshot().snapshot, 8);
});
