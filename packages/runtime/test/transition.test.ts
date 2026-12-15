// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openNodeSqliteStorage } from "../src/node-sqlite.ts";
import { createPostgresTransitionStore, createSqliteTransitionStore, type TransitionSqlClient, type TransitionStore } from "../src/transition.ts";
import { conformance, data } from "./transition-conformance.ts";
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
if (container) test("PostgreSQL compact transition conformance across independent connections", async t => {
  const client = pgFixture(t, container);
  const store = await createPostgresTransitionStore(client);
  await conformance(store, () => createPostgresTransitionStore(client, { initializeSchema: false }));
});
