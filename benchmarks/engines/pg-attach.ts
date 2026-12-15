// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/engines/pg-attach.ts [--smoke]
// Existing PostgreSQL deployment. Compare the first due scan from a new
// adapter, including connection setup when the host has no reusable client.
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import pg from "pg";
import { createPostgresTransitionStore } from "../../packages/runtime/src/transition.ts";
import { withPostgres } from "./local-pg.ts";
import { premierProvenance } from "./premier-provenance.ts";

const smoke = process.argv.includes("--smoke");
const warmups = smoke ? 0 : 12, pairs = smoke ? 2 : 100;
const pgVersion = JSON.parse(readFileSync(new URL("./node_modules/pg/package.json", import.meta.url), "utf8")).version;
function summary(samplesMs: number[], calls: number) {
  const sorted = samplesMs.toSorted((a, b) => a - b);
  assert.equal(sorted.length, pairs);
  return { calls, p50Ms: sorted[Math.ceil(pairs * .5) - 1], p95Ms: sorted[Math.ceil(pairs * .95) - 1], samplesMs };
}

const report = await withPostgres(async (url, image) => {
  const connect = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    return c;
  };
  const shared = await connect();
  try {
    const db = (await shared.query(`SELECT current_setting('server_version') AS version,
      current_setting('synchronous_commit') AS synchronous_commit, current_setting('fsync') AS fsync`)).rows[0];
    assert.deepEqual([db.fsync, db.synchronous_commit], ["on", "on"]);
    const setup = await createPostgresTransitionStore(shared);
    const armed = await setup.commit({ id: "invoice", epoch: 1, version: 0, create: true,
      state: new Uint8Array([1]), alarmAtMs: 123 });
    const expected = [{ id: armed.id, atMs: armed.alarmAtMs, token: armed.version }];
    async function measure(fresh: boolean, attach: boolean) {
      let calls = 0;
      const start = performance.now();
      const conn = fresh ? await connect() : shared;
      try {
        const store = await createPostgresTransitionStore({
          query(sql, values) { calls++; return conn.query(sql, values); },
        }, attach ? { initializeSchema: false } : undefined);
        const alarms = await store.due(123);
        const ms = performance.now() - start;
        assert.deepEqual(alarms, expected);
        assert.equal(calls, attach ? 1 : 5);
        return ms;
      } finally {
        if (fresh) await conn.end();
      }
    }
    const rows = [];
    for (const fresh of [false, true]) {
      const samples: number[][] = [[], []];
      for (let i = -warmups; i < pairs; i++) {
        for (const mode of i % 2 ? [1, 0] : [0, 1]) {
          const elapsed = await measure(fresh, mode === 1);
          if (i >= 0) samples[mode].push(elapsed);
        }
      }
      const row = { connection: fresh ? "new" : "reused", setup: summary(samples[0], 5), attach: summary(samples[1], 1) };
      rows.push(row);
      console.log(row.connection, "p50/p95 ms", row.setup.p50Ms, row.setup.p95Ms, "->", row.attach.p50Ms, row.attach.p95Ms);
    }
    const persisted = await setup.read(armed.id);
    assert.ok(persisted?.state);
    assert.deepEqual({ ...persisted, state: new Uint8Array(persisted.state) }, armed);
    return { date: new Date().toISOString(), node: process.version, ...premierProvenance(), db, image, pgVersion,
      workload: "PostgreSQL store creation through first due scan on a preinitialized schema. Connection close excluded.",
      warmups, pairs, smoke, verified: true, rows };
  } finally { await shared.end(); }
});
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/pg-attach" + (smoke ? "-smoke" : "") + ".json", JSON.stringify(report, null, 2) + "\n");
