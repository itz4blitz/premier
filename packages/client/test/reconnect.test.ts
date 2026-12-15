// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { ActorSocketPool, type ClientWebSocketLike } from "@premierdev/client/channel";
import { createStreamClient } from "@premierdev/client/stream";

class Socket extends EventTarget implements ClientWebSocketLike {
  readyState = 0;
  frames: { t: string; id: number; subId: string; sid: string; sinceCursor?: string }[] = [];
  sent = Promise.withResolvers<void>();
  send(data: string) { this.frames.push(JSON.parse(data)); this.sent.resolve(); }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  close() { this.readyState = 2; }
  closed() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  receive(frame: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
}

test("a late close belongs to the previous stream socket", async () => {
  const sockets: Socket[] = [];
  const client = createStreamClient({ baseUrl: "https://test.local", createWebSocket() {
    const ws = new Socket();
    sockets.push(ws);
    return ws;
  } });
  const first = client.stream("first").next();
  sockets[0].open();
  await sockets[0].sent.promise;
  sockets[0].receive({ t: "done", sid: sockets[0].frames[0].sid });
  assert.equal((await first).done, true);
  const stream = client.stream("second");
  const next = stream.next();
  sockets[1].open();
  await sockets[1].sent.promise;
  sockets[0].closed();
  await Promise.resolve();
  sockets[1].receive({ t: "chunk", sid: sockets[1].frames[0].sid, data: 42 });
  assert.equal((await next).value, 42);
  await stream.return();
});

test("abort before or during connection never sends open or cancels a concurrent stream", async () => {
  const ws = new Socket();
  let connects = 0;
  const client = createStreamClient({ baseUrl: "https://test.local", createWebSocket() { connects++; return ws; } });
  assert.equal((await client.stream("pre", null, { signal: AbortSignal.abort() }).next()).done, true);
  assert.equal(connects, 0);
  const controller = new AbortController();
  const pending = client.stream("abort", null, { signal: controller.signal }).next();
  const other = client.stream("live").next();
  controller.abort();
  ws.open();
  await ws.sent.promise;
  assert.equal((await pending).done, true);
  assert.equal(ws.readyState, 1);
  assert.equal(ws.frames.length, 1);
  assert.equal(ws.frames[0].t, "open");
  ws.receive({ t: "done", sid: ws.frames[0].sid });
  assert.equal((await other).done, true);
});

test("subscription acknowledgement and gap notice never skip replay and request errors reach only their listener", async t => {
  let socket = Promise.withResolvers<Socket>();
  const pool = new ActorSocketPool({ reconnectBaseMs: 0, pingIntervalMs: 0, createWebSocket() {
    const ws = new Socket();
    socket.resolve(ws);
    return ws;
  } });
  t.after(() => pool.closeAll());
  const target = { origin: "https://test.local", actorKind: "cell", actorId: "one" };
  const errors: string[] = [], seen: string[] = [];
  let gaps = 0;
  pool.subscribe(target, { channel: "a", sinceCursor: "abcdefgh:1", onEvent: e => seen.push(e.cursor),
    onError: e => errors.push(e.code), onGapResync: () => gaps++ });
  pool.subscribe(target, { channel: "b", onEvent() {}, onError: () => assert.fail("wrong listener") });
  let ws = await socket.promise;
  ws.open();
  const reconnect = async () => {
    socket = Promise.withResolvers<Socket>();
    ws.closed();
    ws = await socket.promise;
    ws.open();
    return ws.frames[0].sinceCursor;
  };
  const { subId, id } = ws.frames[0];
  ws.receive({ t: "sub_ok", subId, id, cursor: "abcdefgh:3", replayedCount: 2 });
  assert.equal(await reconnect(), "abcdefgh:1");
  ws.receive({ t: "sub_ok", subId, id: ws.frames[0].id, cursor: "abcdefgh:3", replayedCount: 0 });
  assert.equal(await reconnect(), "abcdefgh:1");
  ws.receive({ t: "gap_resync", subId, latestCursor: "abcdefgh:3" });
  assert.equal(gaps, 1);
  assert.equal(await reconnect(), "abcdefgh:1");
  ws.receive({ t: "events", subId, items: [{ cursor: "abcdefgh:2" }, { cursor: "abcdefgh:3" }] });
  assert.deepEqual(seen, ["abcdefgh:2", "abcdefgh:3"]);
  assert.equal(await reconnect(), "abcdefgh:3");
  ws.receive({ t: "error", id: ws.frames[0].id, code: "PREMIER_E_INVALID_CURSOR" });
  assert.deepEqual(errors, ["PREMIER_E_INVALID_CURSOR"]);
});
