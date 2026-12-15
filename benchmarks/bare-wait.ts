// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/bare-wait.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { load } from "../tests/e2e/runtime/helpers.ts";

const pairs = 120, warmups = 24;
let called: string[] = [];
const { Send } = await load(`
  export const Send = premier.durable({ name: "notify" }, async (ctx, order) => {
    await ctx.waitEvent("gate", "go");
    return await ctx.step("send", async s => notify(s.idempotencyKey, order.id));
  });
`, {
  notify(key: string, id: string) { called.push(key); return id; },
});
assert.deepEqual(Object.values(Send.dispatchSteps ?? {}).map(step => step.eventSlot), [null]);
assert.ok(!Send.terminalSteps);
const workflows = { generic: { ...Send, dispatchSteps: undefined }, compiled: Send };

function stats(samplesMs: number[], calls: Set<number>) {
  assert.equal(samplesMs.length, pairs);
  assert.equal(calls.size, 1);
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * pairs) - 1];
  return { sqlCalls: [...calls][0], p50Ms: at(0.5), p95Ms: at(0.95), samplesMs };
}
const rows = [];
for (const cache of ["reused", "cleared"]) {
  const ms: Record<keyof typeof workflows, number[]> = { generic: [], compiled: [] };
  const sql = { generic: new Set<number>(), compiled: new Set<number>() };
  for (let i = -warmups; i < pairs; i++) {
    for (const lane of i % 2 ? ["generic", "compiled"] as const : ["compiled", "generic"] as const) {
      const rt = await createTestRuntime();
      try {
        called = [];
        const h = await rt.start(workflows[lane], { id: "order" }, { executionId: "one" });
        assert.equal(h.status()?.waitKind, "WaitEvent");
        if (cache === "cleared") rt.storage.exec("SELECT 1");
        const before = rt.storage.sqlLog.length;
        const start = performance.now();
        await rt.simulateEviction(h);
        await rt.deliverEvent(h, "go", { id: "approval" });
        const elapsed = performance.now() - start;
        const n = rt.storage.sqlLog.length - before;
        assert.equal(await h.result(), "order");
        const steps = rt.storage.all("SELECT status, idempotency_key, attempts FROM _premier_steps");
        assert.equal(steps.length, 1);
        assert.equal(steps[0].status, "COMPLETED");
        assert.equal(steps[0].attempts, 1);
        assert.deepEqual(called, [steps[0].idempotency_key]);
        assert.deepEqual(rt.storage.all("SELECT consumed FROM _premier_events").map(row => row.consumed), [1]);
        assert.equal(rt.storage.alarmAtMs, null);
        if (i >= 0) {
          ms[lane].push(Number(elapsed.toFixed(6)));
          sql[lane].add(n);
        }
      } finally { rt.close(); }
    }
  }
  rows.push({ cache, generic: stats(ms.generic, sql.generic), compiled: stats(ms.compiled, sql.compiled) });
}
const report = {
  date: new Date().toISOString(), node: process.version, bundleHash: Send.bundleHash,
  compilerSha256: createHash("sha256").update(readFileSync(resolveCompilerBinary())).digest("hex"),
  workload: "In-memory SQLite. Simulated eviction through delivery for a wait that ignores its payload, followed by one effect.",
  warmups, pairs, rows,
};
mkdirSync("target/benchmarks", { recursive: true });
writeFileSync("target/benchmarks/bare-wait.json", JSON.stringify(report, null, 2) + "\n");
for (const { cache, compiled, generic } of rows) console.log(cache, "SQL / median / p95 ms", {
  generic: [generic.sqlCalls, generic.p50Ms, generic.p95Ms],
  compiled: [compiled.sqlCalls, compiled.p50Ms, compiled.p95Ms],
});
