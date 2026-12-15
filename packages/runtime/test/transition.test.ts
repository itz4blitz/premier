// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { decode } from "@premierdev/cde";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createGroupedPostgresTransitionStore } from "../src/postgres-group.ts";
import { createTransitionWorker } from "../src/transition-driver.ts";
import { openNodeSqliteStorage } from "../src/node-sqlite.ts";
import { createPostgresTransitionStore, createSqliteTransitionStore, type TransitionSqlClient, type TransitionStore } from "../src/transition.ts";
import { conformance, data } from "./transition-conformance.ts";
import { approvalConformance } from "../../../examples/portable-client/conformance.ts";
import { inboxConformance } from "../../../examples/portable-inbox/conformance.ts";

function file(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "premier-transition-"));
  const path = join(dir, "state.sqlite");
  let storage = openNodeSqliteStorage(path);
  t.after(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    storage, db: createSqliteTransitionStore(storage),
    async reopen() {
      storage.close();
      storage = openNodeSqliteStorage(path);
      return createSqliteTransitionStore(storage);
    },
  };
}

test("SQLite compact transition conformance through file reopen", async t => {
  const f = file(t);
  await conformance(f.db, f.reopen);
});

test("SQLite delivers early approvals from an independent inbox file", async t => {
  await inboxConformance(file(t).db, file(t).db);
});

test("an existing SQLite file skips schema writes and repairs any missing transition object", async t => {
  const { storage, db } = file(t);
  assert.equal(storage.canProbeSchema, true);
  await db.initialize("record");
  const exec = storage.exec.bind(storage);
  let writes = 0;
  storage.exec = sql => { writes++; exec(sql); };
  assert.equal((await createSqliteTransitionStore(storage).read("record"))?.epoch, 1);
  assert.equal(writes, 0);
  for (const object of ["INDEX _premier_transition_due", "TABLE _premier_transition_events",
    "TABLE _premier_transition_steps", "TABLE _premier_transition_state"]) {
    exec("DROP " + object);
    const before: number = writes;
    createSqliteTransitionStore(storage);
    assert.equal(writes, before + 1);
    assert.deepEqual(await createSqliteTransitionStore(storage).due(1), []);
    assert.equal(writes, before + 1);
  }
  storage.get = () => { throw new Error("storage unavailable"); };
  assert.throws(() => createSqliteTransitionStore(storage), /storage unavailable/);
  assert.equal(writes, 4);
});

async function alarmPages(db: TransitionStore, remove: (id: string) => Promise<void>) {
  assert.ok(db.duePage);
  for (const [id, atMs] of [["c", 10], ["a", 10], ["b:🍐", 10], ["d", 12], ["future", 13]] as const) {
    await db.commit({ ...await db.initialize(id), state: data(1), alarmAtMs: atMs });
  }
  const before = await db.due(12);
  const first = await db.duePage(12, 2);
  assert.deepEqual(first.alarms, before.slice(0, 2));
  assert.ok(first.cursor);
  await remove(first.alarms[1].id);
  const second = await db.duePage(12, 2, first.cursor);
  assert.deepEqual(second.alarms, before.slice(2));
  assert.ok(second.cursor);
  assert.deepEqual(await db.duePage(12, 2, second.cursor), { alarms: [] });
  assert.deepEqual(await db.duePage(13, 2, second.cursor), { alarms: [{ id: "future", atMs: 13, token: 1 }] });
  assert.deepEqual(await db.due(12, 1), before.slice(0, 1));
  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  for (const cursor of ["", "!", first.cursor + "=", encoded({}), encoded([-1, "a"]), encoded([10, ""])]) {
    await assert.rejects(db.duePage(12, 2, cursor), /Invalid alarm cursor/);
  }
  await assert.rejects(db.duePage(12, 1025, first.cursor), RangeError);
}

test("SQLite alarm pages resume across equal deadlines and a deleted cursor row", async t => {
  const { db, storage } = file(t);
  await alarmPages(db, async id => { storage.run("DELETE FROM _premier_transition_state WHERE id=?", [id]); });
  const plan = storage.all(`EXPLAIN QUERY PLAN SELECT id,due,version FROM _premier_transition_state
    WHERE due<=? AND (due,id)>(?,?) ORDER BY due,id LIMIT ?`, [12, 10, "b", 2]);
  assert.ok(plan.some(row => String(row.detail).includes("_premier_transition_due")));
  assert.ok(!plan.some(row => String(row.detail).includes("TEMP B-TREE")));
});

test("SQLite commits the last two safe versions through the RETURNING fallback", async t => {
  const { db, storage, reopen } = file(t);
  Object.defineProperty(storage, "reportsChanges", { value: undefined });
  const id = "last";
  const start = await db.initialize(id);
  const version = Number.MAX_SAFE_INTEGER - 2;
  storage.run("UPDATE _premier_transition_state SET version=? WHERE id=?", [version, id]);
  const admission = { ...start, version, state: data(1), eventId: "e", eventPayload: data(2),
    intent: "k", alarmAtMs: 10 };
  const pending = await db.commit(admission);
  assert.equal(pending.version, version + 1);
  await assert.rejects(db.commit(admission), { code: "stale" });
  await assert.rejects(db.commit({ ...admission, version: pending.version }), { code: "duplicate-event" });
  const end = await db.commit({ ...pending, state: data(3), alarmAtMs: null,
    alarmToken: pending.version, receipt: { key: "k", result: data(4) } });
  assert.equal(end.version, Number.MAX_SAFE_INTEGER);
  await assert.rejects(db.commit({ ...end, state: data(5) }), RangeError);
  const cold = await reopen();
  assert.deepEqual(await cold.read(id), end);
  assert.deepEqual(await cold.event(id, "e"), data(2));
  assert.deepEqual(await cold.step(id, "k"), { key: "k", result: data(4) });
});

test("SQLite keeps alarm and ordinary version guards distinct on a reused connection", async t => {
  const { db, reopen } = file(t);
  const id = "order-🍐";
  const start = await db.initialize(id);
  const armed = await db.commit({ ...start, state: data(1), alarmAtMs: 10 });
  const awake = await db.commit({ ...armed, state: data(2), alarmAtMs: null, alarmToken: armed.version });
  const event = { ...awake, eventId: "signal", intent: "send", state: data(3), alarmAtMs: 20 };
  // Version alone cannot authorize a wake when the previous commit disarmed it.
  await assert.rejects(db.commit({ ...event, alarmToken: awake.version }), { code: "stale-alarm" });
  assert.deepEqual(await db.read(id), awake);
  assert.equal(await db.event(id, "signal"), undefined);
  assert.equal(await db.step(id, "send"), undefined);
  const next = await db.commit(event);
  assert.deepEqual(await (await reopen()).read(id), next);
});

test("SQLite aborts every part of a failed transition and indexes pending alarms", async t => {
  const { db, storage, reopen } = file(t);
  const before = await db.claim("test");
  const plan = storage.all("EXPLAIN QUERY PLAN SELECT id,due,version FROM _premier_transition_state WHERE due<=? ORDER BY due,id LIMIT ?", [10, 64]);
  assert.ok(plan.some(row => String(row.detail).includes("_premier_transition_due")));
  storage.exec(`CREATE TEMP TRIGGER abort_intent AFTER INSERT ON _premier_transition_steps
    BEGIN SELECT RAISE(ABORT, 'intent interrupted'); END`);
  await assert.rejects(db.commit({ ...before, state: data(1), intent: "k", eventId: "e", alarmAtMs: 30 }), /intent interrupted/);
  const cold = await reopen();
  assert.deepEqual(await cold.read("test"), before);
  assert.equal(await cold.event("test", "e"), undefined);
  assert.equal(await cold.step("test", "k"), undefined);
  assert.deepEqual(await cold.due(1000), []);
});

test("PostgreSQL workers can attach without DDL and surface missing schemas on first access", async () => {
  const queries: string[] = [];
  const missing = new Error("relation does not exist");
  const client: TransitionSqlClient = {
    async query(sql) {
      queries.push(sql);
      if (!sql.startsWith("CREATE")) throw missing;
      return { rows: [] };
    },
  };
  await createPostgresTransitionStore(client);
  assert.equal(queries.length, 4);
  queries.length = 0;
  const worker = await createPostgresTransitionStore(client, { initializeSchema: false });
  assert.equal(queries.length, 0);
  await assert.rejects(worker.due(1), e => e === missing);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^SELECT /);
});

// Optional integration against a disposable PostgreSQL container. Set
// PREMIER_TEST_POSTGRES_CONTAINER to its name. No app database is touched.
// PREPARE lets the server infer real protocol parameter types, and psql quotes
// fixture values. Every request uses its own autocommit connection.
function pgFixture(t: TestContext, container: string): TransitionSqlClient {
  const schema = "premier_test_" + randomUUID().replaceAll("-", "");
  function execute(command: string, params: string[] = []): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("docker", ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres",
        "-qA", "-P", "footer=off", "-P", "null=NULL", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", ...params]);
      let output = "", error = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.stderr.on("data", chunk => { error += chunk; });
      child.on("error", reject);
      child.on("close", code => {
        if (code === 0) resolve(output.trim());
        else reject(Object.assign(new Error(error), {
          code: /ERROR:\s+(\w{5}):/.exec(error)?.[1],
          constraint: /CONSTRAINT NAME:\s+(\w+)/.exec(error)?.[1],
          table: /TABLE NAME:\s+(\w+)/.exec(error)?.[1],
        }));
      });
      child.stdin.end(command);
    });
  }
  const ready = execute("CREATE SCHEMA " + schema + ";");
  t.after(async () => { await execute("DROP SCHEMA IF EXISTS " + schema + " CASCADE;"); });
  return {
    async query(sql, values) {
      await ready;
      const params: string[] = [];
      const args = values.map((v, i) => {
        if (v === null) return "NULL";
        const value = v instanceof Uint8Array ? "\\x" + Buffer.from(v).toString("hex") : String(v);
        params.push("-v", "p" + i + "=" + value);
        return ":'p" + i + "'";
      });
      const request = args.length ? "PREPARE call1 AS " + sql + "; EXECUTE call1(" + args.join(",") + ");" : sql + ";";
      const [header, ...rows] = (await execute("SET search_path TO " + schema + "; " + request, params)).split(/\r?\n/);
      const columns = header.split("|");
      return { rows: rows.map(line => Object.fromEntries(line.split("|").map((v, i) => [
        columns[i], v === "NULL" ? null : v.startsWith("\\x") ? new Uint8Array(Buffer.from(v.slice(2), "hex")) :
          columns[i] === "advanced" ? v === "t" : v,
      ]))) };
    },
  };
}

const container = process.env.PREMIER_TEST_POSTGRES_CONTAINER;
if (container) test("PostgreSQL checkpoints race on version and epoch without touching history", async t => {
  const client = pgFixture(t, container);
  const db = await createPostgresTransitionStore(client);
  const start = await db.commit({ create: true, id: "backoff", epoch: 1, version: 0,
    state: data(1), alarmAtMs: 1, intent: "charge", eventId: "approved", eventPayload: data(9) });
  // A retry backoff changes the checkpoint and its deadline while preserving the intent.
  const attempts = await Promise.allSettled([2, 3].map(n =>
    db.commit({ ...start, state: data(n), alarmAtMs: n })));
  const wins = attempts.filter(a => a.status === "fulfilled");
  assert.equal(wins.length, 1);
  assert.ok(attempts.some(a => a.status === "rejected" && a.reason.code === "stale"));
  const winner = wins[0].value;
  assert.equal(winner.version, 2);
  assert.deepEqual(await db.read(start.id), winner);
  assert.deepEqual(await db.due(3), [{ id: start.id, token: 2, atMs: winner.alarmAtMs }]);
  const takeover = await db.claim(start.id);
  await assert.rejects(db.commit({ ...winner, state: data(4), alarmAtMs: null }), { code: "stale" });
  assert.deepEqual(await db.read(start.id), takeover);
  assert.deepEqual(await db.step(start.id, "charge"), { key: "charge", result: null });
  assert.deepEqual(await db.event(start.id, "approved"), data(9));
});

if (container) test("PostgreSQL admits event and intent history only for the winning version and epoch", async t => {
  const db = await createPostgresTransitionStore(pgFixture(t, container));
  const id = "admission";
  const parked = await db.commit({ create: true, id, epoch: 1, version: 0, state: data(0), alarmAtMs: null });
  // Each fixture query opens an independent connection. Distinct history keys
  // ensure that only the head's version can decide the winner.
  const writes = [1, 2].map(n => ({ ...parked, state: data(n), alarmAtMs: 10 + n,
    eventId: "event-" + n, eventPayload: data(n, 1), intent: "pay-" + n }));
  const race = await Promise.allSettled(writes.map(change => db.commit(change)));
  const index = race[0].status === "fulfilled" ? 0 : 1;
  const win = race[index], loss = race[1 - index];
  assert.equal(win.status, "fulfilled");
  assert.equal(loss.status, "rejected");
  assert.equal(loss.reason.code, "stale");
  const accepted = writes[index], rejected = writes[1 - index];
  assert.deepEqual(await db.read(id), { id, epoch: parked.epoch, version: parked.version + 1,
    state: accepted.state, alarmAtMs: accepted.alarmAtMs });
  assert.equal(await db.event(id, rejected.eventId), undefined);
  assert.equal(await db.step(id, rejected.intent), undefined);

  const owner = await db.claim(id);
  assert.deepEqual(owner, { ...win.value, epoch: win.value.epoch + 1 });
  const pure = { ...owner, state: data(3), alarmAtMs: null, eventId: "confirm", eventPayload: data(4),
    intent: "total", receipt: { key: "total", result: data(5) } };
  await assert.rejects(db.commit({ ...pure, epoch: win.value.epoch }), { code: "stale" });
  await assert.rejects(db.commit({ ...pure, eventId: accepted.eventId }), { code: "duplicate-event" });
  await assert.rejects(db.commit({ ...pure, intent: accepted.intent, receipt: undefined }), { code: "duplicate-step" });
  assert.deepEqual(await db.read(id), owner);
  assert.equal(await db.event(id, pure.eventId), undefined);
  assert.equal(await db.step(id, pure.intent), undefined);
  assert.deepEqual(await db.event(id, accepted.eventId), accepted.eventPayload);
  assert.deepEqual(await db.step(id, accepted.intent), { key: accepted.intent, result: null });

  const done = await db.commit(pure);
  assert.deepEqual(await db.read(id), { ...owner, version: owner.version + 1, state: pure.state, alarmAtMs: null });
  assert.equal(done.version, owner.version + 1);
  assert.deepEqual(await db.event(id, pure.eventId), pure.eventPayload);
  assert.deepEqual(await db.step(id, pure.intent), pure.receipt);
  const signal = { ...done, state: data(7), alarmToken: done.version, eventId: "late", intent: "send" };
  await assert.rejects(db.commit(signal), { code: "stale-alarm" });
  assert.equal(await db.event(id, "late"), undefined);
  assert.equal(await db.step(id, "send"), undefined);
});

if (container) test("PostgreSQL delivers early approvals across two schemas", async t => {
  await inboxConformance(await createPostgresTransitionStore(pgFixture(t, container)),
    await createPostgresTransitionStore(pgFixture(t, container)));
});
if (container) test("PostgreSQL alarm pages resume across equal deadlines and a deleted cursor row", async t => {
  const client = pgFixture(t, container);
  await alarmPages(await createPostgresTransitionStore(client), async id => {
    await client.query("DELETE FROM _premier_transition_state WHERE id=$1", [id]);
  });
});
if (container) test("four HTTP bindings and a restarted scheduler share PostgreSQL approval state", async t => {
  const client = pgFixture(t, container);
  await createPostgresTransitionStore(client);
  let useGroup = false;
  await approvalConformance(async () => {
    useGroup = !useGroup;
    const open = useGroup ? createGroupedPostgresTransitionStore : createPostgresTransitionStore;
    return { store: await open(client, { initializeSchema: false }) };
  });
});

if (container) test("PostgreSQL compact transition conformance across independent connections", async t => {
  const client = pgFixture(t, container);
  const store = await createPostgresTransitionStore(client);
  await conformance(store, () => createPostgresTransitionStore(client, { initializeSchema: false }));
});

async function groupedPostgres(t: TestContext, container: string) {
  const client = pgFixture(t, container);
  const plain = await createPostgresTransitionStore(client);
  const queries: string[] = [];
  const db = await createGroupedPostgresTransitionStore({
    query(sql, values) {
      queries.push(sql);
      return client.query(sql, values);
    },
  }, { initializeSchema: false, limit: 16 });
  assert.equal(queries.length, 0);
  return { client, db, plain, queries };
}

if (container) test("grouped PostgreSQL batches independent reads and writes and isolates repeated IDs", async t => {
  const { db, plain, queries } = await groupedPostgres(t, container);
  const ids = ["z", "it's ready", "a"];
  const started = await Promise.all(ids.map((id, i) => db.commit({
    id, create: true, epoch: 1, version: 0, state: data(i), alarmAtMs: 10, intent: "reserve",
  })));
  assert.equal(queries.length, 1, "one grouped create");
  queries.length = 0;
  assert.deepEqual(await Promise.all([ids[2], "absent", ids[0], ids[1]].map(id => db.read(id))),
    [started[2], undefined, started[0], started[1]]);
  assert.equal(queries.length, 1, "a missing row must not shift the other reads");
  queries.length = 0;
  const [first, second] = await Promise.all([db.read(ids[0]), db.read(ids[0])]);
  assert.equal(queries.length, 2);
  first!.state!.fill(99);
  assert.deepEqual(second, started[0]);

  queries.length = 0;
  const charged = await Promise.all(started.map((s, i) => db.commit({
    ...s, state: data(10 + i), alarmToken: s.version, alarmAtMs: 20,
    receipt: { key: "reserve", result: data(20 + i) }, intent: "charge",
  })));
  assert.equal(queries.length, 1, "one grouped receipt plus next intent");
  assert.deepEqual(await Promise.all(ids.map(id => db.read(id))), charged);
  for (const [i, id] of ids.entries()) {
    assert.deepEqual((await plain.step(id, "reserve"))?.result, data(20 + i));
    assert.deepEqual(await plain.step(id, "charge"), { key: "charge", result: null });
  }

  const same = { ...charged[0], state: data(42), alarmAtMs: null, receipt: { key: "charge", result: data(1) } };
  queries.length = 0;
  const attempts = await Promise.allSettled([db.commit(same), db.commit(same)]);
  assert.equal(queries.length, 2, "same owner must compete on separate conditional writes");
  assert.deepEqual(attempts.map(r => r.status === "rejected" ? r.reason.code : "ok").sort(), ["ok", "stale"]);
  assert.equal((await plain.read(ids[0]))?.version, 3);
  assert.deepEqual((await plain.step(ids[0], "charge"))?.result, data(1));
});

if (container) test("grouped PostgreSQL rolls back conflicting history and fences stale wakes independently", async t => {
  const { db, plain, queries } = await groupedPostgres(t, container);
  const ids = ["event", "step", "epoch", "version", "old-alarm", "disarmed", "missing", "valid"];
  const started = await Promise.all(ids.map((id, i) => db.commit({
    id, epoch: 1, version: 0, create: true, alarmAtMs: 10, state: data(i),
    intent: "reserve", eventId: "first", eventPayload: data(i),
  })));
  const pending = await Promise.all(started.map(s => db.commit({
    ...s, state: data(11), alarmAtMs: s.id === "disarmed" ? null : 20,
    receipt: { key: "reserve", result: data(21) }, intent: "charge",
  })));
  // Trigger each uniqueness violation separately. Neither the preceding receipt
  // nor the new event may leak from the rejected transition during fallback.
  const ship = (s: typeof pending[number]) => ({
    ...s, state: data(30), alarmAtMs: s.id === "old-alarm" ? 25 : null, eventPayload: data(40),
    eventId: "next", intent: "ship", receipt: { key: "charge", result: data(50) },
  });
  for (const [i, bad, code] of [
    [0, { ...ship(pending[0]), eventId: "first" }, "duplicate-event"],
    [1, { ...ship(pending[1]), intent: "reserve" }, "duplicate-step"],
  ] as const) {
    const sibling = pending[i + 3];
    queries.length = 0;
    const [failure, success] = await Promise.allSettled([db.commit(bad), db.commit(ship(sibling))]);
    assert.equal(queries.length, 3, "one aborted group and two independent retries");
    assert.equal(failure.status, "rejected");
    assert.equal(failure.reason.code, code);
    assert.equal(success.status, "fulfilled");
    assert.equal(success.value.version, 3);
    assert.deepEqual(await plain.read(bad.id), pending[i]);
    assert.deepEqual(await plain.event(bad.id, "first"), data(i));
    assert.equal(await plain.event(bad.id, "next"), undefined);
    assert.deepEqual((await plain.step(bad.id, "reserve"))?.result, data(21));
    assert.equal((await plain.step(bad.id, "charge"))?.result, null);
    assert.equal(await plain.step(bad.id, "ship"), undefined);
    assert.deepEqual(await plain.event(sibling.id, "next"), data(40));
    assert.deepEqual((await plain.step(sibling.id, "charge"))?.result, data(50));
    assert.equal((await plain.step(sibling.id, "ship"))?.result, null);
  }

  // An old token for a rearmed row and the current token for a disarmed row both fail.
  await plain.claim("epoch");
  const read = () => Promise.all(ids.map(id => db.read(id)));
  const before = await read();
  assert.equal(before[4]?.alarmAtMs, 25);
  assert.equal(before[5]?.alarmAtMs, null);
  queries.length = 0;
  const guarded = await Promise.allSettled([
    db.commit(ship(pending[2])), db.commit(ship(pending[3])),
    db.commit({ ...ship(pending[4]), alarmToken: pending[4].version }),
    db.commit({ ...ship(pending[5]), alarmToken: pending[5].version }),
    db.commit({ ...ship(pending[6]), receipt: { key: "unknown", result: data(99) } }),
    db.commit({ ...ship(pending[7]), alarmToken: pending[7].version }),
  ]);
  assert.equal(queries.length, 1, "per-row fence failures do not abort a valid sibling");
  assert.deepEqual(guarded.map(r => r.status === "rejected" ? r.reason.code : r.value.version),
    ["stale", "stale", "stale-alarm", "stale-alarm", "duplicate-step", 3]);
  const after = await read();
  assert.deepEqual(after.slice(0, 7), before.slice(0, 7));
  assert.equal(after[7]?.version, 3);
  assert.equal(await plain.event("missing", "next"), undefined);
  assert.equal(await plain.step("missing", "ship"), undefined);
  assert.deepEqual(await plain.event("valid", "next"), data(40));
});

if (container) test("grouped PostgreSQL workers see committed intents and run providers once per admission", async t => {
  const { db, client, plain, queries } = await groupedPostgres(t, container);
  const calls: { key: string; amount: number }[] = [];
  let visible: ReturnType<TransitionSqlClient["query"]> | undefined;
  const { Bill } = await load(`
    export const Bill = premier.durable({ name: "grouped" }, async ctx => {
      const order = await ctx.waitEvent<{ amount: number }>("order", "pay");
      return await ctx.step("charge", s => charge(s.idempotencyKey, order.amount));
    });
  `, { async charge(key: string, amount: number) {
    calls.push({ key, amount });
    // One independent connection checks every pending intent before any provider returns.
    visible ??= client.query("SELECT id,step_key FROM _premier_transition_steps WHERE result IS NULL", []);
    await visible;
    return amount + 1;
  } });
  const worker = createTransitionWorker({ store: db, workflows: [Bill] });
  const ids = ["z", "m", "a"];
  await Promise.all(ids.map(id => worker.start(id, Bill.name, {})));
  queries.length = 0;
  const approve = (id: string, i: number) => worker.deliverEvent(id, "e", "pay", { amount: i });
  const fulfilled = await Promise.all(ids.map(approve));
  assert.equal(queries.length, 3, "one read, one event with intent, one receipt with completion");
  assert.deepEqual(fulfilled.map(s => [s.phase, s.result, s.version]),
    ids.map((_, i) => ["completed", i + 1, 3]));
  assert.ok(visible);
  const pending = (await visible).rows;
  assert.equal(pending.length, ids.length);
  assert.equal(new Set(calls.map(c => c.key)).size, ids.length);
  const cold = createTransitionWorker({ store: plain, workflows: [Bill] });
  for (const [i, id] of ids.entries()) {
    const key = calls.find(c => c.amount === i)!.key;
    assert.ok(pending.some(row => row.id === id && row.step_key === key));
    assert.deepEqual(decode((await plain.event(id, "e"))!, "STORAGE_LOCAL"), { amount: i });
    assert.equal(decode((await plain.step(id, key))!.result!, "STORAGE_LOCAL"), i + 1);
    assert.deepEqual(await cold.inspect(id), fulfilled[i]);
  }
  const duplicates = await Promise.allSettled(ids.map(approve));
  assert.ok(duplicates.every(r => r.status === "rejected"));
  assert.equal(calls.length, ids.length);
});

if (container) test("opposite-order PostgreSQL groups contend on the same fresh owners without splitting winners", async t => {
  const { client, db, plain, queries } = await groupedPostgres(t, container);
  let peerQueries = 0;
  const peer = await createGroupedPostgresTransitionStore({
    query(sql, values) { peerQueries++; return client.query(sql, values); },
  }, { initializeSchema: false });
  const owners = await Promise.all(["a", "z"].map(async id => {
    await plain.commit({ id, create: true, epoch: 1, version: 0, state: data(0), alarmAtMs: 10, intent: "reserve" });
    return plain.claim(id);
  }));
  // Each fixture query opens a fresh psql connection. Hold the winning update
  // until PostgreSQL confirms the other writer is blocked on this transaction.
  await client.query(`CREATE FUNCTION require_contention() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE deadline timestamptz := clock_timestamp() + interval '5 seconds';
    BEGIN
      WHILE NOT EXISTS (
        SELECT 1 FROM pg_locks WHERE relation = TG_RELID AND mode = 'RowExclusiveLock'
          AND pid <> pg_backend_pid() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      ) LOOP
        IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'expected overlapping grouped writes'; END IF;
      END LOOP;
      RETURN NEW;
    END; $$;
    CREATE TRIGGER require_contention BEFORE UPDATE ON _premier_transition_state
      FOR EACH ROW WHEN (NEW.id = 'a') EXECUTE FUNCTION require_contention()`, []);

  const compete = (store: TransitionStore, tag: number, order: typeof owners) =>
    Promise.allSettled(order.map(owner => store.commit({
      ...owner, state: data(tag), alarmAtMs: 20 + tag, eventId: "paid", eventPayload: data(tag),
      receipt: { key: "reserve", result: data(tag, 1) }, intent: "ship-" + tag,
    })));
  const results = await Promise.all([compete(db, 1, owners), compete(peer, 2, owners.toReversed())]);
  assert.equal(queries.length, 1);
  assert.equal(peerQueries, 1);
  const outcomes = results.map(group => group.map(r => {
    if (r.status === "fulfilled") return "won";
    if (r.reason.code !== "stale") throw r.reason;
    return "stale";
  }));
  const winner = outcomes[0][0] === "won" ? 1 : 2;
  assert.deepEqual(outcomes[winner - 1], ["won", "won"]);
  assert.deepEqual(outcomes[2 - winner], ["stale", "stale"]);
  for (const { id } of owners) {
    assert.deepEqual(await plain.read(id), { id, epoch: 2, version: 2, state: data(winner), alarmAtMs: 20 + winner });
    assert.deepEqual(await plain.event(id, "paid"), data(winner));
    assert.deepEqual(await plain.step(id, "reserve"), { key: "reserve", result: data(winner, 1) });
    assert.deepEqual(await plain.step(id, "ship-" + winner), { key: "ship-" + winner, result: null });
    assert.equal(await plain.step(id, "ship-" + (3 - winner)), undefined);
  }
});
