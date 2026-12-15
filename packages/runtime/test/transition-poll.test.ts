// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { load } from "../../../tests/e2e/runtime/helpers.ts";
import { createTestRuntime } from "../../testing/src/index.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../src/transition-driver.ts";

async function setup(t: TestContext, provider: (id: string) => Promise<string> = async id => id) {
  const rt = await createTestRuntime();
  t.after(() => rt.close());
  const store = createSqliteTransitionStore(rt.storage);
  const { Job } = await load(`
    export const Job = premier.durable({ name: "poll" }, async (ctx, id) => {
      await ctx.sleep("due", 0);
      return await ctx.step("effect", () => provider(id));
    });
  `, { provider });
  let now = 10;
  const worker = createTransitionWorker({ store, workflows: [Job], now: () => now });
  const start = (id: string) => worker.start(id, Job.name, id);
  const poll = async () => {
    const page = await worker.poll(1);
    assert.equal(page.length, 1);
    const { wake, outcome } = page[0];
    assert.equal(outcome.status, "fulfilled");
    assert.equal(outcome.value.result, wake.id);
    return wake.id;
  };
  return { store, start, poll, worker, advance() { now++; } };
}

test("overlapping polls wait for the first page selection and reserve distinct alarms", async t => {
  const { store, start, poll } = await setup(t);
  await start("a");
  await start("b");
  const selected = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const select = store.duePage!;
  const cursors: (string | undefined)[] = [];
  let firstCursor: string | undefined;
  store.duePage = async (now, limit, cursor) => {
    const first = !cursors.length;
    cursors.push(cursor);
    const page = await select(now, limit, cursor);
    if (first) {
      firstCursor = page.cursor;
      selected.resolve();
      await release.promise;
    }
    return page;
  };
  const first = poll();
  await selected.promise;
  const second = poll();
  release.resolve();
  const ids = await Promise.all([first, second]);
  assert.ok(firstCursor);
  assert.deepEqual(cursors, [undefined, firstCursor]);
  assert.deepEqual(ids, ["a", "b"]);
});

test("a blocked provider leaves the next poll free to continue the sweep", async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { start, poll } = await setup(t, async id => {
    if (id === "b") {
      entered.resolve();
      await release.promise;
    }
    return id;
  });
  await start("b");
  await start("c");
  const first = poll();
  await entered.promise;
  try {
    await start("a");
    assert.equal(await poll(), "c");
  } finally {
    release.resolve();
    assert.equal(await first, "b");
  }
  assert.equal(await poll(), "a");
});

test("a wrapped sweep skips a still-active token before it can race a read", async t => {
  const { store, start, poll, worker } = await setup(t);
  await start("a");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const read = store.read;
  let reads = 0;
  store.read = async id => {
    if (++reads === 1) {
      entered.resolve();
      await release.promise;
    }
    return read(id);
  };
  const first = poll();
  await entered.promise;
  try {
    const second = await worker.poll(1);
    assert.deepEqual(second, []);
    assert.equal(reads, 1);
  } finally {
    release.resolve();
    assert.equal(await first, "a");
  }
});

test("successful full pages pass earlier arrivals and wrap an empty tail in the same poll", async t => {
  const { start, poll } = await setup(t);
  for (const id of ["m", "n", "z"]) await start(id);
  assert.equal(await poll(), "m");
  await start("b");
  assert.equal(await poll(), "n");
  await start("a");
  assert.equal(await poll(), "z");
  assert.equal(await poll(), "a");
  assert.equal(await poll(), "b");
});

test("a failed page selection leaves the cursor and cutoff intact for retry", async t => {
  const { store, start, poll, advance } = await setup(t);
  await start("b");
  await start("c");
  const select = store.duePage!;
  const { cursor } = await select(10, 1);
  assert.ok(cursor);
  assert.equal(await poll(), "b");
  await start("a");
  const reads: unknown[] = [];
  store.duePage = async (now, limit, after) => {
    reads.push([now, after]);
    if (reads.length === 1) throw Error("page unavailable");
    return select(now, limit, after);
  };
  advance();
  await assert.rejects(poll(), /page unavailable/);
  advance();
  assert.equal(await poll(), "c");
  assert.deepEqual(reads, [[10, cursor], [10, cursor]]);
  assert.equal(await poll(), "a");
});
