---
title: Sagas & Rollback
description: Automatic promoted LIFO compensations, un-swallowable cancellation, and crash-safe rollbacks across parallel durable branches.
---

Attach an undo handler directly to any side-effecting `ctx.step`. If a later step throws or the execution is canceled, Premier automatically rolls back completed steps in reverse order (LIFO), even across isolate crashes.

## Registering Compensations

```ts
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

    // On failure or cancel, Premier automatically runs:
    //   1. inventory.release(lock.reservationId)
    //   2. stripe.release(hold.id)
    await ctx.step("ship", () => carrier.createLabel(order.id, lock.reservationId));
    await ctx.step("capture", () => stripe.capture(hold.id));
  },
);
```

Each compensation persists atomically in `_premier_compensations` inside the same `transactionSync()` commit as its step output and receives that step's exact `Premier-CDE` serialized return value.

## Promoted Sagas Across Parallel Branches

When a child fiber inside `ctx.all` or `ctx.map` succeeds, its compensations promote to the parent scope in deterministic `branchIdx` order (independent of wall-clock finish time). If a sibling or a later step fails, in-flight siblings cancel first at the join barrier, then all promoted compensations drain in strict reverse order.

## Un-Swallowable Cancellation

Cancellation unwinds using a dedicated completion record (`CompRecord { t: 4 }`), not a thrown `Error`:

- Broad `try { ... } catch {}` blocks are **skipped** during cancellation so user code cannot accidentally swallow it.
- Enclosing `finally {}` blocks **still execute** (including durable cleanup steps).
- All registered compensations drain in LIFO order before termination.

## Crash Recovery Mid-Rollback

Each compensation tracks monotonic state (`REGISTERED -> RUNNING -> SUCCEEDED | DLQ`) with a deterministic `idempotency_key`. If the Durable Object evicts mid-rollback, the next wake skips already-completed undo steps and finishes cleanly.
