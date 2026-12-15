// SPDX-License-Identifier: MIT OR Apache-2.0
import type pg from "pg";

// The open-source SDK keeps a warm receiver in PENDING. A returned handle
// alone is insufficient evidence of parking. Observe the empty queue check
// in DBOS 5.7.0 after listener registration, outside the measured interval.
// Fail if the SDK changes this query instead of timing a premature signal.
export function observeWait(pool: pg.Pool, queued = false) {
  let pending: (PromiseWithResolvers<void> & { id: string }) | undefined;
  const query = pool.query;
  pool.query = function (...args: unknown[]) {
    const promise = Reflect.apply(query, pool, args);
    const p = pending;
    if (p && typeof args[0] === "string" && args[0].startsWith("SELECT topic FROM") &&
        args[0].includes(".notifications") && Array.isArray(args[1]) && args[1].includes(p.id) &&
        (!queued || args[1][0] === "release")) {
      promise.then((result: pg.QueryResult) => {
        if (result.rows.length === 0) setImmediate(p.resolve);
      }, p.reject);
    }
    return promise;
  };
  return async <T>(id: string, start: () => Promise<T>) => {
    const latch = Promise.withResolvers<void>();
    pending = { id, ...latch };
    const timeout = setTimeout(() => latch.reject(Error("Missing DBOS receiver readiness observation")), 10000);
    try { return (await Promise.all([start(), latch.promise]))[0]; }
    finally { pending = undefined; clearTimeout(timeout); }
  };
}
