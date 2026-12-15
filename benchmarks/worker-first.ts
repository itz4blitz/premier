// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/worker-first.ts [--reverse] [--smoke]
// One compiled retryable step. Only the entry certificate differs across arms.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../packages/runtime/src/transition-driver.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";
import { summary } from "./dispatch-metrics.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";

const reverse = process.argv.includes("--reverse");
const smoke = process.argv.includes("--smoke");
const { mod, outPath, envelope } = await compileSource(`
  import { premier } from "${harnessImport("packages/core/src/index.ts")}";
  export const calls: string[] = [];
  function send(key: string, input: { amount: number; bytes?: Uint8Array }) {
    calls.push(key);
    return input.amount + (input.bytes ? input.bytes[input.bytes.length - 1] : 1);
  }
  export const Job = premier.durable({ name: "upload" }, async (ctx, input) => {
    return await ctx.step("send", {
      retry: { maxAttempts: 2, backoffMs: 10 },
      run: s => send(s.idempotencyKey, input)
    });
  });
`);
assert.ok(mod?.Job, JSON.stringify(envelope.diagnostics));
const { Job } = mod;
assert.ok(Job.firstStep && Job.isOriginalStep?.(Job.step));
const calls = mod.calls as unknown as string[];
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const environment = {
  ...premierProvenance(), node: process.version, platform: process.platform, arch: process.arch,
  sqlite: process.versions.sqlite, compilerSha256: sha(resolveCompilerBinary()), moduleSha256: sha(outPath),
  scriptSha256: sha(import.meta.filename), timing: "Warm worker start to completed result, including both writes and local callback. Verification and file open excluded.",
};

const dir = mkdtempSync(join(import.meta.dirname, "../target/worker-first-"));
const rows = [];
try {
  for (const file of [false, true]) for (const size of [0, 65536, 262144]) {
    const pairs = smoke ? 3 : file ? 64 : 192;
    const warmups = smoke ? 1 : file ? 8 : 24;
    const filename = join(dir, size + ".sqlite");
    const disk = file ? openNodeSqliteStorage(filename) : undefined;
    const memory = file ? undefined : await createTestRuntime();
    const storage = disk ?? memory!.storage;
    const store = createSqliteTransitionStore(storage);
    const workers = [{ ...Job, firstStep: undefined }, Job].map(workflow =>
      createTransitionWorker({ store, workflows: [workflow], now: () => 4_100_000_000_000 }));
    const data: number[][] = [[], []];
    const receipts = new Map<string, string>();
    const input = size ? { amount: 41, bytes: new Uint8Array(size).fill(1) } : { amount: 41 };
    try {
      for (let i = -warmups; i < pairs; ++i) {
        for (const arm of ((i + Number(reverse)) % 2 ? [1, 0] : [0, 1])) {
          calls.length = 0;
          const id = "run-" + i + "-" + arm;
          const start = performance.now();
          const state = await workers[arm].start(id, Job.name, input);
          const elapsed = performance.now() - start;
          assert.deepEqual([state.phase, state.count, state.version, state.alarmAtMs, state.result],
            ["completed", 1, 2, null, 42]);
          assert.equal(calls.length, 1);
          assert.ok(calls[0]?.endsWith(":1"));
          receipts.set(id, calls[0]);
          if (i >= 0) data[arm].push(elapsed);
        }
      }
      assert.equal(new Set(receipts.values()).size, receipts.size);
    } finally {
      disk?.close();
    }
    const reopened = file ? openNodeSqliteStorage(filename) : undefined;
    try {
      const db = reopened ?? storage;
      const check = reopened ? createSqliteTransitionStore(reopened) : store;
      const reader = createTransitionWorker({ store: check, workflows: [Job] });
      assert.deepEqual(await check.due(Number.MAX_SAFE_INTEGER), []);
      assert.equal(db.get("SELECT count(*) n FROM _premier_transition_steps")!.n, receipts.size);
      for (const [id, key] of receipts) {
        assert.equal((await reader.inspect(id))?.result, 42);
        assert.equal(decode((await check.step(id, key))!.result!, "STORAGE_LOCAL"), 42);
      }
    } finally {
      reopened?.close();
      memory?.close();
    }
    rows.push({ file, size, warmups, pairs, prior: summary(data[0]), certified: summary(data[1]),
      faster: data[1].filter((v, i) => v < data[0][i]).length });
  }
  console.log(JSON.stringify({ environment, smoke, reverse, rows }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
