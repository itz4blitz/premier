// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/restart.ts [--smoke] [--fast-queue]
// Keep PostgreSQL running. Terminate each parked executor and launch a new
// process from the same code. Readiness and approval are separate intervals.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { compileSource } from "../../tests/e2e/compiler/harness.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { withPostgres } from "./local-pg.ts";
import { historyApprovalSource, historyCases } from "./history.ts";
import type { Job } from "./restart-child.ts";

if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Run in a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const fastQueue = process.argv.includes("--fast-queue");
const warmups = smoke ? 0 : 2, pairs = smoke ? 1 : 20;
const child = new URL("./restart-child.ts", import.meta.url);
const hash = (path: string | URL) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (pkg: string): string => JSON.parse(readFileSync(new URL("./node_modules/" + pkg + "/package.json", import.meta.url), "utf8")).version;
// compileSource imports its output in the parent too. Only children execute it.
Object.assign(globalThis, { __premier_restart: {} });
const compiled = await compileSource(historyApprovalSource + '\nimport { provider } from "./bindings.ts";\n',
  { "bindings.ts": 'export const provider = (globalThis as any)["__premier_restart"].provider;' });
assert.ok(compiled.envelope.ok && compiled.mod, JSON.stringify(compiled.envelope.diagnostics));
const modulePath = compiled.outPath;
type Times = { readyMs: number; approvalMs: number; totalMs: number };

function run(job: Job, priorKeys?: string[]): Promise<{ keys: string[]; times?: Times }> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    // Use IPC for local database configuration and never print it.
    const worker = fork(child, [], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
    let keys: string[] | undefined, readyMs = 0, times: Times | undefined;
    let verified = false, killed = false;
    const fail = (error: unknown) => {
      reject(error);
      if (worker.exitCode === null && !worker.killed) worker.kill("SIGKILL");
    };
    const timeout = setTimeout(() => fail(Error(job.engine + " restart timed out")), 30000);
    worker.on("error", fail);
    worker.on("message", (m: { kind: string; keys: string[]; result: number; approvalMs: number }) => {
      const elapsed = performance.now() - start;
      try {
        if (m.kind === "ready") {
          assert.equal(keys, undefined);
          assert.equal(m.keys.length, job.resume ? 0 : job.priorSteps);
          keys = m.keys;
          readyMs = elapsed;
          if (job.resume) worker.send("approve");
          else {
            killed = worker.kill("SIGKILL");
            assert.ok(killed);
          }
        } else if (m.kind === "result") {
          assert.ok(job.resume && keys && !times && m.result === job.priorSteps + 42);
          assert.ok(m.approvalMs > 0 && elapsed >= readyMs + m.approvalMs);
          times = { readyMs, approvalMs: m.approvalMs, totalMs: elapsed };
          assert.ok(priorKeys);
          worker.send(priorKeys);
        } else {
          assert.ok(m.kind === "verified" && times && !verified);
          verified = true;
        }
      } catch (error) { fail(error); }
    });
    worker.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (!keys || (job.resume ? !verified || code !== 0 : !killed || (!signal && code === 0))) {
        reject(Error(`${job.engine} ${job.resume ? "recovery" : "park"} exited unexpectedly (${code}, ${signal})`));
      } else resolve({ keys, times });
    });
    worker.send(job);
  });
}

function summarize(trials: Times[]) {
  function interval(key: keyof Times) {
    const sorted = trials.map(t => t[key]).sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
    return { p50Ms: at(0.5), p95Ms: at(0.95) };
  }
  return { ready: interval("readyMs"), approval: interval("approvalMs"), total: interval("totalMs"), trials };
}

const report = await withPostgres(async (url, image) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const db = await client.query(`SELECT current_setting('server_version') AS version,
    current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`)
    .then(r => r.rows[0]).finally(() => client.end());
  assert.equal(db.fsync, "on");
  assert.equal(db.synchronous_commit, "on");
  const rows = [];
  const order = ["dbos", "premier"] as const;
  for (const { priorSteps, count } of historyCases) {
    const samples: Record<Job["engine"], Times[]> = { premier: [], dbos: [] };
    for (let i = -warmups; i < pairs; i++) {
      for (const engine of i % 2 ? order.toReversed() : order) {
        const job = { engine, url, modulePath, id: randomUUID(), priorSteps, fastQueue };
        const { keys } = await run({ ...job, resume: false });
        const { times } = await run({ ...job, resume: true }, keys);
        assert.ok(times);
        if (i >= 0) samples[engine].push(times);
      }
    }
    rows.push({ priorSteps, count, dbos: summarize(samples.dbos), premier: summarize(samples.premier) });
    console.log(priorSteps, "prior, fork through result p50/p95 ms", rows.at(-1)!.premier.total, rows.at(-1)!.dbos.total);
  }
  return { date: new Date().toISOString(), node: process.version, db, image,
    dbos: version("@dbos-inc/dbos-sdk"), pg: version("pg"), bundleHash: compiled.mod!.Approval.bundleHash,
    compilerSha256: hash(resolveCompilerBinary()), moduleSha256: hash(modulePath), childSha256: hash(child),
    workload: "SIGKILL parked executor, restart against persistent local PostgreSQL. Ready and total include fork and IPC. " +
      "Approval is timed inside the replacement worker, after its wait is confirmed. DBOS retrieved handle polls at 1 ms. " +
      "The first executor and database startup are outside all intervals. One execution at a time.",
    dbosQueue: fastQueue ? "approval, 10 ms minimum poll" : "default internal recovery queue",
    payloadJsonBytes: Buffer.byteLength(JSON.stringify({ amount: 41, note: "a".repeat(1000) })), warmups, pairs, rows };
});
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/pg-restart" + (fastQueue ? "-fast" : "") + (smoke ? "-smoke" : "") + ".json",
  JSON.stringify(report, null, 2) + "\n");
