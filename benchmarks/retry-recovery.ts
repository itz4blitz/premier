// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/retry-recovery.ts [--smoke]
// Alternate the previous and current compact workers on the same compiled plan.
// Check both directions of compatibility on every retry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";

const base = "ab5664f";
const smoke = process.argv.includes("--smoke");
const pairs = smoke ? 2 : 400, warmups = smoke ? 1 : 50;
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const root = resolve(import.meta.dirname, "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
const sources = new Map(["cde/src/index", "runtime/src/transition-driver", "runtime/src/transition-record",
  "runtime/src/transition", "runtime/src/transition-validation", "runtime/src/transition-sqlite-write",
  "runtime/src/dynamo-transitions"].map(name => {
  const path = "packages/" + name + ".ts";
  return [new URL("../" + path, import.meta.url).href, git("cat-file", "blob", base + ":" + path)];
}));
async function load() {
  const driver = await import("../packages/runtime/src/transition-driver.ts");
  const cde = await import("../packages/cde/src/index.ts");
  return { ...driver, ...cde };
}
const current = await load();
const loaded = new Set<string>();
const hook = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (sources.has(resolved.url)) resolved.url += "?before";
    return resolved;
  },
  load(url, context, next) {
    if (!url.endsWith("?before")) return next(url, context);
    const key = url.split("?")[0];
    const source = sources.get(key);
    assert.ok(source);
    loaded.add(key);
    return { shortCircuit: true, format: "module-typescript", source };
  },
});
const prior = await load().finally(() => hook.deregister());
assert.equal(loaded.size, sources.size);
assert.notEqual(prior.decode, current.decode);
assert.notEqual(prior.createTransitionWorker, current.createTransitionWorker);

const { mod, envelope, outPath } = await compileSource(`
  import { premier } from "${harnessImport("packages/core/src/index.ts")}";
  export const calls: { key: string; attempt: number }[] = [];
  async function pay(key: string, attempt: number, amount: number) {
    calls.push({ key, attempt });
    if (attempt === 1) throw Error("unavailable");
    return { paid: true, amount, error: null };
  }
  export const Retry = premier.durable({ name: "payment" }, async (ctx, input: { amount: number }) => {
    return await ctx.step("pay", {
      run: s => pay(s.idempotencyKey, s.attempt, input.amount),
      retry: { maxAttempts: 2, backoffMs: 10 },
    });
  });
`);
assert.ok(mod?.Retry, JSON.stringify(envelope.diagnostics));
const workflow = mod.Retry;
const calls = mod.calls as unknown as { key: string; attempt: number }[];
const options = { workflows: [workflow], now: () => 100 };
const rt = await createTestRuntime();
const previousStore = prior.createSqliteTransitionStore(rt.storage);
const currentStore = current.createSqliteTransitionStore(rt.storage);
const rows = [];
const reps = 64;

function stats(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(samples.length * p) - 1];
  return { p50: at(.5), p95: at(.95), samples };
}

try {
  let serial = 0;
  for (const cache of ["reused", "cleared"]) {
    const lanes = { prior: { decode: [] as number[], retry: [] as number[] },
      current: { decode: [] as number[], retry: [] as number[] } };
    let size = 0;
    for (let pair = -warmups; pair < pairs; pair++) {
      const order = ["prior", "current"] as const;
      for (const lane of pair % 2 ? order.toReversed() : order) {
        const [writer, reader, store, readStore] = lane === "current"
          ? [prior, current, previousStore, currentStore] : [current, prior, currentStore, previousStore];
        const id = "retry-" + ++serial;
        calls.length = 0;
        const first = await writer.createTransitionWorker({ ...options, store }).start(id, workflow.name,
          { amount: 42, approved: true, external: false, note: null, optional: undefined });
        assert.equal(first.phase, "running");
        assert.equal(first.alarmAtMs, 110);
        assert.equal(first.count, 1);
        assert.equal(calls.length, 1);
        const key = calls[0].key;
        assert.equal((await readStore.step(id, key))?.result, null);
        const [alarm] = await readStore.due(110, 1);
        assert.deepEqual(alarm, { id, atMs: 110, token: first.version });
        const bytes = (await readStore.read(id))!.state!;
        assert.ok(bytes.length <= 512 && bytes[3] === 0);
        size ||= bytes.length;
        assert.equal(size, bytes.length);
        assert.deepEqual(writer.decode(bytes, "STORAGE_LOCAL"), reader.decode(bytes, "STORAGE_LOCAL"));
        if (cache === "cleared") rt.storage.exec("SELECT 1");
        const start = performance.now();
        const done = await reader.createTransitionWorker({ ...options, store: readStore, now: () => 110 }).alarm(alarm);
        const retry = (performance.now() - start) * 1000;
        const expected = { paid: true, amount: 42, error: null };
        assert.equal(done.phase, "completed");
        assert.equal(done.alarmAtMs, null);
        assert.equal(done.count, first.count);
        assert.deepEqual(done.result, expected);
        assert.deepEqual(calls, [{ key, attempt: 1 }, { key, attempt: 2 }]);
        assert.deepEqual(await writer.createTransitionWorker({ ...options, store }).inspect(id), done);
        assert.deepEqual(writer.decode((await store.step(id, key))!.result!, "STORAGE_LOCAL"), expected);
        assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);

        let decoded: unknown;
        const begin = performance.now();
        for (let i = 0; i < reps; i++) decoded = reader.decode(bytes, "STORAGE_LOCAL");
        const decode = (performance.now() - begin) * 1000 / reps;
        type PendingFrame = { $resSlot: string | null; s: { input: object } };
        const frame: PendingFrame = (decoded as { frame: PendingFrame }).frame;
        assert.equal(frame.$resSlot, null);
        assert.ok(Object.hasOwn(frame.s.input, "optional"));
        if (pair >= 0) {
          lanes[lane].decode.push(decode);
          lanes[lane].retry.push(retry);
        }
      }
    }
    const compare = (metric: "retry" | "decode") => {
      const a = lanes.prior[metric], b = lanes.current[metric];
      assert.equal(a.length, pairs);
      assert.equal(b.length, pairs);
      return { prior: stats(a), current: stats(b), pairedSavings: stats(a.map((v, i) => v - b[i])).p50 };
    };
    rows.push({ cache, size, retry: compare("retry"), decode: compare("decode") });
  }
} finally { rt.close(); }

const target = join(root, "target/benchmarks");
mkdirSync(target, { recursive: true });
const report = { date: new Date().toISOString(), base, revision: git("rev-parse", "--short", "HEAD"),
  node: process.version, sqlite: process.versions.sqlite, arch: process.arch, platform: process.platform,
  compilerSha256: sha(resolveCompilerBinary()), moduleSha256: sha(outPath), bundleHash: workflow.bundleHash,
  verified: true, smoke, pairs, warmups, reps, units: "microseconds",
  workload: "In-memory SQLite. Fresh preview worker on the other revision resumes each pending retry using the persisted key.",
  timing: "Retry includes worker construction, alarm delivery, successful callback and committed completion. Decode alone averages 64 reads after verification.",
  rows };
writeFileSync(join(target, "retry-recovery" + (smoke ? "-smoke" : "") + ".json"), JSON.stringify(report) + "\n");
for (const row of rows) {
  for (const metric of ["decode", "retry"] as const) {
    const { prior, current, pairedSavings } = row[metric];
    console.log(row.cache, metric, ...[prior.p50, prior.p95, current.p50, current.p95, pairedSavings].map(v => v.toFixed(2)));
  }
}
