// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/transition-start.ts > target/transition-start.json
// One open SQLite file. Only worker.start() is timed, with no store observers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker, type TransitionStore } from "../packages/runtime/src/transition-driver.ts";
import { load } from "../tests/e2e/runtime/helpers.ts";

const warmups = 20, pairs = 100;
const calls: string[] = [];
const { Wait, Charge } = await load(`
  export const Wait = premier.durable({ name: "start-wait" }, async ctx => {
    return await ctx.waitEvent("gate", "go");
  });
  export const Charge = premier.durable({ name: "start-charge" }, async ctx => {
    return await ctx.step("charge", s => charge(s.idempotencyKey));
  });
`, { charge(key: string) { calls.push(key); return 42; } });

function summarize(samplesMs: number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(6));
  return { p50Ms: at(0.5), p95Ms: at(0.95), samplesMs };
}

const dir = mkdtempSync(join(import.meta.dirname, "..", "target", "transition-start-"));
const storage = openNodeSqliteStorage(join(dir, "start.sqlite"));
try {
  assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
  assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
  const atomic = createSqliteTransitionStore(storage);
  assert.equal(atomic.supportsAtomicStart, true);
  const stores = { atomic, twoPhase: { ...atomic, supportsAtomicStart: undefined } };
  const worker = (store: TransitionStore) => createTransitionWorker({ store, workflows: [Wait, Charge] });
  const workers = { atomic: worker(atomic), twoPhase: worker(stores.twoPhase) };
  const modes = ["atomic", "twoPhase"] as const;
  const rows = [];
  let serial = 0;
  for (const workflow of [Wait, Charge]) {
    const provider = workflow === Charge;
    const samples = { atomic: [] as number[], twoPhase: [] as number[] };
    const counts = { atomic: { initialize: 0, commit: 0 }, twoPhase: { initialize: 0, commit: 0 } };
    // One separate diagnostic pair counts storage operations before warming up.
    for (let i = -warmups - 1; i < pairs; i++) {
      let previous: unknown;
      for (const mode of i % 2 ? [...modes].reverse() : modes) {
        const store = stores[mode];
        const diagnostic = i < -warmups;
        const runner = diagnostic ? worker({
          ...store,
          initialize(id) { counts[mode].initialize++; return store.initialize(id); },
          commit(c) { counts[mode].commit++; return store.commit(c); },
        }) : workers[mode];
        const id = String(++serial).padStart(6, "0");
        calls.length = 0;
        const start = performance.now();
        const result = await runner.start(id, workflow.name, null);
        const elapsed = performance.now() - start;
        if (i >= 0) samples[mode].push(Number(elapsed.toFixed(6)));
        if (diagnostic) assert.deepEqual(counts[mode], { initialize: mode === "atomic" ? 0 : 1, commit: provider ? 2 : 1 });

        const row = await store.read(id);
        assert.ok(row?.state);
        assert.equal(row.epoch, 1);
        assert.equal(row.version, provider ? 2 : 1);
        assert.equal(row.alarmAtMs, null);
        assert.deepEqual(await runner.inspect(id), result);
        assert.equal(result.phase, provider ? "completed" : "waiting");
        assert.equal(provider ? result.result : result.event, provider ? 42 : "go");
        // The random provider scope is unique to each execution. Check its key
        // against the persisted receipt before comparing the remaining state.
        const { scope, ...head } = decode(row.state, "STORAGE_LOCAL") as Record<string, unknown>;
        assert.ok(typeof scope === "string" && scope.length > 0);
        assert.deepEqual(calls, provider ? [scope + ":1"] : []);
        const steps = storage.all("SELECT step_key, result FROM _premier_transition_steps WHERE id=?", [id]);
        assert.equal(steps.length, calls.length);
        if (provider) {
          assert.equal(steps[0].step_key, calls[0]);
          assert.equal(decode(steps[0].result as Uint8Array, "STORAGE_LOCAL"), 42);
        }
        if (previous) assert.deepEqual(head, previous);
        previous = head;
      }
    }
    const savings = samples.twoPhase.map((ms, i) => ms - samples.atomic[i]);
    rows.push({
      workflow: workflow.name, bundleHash: workflow.bundleHash, callsPerStart: counts,
      pairedMedianSavingsMs: summarize(savings).p50Ms,
      atomic: summarize(samples.atomic), twoPhase: summarize(samples.twoPhase),
    });
  }
  console.log(JSON.stringify({
    node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
    compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
    timing: "worker.start on one open WAL/FULL file. Even pairs atomic first. Counts from a separate diagnostic pair.",
    warmups, pairs, rows,
  }, null, 2));
} finally {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
}
