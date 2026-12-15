// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { readPendingIntent, replayWithIntent } from "../../../benchmarks/intent-replay.ts";

test("two-commit replay diagnostic recovers the admitted event and key on a fresh connection", async t => {
  const folder = mkdtempSync(join(tmpdir(), "premier-intent-"));
  const file = join(folder, "worker.sqlite");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const prior: number[] = [], keys: string[] = [];
  const interrupted = new Error("interrupt");
  let key: string | undefined;
  type Context = {
    step(name: string, run: (s: { idempotencyKey: string }) => number): Promise<number>;
    waitEvent(label: string, name: string): Promise<{ bonus: number }>;
  };
  async function invoke(stage: "park" | "intent" | "provider" | "recover" | "verify") {
    const db = openNodeSqliteStorage(file);
    try {
      if (stage === "provider" || stage === "recover") {
        assert.deepEqual(readPendingIntent(db), { key, dueAtMs: 4_100_000_030_000 });
      }
      if (stage === "verify") assert.equal(readPendingIntent(db), null);
      const phase = stage === "park" || stage === "verify" ? stage : "resume";
      const req = new Request("http://bench.local/", {
        method: "POST", body: JSON.stringify({ phase, input: { steps: 1 } }),
      });
      const res = await replayWithIntent(db, {
        async handler(ctx, input) {
          const c = ctx as Context;
          const value = await c.step("work", () => { prior.push(1); return 25; });
          const event = await c.waitEvent("resume", "go");
          const total = await c.step("final", s => {
            assert.equal(db.inTransaction, false);
            assert.equal(readPendingIntent(db)?.key, s.idempotencyKey);
            keys.push(s.idempotencyKey);
            if (stage === "provider") throw interrupted;
            return event.bonus + value;
          });
          return { steps: input.steps, total };
        },
      }, req, k => {
        assert.equal(stage, "intent");
        assert.equal(db.inTransaction, false);
        key = k;
        throw interrupted;
      });
      return await res.json();
    } finally { db.close(); }
  }
  assert.deepEqual(await invoke("park"), { receipts: 1, events: 0, status: "RUNNING" });
  await assert.rejects(invoke("intent"), e => e === interrupted);
  assert.ok(key);
  assert.equal(keys.length, 0);
  await assert.rejects(invoke("provider"), e => e === interrupted);
  const result = { steps: 1, total: 42 };
  assert.deepEqual(await invoke("recover"), result);
  assert.deepEqual(await invoke("verify"), { receipts: 2, events: 1, status: "COMPLETED", result });
  assert.deepEqual(prior, [1]);
  assert.deepEqual(keys, [key, key]);
});
