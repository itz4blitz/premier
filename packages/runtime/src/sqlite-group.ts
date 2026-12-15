// SPDX-License-Identifier: MIT OR Apache-2.0
import type { CellStorageAdapter } from "./schema.ts";
import { createSqliteTransitionStore, type TransitionCommit, type TransitionState, type TransitionStore } from "./transition.ts";
import { commitSqlite } from "./transition-sqlite-write.ts";
import { remoteCommit } from "./transition-validation.ts";

type Entry = {
  change: TransitionCommit;
  completion: PromiseWithResolvers<TransitionState>;
  state?: TransitionState;
  error?: unknown;
};

// A failed savepoint may be isolated, but even a successful one is provisional
// until the outer transaction commits. Never let a provider cross that boundary.
function flush(storage: CellStorageAdapter, group: Map<string, Entry>) {
  function apply() {
    for (const item of group.values()) {
      try { item.state = commitSqlite(storage, item.change); }
      catch (error) { item.error = error; }
    }
  }
  try {
    if (group.size === 1) apply();
    else storage.transactionSync(apply);
  } catch (error) {
    for (const item of group.values()) item.completion.reject(error);
    return;
  }
  for (const { state, error, completion } of group.values()) {
    if (state) completion.resolve(state);
    else completion.reject(error);
  }
}

/**
 * Share a SQLite transaction across independent executions submitted in one
 * microtask window. Use one store per connection. Await writes before reading
 * their results, transferring ownership or closing the connection. A single
 * execution's intent and receipt always commit in separate transactions.
 */
export function createGroupedSqliteTransitionStore(storage: CellStorageAdapter, limit = 32): TransitionStore {
  if (!storage.nestedSavepoints) throw new TypeError("Grouped commits require nested savepoints");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError("Expected a group size from 1 to 256");
  const store = createSqliteTransitionStore(storage);
  if (limit === 1) return store;
  let pending: Map<string, Entry> | undefined;
  return {
    ...store,
    async commit(input) {
      // Snapshot caller-owned buffers before yielding, as for a remote store.
      const change = remoteCommit(input);
      if (!pending || pending.size === limit || pending.has(change.id)) {
        const group = pending = new Map<string, Entry>();
        queueMicrotask(() => {
          if (group === pending) pending = undefined;
          flush(storage, group);
        });
      }
      const completion = Promise.withResolvers<TransitionState>();
      pending.set(change.id, { change, completion });
      return completion.promise;
    },
  };
}
