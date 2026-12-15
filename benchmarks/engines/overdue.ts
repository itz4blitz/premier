// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/overdue.ts [--smoke] [--fast-queue]
// Can a replacement discover an overdue timer without being told what to resume?
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { compileSource } from "../../tests/e2e/compiler/harness.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { withPostgres } from "./local-pg.ts";
import { premierProvenance } from "./premier-provenance.ts";
import type { Job } from "./overdue-child.ts";

if (process.env.DBOS__CLOUD || process.env.DBOS__CONDUCTOR_KEY) throw Error("Use a local DBOS environment");
const smoke = process.argv.includes("--smoke");
const fastQueue = process.argv.includes("--fast-queue");
const warmups = smoke ? 0 : 2, pairs = smoke ? 1 : 20;
const delayMs = 500, overdueMs = 100;
const child = new URL("./overdue-child.ts", import.meta.url);
const hash = (path: string | URL) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = (pkg: string): string => JSON.parse(readFileSync(new URL("./node_modules/" + pkg + "/package.json", import.meta.url), "utf8")).version;

Object.assign(globalThis, { __premier_timer: {} });
const compiled = await compileSource(`
  import { provider } from "./bindings.ts";
  export const Timer = premier.durable({name: "pg-overdue"}, async (ctx, pause) => {
    const n = await ctx.step("before", s => provider(s.idempotencyKey, 0, s.attempt));
    await ctx.sleep("pause", pause);
    const result = await ctx.step("after", s => provider(s.idempotencyKey, n, s.attempt));
    return result;
  });`, { "bindings.ts": 'export const provider = (globalThis as any)["__premier_timer"].provider;' });
assert.ok(compiled.envelope.ok && compiled.mod, JSON.stringify(compiled.envelope.diagnostics));
const modulePath = compiled.outPath;
type Park = { id: string; priorKey: string; due: number };
type Sample = { lateAtForkMs: number; forkToEffectMs: number };
type Message = { kind: "parked"; key: string; due: number } | { kind: "effect"; key: string } | { kind: "verified" };

function stage(job: Job, parked?: Park): Promise<Park | Sample> {
  assert.ok(parked ? !("id" in job) : job.id);
  return new Promise((resolve, reject) => {
    const lateAtForkMs = parked ? Date.now() - parked.due : 0;
    const start = performance.now();
    const proc = fork(child, [], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
    let result: Park | Sample | undefined;
    let verified = false;
    const fail = (error: unknown) => {
      reject(error);
      if (proc.exitCode === null && !proc.killed) proc.kill("SIGKILL");
    };
    const timeout = setTimeout(() => fail(Error(job.engine + " timer timed out")), 30000);
    proc.on("error", fail);
    proc.on("message", (m: Message) => {
      const elapsed = performance.now() - start;
      try {
        if (m.kind === "parked") {
          assert.ok(job.id && !result && !parked && m.key);
          assert.ok(Number.isSafeInteger(m.due) && m.due > Date.now(), "Deadline expired before kill");
          result = { id: job.id, priorKey: m.key, due: m.due };
          assert.ok(proc.kill("SIGKILL"));
        } else if (m.kind === "effect") {
          assert.ok(parked && !result && m.key && m.key !== parked.priorKey);
          assert.ok(lateAtForkMs >= overdueMs && elapsed > 0);
          result = { lateAtForkMs, forkToEffectMs: elapsed };
          // The first time the replacement learns an ID from the parent is
          // after its provider callback has already crossed the finish line.
          proc.send({ id: parked.id, priorKey: parked.priorKey });
        } else {
          assert.ok(m.kind === "verified" && parked && result && !verified);
          verified = true;
        }
      } catch (error) { fail(error); }
    });
    proc.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (!result || (parked ? !verified || code !== 0 : !proc.killed || (!signal && code === 0))) {
        reject(Error(job.engine + " timer exited unexpectedly (" + code + ", " + signal + ")"));
      } else resolve(result);
    });
    proc.send(job);
  });
}

async function trial(engine: Job["engine"], url: string): Promise<Sample> {
  const config = { engine, url, modulePath, delayMs, fastQueue };
  const parked = await stage({ ...config, id: randomUUID() });
  assert.ok("due" in parked && Date.now() < parked.due, "Executor must exit before the deadline");
  // Wait for a real expiration. This gap is outside the recovery clock.
  await delay(parked.due + overdueMs + 2 - Date.now());
  const result = await stage(config, parked);
  assert.ok("forkToEffectMs" in result);
  return result;
}

function summarize(trials: Sample[]) {
  assert.equal(trials.length, pairs);
  const sorted = trials.map(t => t.forkToEffectMs).sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50Ms: at(0.5), p95Ms: at(0.95), trials };
}

const report = await withPostgres(async (url, image) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const db = await client.query(`SELECT current_setting('server_version') AS version,
    current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`)
    .then(r => r.rows[0]).finally(() => client.end());
  assert.equal(db.fsync, "on");
  assert.equal(db.synchronous_commit, "on");
  const provenance = premierProvenance();
  const trials: Record<Job["engine"], Sample[]> = { premier: [], dbos: [] };
  const order = ["dbos", "premier"] as const;
  for (let i = -warmups; i < pairs; i++) {
    for (const engine of i % 2 ? order.toReversed() : order) {
      const sample = await trial(engine, url);
      if (i >= 0) trials[engine].push(sample);
    }
  }
  return { date: new Date().toISOString(), node: process.version, db, image, ...provenance,
    dbosVersion: version("@dbos-inc/dbos-sdk"), pg: version("pg"), bundleHash: compiled.mod!.Timer.bundleHash,
    compilerSha256: hash(resolveCompilerBinary()), moduleSha256: hash(modulePath), childSha256: hash(child),
    workload: "Kill a parked timer before expiration. Fork a replacement after expiration with no execution ID. " +
      "Measure fork to IPC from the second provider callback including startup, PostgreSQL and discovery. " +
      "Verify both receipts and completion after timing. DBOS launch, Premier startup poll.",
    dbosQueue: fastQueue ? "timer, 10 ms minimum poll" : "default internal recovery queue",
    warmups, pairs, delayMs, overdueMs, smoke, verified: true,
    premier: summarize(trials.premier), dbos: summarize(trials.dbos) };
});
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/pg-overdue" + (fastQueue ? "-fast" : "") + (smoke ? "-smoke" : "") + ".json", JSON.stringify(report, null, 2) + "\n");
for (const engine of ["premier", "dbos"] as const) {
  console.log(engine, "fork to effect p50/p95 ms", report[engine].p50Ms, report[engine].p95Ms);
}
