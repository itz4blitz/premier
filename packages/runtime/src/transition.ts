// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DoStorageAdapter } from "./schema.ts";
import { advance, classify, commitSqlite, insertState, readState } from "./transition-sqlite-write.ts";
import { TransitionConflict, alarmCursor, bounds, bytes, integer, key, next, parseAlarmCursor, remoteCommit, validate } from "./transition-validation.ts";
export { TransitionConflict } from "./transition-validation.ts";

/** One owner at a time can advance a compact execution. A claim changes only
 * the epoch. An accepted commit changes only the version and execution data. */
export interface TransitionState {
  id: string;
  epoch: number;
  version: number;
  state: Uint8Array | null;
  alarmAtMs: number | null;
}

export interface TransitionCommit {
  id: string;
  epoch: number;
  /** Expected version, before this commit. */
  version: number;
  /** Insert at epoch 1, version 1. Even an existing v0 row rejects the insert. */
  create?: true;
  state: Uint8Array;
  /** Persisted in the same transaction. Null disarms the wake. */
  alarmAtMs: number | null;
  /** Unique within this execution, across ownership changes. */
  eventId?: string;
  eventPayload?: Uint8Array;
  /** Record before invoking an external effect. */
  intent?: string;
  /** Complete a pending intent. Pair with the next intent for a chain, or
   * with the same intent for a pure calculation performed in one transition. */
  receipt?: { key: string; result: Uint8Array };
  /** On alarm delivery, require the alarm to still be armed at this version. */
  alarmToken?: number;
}

export interface TransitionStep {
  key: string;
  /** A null result identifies a pending intent. */
  result: Uint8Array | null;
}

export interface TransitionAlarm {
  id: string;
  atMs: number;
  token: number;
}

export interface TransitionStore {
  /** commit({ create: true, ... }) can persist the first state and intent together. */
  readonly supportsAtomicStart?: true;
  /** A conditional create may include a unique event and its payload. */
  readonly supportsAtomicEnqueue?: true;
  /** Create v0 if absent. Concurrent starters see the same owner and compete
   * on their first versioned write, without fencing an in-flight provider. */
  initialize(id: string): Promise<TransitionState>;
  /** Explicit takeover. Concurrent claims are serialized and only the newest
   * epoch can commit. This fences state writes, not external provider calls.
   * Hosts must route work to a single owner and use provider idempotency keys. */
  claim(id: string): Promise<TransitionState>;
  read(id: string): Promise<TransitionState | undefined>;
  commit(change: TransitionCommit): Promise<TransitionState>;
  step(id: string, key: string): Promise<TransitionStep | undefined>;
  /** Undefined for unseen events, null for an event recorded without a payload. */
  event(id: string, eventId: string): Promise<Uint8Array | null | undefined>;
  /** Read a bounded page without consuming it. Hosts must poll after restart
   * and use the token on delivery. Duplicate or stale deliveries are harmless. */
  due(nowMs: number, limit?: number): Promise<TransitionAlarm[]>;
  /** Continue a bounded scan using this store's opaque cursor. A full page
   * can be followed by an empty one. Restart without a cursor to pick up
   * newly armed alarms that sort before the current position. */
  duePage?(nowMs: number, limit: number, cursor?: string): Promise<{ alarms: TransitionAlarm[]; cursor?: string }>;
}

export const syncSqlite = new WeakMap<TransitionStore, readonly [
  TransitionStore["read"], TransitionStore["commit"], (id: string, c?: TransitionCommit) => TransitionState | undefined,
]>();
type Row = Record<string, unknown>;
const schema = (bytes: "BLOB" | "BYTEA", wr = bytes === "BLOB" ? " WITHOUT ROWID" : "") => [
  `CREATE TABLE IF NOT EXISTS _premier_transition_state ( id TEXT PRIMARY KEY NOT NULL, epoch BIGINT NOT NULL, version BIGINT NOT NULL, state ${bytes}, due BIGINT${wr ? "" : ", CHECK(epoch BETWEEN 1 AND 9007199254740991 AND version BETWEEN 0 AND 9007199254740991)"} )${wr}`,
  `CREATE INDEX IF NOT EXISTS _premier_transition_due ON _premier_transition_state (due, id) WHERE due IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS _premier_transition_events ( id TEXT NOT NULL, event_id TEXT NOT NULL, payload ${bytes}, CONSTRAINT premier_transition_event_key PRIMARY KEY(id, event_id) )${wr}`,
  `CREATE TABLE IF NOT EXISTS _premier_transition_steps ( id TEXT NOT NULL, step_key TEXT NOT NULL, result ${bytes}, CONSTRAINT premier_transition_step_key PRIMARY KEY(id, step_key) )`,
];
// RETURNING from the conflict branch observes the winner even when another
// writer created the row after this statement acquired its snapshot.
const upsert = `INSERT INTO _premier_transition_state(id,epoch,version) VALUES (?,1,0) ON CONFLICT(id) DO UPDATE SET epoch=_premier_transition_state.epoch`;
const initialize = upsert + " RETURNING *";
const claim = upsert + "+1 RETURNING *";
const step = "SELECT result FROM _premier_transition_steps WHERE id=? AND step_key=?";
const event = "SELECT payload FROM _premier_transition_events WHERE id=? AND event_id=?";
const dueSelect = "SELECT id,due,version FROM _premier_transition_state WHERE due<=?";
const dueOrder = " ORDER BY due,id LIMIT ?";
const due = dueSelect + dueOrder;
const dueAfter = dueSelect + " AND (due,id)>(?,?)" + dueOrder;

function snapshot(row: Row, id = String(row.id)): TransitionState {
  return {
    id, epoch: integer(Number(row.epoch), 1), version: integer(Number(row.version)),
    state: row.state == null ? null : bytes(row.state), alarmAtMs: row.due == null ? null : integer(Number(row.due)),
  };
}

const stepOut = (row: Row | undefined, k: string) => row && { key: k, result: row.result == null ? null : bytes(row.result) };
const eventOut = (row: Row | undefined) => row && (row.payload == null ? null : bytes(row.payload));

function alarm(row: Row): TransitionAlarm {
  return { id: String(row.id), atMs: integer(Number(row.due)), token: integer(Number(row.version), 1) };
}

// Seek to the last key even if its execution was disarmed between requests.
function alarmQuery(nowMs: number, limit: number, cursor?: string): [string, unknown[]] {
  const p = bounds(nowMs, limit ?? NaN);
  if (cursor === undefined) return [due, p];
  const { at, id } = parseAlarmCursor(cursor);
  return [dueAfter, [nowMs, at, id, limit]];
}

function alarmPage(rows: Row[], limit: number) {
  const alarms = rows.map(alarm);
  return alarms.length < limit ? { alarms } : { alarms, cursor: alarmCursor(alarms.at(-1)!.atMs, alarms.at(-1)!.id) };
}

/** Dedicated compact tables. The host schedules alarms from due(), so a
 * crash between the durable write and scheduler publication loses no deadline. */
export function createSqliteTransitionStore(storage: DoStorageAdapter): TransitionStore {
  // Resolve all four objects without reading history on an existing file.
  let ready = false;
  if (storage.canProbeSchema) {
    try {
      storage.get(`SELECT 1 FROM _premier_transition_state INDEXED BY _premier_transition_due, _premier_transition_events, _premier_transition_steps WHERE due IS NOT NULL LIMIT 0`);
      ready = true;
    } catch (error) {
      if (!(error instanceof Error) || !/^no such (table|index): _premier_transition_/.test(error.message)) throw error;
    }
  }
  if (!ready) storage.transactionSync(() => storage.exec(schema("BLOB").join(";\n")));
  const io = (id: string, c?: TransitionCommit) => {
    if (c) return validate(c), commitSqlite(storage, c);
    const row = storage.get(readState, [key(id)]);
    return row && snapshot(row, id);
  };
  const read: TransitionStore["read"] = async (id) => io(id);
  const commit: TransitionStore["commit"] = async (c) => io("", c)!;
  const store: TransitionStore = {
    supportsAtomicStart: true,
    supportsAtomicEnqueue: true,
    async initialize(id) { return snapshot(storage.get(initialize, [key(id)])!); },
    async claim(id) { return storage.transactionSync(() => snapshot(storage.get(claim, [key(id)])!)); },
    read,
    async step(id, k) { return stepOut(storage.get(step, [key(id), key(k)]), k); },
    async event(id, eventId) { return eventOut(storage.get(event, [key(id), key(eventId)])); },
    async due(nowMs, limit) { return storage.all(due, bounds(nowMs, limit)).map(alarm); },
    async duePage(nowMs, limit, cursor) {
      return alarmPage(storage.all(...alarmQuery(nowMs, limit, cursor)), limit);
    },
    commit,
  };
  return syncSqlite.set(store, [read, commit, io]), store;
}

/** Compatible with a node-postgres Pool. Use autocommit on a primary, a stable
 * search path and binary bytea decoding. Never hand back an uncommitted result. */
export interface TransitionSqlClient {
  query(sql: string, values: unknown[]): Promise<{ rows: Row[] }>;
}

function pg(sql: string): string {
  let i = 0;
  return sql.replaceAll("?", () => "$" + ++i);
}

// A checkpoint without history mutations or an alarm token has exactly
// one possible conflict. PostgreSQL rechecks the epoch and version after
// acquiring the row lock, and a stale writer gets no RETURNING row.
const pgCheckpoint = pg(advance) + " RETURNING true AS advanced";
const pgWith = (s: string) => `WITH advanced AS (${pg(s)} RETURNING id), `;
const pgInsert = pgWith(insertState) + "started AS ( INSERT INTO _premier_transition_steps(id,step_key) SELECT id,$4 FROM advanced WHERE $4::text IS NOT NULL ) ";
const pgStart = pgInsert + "SELECT true AS advanced FROM advanced";
// Keep the existing workflow start plan free of any event table access.
const pgEnqueue = pgInsert + "INSERT INTO _premier_transition_events(id,event_id,payload) SELECT id,$5,$6 FROM advanced RETURNING true AS advanced";

// Waking a wait can create an intent or record a pure result in that
// new intent. No earlier receipt needs to be found or completed. Feed
// RETURNING rows forward so a stale owner inserts nothing and a conflict
// in either history table rolls back the entire statement.
const pgAdmit = pgWith(advance) + "admitted AS ( INSERT INTO _premier_transition_events(id,event_id,payload) SELECT id,$7,$8 FROM advanced RETURNING id ) INSERT INTO _premier_transition_steps(id,step_key,result) SELECT id,$9,$10 FROM admitted RETURNING true AS advanced";

// The versioned row serializes writers. All history writes depend on its
// RETURNING row. A duplicate primary key aborts the entire statement. The
// receipt and intent CTEs always target distinct keys in the same snapshot.
const pgCommit = `WITH owner AS MATERIALIZED ( SELECT id,epoch,version,due FROM _premier_transition_state WHERE id=$1 FOR UPDATE ), advanced AS ( UPDATE _premier_transition_state SET state=$4,due=$5,version=version+1 WHERE id IN (SELECT id FROM owner WHERE epoch=$2 AND version=$3 AND ($6::bigint IS NULL OR due IS NOT NULL)) AND ($10::text IS NULL OR $10=$9::text OR EXISTS ( SELECT 1 FROM _premier_transition_steps WHERE id=$1 AND step_key=$10 AND result IS NULL)) RETURNING id ), admitted AS ( INSERT INTO _premier_transition_events(id,event_id,payload) SELECT id,$7,$8 FROM advanced WHERE $7::text IS NOT NULL ), completed AS ( UPDATE _premier_transition_steps SET result=$11 WHERE id IN (SELECT id FROM advanced) AND step_key=$10 AND $10 IS DISTINCT FROM $9 AND result IS NULL ), started AS ( INSERT INTO _premier_transition_steps(id,step_key,result) SELECT id,$9,CASE WHEN $10=$9 THEN $11::bytea END FROM advanced WHERE $9 IS NOT NULL ) SELECT epoch,version,due,EXISTS (SELECT 1 FROM advanced) AS advanced FROM owner`;

/** Set up the schema once before starting concurrent workers. On an existing
 * schema, pass { initializeSchema: false } to skip setup on every cold start.
 * Every claim and commit is one database statement, including alarm changes. */
export async function createPostgresTransitionStore(client: TransitionSqlClient,
  options?: { initializeSchema?: boolean }): Promise<TransitionStore> {
  if (options?.initializeSchema !== false) {
    for (const ddl of schema("BYTEA")) await client.query(ddl, []);
  }
  const one = async (sql: string, values: unknown[]) => (await client.query(pg(sql), values)).rows[0];
  return {
    supportsAtomicStart: true,
    supportsAtomicEnqueue: true,
    async initialize(id) { return snapshot(await one(initialize, [key(id)])); },
    async claim(id) { return snapshot(await one(claim, [key(id)])); },
    async read(id) {
      const row = await one(readState, [key(id)]);
      return row && snapshot(row, id);
    },
    async event(id, eventId) { return eventOut(await one(event, [key(id), key(eventId)])); },
    async step(id, k) { return stepOut(await one(step, [key(id), key(k)]), k); },
    async due(nowMs, limit) {
      return (await client.query(pg(due), bounds(nowMs, limit))).rows.map(alarm);
    },
    async duePage(nowMs, limit, cursor) {
      const [sql, params] = alarmQuery(nowMs, limit, cursor);
      return alarmPage((await client.query(pg(sql), params)).rows, limit);
    },
    async commit(change) {
      // A pool may defer binding until a connection is available.
      const c = remoteCommit(change);
      let row: Row | undefined;
      try {
        if (c.create) {
          row = (c.eventId === undefined
            ? await client.query(pgStart, [c.id, c.state, c.alarmAtMs, c.intent ?? null])
            : await client.query(pgEnqueue, [c.id, c.state, c.alarmAtMs, c.intent ?? null, c.eventId, c.eventPayload ?? null])).rows[0];
        } else if (c.eventId === undefined && c.intent === undefined && !c.receipt && c.alarmToken === undefined) {
          row = (await client.query(pgCheckpoint, [c.state, c.alarmAtMs, c.version + 1, c.id, c.epoch, c.version])).rows[0];
        } else if (c.alarmToken === undefined && c.eventId !== undefined && c.intent !== undefined &&
            (!c.receipt || c.receipt.key === c.intent)) {
          row = (await client.query(pgAdmit, [
            c.state, c.alarmAtMs, c.version + 1, c.id, c.epoch, c.version,
            c.eventId, c.eventPayload ?? null, c.intent, c.receipt?.result ?? null,
          ])).rows[0];
        } else {
          row = (await client.query(pgCommit, [
            c.id, c.epoch, c.version, c.state, c.alarmAtMs, c.alarmToken ?? null,
            c.eventId ?? null, c.eventPayload ?? null,
            c.intent ?? null, c.receipt?.key ?? null, c.receipt?.result ?? null,
          ])).rows[0];
        }
      } catch (error) {
        // Legacy clients may supply only the constraint. Honor table metadata when present.
        const e = error as { code?: string; table?: string; constraint?: string };
        if (e?.code === "23505") {
          if (e.constraint === "premier_transition_event_key" &&
              (e.table === undefined || e.table === "_premier_transition_events")) throw new TransitionConflict("duplicate-event");
          if (e.constraint === "premier_transition_step_key" &&
              (e.table === undefined || e.table === "_premier_transition_steps")) throw new TransitionConflict("duplicate-step");
        }
        throw error;
      }
      if (row?.advanced !== true) classify(c, row);
      return next(c);
    },
  };
}
