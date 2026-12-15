// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/notifications.ts [--smoke]
// Compare one resident scheduler with and without a committed deadline hint.
// The timer and both stores are live across pairs. No provider network I/O.
import assert from "node:assert/strict";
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

const smoke = process.argv.includes("--smoke");
const trials = smoke ? 2 : 100, warmups = smoke ? 0 : 10;
const intervalMs = 25, backoffMs = 10;
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const provenance = premierProvenance();
function trial() {
  return {
    id: randomUUID(), keys: [] as string[], attempts: [] as number[], rejectedMs: 0, effects: 0,
    cutoffMs: 0, observedMs: 0, completedMs: 0, end: 0, scans: 0,
    completion: Promise.withResolvers<{ wake: TransitionAlarm; state: TransitionSnapshot }>(),
  };
}
let active: ReturnType<typeof trial> | undefined;
const { Job } = await load(`
  export const Job = premier.durable({ name: "retry-approval" }, async ctx => {
    const amount = await ctx.waitEvent<number>("ok");
    return await ctx.step("increment", {
      run: s => increment(s.idempotencyKey, s.attempt, amount),
      retry: { maxAttempts: 2, backoffMs: ${backoffMs} },
    });
  });
`, {
  increment(key: string, attempt: number, amount: number) {
    active!.keys.push(key);
    active!.attempts.push(attempt);
    if (attempt === 1) {
      active!.rejectedMs = Date.now();
      throw Error("temporary rejection");
    }
    active!.effects++;
    return amount + 1;
  },
});

async function measure(store: TransitionStore) {
  const errors: unknown[] = [];
  const worker = createTransitionWorker({
    store: {
      ...store,
      async duePage(nowMs, limit, cursor) {
        const page = await store.duePage!(nowMs, limit, cursor);
        if (active) {
          active.scans++;
          if (page.alarms.length) {
            active.observedMs = Date.now();
            active.cutoffMs = nowMs;
          }
        }
        return page;
      },
    },
    workflows: [Job],
  });
  const ready = Promise.withResolvers<void>();
  const scheduler = startTransitionScheduler({
    intervalMs,
    worker: {
      supportsPaging: worker.supportsPaging,
      async pollPage(limit, cursor) {
        const page = await worker.pollPage(limit, cursor);
        ready.resolve();
        return page;
      },
    },
    onResult(wake, state) {
      const t = active!;
      t.end = performance.now();
      t.completedMs = Date.now();
      t.completion.resolve({ wake, state });
    },
    onError(error) {
      errors.push(error);
      ready.reject(error);
      active?.completion.reject(error);
    },
  });
  async function run(notify: boolean, phaseMs: number) {
    const t = trial();
    const wait = await worker.start(t.id, Job.name, {});
    assert.equal(wait.phase, "waiting");
    // Sweep a full nominal polling period. Include any timer drift after send.
    if (phaseMs) await delay(phaseMs);
    active = t;
    const timeout = setTimeout(() => t.completion.reject(Error("No retry after five seconds")), 5000);
    try {
      const start = performance.now();
      const pending = await worker.deliverEvent(t.id, t.id, "ok", 41);
      if (notify) scheduler.notify(pending);
      const { wake, state } = await t.completion.promise;
      active = undefined;
      assert.equal(pending.phase, "running");
      assert.equal(pending.version, 3);
      assert.deepEqual(wake, { id: t.id, token: pending.version, atMs: pending.alarmAtMs });
      assert.deepEqual(t.attempts, [1, 2]);
      assert.ok(t.keys[0] && t.keys[0] === t.keys[1]);
      assert.equal(t.effects, 1);
      assert.equal(state.phase, "completed");
      assert.equal(state.result, 42);
      assert.equal(state.alarmAtMs, null);
      assert.deepEqual(await worker.inspect(t.id), state);
      assert.equal(decode((await store.event(t.id, t.id))!, "STORAGE_LOCAL"), 41);
      const receipt = decode((await store.step(t.id, t.keys[0]))!.result!, "STORAGE_LOCAL");
      assert.equal(receipt, 42);
      return { id: t.id, key: t.keys[0], retryKey: t.keys[1], elapsedMs: t.end - start, rejectedMs: t.rejectedMs,
        deadlineMs: wake.atMs, cutoffMs: t.cutoffMs, observedMs: t.observedMs, completedMs: t.completedMs,
        version: wake.token, attempts: t.attempts, effects: t.effects, result: state.result, receipt, scans: t.scans };
    } finally { clearTimeout(timeout); active = undefined; }
  }
  try {
    await ready.promise;
    const pairs = [];
    for (let i = -warmups; i < trials; i++) {
      const phaseMs = Math.abs(i * 7) % intervalMs;
      const first = i % 2 ? "notify" : "poll";
      const a = await run(first === "notify", phaseMs);
      const b = await run(first !== "notify", phaseMs);
      if (i >= 0) pairs.push({ phaseMs, first, notify: first === "notify" ? a : b, poll: first === "poll" ? a : b });
    }
    return pairs;
  } finally {
    await scheduler.stop();
    assert.deepEqual(errors, []);
  }
}

mkdirSync("target/benchmarks", { recursive: true });
const dir = mkdtempSync("target/benchmarks/scheduler-");
const lanes: { store: string; pairs: Awaited<ReturnType<typeof measure>> }[] = [];
try {
  const storage = openNodeSqliteStorage(join(dir, "file.db"));
  try { lanes.push({ store: "sqlite", pairs: await measure(createSqliteTransitionStore(storage)) }); }
  finally { storage.close(); }
} finally { rmSync(dir, { recursive: true, force: true }); }

const report = await withPostgres(async (url, image) => {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    lanes.push({ store: "postgres", pairs: await measure(await createPostgresTransitionStore(pool)) });
    return { date: new Date().toISOString(), runId: randomUUID(), node: process.version, platform: process.platform,
      arch: process.arch, ...provenance, compilerSha256: sha(resolveCompilerBinary()), benchmarkSha256: sha(import.meta.filename),
      db, image, sqlite: process.versions.sqlite, bundleHash: Job.bundleHash, smoke, intervalMs, backoffMs, warmups, trials, lanes };
  } finally { await pool.end(); }
});
const output = "target/benchmarks/notifications" + (smoke ? "-smoke" : "") + ".json";
writeFileSync(output, JSON.stringify(report) + "\n");
console.log(trials, "resident scheduler pairs per store written to", output);
