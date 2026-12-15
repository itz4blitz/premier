// SPDX-License-Identifier: MIT OR Apache-2.0
// Research only. This adapter is confined to fresh, disposable databases.
// node benchmarks/sparse-cells.ts [--smoke] [--reverse] > report.json
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { compileSource } from "../tests/e2e/compiler/harness.ts";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";
import { PremierCellRuntime, type CellStorageAdapter, type CompiledWorkflow } from "../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../packages/runtime/src/node-sqlite.ts";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import { source } from "./host-workflow.ts";
import { summary } from "./dispatch-metrics.ts";

const smoke = process.argv.includes("--smoke"), reverse = process.argv.includes("--reverse");
const tables = ["timers", "leases", "generations", "schedules", "compensations"];
const proof = "EXISTS(SELECT 1 FROM _probe_simple)";
const probe = "SELECT 1 AS present FROM _probe_simple";
const timer = "INSERT INTO _premier_timers(timer_id,execution_id,kind,due_at_ms) VALUES('a','job','test',5000)";
function install(s: CellStorageAdapter) {
  // A proof only exists when all five tables are empty. No update or delete
  // can populate an empty table. Never reconstruct the proof after invalidation.
  s.transactionSync(() => {
    s.exec("CREATE TABLE _probe_simple(ok INTEGER PRIMARY KEY);" +
      "INSERT INTO _probe_simple SELECT 1 WHERE " + tables.map(t => "NOT EXISTS(SELECT 1 FROM _premier_" + t + ")").join(" AND ") + ";" +
      tables.map(t => "CREATE TRIGGER _probe_" + t + " AFTER INSERT ON _premier_" + t +
        " BEGIN DELETE FROM _probe_simple; END;").join("\n"));
  });
  assert.ok(s.get(probe));
}

// Keep the live execution/fiber, queued event, sibling and deadline checks.
// The short queries consult the proof inside the statement. Any ambiguous
// answer uses the full query. Both variants use the normal statement cache.
const queries = new Map<string, string>();
function shortened(sql: string) {
  const known = queries.get(sql);
  if (known) return known;
  let short: string | undefined;
  if (sql.startsWith("SELECT durable_name, replay_plan_hash, active_generation, effect_scope, wake_count,") &&
      sql.includes("last_step_label LIKE 'waitEvent:%'")) {
    const end = sql.indexOf(" UNION ALL SELECT 1 FROM _premier_compensations");
    assert.ok(end > 0 && sql.includes("FROM _premier_schedules") && sql.endsWith(") END"));
    short = sql.slice(0, end) + ") AND " + proof + " END";
  } else if (sql.startsWith("SELECT 1 AS busy ") && sql.includes("FROM _premier_schedules")) {
    const end = sql.indexOf("UNION ALL SELECT 1 FROM _premier_schedules");
    assert.ok(end > 0 && sql.includes("FROM _premier_timers"));
    short = sql.slice(0, end) + "UNION ALL SELECT 1 WHERE NOT " + proof + " LIMIT 1";
  }
  if (short) queries.set(sql, short);
  return short;
}
function route(s: CellStorageAdapter) {
  const get = s.get.bind(s), prepare = s.prepare?.bind(s);
  const counts = { wait: 0, busy: 0, fallback: 0 };
  if (prepare) s.prepare = sql => prepare(shortened(sql) ?? sql);
  s.get = (sql, args) => {
    const short = shortened(sql);
    if (!short) return get(sql, args);
    const row = get(short, args);
    if (sql.startsWith("SELECT 1 AS busy ")) {
      counts.busy++;
      if (!row) return;
    } else {
      counts.wait++;
      if (row) return row;
    }
    counts.fallback++;
    return get(sql, args);
  };
  return counts;
}
const { mod, outPath } = await compileSource(source);
const chain: CompiledWorkflow = mod!.Chain;
assert.ok(chain.terminalSteps && chain.dispatchSteps);
const ordinary = { ...chain, terminalSteps: undefined };
const hash = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const clock = { now: () => 1000 };
const dir = mkdtempSync(join(import.meta.dirname, "../target", "sparse-"));
let serial = 0;

async function trial(workflow: CompiledWorkflow, cache: string, enabled: boolean, invalidate = false) {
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
    const engine = rt ? undefined : boot();
    const start = performance.now();
    if (enabled) install(s);
    const setupMs = performance.now() - start;
    let checks = enabled ? route(s) : undefined;
    const before = performance.now();
    const handle = await rt?.start(workflow, { steps: 1 }, { executionId: "job" });
    if (engine) {
      engine.startExecution("job", workflow, { steps: 1 });
      await engine.driveTurn("job");
    }
    const parkMs = performance.now() - before;
    assert.equal(s.get("SELECT wait_kind FROM _premier_fibers")?.wait_kind, "WaitEvent");
    if (invalidate) {
      assert.throws(() => s.transactionSync(() => {
        s.run(timer);
        assert.equal(s.get(probe), undefined);
        throw Error("undo");
      }), /undo/);
      assert.ok(s.get(probe));
      s.run(timer);
      assert.equal(s.get(probe), undefined);
    }
    if (!rt) s.close();
    if (cache === "cleared") s.exec("SELECT 1");
    const wake = performance.now();
    let result: unknown;
    if (rt) {
      await rt.simulateEviction(handle);
      await rt.deliverEvent(handle!, "go", { bonus: 42 });
    } else {
      s = openNodeSqliteStorage(path);
      if (enabled) checks = route(s);
      result = (await boot().dispatchAndDrive("job", "go", { bonus: 42 })).state?.result;
    }
    const resumeMs = performance.now() - wake;
    assert.deepEqual(handle ? await handle.result() : result, { steps: 1, total: 42 });
    if (checks) {
      assert.equal(checks.wait, 1);
      if (!workflow.terminalSteps) assert.ok(checks.busy >= 1);
      assert.equal(checks.fallback > 0, invalidate);
    }
    if (!rt) {
      s.close();
      s = openNodeSqliteStorage(path);
      assert.equal(s.get("PRAGMA synchronous")?.synchronous, 2);
      assert.equal(s.get("PRAGMA journal_mode")?.journal_mode, "wal");
    }
    assert.equal(s.get("SELECT count(*) n FROM _premier_steps WHERE status='COMPLETED' AND attempts=1 AND runs=1")?.n, 2);
    assert.equal(s.get("SELECT count(*) n FROM _premier_events WHERE consumed=1")?.n, 1);
    assert.equal(s.get("SELECT status FROM _premier_executions")?.status, "COMPLETED");
    assert.equal(rt ? rt.storage.alarmAtMs : (s as CellStorageAdapter).readAlarmSync!(), invalidate ? 5000 : null);
    return { parkMs, resumeMs, setupMs };
  } finally { if (rt) rt.close(); else s.close(); }
}
const rows = [];
try {
  const sum = (a: Awaited<ReturnType<typeof trial>>[]) => ({
    park: summary(a.map(x => x.parkMs)), resume: summary(a.map(x => x.resumeMs)),
    active: summary(a.map(x => x.parkMs + x.resumeMs)), setup: summary(a.map(x => x.setupMs)),
  });
  for (const cache of ["reused", "cleared", "reopen"]) {
    await trial(ordinary, cache, true, true);
    for (const terminal of [true, false]) {
      const trials = smoke ? 2 : cache === "reopen" ? 48 : 160, warmups = smoke ? 0 : cache === "reopen" ? 8 : 16;
      const data: Awaited<ReturnType<typeof trial>>[][] = [[], []];
      for (let i = -warmups; i < trials; i++) {
        for (const v of (i + Number(reverse)) % 2 ? [1, 0] : [0, 1]) {
          const t = await trial(terminal ? chain : ordinary, cache, v === 1);
          if (i >= 0) data[v].push(t);
        }
      }
      rows.push({ cache, terminal, trials, warmups, original: sum(data[0]), proof: sum(data[1]) });
    }
  }
  assert.equal(queries.size, 3);
  console.log(JSON.stringify({
    date: new Date().toISOString(), revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    scriptSha256: hash(import.meta.filename), runtimeSha256: hash(join(import.meta.dirname, "../packages/runtime/src/index.ts")),
    moduleSha256: hash(outPath), compilerSha256: hash(resolveCompilerBinary()), node: process.version, sqlite: process.versions.sqlite,
    smoke, reverse, rows,
  }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
