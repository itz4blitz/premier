// SPDX-License-Identifier: MIT OR Apache-2.0
import { createPostgresTransitionStore, type TransitionCommit, type TransitionSqlClient,
  type TransitionState, type TransitionStore } from "./transition.ts";
import { classify } from "./transition-sqlite-write.ts";
import { bytes, integer, key, next, remoteCommit } from "./transition-validation.ts";

type Row = Record<string, unknown>;
type Entry<T> = { input: T; done: PromiseWithResolvers<TransitionState | undefined> };

// Collect only requests already available in this microtask. A second request
// for the same id starts another group. No shared cache survives a flush.
function batch<T>(limit: number, flush: (group: Map<string, Entry<T>>) => Promise<void>) {
  let pending: Map<string, Entry<T>> | undefined;
  let size = 0;
  return (id: string, input: T, weight = 0) => {
    if (!pending || pending.size >= limit || pending.has(id) || size + weight > 1024 * 1024) {
      const group = pending = new Map<string, Entry<T>>();
      size = 0;
      queueMicrotask(() => {
        if (group === pending) pending = undefined;
        flush(group).catch(error => {
          for (const { done } of group.values()) done.reject(error);
        });
      });
    }
    const done = Promise.withResolvers<TransitionState | undefined>();
    pending.set(id, { input, done });
    size += weight;
    return done.promise;
  };
}

const create = `INSERT INTO _premier_transition_state(id,epoch,version,state,due)
  SELECT id,1,1,state,due FROM changes ORDER BY id
  ON CONFLICT(id) DO NOTHING RETURNING id`;

// Lock rows in id order. Only rows returned by the conditional write can
// contribute history. The receipt and the new intent never target the same
// step row unless they describe a pure calculation, which is one INSERT.
const update = `UPDATE _premier_transition_state s SET state=c.state, due=c.due, version=s.version+1
  FROM changes c JOIN owners o ON o.id=c.id
  WHERE s.id=c.id AND o.epoch=c.epoch AND o.version=c.version
    AND (c.token IS NULL OR o.due IS NOT NULL)
    AND (c.receipt IS NULL OR c.receipt=c.intent OR EXISTS (
      SELECT 1 FROM _premier_transition_steps WHERE id=c.id AND step_key=c.receipt AND result IS NULL))
  RETURNING s.id`;
const owners = `owners AS MATERIALIZED (
  SELECT s.id,s.epoch,s.version,s.due FROM _premier_transition_state s
    JOIN changes c ON c.id=s.id ORDER BY s.id FOR UPDATE OF s
),`;
const types = ["text", "bigint", "bigint", "bytea", "bigint", "bigint", "text", "bytea", "text", "text", "bytea"];
function statement(count: number, inserting: boolean) {
  let n = 0;
  const values = Array.from({ length: count }, () => "(" + types.map(t => "$" + ++n + "::" + t).join(",") + ")");
  return `WITH changes(id,epoch,version,state,due,token,event,payload,intent,receipt,result) AS (
    VALUES ${values.join(",")}
  ), ${inserting ? "" : owners}
  advanced AS (${inserting ? create : update}),
  applied AS (SELECT c.* FROM changes c JOIN advanced USING(id)),
  admitted AS (
    INSERT INTO _premier_transition_events(id,event_id,payload)
      SELECT id,event,payload FROM applied WHERE event IS NOT NULL
  ), completed AS (
    UPDATE _premier_transition_steps s SET result=a.result FROM applied a
      WHERE s.id=a.id AND s.step_key=a.receipt AND a.receipt IS DISTINCT FROM a.intent AND s.result IS NULL
  ), started AS (
    INSERT INTO _premier_transition_steps(id,step_key,result)
      SELECT id,intent,CASE WHEN receipt=intent THEN result END FROM applied WHERE intent IS NOT NULL
  )
  SELECT c.id,a.id IS NOT NULL AS advanced${inserting ? "" : ",o.epoch,o.version,o.due"}
    FROM changes c LEFT JOIN advanced a ON a.id=c.id
    ${inserting ? "" : "LEFT JOIN owners o ON o.id=c.id"}`;
}

// Require the table as well as the constraint before splitting a failed group.
// A client that omits either field receives the original database error.
function historyConflict(error: unknown) {
  const e = error as { code?: string; table?: string; constraint?: string } | null;
  return e?.code === "23505" && (
    (e.table === "_premier_transition_events" && e.constraint === "premier_transition_event_key") ||
    (e.table === "_premier_transition_steps" && e.constraint === "premier_transition_step_key"));
}

function byId<T>(group: Map<string, Entry<T>>, rows: Row[], writes = false) {
  const found = new Map<string, Row>();
  for (const row of rows) {
    if (typeof row.id !== "string" || !group.has(row.id) || found.has(row.id) ||
        (writes && typeof row.advanced !== "boolean")) throw new Error("Unexpected PostgreSQL batch row");
    found.set(row.id, row);
  }
  if (writes && found.size !== group.size) throw new Error("Incomplete PostgreSQL batch");
  return found;
}

/**
 * Opt in to sharing one PostgreSQL statement across independent executions.
 * Supply an autocommit client on a primary, using the default text equality.
 * Await writes before reading their results, changing owners or closing the pool.
 */
export async function createGroupedPostgresTransitionStore(client: TransitionSqlClient,
  options: { limit?: number; initializeSchema?: boolean } = {}): Promise<TransitionStore> {
  const limit = options.limit ?? 32;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError("Expected a group size from 1 to 256");
  const store = await createPostgresTransitionStore(client, options);
  if (limit === 1) return store;

  const read = batch<string>(limit, async group => {
    if (group.size === 1) {
      const [id, entry] = group.entries().next().value!;
      entry.done.resolve(store.read(id));
      return;
    }
    const ids = [...group.keys()];
    const sql = "SELECT id,epoch,version,state,due FROM _premier_transition_state WHERE id IN (" +
      ids.map((_, i) => "$" + (i + 1)).join(",") + ")";
    const found = byId(group, (await client.query(sql, ids)).rows);
    for (const [id, { done }] of group) {
      const row = found.get(id);
      done.resolve(row && { id, epoch: integer(Number(row.epoch), 1), version: integer(Number(row.version)),
        state: row.state == null ? null : bytes(row.state), alarmAtMs: row.due == null ? null : integer(Number(row.due)) });
    }
  });

  function writes(inserting: boolean) {
    return batch<TransitionCommit>(limit, async group => {
      const individual = () => {
        for (const { input, done } of group.values()) done.resolve(store.commit(input));
      };
      if (group.size === 1) return individual();
      const params: unknown[] = [];
      for (const { input: c } of group.values()) {
        params.push(c.id, c.epoch, c.version, c.state, c.alarmAtMs, c.alarmToken ?? null, c.eventId ?? null,
          c.eventPayload ?? null, c.intent ?? null, c.receipt?.key ?? null, c.receipt?.result ?? null);
      }
      let rows: Row[];
      try {
        rows = (await client.query(statement(group.size, inserting), params)).rows;
      } catch (error) {
        // A history uniqueness violation aborts the entire statement. Split
        // only that confirmed rollback. Never replay an ambiguous commit.
        if (historyConflict(error)) return individual();
        throw error;
      }
      const found = byId(group, rows, true);
      for (const [id, { input, done }] of group) {
        const row = found.get(id)!;
        if (row.advanced) done.resolve(next(input));
        else {
          try { classify(input, row); } catch (error) { done.reject(error); }
        }
      }
    });
  }
  const insert = writes(true), advance = writes(false);
  return {
    ...store,
    async read(id) { return read(key(id), id); },
    async commit(input) {
      const c = remoteCommit(input);
      const weight = c.state.byteLength + (c.eventPayload?.byteLength ?? 0) + (c.receipt?.result.byteLength ?? 0);
      return (await (c.create ? insert : advance)(c.id, c, weight))!;
    },
  };
}
