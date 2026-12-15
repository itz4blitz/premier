// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/ambiguous.ts [--smoke]
// A durability check. The HTTP receiver commits in a separate PostgreSQL
// transaction, then either replies normally or kills the caller without replying.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { buffer } from "node:stream/consumers";
import pg from "pg";
import { compileSource } from "../../tests/e2e/compiler/harness.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import type { Job, Proof } from "./ambiguous-child.ts";
import { withPostgres } from "./local-pg.ts";
import { bindings } from "./process-provider.ts";

if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Run in a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const rounds = smoke ? 1 : 4;
const child = new URL("./ambiguous-child.ts", import.meta.url);
const hash = (path: string | URL) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (name: string): string => JSON.parse(readFileSync(new URL("./node_modules/" + name + "/package.json", import.meta.url), "utf8")).version;
const compiled = await compileSource(`
  export const Increment = premier.durable({ name: "ambiguous-increment" }, async (ctx, n: number) => {
    return await ctx.step("increment", s => provider(s.idempotencyKey, n, s.attempt));
  });
  import { provider } from "./bindings.ts";
`, bindings);
assert.ok(compiled.envelope.ok && compiled.mod, JSON.stringify(compiled.envelope.diagnostics));

type Phase = "control" | "interrupt" | "recover";
interface Attempt {
  phase: Phase;
  killed: boolean;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  proof?: Proof;
}
interface Trial {
  round: number;
  id: string;
  engine: Job["engine"];
  lostResponse: boolean;
  processes: Attempt[];
  interruptedState?: unknown;
  requests?: unknown[];
  effects?: unknown[];
  error?: string;
}

// Deduplicate solely on the provider key. A changed key must produce a second
// effect and fail verification, even if the execution ID and input are identical.
async function accept(pool: pg.Pool, id: string, phase: Phase, key: string, n: number) {
  assert.ok(typeof key === "string" && key && !key.includes("undefined"));
  assert.equal(n, 41);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const insert = await db.query(`INSERT INTO receiver.effects (key, execution, input, value)
      VALUES ($1,$2,$3,$4) ON CONFLICT (key) DO NOTHING`, [key, id, n, n + 1]);
    const { rows: [effect] } = await db.query(
      "SELECT value, receipt FROM receiver.effects WHERE key=$1 AND execution=$2 AND input=$3", [key, id, n]);
    assert.ok(effect, "Provider key reused for a different execution or input");
    await db.query(`INSERT INTO receiver.requests (execution, phase, key, applied, receipt)
      VALUES ($1,$2,$3,$4,$5)`, [id, phase, key, insert.rowCount === 1, effect.receipt]);
    await db.query("COMMIT");
    return effect;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
}

async function run(pool: pg.Pool, url: string, trial: Trial, server: Server, phase: Phase) {
  const attempt: Attempt = { phase, killed: false };
  trial.processes.push(attempt);
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const endpoint = "http://127.0.0.1:" + address.port + "/increment";
    const worker = fork(child, [], { stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [] });
    const closed = new Promise<void>(resolve => worker.once("close", (code, signal) => {
      attempt.exit = { code, signal };
      resolve();
    }));
    let failure: Error | undefined;
    function fail(error: unknown) {
      failure ??= error instanceof Error ? error : Error(String(error));
      if (!worker.killed && worker.exitCode === null) worker.kill("SIGKILL");
    }
    worker.on("error", fail);
    worker.on("message", (message: { proof?: Proof; error?: string }) => {
      if (message.error) return fail(Error(message.error));
      if (!message.proof || attempt.proof || phase === "interrupt") return fail(Error("Unexpected worker result"));
      attempt.proof = message.proof;
    });
    const pending: Promise<void>[] = [];
    server.on("request", (req, res) => {
      pending.push((async () => {
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/increment");
        const { key, n } = JSON.parse((await buffer(req)).toString());
        const effect = await accept(pool, trial.id, phase, key, n);
        if (phase === "interrupt") {
          assert.ok(!res.headersSent && !res.destroyed && !attempt.killed);
          attempt.killed = worker.kill("SIGKILL");
          assert.ok(attempt.killed);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(effect));
      })().catch(fail));
    });
    const timeout = setTimeout(() => fail(Error(phase + " timed out")), 30_000);
    worker.send({ engine: trial.engine, id: trial.id, modulePath: compiled.outPath, url, endpoint,
      resume: phase === "recover" } satisfies Job);
    await closed;
    clearTimeout(timeout);
    await Promise.all(pending);
    if (failure) throw failure;
    if (phase === "interrupt") {
      assert.ok(attempt.killed && attempt.exit && (attempt.exit.signal || attempt.exit.code !== 0));
    } else {
      assert.equal(attempt.exit?.code, 0);
      assert.ok(attempt.proof);
    }
  } finally {
    server.removeAllListeners("request");
  }
}

async function verifyInterruption(pool: pg.Pool, trial: Trial) {
  const { id, engine } = trial;
  const { rows: accepted } = await pool.query("SELECT key, applied FROM receiver.requests WHERE execution=$1", [id]);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].applied, true);
  // Read after process exit and before launching the replacement. Never edit engine tables.
  if (engine === "dbos") {
    const { rows } = await pool.query(`SELECT status, (SELECT count(*)::int FROM dbos.operation_outputs
      WHERE workflow_uuid=$1 AND function_name='increment') AS receipts
      FROM dbos.workflow_status WHERE workflow_uuid=$1`, [id]);
    trial.interruptedState = rows;
    assert.deepEqual(rows, [{ status: "PENDING", receipts: 0 }]);
  } else {
    const { rows } = await pool.query(`SELECT version::int, due IS NOT NULL AS armed,
      step_key AS key, result IS NULL AS pending FROM _premier_transition_state
      JOIN _premier_transition_steps USING(id) WHERE id=$1`, [id]);
    trial.interruptedState = rows;
    assert.deepEqual(rows, [{ version: 1, armed: true, key: accepted[0].key, pending: true }]);
  }
}

async function check(pool: pg.Pool, url: string, trial: Trial) {
  const { id, lostResponse } = trial;
  // Both executors reach the same receiver at exactly the same URL.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    if (lostResponse) {
      await run(pool, url, trial, server, "interrupt");
      await verifyInterruption(pool, trial);
      await run(pool, url, trial, server, "recover");
    } else await run(pool, url, trial, server, "control");
  } finally {
    server.close();
    server.closeAllConnections();
    trial.requests = (await pool.query(`SELECT phase, key, applied, receipt FROM receiver.requests
      WHERE execution=$1 ORDER BY seq`, [id])).rows;
    trial.effects = (await pool.query("SELECT key, input, value, receipt FROM receiver.effects WHERE execution=$1", [id])).rows;
  }
  assert.equal(trial.effects.length, 1);
  const proof = trial.processes.at(-1)!.proof!;
  const { key, receipt } = trial.effects[0] as { key: string; receipt: string };
  assert.deepEqual(trial.effects, [{ key, input: 41, value: 42, receipt }]);
  const expected = { value: 42, receipt };
  assert.deepEqual(proof, { key, result: expected, receipt: expected });
  assert.deepEqual(trial.requests, lostResponse
    ? [{ phase: "interrupt", key, applied: true, receipt }, { phase: "recover", key, applied: false, receipt }]
    : [{ phase: "control", key, applied: true, receipt }]);
}

const rows: Trial[] = [];
const report = {
  date: new Date().toISOString(), node: process.version, dbos: version("@dbos-inc/dbos-sdk"), pg: version("pg"),
  compilerSha256: hash(resolveCompilerBinary()), bundleHash: compiled.mod.Increment.bundleHash,
  moduleSha256: hash(compiled.outPath), childSha256: hash(child), runnerSha256: hash(new URL(import.meta.url)),
  workload: "One increment. The parent HTTP receiver deduplicates by provider key in a separate schema and transaction on the same local cluster. " +
    "In fault cases the executor is killed after receiver COMMIT with the response withheld. DBOS launch recovers the same executor. " +
    "Premier delivers the stored 100 ms recovery alarm. The receiver and database stay up. Results require receiver deduplication.",
  rounds, rows,
};
const database = await withPostgres(async (url, image) => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit`);
    assert.equal(db.fsync, "on");
    assert.equal(db.synchronous_commit, "on");
    await pool.query(`CREATE SCHEMA receiver;
      CREATE TABLE receiver.effects (key TEXT PRIMARY KEY, execution TEXT NOT NULL, input INT NOT NULL,
        value INT NOT NULL, receipt UUID NOT NULL UNIQUE DEFAULT gen_random_uuid());
      CREATE TABLE receiver.requests (seq BIGSERIAL PRIMARY KEY, execution TEXT NOT NULL, phase TEXT NOT NULL,
        key TEXT NOT NULL, applied BOOLEAN NOT NULL, receipt UUID NOT NULL);`);
    const engines = ["premier", "dbos"] as const;
    for (let round = 1; round <= rounds; round++) {
      for (const lostResponse of [false, true]) {
        for (const engine of round % 2 ? engines : engines.toReversed()) {
          const trial: Trial = { round, id: randomUUID(), engine, lostResponse, processes: [] };
          rows.push(trial);
          try { await check(pool, url, trial); }
          catch (error) {
            trial.error = (error instanceof Error ? error.message : String(error)).replaceAll(url, "[local database]");
          }
          console.log(round, engine, lostResponse ? "lost response" : "control", trial.error ? "FAIL " + trial.error : "PASS");
        }
      }
    }
    return { db, image };
  } finally { await pool.end(); }
});
const failures = rows.filter(row => row.error !== undefined).length;
mkdirSync("target/benchmarks", { recursive: true });
const path = "target/benchmarks/pg-ambiguous" + (smoke ? "-smoke" : "") + (failures ? "-failed-" + Date.now() : "") + ".json";
writeFileSync(path, JSON.stringify({ ...report, ...database, failures }, null, 2) + "\n");
console.log(path, rows.length, "trials,", failures, "failures");
if (failures) process.exitCode = 1;
