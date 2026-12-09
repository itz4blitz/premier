---
title: Sagas & Rollback
description: Automatic promoted LIFO compensations, un-swallowable cancellation, and crash-safe rollbacks across parallel durable branches.
---

Multi-step workflows fail halfway through: a card gets authorized, inventory gets reserved, and then the shipping API returns `503`. Premier builds automatic **Promoted LIFO Sagas** straight into `ctx.step(...)` and `_premier_compensations`.

## Registering Compensations

Attach a `compensate` handler directly to any side-effecting `ctx.step`:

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

    // If this throws (or the workflow is canceled), Premier automatically runs:
    //   1. inventory.release(lock.reservationId)
    //   2. stripe.release(hold.id)
    await ctx.step("ship", () => carrier.createLabel(order.id, lock.reservationId));
    await ctx.step("capture", () => stripe.capture(hold.id));
  },
);
```

Each compensation receives the exact `Premier-CDE` serialized output of its step and persists atomically in SQLite (`_premier_compensations`) in the same `transactionSync()` commit as the step result.

## Promoted Sagas Across Parallel Branches

When a child fiber inside `ctx.all` or `ctx.map` succeeds, its compensations **promote** to the parent scope in deterministic branch index order (`branchIdx`). If a sibling branch or a later step fails:

1. In-flight siblings receive `CANCEL` (`CompRecord { t: 4 }`) and finish unwinding at the join barrier.
2. Every promoted compensation drains in strict reverse (LIFO) order, regardless of which branch finished faster on wall-clock time.

## Un-Swallowable Cancellation (`CompRecord { t: 4 }`)

In plain JavaScript, a broad `try { ... } catch {}` block can accidentally swallow cancellation errors and leave a workflow half-dead. In Premier, cancellation is represented by a dedicated completion record (`CompRecord { t: 4 }`), not a thrown `Error`:

- User `catch (err) {}` blocks are **skipped** during `CANCEL` unwind.
- Every enclosing `finally {}` block **still runs** (and may even await cleanup steps).
- All registered compensations drain in strict LIFO order before the execution terminates.

## Crash Recovery During Rollback

Each compensation row transitions monotonically (`REGISTERED -> RUNNING -> SUCCEEDED | DLQ`) with a deterministic `idempotency_key`. If the Durable Object is evicted in the middle of rolling back step 2, the next wake skips already-succeeded compensations and resumes right where rollback stopped.
