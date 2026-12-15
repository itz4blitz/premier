// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { DurableStepContext } from "@premierdev/core";
import type { CompiledWorkflow } from "../src/index.ts";
import { openNodeSqliteStorage } from "../src/node-sqlite.ts";
import { createSqliteTransitionStore, createTransitionWorker } from "../src/transition-driver.ts";

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "premier-retained-"));
  const file = join(dir, "worker.sqlite");
  let db = openNodeSqliteStorage(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store: createSqliteTransitionStore(db),
    reopen() {
      db.close();
      db = openNodeSqliteStorage(file);
      return createSqliteTransitionStore(db);
    },
  };
}

type Call = [build: string, key: string, attempt: number];

// The versions share a checkpoint layout but run different continuation code.
function job(build: string, calls: Call[] = []): CompiledWorkflow {
  return {
    $kind: "premier.compiled", name: "job", bundleHash: build, replayPlanHash: "shared",
    inputSlot: "mode", exTable: [],
    meta: { checkpoints: [{ kind: "Sleep" }, { kind: "WaitEvent" }, { kind: "Step" }] },
    step(frame, ctx) {
      if (frame.$pc === 1) return { kind: "RETURN", value: [build, frame.s.result] };
      frame.$pc = 1;
      frame.$resSlot = "result";
      if (frame.s.mode === "sleep") return { kind: "SUSPEND", op: ctx.sleep("pause", 10) };
      if (frame.s.mode === "event") return { kind: "SUSPEND", op: ctx.waitEvent("go") };
      return { kind: "SUSPEND", op: ctx.step("pay", (s: DurableStepContext) => {
        calls.push([build, s.idempotencyKey, s.attempt]);
        return 42;
      }) };
    },
  };
}

test("one poll wakes both builds after reopening a file with a retained version", async t => {
  const db = database(t);
  const v1 = job("v1"), v2 = job("v2");
  let now = 100;
  const first = createTransitionWorker({ store: db.store, workflows: [v1], now: () => now });
  const parked = await first.start("old", "job", "sleep");
  const store = db.reopen();
  const worker = createTransitionWorker({ store, workflows: [v2], retainedWorkflows: [v1], now: () => now });
  assert.deepEqual(await worker.inspect("old"), parked);
  await worker.start("new", "job", "sleep");
  now += 10;
  const page = await worker.poll();
  assert.deepEqual(page.map(r => r.outcome.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual((await worker.inspect("old")).result, ["v1", undefined]);
  assert.deepEqual((await worker.inspect("new")).result, ["v2", undefined]);
  assert.deepEqual(await store.due(now), []);
});

test("events use both hashes and the workflow name, and only active builds can start", async t => {
  const db = database(t);
  const v1 = job("v1"), v2 = job("v2");
  const earlier = { ...job("earlier"), bundleHash: v1.bundleHash, replayPlanHash: "earlier" };
  const retired = { ...v1, name: "retired" };
  await createTransitionWorker({ store: db.store, workflows: [earlier] }).start("a", "job", "event");
  const first = createTransitionWorker({ store: db.store, workflows: [v1, retired] });
  await first.start("b", "job", "event");
  await first.start("c", "retired", "event");
  const store = db.reopen();
  const partial = createTransitionWorker({ store, workflows: [v2], retainedWorkflows: [earlier, retired] });
  await assert.rejects(partial.deliverEvent("b", "e", "go", 7), /Incompatible compact workflow/);
  assert.equal(await store.event("b", "e"), undefined);
  const worker = createTransitionWorker({ store, workflows: [v2], retainedWorkflows: [earlier, v1, retired] });
  await assert.rejects(worker.start("denied", "retired", "event"), /not registered/i);
  assert.equal(await store.read("denied"), undefined);
  await worker.start("d", "job", "event");
  for (const [id, build] of [["a", "earlier"], ["b", "v1"], ["c", "v1"], ["d", "v2"]]) {
    const state = await worker.deliverEvent(id, "e", "go", 7);
    assert.deepEqual(state.result, [build, 7]);
  }
});

test("recovery after provider acceptance reuses the original build and key", async t => {
  const db = database(t);
  const calls: Call[] = [];
  const v1 = job("v1", calls), v2 = job("v2", calls);
  const first = createTransitionWorker({
    workflows: [v1], now: () => 100, recoveryMs: 10,
    store: { ...db.store, async commit(change) {
      if (change.receipt) throw new Error("lost receipt");
      return db.store.commit(change);
    } },
  });
  await assert.rejects(first.start("payment", "job", "pay"), /lost receipt/);
  const key = calls[0][1];
  const store = db.reopen();
  const [wake] = await store.due(110);
  const missing = createTransitionWorker({ store, workflows: [v2], now: () => 110 });
  await assert.rejects(missing.inspect("payment"), /Incompatible compact workflow/);
  await assert.rejects(missing.alarm(wake), /Incompatible compact workflow/);
  assert.deepEqual(await store.due(110), [wake]);
  assert.equal((await store.step("payment", key))?.result, null);
  const worker = createTransitionWorker({ store, workflows: [v2], retainedWorkflows: [v1], now: () => 110 });
  assert.deepEqual((await worker.alarm(wake)).result, ["v1", 42]);
  assert.deepEqual(calls, [["v1", key, 1], ["v1", key, 2]]);
  assert.ok((await store.step("payment", key))?.result);
  assert.deepEqual(await store.due(110), []);
});

test("duplicate active names and ambiguous retained identities fail at registration", t => {
  const { store } = database(t);
  const v1 = job("v1"), v2 = job("v2");
  assert.throws(() => createTransitionWorker({ store, workflows: [v1, v2] }), /Duplicate workflow name/);
  assert.throws(() => createTransitionWorker({ store, workflows: [v2], retainedWorkflows: [{ ...v2 }] }), /duplicate|ambiguous/i);
  assert.throws(() => createTransitionWorker({ store, workflows: [v2], retainedWorkflows: [v1, { ...v1 }] }), /duplicate|ambiguous/i);
});
