// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/worker-pages.ts --round=1 [--smoke]
// Compare page sizes on fresh files. Preflight, setup and verification run outside the timer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { source } from "./host-workflow.ts";
import { decode } from "../packages/cde/src/index.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage, type NodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../packages/runtime/src/transition-driver.ts";
import { compileSource } from "../tests/e2e/compiler/harness.ts";

const smoke = process.argv.includes("--smoke");
const round = Number(process.argv.find(x => x.startsWith("--round="))?.slice(8) ?? "1");
assert.ok(round === 1 || round === 2);
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const compiler = resolveCompilerBinary(), compilerSha256 = sha(compiler);
const { mod, outPath, envelope } = await compileSource(source);
assert.ok(mod?.Chain, JSON.stringify(envelope.diagnostics));
const chain = mod.Chain as CompiledWorkflow;
assert.ok(Object.keys(chain.terminalSteps ?? {}).length, "missing terminal evaluator");
const workflows = { terminal: chain, ordinary: { ...chain, terminalSteps: undefined } };
const id = "example", bonus = 17, large = new Uint8Array(65536).fill(42);
const warmups = smoke ? 0 : 3;
const root = join(import.meta.dirname, "../target/benchmarks");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "pages-"));
const output = join(root, "pages-" + round + (smoke ? "-smoke" : "") + ".json");
if (!smoke) assert.ok(!existsSync(output), "Preserve the previous round before measuring again");
type Sample = { ms: number; walBytes: number; frames: number };
type Case = {
  driver: keyof typeof workflows; steps: number; bytes: number; trials: number;
  event: { bonus: number; note?: Uint8Array }; samples: Record<number, Sample[]>;
};
const cases: Case[] = [];
for (const driver of ["terminal", "ordinary"] as const)
  for (const steps of [1, 500])
    for (const bytes of [0, large.length])
      cases.push({ driver, steps, bytes, trials: smoke ? 1 : steps === 1 ? 96 : 12,
        event: bytes ? { bonus, note: large } : { bonus }, samples: {2048: [], 4096: []} });

function seed(file: string, page: number) {
  assert.ok(!existsSync(file));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA page_size=" + page + "; VACUUM;");
  } finally { db.close(); }
}
function check(db: NodeSqliteStorage, page: number) {
  for (const [key, value] of Object.entries({
    page_size: page, journal_mode: "wal", synchronous: 2, locking_mode: "exclusive"
  })) assert.equal(db.get("PRAGMA " + key)?.[key], value);
  assert.equal(db.getAlarm(), null);
}
function expected(steps: number) {
  let total = bonus;
  for (let i = 0; i < steps; ++i) total = (total + Math.imul(i, 2654435761)) >>> 0;
  return { steps, total };
}
function worker(db: NodeSqliteStorage, wf: CompiledWorkflow) {
  const store = createSqliteTransitionStore(db);
  return createTransitionWorker({ store, workflows: [wf], now: () => 4_100_000_000_000 });
}
const scopes = new Map<string, string>();
async function verify(db: NodeSqliteStorage, c: Case, file: string, parked: boolean) {
  const store = createSqliteTransitionStore(db);
  const row = await store.read(id);
  assert.ok(row?.state);
  assert.equal(row.epoch, 1);
  assert.equal(row.version, c.steps + 1 + (parked ? 0 : c.driver === "terminal" ? 1 : 2));
  assert.equal(row.alarmAtMs, null);
  assert.deepEqual(await store.due(Number.MAX_SAFE_INTEGER), []);
  const head = decode(row.state, "STORAGE_LOCAL") as { phase: string; count: number; scope: string; result?: unknown };
  assert.equal(head.phase, parked ? "waiting" : "completed");
  assert.equal(head.count, c.steps + (parked ? 1 : 2));
  assert.ok(head.scope);
  if (parked) scopes.set(file, head.scope);
  else {
    assert.equal(head.scope, scopes.get(file));
    assert.deepEqual(head.result, expected(c.steps));
    assert.deepEqual(decode((await store.event(id, "event-1"))!, "STORAGE_LOCAL"), c.event);
    scopes.delete(file);
  }
  assert.equal(db.get("SELECT count(*) n FROM _premier_transition_events")?.n, Number(!parked));
  const receipts = db.all("SELECT step_key, result FROM _premier_transition_steps WHERE id=? ORDER BY rowid", [id]);
  assert.equal(receipts.length, c.steps + Number(!parked));
  for (const [i, receipt] of receipts.entries()) {
    assert.equal(receipt.step_key, head.scope + ":" + (i === c.steps ? i + 2 : i + 1));
    assert.deepEqual(decode(receipt.result as Uint8Array, "STORAGE_LOCAL"), i === c.steps ? expected(c.steps)
      : { index: i, tag: "step-" + i, checksum: Math.imul(i, 2654435761) >>> 0 });
  }
}
async function resume(db: NodeSqliteStorage, wf: CompiledWorkflow, request: Request, event: Case["event"]) {
  const { phase } = await request.json() as { phase: string };
  const w = worker(db, wf);
  if (phase !== "resume") throw Error("bad request");
  const state = await w.deliverEvent(id, "event-1", "go", event);
  if (state.phase !== "completed") throw Error("failed resume");
  return Response.json(state.result);
}
async function invoke(c: Case, i: number, page: number, phase: "park" | "resume" | "verify") {
  const name = [c.driver, c.steps, c.bytes, i].join("-");
  const file = join(dir, name + "-" + page + ".sqlite");
  const wf = workflows[c.driver];
  if (phase === "park") seed(file, page);
  if (phase === "resume") assert.ok(!existsSync(file + "-wal"), "park must cleanly close");
  const url = "http://bench.local/" + name;
  const init = { method: "POST", body: JSON.stringify({ engine: "worker", phase, input: { steps: c.steps } }) };
  const start = performance.now();
  const db = openNodeSqliteStorage(file);
  try {
    if (phase === "resume") {
      const response = await resume(db, wf, new Request(url, init), c.event);
      const body = await response.text();
      const ms = performance.now() - start;
      const walBytes = statSync(file + "-wal").size;
      const frames = (walBytes - 32) / (page + 24);
      assert.ok(Number.isInteger(frames) && frames > 0);
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(body), expected(c.steps));
      if (i >= 0) c.samples[page].push({ ms, walBytes, frames });
    } else {
      const w = worker(db, wf);
      if (phase === "park") {
        const parked = await w.start(id, wf.name, { steps: c.steps });
        assert.equal(parked.phase, "waiting");
        assert.equal(parked.event, "go");
      } else {
        const state = await w.inspect(id);
        assert.equal(state.phase, "completed");
        assert.deepEqual(state.result, expected(c.steps));
      }
      await verify(db, c, file, phase === "park");
    }
    check(db, page);
  } finally { db.close(); }
  if (phase === "verify") unlinkSync(file);
}
function stats(c: Case, page: number) {
  const samples = c.samples[page];
  assert.equal(samples.length, c.trials);
  function q(key: keyof Sample, percentile: number) {
    return samples.map(x => x[key]).sort((a, b) => a - b)[Math.ceil(percentile * samples.length) - 1];
  }
  return { p50Ms: q("ms", .5), p95Ms: q("ms", .95), p50WalBytes: q("walBytes", .5),
    p95WalBytes: q("walBytes", .95), p50Frames: q("frames", .5), samples };
}
for (const phase of ["park", "resume", "verify"] as const) {
  for (let i = -warmups; i < Math.max(...cases.map(c => c.trials)); ++i) {
    const reverse = (i + round) % 2 !== 0;
    for (const c of reverse ? cases.toReversed() : cases) {
      if (i >= c.trials) continue;
      for (const page of reverse ? [4096, 2048] : [2048, 4096]) await invoke(c, i, page, phase);
    }
  }
}
assert.equal(scopes.size, 0);
rmdirSync(dir);
const rows = cases.map(c => ({ driver: c.driver, steps: c.steps, eventNoteBytes: c.bytes, trials: c.trials,
  base: stats(c, 4096), candidate: stats(c, 2048) }));
writeFileSync(output, JSON.stringify({
  date: new Date().toISOString(), node: process.version, sqlite: process.versions.sqlite,
  arch: process.arch, platform: process.platform, cpu: cpus()[0]?.model, compiler: basename(compiler),
  compilerSha256, moduleSha256: sha(outPath), bundleHash: chain.bundleHash,
  smoke, round, warmups, verified: true, basePageSize: 4096, candidatePageSize: 2048,
  timing: "Worker only, distinct clean reopen to response.text(), WAL FULL EXCLUSIVE. Bytes from WAL file before close. Prebuilt event with optional 64 KiB note.",
  order: "Paired, alternating by trial. 4096 first on even trials in round 1. Reversed in round 2.", rows
}, null, 2) + "\n");
console.table(rows.map(({driver, steps, eventNoteBytes, trials, base: b, candidate: a}) => ({
  driver, steps, eventNoteBytes, trials, base50: b.p50Ms.toFixed(3), new50: a.p50Ms.toFixed(3),
  base95: b.p95Ms.toFixed(3), new95: a.p95Ms.toFixed(3), baseWal: b.p50WalBytes, newWal: a.p50WalBytes
})));
console.log(smoke ? "Smoke only. No timing inference." : "Verified.", output);
