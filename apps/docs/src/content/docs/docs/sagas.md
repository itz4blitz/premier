---
title: Sagas & Rollback
description: Automatic promoted LIFO compensations, un-swallowable cancellation, and crash-safe rollbacks across parallel branches.
---

Attach a `compensate` handler to any side-effecting `ctx.step`. If a later step throws or the workflow is canceled, Premier automatically rolls back completed steps in reverse order (LIFO), even across isolate crashes.

## Registering Compensations

```ts title="src/checkout.cell.ts" {6,11,16}
export const checkout = premier.durable(
  { name: "checkout" },
  async (ctx, order: { id: string; sku: string; cents: number }) => {
    const hold = await ctx.step("charge-hold", {
      run: () => stripe.hold(order.id, order.cents),
      compensate: (h) => stripe.release(h.id),
    });

    const lock = await ctx.step("reserve-sku", {
      run: () => inventory.reserve(order.sku),
      compensate: (r) => inventory.release(r.reservationId),
    });

    // If shipping throws (or execution cancels), Premier runs in strict LIFO order:
    //   1. inventory.release(lock.reservationId)
    //   2. stripe.release(hold.id)
    await ctx.step("ship", () => carrier.createLabel(order.id, lock.reservationId));
    await ctx.step("capture", () => stripe.capture(hold.id));
  },
);
```

Each compensation persists atomically in `_premier_compensations` in the same `transactionSync()` commit as its step output and receives that step's exact `Premier-CDE` serialized return value.

## Promoted Sagas Across Parallel Branches

When a child fiber inside `ctx.all` or `ctx.map` succeeds, its compensations promote to the parent scope in deterministic `branchIdx` order (independent of wall-clock finish order). If a sibling or a later step fails, in-flight siblings cancel first at the join barrier, then all promoted compensations drain in strict reverse order.

## Un-Swallowable Cancellation

Cancellation uses a dedicated completion record (`CompRecord { t: 4 }`), not a thrown `Error`:

```ts title="src/cancel-unwind.cell.ts" {4-6,7-9}
try {
  await ctx.step("provision-vm", { run: () => cloud.boot(), compensate: (vm) => cloud.destroy(vm.id) });
  await ctx.waitEvent("ready", { timeout: "1h" });
} catch (err) {
  // SKIPPED on CANCEL: broad catch blocks cannot accidentally swallow cancellation
} finally {
  // ALWAYS RUNS on CANCEL (may await durable cleanup steps)
  await ctx.step("audit-stop", () => audit.log("stopped"));
}
```

## Crash Recovery Mid-Rollback

Every compensation transitions monotonically (`REGISTERED -> RUNNING -> SUCCEEDED | DLQ`) with a deterministic `idempotency_key`. If the Durable Object evicts mid-rollback, the next wake skips already-succeeded undo steps and finishes cleanly.
