// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/direct-dispatch.ts [--smoke] [--reverse] > report.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierCellRuntime, type CellStorageAdapter, type CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";
import { summary } from "./dispatch-metrics.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";
import { bindings, bindProvider } from "./engines/process-provider.ts";
import { source } from "./host-workflow.ts";

const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const provenance = {
  ...premierProvenance(), compilerSha256: hash(resolveCompilerBinary()), scriptSha256: hash(import.meta.filename),
  runtimeSha256: hash(join(import.meta.dirname, "../packages/runtime/src/index.ts")),
  providerSha256: hash(join(import.meta.dirname, "engines/process-provider.ts")),
};
const clock = { now: () => 4_100_000_000_000 };
const id = "job";
const caches = ["reused", "cleared", "reopen"] as const;
type Cache = typeof caches[number];
type Arm = "baseline" | "candidate";

function variants(program: CompiledWorkflow) {
  assert.ok(program.ordinaryTailV1, "Rebuild the compiler with ordinaryTailV1 support");
  const candidate = { ...program, terminalSteps: undefined };
  const baseline = { ...candidate, ordinaryTailV1: undefined };
  return { baseline, candidate };
}

const chain = await compileSource(source);
assert.ok(chain.mod?.Chain.terminalSteps, JSON.stringify(chain.envelope.diagnostics));
const approval = await compileSource(`
  import { premier } from "${harnessImport("packages/core/src/index.ts")}";
  import { provider } from "./bindings.ts";
  export const Approval = premier.durable({ name: "direct-approval" }, async ctx => {
    const event = await ctx.waitEvent<{ amount: number; note: string }>("review", "approval");
    return await ctx.step("capture", s => provider(s.idempotencyKey, event.amount, s.attempt));
  });
`, bindings);
assert.ok(approval.mod?.Approval, JSON.stringify(approval.envelope.diagnostics));
assert.equal(approval.mod.Approval.terminalSteps, undefined);
const calls: { key: string; amount: number; attempt: number }[] = [];
await bindProvider(approval.outPath, async (key, amount, attempt) => {
  calls.push({ key, amount, attempt });
  return { captured: amount };
});
const payload = { amount: 42, note: "" };
payload.note = "a".repeat(1024 - Buffer.byteLength(JSON.stringify(payload)));
const fixtures = [
  { name: "chain", ...variants(chain.mod.Chain), moduleSha256: hash(chain.outPath),
    input: { steps: 1 }, event: "go", payload: { bonus: 42 }, label: "final",
    prior: [{ index: 0, tag: "step-0", checksum: 0 }], expected: { steps: 1, total: 42 } },
  { name: "provider", ...variants(approval.mod.Approval), moduleSha256: hash(approval.outPath),
    input: {}, event: "approval", payload, label: "capture", prior: [], expected: { captured: 42 } },
] as const;
type Fixture = typeof fixtures[number];

function verify(s: CellStorageAdapter, f: Fixture) {
  const read = (bytes: unknown) => decode(bytes as Uint8Array, "STORAGE_LOCAL");
  const receipts = s.all("SELECT status, idempotency_key, runs, attempts, result_cde FROM _premier_steps ORDER BY rowid");
  const keys = receipts.map(r => r.idempotency_key);
  assert.ok(keys.every(k => typeof k === "string" && k.length > 0));
  assert.equal(new Set(keys).size, f.prior.length + 1);
  assert.ok(receipts.every(r => r.status === "COMPLETED" && r.runs === 1 && r.attempts === 1));
  assert.deepEqual(receipts.map(r => read(r.result_cde)), [...f.prior, f.expected]);
  assert.deepEqual(calls, f.name === "provider" ? [{ key: keys[0], amount: 42, attempt: 1 }] : []);
  const events = s.all("SELECT event_key, consumed, payload_cde FROM _premier_events");
  assert.deepEqual(events.map(e => [e.event_key, e.consumed, read(e.payload_cde)]), [[f.event, 1, f.payload]]);
  const row = s.get("SELECT status, result_cde, wake_count, bill_turns_delta, total_steps, bill_steps_delta FROM _premier_executions")!;
  assert.deepEqual([row.status, read(row.result_cde), row.wake_count, row.bill_turns_delta, row.total_steps, row.bill_steps_delta],
    ["COMPLETED", f.expected, 2, 2, f.prior.length + 2, f.prior.length + 2]);
  assert.equal(s.get("SELECT status FROM _premier_fibers WHERE fiber_id='root'")?.status, "COMPLETED");
  return keys;
}

const dir = mkdtempSync(join(import.meta.dirname, "../target", "direct-dispatch-"));
let serial = 0;
async function trial(f: Fixture, cache: Cache, arm: Arm) {
  const workflow = f[arm];
  const path = join(dir, ++serial + ".sqlite");
  const rt = cache === "reopen" ? undefined : await createTestRuntime({ clockStartMs: clock.now() });
  let s = rt?.storage ?? openNodeSqliteStorage(path);
  const boot = () => {
    const engine = new PremierCellRuntime({ storage: s, clock });
    engine.register(workflow);
    engine.syncAlarm();
    return engine;
  };
  try {
    calls.length = 0;
    const engine = rt?.runtime ?? boot();
    const start = performance.now();
    engine.startExecution(id, workflow, f.input);
    const wait = await engine.driveTurn(id);
    const parkMs = performance.now() - start;
    assert.ok(wait && wait.waitKind === "WaitEvent");
    assert.equal(calls.length, 0);
    assert.equal(workflow.dispatchSteps?.[wait.pc]?.label, f.label);
    assert.equal(workflow.ordinaryTailV1?.(workflow.step, wait.pc), arm === "candidate" ? true : undefined);
    if (!rt) s.close();
    else if (cache === "cleared") s.exec("SELECT 1");

    const wake = performance.now();
    if (rt) await rt.simulateEviction();
    else s = openNodeSqliteStorage(path);
    const { woke, state } = await (rt?.runtime ?? boot()).dispatchAndDrive(id, f.event, f.payload);
    const resumeMs = performance.now() - wake;
    assert.ok(woke && state?.status === "COMPLETED");
    assert.deepEqual(state.result, f.expected);
    if (rt) assert.equal(rt.storage.alarmAtMs, null);
    else {
      assert.equal(s.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(s.get("PRAGMA journal_mode")?.journal_mode, "wal");
      s.close();
      s = openNodeSqliteStorage(path);
      assert.equal(s.getAlarm(), null);
      assert.equal(s.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(s.get("PRAGMA journal_mode")?.journal_mode, "wal");
    }
    return { parkMs, resumeMs, pc: wait.pc, keys: verify(s, f) };
  } finally { if (rt) rt.close(); else s.close(); }
}

type Sample = Awaited<ReturnType<typeof trial>>;
const summarize = (data: Sample[]) => ({
  park: summary(data.map(t => t.parkMs)), resume: summary(data.map(t => t.resumeMs)),
  active: summary(data.map(t => t.parkMs + t.resumeMs)),
});
const rows = [];
try {
  for (const cache of caches) for (const f of fixtures) {
    const trials = smoke ? 2 : cache === "reopen" ? 48 : 160;
    const warmups = smoke ? 0 : cache === "reopen" ? 8 : 16;
    const data: Record<Arm, Sample[]> = { baseline: [], candidate: [] };
    for (let i = -warmups; i < trials; i++) {
      const order: Arm[] = (i + Number(reverse)) % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
      const first = await trial(f, cache, order[0]);
      const second = await trial(f, cache, order[1]);
      assert.equal(first.pc, second.pc);
      assert.deepEqual(first.keys, second.keys);
      if (i >= 0) {
        data[order[0]].push(first);
        data[order[1]].push(second);
      }
    }
    rows.push({ cache, fixture: f.name, trials, warmups, waitPc: data.baseline[0].pc,
      moduleSha256: f.moduleSha256, bundleHash: f.candidate.bundleHash, payloadBytes: Buffer.byteLength(JSON.stringify(f.payload)),
      baseline: summarize(data.baseline), candidate: summarize(data.candidate) });
  }
  console.log(JSON.stringify({
    date: new Date().toISOString(), ...provenance, node: process.version, sqlite: process.versions.sqlite,
    platform: process.platform, arch: process.arch, smoke, reverse, firstMeasured: reverse ? "candidate" : "baseline",
    timing: "Resume covers eviction or WAL FULL file reopen through dispatchAndDrive. Active adds startExecution through the wait. Verification and the second reopen are outside timing.",
    comparison: "Both arms disable terminalSteps on the same compiled module. Only the candidate keeps ordinaryTailV1.",
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
