// SPDX-License-Identifier: MIT OR Apache-2.0
// A Durable Object state with exactly the storage API a SQLite-backed Durable Object has, on node:sqlite,
// and the Worker-side plumbing (namespace binding, signed requests) the Cloudflare tests share.

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { signRpcRequest } from "../../../packages/runtime/src/index.ts";

/**
 * What `ctx` is on a real Durable Object, as far as Premier touches it: `storage.sql.exec(query, ...bindings)`
 * returning a cursor, the synchronous `storage.kv`, `transactionSync`, an async key-value `get/put/delete`
 * (so nothing mistakes `storage.get` for a SQL helper), and ONE alarm slot that the last `setAlarm` overwrites.
 * There is no `exec`, `run` or `all` on it, and BLOB columns come back as ArrayBuffer.
 */
export function createWorkerdShapedState(name = "default") {
  const db = new DatabaseSync(":memory:");
  const kvMap = new Map<string, unknown>();
  let inTx = false;
  const state = {
    alarmAtMs: null as number | null,
    id: { name, toString: () => `id-of-${name}` },
    storage: {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i.test(query)) {
            throw new Error(`SQL statement not allowed on a Durable Object: ${query.trim().split(/\s+/)[0]}`);
          }
          const stmt = db.prepare(query);
          const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as SQLInputValue[];
          let rows: Record<string, unknown>[] = [];
          // SQLite also returns rows for writes with RETURNING, as does workerd.
          if (stmt.columns().length) {
            rows = (stmt.all(...params) as Record<string, unknown>[]).map((r) =>
              Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v])),
            );
          } else {
            stmt.run(...params);
          }
          return {
            toArray: () => rows,
            one: () => {
              if (rows.length !== 1) throw new Error("Expected exactly one result from SQL query");
              return rows[0];
            },
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          };
        },
      },
      kv: {
        get: (k: string) => kvMap.get(k),
        put: (k: string, v: unknown) => void kvMap.set(k, v),
        delete: (k: string) => kvMap.delete(k),
      },
      get: async (k: string) => kvMap.get(k),
      put: async (k: string, v: unknown) => void kvMap.set(k, v),
      delete: async (k: string) => kvMap.delete(k),
      setAlarm: async (t: number | Date) => {
        state.alarmAtMs = Number(t);
      },
      getAlarm: async () => state.alarmAtMs,
      deleteAlarm: async () => {
        state.alarmAtMs = null;
      },
      transactionSync<T>(fn: () => T): T {
        if (inTx) return fn();
        inTx = true;
        const kvBackup = new Map(kvMap);
        db.exec("BEGIN IMMEDIATE");
        try {
          const res = fn();
          db.exec("COMMIT");
          return res;
        } catch (err) {
          db.exec("ROLLBACK");
          kvMap.clear();
          for (const [k, v] of kvBackup) kvMap.set(k, v);
          throw err;
        } finally {
          inTx = false;
        }
      },
    },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T> | T): Promise<T> => await fn(),
    waitUntil: (_p: Promise<unknown>) => {},
    /** Rows of a table, for assertions. */
    rows: (sql: string) => db.prepare(sql).all() as Record<string, unknown>[],
  };
  return state;
}

type CellLike = { fetch(req: Request): Promise<Response>; alarm(): Promise<unknown> };

/**
 * Deliver alarms the way the platform does, up to `untilMs`: the slot empties when the alarm fires, and the handler
 * runs at the time it was set for. Returns the times at which it fired.
 */
export async function fireAlarms(
  state: { alarmAtMs: number | null },
  cell: CellLike,
  clock: { nowMs: number },
  untilMs: number,
): Promise<number[]> {
  const fired: number[] = [];
  while (state.alarmAtMs !== null && state.alarmAtMs <= untilMs) {
    clock.nowMs = Math.max(clock.nowMs, state.alarmAtMs);
    state.alarmAtMs = null;
    fired.push(clock.nowMs);
    await cell.alarm();
    if (fired.length > 1000) throw new Error("alarm storm: the cell keeps re-arming an alarm that is already due");
  }
  clock.nowMs = Math.max(clock.nowMs, untilMs);
  return fired;
}

/** A Durable Object namespace binding: one cell instance per name, built on first use. */
export function createNamespace(make: (name: string) => CellLike) {
  const cells = new Map<string, CellLike>();
  return {
    cells,
    idFromName: (name: string) => name,
    get: (id: unknown) => {
      const name = String(id);
      if (!cells.has(name)) cells.set(name, make(name));
      return cells.get(name)!;
    },
  };
}

let nonceSeq = 0;

/** A signed `POST /_premier/rpc` for `cellId`, as a server-side caller holding the key would build it. */
export async function signedRpc(
  body: unknown,
  o: { cellId: string; kid: string; secret: string; tsMs: number; nonce?: string; headers?: Record<string, string>; contentType?: string },
): Promise<Request> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const sig = await signRpcRequest({
    method: "POST",
    pathname: "/_premier/rpc",
    body: text,
    kid: o.kid,
    secret: o.secret,
    tsMs: o.tsMs,
    nonce: o.nonce ?? `n-${++nonceSeq}`,
    cellId: o.cellId,
  });
  return new Request("https://app.example/_premier/rpc", {
    method: "POST",
    headers: { "content-type": o.contentType ?? "application/json", ...sig, ...o.headers },
    body: text,
  });
}

export function rpc(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://app.example/_premier/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
