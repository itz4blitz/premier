// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { load } from "./helpers.ts";
import { createInbox } from "../../../examples/portable-inbox/inbox.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../../../packages/runtime/src/transition-driver.ts";

async function fixture(t: test.TestContext, source: string, globals: Record<string, unknown> = {}) {
  const { Order } = await load(source, globals);
  const root = mkdtempSync(join(tmpdir(), "premier-inbox-"));
  const clock = { ms: 100 };
  const now = () => clock.ms;
  function open() {
    const a = openNodeSqliteStorage(join(root, "workflow.db"));
    const b = openNodeSqliteStorage(join(root, "inbox.db"));
    const executions = createSqliteTransitionStore(a);
    const queue = createSqliteTransitionStore(b);
    const worker = createTransitionWorker({ store: executions, workflows: [Order], now });
    const inbox = createInbox({ worker, executions, queue, now, retryMs: 10 });
    return { executions, queue, worker, inbox, close() { a.close(); b.close(); } };
  }
  let current = open();
  t.after(() => {
    current.close();
    rmSync(root, { recursive: true, force: true });
  });
  await current.worker.start("o", Order.name, {});
  return { ...current, clock, reopen() { current.close(); return current = open(); } };
}

const receive = `
  export const Order = premier.durable({name:"order"}, async ctx => {
    const a = await ctx.waitEvent("first", "go");
    const b = await ctx.waitEvent("second", "go");
    return a.amount * 10 + b.amount;
  });
`;

test("a pending duplicate and uncontended ack reuse the durable queue snapshot", async t => {
  const f = await fixture(t, receive);
  const read = f.queue.read.bind(f.queue), event = f.queue.event.bind(f.queue);
  const inspect = f.worker.inspect.bind(f.worker);
  let reads = 0, lookups = 0, inspections = 0;
  f.queue.read = id => { reads++; return read(id); };
  f.queue.event = (id, key) => { lookups++; return event(id, key); };
  f.worker.inspect = id => { inspections++; return inspect(id); };
  assert.equal(await f.inbox.send("o", "a", "go", { amount: 4 }), "accepted");
  assert.equal(await f.inbox.send("o", "a", "go", { amount: 4 }), "duplicate");
  await assert.rejects(f.inbox.send("o", "a", "other", { amount: 4 }), /Conflicting/);
  await assert.rejects(f.inbox.send("o", "a", "go", { amount: 5 }), /Conflicting/);
  assert.equal(lookups, 0);
  reads = 0;
  assert.equal(await f.inbox.pump("o"), "delivered");
  assert.equal(reads, 1);
  assert.equal(await f.inbox.send("o", "a", "go", { amount: 4 }), "duplicate");
  assert.equal(lookups, 1);
  inspections = 0;
  assert.equal(await f.inbox.send("o", "b", "go", { amount: 2 }), "accepted");
  assert.equal(inspections, 1);
  assert.equal(await f.inbox.pump("o"), "delivered");
  assert.equal((await f.worker.inspect("o")).result, 42);
});

test("a stale ack reloads a rival's reservation without consuming the next same-name message", async t => {
  const f = await fixture(t, receive);
  await f.inbox.send("o", "a", "go", { amount: 4 });
  await f.inbox.send("o", "b", "go", { amount: 2 });
  const commit = f.queue.commit.bind(f.queue);
  const event = f.executions.event.bind(f.executions);
  let interrupted = false;
  f.queue.commit = async c => {
    if (!interrupted && await event("o", "a")) {
      interrupted = true;
      assert.equal(await f.inbox.pump("o"), "delivered");
      const advance = f.executions.commit.bind(f.executions);
      f.executions.commit = async () => { throw Error("paused after reservation"); };
      await assert.rejects(f.inbox.pump("o"), /paused after reservation/);
      f.executions.commit = advance;
    }
    return commit(c);
  };
  assert.equal(await f.inbox.pump("o"), "delivered");
  assert.equal(interrupted, true);
  assert.equal(await event("o", "b"), undefined);
  const cold = f.reopen();
  assert.equal(await cold.inbox.pump("o"), "delivered");
  assert.equal((await cold.worker.inspect("o")).result, 42);
});

test("first send atomically records its identity, deadline and pending entry under contention", async t => {
  const f = await fixture(t, receive);
  assert.equal(f.queue.supportsAtomicEnqueue, true);
  const commit = f.queue.commit.bind(f.queue);
  let writes = 0;
  f.queue.commit = async c => {
    const row = await commit(c);
    writes++;
    return row;
  };
  f.queue.initialize = async () => assert.fail("unexpected empty inbox commit");
  const outcomes = await Promise.all([1, 2].map(() => f.inbox.send("o", "a", "go", { amount: 4 })));
  assert.deepEqual(outcomes.sort(), ["accepted", "duplicate"]);
  assert.equal(writes, 1);
  const cold = f.reopen();
  assert.ok(await cold.queue.event("o", "a"));
  assert.deepEqual(await cold.queue.due(100), [{ id: "o", token: 1, atMs: 100 }]);
  assert.equal(await cold.inbox.pump("o"), "delivered");
  assert.equal(await cold.inbox.pump("o"), "empty");
});

test("an adapter without atomic enqueue retains the original two-commit fallback", async t => {
  const f = await fixture(t, receive);
  const inbox = createInbox({ ...f, queue: { ...f.queue, supportsAtomicEnqueue: undefined } });
  assert.equal(await inbox.send("o", "a", "go", 1), "accepted");
  assert.equal(await inbox.send("o", "a", "go", 1), "duplicate");
  assert.ok(await f.queue.event("o", "a"));
});

test("a crash after event consumption but before inbox ack cannot steal the next same-name wait", async t => {
  const f = await fixture(t, receive);
  await f.inbox.send("o", "a", "go", { amount: 4 });
  await f.inbox.send("o", "b", "go", { amount: 2 });
  const commit = f.queue.commit.bind(f.queue);
  f.queue.commit = async c => {
    if (await f.executions.event("o", "a")) throw Error("ack interrupted");
    return commit(c);
  };
  await assert.rejects(f.inbox.pump("o"), /ack interrupted/);
  assert.ok(await f.executions.event("o", "a"));
  assert.equal(await f.executions.event("o", "b"), undefined);
  f.clock.ms += 11;
  const cold = f.reopen();
  for (let i = 0; i < 2; i++) {
    const { outcomes } = await cold.inbox.pollPage();
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].outcome.status, "fulfilled");
  }
  assert.equal((await cold.worker.inspect("o")).result, 42);
  assert.deepEqual(await cold.queue.due(f.clock.ms), []);
});

test("a crash before event consumption leaves a durable retry on the independent inbox", async t => {
  const f = await fixture(t, receive);
  await f.inbox.send("o", "a", "go", { amount: 1 });
  const commit = f.executions.commit.bind(f.executions);
  f.executions.commit = async c => {
    if (c.eventId) throw Error("admission interrupted");
    return commit(c);
  };
  await assert.rejects(f.inbox.pump("o"), /admission interrupted/);
  const cold = f.reopen();
  assert.equal(await cold.executions.event("o", "a"), undefined);
  assert.equal((await cold.inbox.pollPage()).outcomes.length, 0);
  f.clock.ms += 10;
  assert.equal((await cold.inbox.pollPage()).outcomes[0].outcome.status, "fulfilled");
  assert.ok(await cold.executions.event("o", "a"));
  assert.equal((await cold.worker.inspect("o")).event, "go");
});

test("a send during a provider call preserves its version, result and key across competing pumps", async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<number>();
  const keys: string[] = [];
  const f = await fixture(t, `
    export const Order = premier.durable({name: "order"}, async ctx => {
      await ctx.waitEvent("gate");
      const a = await ctx.step("charge", s => charge(s.idempotencyKey));
      const b = await ctx.waitEvent("go");
      return a + b;
    });
  `, { charge(key: string) { keys.push(key); entered.resolve(); return release.promise; } });
  await f.inbox.send("o", "a", "gate", 1);
  const work = f.inbox.pump("o");
  await entered.promise;
  try {
    const before = await f.worker.inspect("o");
    await f.inbox.send("o", "b", "go", 2);
    assert.deepEqual(await f.worker.inspect("o"), before);
  } finally {
    release.resolve(40);
  }
  await work;
  const pumps = await Promise.allSettled([f.inbox.pump("o"), f.inbox.pump("o")]);
  assert.ok(pumps.some(p => p.status === "fulfilled" && p.value === "delivered"));
  assert.equal((await f.worker.inspect("o")).result, 42);
  assert.equal(keys.length, 1);
  assert.ok((await f.executions.step("o", keys[0]))?.result);
  assert.deepEqual(await f.queue.due(Number.MAX_SAFE_INTEGER), []);
});

test("a pending queue rejects excess messages without recording the rejected ID", async t => {
  const f = await fixture(t, receive);
  for (let i = 0; i < 63; i++) await f.inbox.send("o", String(i), i < 2 ? "go" : "unmatched", { amount: 1 });
  await assert.rejects(f.inbox.send("o", "extra", "go", 2));
  assert.equal(await f.queue.event("o", "extra"), undefined);
  assert.equal(await f.inbox.send("o", "1", "go", { amount: 1 }), "duplicate");
  await f.inbox.pump("o");
  assert.equal(await f.inbox.send("o", "extra", "go", 2), "accepted");
  await f.inbox.pump("o");
  assert.equal((await f.worker.inspect("o")).result, 11);
  assert.equal(await f.inbox.pump("o"), "terminal");
  assert.ok(await f.queue.event("o", "extra"));
  assert.equal(await f.executions.event("o", "extra"), undefined);
  assert.deepEqual(await f.queue.due(Number.MAX_SAFE_INTEGER), []);
});

test("a full backlog of early arrivals cannot block the event needed to advance", async t => {
  const f = await fixture(t, receive);
  for (let i = 0; i < 63; i++) await f.inbox.send("o", String(i), "later", 1);
  await assert.rejects(f.inbox.send("o", "blocked", "later", 1), /Inbox is full/);
  for (const eventId of ["a", "b"]) {
    assert.equal(await f.inbox.send("o", eventId, "go", { amount: 4 }), "accepted");
    assert.equal(await f.inbox.pump("o"), "delivered");
  }
  assert.equal((await f.worker.inspect("o")).result, 44);
});

test("space for reservation and the current wait survives the byte limit", async t => {
  const f = await fixture(t, receive);
  const block = new Uint8Array(64 * 1024 - 128);
  for (let i = 0; i < 3; i++) await f.inbox.send("o", String(i), "later", block);
  await assert.rejects(f.inbox.send("o", "later", "later", block));
  await assert.rejects(f.inbox.send("o", "huge", "go", new Uint8Array(65536)));
  const key = "e".repeat(512);
  assert.equal(await f.inbox.send("o", key, "go", { amount: 4, blob: block.subarray(1000) }), "accepted");
  assert.equal(await f.inbox.pump("o"), "delivered");
  assert.ok(await f.executions.event("o", key));
});

test("one queue scan keeps a fixed cutoff as deferred messages are rescheduled", async t => {
  const f = await fixture(t, receive);
  await f.worker.start("p", "order", {});
  for (const id of ["o", "p"]) await f.inbox.send(id, "later", "later", 0);
  const first = await f.inbox.pollPage(1);
  assert.ok(first.cursor);
  f.clock.ms += 20;
  const second = await f.inbox.pollPage(1, first.cursor);
  assert.equal(second.outcomes.length, 1);
  assert.notEqual(first.outcomes[0].id, second.outcomes[0].id);
  if (second.cursor) assert.equal((await f.inbox.pollPage(1, second.cursor)).outcomes.length, 0);
  assert.equal((await f.inbox.pollPage(1)).outcomes[0].id, first.outcomes[0].id);
});
