// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/worker-pair.ts [--smoke] [--reverse] [--same-source] > report.json
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import type { TransitionStore } from "../packages/runtime/src/transition.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { compileSource } from "../tests/e2e/compiler/harness.ts";
import { summary } from "./dispatch-metrics.ts";
import { premierProvenance } from "./engines/premier-provenance.ts";
import { source } from "./host-workflow.ts";

const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const repo = resolve(import.meta.dirname, "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 4e6 });
const sameSource = process.argv.includes("--same-source");
const baselineRevision = git("rev-parse", sameSource ? "HEAD" : "67a0038").trim();
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const files = [
  "cde/src/index", "core/src/durable-op", "runtime/src/duration", "runtime/src/dynamo-transitions",
  "runtime/src/sql-changes", "runtime/src/transition", "runtime/src/transition-driver",
  "runtime/src/transition-record", "runtime/src/transition-sqlite-write", "runtime/src/transition-validation",
].map(name => "packages/" + name + ".ts");
const sources = new Map(files.map(path => [
  pathToFileURL(join(repo, path)).href, git("cat-file", "blob", baselineRevision + ":" + path),
]));
function workerHash(old: boolean) {
  const digest = createHash("sha256");
  for (const file of files) {
    const path = join(repo, file);
    const code = old ? sources.get(pathToFileURL(path).href)! : readFileSync(path, "utf8");
    digest.update(file + "\0").update(code.replaceAll("\r\n", "\n")).update("\0");
  }
  return digest.digest("hex");
}

// Keep the compiler output and SQLite adapter identical. Only the compact
// worker and its dependencies are loaded three times, under distinct module URLs.
async function load() {
  const worker = await import("../packages/runtime/src/transition-driver.ts");
  const { decode } = await import("../packages/cde/src/index.ts");
  return { ...worker, decode };
}
// Neither timed module does setup or verification. Warming just one of them
// with every start and inspect creates an apparent win even for identical code.
async function isolated(suffix: string, old: boolean) {
  const seen = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      return sources.has(r.url) ? { ...r, url: r.url + suffix } : r;
    },
    load(url, context, next) {
      if (!url.endsWith(suffix)) return next(url, context);
      const path = url.split("?")[0];
      const source = old ? sources.get(path) : readFileSync(new URL(path), 'utf8');
      assert.ok(source);
      seen.add(path);
      return { shortCircuit: true, format: "module-typescript", source };
    },
  });
  const build = await load().finally(() => hooks.deregister());
  assert.equal(seen.size, files.length);
  return build;
}
const setup = await isolated("?setup", true);
const baseline = await isolated("?prior", true);
const candidate = await isolated("?next", false);
assert.notEqual(baseline.createTransitionWorker, setup.createTransitionWorker);
assert.notEqual(candidate.createTransitionWorker, setup.createTransitionWorker);
assert.notEqual(baseline.createTransitionWorker, candidate.createTransitionWorker);
assert.notEqual(baseline.createSqliteTransitionStore, candidate.createSqliteTransitionStore);
assert.notEqual(baseline.decode, candidate.decode);
const builds = { baseline, candidate };
type Arm = keyof typeof builds;
const caches = ["reused", "cleared", "reopen"] as const;
type Cache = typeof caches[number];

const { mod, envelope, outPath } = await compileSource(source);
assert.ok(mod?.Chain.terminalSteps && mod.Chain.dispatchSteps, JSON.stringify(envelope.diagnostics));
const workflow = { ...mod.Chain, terminalSteps: undefined };
const provenance = {
  ...premierProvenance(), baselineRevision, baselineWorkerSha256: workerHash(true), candidateWorkerSha256: workerHash(false),
  scriptSha256: hash(import.meta.filename), compilerSha256: hash(resolveCompilerBinary()),
  moduleSha256: hash(outPath), bundleHash: workflow.bundleHash, replayPlanHash: workflow.replayPlanHash,
};
if (sameSource) assert.equal(provenance.baselineWorkerSha256, provenance.candidateWorkerSha256);
const id = "job", eventId = "approval", payload = { bonus: 42 }, expected = { steps: 1, total: 42 };
const now = () => 4_100_000_000_000;
function worker(build: typeof baseline, store: TransitionStore) {
  return build.createTransitionWorker({ store, workflows: [workflow], now });
}

const dir = mkdtempSync(join(repo, "target", "worker-pair-"));
let serial = 0;
async function trial(arm: Arm, cache: Cache, input: { steps: number; note?: Uint8Array }) {
  const build = builds[arm];
  const path = join(dir, ++serial + ".sqlite");
  const rt = cache === "reopen" ? undefined : await createTestRuntime({ clockStartMs: now() });
  let storage = rt?.storage ?? openNodeSqliteStorage(path);
  try {
    // Schema initialization can clear the statement cache. Construct the open
    // target store before the baseline parks the run, never between park and wake.
    const open = rt && build.createSqliteTransitionStore(storage);
    const original = setup.createSqliteTransitionStore(storage);
    const wait = await worker(setup, original).start(id, workflow.name, input);
    assert.deepEqual([wait.phase, wait.event, wait.count, wait.alarmAtMs], ["waiting", "go", 2, null]);
    const state = storage.get("SELECT state FROM _premier_transition_state WHERE id=?", [id])!.state as Uint8Array;
    const parked = setup.decode(state, "STORAGE_LOCAL") as { scope: string; frame: { $pc: number } };
    assert.ok(parked.scope);
    assert.equal(workflow.dispatchSteps?.[parked.frame.$pc]?.label, "final");
    assert.ok(workflow.ordinaryTailV1?.(workflow.step, parked.frame.$pc));
    if (input.note) assert.ok(state.byteLength >= input.note.length, "the large input must survive the wait");
    if (!rt) storage.close();
    else if (cache === "cleared") storage.exec("SELECT 1");

    const start = performance.now();
    if (!rt) storage = openNodeSqliteStorage(path);
    const store = open ?? build.createSqliteTransitionStore(storage);
    const result = await worker(build, store).deliverEvent(id, eventId, "go", payload);
    const ms = performance.now() - start;
    assert.deepEqual([result.phase, result.count, result.version, result.alarmAtMs, result.result],
      ["completed", 3, wait.version + 2, null, expected]);

    // Reopen again outside timing. The previous worker must read the entire
    // result, including both receipts and the event committed by the new one.
    if (!rt) {
      assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
      storage.close();
      storage = openNodeSqliteStorage(path);
      assert.equal(storage.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(storage.get("PRAGMA journal_mode")?.journal_mode, "wal");
      assert.equal(storage.getAlarm(), null);
    }
    const verify = rt ? original : setup.createSqliteTransitionStore(storage);
    assert.deepEqual(await worker(setup, verify).inspect(id), result);
    assert.deepEqual(await verify.due(Number.MAX_SAFE_INTEGER), []);
    assert.deepEqual(setup.decode((await verify.event(id, eventId))!, "STORAGE_LOCAL"), payload);
    assert.equal(storage.get("SELECT count(*) AS n FROM _premier_transition_events")?.n, 1);
    const receipts = storage.all("SELECT step_key, result FROM _premier_transition_steps ORDER BY rowid");
    assert.deepEqual(receipts.map(r => r.step_key), [parked.scope + ":1", parked.scope + ":3"]);
    assert.deepEqual(receipts.map(r => setup.decode(r.result as Uint8Array, "STORAGE_LOCAL")),
      [{ index: 0, tag: "step-0", checksum: 0 }, expected]);
    return { ms, stateBytes: state.byteLength };
  } finally { if (rt) rt.close(); else storage.close(); }
}

const rows = [];
try {
  for (const cache of caches) for (const captureBytes of [0, 64 * 1024]) {
    const input = captureBytes ? { steps: 1, note: new Uint8Array(captureBytes).fill(42) } : { steps: 1 };
    const trials = smoke ? 2 : cache === "reopen" ? 48 : 160;
    const warmups = smoke ? 0 : cache === "reopen" ? 8 : 16;
    const samples: Record<Arm, number[]> = { baseline: [], candidate: [] };
    let stateBytes: number | undefined;
    for (let i = -warmups; i < trials; i++) {
      const order: Arm[] = (i + Number(reverse)) % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
      for (const arm of order) {
        const sample = await trial(arm, cache, input);
        stateBytes ??= sample.stateBytes;
        assert.equal(sample.stateBytes, stateBytes);
        if (i >= 0) samples[arm].push(sample.ms);
      }
    }
    rows.push({ cache, captureBytes, stateBytes, trials, warmups,
      baseline: { resume: summary(samples.baseline) }, candidate: { resume: summary(samples.candidate) } });
  }
  console.log(JSON.stringify({
    date: new Date().toISOString(), ...provenance, node: process.version, sqlite: process.versions.sqlite,
    platform: process.platform, arch: process.arch, smoke, sameSource, reverse, firstMeasured: reverse ? "candidate" : "baseline",
    timing: "Fresh worker through deliverEvent, including WAL FULL SQLite and store reopen for file samples. Parking and verification are outside timing.",
    comparison: (sameSource ? "HEAD" : "67a0038") + " parks every run. Both workers use the same compiled Chain with terminalSteps disabled and one prior step.",
    rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
