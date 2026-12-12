// SPDX-License-Identifier: MIT OR Apache-2.0
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { WorkerdDoStorageLike } from "../../../packages/runtime/src/index.ts";

export function createLocalWorkerdStorage(): WorkerdDoStorageLike {
  const db = new DatabaseSync(":memory:");
  const kvMap = new Map<string, unknown>();
  let txDepth = 0;

  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const stmt = db.prepare(query);
        if (stmt.columns().length) {
          const rows = stmt.all(...(bindings as SQLInputValue[])) as Record<string, unknown>[];
          return { toArray: () => rows.map((r) => ({ ...r })) };
        }
        stmt.run(...(bindings as SQLInputValue[]));
        return { toArray: () => [] };
      },
    },
    kv: {
      get: (k) => kvMap.get(k),
      put: (k, v) => { kvMap.set(k, v); },
      delete: (k) => { kvMap.delete(k); },
    },
    setAlarm: () => {},
    transactionSync<T>(fn: () => T): T {
      if (txDepth > 0) return fn();
      txDepth++;
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        txDepth--;
      }
    },
  };
}
