// SPDX-License-Identifier: MIT OR Apache-2.0
// Run from the repository root. Compare against the actual pre-change store.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { withPostgres } from "./local-pg.ts";
import { createPostgresTransitionStore } from "../../packages/runtime/src/transition.ts";

const file = "packages/runtime/src/transition.ts";
const baseline = "3ab0fbd";
const previous = execFileSync("git", ["show", baseline + ":" + file], { encoding: "utf8" });
const url = new URL("../../" + file + "?before", import.meta.url).href;
const hook = registerHooks({
  load(path, ctx, next) {
    if (path === url) return { shortCircuit: true, format: "module-typescript", source: previous };
    return next(path, ctx);
  },
});
const { createPostgresTransitionStore: before } = await import(url) as typeof import("../../packages/runtime/src/transition.ts");
hook.deregister();

const trials = 250, warmups = 25;
const stats = (samplesMs: number[]) => {
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(q * trials) - 1];
  return { p50Ms: at(.5), p95Ms: at(.95), samplesMs };
};

const report = await withPostgres(async (connectionString, image) => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    const { rows: [db] } = await pool.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`);
    assert.equal(db.synchronous_commit, "on");
    assert.equal(db.fsync, "on");
    const stores = [await before(pool), await createPostgresTransitionStore(pool)];
    const rows = [];
    for (const size of [512, 4096]) {
      const samples = [[], []] as number[][];
      for (let i = -warmups; i < trials; i++) {
        const state = new Uint8Array(size).fill(i & 255);
        for (const n of i % 2 ? [1, 0] : [0, 1]) {
          const store = stores[n];
          const id = [size, i, n].join("-");
          const start = await store.commit({ id, create: true, epoch: 1, version: 0,
            state: Uint8Array.of(0), alarmAtMs: 1, intent: "call" });
          const change = { ...start, alarmAtMs: 5000, state };
          const t = performance.now();
          const updated = await store.commit(change);
          const ms = performance.now() - t;
          assert.equal(updated.version, 2);
          const persisted = await stores[1 - n].read(id);
          assert.equal(persisted?.alarmAtMs, 5000);
          assert.equal(persisted?.version, 2);
          assert.ok(persisted?.state);
          assert.deepEqual(new Uint8Array(persisted.state), state);
          assert.deepEqual(await store.step(id, "call"), { key: "call", result: null });
          if (i >= 0) samples[n].push(ms);
        }
      }
      rows.push({ size, before: stats(samples[0]), after: stats(samples[1]) });
    }
    return { db, image, rows };
  } finally { await pool.end(); }
});
mkdirSync("target/benchmarks", { recursive: true });
const sha = (text: string) => createHash("sha256").update(text.replaceAll("\r", "")).digest("hex");
writeFileSync("target/benchmarks/pg-checkpoint.json", JSON.stringify({
  date: new Date().toISOString(), baseline, node: process.version, platform: process.platform,
  beforeSha256: sha(previous), afterSha256: sha(readFileSync(file, "utf8")),
  timing: "Alternating pairs on one connection. One checkpoint and alarm change with an existing pending intent. Repeated bytes.",
  verification: "The other store reads the version, state and due time. The writer reads the pending intent. Both use one connection.", trials, warmups, ...report,
}, null, 2) + "\n");
console.table(report.rows.map(({ size, before, after }) =>
  ({ size, before: before.p50Ms, after: after.p50Ms, before95: before.p95Ms, after95: after.p95Ms })));
