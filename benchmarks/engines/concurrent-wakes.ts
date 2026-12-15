// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/concurrent-wakes.ts [--startup] [--smoke]
// Two independent overdue executions. The first provider waits on a local
// timer. Measure the second effect separately from its observed onResult.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { decode } from "../../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../../packages/cli/src/index.ts";
import { openNodeSqliteStorage } from "../../packages/runtime/src/node-sqlite.ts";
import { startTransitionScheduler } from "../../packages/runtime/src/transition-scheduler.ts";
import {
  createPostgresTransitionStore, createSqliteTransitionStore, createTransitionWorker,
  type TransitionAlarm, type TransitionSnapshot, type TransitionStore,
} from "../../packages/runtime/src/transition-driver.ts";
import { load } from "../../tests/e2e/runtime/helpers.ts";
import { withPostgres } from "./local-pg.ts";
import { premierProvenance } from "./premier-provenance.ts";

// With --startup both arms have two slots. Only the initial timer differs.
// Load the previous scheduler in the same process against today's worker.
const startup = process.argv.includes("--startup");
const base = "199b659";
async function priorScheduler(): Promise<typeof startTransitionScheduler> {
  const ts = execFileSync("git", ["show", base + ":packages/runtime/src/transition-scheduler.ts"], { encoding: "utf8" });
  const js = stripTypeScriptTypes(ts);
  return (await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"))).startTransitionScheduler;
}
const previous = startup ? await priorScheduler() : startTransitionScheduler;
const smoke = process.argv.includes("--smoke");
const trials = smoke ? 2 : 60, warmups = smoke ? 0 : 6;
const intervalMs = 1000, slowMs = 30;
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const provenance = { ...premierProvenance(), benchmarkSha256: sha(import.meta.filename), compilerSha256: sha(resolveCompilerBinary()) };
type Effect = { id: string; key: string; attempt: number; elapsedMs: number };
let active: { start: number; effects: Effect[] };
const { Job } = await load(`
  export const Job = premier.durable({ name: "overdue-pair" }, async (ctx, input) => {
    await ctx.sleep("due", 0);
    return await ctx.step("effect", s => provider(input.id, input.slow, s.idempotencyKey, s.attempt));
  });
`, {
  async provider(id: string, slow: boolean, key: string, attempt: number) {
    if (slow) await delay(slowMs);
    active.effects.push({ id, key, attempt, elapsedMs: performance.now() - active.start });
    return id;
  },
});

async function measure(store: TransitionStore, pageSize: number) {
  async function run(candidate: boolean) {
    const prefix = randomUUID();
    const ids = [prefix + "-a", prefix + "-b"];
    const pages: string[][] = [];
    // A fixed worker clock gives both sleeps the same durable deadline.
    // The scheduler and provider still use real timers.
    const worker = createTransitionWorker({
      workflows: [Job], now: () => 0,
      store: { ...store, async duePage(now, limit, cursor) {
        const page = await store.duePage!(now, limit, cursor);
        pages.push(page.alarms.map(wake => wake.id));
        return page;
      } },
    });
    for (const id of ids) {
      const state = await worker.start(id, Job.name, { id, slow: id === ids[0] });
      assert.deepEqual([state.phase, state.version, state.count, state.alarmAtMs], ["sleeping", 1, 1, 0]);
    }
    const results: { wake: TransitionAlarm; state: TransitionSnapshot; elapsedMs: number }[] = [];
    const done = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const timeout = setTimeout(() => done.reject(Error("Timed out draining wake pair")), 5000);
    const effects: Effect[] = [];
    const startScheduler = candidate ? startTransitionScheduler : previous;
    const concurrent = startup || candidate;
    const start = performance.now();
    active = { start, effects };
    const scheduler = startScheduler({
      worker, intervalMs, pageSize, ...(concurrent ? { concurrency: 2 } : {}),
      onResult(wake, state) {
        results.push({ wake, state, elapsedMs: performance.now() - start });
        if (results.length === ids.length) done.resolve();
      },
      onError(error) { errors.push(error); done.reject(error); },
    });
    try { await done.promise; }
    finally { clearTimeout(timeout); await scheduler.stop(); }
    assert.deepEqual(errors, []);
    assert.deepEqual(pages.flat(), ids);
    assert.equal(results.length, 2);
    assert.equal(effects.length, 2);
    assert.equal(new Set(effects.map(e => e.key)).size, 2);
    for (const id of ids) {
      const effect = effects.find(e => e.id === id)!;
      const { wake, state, elapsedMs } = results.find(r => r.wake.id === id)!;
      assert.deepEqual(wake, { id, atMs: 0, token: 1 });
      assert.ok(effect.key && effect.attempt === 1 && effect.elapsedMs <= elapsedMs);
      assert.deepEqual([state.phase, state.version, state.count, state.alarmAtMs, state.result], ["completed", 3, 2, null, id]);
      assert.deepEqual(await worker.inspect(id), state);
      const head = decode((await store.read(id))!.state!, "STORAGE_LOCAL") as { scope: string };
      assert.equal(effect.key, head.scope + ":2");
      assert.equal(decode((await store.step(id, effect.key))!.result!, "STORAGE_LOCAL"), id);
    }
    assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
    return { fastEffectMs: effects.find(e => e.id === ids[1])!.elapsedMs,
      fastResultMs: results.find(r => r.wake.id === ids[1])!.elapsedMs, drainMs: results[1].elapsedMs,
      pageReads: pages.length, pages, effects, results };
  }
  const pairs = [];
  for (let i = -warmups; i < trials; ++i) {
    const reverse = i % 2 !== 0;
    const a = await run(reverse), b = await run(!reverse);
    const before = reverse ? b : a, after = reverse ? a : b;
    if (i >= 0) pairs.push(startup
      ? { first: reverse ? "immediate" : "timer", timer: before, immediate: after }
      : { first: reverse ? "concurrent" : "default", default: before, concurrent: after });
  }
  return pairs;
}

const lanes: { store: string; pageSize: number; pairs: Awaited<ReturnType<typeof measure>> }[] = [];
async function compare(name: string, store: TransitionStore) {
  for (const pageSize of [1, 2]) lanes.push({ store: name, pageSize, pairs: await measure(store, pageSize) });
}
mkdirSync("target/benchmarks", { recursive: true });
const dir = mkdtempSync("target/benchmarks/concurrent-wakes-");
try {
  const storage = openNodeSqliteStorage(join(dir, "file.db"));
  try {
    assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
    assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
    await compare("sqlite", createSqliteTransitionStore(storage));
  } finally { storage.close(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
const report = await withPostgres(async (url, image) => {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    await compare("postgres", await createPostgresTransitionStore(pool));
    return { date: new Date().toISOString(), runId: randomUUID(), node: process.version, platform: process.platform,
      arch: process.arch, ...provenance, db, image, sqlite: process.versions.sqlite, bundleHash: Job.bundleHash,
      timing: "Scheduler start to fast effect, fast onResult and second onResult (drain). Page reads through stop.",
      ...(startup && { schedulerBaseline: base }), smoke, intervalMs, slowMs, concurrency: 2, warmups, trials, lanes };
  } finally { await pool.end(); }
});
const output = "target/benchmarks/concurrent-wakes" + (startup ? "-startup" : "") + (smoke ? "-smoke" : "") + ".json";
writeFileSync(output, JSON.stringify(report) + "\n");
console.log(trials, "paired scheduler trials per store and page size written to", output);
