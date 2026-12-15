// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createGroupedPostgresTransitionStore } from "../src/postgres-group.ts";
import type { TransitionSqlClient } from "../src/transition.ts";

type Row = Record<string, unknown>;
async function fixture(reply: (params: unknown[]) => Row[], limit?: number) {
  const calls: unknown[][] = [];
  const client: TransitionSqlClient = {
    async query(_sql, params) {
      calls.push(params);
      return { rows: reply(params) };
    },
  };
  const db = await createGroupedPostgresTransitionStore(client, { initializeSchema: false, limit });
  return { db, calls };
}

const change = (id: string) => ({ id, epoch: 1, version: 4, state: Uint8Array.of(1), alarmAtMs: null, intent: "ship" });
const advanced = (id: string) => ({ id, advanced: true });
// Each transition with an intent binds eleven scalars, including in the single-write path.
function accept(params: unknown[]) {
  assert.equal(params.length % 11, 0);
  return Array.from({ length: params.length / 11 }, (_, i) => advanced(String(params[i * 11])));
}

test("grouped PostgreSQL snapshots caller-owned binary views before yielding", async () => {
  const { db, calls } = await fixture(accept);
  const buf = Buffer.from([0, 1, 2, 3, 0]);
  const input = Object.freeze({
    ...change("a"), state: buf.subarray(1, 2), eventId: "pay", eventPayload: buf.subarray(2, 3),
    receipt: Object.freeze({ key: "charge", result: buf.subarray(3, 4) }),
  });
  const a = db.commit(input);
  const b = db.commit(change("b"));
  buf.fill(99);
  const [saved] = await Promise.all([a, b]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 11), ["a", 1, 4, Uint8Array.of(1), null, null,
    "pay", Uint8Array.of(2), "ship", "charge", Uint8Array.of(3)]);
  assert.deepEqual(saved.state, Uint8Array.of(1));
});

test("grouped PostgreSQL validates its limit before touching the client", async () => {
  const client: TransitionSqlClient = { query: async () => assert.fail("unexpected schema setup") };
  for (const limit of [-1, 0, 1.5, NaN, Infinity, 257]) {
    await assert.rejects(createGroupedPostgresTransitionStore(client, { limit }), RangeError);
  }
});

test("grouped PostgreSQL bounds distinct ids for reads and commits", async () => {
  for (const limit of [1, 2, 256, undefined]) {
    const n = limit ?? 32;
    const ids = Array.from({ length: n + 1 }, (_, i) => String(i));
    const reads = await fixture(() => [], limit);
    const writes = await fixture(accept, limit);
    await Promise.all(ids.map(id => reads.db.read(id)));
    await Promise.all(ids.map(id => writes.db.commit(change(id))));
    assert.deepEqual(reads.calls.map(params => params.length), [n, 1]);
    assert.deepEqual(writes.calls.map(params => params.length / 11), [n, 1]);
  }
});

test("grouped PostgreSQL counts state, event and receipt toward the 1 MiB boundary", async () => {
  const { db, calls } = await fixture(accept);
  const max = 1024 * 1024;
  const changes = [
    { ...change("a"), state: new Uint8Array(max - 3) },
    { ...change("b"), eventId: "pay", eventPayload: Uint8Array.of(2), receipt: { key: "charge", result: Uint8Array.of(3) } },
    change("c"), change("d"), { ...change("e"), state: new Uint8Array(max + 1) }, change("f"),
  ];
  await Promise.all(changes.map(c => db.commit(c)));
  assert.deepEqual(calls.map(p => accept(p).map(row => row.id)), [["a", "b"], ["c", "d"], ["e"], ["f"]]);
});

test("grouped PostgreSQL matches reordered rows by id and allows absent reads", async () => {
  const reads = await fixture(() => [
    { id: "b", epoch: "1", version: "2", state: null, due: null },
    { id: "a", epoch: "2", version: "1", state: null, due: "10" },
  ]);
  const states = await Promise.all(["a", "missing", "b"].map(id => reads.db.read(id)));
  assert.deepEqual(states.map(s => s && [s.id, s.version, s.alarmAtMs]), [["a", 1, 10], undefined, ["b", 2, null]]);
  const { db, calls } = await fixture(() => [{ id: "b", advanced: false, epoch: 2 }, advanced("a")]);
  const [ok, stale] = await Promise.allSettled([db.commit(change("a")), db.commit(change("b"))]);
  assert.equal(ok.status, "fulfilled");
  assert.equal(ok.value.id, "a");
  assert.equal(stale.status, "rejected");
  assert.equal(stale.reason.code, "stale");
  assert.equal(calls.length, 1);
});

test("grouped PostgreSQL rejects malformed replies for every affected request without retry", async () => {
  const invalid = [[advanced("a"), advanced("other")], [advanced("a"), advanced("a")]];
  for (const rows of invalid) {
    const { db, calls } = await fixture(() => rows.map(row => ({ ...row, epoch: 1, version: 4 })));
    await Promise.all(["a", "b"].map(id => assert.rejects(db.read(id), /Unexpected PostgreSQL batch/)));
    assert.equal(calls.length, 1);
  }
  for (const rows of [...invalid, [advanced("a")], [advanced("a"), { id: "b", advanced: "true" }]]) {
    const { db, calls } = await fixture(() => rows);
    await Promise.all(["a", "b"].map(id => assert.rejects(db.commit(change(id)), /(?:Unexpected|Incomplete) PostgreSQL batch/)));
    assert.equal(calls.length, 1);
  }
});

test("grouped PostgreSQL never replays ambiguous failures or unrelated unique violations", async () => {
  const table = "_premier_transition_steps", constraint = "premier_transition_step_key";
  for (const fields of [
    {}, { code: "08006", table, constraint }, { code: "23505" }, { code: "23505", table },
    { code: "23505", constraint }, { code: "23505", table: "_premier_transition_events", constraint },
    { code: "23505", table, constraint: "premier_transition_event_key" },
  ]) {
    const error = Object.assign(new Error("write failed"), fields);
    const { db, calls } = await fixture(() => { throw error; });
    await Promise.all(["a", "b"].map(id => assert.rejects(db.commit(change(id)), (reason: unknown) => reason === error)));
    assert.equal(calls.length, 1);
  }
});

test("PostgreSQL singles honor table metadata and preserve constraint-only clients", async () => {
  const error = Object.assign(new Error("unrelated"), { code: "23505", table: "other", constraint: "premier_transition_step_key" });
  const { db } = await fixture(() => { throw error; });
  await assert.rejects(db.commit(change("a")), e => e === error);
  const legacy = await fixture(() => { throw { code: error.code, constraint: error.constraint }; });
  await assert.rejects(legacy.db.commit(change("b")), { code: "duplicate-step" });
});
