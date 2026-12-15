// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/start-comparison.ts [--eager | --retry] [--reverse] [--smoke]
// Compare direct starts on fresh, initialized cells. No events or evictions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierCellRuntime, type CellStorageAdapter } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime, type TestRuntime } from "../packages/testing/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";
import { loadDispatchBaseline } from "./dispatch-baseline.ts";
import { observe, summary } from "./dispatch-metrics.ts";

const current = { PremierCellRuntime, createTestRuntime, openNodeSqliteStorage };
const eager = process.argv.includes("--eager");
const retry = process.argv.includes("--retry");
assert.ok(!retry || !eager, "Choose one start comparison");
const sameBuild = eager || retry;
// Test split and coalesced starts on the same build and exact generated module.
// Keep the original historical revision comparison available separately.
const baseline = sameBuild ? undefined : await loadDispatchBaseline("6857870");
if (baseline) {
  assert.notEqual(baseline.PremierCellRuntime, current.PremierCellRuntime);
  assert.notEqual(baseline.createTestRuntime, current.createTestRuntime);
  assert.notEqual(baseline.openNodeSqliteStorage, current.openNodeSqliteStorage);
}
const builds = { current, baseline: baseline ?? current };
const smoke = process.argv.includes("--smoke");
const reverse = process.argv.includes("--reverse");
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const compilerSha256 = sha256(resolveCompilerBinary());
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (sameBuild && !smoke) assert.equal(git("diff", "--name-only", "HEAD", "--", "packages", "crates"), "");
const provenance = baseline?.provenance ?? {
  baseline: retry ? "retry-no-hints" : "split-start", current: git("rev-parse", "HEAD"),
  runtimeSha256: sha256(join(import.meta.dirname, "../packages/runtime/src/index.ts")),
};
const clock = { now: () => 4_100_000_000_000 };
const id = "start", input = { n: 40 };
const modes = ["memory", "node-file"] as const;
type Mode = typeof modes[number];

async function compile(steps: number) {
  const lines = Array.from({ length: steps }, (_, i) => {
    const run = `s => effect(${i ? "r" + (i - 1) : "input.n"}, s.idempotencyKey)`;
    const step = retry ? `{ run: ${run}, retry: { maxAttempts: 3, backoffMs: 20 } }` : run;
    return `const r${i} = await ctx.step("effect-${i}", ${step});`;
  });
  const { mod, envelope, outPath } = await compileSource(`
    import { premier } from "${harnessImport("packages/core/src/index.ts")}";
    export const calls: string[] = [];
    function effect(n: number, key: string) {
      calls.push(key);
      return n + 1;
    }
    export const Chain = premier.durable({ name: "start-${steps}" }, async (ctx, input) => {
      ${lines.join("\n")}
      return r${steps - 1};
    });
  `);
  assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
  const workflow = mod.Chain;
  assert.equal(Object.keys(workflow.dispatchSteps ?? {}).length, steps - 1, "Expected a hint for each dependent step");
  assert.equal(workflow.terminalSteps, undefined);
  if (retry) assert.equal(workflow.ordinaryTailV1, undefined);
  if (sameBuild) {
    assert.equal(workflow.firstStep?.label, "effect-0");
    assert.equal(workflow.firstStep.pc, 1);
    assert.ok(workflow.firstStep.isOriginalStep?.(workflow.step));
  }
  const calls = mod.calls as unknown;
  assert.ok(Array.isArray(calls));
  return { steps, workflow, calls: calls as string[], moduleSha256: sha256(outPath) };
}
type Fixture = Awaited<ReturnType<typeof compile>>;

function verify(storage: CellStorageAdapter, { calls, steps }: Fixture) {
  assert.equal(calls.length, steps);
  assert.equal(new Set(calls).size, steps);
  assert.ok(calls.every(key => typeof key === "string" && key.length > 0));
  const receipts = storage.all("SELECT idempotency_key, status, runs, attempts, result_cde FROM _premier_steps ORDER BY rowid");
  assert.deepEqual(receipts.map(r => r.idempotency_key), calls);
  assert.ok(receipts.every(r => r.status === "COMPLETED" && r.runs === 1 && r.attempts === 1));
  assert.deepEqual(receipts.map(r => decode(r.result_cde as Uint8Array, "STORAGE_LOCAL")),
    Array.from({ length: steps }, (_, i) => input.n + i + 1));
  assert.equal(storage.get("SELECT 1 FROM _premier_events"), undefined);
  const row = storage.get("SELECT status, total_steps, bill_steps_delta, wake_count, bill_turns_delta, result_cde FROM _premier_executions")!;
  assert.deepEqual([row.status, row.total_steps, row.bill_steps_delta, row.wake_count, row.bill_turns_delta],
    ["COMPLETED", steps, steps, 1, 1]);
  assert.equal(decode(row.result_cde as Uint8Array, "STORAGE_LOCAL"), input.n + steps);
  assert.equal(storage.get("SELECT status FROM _premier_fibers WHERE fiber_id='root'")?.status, "COMPLETED");
}

// The harness stores its alarm in a JS slot. A changed slot outside a
// transaction is an independent operation, never a SQLite write commit.
function diagnostic(storage: CellStorageAdapter, memory?: TestRuntime) {
  const counts = observe(storage);
  let separateMemoryAlarms = 0;
  if (memory) {
    const s = memory.storage;
    const set = s.setAlarm.bind(s), clear = s.deleteAlarm.bind(s);
    s.setAlarm = at => {
      if (!s.txDepth && s.alarmAtMs !== at) separateMemoryAlarms++;
      set(at);
    };
    s.deleteAlarm = () => {
      if (!s.txDepth && s.alarmAtMs !== null) separateMemoryAlarms++;
      clear();
    };
  }
  return () => ({ ...counts, separateMemoryAlarms, writeOperations: counts.writeCommits + separateMemoryAlarms });
}
type Counts = ReturnType<ReturnType<typeof diagnostic>>;

let serial = 0;
async function trial(fixture: Fixture, mode: Mode, build: typeof current, count: boolean, fused: boolean) {
  const { workflow, calls, steps } = fixture;
  calls.length = 0;
  const file = join(dir, `${++serial}.sqlite`);
  const memory = mode === "memory" ? await build.createTestRuntime({ clockStartMs: clock.now() }) : undefined;
  const disk = memory ? undefined : build.openNodeSqliteStorage(file);
  const storage = memory?.storage ?? disk!;
  let ms: number, counts: Counts | undefined;
  try {
    const runtime = memory?.runtime ?? new build.PremierCellRuntime({ storage, clock });
    runtime.register(workflow);
    runtime.syncAlarm();
    if (disk) {
      assert.equal(disk.get("PRAGMA journal_mode")?.journal_mode, "wal");
      assert.equal(disk.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(disk.getAlarm(), null);
    } else assert.equal(memory!.storage.alarmAtMs, null);
    const snapshot = count ? diagnostic(storage, memory) : undefined;
    const start = performance.now();
    if (!fused) runtime.startExecution(id, workflow, input);
    const completed = fused ? await runtime.startAndDrive(id, workflow, input) : await runtime.driveTurn(id);
    ms = performance.now() - start;
    counts = snapshot?.();
    assert.ok(completed && completed.status === "COMPLETED");
    assert.equal(completed.result, input.n + steps);
    if (memory) {
      verify(storage, fixture);
      assert.equal(memory.storage.alarmAtMs, null);
    }
  } finally { memory?.close(); disk?.close(); }
  if (disk) {
    const reopened = build.openNodeSqliteStorage(file);
    try {
      verify(reopened, fixture);
      assert.equal(reopened.getAlarm(), null);
    } finally { reopened.close(); }
  }
  return { ms, counts };
}

const dir = mkdtempSync(join(import.meta.dirname, "..", "target", "start-comparison-"));
const rows = [];
try {
  for (const steps of [1, 3, 8]) {
    const fixture = await compile(steps);
    const control = retry ? { ...fixture, workflow: {
      ...fixture.workflow, firstStep: undefined, dispatchSteps: undefined,
    } } : fixture;
    for (const mode of modes) {
      const trials = smoke ? 2 : mode === "memory" ? 160 : 64;
      const warmups = smoke ? 0 : mode === "memory" ? 16 : 8;
      const samples = { current: [] as number[], baseline: [] as number[] };
      const counts: Partial<Record<keyof typeof builds, Counts>> = {};
      const variants = ["current", "baseline"] as const;
      const first = -warmups - 1;
      for (let i = first; i < trials; i++) {
        let keys: string[] | undefined;
        const order = Boolean(i % 2) !== reverse ? [...variants].reverse() : variants;
        for (const variant of order) {
          const arm = variant === "baseline" ? control : fixture;
          const result = await trial(arm, mode, builds[variant], i === first, retry || (eager && variant === "current"));
          if (keys) assert.deepEqual(fixture.calls, keys);
          else keys = [...fixture.calls];
          if (result.counts) {
            // Without a static claim the driver charges a retryable step
            // separately, then writes the intent, receipt and checkpoint.
            const expected = retry ? (variant === "baseline" ? 4 * steps + 2 : steps + 1)
              : eager ? steps + (variant === "baseline" ? 3 : 1) : (variant === "baseline" ? 2 : 1) * steps + 3;
            assert.equal(result.counts.writeOperations, expected,
              `${mode} ${variant}, ${steps} steps: ${JSON.stringify(result.counts)}`);
            counts[variant] = result.counts;
          }
          if (i >= 0) samples[variant].push(result.ms);
        }
      }
      rows.push({ steps, mode, trials, warmups, moduleSha256: fixture.moduleSha256, bundleHash: fixture.workflow.bundleHash,
        verifiedCallsAndUniqueKeysPerTrial: steps,
        current: { ...summary(samples.current), counts: counts.current },
        baseline: { ...summary(samples.baseline), counts: counts.baseline } });
    }
  }
  console.log(JSON.stringify({
    date: new Date().toISOString(), ...provenance, compilerSha256, smoke, reverse,
    node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
    timing: retry ? "Both call startAndDrive on the same module with literal retry options. Only baseline disables firstStep and dispatchSteps. First-attempt successes on initialized cells through completion, excluding reopen verification."
      : eager ? "Split startExecution plus driveTurn versus startAndDrive through completion on initialized cells. File setup and reopen verification excluded."
      : "Direct startExecution through driveTurn completion on fresh initialized cells. File setup, WAL FULL checks and reopen verification are outside timing.",
    firstMeasured: reverse ? "baseline" : "current",
    counts: "Separate diagnostic pair. Write operations include SQLite commits and independent memory alarm changes. Nested savepoints are excluded from commits.",
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
