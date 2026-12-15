// SPDX-License-Identifier: MIT OR Apache-2.0
// Separate two-commit control for the native host-chain fixture. One run and
// one owner per database. The host can redeliver after the stored deadline.
import { randomUUID } from "node:crypto";
import type { DoStorageAdapter } from "../packages/runtime/src/schema.ts";
import type { Input, Output, Phase } from "./hosts-cell.ts";

type Native = { handler: (ctx: unknown, input: Input) => Promise<Output> };
const event = { bonus: 17 };
const dueAtMs = 4_100_000_000_000 + 30_000; // Same frozen clock and recovery interval as the worker.

export function readPendingIntent(db: DoStorageAdapter): { key: string; dueAtMs: number } | null {
  const row = db.get("SELECT intent_key, due FROM run WHERE due IS NOT NULL");
  return row ? { key: String(row.intent_key), dueAtMs: Number(row.due) } : null;
}

export async function replayWithIntent(
  db: DoStorageAdapter, native: Native, request: Request, afterIntent?: (key: string) => void,
): Promise<Response> {
  const { phase, input }: { phase: Phase; input: Input } = await request.json();
  if (phase === "verify") {
    const receipts = db.get("SELECT count(*) AS n FROM history WHERE label != 'go'")?.n;
    const events = db.get("SELECT count(*) AS n FROM history WHERE label = 'go'")?.n;
    const run = db.get("SELECT status, result FROM run")!;
    return Response.json({ receipts, events, status: run.status, result: JSON.parse(String(run.result)) });
  }
  if (phase === "park") {
    db.exec("CREATE TABLE history (seq INTEGER PRIMARY KEY, label TEXT NOT NULL, payload TEXT NOT NULL);" +
      "CREATE TABLE run (scope TEXT PRIMARY KEY NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, result TEXT, intent_key TEXT, due INTEGER)");
    db.run("INSERT INTO run (scope,input,status) VALUES (?,?,'RUNNING')", [randomUUID(), JSON.stringify(input)]);
  }
  const run = db.get("SELECT scope, input, status, intent_key, due FROM run");
  if (run?.status !== "RUNNING") throw new Error("Replay expected a pending run");
  const prior = db.all("SELECT label, payload FROM history ORDER BY seq");
  const parked = Symbol("parked");
  const pending: unknown[][] = [];
  let cursor = 0;
  let key: string | undefined;
  const ctx = {
    async step(label: string, callback: (step?: { idempotencyKey: string }) => unknown) {
      const old = prior[cursor++];
      if (old) {
        if (old.label !== label) throw new Error("Replay diverged");
        return JSON.parse(String(old.payload));
      }
      if (phase === "resume" && (label !== "final" || !key)) throw new Error("Missing prior receipt or intent");
      if (db.inTransaction) throw new Error("Cannot dispatch inside a transaction");
      const result = key ? await callback({ idempotencyKey: key }) : await callback();
      pending.push([cursor, label, JSON.stringify(result)]);
      return result;
    },
    async waitEvent(_label: string, name: string) {
      if (phase === "park") throw parked;
      if (name !== "go") throw new Error("Unexpected replay event");
      const old = prior[cursor++];
      const expected = String(run.scope) + ":" + (cursor + 1);
      if (old) {
        if (old.label !== name || cursor !== prior.length || run.intent_key !== expected || run.due == null) {
          throw new Error("Inconsistent pending replay intent");
        }
        key = String(run.intent_key);
        return JSON.parse(String(old.payload));
      }
      if (run.intent_key != null || run.due != null || db.inTransaction) throw new Error("Cannot admit replay event");
      db.transactionSync(() => {
        db.run("INSERT INTO history VALUES (?, ?, ?)", [cursor, name, JSON.stringify(event)]);
        db.run("UPDATE run SET intent_key=?, due=?", [expected, dueAtMs]);
      });
      key = expected;
      afterIntent?.(key);
      return event;
    },
  };
  let output: Output | undefined;
  try { output = await native.handler(ctx, JSON.parse(String(run.input))); }
  catch (err) { if (err !== parked) throw err; }
  if (phase === "resume" && (!output || !key || pending.length !== 1)) throw new Error("Missing final replay receipt");
  db.transactionSync(() => {
    for (const receipt of pending) db.run("INSERT INTO history VALUES (?, ?, ?)", receipt);
    if (output) db.run("UPDATE run SET status='COMPLETED', result=?, due=NULL", [JSON.stringify(output)]);
  });
  if (phase === "resume") return Response.json(output);
  if (output) throw new Error("Replay did not park");
  return Response.json({ receipts: db.get("SELECT count(*) AS n FROM history")?.n, events: 0, status: "RUNNING" });
}
