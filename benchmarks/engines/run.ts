// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/run.ts [--smoke]
// The parent owns PostgreSQL and the order of the runs. Each engine runs alone in a forked copy of this file.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { approval, type Engine, type OpenOptions } from "./engine.ts";

type Name = "premier" | "dbos" | "workflow";
type Job = Omit<OpenOptions, "pool"> & { engine: Name } & (
  | { kind: "warm"; trials: number; warmups: number; burst: number }
  | { kind: "park"; id: string; prior: number }
  | { kind: "resume"; id: string; prior: number });
type Samples = Record<string, number[]>;
type Reply = { samples: Samples; keys: string[] };

const concurrency = 32, poolSize = concurrency + 2; // the size Graphile Worker, under Workflow, asks for
const depths = [0, 16];

if (process.send) await child();
else await parent();

async function child() {
  const [job] = await once(process, "message") as [Job];
  // The same provider for every engine, in this process. Compiled workflows reach it through globalThis.
  const effects = new Map<string, number>();
  Object.assign(globalThis, {
    async provider(key: string, n: number) {
      assert.ok(key && !key.includes("undefined"));
      effects.set(key, (effects.get(key) ?? 0) + 1);
      return n + 1;
    },
  });
  /** Every step ran once and under its own key. */
  const exactly = (steps: number) => {
    assert.equal(effects.size, steps, "provider effects");
    assert.ok([...effects.values()].every(calls => calls === 1), "a provider effect repeated");
    const keys = [...effects.keys()];
    effects.clear();
    return keys;
  };
  const pool = new pg.Pool({ connectionString: job.url, max: poolSize });
  const { rows: [db] } = await pool.query("SELECT current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS sync");
  assert.deepEqual(db, { fsync: "on", sync: "on" });
  const path = { premier: "./premier.ts", dbos: "./dbos.ts", workflow: "./vercel/adapter.ts" }[job.engine];
  const engine = await (await import(path)).open({ ...job, pool }) as Engine;
  const reply = (samples: Samples, keys: string[] = []) => new Promise<void>((resolve, reject) =>
    process.send!({ samples, keys } satisfies Reply, undefined, undefined, error => error ? reject(error) : resolve()));
  const timed = async (work: () => Promise<number>, expected: number) => {
    const start = performance.now(), result = await work(), ms = performance.now() - start;
    assert.equal(result, expected);
    return ms;
  };

  if (job.kind === "park") {
    await engine.park(job.id, job.prior);
    await engine.released();
    await reply({}, exactly(job.prior));
    return; // the parent kills this process
  }
  if (job.kind === "resume") {
    const bootMs = performance.now(); // since the process began
    const ms = await timed(() => engine.approve(job.id), job.prior + approval.amount + 1);
    assert.ok(await engine.completed(job.id));
    await reply({ bootMs: [bootMs], ms: [ms] }, exactly(1));
  } else {
    const samples: Samples = {}, { trials: measured, warmups, burst: size } = job;
    const trials = async (name: string, trial: (id: string) => Promise<number>) => {
      samples[name] = [];
      for (let i = -warmups; i < measured; i++) {
        const id = randomUUID(), ms = await trial(id);
        assert.ok(await engine.completed(id));
        if (i >= 0) samples[name].push(ms);
      }
    };
    await trials("steps-10", async id => {
      const ms = await timed(() => engine.run(id, 10), 10);
      exactly(10);
      return ms;
    });
    for (const prior of depths) await trials(`approval-${prior}`, async id => {
      await engine.park(id, prior);
      await delay(50); // let every engine go idle
      const ms = await timed(() => engine.approve(id), prior + approval.amount + 1);
      exactly(prior + 1);
      return ms;
    });
    const burst = async (count: number) => {
      const ids = Array.from({ length: count }, () => randomUUID()), queue = ids.values();
      const start = performance.now();
      await Promise.all(Array.from({ length: concurrency }, async () => {
        for (const id of queue) assert.equal(await engine.run(id, 1), 1);
      }));
      const seconds = (performance.now() - start) / 1000;
      exactly(count);
      for (const id of ids) assert.ok(await engine.completed(id));
      return count / seconds;
    };
    await burst(concurrency * 2);
    samples["throughput"] = [await burst(size)];
    await reply(samples);
  }
  await engine.close();
  await pool.end();
  process.disconnect!();
}

/** One engine process from fork to exit. A parked one is killed, as a crash or a redeploy would. */
function launch(job: Job): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const worker = fork(import.meta.filename, [], { env: { ...process.env, WORKFLOW_TARGET_WORLD: "@workflow/world-postgres" } });
    const timeout = setTimeout(() => worker.kill("SIGKILL"), 600_000);
    let reply: Reply | undefined;
    worker.on("message", message => {
      reply = message as Reply;
      if (job.kind === "park") worker.kill("SIGKILL");
    });
    worker.on("error", reject);
    worker.on("close", code => {
      clearTimeout(timeout);
      if (reply && (code === 0 || job.kind === "park")) resolve(reply);
      else reject(new Error(`${job.engine} ${job.kind} process failed (${code})`));
    });
    worker.send(job);
  });
}

async function parent() {
  const { withPostgres } = await import("./local-pg.ts");
  const premier = await import("./history.ts");
  const { compileSource } = await import("../../tests/e2e/compiler/harness.ts");
  const { build, version, setup } = await import("./vercel/build.ts");
  const set = Object.keys(process.env).filter(name => /^(WORKFLOW|DBOS)_/.test(name));
  assert.deepEqual(set, [], "unset these variables, so every engine runs with the settings in this folder");

  const smoke = process.argv.includes("--smoke");
  const size = smoke ? { trials: 2, warmups: 1, burst: 100, cold: 1 } : { trials: 20, warmups: 10, burst: 1000, cold: 4 };
  // All six orders, so no engine gains from running first, last or after a particular other one.
  const orders: Name[][] = [["premier", "dbos", "workflow"], ["workflow", "dbos", "premier"], ["dbos", "workflow", "premier"],
    ["premier", "workflow", "dbos"], ["workflow", "premier", "dbos"], ["dbos", "premier", "workflow"]];
  const compiled = await compileSource(premier.source, { "bindings.ts": premier.bindings });
  assert.ok(compiled.envelope.ok, JSON.stringify(compiled.envelope.diagnostics));
  const built = { premier: compiled.outPath, workflow: await build() };

  const rows: ({ round: number; engine: Name; workload: string; values: number[] })[] = [];
  const postgres = await withPostgres(async (url, image) => {
    setup(url);
    for (const [round, order] of orders.slice(0, smoke ? 1 : undefined).entries()) {
      for (const engine of order) {
        const base = { engine, url, built, concurrency };
        const { samples } = await launch({ ...base, kind: "warm", ...size });
        for (const [workload, values] of Object.entries(samples)) rows.push({ round, engine, workload, values });
        for (const prior of depths) {
          for (let i = 0; i < size.cold; i++) {
            const id = randomUUID();
            const parked = await launch({ ...base, kind: "park", id, prior });
            const done = await launch({ ...base, kind: "resume", id, prior, resume: id });
            assert.equal(new Set([...parked.keys, ...done.keys]).size, prior + 1, "a provider key repeated across processes");
            rows.push({ round, engine, workload: `cold-${prior}`, values: done.samples.ms });
            rows.push({ round, engine, workload: `cold-${prior}-boot`, values: done.samples.bootMs });
          }
        }
        console.log(`round ${round + 1}: ${engine} verified`);
      }
    }
    return image;
  });

  const summary: Record<string, Record<string, { p50: number; p95: number; n: number }>> = {};
  for (const workload of new Set(rows.map(r => r.workload))) {
    for (const engine of orders[0]) {
      const values = rows.filter(r => r.workload === workload && r.engine === engine).flatMap(r => r.values).sort((a, b) => a - b);
      const at = (q: number) => Number(values[Math.ceil(values.length * q) - 1].toFixed(2));
      (summary[workload] ??= {})[engine] = { p50: at(0.5), p95: at(0.95), n: values.length };
    }
  }
  const report = {
    date: new Date().toISOString(), smoke, node: process.version, cpu: cpus()[0].model, platform: process.platform, postgres,
    premier: execFileSync("git", ["describe", "--always", "--dirty"], { cwd: import.meta.dirname, encoding: "utf8" }).trim(),
    dbos: JSON.parse(readFileSync(new URL("./node_modules/@dbos-inc/dbos-sdk/package.json", import.meta.url), "utf8")).version,
    workflow: version("workflow"), world: version("@workflow/world-postgres"),
    concurrency, poolSize, ...size, units: "milliseconds, and workflows per second for throughput", summary, rows,
  };
  mkdirSync("target/benchmarks", { recursive: true });
  const file = `target/benchmarks/engines${smoke ? "-smoke" : ""}-${report.date.replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(report) + "\n");
  for (const [workload, engines] of Object.entries(summary)) {
    console.log(workload.padEnd(14), Object.entries(engines).map(([name, s]) => `${name} ${s.p50} / ${s.p95}`).join("   "));
  }
  console.log(`p50 / p95 in ms; throughput in workflows per second. Raw samples: ${file}`);
}
