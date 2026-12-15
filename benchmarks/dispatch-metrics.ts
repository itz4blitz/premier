// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { SqliteStatements, type CellStorageAdapter } from "../packages/runtime/src/index.ts";

// Check actual changed rows, including UPDATE RETURNING and autocommitted
// alarm writes. Nested savepoints never count as independent commits.
export function observe(storage: CellStorageAdapter) {
  assert.ok(storage instanceof SqliteStatements);
  const changes = storage.db.prepare("SELECT total_changes() AS n");
  const count = () => Number(changes.get()!.n);
  const stats = { sql: 0, writeCommits: 0, readOnlyTransactions: 0, autocommitWrites: 0, savepoints: 0 };
  const transaction = storage.transactionSync.bind(storage);
  storage.transactionSync = <T>(fn: () => T) => {
    if (storage.db.isTransaction) {
      stats.savepoints++;
      return transaction(fn);
    }
    const before = count();
    const value = transaction(fn);
    if (count() !== before) stats.writeCommits++;
    else stats.readOnlyTransactions++;
    return value;
  };
  for (const method of ["get", "run", "all", "exec"] as const) {
    const query = storage[method].bind(storage);
    Object.defineProperty(storage, method, { value(sql: string, params?: unknown[]) {
      stats.sql++;
      if (storage.db.isTransaction) return query(sql, params);
      const before = count();
      const value = query(sql, params);
      if (count() !== before) {
        stats.autocommitWrites++;
        stats.writeCommits++;
      }
      return value;
    } });
  }
  return stats;
}

export function summary(samplesMs: number[]) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(4));
  return { p50Ms: at(0.5), p95Ms: at(0.95), samplesMs };
}
