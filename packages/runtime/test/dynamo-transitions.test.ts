// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DynamoTransitionStore, type DynamoDocumentClient } from "../src/dynamo-transitions.ts";
import { TransitionConflict } from "../src/transition.ts";

type Item = Record<string, unknown>;
type Names = Record<string, string>;

// Local fixture: an in-memory table that evaluates the expression subset the store emits,
// enforces transaction atomicity and the one-action-per-item rule, and pages a sparse GSI.
class FakeDocumentClient implements DynamoDocumentClient {
  rows = new Map<string, Item>();
  pageCap = Infinity; // stand-in for the 1 MB page limit
  queries = 0;
  #k = (key: { pk: string; sk: string }) => key.pk + "\u0000" + key.sk;

  #cond(expr: string | undefined, n: Names, v: Item, it: Item | undefined): boolean {
    if (!expr) return true;
    return expr.split(" OR ").some((any) => any.split(" AND ").every((atom) => {
      let m = /^attribute_(not_)?exists\((#\w+)\)$/.exec(atom);
      if (m) return (it?.[n[m[2]!]!] === undefined) === Boolean(m[1]);
      m = /^(#\w+) (=|<=) (:\w+)$/.exec(atom);
      if (!m) throw new Error("unsupported condition " + atom);
      const left = it?.[n[m[1]!]!];
      return left !== undefined && (m[2] === "=" ? left === v[m[3]!] : (left as number) <= (v[m[3]!] as number));
    }));
  }

  #update(expr: string, n: Names, v: Item, it: Item) {
    for (const [, verb, body] of expr.matchAll(/(SET|REMOVE|ADD) (.*?)(?= (?:SET|REMOVE|ADD) |$)/g)) {
      for (const part of body!.split(/, (?![^(]*\))/)) {
        if (verb === "REMOVE") { delete it[n[part]!]; continue; }
        if (verb === "ADD") { const [a, b] = part.split(" "); it[n[a!]!] = ((it[n[a!]!] as number) ?? 0) + (v[b!] as number); continue; }
        const m = /^(#\w+) = (?:if_not_exists\((#\w+), (:\w+)\)|(:\w+))$/.exec(part);
        if (!m) throw new Error("unsupported update " + part);
        it[n[m[1]!]!] = m[4] ? v[m[4]] : it[n[m[2]!]!] ?? v[m[3]!];
      }
    }
  }

  async get(i: { Key: { pk: string; sk: string } }) {
    const it = this.rows.get(this.#k(i.Key));
    return { Item: it && structuredClone(it) };
  }

  async update(i: Parameters<DynamoDocumentClient["update"]>[0]) {
    const it = { ...(this.rows.get(this.#k(i.Key)) ?? i.Key) };
    this.#update(i.UpdateExpression, i.ExpressionAttributeNames ?? {}, i.ExpressionAttributeValues ?? {}, it);
    this.rows.set(this.#k(i.Key), it);
    return { Attributes: structuredClone(it) };
  }

  async transactWrite(i: { TransactItems: Item[] }) {
    const ops = i.TransactItems.map((t) => {
      const [kind, op] = Object.entries(t)[0] as [string, any];
      return { kind, op, key: this.#k(kind === "Put" ? op.Item : op.Key) };
    });
    assert.equal(new Set(ops.map((o) => o.key)).size, ops.length, "two actions on one item");
    const reasons = ops.map(({ op, key }) => ({
      Code: this.#cond(op.ConditionExpression, op.ExpressionAttributeNames ?? {}, op.ExpressionAttributeValues ?? {}, this.rows.get(key)) ? "None" : "ConditionalCheckFailed",
    }));
    if (reasons.some((r) => r.Code !== "None")) {
      throw Object.assign(new Error("Transaction cancelled"), { name: "TransactionCanceledException", CancellationReasons: reasons });
    }
    for (const { kind, op, key } of ops) {
      if (kind === "Put") { this.rows.set(key, structuredClone(op.Item)); continue; }
      const it = { ...this.rows.get(key)! };
      this.#update(op.UpdateExpression, op.ExpressionAttributeNames, op.ExpressionAttributeValues, it);
      this.rows.set(key, it);
    }
    return {};
  }

  async query(i: Parameters<DynamoDocumentClient["query"]>[0]) {
    this.queries++;
    assert.equal(i.KeyConditionExpression, "#d = :d AND #a <= :now");
    const index = [...this.rows.values()]
      .filter((r) => r.dueShard === i.ExpressionAttributeValues[":d"] && (r.alarmAtMs as number) <= (i.ExpressionAttributeValues[":now"] as number))
      .sort((a, b) => (a.alarmAtMs as number) - (b.alarmAtMs as number) || String(a.pk).localeCompare(String(b.pk)));
    const start = i.ExclusiveStartKey;
    if (start) {
      assert.deepEqual(start, { pk: start.pk, sk: "cell", dueShard: i.ExpressionAttributeValues[":d"], alarmAtMs: start.alarmAtMs });
      assert.equal(typeof start.alarmAtMs, "number");
    }
    // An alarm can have been consumed between pages. Continue from the key
    // even when the row is gone. This fixture breaks deadline ties by pk.
    const after = start ? index.findIndex(r =>
      (r.alarmAtMs as number) > (start.alarmAtMs as number) ||
      (r.alarmAtMs === start.alarmAtMs && String(r.pk).localeCompare(String(start.pk)) > 0)) : 0;
    const from = after < 0 ? index.length : after;
    const page = index.slice(from, from + Math.min(i.Limit, this.pageCap));
    const last = page.at(-1);
    const more = from + page.length < index.length;
    return {
      Items: page.map((r) => ({ pk: r.pk, sk: r.sk, dueShard: r.dueShard, alarmAtMs: r.alarmAtMs, version: r.version })),
      LastEvaluatedKey: more && last ? { pk: last.pk, sk: last.sk, dueShard: last.dueShard, alarmAtMs: last.alarmAtMs } : undefined,
    };
  }
}

const b = (...n: number[]) => new Uint8Array(n);
const setup = () => { const client = new FakeDocumentClient(); return { client, store: new DynamoTransitionStore({ client, tableName: "t" }) }; };
const conflict = (code: string) => (e: unknown) => e instanceof TransitionConflict && (e as { code: string }).code === code;

test("atomic start writes the first state, deadline and intent in a single request", async t => {
  const { client, store } = setup();
  assert.equal(store.supportsAtomicStart, true);
  const tx = t.mock.method(client, "transactWrite");
  const update = t.mock.method(client, "update");
  const get = t.mock.method(client, "get");
  const start = { create: true as const, id: "job", epoch: 1, version: 0, state: b(1), alarmAtMs: 50 };
  const first = await store.commit({ ...start, intent: "charge" });
  assert.equal(tx.mock.callCount(), 1);
  assert.equal(update.mock.callCount() + get.mock.callCount(), 0);
  assert.deepEqual(first, { id: "job", epoch: 1, version: 1, state: b(1), alarmAtMs: 50 });
  assert.deepEqual(await store.read("job"), first);
  assert.deepEqual(await store.step("job", "charge"), { key: "charge", result: null });
  await store.commit({ ...start, id: "waiting", alarmAtMs: null });
  assert.deepEqual(await store.due(50), [{ id: "job", token: 1, atMs: 50 }]);
  assert.equal(client.rows.get("c#waiting\u0000cell")!.dueShard, undefined);
  await assert.rejects(store.commit({ ...start, intent: "charge" }), conflict("stale"));
  await store.commit({ ...first, state: b(2), receipt: { key: "charge", result: b(9) }, alarmAtMs: null });
  assert.deepEqual(await store.due(50), []);
});

test("atomic start rolls back on an existing v0 cell or a conflicting intent", async () => {
  const { client, store } = setup();
  const existing = await store.initialize("job");
  const start = { ...existing, create: true as const, intent: "charge", state: b(1), alarmAtMs: 50 };
  await assert.rejects(store.commit(start), conflict("stale"));
  assert.deepEqual(await store.read("job"), existing);
  assert.equal(await store.step("job", "charge"), undefined);
  client.rows.set("c#orphan\u0000s#charge", { pk: "c#orphan", sk: "s#charge", result: b(3) });
  await assert.rejects(store.commit({ ...start, id: "orphan" }), conflict("duplicate-step"));
  assert.equal(await store.read("orphan"), undefined);
  assert.deepEqual(await store.step("orphan", "charge"), { key: "charge", result: b(3) });
  assert.deepEqual(await store.due(50), []);
});

test("initialization preserves the owner when a concurrent start already committed", async () => {
  const { store } = setup();
  const [first, other] = await Promise.all([store.initialize("job"), store.initialize("job")]);
  assert.deepEqual(first, other);
  const running = await store.commit({ ...first, state: b(1), intent: "charge", alarmAtMs: 123 });
  assert.deepEqual(await store.initialize("job"), running);
  const complete = await store.commit({ ...running, state: b(2), receipt: { key: "charge", result: b(9) }, alarmAtMs: null });
  assert.equal(complete.version, 2);
  assert.deepEqual(await store.initialize("job"), complete);
});

test("claim creates an empty v0 row and bumps epoch", async () => {
  const { store } = setup();
  assert.equal(await store.read("a"), undefined);
  assert.deepEqual(await store.claim("a"), { id: "a", epoch: 1, version: 0, state: null, alarmAtMs: null });
  assert.equal((await store.claim("a")).epoch, 2);
  assert.deepEqual(await store.read("a"), { id: "a", epoch: 2, version: 0, state: null, alarmAtMs: null });
});

test("commit bumps version, rewrites alarm, and fences stale epoch and version", async () => {
  const { store, client } = setup();
  const { epoch } = await store.claim("a");
  const s1 = await store.commit({ id: "a", epoch, version: 0, state: b(1), alarmAtMs: 50 });
  assert.deepEqual(s1, { id: "a", epoch, version: 1, state: b(1), alarmAtMs: 50 });
  assert.deepEqual(await store.read("a"), s1);
  await assert.rejects(store.commit({ id: "a", epoch, version: 0, state: b(2), alarmAtMs: null }), conflict("stale"));
  await store.claim("a");
  await assert.rejects(store.commit({ id: "a", epoch, version: 1, state: b(2), alarmAtMs: null }), conflict("stale"));
  await assert.rejects(store.commit({ id: "never", epoch: 1, version: 0, state: b(), alarmAtMs: null }), conflict("stale"));
  const s2 = await store.commit({ id: "a", epoch: epoch + 1, version: 1, state: b(3), alarmAtMs: null });
  assert.equal(s2.alarmAtMs, null);
  assert.equal(client.rows.get("c#a\u0000cell")!.dueShard, undefined, "cleared alarm leaves the sparse index");
});

for (const kind of ["ArrayBuffer", "Uint8Array", "Buffer", "foreign ArrayBuffer", "foreign Uint8Array"]) {
  test(`state, event and receipt reads detach bytes from SDK ${kind} values`, async () => {
    const { store, client } = setup();
    const initial = await store.initialize("a");
    await store.commit({ ...initial, state: b(1, 2), eventId: "ev", eventPayload: b(3, 4),
      intent: "k", receipt: { key: "k", result: b(5, 6) } });

    // Keep the SDK response bytes alive separately from the fixture's durable rows.
    const get = client.get.bind(client);
    const sdk: Uint8Array[] = [];
    client.get = async request => {
      const response = await get(request);
      const item = response.Item!;
      for (const field of ["state", "payload", "result"]) {
        const raw = item[field];
        if (!(raw instanceof Uint8Array)) continue;
        const foreign = kind.startsWith("foreign ");
        const bare = kind.endsWith("ArrayBuffer");
        const bytes = bare ? raw : b(99, ...raw, 99);
        const source: Uint8Array = foreign ? runInNewContext("new Uint8Array(bytes)", { bytes }) : bytes;
        const view = bare ? source : kind === "Buffer"
          ? Buffer.from(source.buffer, 1, raw.length) : source.subarray(1, -1);
        sdk.push(view);
        item[field] = bare ? view.buffer : view;
      }
      return response;
    };
    const read = async () => [
      (await store.read("a"))!.state!, (await store.event("a", "ev"))!, (await store.step("a", "k"))!.result!,
    ];
    const expected = [b(1, 2), b(3, 4), b(5, 6)];
    const received = await read();
    assert.deepEqual(received, expected);
    for (const bytes of received) bytes[0] = 0;
    assert.deepEqual(sdk.map(bytes => new Uint8Array(bytes)), expected);
    for (const bytes of sdk) bytes[1] = 0;
    assert.deepEqual(received, [b(0, 2), b(0, 4), b(0, 6)]);
    assert.deepEqual(await read(), expected);
  });
}

test("events are exactly-once and a failed commit writes nothing", async () => {
  const { store } = setup();
  const { epoch } = await store.claim("a");
  await store.commit({ id: "a", epoch, version: 0, state: b(1), alarmAtMs: null, eventId: "ev", eventPayload: b(9) });
  await assert.rejects(store.commit({ id: "a", epoch, version: 1, state: b(2), alarmAtMs: null, eventId: "ev" }), conflict("duplicate-event"));
  assert.equal((await store.read("a"))!.version, 1, "transaction rolled back");
});

test("a DynamoDB cancellation prioritizes the cell, then the event, then step conflicts", async t => {
  const { store, client } = setup();
  const read = t.mock.method(client, "get");
  const first = { id: "mixed", epoch: 1, version: 0, alarmAtMs: null,
    state: b(1), eventId: "approved", intent: "charge" };
  const state = await store.commit({ ...first, create: true });
  await assert.rejects(store.commit(first), conflict("stale"));
  const again = { ...first, version: state.version };
  await assert.rejects(store.commit(again), conflict("duplicate-event"));
  await assert.rejects(store.commit({ ...again, eventId: "second" }), conflict("duplicate-step"));
  await assert.rejects(store.commit({ ...again, eventId: "second", intent: "ship",
    receipt: { key: "missing", result: b(2) } }), conflict("duplicate-step"));
  assert.equal(read.mock.callCount(), 0, "ordinary conflicts need no consistent reread");
  await assert.rejects(store.commit({ ...again, alarmToken: state.version }), conflict("stale-alarm"));
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(await store.read(first.id), state);
  assert.equal(await store.event(first.id, "second"), undefined);
  assert.equal(await store.step(first.id, "ship"), undefined);
});

test("step intents and receipts", async () => {
  const { store } = setup();
  const { epoch } = await store.claim("a");
  const commit = (version: number, extra: object) => store.commit({ id: "a", epoch, version, state: b(), alarmAtMs: null, ...extra });
  await assert.rejects(commit(0, { receipt: { key: "k", result: b(7) } }), conflict("duplicate-step"), "receipt needs a pending intent");
  await commit(0, { intent: "k" });
  assert.deepEqual(await store.step("a", "k"), { key: "k", result: null });
  await assert.rejects(commit(1, { intent: "k" }), conflict("duplicate-step"));
  // Receipt for k chained with the next intent m, atomically.
  await commit(1, { receipt: { key: "k", result: b(7) }, intent: "m" });
  assert.deepEqual(await store.step("a", "k"), { key: "k", result: b(7) });
  assert.deepEqual(await store.step("a", "m"), { key: "m", result: null });
  await assert.rejects(commit(2, { receipt: { key: "k", result: b(8) } }), conflict("duplicate-step"));
  // Same key: a pure calculation recorded in one Put (the fixture asserts one action per item).
  await commit(2, { intent: "j", receipt: { key: "j", result: b(1) } });
  assert.deepEqual(await store.step("a", "j"), { key: "j", result: b(1) });
  assert.equal(await store.step("a", "missing"), undefined);
  assert.equal((await store.read("a"))!.version, 3);
});

test("events read back, and keys past the sort-key byte limit are hashed", async () => {
  const { store, client } = setup();
  const { epoch } = await store.claim("a");
  const long = "\u4e00".repeat(512); // 1536 UTF-8 bytes
  await store.commit({ id: "a", epoch, version: 0, state: b(), alarmAtMs: null, eventId: long, intent: long });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(long));
  const hex = Buffer.from(digest).toString("hex");
  // A worker must find rows written by the original Web Crypto encoder.
  assert.ok(client.rows.has("c#a\0hash#e#" + hex));
  assert.ok(client.rows.has("c#a\0hash#s#" + hex));
  const literal = "#" + hex;
  await store.commit({ id: "a", epoch, version: 1, state: b(), alarmAtMs: null, eventId: literal, eventPayload: b(4), intent: literal });
  assert.equal(await store.event("a", long), null);
  assert.deepEqual(await store.event("a", literal), b(4));
  assert.deepEqual(await store.step("a", literal), { key: literal, result: null });
  assert.equal(await store.event("a", "nope"), undefined);
  assert.deepEqual(await store.step("a", long), { key: long, result: null });
  await assert.rejects(store.commit({ id: "a", epoch, version: 2, state: b(), alarmAtMs: null, eventId: long }), conflict("duplicate-event"));
  await assert.rejects(store.claim(""), TypeError);
  await assert.rejects(store.due(0, 1025), RangeError);
});

test("due pages the sparse index and alarm tokens fence fired alarms", async () => {
  const { store, client } = setup();
  for (const [i, id] of ["a", "b", "c", "d", "e"].entries()) {
    const { epoch } = await store.claim(id);
    await store.commit({ id, epoch, version: 0, state: b(), alarmAtMs: 10 * (i + 1) });
  }
  client.pageCap = 2;
  assert.deepEqual((await store.due(35)).map((a) => [a.id, a.token, a.atMs]), [["a", 1, 10], ["b", 1, 20], ["c", 1, 30]]);
  assert.equal(client.queries, 2, "followed LastEvaluatedKey");
  assert.deepEqual((await store.due(1000, 4)).map((a) => a.id), ["a", "b", "c", "d"]);

  const [alarm] = await store.due(10);
  await store.commit({ id: "a", epoch: 1, version: 1, state: b(), alarmAtMs: 99, alarmToken: alarm!.token });
  assert.deepEqual((await store.due(99)).find((x) => x.id === "a"), { id: "a", atMs: 99, token: 2 });
  // Redelivering the fired alarm is stale-alarm, not a double fire.
  await assert.rejects(store.commit({ id: "a", epoch: 1, version: 1, state: b(), alarmAtMs: null, alarmToken: 1 }), conflict("stale-alarm"));
  await store.commit({ id: "a", epoch: 1, version: 2, state: b(), alarmAtMs: null });
  // Token matches the version but the alarm was disarmed.
  await assert.rejects(store.commit({ id: "a", epoch: 1, version: 3, state: b(), alarmAtMs: null, alarmToken: 3 }), conflict("stale-alarm"));
  // A new owner fences the old one before alarm checks.
  await store.claim("b");
  await assert.rejects(store.commit({ id: "b", epoch: 1, version: 1, state: b(), alarmAtMs: null, alarmToken: 1 }), conflict("stale"));
  assert.deepEqual((await store.due(1000)).map((a) => a.id), ["b", "c", "d", "e"]);
});

test("duePage resumes tied GSI deadlines after a consumed alarm and across SDK pages", async () => {
  const client = new FakeDocumentClient();
  const opts = { client, tableName: "jobs", dueIndexName: "alarms", dueShard: "west" };
  const store = new DynamoTransitionStore(opts);
  for (const id of ["a", "b", "c", "d", "future"]) {
    const initial = await store.claim(id);
    await store.commit({ ...initial, state: b(), alarmAtMs: id === "future" ? 51 : 50 });
  }
  client.pageCap = 1;
  const first = await store.duePage(50, 2);
  assert.deepEqual(first.alarms.map(a => a.id), ["a", "b"]);
  assert.ok(first.cursor);
  assert.equal(client.queries, 2);
  await store.commit({ id: "b", version: 1, epoch: 1, state: b(), alarmAtMs: null, alarmToken: 1 });
  const resumed = await new DynamoTransitionStore(opts).duePage(50, 2, first.cursor);
  assert.deepEqual(resumed, { alarms: [
    { id: "c", token: 1, atMs: 50 },
    { id: "d", token: 1, atMs: 50 },
  ] });
  assert.equal(client.queries, 4);
  assert.deepEqual((await store.due(50, 2)).map(a => a.id), ["a", "c"]);
});

test("duePage rejects malformed and out-of-scope cursors before calling DynamoDB", async () => {
  const { client, store } = setup();
  for (const bad of [
    "", "{", "null", "{}", "[]", "x".repeat(25_001),
    ...[
      ["other", "due", "due", "a", 1], ["t", "other", "due", "a", 1], ["t", "due", "other", "a", 1],
      ["t", "due", "due", "", 1], ["t", "due", "due", "a", -1], ["t", "due", "due", "a", 1.5],
      ["t", "due", "due", "a", "1"], ["t", "due", "due", "a", 1, "extra"],
    ].map(v => Buffer.from(JSON.stringify(v)).toString("base64url")),
  ]) {
    await assert.rejects(store.duePage(10, 2, bad), /Invalid alarm cursor/);
  }
  await assert.rejects(store.duePage(10, 0), RangeError);
  assert.equal(client.queries, 0);
});

test("non-condition transaction failures pass through", async () => {
  const { store, client } = setup();
  const { epoch } = await store.claim("a");
  client.transactWrite = async () => { throw Object.assign(new Error("busy"), { name: "TransactionCanceledException", CancellationReasons: [{ Code: "TransactionConflict" }] }); };
  await assert.rejects(store.commit({ id: "a", epoch, version: 0, state: b(), alarmAtMs: null }), /busy/);
});
