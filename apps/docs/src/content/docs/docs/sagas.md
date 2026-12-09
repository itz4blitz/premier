---
title: Sagas & Rollback
description: Crash-safe LIFO compensations that survive isolate eviction.
---

Attach a `compensate` handler directly to any `ctx.step(...)`, or register cleanup with `ctx.onRollback(...)`. Compensations are stored atomically in `_premier_compensations` alongside the step commit.

```ts
const hold = await ctx.step("hold-funds", {
  run: ({ secret }) => stripe.hold(secret(stripeKey), req.orderId, req.amountCents),
  compensate: (h, { secret }) => stripe.release(secret(stripeKey), h.holdId),
});

ctx.onRollback("audit-rollback", refundRepo.record, { id: txId, status: "rolled_back" });
```

### Guarantees

- **Strict LIFO order:** On throw, timeout, or `CANCEL`, pending compensations drain in reverse registration order.
- **Deterministic under `ctx.all`:** Branch compensations are promoted in structural `branchIdx` order (`0, 1, 2…`), never wall-clock arrival order.
- **Crash-resilient:** Each executed compensation is marked `EXECUTED` in SQLite. If the isolate evicts mid-rollback, resume continues at the next pending compensation with zero duplicates.
- **`CANCEL` bypasses `catch {}`:** Cancellation unwinds `finally {}` and LIFO compensations without being accidentally swallowed by user `catch` blocks.
