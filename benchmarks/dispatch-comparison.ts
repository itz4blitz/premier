// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/dispatch-comparison.ts [--smoke] [--discarded] [--revisions] [--guarded [--reverse]]
// Compare identical compiled code with and without the static dispatch hints.
// --revisions uses the same hints on the baseline and current implementation.
// SQL and commit counts come from a separate untimed diagnostic pass.
import { loadDispatchBaseline } from "./dispatch-baseline.ts";
import { historyApprovalSource } from "./engines/history.ts";
import { bindings, bindProvider } from "./engines/process-provider.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";
import { observe, summary } from "./dispatch-metrics.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierCellRuntime, type CellStorageAdapter, type CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage, type NodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";

const current = { PremierCellRuntime, createTestRuntime };
const prior = process.argv.includes("--revisions") ? await loadDispatchBaseline() : undefined;
if (prior) {
  assert.notEqual(prior.createTestRuntime, createTestRuntime);
  assert.notEqual(prior.PremierCellRuntime, PremierCellRuntime);
}
const smoke = process.argv.includes("--smoke");
const discarded = process.argv.includes("--discarded");
const guarded = process.argv.includes("--guarded");
const reverse = process.argv.includes("--reverse");
assert.ok(!guarded || (!prior && !discarded));
assert.ok(!reverse || guarded);
const provenance = guarded ? premierProvenance() : undefined;
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const compilerSha256 = sha256(resolveCompilerBinary());
const id = "dispatch";
const clock = { now: () => 4_100_000_000_000 };
const amount = 40;
const approval = { amount, note: "" };
approval.note = "a".repeat(1024 - Buffer.byteLength(JSON.stringify(approval)));
const payload = guarded ? approval : { n: amount };
const event = guarded ? "approval" : "go";
const input = guarded ? 0 : {};
const modes = ["memory-reused", "memory-cleared", "node-reopen"] as const;
type Mode = typeof modes[number];

async function compile(steps: number) {
  if (guarded) {
    const { outPath } = await compileSource(historyApprovalSource + '\nimport { provider } from "./bindings.ts";\n', bindings);
    const calls: string[] = [];
    const { Approval } = await bindProvider(outPath, async (key, n, attempt) => {
      assert.equal(attempt, 1);
      calls.push(key);
      return n + 1;
    });
    assert.equal(Object.keys(Approval.guardedDispatchSteps ?? {}).length, 1);
    assert.equal(Approval.terminalSteps, undefined);
    assert.equal(Approval.dispatchSteps, undefined);
    return {
      steps, calls, moduleSha256: sha256(outPath), enabled: Approval as CompiledWorkflow,
      disabled: { ...Approval, guardedDispatchSteps: undefined } as CompiledWorkflow,
    };
  }
  const lines = Array.from({ length: steps }, (_, i) => {
    const bind = discarded && i + 1 < steps ? "" : `const r${i} = `;
    const argument = discarded ? `gate.n + ${i}` : i ? "r" + (i - 1) : "gate.n";
    return `${bind}await ctx.step("effect-${i}", s => effect(${argument}, s.idempotencyKey));`;
  });
  const { mod, envelope, outPath } = await compileSource(`
    import { premier } from "${harnessImport("packages/core/src/index.ts")}";
    export const calls: string[] = [];
    function effect(n: number, key: string) {
      calls.push(key);
      return n + 1;
    }
    export const Chain = premier.durable({ name: "dispatch-${steps}" }, async ctx => {
      const gate = await ctx.waitEvent<{ n: number }>("gate", "go");
      ${lines.join("\n")}
      return r${steps - 1};
    });
  `);
  assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
  assert.equal(Object.keys(mod.Chain.dispatchSteps ?? {}).length, steps, "compiler lacks dispatch hints");
  if (discarded) {
    const hints = Object.values(mod.Chain.dispatchSteps!);
    assert.equal(hints.filter(h => h.resultSlot === null).length, steps - 1);
    assert.equal(hints.filter(h => h.eventSlot === null).length, steps - 1);
  }
  assert.equal(mod.Chain.terminalSteps, undefined, "a provider callback cannot use a pure evaluator");
  const calls = mod.calls as unknown;
  assert.ok(Array.isArray(calls));
  return {
    steps, calls: calls as string[], moduleSha256: sha256(outPath),
    enabled: mod.Chain, disabled: { ...mod.Chain, dispatchSteps: undefined },
  };
}
type Fixture = Awaited<ReturnType<typeof compile>>;

function verify(storage: CellStorageAdapter, { calls, steps }: Fixture) {
  if (guarded) {
    const e = storage.get("SELECT total_steps, wake_count, bill_steps_delta, bill_turns_delta FROM _premier_executions")!;
    assert.deepEqual([e.total_steps, e.wake_count, e.bill_steps_delta, e.bill_turns_delta], [2, 2, 2, 2]);
    const row = storage.get("SELECT event_key, payload_cde FROM _premier_events")!;
    assert.equal(row.event_key, event);
    assert.deepEqual(decode(row.payload_cde as Uint8Array, "STORAGE_LOCAL"), payload);
  }
  assert.equal(calls.length, steps);
  assert.equal(new Set(calls).size, steps);
  assert.ok(calls.every(key => typeof key === "string" && key.length > 0));
  const receipts = storage.all("SELECT idempotency_key, status, runs, attempts, result_cde FROM _premier_steps ORDER BY rowid");
  assert.deepEqual(receipts.map(row => row.idempotency_key), calls);
  assert.ok(receipts.every(row => row.status === "COMPLETED" && row.runs === 1 && row.attempts === 1 && row.result_cde != null));
  assert.deepEqual(receipts.map(row => decode(row.result_cde as Uint8Array, "STORAGE_LOCAL")),
    Array.from({ length: steps }, (_, i) => amount + i + 1));
  assert.deepEqual(storage.all("SELECT consumed FROM _premier_events").map(row => row.consumed), [1]);
  assert.equal(storage.get("SELECT status FROM _premier_executions")?.status, "COMPLETED");
}

function boot(storage: NodeSqliteStorage, workflow: CompiledWorkflow, build: typeof current) {
  const runtime = new build.PremierCellRuntime({ storage, clock });
  runtime.register(workflow);
  runtime.syncAlarm();
  return runtime;
}

let serial = 0;
async function trial(dir: string, fixture: Fixture, workflow: CompiledWorkflow, mode: Mode, diagnostic: boolean, build: typeof current) {
  fixture.calls.length = 0;
  if (mode !== "node-reopen") {
    const rt = await build.createTestRuntime();
    try {
      const h = await rt.start(workflow, input, { executionId: id });
      assert.equal(h.status()?.waitKind, "WaitEvent");
      assert.equal(fixture.calls.length, 0);
      if (mode === "memory-cleared") rt.storage.exec("SELECT 1");
      const counts = diagnostic ? observe(rt.storage) : undefined;
      const start = performance.now();
      await rt.simulateEviction(h);
      const { woke, state } = await rt.runtime.dispatchAndDrive(id, event, payload);
      const ms = performance.now() - start;
      assert.ok(woke && state?.status === "COMPLETED");
      assert.equal(state.result, amount + fixture.steps);
      const snapshot = counts && { ...counts };
      verify(rt.storage, fixture);
      assert.equal(rt.storage.alarmAtMs, null);
      return { ms, counts: snapshot };
    } finally { rt.close(); }
  }

  const file = join(dir, `${++serial}.sqlite`);
  let storage = openNodeSqliteStorage(file);
  try {
    const rt = boot(storage, workflow, build);
    rt.startExecution(id, workflow, input);
    assert.equal((await rt.driveTurn(id))?.waitKind, "WaitEvent");
    assert.equal(fixture.calls.length, 0);
  } finally { storage.close(); }
  const start = performance.now();
  storage = openNodeSqliteStorage(file);
  let ms: number;
  let counts: ReturnType<typeof observe> | undefined;
  try {
    if (diagnostic) {
      assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
      assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
      counts = observe(storage);
    }
    const rt = boot(storage, workflow, build);
    const { woke, state } = await rt.dispatchAndDrive(id, event, payload);
    ms = performance.now() - start;
    assert.ok(woke && state?.status === "COMPLETED");
    assert.equal(state.result, amount + fixture.steps);
  } finally { storage.close(); }
  storage = openNodeSqliteStorage(file);
  try {
    verify(storage, fixture);
    assert.equal(storage.getAlarm(), null);
    assert.equal(boot(storage, workflow, build).getExecutionState(id)?.result, amount + fixture.steps);
  } finally { storage.close(); }
  return { ms, counts };
}

const dir = mkdtempSync(join(import.meta.dirname, "..", "target", "dispatch-"));
const rows = [];
try {
  for (const steps of guarded ? [1] : discarded ? [3, 8] : prior ? [1, 3, 8] : [1, 3]) {
    const fixture = await compile(steps);
    for (const mode of modes) {
      const warmups = smoke ? 0 : mode === "node-reopen" ? 8 : 16;
      const trials = smoke ? 2 : mode === "node-reopen" ? 48 : 160;
      const samples = { enabled: [] as number[], disabled: [] as number[] };
      // In revision mode these two slots become current and baseline below.
      const variants = ["enabled", "disabled"] as const;
      const counts: Partial<Record<typeof variants[number], ReturnType<typeof observe>>> = {};
      const first = -warmups - 1;
      for (let i = first; i < trials; i++) {
        let keys: string[] | undefined;
        for (const variant of (i + Number(reverse)) % 2 ? [...variants].reverse() : variants) {
          const build = prior && variant === "disabled" ? prior : current;
          const workflow = prior ? fixture.enabled : fixture[variant];
          const { ms, counts: stats } = await trial(dir, fixture, workflow, mode, i === first, build);
          if (keys) assert.deepEqual(fixture.calls, keys);
          else keys = [...fixture.calls];
          if (stats) counts[variant] = stats;
          if (i >= 0) samples[variant].push(Number(ms.toFixed(6)));
        }
      }
      if (guarded) {
        assert.equal(counts.enabled?.writeCommits, 2);
        assert.equal(counts.disabled?.writeCommits, 4);
      }
      if (discarded) assert.equal(counts.enabled?.writeCommits, steps + 1);
      const row = { mode, steps, moduleSha256: fixture.moduleSha256, warmups, trials, verifiedCallsAndUniqueKeysPerTrial: steps };
      const enabled = { ...summary(samples.enabled), counts: counts.enabled };
      const disabled = { ...summary(samples.disabled), counts: counts.disabled };
      if (prior) {
        assert.equal(enabled.counts!.writeCommits, steps + 1);
        assert.equal(disabled.counts!.writeCommits, steps + 1);
        assert.equal(disabled.counts!.sql - enabled.counts!.sql, steps - 1);
        rows.push({ ...row, current: enabled, baseline: disabled });
      } else rows.push({ ...row, enabled, disabled });
    }
  }
  console.log(JSON.stringify({
    ...(guarded && { date: new Date().toISOString(), ...provenance, reverse,
      workload: "One 1024-byte approval and one asynchronous increment. Same program with and without guarded dispatch." }),
    ...(discarded && { date: new Date().toISOString(), workload: "Keep the event live, discard all but the final provider result." }),
    ...(prior && { date: new Date().toISOString(), ...prior.provenance }),
    smoke, compilerSha256, node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
    timing: prior ? "Eviction or file reopen through dispatchAndDrive. Even pairs current first. Both use dispatch hints."
      : reverse ? "Eviction or file reopen through dispatchAndDrive. Even pairs disabled first. No observers in timed samples."
      : "Eviction or file reopen through dispatchAndDrive. Even pairs enabled first. No observers in timed samples.",
    counts: "Separate pass from adapter attachment through dispatch, excluding adapter open and internal savepoint SQL. Write commits include autocommitted row changes.",
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
