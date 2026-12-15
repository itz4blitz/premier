// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PremierCellRuntime, createWorkerdStorageAdapter, type CellStorageAdapter } from "../../../packages/runtime/src/index.ts";
import { openNodeSqliteStorage } from "../../../packages/runtime/src/node-sqlite.ts";
import { openCellHost } from "../../../packages/runtime/src/host.ts";
import { signRpcRequest } from "../../../packages/runtime/src/crypto.ts";
import { createPremierClient } from "../../../packages/client/src/index.ts";
import { createWorkerdShapedState } from "../cloudflare/helpers.ts";
import { load } from "./helpers.ts";

const { Quote } = await load(`
  export const Quote = premier.durable({ name: "quote" }, async (ctx, input: { price: number }) => {
    const discount = await ctx.waitEvent<{ amount: number }>("coupon", "apply", { timeout: "1h" });
    return await ctx.step("total", () => ({ due: input.price - discount.amount }));
  });
`);

test("a host can reopen a signed RPC cell using just the portable storage and fetch contracts", async () => {
  const state = createWorkerdShapedState();
  const secret = crypto.randomUUID();
  const open = (cellId = "quotes") => openCellHost({
    storage: createWorkerdStorageAdapter(state.storage), cellId, workflows: [Quote],
    rpcKeyRing: { activeKid: "v1", keys: { v1: secret } },
  });
  let service = await open();
  const client = createPremierClient({
    baseUrl: "https://cell.example",
    fetch: (input, init) => service.fetch(new Request(input, init)),
    headers: req => signRpcRequest({ ...req, cellId: "quotes", kid: "v1", secret, tsMs: Date.now(), nonce: crypto.randomUUID() }),
  });
  const executionId = "quote-1";
  const parked = await client.call<{ waitKind: string }>("premier.start", [
    { executionId, workflow: "quote", input: { price: 80 } },
  ]);
  assert.equal(parked.waitKind, "WaitEvent");
  await assert.rejects(open("different-cell"), /another Premier cell/);
  service = await open();
  const done = await client.call<{ status: string }>("premier.deliverEvent", [
    { executionId, eventName: "apply", payload: { amount: 10 } },
  ]);
  assert.equal(done.status, "COMPLETED");
  assert.deepEqual(service.runtime.getExecutionState(executionId)?.result, { due: 70 });
});

for (const host of ["node", "workerd-shaped", "workerd-shaped-sql-kv"] as const) {
  test(host + " reopens the same timed plan, consumes once and disarms the clock", async t => {
    const dir = mkdtempSync(join(tmpdir(), "premier-host-"));
    const state = createWorkerdShapedState();
    let close = () => {};
    let deadline = () => state.alarmAtMs;
    function open(): CellStorageAdapter {
      if (host === "node") {
        const db = openNodeSqliteStorage(join(dir, "db.sqlite"));
        close = () => db.close();
        deadline = () => db.getAlarm();
        return db;
      }
      return createWorkerdStorageAdapter(host === "workerd-shaped" ? state.storage : { ...state.storage, kv: undefined });
    }
    t.after(() => {
      close();
      rmSync(dir, { recursive: true, force: true });
    });
    function boot() {
      const runtime = new PremierCellRuntime({
        storage: open(), clock: { now: () => 1000 }, doId: "quotes", maxExecutionDurationMs: 7_200_000,
      });
      runtime.registerVersion(Quote);
      return runtime;
    }
    const first = boot();
    first.startExecution("one", Quote, { price: 80 });
    assert.equal((await first.driveTurn("one"))?.waitKind, "WaitEvent");
    await first.flushAlarms();
    assert.equal(deadline(), 3_601_000);
    close();
    const cold = boot();
    const result = cold.dispatchEvent("one", "apply", { amount: 10 });
    assert.deepEqual(result.completed?.result, { due: 70 });
    await cold.flushAlarms();
    assert.equal(deadline(), null);
    close();
    const again = boot();
    assert.equal(again.dispatchEvent("one", "apply", { amount: 60 }).woke, false);
    assert.deepEqual(again.getExecutionState("one")?.result, { due: 70 });
    assert.equal(again.storage.get("SELECT COUNT(*) AS n FROM _premier_events WHERE consumed = 1")?.n, 1);
    assert.equal(again.storage.get("SELECT COUNT(*) AS n FROM _premier_steps WHERE runs = 1")?.n, 1);
    again.enterShredFence();
    again.purgeAllData();
    close();
    assert.equal(boot().opMode, "SHREDDED");
  });
}
