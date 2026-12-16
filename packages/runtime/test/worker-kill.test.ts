// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../src/worker.ts";
import { compileSource } from "../../../tests/e2e/compiler/harness.ts";
import { openPostgres, openProvider, openSqlite, postgresUrl, until, type Database } from "./worker-kit.ts";

const RUNS = 200, KILLS = 60, PROCESSES = 4;
const STEPS = ["reserve", "charge", "ship-0", "ship-1", "ship-2", "mail"];

async function survive(t: TestContext, open: (t: TestContext) => Promise<Database>) {
  // A step interrupted more often than its attempts allow is failed as poisoned, so allow more than any of these can see.
  const { envelope, mod, outPath } = await compileSource(`
    declare const provider: (run: string, step: string, key: string) => Promise<string>;
    export const Flow = premier.durable({ name: "flow" }, async (ctx, id: string) => {
      const reserve = await ctx.step("reserve", { run: (s) => provider(id, "reserve", s.idempotencyKey), retry: { maxAttempts: 50 } });
      await ctx.sleep("settle", 2500);
      const charge = await ctx.step("charge", { run: (s) => provider(id, "charge", s.idempotencyKey), retry: { maxAttempts: 50 } });
      const go = await ctx.waitEvent<string>("go", "go");
      const shipped = await ctx.map([0, 1, 2], (n) =>
        ctx.step("ship-" + n, { run: (s) => provider(id, "ship-" + n, s.idempotencyKey), retry: { maxAttempts: 50 } }));
      const mail = await ctx.step("mail", { run: (s) => provider(id, "mail", s.idempotencyKey), retry: { maxAttempts: 50 } });
      return { go, answers: [reserve, charge, ...shipped, mail] };
    });
  `);
  assert.equal(envelope.ok, true, JSON.stringify(envelope.diagnostics));
  const db = await open(t), provider = openProvider(db.target), reader = createWorker({ store: db.store(), workflows: [mod!.Flow] });
  const children = new Set<ChildProcess>(), output: string[] = [];
  let stopping = false, kills = 0;
  const launch = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/worker-process.ts", import.meta.url)),
      pathToFileURL(outPath).href, db.target, String(RUNS)], { stdio: ["ignore", "ignore", "pipe"] });
    children.add(child);
    child.stderr!.on("data", data => output.push(String(data)));
    child.on("exit", () => {
      children.delete(child);
      if (!stopping) launch();
    });
  };
  const done = async () => Number((await db.sql("SELECT count(*) AS n FROM cells WHERE status = 'COMPLETED'"))[0].n);

  try {
    await reader.list(); // creates the tables
    await provider.create();
    for (let i = 0; i < PROCESSES; i++) launch();
    while (kills < KILLS) {
      await delay(50 + Math.random() * 250);
      const alive = [...children];
      alive[Math.floor(Math.random() * alive.length)]?.kill("SIGKILL");
      kills++;
    }
    const during = await done();
    await until(async () => await done() === RUNS, "every run to complete", 90_000).catch(async error => {
      const rest = await db.sql("SELECT id, status, error_message, lease_until, wake_at, failures FROM cells WHERE status <> 'COMPLETED' LIMIT 5");
      throw new Error(`${error.message}: ${JSON.stringify(rest)}\n${output.slice(-5).join("")}`);
    });

    const effects = await provider.all();
    const answers = new Map(effects.map(e => [`${e.run} ${e.step}`, e.answer]));
    assert.equal(effects.length, RUNS * STEPS.length, "one key per step: no step ever ran under a second key");
    assert.equal(answers.size, effects.length);
    for (let i = 0; i < RUNS; i++) {
      const id = `run-${i}`;
      assert.deepEqual(await reader.result(id), { go: id, answers: STEPS.map(step => answers.get(`${id} ${step}`)) });
    }
    assert.equal((await db.sql("SELECT 1 FROM cell_inbox")).length, 0);
    const repeated = effects.filter(e => e.calls > 1).length;
    t.diagnostic(`${kills} kills, ${during} of ${RUNS} runs finished while killing, ${repeated} of ${effects.length} calls repeated under their own key`);
    assert.ok(repeated > 0, "the kills never interrupted a step, so this proved nothing");
  } finally {
    // Before the fixture removes the database: Windows cannot delete a file these processes still hold.
    stopping = true;
    for (const child of children) child.kill("SIGKILL");
    await until(() => children.size === 0, "the workers to exit");
    await reader.close();
    await provider.close();
  }
}

test("every run completes and every effect happens once while workers sharing a SQLite file are killed at random",
  { timeout: 180_000 }, t => survive(t, openSqlite));
test("every run completes and every effect happens once while workers sharing PostgreSQL are killed at random",
  { skip: postgresUrl ? false : "set PREMIER_TEST_POSTGRES_URL to run", timeout: 180_000 }, t => survive(t, openPostgres));
