// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare layer, storage & schema hardening tests:
// - Edge auth gate (zero DO wakeups on 401/413)
// - Secret isolation (PREMIER_RPC_KEY & rpcKeyRing.keys never leak; secretNames allowlist)
// - premier.cancel RPC method
// - Concurrent RPC idempotencyKey locking
// - Max RPC HTTP body size (413 PREMIER_E_RPC_BODY_TOO_LARGE)
// - SingleAlarmMultiplexer onTimer, non-swallowing alarm(), pruning
// - WebSocket fanout resilience on broken socket
// - _premier_rpc_nonces(expires_at_ms) index
// - workerd-storage.ts SQL statement splitter, KV rollback safety, alarm promise rejection handling

import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import {
  createPremierCellClass,
  createPremierWorkerHandler,
  createWorkerdStorageAdapter,
  ensureRuntimeSchema,
  type CloudflareWebSocketLike,
  type KeyRing,
  type MultiplexedTimer,
  type WorkerdDoStorageLike,
} from "../../../packages/runtime/src/index.ts";
import { splitSqlStatements } from "../../../packages/runtime/src/workerd-storage.ts";
import { load } from "../runtime/helpers.ts";
import { createNamespace, createWorkerdShapedState, rpc, signedRpc } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 10, 12);
const RPC_SECRET = "edge-auth-hmac-secret-0123456789!!";
const KEY_RING: KeyRing = { activeKid: "k1", keys: { k1: RPC_SECRET } };

test("Edge auth gate: rejects unauthenticated, tampered, wrong-cell, and oversized RPC at Worker edge with ZERO DO wakeups", async () => {
  let doWakeups = 0;
  const Cell = createPremierCellClass({
    workflows: [],
    clock: { now: () => NOW },
    rpcKeyRing: KEY_RING,
    methods: { ping: () => ({ pong: true }) },
  });
  const baseNs = createNamespace((name) => new Cell(createWorkerdShapedState(name), {}));
  const trackedNs = {
    idFromName(name: string) {
      doWakeups++;
      return baseNs.idFromName(name);
    },
    get(id: unknown) {
      return baseNs.get(id as { name: string; toString(): string });
    },
  };

  const worker = createPremierWorkerHandler({
    cellBindingName: "CELL",
    rpcKeyRing: KEY_RING,
    maxBodyBytes: 256,
    clock: { now: () => NOW },
  });

  // 1. Missing auth headers -> 401, 0 DO wakeups
  const resNoAuth = await worker.fetch(rpc([{ id: 1, method: "ping" }]), { CELL: trackedNs });
  assert.equal(resNoAuth.status, 401);
  assert.equal(doWakeups, 0);

  // 2. Wrong cell signature -> 401, 0 DO wakeups
  const wrongCellReq = await signedRpc([{ id: 1, method: "ping" }], {
    cellId: "other-cell",
    kid: "k1",
    secret: RPC_SECRET,
    tsMs: NOW,
    headers: { "x-premier-cell": "target-cell" },
  });
  const resWrongCell = await worker.fetch(wrongCellReq, { CELL: trackedNs });
  assert.equal(resWrongCell.status, 401);
  assert.equal(doWakeups, 0);

  // 3. Oversized body (> 256 bytes) -> 413 PREMIER_E_RPC_BODY_TOO_LARGE, 0 DO wakeups
  const bigBody = JSON.stringify([{ id: 1, method: "ping", args: { pad: "x".repeat(400) } }]);
  const bigReq = await signedRpc(bigBody, { cellId: "default", kid: "k1", secret: RPC_SECRET, tsMs: NOW });
  const resBig = await worker.fetch(bigReq, { CELL: trackedNs });
  assert.equal(resBig.status, 413);
  assert.equal(((await resBig.json()) as { error: { code: string } }).error.code, "PREMIER_E_RPC_BODY_TOO_LARGE");
  assert.equal(doWakeups, 0);

  // 4. Valid signed request -> wakes DO once and succeeds
  const okReq = await signedRpc([{ id: 1, method: "ping" }], { cellId: "tenant-1", kid: "k1", secret: RPC_SECRET, tsMs: NOW });
  const resOk = await worker.fetch(okReq, { CELL: trackedNs });
  assert.equal(resOk.status, 200);
  assert.equal(doWakeups, 1);
});

test("Secret isolation: PREMIER_RPC_KEY and rpcKeyRing values never leak into runtime.secrets, and secretNames restricts env keys", async () => {
  const env = {
    PREMIER_RPC_KEY: RPC_SECRET,
    ALIAS_FOR_RPC_KEY: RPC_SECRET,
    STRIPE_KEY: "sk_live_allowed",
    INTERNAL_UNLISTED: "do_not_expose",
  };

  // Without secretNames: PREMIER_RPC_KEY and ALIAS_FOR_RPC_KEY (same value as rpcKeyRing) are excluded.
  const CellDefault = createPremierCellClass({
    workflows: [],
    rpcKeyRing: (e) => ({ activeKid: "k1", keys: { k1: String(e.PREMIER_RPC_KEY) } }),
  });
  const c1 = new CellDefault(createWorkerdShapedState("s1"), env);
  assert.equal(c1.runtime.secrets.PREMIER_RPC_KEY, undefined);
  assert.equal(c1.runtime.secrets.ALIAS_FOR_RPC_KEY, undefined);
  assert.equal(c1.runtime.secrets.STRIPE_KEY, "sk_live_allowed");
  assert.equal(c1.runtime.secrets.INTERNAL_UNLISTED, "do_not_expose");

  // With secretNames allowlist: ONLY listed non-RPC env keys are copied.
  const CellScoped = createPremierCellClass({
    workflows: [],
    secretNames: ["STRIPE_KEY", "PREMIER_RPC_KEY"],
    rpcKeyRing: (e) => ({ activeKid: "k1", keys: { k1: String(e.PREMIER_RPC_KEY) } }),
  });
  const c2 = new CellScoped(createWorkerdShapedState("s2"), env);
  assert.equal(c2.runtime.secrets.STRIPE_KEY, "sk_live_allowed");
  assert.equal(c2.runtime.secrets.INTERNAL_UNLISTED, undefined);
  assert.equal(c2.runtime.secrets.PREMIER_RPC_KEY, undefined);
});

test("premier.cancel over RPC cancels a parked workflow and runs its compensations", async () => {
  const undone: string[] = [];
  const mod = await load(
    `export const Cancelable = premier.durable({ name: "rpc-cancel-wf" }, async (ctx) => {
      await ctx.step("hold", {
        run: () => "held",
        compensate: () => { undone.push("released"); },
      });
      await ctx.waitEvent("wait", "go");
      return "done";
    });`,
    { undone },
  );

  const Cell = createPremierCellClass({
    workflows: [mod.Cancelable],
    dangerouslyAllowUnauthenticatedRpc: true,
  });
  const cell = new Cell(createWorkerdShapedState("c1"), {});

  const startRes = await cell.fetch(rpc([{ id: 1, method: "premier.start", args: { executionId: "e-can", workflow: "rpc-cancel-wf", input: {} } }]));
  assert.equal(startRes.status, 200);
  const [started] = (await startRes.json()) as Array<{ ok: boolean; result: { status: string; waitKind: string } }>;
  assert.equal(started.ok, true);
  assert.deepEqual([started.result.status, started.result.waitKind], ["RUNNING", "WaitEvent"]);

  const cancelRes = await cell.fetch(rpc([{ id: 2, method: "premier.cancel", args: { executionId: "e-can" } }]));
  assert.equal(cancelRes.status, 200);
  const [cancelled] = (await cancelRes.json()) as Array<{ ok: boolean; result: { status: string } }>;
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.result.status, "CANCELLED");
  assert.deepEqual(undone, ["released"]);
});

test("Concurrent RPC idempotencyKey lock: simultaneous requests with the same key run the method only once", async () => {
  let runs = 0;
  const Cell = createPremierCellClass({
    workflows: [],
    dangerouslyAllowUnauthenticatedRpc: true,
    methods: {
      "slow.charge": async (args) => {
        const n = ++runs;
        await delay(30);
        return { run: n, amount: (args as { amount: number }).amount };
      },
    },
  });
  const cell = new Cell(createWorkerdShapedState("idem"), {});
  const body = [{ id: 1, method: "slow.charge", args: { amount: 99 }, idempotencyKey: "charge-once-1" }];

  const [r1, r2, r3] = await Promise.all([cell.fetch(rpc(body)), cell.fetch(rpc(body)), cell.fetch(rpc(body))]);
  const [b1, b2, b3] = await Promise.all([r1.json(), r2.json(), r3.json()]);
  assert.equal(runs, 1, "concurrent requests with identical idempotencyKey must execute only once");
  assert.deepEqual(b1, [{ id: 1, ok: true, result: { run: 1, amount: 99 } }]);
  assert.deepEqual(b2, b1);
  assert.deepEqual(b3, b1);
});

test("Max RPC body size enforced directly on PremierDurableCell.fetch (413 PREMIER_E_RPC_BODY_TOO_LARGE)", async () => {
  const Cell = createPremierCellClass({
    workflows: [],
    dangerouslyAllowUnauthenticatedRpc: true,
    maxBodyBytes: 128,
    methods: { ping: () => "ok" },
  });
  const cell = new Cell(createWorkerdShapedState("cap"), {});
  const big = JSON.stringify([{ id: 1, method: "ping", args: { s: "a".repeat(300) } }]);
  const res = await cell.fetch(new Request("https://app.example/_premier/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: big }));
  assert.equal(res.status, 413);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "PREMIER_E_RPC_BODY_TOO_LARGE");
});

for (const mode of ["sync", "async"] as const) {
  test(`named timers (${mode}) skip replaced batch entries and acknowledge only the dispatched generation`, async () => {
    const Cell = createPremierCellClass({ workflows: [], clock: { now: () => NOW } });
    const { alarms } = new Cell(createWorkerdShapedState("replace"), {});
    const seen: MultiplexedTimer[] = [];
    const drain = (now: number, fire: (timer: MultiplexedTimer) => void) => mode === "sync"
      ? alarms.drainDue(now, fire) : alarms.drainDueAsync(now, async timer => { await Promise.resolve(); fire(timer); });
    alarms.schedule("a", "one", "first", NOW);
    alarms.schedule("b", "old", "old", NOW, "stale");
    assert.equal(await drain(NOW, timer => {
      seen.push(timer);
      alarms.schedule("b", "new", "other", NOW + 1, "fresh");
      alarms.schedule("a", "one", "repeat", NOW, "again");
    }), 1);
    assert.equal(await drain(NOW, timer => { seen.push(timer); }), 1);
    assert.equal(await drain(NOW + 1, timer => { seen.push(timer); }), 1);
    assert.equal(await drain(NOW + 1, () => assert.fail("duplicate timer")), 0);
    assert.deepEqual(seen.map(t => [t.timerId, t.executionId, t.kind, t.payload]), [
      ["a", "one", "first", null], ["a", "one", "repeat", "again"], ["b", "new", "other", "fresh"],
    ]);
  });
}

test("SingleAlarmMultiplexer: onTimer fires in alarm(), a due timer without onTimer is dropped with a warning, and expired rows are pruned", async () => {
  const fired: MultiplexedTimer[] = [];
  let now = NOW;
  const state = createWorkerdShapedState("timers");
  const CellWithHandler = createPremierCellClass({
    workflows: [],
    clock: { now: () => now },
    dangerouslyAllowUnauthenticatedRpc: true,
    onTimer: async (timer) => {
      fired.push(timer);
    },
    methods: { ping: () => "pong" },
  });
  const cell = new CellWithHandler(state, {});

  // Record an idempotency row that expires at NOW + 86_400_000
  await cell.fetch(rpc([{ id: 1, method: "ping", idempotencyKey: "k-expire" }]));
  assert.equal(state.rows(`SELECT * FROM _premier_idempotency`).length, 1);

  cell.alarms.schedule("t1", "exec1", "custom-tick", now + 1000, { hello: "world" });
  now += 2000;
  await cell.alarm();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].timerId, "t1");
  assert.deepEqual(fired[0].payload, { hello: "world" });
  assert.equal(state.rows(`SELECT fired FROM _premier_timers WHERE timer_id = 't1'`)[0].fired, 1);

  // Advance > 24h and fire alarm() -> old fired timer and expired idempotency row are pruned!
  now += 86_400_000 + 5_000;
  await cell.alarm();
  assert.equal(state.rows(`SELECT * FROM _premier_timers WHERE timer_id = 't1'`).length, 0);
  assert.equal(state.rows(`SELECT * FROM _premier_idempotency`).length, 0);

  // Without onTimer a due timer is marked fired, loudly: left unfired it would re-arm an alarm in the past forever.
  const state2 = createWorkerdShapedState("timers2");
  let now2 = NOW;
  const CellNoHandler = createPremierCellClass({ workflows: [], clock: { now: () => now2 }, dangerouslyAllowUnauthenticatedRpc: true });
  const cell2 = new CellNoHandler(state2, {});
  cell2.alarms.schedule("orphan", "exec2", "custom", now2 + 500, { keep: true });
  now2 += 1000;
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (message: string) => void warned.push(message);
  try {
    await cell2.alarm();
  } finally {
    console.warn = realWarn;
  }
  assert.equal(state2.rows(`SELECT fired FROM _premier_timers WHERE timer_id = 'orphan'`)[0].fired, 1);
  assert.match(warned.join("\n"), /orphan/);
  assert.equal(state2.alarmAtMs, null);
});

test("WebSocket fanout resilience: one throwing socket does not abort delivery to healthy sockets", () => {
  const received: string[] = [];
  const brokenWs: CloudflareWebSocketLike = {
    send() { throw new Error("socket already closed"); },
    close() {},
    serializeAttachment() {},
    deserializeAttachment() { return {}; },
  };
  const goodWs: CloudflareWebSocketLike = {
    send(data) { received.push(String(data)); },
    close() {},
    serializeAttachment() {},
    deserializeAttachment() { return {}; },
  };
  const state = {
    ...createWorkerdShapedState("ws"),
    getWebSockets: () => [brokenWs, goodWs],
  };
  const Cell = createPremierCellClass({ workflows: [], dangerouslyAllowUnauthenticatedRpc: true });
  const cell = new Cell(state, {});

  const seq = cell.publishChannel("updates", { status: "ok" });
  assert.equal(seq, 1);
  assert.equal(received.length, 1);
  assert.deepEqual(JSON.parse(received[0]), { seq: 1, channel: "updates", payload: { status: "ok" } });
});

test("Schema & workerd-storage: nonce expires_at_ms index exists, SQL splitter handles strings/comments, KV rollback does not poison cache, alarm errors are caught", async () => {
  // 1. SQL statement splitter respects strings, identifiers, -- and /* */ comments
  const stmts = splitSqlStatements(`
    -- comment with ; semicolon
    CREATE TABLE "t;1" (id TEXT PRIMARY KEY, val TEXT DEFAULT 'a;b''c');
    /* block ; comment */
    INSERT INTO "t;1" VALUES ('1', 'hello;world');
    -- trailing comment only;
  `);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0], /CREATE TABLE "t;1"/);
  assert.match(stmts[1], /'hello;world'/);

  // 2. Fallback KV rollback safety + nonce index + async setAlarm/deleteAlarm rejection catch
  const db = new DatabaseSync(":memory:");
  let alarmRejects = 0;
  const rawStorage: WorkerdDoStorageLike = {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query);
        const rows = stmt.columns().length ? stmt.all(...(bindings as never[])) : (stmt.run(...(bindings as never[])), []);
        return { toArray: () => rows as Record<string, unknown>[] };
      },
    },
    setAlarm() {
      alarmRejects++;
      return Promise.reject(new Error("simulated setAlarm failure"));
    },
    deleteAlarm() {
      alarmRejects++;
      return Promise.reject(new Error("simulated deleteAlarm failure"));
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const adapter = createWorkerdStorageAdapter(rawStorage);
  ensureRuntimeSchema(adapter);

  // Verify idx_premier_rpc_nonces_exp exists
  const indexes = adapter.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '_premier_rpc_nonces'`).map((r) => r.name);
  assert.ok(indexes.includes("idx_premier_rpc_nonces_exp"));

  // Rollback must NOT poison fallbackKv!
  adapter.kv.put("op_mode", "application value");
  assert.equal(adapter.kv.get("op_mode"), "application value");
  assert.equal(adapter.get("SELECT value FROM _premier_meta WHERE key='op_mode'"), undefined);
  adapter.kv.delete("op_mode");
  adapter.kv.put("k", "committed");
  assert.equal(adapter.kv.get("k"), "committed");
  assert.throws(() => {
    adapter.transactionSync(() => {
      adapter.kv.put("k", "uncommitted");
      throw new Error("force rollback");
    });
  }, /force rollback/);
  assert.equal(adapter.kv.get("k"), "committed");

  // setAlarm / deleteAlarm promise rejections are caught cleanly (no unhandledRejection)
  const realErr = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    adapter.setAlarm(Date.now() + 1000);
    adapter.deleteAlarm();
    await delay(10);
  } finally {
    console.error = realErr;
  }
  assert.equal(alarmRejects, 2);
  assert.equal(logged.length, 2);
  db.close();
});
