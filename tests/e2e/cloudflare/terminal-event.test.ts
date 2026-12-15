// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createPremierCellClass, type ExecutionSnapshot } from "../../../packages/runtime/src/index.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import { load } from "../runtime/helpers.ts";
import { createWorkerdShapedState, signedRpc } from "./helpers.ts";

const { Invoice } = await load(`
  export const Invoice = premier.durable({ name: "invoice" }, async (ctx, input: { subtotal: number }) => {
    const tax = await ctx.waitEvent<{ amount: number }>("calculate", "tax");
    return await ctx.step("total", () => ({ due: input.subtotal + tax.amount }));
  });
`);
const signer = { kid: "test", secret: "test-terminal-event-signing-key-1234", tsMs: Date.UTC(2026, 11, 10), cellId: "invoices" };
const Cell = createPremierCellClass({
  workflows: [Invoice],
  rpcKeyRing: { activeKid: signer.kid, keys: { [signer.kid]: signer.secret } },
  clock: { now: () => signer.tsMs },
});
const executionId = "inv-1";
const event = { method: "premier.deliverEvent", args: { executionId, eventName: "tax", payload: { amount: 2 } }, idempotencyKey: "tax-1" };

async function send(cell: InstanceType<typeof Cell>, item: unknown) {
  const response = await cell.fetch(await signedRpc([item], signer));
  assert.equal(response.status, 200);
  const [reply] = await response.json() as { ok: boolean; result?: ExecutionSnapshot; error?: { code: string } }[];
  return reply;
}

async function parked(t: TestContext) {
  const state = createWorkerdShapedState(signer.cellId);
  const start = await send(new Cell(state, {}), { id: 1, method: "premier.start", args: { workflow: "invoice", executionId, input: { subtotal: 40 } } });
  assert.ok(start.result);
  assert.equal(start.result.waitKind, "WaitEvent");
  assert.ok(Invoice.terminalSteps?.[start.result.pc]);
  const deliver = async (interruption?: string) => {
    // Each retry has a fresh isolate and signature. Only the RPC key and durable state survive.
    const cell = new Cell(state, {});
    const drive = t.mock.method(cell.runtime, "driveTurn");
    const log = interruption ? t.mock.method(console, "error", () => {}) : undefined;
    const reply = await send(cell, { id: 2, ...event });
    if (log) {
      log.mock.restore();
      assert.equal(reply.error?.code, "PREMIER_E_INTERNAL");
      assert.ok(log.mock.calls.some(call => call.arguments[1]?.message === interruption));
    }
    assert.equal(drive.mock.callCount(), 0, "the terminal event must not schedule a second turn");
    return reply;
  };
  return { state, deliver, before: start.result };
}

test("a failed RPC key claim rolls back the terminal receipt and event together", async (t) => {
  const { state, deliver, before } = await parked(t);
  state.storage.sql.exec(`CREATE TEMP TRIGGER reject_claim BEFORE INSERT ON _premier_idempotency
    BEGIN SELECT RAISE(ABORT, 'interrupted claim'); END`);
  await deliver("interrupted claim");
  state.storage.sql.exec("DROP TRIGGER reject_claim");
  assert.equal(state.rows("SELECT 1 FROM _premier_idempotency").length, 0);
  assert.equal(state.rows("SELECT 1 FROM _premier_events").length, 0);
  assert.equal(state.rows("SELECT 1 FROM _premier_steps").length, 0);
  assert.equal(state.rows("SELECT wake_count FROM _premier_executions")[0].wake_count, before.wakeCount);
  assert.equal(state.rows("SELECT wait_kind FROM _premier_fibers")[0].wait_kind, "WaitEvent");
  const delivered = await deliver();
  assert.deepEqual(delivered.result?.result, { due: 42 });
  assert.deepEqual(await deliver(), delivered);
});

test("a lost reply after the terminal commit recovers from the pending RPC key without another wake", async (t) => {
  const { state, deliver, before } = await parked(t);
  // Allow the pending claim, then interrupt the separate write of the response.
  state.storage.sql.exec(`CREATE TEMP TRIGGER lose_reply BEFORE INSERT ON _premier_idempotency
    WHEN EXISTS (SELECT 1 FROM _premier_idempotency WHERE idempotency_key = NEW.idempotency_key)
    BEGIN SELECT RAISE(ABORT, 'lost reply'); END`);
  await deliver("lost reply");
  state.storage.sql.exec("DROP TRIGGER lose_reply");
  assert.equal(state.rows("SELECT idempotency_key FROM _premier_idempotency")[0].idempotency_key, event.idempotencyKey);
  assert.equal(state.rows("SELECT status FROM _premier_executions")[0].status, "COMPLETED");
  const recovered = await deliver();
  assert.ok(recovered.result);
  assert.equal(recovered.result.status, "COMPLETED");
  assert.equal(recovered.result.wakeCount, before.wakeCount + 1);
  assert.deepEqual(recovered.result.result, { due: 42 });
  assert.deepEqual(await deliver(), recovered);
  assert.deepEqual(state.rows("SELECT consumed FROM _premier_events").map(r => r.consumed), [1]);
  assert.deepEqual(state.rows("SELECT runs FROM _premier_steps").map(r => r.runs), [1]);
  assert.equal(state.rows("SELECT wake_count FROM _premier_executions")[0].wake_count, before.wakeCount + 1);
});

test("a lost signed start reply recovers the completed result without billing another wake", async t => {
  const calls: string[] = [];
  const { Charge } = await load(`
    export const Charge = premier.durable({ name: "charge" }, async (ctx, input) => {
      return await ctx.step("charge", s => charge(s.idempotencyKey, input.amount));
    });
  `, {
    charge(key: string, amount: number) { calls.push(key); return amount; },
  });
  assert.equal(Charge.firstStep?.label, "charge");
  const ChargeCell = createPremierCellClass({
    workflows: [Charge],
    rpcKeyRing: { activeKid: signer.kid, keys: { [signer.kid]: signer.secret } },
    clock: { now: () => signer.tsMs },
  });
  // The signed Node host uses the same SQLite transaction for the alarm, intent and RPC claim.
  const rt = await createTestRuntime({ clockStartMs: signer.tsMs });
  t.after(() => rt.close());
  const { storage } = rt;
  const state = { storage, id: { name: signer.cellId, toString: () => signer.cellId } };
  const start = () => send(new ChargeCell(state), {
    id: 1, method: "premier.start", idempotencyKey: "charge-1",
    args: { executionId, workflow: "charge", input: { amount: 42 } },
  });
  const charges = () => {
    const row = storage.get("SELECT status, wake_count, bill_turns_delta, bill_steps_delta FROM _premier_executions")!;
    return [row.status, row.wake_count, row.bill_turns_delta, row.bill_steps_delta];
  };
  storage.exec(`CREATE TEMP TRIGGER lose_start_reply BEFORE INSERT ON _premier_idempotency
    WHEN EXISTS (SELECT 1 FROM _premier_idempotency WHERE idempotency_key = NEW.idempotency_key)
    BEGIN SELECT RAISE(ABORT, 'lost start reply'); END`);
  const log = t.mock.method(console, "error", () => {});
  const interrupted = await start();
  log.mock.restore();
  assert.equal(interrupted.error?.code, "PREMIER_E_INTERNAL");
  assert.ok(log.mock.calls.some(call => call.arguments[1]?.message === "lost start reply"));
  storage.exec("DROP TRIGGER lose_start_reply");
  assert.deepEqual(charges(), ["COMPLETED", 1, 1, 1]);
  const recovered = await start();
  assert.equal(recovered.result?.result, 42);
  assert.deepEqual(await start(), recovered);
  assert.deepEqual(calls, [storage.get("SELECT idempotency_key FROM _premier_steps")!.idempotency_key]);
  assert.deepEqual(charges(), ["COMPLETED", 1, 1, 1]);
  assert.equal(recovered.result?.wakeCount, 1);
});
