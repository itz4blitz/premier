// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openNodeSqliteStorage, type NodeSqliteStorage } from "../src/node-sqlite.ts";
import { SqliteStatements } from "../src/sqlite-statements.ts";
import { createGroupedSqliteTransitionStore } from "../src/sqlite-group.ts";
import { conformance, data } from "./transition-conformance.ts";
import { createTransitionWorker } from "../src/transition-driver.ts";
import { load } from "../../../tests/e2e/runtime/helpers.ts";

function file(t: TestContext, limit?: number) {
  const dir = mkdtempSync(join(tmpdir(), "premier-group-"));
  const path = join(dir, "state.sqlite");
  let storage = openNodeSqliteStorage(path);
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    storage, db: createGroupedSqliteTransitionStore(storage, limit),
    async reopen() {
      storage.close();
      storage = openNodeSqliteStorage(path);
      return createGroupedSqliteTransitionStore(storage, limit);
    },
  };
}

// Count transaction boundaries without counting savepoints inside a group.
function transactions(storage: NodeSqliteStorage) {
  const run = storage.transactionSync.bind(storage);
  let depth = 0, count = 0;
  storage.transactionSync = <T>(fn: () => T): T => {
    if (depth++ === 0) count++;
    try { return run(fn); }
    finally { depth--; }
  };
  return () => count;
}

const start = (id: string) => ({
  id, create: true as const, epoch: 1, version: 0, state: data(1), alarmAtMs: 10, intent: "charge",
});

test("grouped SQLite transition conformance through file reopen", async t => {
  const f = file(t);
  await conformance(f.db, f.reopen);
});

test("grouped SQLite requires nested savepoints and a bounded group size", t => {
  const { storage } = file(t);
  for (const limit of [0, 1.5, 257]) assert.throws(() => createGroupedSqliteTransitionStore(storage, limit), RangeError);
  for (const limit of [1, 256]) createGroupedSqliteTransitionStore(storage, limit);
  Object.defineProperty(storage, "nestedSavepoints", { value: undefined });
  assert.throws(() => createGroupedSqliteTransitionStore(storage), /nested savepoints/);
});

test("independent commits share transactions up to the limit, but an intent and its receipt commit separately", async t => {
  const { db, storage, reopen } = file(t, 2);
  const count = transactions(storage);
  await Promise.all(["a", "b", "c", "d", "e"].map(id => db.commit(start(id))));
  assert.equal(count(), 3);
  const id = "same";
  const [, completed] = await Promise.all([
    db.commit(start(id)),
    db.commit({ id, epoch: 1, version: 1, state: data(2), alarmAtMs: null, receipt: { key: "charge", result: data(3) } }),
  ]);
  assert.equal(count(), 5);
  const recovered = await reopen();
  assert.equal(completed.version, 2);
  assert.deepEqual(await recovered.read(id), completed);
  assert.deepEqual(await recovered.step(id, "charge"), { key: "charge", result: data(3) });
});

test("grouped commits reject invalid input before scheduling and snapshot all caller-owned bytes", async t => {
  const { db, storage, reopen } = file(t);
  const count = transactions(storage);
  await assert.rejects(db.commit({ ...start("bad"), eventPayload: data(1) }), TypeError);
  assert.equal(count(), 0);
  const first = await db.commit(start("job"));
  const change = { ...first, state: data(2), eventId: "paid", eventPayload: data(3), receipt: { key: "charge", result: data(4) } };
  const pending = db.commit(change);
  change.state.fill(0);
  change.eventPayload.fill(0);
  change.receipt.result.fill(0);
  change.receipt.key = "changed";
  const completed = await pending;
  assert.deepEqual(completed.state, data(2));
  const recovered = await reopen();
  assert.deepEqual(await recovered.read("job"), completed);
  assert.deepEqual(await recovered.event("job", "paid"), data(3));
  assert.deepEqual(await recovered.step("job", "charge"), { key: "charge", result: data(4) });
});

test("grouped commits preserve inherited event and intent fields when snapshotting", async t => {
  const { db, reopen } = file(t);
  class Change {
    id = "job";
    epoch = 1;
    version = 0;
    create = true as const;
    state = data(1);
    alarmAtMs = null;
    eventPayload = data(2);
    get eventId() { return "paid"; }
    get intent() { return "ship"; }
  }
  const change = new Change();
  const pending = db.commit(change);
  change.eventPayload.fill(0);
  const stored = await pending;
  const recovered = await reopen();
  assert.deepEqual(await recovered.read(change.id), stored);
  assert.deepEqual(await recovered.event(change.id, "paid"), data(2));
  assert.deepEqual(await recovered.step(change.id, "ship"), { key: "ship", result: null });
});

test("a failed nested rollback rejects the entire group before any provider runs", async t => {
  const { storage, db, reopen } = file(t);
  assert.ok(storage instanceof SqliteStatements);
  const calls: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "group" }, async (ctx, id) => {
      return await ctx.step("ship", () => ship(id));
    });
  `, { ship(id: string) { calls.push(id); return id; } });
  storage.exec(`CREATE TEMP TRIGGER stop_ship AFTER INSERT ON _premier_transition_steps
    WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT, 'ship failed'); END`);
  const exec = storage.db.exec.bind(storage.db);
  let injected = false;
  t.mock.method(storage.db, "exec", (sql: string) => {
    if (!injected && /^ROLLBACK TO /i.test(sql)) {
      injected = true;
      throw Error("savepoint rollback interrupted");
    }
    return exec(sql);
  });
  const worker = createTransitionWorker({ store: db, workflows: [Job] });
  const ids = ["a", "b", "c"];
  const results = await Promise.allSettled(ids.map(id => worker.start(id, Job.name, id)));
  assert.ok(injected);
  assert.deepEqual({
    inTransaction: storage.db.isTransaction,
    statuses: results.map(r => r.status),
    calls,
  }, { inTransaction: false, statuses: ids.map(() => "rejected"), calls: [] });
  const recovered = await reopen();
  for (const id of ids) assert.equal(await recovered.read(id), undefined);
  const retry = createTransitionWorker({ store: recovered, workflows: [Job] });
  const done = await Promise.all(ids.map(id => retry.start(id, Job.name, id)));
  assert.deepEqual(done.map(s => s.result), ids);
  assert.deepEqual(calls.toSorted(), ids);
  const next = await reopen();
  for (const id of ids) assert.equal((await next.read(id))?.version, 2);
});

for (const failure of ["ABORT", "ROLLBACK"]) {
  test("grouped SQLite settles commits according to the scope of RAISE(" + failure + ")", async t => {
    const { storage, db, reopen } = file(t);
    const ids = ["a", "b", "c"];
    const initial = await Promise.all(ids.map(id => db.commit(start(id))));
    // Fail the middle item after its state, event and receipt have been written.
    storage.exec(`CREATE TEMP TRIGGER fail_ship AFTER INSERT ON _premier_transition_steps
      WHEN NEW.id='b' AND NEW.step_key='ship' BEGIN SELECT RAISE(${failure}, 'ship failed'); END`);
    const count = transactions(storage);
    const results = await Promise.allSettled(initial.map(row => db.commit({
      ...row, state: data(2), alarmAtMs: 20, eventId: "paid", eventPayload: data(3),
      receipt: { key: "charge", result: data(4) }, intent: "ship",
    })));
    assert.equal(count(), 1);
    const accepted = (id: string) => failure === "ABORT" && id !== "b";
    assert.deepEqual(results.map(r => r.status), ids.map(id => accepted(id) ? "fulfilled" : "rejected"));
    await db.commit({ ...start("later"), alarmAtMs: null });
    const recovered = await reopen();
    assert.equal((await recovered.read("later"))?.version, 1);
    for (const row of initial) {
      const { id } = row;
      const ok = accepted(id);
      assert.deepEqual(await recovered.read(id), ok ? { ...row, version: 2, state: data(2), alarmAtMs: 20 } : row);
      assert.deepEqual(await recovered.event(id, "paid"), ok ? data(3) : undefined);
      assert.deepEqual(await recovered.step(id, "charge"), { key: "charge", result: ok ? data(4) : null });
      assert.deepEqual(await recovered.step(id, "ship"), ok ? { key: "ship", result: null } : undefined);
    }
    assert.deepEqual(await recovered.due(10), ids.filter(id => !accepted(id)).map(id => ({ id, atMs: 10, token: 1 })));
  });
}

test("releasing the group is the provider boundary even after all nested intents succeed", async t => {
  const { db, storage, reopen } = file(t);
  const calls: string[] = [];
  const { Job } = await load(`
    export const Job = premier.durable({ name: "batch" }, async (ctx, id) => {
      return await ctx.step("charge", s => bill(id, s.idempotencyKey));
    });
  `, { bill(id: string, key: string) { calls.push(key); return id; } });
  const worker = createTransitionWorker({ store: db, workflows: [Job] });
  const transaction = storage.transactionSync.bind(storage);
  let depth = 0;
  storage.transactionSync = <T>(fn: () => T) => {
    if (depth) return transaction(fn);
    return transaction(() => {
      depth++;
      try {
        fn();
        assert.equal(storage.get("SELECT count(*) AS n FROM _premier_transition_steps")?.n, 2);
        throw Error("outer commit interrupted");
      } finally { depth--; }
    });
  };
  const ids = ["a", "b"];
  const attempts = await Promise.allSettled(ids.map(id => worker.start(id, Job.name, id)));
  for (const result of attempts) {
    assert.equal(result.status, "rejected");
    assert.match(result.reason.message, /outer commit interrupted/);
  }
  assert.deepEqual(calls, []);
  const recovered = await reopen();
  for (const id of ids) assert.equal(await recovered.read(id), undefined);
  const retry = createTransitionWorker({ store: recovered, workflows: [Job] });
  const completed = await Promise.all(ids.map(id => retry.start(id, Job.name, id)));
  assert.deepEqual(completed.map(s => s.result), ids);
  assert.equal(new Set(calls).size, 2);
});

for (const limit of [1, 32]) {
  test(`worker starts reject inside a host SQL transaction without disturbing it (limit ${limit})`, async t => {
    const { db, storage, reopen } = file(t, limit);
    assert.ok(storage instanceof SqliteStatements);
    const calls: string[] = [];
    const { Job } = await load(`
      export const Job = premier.durable({ name: "batch" }, async (ctx, id) => {
        return await ctx.step("ship", () => ship(id));
      });
    `, { ship(id: string) { calls.push(id); return id; } });
    const worker = createTransitionWorker({ store: db, workflows: [Job] });
    const ids = ["a", "b"];
    const starts = () => ids.map(id => worker.start(id, Job.name, id));

    storage.exec("CREATE TEMP TABLE host_work (id INTEGER); BEGIN; INSERT INTO host_work VALUES (1)");
    const results = await Promise.allSettled(starts());
    assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
    assert.deepEqual(calls, []);
    for (const id of ids) {
      assert.equal(await db.read(id), undefined);
      assert.equal(await db.step(id, "ship"), undefined);
    }
    assert.equal(storage.db.isTransaction, true);
    assert.equal(storage.get("SELECT id FROM host_work")?.id, 1);
    storage.exec("ROLLBACK");
    assert.equal(storage.db.isTransaction, false);
    assert.equal(storage.get("SELECT id FROM host_work"), undefined);

    const completed = await Promise.all(starts());
    assert.deepEqual(completed.map(s => s.result), ids);
    assert.deepEqual(calls.toSorted(), ids);
    const recovered = await reopen();
    for (const id of ids) assert.equal((await recovered.read(id))?.version, 2);
  });
}
