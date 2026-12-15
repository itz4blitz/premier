// SPDX-License-Identifier: MIT OR Apache-2.0
// The exact same request handler runs in Node and inside the SQLite Durable Object.
import { PremierCellRuntime, type CompiledWorkflow, type DoStorageAdapter } from "../packages/runtime/src/index.ts";

export type Phase = "park" | "resume" | "verify";
export type Engine = "premier" | "replay";
export type Input = { steps: number };
export type Output = { steps: number; total: number };
type Native = { handler: (ctx: unknown, input: Input) => Promise<Output> };

const execution = "example";
const clock = { now: () => 4_100_000_000_000 }; // Freeze workflow time. Do not benchmark a live alarm.
const event = { bonus: 17 };

export async function handle(
  storage: DoStorageAdapter, compiled: CompiledWorkflow, native: Native, request: Request,
): Promise<Response> {
  const { engine, phase, input }: { engine: Engine; phase: Phase; input: Input } = await request.json();
  if (engine === "replay") return Response.json(await replay(storage, native, input, phase));

  const rt = new PremierCellRuntime({ storage, clock, maxStepsPerTurn: 20_010 });
  rt.register(compiled);
  rt.syncAlarm();
  if (phase === "park") {
    rt.startExecution(execution, compiled, input);
    const state = await rt.driveTurn(execution);
    await storage.flushAlarms?.();
    if (state?.waitKind !== "WaitEvent") throw new Error("Premier failed to park");
  } else if (phase === "resume") {
    const admitted = rt.dispatchEvent(execution, "go", event);
    const done = admitted.completed ?? await rt.driveTurn(execution);
    await storage.flushAlarms?.();
    if (!admitted.woke || done?.status !== "COMPLETED") throw new Error("Premier failed to resume");
    return Response.json(done.result);
  }
  // Full-table verification runs only before timing and after a second restart.
  const row = storage.get("SELECT count(*) AS n, count(DISTINCT idempotency_key) AS keys_n, " +
    "sum(status='COMPLETED' AND result_cde IS NOT NULL) AS done FROM _premier_steps");
  if (!row || row.n !== row.done || row.n !== row.keys_n) throw new Error("Incomplete or duplicate step receipts");
  const events = storage.get("SELECT count(*) AS n FROM _premier_events WHERE consumed=1")?.n;
  const state = rt.getExecutionState(execution);
  return Response.json({ receipts: row.n, events, status: state?.status, result: state?.result });
}

// Deliberately minimal full-history control. Run the original async handler on both
// passes, replay recorded step results in order, then commit the new event and step.
async function replay(db: DoStorageAdapter, workflow: Native, input: Input, phase: Phase) {
  if (phase === "verify") {
    const receipts = db.get("SELECT count(*) AS n FROM history WHERE label != 'go'")?.n;
    const events = db.get("SELECT count(*) AS n FROM history WHERE label = 'go'")?.n;
    const run = db.get("SELECT status, result FROM run")!;
    return { receipts, events, status: run.status, result: JSON.parse(String(run.result)) };
  }
  if (phase === "park") {
    db.exec("CREATE TABLE history (seq INTEGER PRIMARY KEY, label TEXT NOT NULL, payload TEXT NOT NULL);" +
      "CREATE TABLE run (input TEXT NOT NULL, status TEXT NOT NULL, result TEXT)");
    db.run("INSERT INTO run VALUES (?, 'RUNNING', NULL)", [JSON.stringify(input)]);
  }
  const run = db.get("SELECT input, status FROM run");
  if (run?.status !== "RUNNING") throw new Error("Replay expected a pending run");
  const prior = db.all("SELECT label, payload FROM history ORDER BY seq");
  const parked = Symbol("parked");
  let cursor = 0;
  const pending: unknown[][] = [];
  const ctx = {
    async step(label: string, callback: () => unknown) {
      const old = prior[cursor++];
      if (old) {
        if (old.label !== label) throw new Error("Replay diverged");
        return JSON.parse(String(old.payload));
      }
      if (phase === "resume" && label !== "final") throw new Error("Missing prior receipt");
      const result = await callback();
      pending.push([cursor, label, JSON.stringify(result)]);
      return result;
    },
    async waitEvent(_label: string, name: string) {
      if (phase === "park") throw parked;
      if (name !== "go" || cursor !== prior.length) throw new Error("Unexpected replay history");
      pending.push([++cursor, name, JSON.stringify(event)]);
      return event;
    },
  };
  let output: Output | undefined;
  try { output = await workflow.handler(ctx, JSON.parse(String(run.input))); }
  catch (err) { if (err !== parked) throw err; }
  db.transactionSync(() => {
    for (const receipt of pending) db.run("INSERT INTO history VALUES (?, ?, ?)", receipt);
    if (output) db.run("UPDATE run SET status='COMPLETED', result=?", [JSON.stringify(output)]);
  });
  if (phase === "resume") return output;
  if (output) throw new Error("Replay did not park");
  return { receipts: db.get("SELECT count(*) AS n FROM history")?.n, events: 0, status: "RUNNING" };
}
