// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DoStorageAdapter } from "./schema.ts";
import { changed } from "./sql-changes.ts";
import type { TransitionCommit } from "./transition.ts";
import { TransitionConflict, next } from "./transition-validation.ts";

export const insertState = `INSERT INTO _premier_transition_state(id,epoch,version,state,due)
  VALUES (?,1,1,?,?) ON CONFLICT(id) DO NOTHING`;
export const sqliteRead = "SELECT epoch,version,state,due FROM _premier_transition_state WHERE id=?";
// All commits compare the caller's epoch and version. Only an alarm delivery
// must additionally prove the deadline is still armed at that version.
export const advance = `UPDATE _premier_transition_state SET state=?,due=?,version=?
  WHERE id=? AND epoch=? AND version=?`;
const sqliteWake = advance + " AND due IS NOT NULL";
// These fixed three-column history records follow schema() in declaration
// order. Keep the insert shapes in sync if the format changes. Omit column
// resolution on cold prepares, but ignore only uniqueness conflicts.
const sqliteEvent = "INSERT INTO _premier_transition_events VALUES(?,?,?) ON CONFLICT DO NOTHING";
const sqliteIntent = "INSERT INTO _premier_transition_steps VALUES(?,?,?) ON CONFLICT DO NOTHING";

export function classify(c: TransitionCommit, row?: Record<string, unknown>): never {
  if (!row || Number(row.epoch) !== c.epoch) throw new TransitionConflict("stale");
  if (c.alarmToken !== undefined && (Number(row.version) !== c.alarmToken || row.due == null)) {
    throw new TransitionConflict("stale-alarm");
  }
  if (Number(row.version) !== c.version) throw new TransitionConflict("stale");
  throw new TransitionConflict("duplicate-step");
}

// The caller validates the change before entry. The same write set and
// conflict checks apply at the top level and inside a group savepoint.
export function commitSqlite(storage: DoStorageAdapter, c: TransitionCommit) {
  return storage.transactionSync(() => {
    if (c.create) {
      if (!changed(storage, insertState, [c.id, c.state, c.alarmAtMs])) throw new TransitionConflict("stale");
    } else {
      const version = c.version;
      const updated = changed(storage, c.alarmToken === undefined ? advance : sqliteWake,
        [c.state, c.alarmAtMs, version + 1, c.id, c.epoch, version]);
      if (!updated) classify(c, storage.get(sqliteRead, [c.id]));
    }
    // Each history table has exactly one unique constraint, its primary key.
    // A zero change count below still rolls back the entire transition.
    if (c.eventId !== undefined && !changed(storage, sqliteEvent, [c.id, c.eventId, c.eventPayload ?? null])) {
      throw new TransitionConflict("duplicate-event");
    }
    if (c.receipt && c.receipt.key !== c.intent && !changed(storage, `UPDATE _premier_transition_steps
      SET result=? WHERE id=? AND step_key=? AND result IS NULL`, [c.receipt.result, c.id, c.receipt.key])) {
      throw new TransitionConflict("duplicate-step");
    }
    if (c.intent !== undefined && !changed(storage, sqliteIntent,
      [c.id, c.intent, c.receipt?.key === c.intent ? c.receipt.result : null])) {
      throw new TransitionConflict("duplicate-step");
    }
    return next(c);
  });
}
