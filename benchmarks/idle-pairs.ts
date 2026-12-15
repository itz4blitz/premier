// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/idle-pairs.ts [--smoke] [--reverse] > report.json
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import type { CellStorageAdapter } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource, harnessImport } from "../tests/e2e/compiler/harness.ts";
import { summary } from "./dispatch-metrics.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";
import { source } from "./host-workflow.ts";

const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const repo = resolve(import.meta.dirname, "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 4e6 });
const entry = "packages/runtime/src/index.ts", url = pathToFileURL(join(repo, entry)).href;
const baselineRevision = git("rev-parse", "0c28491").trim();
const sources = {
  baseline: git("cat-file", "blob", baselineRevision + ":" + entry),
  candidate: readFileSync(join(repo, entry), "utf8"),
};
type Arm = keyof typeof sources;

// Only index.ts differs. Both timed constructors pass through the same loader,
// separate from the default runtime used to allocate the test storage.
async function load(arm: Arm) {
  const target = url + "?" + arm;
  let loaded = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      return r.url === url ? { ...r, url: target } : r;
    },
    load(path, context, next) {
      if (path !== target) return next(path, context);
      loaded = true;
      return { shortCircuit: true, format: "module-typescript", source: sources[arm] };
    },
  });
  const build = await import("../packages/runtime/src/index.ts").finally(() => hooks.deregister());
  assert.ok(loaded);
  return build.PremierCellRuntime;
}
const builds = { baseline: await load("baseline"), candidate: await load("candidate") };
assert.notEqual(builds.baseline, builds.candidate);

const chain = await compileSource(source);
assert.ok(chain.mod?.Chain.terminalSteps && chain.mod.Chain.dispatchSteps, JSON.stringify(chain.envelope.diagnostics));
const workflow = { ...chain.mod.Chain, terminalSteps: undefined };
const sibling = await compileSource(`
  import { premier } from "${harnessImport("packages/core/src/index.ts")}";
  export const Peer = premier.durable({ name: "host-peer" }, async (ctx, input: { timed: boolean }) => {
    if (input.timed) await ctx.sleep("rest", "1m");
    else await ctx.waitEvent("park", "go");
    return "awake";
  });
`);
assert.ok(sibling.mod?.Peer, JSON.stringify(sibling.envelope.diagnostics));
const other = sibling.mod.Peer;
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const provenance = {
  ...premierProvenance(), baselineRevision, baselineRuntimeSha256: hash(sources.baseline),
  candidateRuntimeSha256: hash(sources.candidate), scriptSha256: hash(readFileSync(import.meta.filename)),
  compilerSha256: hash(readFileSync(resolveCompilerBinary())), moduleSha256: hash(readFileSync(chain.outPath)),
  peerModuleSha256: hash(readFileSync(sibling.outPath)), bundleHash: workflow.bundleHash, replayPlanHash: workflow.replayPlanHash,
};
const clock = { now: () => 4_100_000_000_000 };
const id = "job", input = { steps: 1 }, payload = { bonus: 42 }, expected = { steps: 1, total: 42 };
const caches = ["reused", "cleared", "reopen"] as const;
const peers = ["none", "untimed", "timed"] as const;
type Cache = typeof caches[number];
type Peer = typeof peers[number];

function verify(s: CellStorageAdapter, peer: Peer, deadline: number | null) {
  const read = (bytes: unknown) => decode(bytes as Uint8Array, "STORAGE_LOCAL");
  const receipts = s.all("SELECT execution_id, status, idempotency_key, runs, attempts, result_cde FROM _premier_steps ORDER BY rowid");
  const keys = receipts.map(r => r.idempotency_key);
  assert.ok(keys.every(k => typeof k === "string" && k.length > 0));
  assert.equal(new Set(keys).size, 2);
  assert.ok(receipts.every(r => r.execution_id === id && r.status === "COMPLETED" && r.runs === 1 && r.attempts === 1));
  assert.deepEqual(receipts.map(r => read(r.result_cde)), [{ index: 0, tag: "step-0", checksum: 0 }, expected]);
  const events = s.all("SELECT execution_id, event_key, consumed, payload_cde FROM _premier_events");
  assert.deepEqual(events.map(e => [e.execution_id, e.event_key, e.consumed, read(e.payload_cde)]), [[id, "go", 1, payload]]);
  const row = s.get("SELECT status, result_cde, wake_count, bill_turns_delta, total_steps, bill_steps_delta FROM _premier_executions WHERE execution_id=?", [id])!;
  assert.deepEqual([row.status, read(row.result_cde), row.wake_count, row.bill_turns_delta, row.total_steps, row.bill_steps_delta],
    ["COMPLETED", expected, 2, 2, 3, 3]);
  const roots = s.all(`SELECT e.execution_id, e.status, f.status AS fiber, f.wait_kind, f.wake_at_ms
    FROM _premier_executions e JOIN _premier_fibers f USING(execution_id) WHERE f.fiber_id='root' ORDER BY e.execution_id`);
  assert.deepEqual(roots.map(r => [r.execution_id, r.status, r.fiber, r.wait_kind, r.wake_at_ms]), [
    [id, "COMPLETED", "COMPLETED", null, null],
    ...peer === "none" ? [] : [["peer", "RUNNING", "WAITING", peer === "timed" ? "Sleep" : "WaitEvent", deadline]],
  ]);
  return keys;
}

function verifyFile(s: CellStorageAdapter) {
  assert.equal(s.get("PRAGMA synchronous")?.synchronous, 2);
  assert.equal(s.get("PRAGMA journal_mode")?.journal_mode, "wal");
}

const dir = mkdtempSync(join(repo, "target", "idle-pairs-"));
let serial = 0;
async function trial(arm: Arm, cache: Cache, peer: Peer) {
  const path = join(dir, ++serial + ".sqlite");
  const memory = cache === "reopen" ? undefined : await createTestRuntime({ clockStartMs: clock.now() });
  let file = memory ? undefined : openNodeSqliteStorage(path);
  let storage = file ?? memory!.runtime.storage;
  const deadline = peer === "timed" ? clock.now() + 60_000 : null;
  const boot = () => {
    const cell = new builds[arm]({ storage, clock });
    cell.register(workflow);
    if (peer !== "none") cell.register(other);
    cell.syncAlarm();
    return cell;
  };
  try {
    const first = boot();
    if (peer !== "none") {
      first.startExecution("peer", other, { timed: peer === "timed" });
      const parked = await first.driveTurn("peer");
      assert.equal(parked?.waitKind, peer === "timed" ? "Sleep" : "WaitEvent");
      assert.equal(parked?.wakeAtMs, deadline);
    }
    const start = performance.now();
    first.startExecution(id, workflow, input);
    const wait = await first.driveTurn(id);
    const parkMs = performance.now() - start;
    assert.ok(wait && wait.waitKind === "WaitEvent" && wait.wakeAtMs === null);
    assert.equal(workflow.dispatchSteps?.[wait.pc]?.label, "final");
    assert.ok(workflow.ordinaryTailV1?.(workflow.step, wait.pc));
    assert.equal(storage.readAlarmSync!(), deadline);
    file?.close();
    if (cache === "cleared") storage.exec("SELECT 1");

    const wake = performance.now();
    if (file) storage = file = openNodeSqliteStorage(path);
    const { woke, state } = await boot().dispatchAndDrive(id, "go", payload);
    const resumeMs = performance.now() - wake;
    assert.ok(woke && state?.status === "COMPLETED");
    assert.deepEqual(state.result, expected);
    assert.equal(storage.readAlarmSync!(), deadline);
    if (file) {
      verifyFile(file);
      file.close();
      storage = file = openNodeSqliteStorage(path);
      verifyFile(file);
      // Read the persisted alarm before another syncAlarm could repair it.
      assert.equal(file.getAlarm(), deadline);
    }
    return { parkMs, resumeMs, pc: wait.pc, keys: verify(storage, peer, deadline) };
  } finally { file?.close(); memory?.close(); }
}

type Sample = Awaited<ReturnType<typeof trial>>;
const summarize = (data: Sample[]) => ({
  park: summary(data.map(t => t.parkMs)), resume: summary(data.map(t => t.resumeMs)),
  active: summary(data.map(t => t.parkMs + t.resumeMs)),
});
const rows = [];
try {
  for (const cache of caches) for (const peer of peers) {
    const trials = smoke ? 2 : cache === "reopen" ? 48 : 128;
    const warmups = smoke ? 0 : cache === "reopen" ? 8 : 16;
    const data: Record<Arm, Sample[]> = { baseline: [], candidate: [] };
    for (let i = -warmups; i < trials; i++) {
      const order: Arm[] = (i + Number(reverse)) % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
      const first = await trial(order[0], cache, peer);
      const second = await trial(order[1], cache, peer);
      assert.equal(first.pc, second.pc);
      assert.deepEqual(first.keys, second.keys);
      if (i >= 0) {
        data[order[0]].push(first);
        data[order[1]].push(second);
      }
    }
    rows.push({ cache, peer, trials, warmups, waitPc: data.baseline[0].pc,
      baseline: summarize(data.baseline), candidate: summarize(data.candidate) });
  }
  console.log(JSON.stringify({
    date: new Date().toISOString(), ...provenance, node: process.version, sqlite: process.versions.sqlite,
    platform: process.platform, arch: process.arch, smoke, reverse, firstMeasured: reverse ? "candidate" : "baseline",
    timing: "Resume includes WAL FULL reopen when applicable, new runtime, registration, syncAlarm and dispatchAndDrive. Active adds target start through park. Peer setup, cache clearing, verification and second reopen are outside timing.",
    comparison: "Only runtime/src/index.ts varies. Both arms run the same compiled host Chain with terminalSteps disabled and one prior step.",
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
