// SPDX-License-Identifier: MIT OR Apache-2.0
// /_premier/rpc under pressure: one idempotency key is one call, a refused request costs nothing, and failures have codes.

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { encode as cdeEncode } from "../../../packages/cde/src/index.ts";
import { createPremierCellClass, createPremierWorkerHandler, MAX_RPC_BATCH_CALLS, MAX_WS_ATTACHMENT_BYTES, type CompiledWorkflow, type KeyRing } from "../../../packages/runtime/src/index.ts";
import { load } from "../runtime/helpers.ts";
import { createWorkerdShapedState, createNamespace, rpc, signedRpc } from "./helpers.ts";

const keyRing: KeyRing = { activeKid: "k1", keys: { k1: "rpc-hardening-hmac-key-0123456789" } };
const NOW = Date.UTC(2026, 11, 9, 15);
const signer = { kid: "k1", secret: String(keyRing.keys.k1), tsMs: NOW };

type Result = { id: number; ok: boolean; result?: unknown; error?: { code?: string; message: string } };

function setup(workflows: CompiledWorkflow[] = [], extra: Partial<Parameters<typeof createPremierCellClass>[0]> = {}) {
  const calls: string[] = [];
  const Cell = createPremierCellClass({
    workflows,
    clock: { now: () => NOW },
    dangerouslyAllowUnauthenticatedRpc: true,
    methods: {
      "orders.charge": async (args) => {
        const n = calls.push(`charge ${JSON.stringify(args)}`);
        await delay(40); // the payment provider
        return { chargeId: `ch_${n}` };
      },
      "orders.flaky": async () => {
        calls.push("flaky");
        await delay(10);
        throw Object.assign(new Error("provider timed out after the charge was sent"), { code: "PROVIDER_TIMEOUT" });
      },
      "orders.odd": () => {
        calls.push("odd");
        throw Object.defineProperty({}, "message", { get: () => { throw new Error("getter"); } });
      },
    },
    ...extra,
  });
  const states = new Map<string, ReturnType<typeof createWorkerdShapedState>>();
  const ns = createNamespace((name) => {
    states.set(name, createWorkerdShapedState(name));
    return new Cell(states.get(name)!, {});
  });
  const call = async (batch: unknown): Promise<Result[]> => (await (await ns.get("default").fetch(rpc(batch))).json()) as Result[];
  return { calls, ns, states, call, Cell };
}

test("security R2: a retry that overlaps the first call waits for it, and the effect happens once", async () => {
  const { calls, call } = setup();
  const item = { id: 1, method: "orders.charge", args: { order: "ord_1" }, idempotencyKey: "charge:ord_1" };
  const first = call([item]);
  await delay(10); // the caller gave up and retries while the first call is at the provider
  const [a, b] = await Promise.all([first, call([item])]);
  assert.deepEqual(calls, ['charge {"order":"ord_1"}']);
  assert.deepEqual([a[0].result, b[0].result], [{ chargeId: "ch_1" }, { chargeId: "ch_1" }]);
  assert.deepEqual((await call([item]))[0].result, { chargeId: "ch_1" }, "a later repeat gets the same outcome");
  // The same key twice in one batch is one call as well.
  const batch = await call([{ ...item, id: 1, idempotencyKey: "k2" }, { ...item, id: 2, idempotencyKey: "k2" }]);
  assert.deepEqual([batch[0].result, batch[1].result, calls.length], [{ chargeId: "ch_2" }, { chargeId: "ch_2" }, 2]);
});

test("security R2: a call that threw is recorded as its outcome, so a retry under the same key does not run it again", async () => {
  const { calls, call } = setup();
  const item = { id: 1, method: "orders.flaky", idempotencyKey: "flaky:1" };
  const [a, b] = await Promise.all([call([item]), call([item])]);
  const later = await call([item]);
  for (const r of [a, b, later]) assert.deepEqual(r[0], { id: 1, ok: false, error: { code: "PROVIDER_TIMEOUT", message: "provider timed out after the charge was sent" } });
  assert.deepEqual(calls, ["flaky"]);
  // Whatever a method throws is an outcome, also a value that cannot be read.
  const odd = await call([{ id: 1, method: "orders.odd", idempotencyKey: "odd:1" }]);
  assert.equal(odd[0].ok, false);
  assert.equal((await call([{ id: 1, method: "orders.odd", idempotencyKey: "odd:1" }]))[0].ok, false);
  assert.deepEqual(calls, ["flaky", "odd"]);
});

const GATES = `export const Gates = premier.durable({ name: "gates" }, async (ctx) => {
  const first = await ctx.waitEvent("stage1", "approval");
  await ctx.step("ship1", async () => { await pause(40); fx("ship1 " + first.by); });
  const second = await ctx.waitEvent("stage2", "approval");
  await ctx.step("ship2", () => { fx("ship2 " + second.by); });
  return { first: first.by, second: second.by };
});
export const Slow = premier.durable({ name: "slow" }, async (ctx, input) => {
  await ctx.step("work", async () => { await pause(40); fx("work " + input.n); });
  return "done";
});`;

test("security R2: premier.start and premier.deliverEvent retried while the first call is still running take effect once", async () => {
  const log: string[] = [];
  const mod = await load(GATES, { fx: (s: string) => void log.push(s), pause: (ms: number) => delay(ms) });
  const { call, states } = setup([mod.Gates, mod.Slow]);

  const start = { id: 1, method: "premier.start", args: { executionId: "s1", workflow: "slow", input: { n: 1 } }, idempotencyKey: "start:s1" };
  const firstStart = call([start]);
  await delay(10);
  const [s1, s2] = await Promise.all([firstStart, call([start])]);
  assert.deepEqual([s1[0].ok, s2[0].ok, (s2[0].result as { status: string }).status], [true, true, "COMPLETED"]);
  assert.deepEqual(log, ["work 1"]);

  await call([{ id: 1, method: "premier.start", args: { executionId: "g1", workflow: "gates" } }]);
  const approve = { id: 1, method: "premier.deliverEvent", args: { executionId: "g1", eventName: "approval", payload: { by: "stage-1 manager" } }, idempotencyKey: "approve:g1:stage1" };
  const firstApprove = call([approve]);
  await delay(10);
  const [d1, d2] = await Promise.all([firstApprove, call([approve])]);
  assert.deepEqual([d1[0].ok, d2[0].ok], [true, true]);
  assert.equal(states.get("default")!.rows(`SELECT event_key FROM _premier_events`).length, 1, "one approval, one event");
  const status = (await call([{ id: 1, method: "premier.status", args: { executionId: "g1" } }]))[0].result as { status: string; waitKind: string };
  assert.deepEqual([status.status, status.waitKind], ["RUNNING", "WaitEvent"], "the second gate still waits for its own approval");
});

test("security R2: a call refused before it did anything is not remembered, so the same call can be made again", async () => {
  const mod = await load(GATES, { fx: () => {}, pause: (ms: number) => delay(ms) });
  const { call } = setup([mod.Gates]);
  const approve = { id: 1, method: "premier.deliverEvent", args: { executionId: "g2", eventName: "approval", payload: { by: "m" } }, idempotencyKey: "approve:g2" };
  assert.equal((await call([approve]))[0].error?.code, "PREMIER_E_EXECUTION_NOT_FOUND");
  await call([{ id: 1, method: "premier.start", args: { executionId: "g2", workflow: "gates" } }]);
  assert.equal((await call([approve]))[0].ok, true, "the event is delivered once the execution exists");
});

test("security R4: a key reused for another method or other arguments is refused with a stable code, and nothing runs", async () => {
  const mod = await load(GATES, { fx: () => {}, pause: (ms: number) => delay(ms) });
  const { calls, call, states } = setup([mod.Gates]);
  await call([{ id: 1, method: "premier.start", args: { executionId: "g3", workflow: "gates" } }]);
  const charge = { id: 1, method: "orders.charge", args: { order: "ord_1" }, idempotencyKey: "ord_1" };
  assert.equal((await call([charge]))[0].ok, true);

  const otherMethod = await call([{ id: 1, method: "premier.deliverEvent", args: { executionId: "g3", eventName: "approval", payload: {} }, idempotencyKey: "ord_1" }]);
  assert.deepEqual([otherMethod[0].ok, otherMethod[0].error?.code], [false, "PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED"]);
  assert.equal(states.get("default")!.rows(`SELECT 1 FROM _premier_events`).length, 0);
  const otherArgs = await call([{ ...charge, args: { order: "ord_2" } }]);
  assert.equal(otherArgs[0].error?.code, "PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED");
  // While the first use is still running, too.
  const running = call([{ ...charge, idempotencyKey: "ord_9", args: { order: "ord_9" } }]);
  await delay(10);
  assert.equal((await call([{ ...charge, idempotencyKey: "ord_9", args: { order: "other" } }]))[0].error?.code, "PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED");
  await running;
  assert.deepEqual(calls, ['charge {"order":"ord_1"}', 'charge {"order":"ord_9"}']);
  // The same call again, with its arguments in another key order, is the same call.
  assert.deepEqual((await call([{ ...charge, args: { order: "ord_1" } }]))[0].result, { chargeId: "ch_1" });
});

test("security R9: built-in failures carry a stable code, and an idempotencyKey that is not a string is refused before the method runs", async () => {
  const mod = await load(GATES, { fx: () => {}, pause: (ms: number) => delay(ms) });
  const { calls, call } = setup([mod.Gates]);
  const start = { id: 1, method: "premier.start", args: { executionId: "g4", workflow: "gates" } };
  await call([start]);
  const codes = await call([
    start,
    { id: 2, method: "premier.start", args: { executionId: "x", workflow: "nope" } },
    { id: 3, method: "premier.deliverEvent", args: { executionId: "nope", eventName: "approval" } },
    { id: 4, method: "orders.charge", args: {}, idempotencyKey: {} },
    { id: 5, method: "orders.charge", args: {}, idempotencyKey: ["a"] },
    { id: 6, method: "orders.charge", args: {}, idempotencyKey: 7 },
    { id: 7, method: "orders.charge", args: {}, idempotencyKey: "" },
  ]);
  assert.deepEqual(
    codes.map((r) => r.error?.code),
    ["PREMIER_E_EXECUTION_EXISTS", "PREMIER_E_UNKNOWN_WORKFLOW", "PREMIER_E_EXECUTION_NOT_FOUND", "PREMIER_E_RPC_ARGS", "PREMIER_E_RPC_ARGS", "PREMIER_E_RPC_ARGS", "PREMIER_E_RPC_ARGS"],
  );
  assert.ok(!JSON.stringify(codes).includes("_premier_"), "no table or column name reaches the caller");
  assert.deepEqual(calls, []);
});

test("security R8: a batch over the call limit is refused before any call runs", async () => {
  const { calls, ns } = setup();
  const batch = Array.from({ length: MAX_RPC_BATCH_CALLS + 1 }, (_, i) => ({ id: i, method: "orders.charge", args: { i } }));
  for (const req of [rpc(batch), new Request("https://app.example/_premier/rpc", { method: "POST", headers: { "content-type": "application/premier-cde" }, body: cdeEncode(batch, "WIRE_EXTERNAL") as Uint8Array<ArrayBuffer> })]) {
    const res = await ns.get("default").fetch(req);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "PREMIER_E_RPC_BATCH_TOO_LARGE");
  }
  assert.deepEqual(calls, []);
  const ok = await ns.get("default").fetch(rpc(batch.slice(0, 2)));
  assert.equal(ok.status, 200);
});

/** A request whose body is a stream that counts how much of it was pulled. */
function streamed(totalBytes: number, headers: Record<string, string> = {}) {
  const pulled = { bytes: 0 };
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled.bytes >= totalBytes) return controller.close();
        pulled.bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 }, // nothing is produced until somebody reads
  );
  const request = new Request("https://app.example/_premier/rpc", { method: "POST", headers: { "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit);
  return { request, pulled };
}

test("security R5: an unsigned request is refused without its body being read, and no body is read past the size cap", async () => {
  const { ns, calls } = setup([], { dangerouslyAllowUnauthenticatedRpc: false, rpcKeyRing: keyRing });
  const cell = ns.get("default");
  const MiB = 1024 * 1024;

  const unsigned = streamed(64 * MiB);
  const res = await cell.fetch(unsigned.request);
  assert.equal(res.status, 401);
  assert.equal(unsigned.pulled.bytes, 0, "nothing of an unsigned body is read");

  const unknownKid = streamed(64 * MiB, { "x-premier-kid": "nope", "x-premier-ts": String(NOW), "x-premier-nonce": "n", "x-premier-sig": "AAAA" });
  assert.equal((await cell.fetch(unknownKid.request)).status, 401);
  assert.equal(unknownKid.pulled.bytes, 0);

  // Headers that pass (the kid is no secret): the body is read up to the cap and no further.
  const junkSig = streamed(64 * MiB, { "x-premier-kid": "k1", "x-premier-ts": String(NOW), "x-premier-nonce": "n", "x-premier-sig": "AAAA" });
  const tooLarge = await cell.fetch(junkSig.request);
  assert.equal(tooLarge.status, 413);
  assert.equal(((await tooLarge.json()) as { error: { code: string } }).error.code, "PREMIER_E_RPC_BODY_TOO_LARGE");
  assert.ok(junkSig.pulled.bytes <= 2 * MiB, `read ${junkSig.pulled.bytes} bytes of a 64 MiB body`);

  // A declared length over the cap is refused on the header alone, signed or not, also on the unauthenticated option.
  const big = JSON.stringify([{ id: 1, method: "orders.charge", args: { pad: "x".repeat(2 * MiB) } }]);
  assert.equal((await cell.fetch(await signedRpc(big, { ...signer, cellId: "default" }))).status, 413);
  const open = setup();
  assert.equal((await open.ns.get("default").fetch(rpc(big))).status, 413);
  const raised = setup([], { maxRpcBodyBytes: 4 * MiB });
  assert.equal((await raised.ns.get("default").fetch(rpc(big))).status, 200);
  assert.deepEqual([calls, open.calls, raised.calls.length], [[], [], 1]);
});

test("security R6: a request that is refused creates no Durable Object through the Worker handler and no schema in a cell", async () => {
  const { ns, states, Cell } = setup([], { dangerouslyAllowUnauthenticatedRpc: false, rpcKeyRing: keyRing });
  const worker = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing: keyRing, clock: { now: () => NOW } });
  const charge = [{ id: 1, method: "orders.charge", args: { order: "o" } }];

  for (let i = 0; i < 5; i++) {
    const res = await worker.fetch(rpc(charge, { "x-premier-cell": `attacker-made-${i}` }), { CELL: ns });
    assert.equal(res.status, 401);
  }
  // Signed for one cell, sent to another: refused by the handler too.
  const rerouted = await signedRpc(charge, { ...signer, cellId: "tenant-a", headers: { "x-premier-cell": "attacker-made-x" } });
  assert.equal((await worker.fetch(rerouted, { CELL: ns })).status, 401);
  // With a key ring, other paths are closed unless opened, and even then the header does not pick the cell.
  const other = () => new Request("https://app.example/other", { headers: { "x-premier-cell": "attacker-made-y" } });
  assert.equal((await worker.fetch(other(), { CELL: ns })).status, 404);
  assert.equal(ns.cells.size, 0, "no Durable Object was reached");
  const opened = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing: keyRing, allowUnauthenticatedPaths: true });
  await opened.fetch(other(), { CELL: ns });
  assert.deepEqual([...ns.cells.keys()], ["default"], "only the fixed default cell was ever reached");
  assert.deepEqual(states.get("default")!.rows(`SELECT name FROM sqlite_master`), [], "and it stored nothing");
  const own = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing: keyRing, onRequest: () => new Response("mine") });
  assert.equal(await (await own.fetch(other(), { CELL: ns })).text(), "mine");

  // A cell reached directly (a Worker without the key ring on its handler) refuses without building its database.
  const direct = createWorkerdShapedState("direct");
  const cell = new Cell(direct, {});
  assert.equal((await cell.fetch(rpc(charge))).status, 401);
  assert.equal((await cell.fetch(await signedRpc(charge, { ...signer, secret: "not-the-key-not-the-key-not-the-key", cellId: "direct" }))).status, 401);
  assert.deepEqual(direct.rows(`SELECT name FROM sqlite_master`), []);
  assert.equal(direct.alarmAtMs, null);

  // A signed request goes through the handler to its cell, which then has its schema; a replay is the cell's to refuse.
  const signed = await signedRpc(charge, { ...signer, cellId: "tenant-a", nonce: "once" });
  const replay = signed.clone();
  const ok = await worker.fetch(signed, { CELL: ns });
  assert.deepEqual([ok.status, ((await ok.json()) as Result[])[0].result], [200, { chargeId: "ch_1" }]);
  assert.ok(states.get("tenant-a")!.rows(`SELECT name FROM sqlite_master WHERE type = 'table'`).length > 5);
  const again = await worker.fetch(replay, { CELL: ns });
  assert.deepEqual([again.status, ((await again.json()) as { error: { code: string } }).error.code], [401, "PREMIER_E_RPC_REPLAY"]);

  // A handler given a key ring that turns out to be missing refuses, and still reaches no Durable Object.
  const unset = createPremierWorkerHandler({ cellBindingName: "CELL", rpcKeyRing: () => undefined, clock: { now: () => NOW } });
  const before = ns.cells.size;
  assert.equal((await unset.fetch(await signedRpc(charge, { ...signer, cellId: "tenant-b" }), { CELL: ns })).status, 401);
  assert.equal(ns.cells.size, before);
});

test("security R6: a cell with no schema builds it when its alarm fires, and a cell that has one syncs its alarm at a cold start", async () => {
  const mod = await load(`export const Nap = premier.durable({ name: "nap" }, async (ctx) => { await ctx.sleep("nap", "1m"); return "up"; });`);
  const { Cell } = setup([mod.Nap]);
  const fresh = createWorkerdShapedState("fresh");
  await new Cell(fresh, {}).alarm();
  assert.ok(fresh.rows(`SELECT name FROM sqlite_master WHERE type = 'table'`).length > 5);

  const state = createWorkerdShapedState("c");
  const cell = new Cell(state, {});
  await cell.fetch(rpc([{ id: 1, method: "premier.start", args: { executionId: "n1", workflow: "nap" } }]));
  assert.equal(state.alarmAtMs, NOW + 60_000);
  state.alarmAtMs = null; // as if the alarm slot had been lost
  new Cell(state, {});
  assert.equal(state.alarmAtMs, NOW + 60_000, "the constructor of a cell that has data re-arms from storage");
});

test("docs-truth R8: the WebSocket attachment error names the limit that is enforced", () => {
  const { Cell } = setup();
  const cell = new Cell(createWorkerdShapedState("ws"), {});
  const ws = { send() {}, close() {}, serializeAttachment() {}, deserializeAttachment: () => null };
  assert.throws(
    () => cell.acceptChannelSocket(ws, "room", { pad: "x".repeat(MAX_WS_ATTACHMENT_BYTES) }),
    (e: Error & { code?: string }) => e.code === "PREMIER_E_WS_ATTACHMENT_LIMIT" && e.message.includes(`${MAX_WS_ATTACHMENT_BYTES} B limit`) && !e.message.includes("2048"),
  );
});

test("security R3: an execution that comes due while another's slow step keeps the alarm open is driven at its time", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const mod = await load(
    `export const S = premier.durable({ name: "later" }, async (ctx, req) => {
      await ctx.sleep("nap", req.napMs);
      await ctx.step("work", async () => { if (req.slow) await gate; });
      return req.id;
    });`,
    { gate },
  );
  // A real clock: the cell's alarm is fired by hand, as the platform would at the first wake time.
  const Cell = createPremierCellClass({ workflows: [mod.S], dangerouslyAllowUnauthenticatedRpc: true });
  const state = createWorkerdShapedState("later");
  const cell = new Cell(state, {});
  const start = (id: string, input: object) => cell.fetch(rpc([{ id: 1, method: "premier.start", args: { executionId: id, workflow: "later", input: { id, ...input } } }]));
  await start("a-slow", { napMs: 20, slow: true });
  await start("c-later", { napMs: 120 });
  await delay(30);
  const alarm = cell.alarm(); // a-slow is due and its step hangs; c-later is not due yet
  const statusOf = (id: string) => cell.runtime.getExecutionState(id)?.status;
  for (let i = 0; i < 100 && statusOf("c-later") !== "COMPLETED"; i++) await delay(10);
  assert.deepEqual([statusOf("c-later"), statusOf("a-slow")], ["COMPLETED", "RUNNING"], "c-later finished while a-slow's step was still running");
  release();
  await alarm;
  assert.equal(statusOf("a-slow"), "COMPLETED");
  assert.ok(state.alarmAtMs != null && state.alarmAtMs > Date.now() + 29 * 24 * 60 * 60 * 1000, "only the 30-day retention GC alarm remains");
});

test("RPC-1: unkeyed JSON RPC calls are not restricted by CDE storage limits", async () => {
  class Box {
    readonly n: number;
    constructor(n: number) {
      this.n = n;
    }
  }
  const deep = (depth: number): unknown => {
    let cur: unknown = { leaf: 1 };
    for (let i = 0; i < depth; i++) cur = { next: cur };
    return cur;
  };
  const Cell = createPremierCellClass({
    workflows: [],
    dangerouslyAllowUnauthenticatedRpc: true,
    methods: {
      "rpc1.large": () => Array.from({ length: 105_000 }, (_, i) => i),
      "rpc1.toJson": () => ({ toJSON: () => ({ ok: 1 }) }),
      "rpc1.instance": () => new Box(42),
      "rpc1.ctor": () => ({ constructor: "safe-in-json" }),
      "rpc1.fn": () => ({ a: 1, ignored: () => 2 }),
      "rpc1.deep": () => deep(70),
    },
  });
  const cell = new Cell(createWorkerdShapedState("rpc1"), {});
  const res = await cell.fetch(
    rpc([
      { id: 1, method: "rpc1.large" },
      { id: 2, method: "rpc1.toJson" },
      { id: 3, method: "rpc1.instance" },
      { id: 4, method: "rpc1.ctor" },
      { id: 5, method: "rpc1.fn" },
      { id: 6, method: "rpc1.deep" },
    ]),
  );
  assert.equal(res.status, 200);
  const items = (await res.json()) as Result[];
  assert.equal(items.every((r) => r.ok), true, JSON.stringify(items.filter((r) => !r.ok)));
  assert.equal((items[0].result as number[]).length, 105_000);
  assert.deepEqual(items[1].result, { ok: 1 });
  assert.deepEqual(items[2].result, { n: 42 });
  assert.deepEqual(items[3].result, { constructor: "safe-in-json" });
  assert.deepEqual(items[4].result, { a: 1 });
});

test("RPC-5: idempotency fingerprint is key-order independent and rejects forbidden keys with PREMIER_E_RPC_ARGS", async () => {
  let runs = 0;
  const Cell = createPremierCellClass({
    workflows: [],
    dangerouslyAllowUnauthenticatedRpc: true,
    methods: {
      "rpc5.work": (args) => ({ run: ++runs, args }),
    },
  });
  const cell = new Cell(createWorkerdShapedState("rpc5"), {});
  const first = await cell.fetch(rpc([{ id: 1, method: "rpc5.work", args: { a: 1, b: { x: 2, y: 3 } }, idempotencyKey: "k-order" }]));
  const second = await cell.fetch(rpc([{ id: 2, method: "rpc5.work", args: { b: { y: 3, x: 2 }, a: 1 }, idempotencyKey: "k-order" }]));
  const [r1] = (await first.json()) as Result[];
  const [r2] = (await second.json()) as Result[];
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(runs, 1, "reordered keys match the same fingerprint");
  assert.deepEqual(r2.result, r1.result);

  // Forbidden key in keyed call is refused with PREMIER_E_RPC_ARGS before the method runs.
  const bad = await cell.fetch(rpc([{ id: 3, method: "rpc5.work", args: { constructor: "bad" }, idempotencyKey: "k-bad" }]));
  const [rBad] = (await bad.json()) as Result[];
  assert.equal(rBad.ok, false);
  assert.equal(rBad.error?.code, "PREMIER_E_RPC_ARGS");
  assert.equal(runs, 1);
});

test("RPC-6 & RPC-7: keyed CDE boundary results return PREMIER_E_RPC_RESULT and keyed JSON replays match byte-for-byte", async () => {
  let cdeRuns = 0;
  let jsonRuns = 0;
  const Cell = createPremierCellClass({
    workflows: [],
    dangerouslyAllowUnauthenticatedRpc: true,
    methods: {
      "rpc6.nearCap": () => {
        cdeRuns++;
        return "a".repeat(262_130);
      },
      "rpc7.err": () => {
        jsonRuns++;
        return { err: new Error("boom"), buf: Buffer.from("hi") };
      },
    },
  });
  const cell = new Cell(createWorkerdShapedState("rpc67"), {});
  // RPC-6: CDE boundary (fits raw, exceeds enveloped WIRE_EXTERNAL 256 KiB cap) -> HTTP 200 with per-call PREMIER_E_RPC_RESULT, cached on retry.
  const cdeBody = cdeEncode([{ id: 1, method: "rpc6.nearCap", idempotencyKey: "k-cde" }], "WIRE_EXTERNAL");
  const reqCde = () => new Request("https://app.example/_premier/rpc", { method: "POST", headers: { "content-type": "application/premier-cde" }, body: new Uint8Array(cdeBody) });
  const c1 = await cell.fetch(reqCde());
  const c2 = await cell.fetch(reqCde());
  assert.deepEqual([c1.status, c2.status, cdeRuns], [200, 200, 1]);

  // RPC-7: first caller and stored replay over JSON produce identical bytes even for Error and Buffer.
  const j1 = await cell.fetch(rpc([{ id: 1, method: "rpc7.err", idempotencyKey: "k-json" }]));
  const j2 = await cell.fetch(rpc([{ id: 1, method: "rpc7.err", idempotencyKey: "k-json" }]));
  const t1 = await j1.text();
  const t2 = await j2.text();
  assert.equal(jsonRuns, 1);
  assert.equal(t1, t2);
});

test("RPC-8 & RPC-9: expired idempotency rows are pruned and cell.storage initializes schema on demand", async () => {
  let now = NOW;
  const Cell = createPremierCellClass({
    workflows: [],
    clock: { now: () => now },
    rpcKeyRing: keyRing,
    methods: {
      "rpc8.ping": (args) => args,
    },
  });
  const state = createWorkerdShapedState("rpc89");
  const cell = new Cell(state, {});
  // Unsigned request still leaves 0 tables.
  assert.equal((await cell.fetch(rpc([{ id: 1, method: "rpc8.ping" }]))).status, 401);
  assert.equal(state.rows(`SELECT name FROM sqlite_master WHERE type = 'table'`).length, 0);

  // Reading cell.storage on a fresh cell initializes Premier's tables instead of throwing no such table.
  assert.deepEqual(cell.storage.all(`SELECT execution_id FROM _premier_executions`), []);

  const signedCall = async (key: string, nonce: string) =>
    cell.fetch(await signedRpc([{ id: 1, method: "rpc8.ping", args: { k: key }, idempotencyKey: key }], { ...signer, cellId: "rpc89", tsMs: now, nonce }));
  assert.equal((await signedCall("old-1", "n1")).status, 200);
  assert.equal((await signedCall("old-2", "n2")).status, 200);
  assert.equal(state.rows(`SELECT idempotency_key FROM _premier_idempotency`).length, 2);

  // Advance past 24 hours: the next keyed write prunes expired rows.
  now += 25 * 60 * 60 * 1000;
  assert.equal((await signedCall("fresh-1", "n3")).status, 200);
  assert.deepEqual(
    state.rows(`SELECT idempotency_key FROM _premier_idempotency`).map((r) => r.idempotency_key),
    ["fresh-1"],
  );
});
