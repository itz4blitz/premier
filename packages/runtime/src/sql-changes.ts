// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DoStorageAdapter } from "./schema.ts";

// Prefer the connection's direct change count. RETURNING builds a temporary
// result table even for a single-row write. Managed adapters may only expose rows.
export function changed(db: DoStorageAdapter, sql: string, args: unknown[]): boolean {
  if (!db.reportsChanges) return !!db.get(sql + " RETURNING 1 AS inserted", args);
  const result = db.run(sql, args) as { changes: number | bigint };
  return result.changes === 1 || result.changes === 1n;
}
