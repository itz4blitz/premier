// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const url = process.env.PREMIER_TEST_POSTGRES_URL;

/** Start the real server in its own process and wait for the address it prints. */
async function boot(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "src/server.ts")], {
    env: { ...process.env, DATABASE_URL: "", PORT: "0", ...env }, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const [line] = await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail("the server did not start"))]);
  const base = String(line).trim();
  return {
    async kill() { child.kill("SIGKILL"); await exited; },
    async call(path = "", body?: unknown) {
      const response = await fetch(base + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    },
  };
}

async function approveAcrossProcesses(env: NodeJS.ProcessEnv) {
  const first = await boot(env);
  try {
    assert.equal((await first.call("", { orderId: "../x" })).status, 400);
    assert.deepEqual(await first.call("", { orderId: "ord_42" }), { status: 202, body: { id: "ord_42", created: true } });
    assert.deepEqual((await first.call("", { orderId: "ord_42" })).body, { id: "ord_42", created: false });
  } finally { await first.kill(); }
  const killedAt = Date.now();

  const second = await boot(env);
  try {
    const { runs } = (await second.call()).body;
    assert.deepEqual(runs.map((r: any) => [r.id, r.workflow, r.status]), [["ord_42", "approval", "RUNNING"]]);
    assert.equal((await second.call("/ord_43")).status, 404);
    assert.equal((await second.call("/ord_42/decision", { approved: "yes" })).status, 400);
    assert.equal((await second.call("/ord_42/decision", { approved: true })).status, 202);

    let run = (await second.call("/ord_42")).body;
    while (run.status === "RUNNING") { await delay(20); run = (await second.call("/ord_42")).body; }
    const { requestedAt, ...result } = run.result;
    assert.deepEqual(result, { orderId: "ord_42", approved: true });
    assert.ok(requestedAt >= run.createdAt && requestedAt <= killedAt, "the time still comes from the first process");
    assert.equal((await second.call("/ord_42/decision", { approved: false })).status, 409);
  } finally { await second.kill(); }
}

test("an approval started in one process finishes in another, on SQLite", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "premier-example-"));
  try { await approveAcrossProcesses({ SQLITE_FILE: join(dir, "dev.sqlite") }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the same on PostgreSQL", { timeout: 60_000, skip: url ? false : "set PREMIER_TEST_POSTGRES_URL to run" }, async () => {
  const schema = `example_${process.pid}`, pool = new pg.Pool({ connectionString: url });
  try { await approveAcrossProcesses({ DATABASE_URL: url, PREMIER_SCHEMA: schema }); }
  finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
});
