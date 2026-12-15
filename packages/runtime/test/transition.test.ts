// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openNodeSqliteStorage } from "../src/node-sqlite.ts";
import { createPostgresTransitionStore, createSqliteTransitionStore, type TransitionSqlClient } from "../src/transition.ts";
import { conformance, data } from "./transition-conformance.ts";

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
if (container) test("PostgreSQL compact transition conformance across independent connections", async t => {
  const client = pgFixture(t, container);
  const open = () => createPostgresTransitionStore(client);
  await conformance(await open(), open);
});
