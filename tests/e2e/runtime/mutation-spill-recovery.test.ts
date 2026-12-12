// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { PremierRepository } from "../../../packages/core/src/index.ts";
import { createInMemoryBlobStore } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { CORE_SPEC_FROM_HARNESS, load } from "./helpers.ts";

// Larger than one DO SQLite row. The next compiled block reads both ends of the receipt.
const receiptSize = 2 * 1024 * 1024 + 17;

for (const [kind, operation] of [
  ["root", 'const receipt = await ctx.mutate("debit", ledger.mutations.debit)'],
  ["child", 'const receipts = await ctx.all([ctx.mutate("debit", ledger.mutations.debit)]); const receipt = receipts[0]'],
  ["batch", 'const receipts = await ctx.mutateBatch("debit", [{fn: ledger.mutations.debit}]); const receipt = receipts[0]'],
] as const) {
  test(`oversized ${kind} mutation recovers its original result without repeating SQL or an acknowledged outbox message`, async () => {
    const { pay, ledger } = await load(`
      import { premier, sql } from "${CORE_SPEC_FROM_HARNESS}";
      export const ledger = premier.repo("ledger", {
        mutations: {
          debit(ctx) {
            ctx.sql.run(sql\`UPDATE accounts SET balance = balance - 1 WHERE tenant_id = \${ctx.tenantId}\`);
            const { balance } = ctx.sql.one(sql\`SELECT balance FROM accounts WHERE tenant_id = \${ctx.tenantId}\`);
            ctx.enqueueOutbox({ targetKind: "event", targetRef: "debit", payload: { balance } });
            return balance + "x".repeat(${receiptSize}) + balance;
          },
        },
      });
      export const pay = premier.durable({ name: "pay" }, async (ctx) => {
        ${operation};
        return [receipt.length, receipt[0], receipt[receipt.length - 1]];
      });
    `);
    const blobStore = createInMemoryBlobStore();
    const put = blobStore.put;
    let fail = true;
    blobStore.put = async (...args) => {
      if (fail) {
        fail = false;
        throw new Error("temporary object storage outage");
      }
      await put(...args);
    };
    const rt = await createTestRuntime({
      tenantId: "alpha",
      repositories: [ledger as unknown as PremierRepository],
      blobStore,
      compressCheckpoints: false,
    });
    rt.storage.exec("CREATE TABLE accounts(tenant_id TEXT, balance INTEGER); INSERT INTO accounts VALUES ('alpha', 10)");
    const balance = () => rt.storage.get("SELECT balance FROM accounts")?.balance;
    rt.runtime.startExecution("payment", pay, {});
    await assert.rejects(rt.runtime.driveTurn("payment"), /temporary object storage outage/);
    assert.equal(balance(), 9);
    const staged = () => rt.storage.all("SELECT length(data) AS n FROM _premier_mutation_chunks");
    assert.ok(staged().length > 1 && staged().every((row) => Number(row.n) <= 512 * 1024));
    const delivered: unknown[] = [];
    const dispatch = async (item: { payload: unknown }) => { delivered.push(item.payload); };
    await rt.runtime.outbox.pumpOutbox(dispatch);
    assert.deepEqual(delivered, [{ balance: 9 }]);
    if (kind !== "batch") await rt.simulateEviction();
    await rt.clock.advance("1m");
    await rt.runtime.outbox.pumpOutbox(dispatch);
    assert.equal(balance(), 9, "the original debit already committed before the failed PUT");
    assert.deepEqual(delivered, [{ balance: 9 }]);
    assert.equal(staged().length, 0);
    const state = await rt.runtime.getExecutionStateAsync("payment");
    assert.equal(state?.status, "COMPLETED");
    assert.deepEqual(state.result, [receiptSize + 2, "9", "9"]);
    rt.close();
  });
}

test("a legacy mutation with a lost result fails without reapplying SQL", async () => {
  const { pay } = await load(`
    export const pay = premier.durable({ name: "pay" }, async (ctx) => {
      const result = await ctx.mutate("debit", (db) => {
        db.run("UPDATE accounts SET balance = balance - 1");
        return "x".repeat(4096);
      });
      return result.length;
    });
  `);
  const blobStore = createInMemoryBlobStore();
  blobStore.put = async () => { throw new Error("interrupted PUT"); };
  const rt = await createTestRuntime({ blobStore, spilloverThresholdBytes: 512, compressCheckpoints: false });
  rt.storage.exec("CREATE TABLE accounts(balance INTEGER); INSERT INTO accounts VALUES (10)");
  rt.runtime.startExecution("payment", pay, {});
  await assert.rejects(rt.runtime.driveTurn("payment"), /interrupted PUT/);
  rt.storage.exec("DELETE FROM _premier_mutation_chunks; UPDATE _premier_steps SET status = 'COMPLETED', result_cde = NULL");
  await rt.clock.advance("1m");
  assert.equal(rt.runtime.getExecutionState("payment")?.error?.code, "PREMIER_E_MUTATION_RESULT_MISSING");
  assert.equal(rt.storage.get("SELECT balance FROM accounts")?.balance, 9);
  rt.close();
});
