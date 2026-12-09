---
title: Durable Workflows
description: Core ctx primitives, retries, structured concurrency, and compile-time safety rules with runnable examples.
---

`premier.durable(...)` compiles plain `async` TypeScript into replay-free state machines. Waking from a crash, eviction, or multi-week sleep jumps straight to the saved checkpoint in O(1).

## Core `ctx` Primitives

```ts title="src/subscription.cell.ts" {6,9,14,22}
import { premier, type DurableContext } from "@premier/core";

export const billingCycle = premier.durable(
  { name: "billing-cycle" },
  async (ctx: DurableContext, sub: { customerId: string; cents: number }) => {
    const invoiceId = ctx.uuid(); // Deterministic across crashes

    // External I/O runs outside SQLite tx; result commits atomically
    await ctx.step("charge", () =>
      stripe.charge(sub.customerId, sub.cents, invoiceId),
    );

    // Co-transactional SQLite write inside Phase 3 transactionSync
    await ctx.mutate(
      "record-invoice",
      (sql, row) =>
        sql.run("INSERT INTO invoices VALUES (?, ?)", [row.id, row.at]),
      { id: invoiceId, at: ctx.now() },
    );

    // Hibernates at $0 idle for 30 days, then rolls to next generation
    await ctx.sleep("next-month", "30d");
    return ctx.continueAsNew(sub);
  },
);
```

## Step Retries and Typed Errors

Configure exponential backoff on `ctx.step`, and register domain errors with `premier.error` so error types survive checkpoints:

```ts title="src/retries.cell.ts" {3,7}
import { premier } from "@premier/core";

export const DeclinedError = premier.error("DeclinedError");

const charge = await ctx.step("charge", {
  run: () => stripe.charge(req.id, req.cents),
  retry: { maxAttempts: 4, initialDelay: "500ms", backoff: 2 },
  compensate: (c) => stripe.refund(c.id),
});
```

## Structured Concurrency

Fan out parallel branches with deterministic join and rollback order:

```ts title="src/parallel.cell.ts" {2,11,19}
// Parallel fan-out; fails fast and cancels siblings on error
const [flight, hotel] = await ctx.all("book-trip", [
  (c) =>
    c.step("flight", { run: () => bookFlight(req), compensate: cancelFlight }),
  (c) =>
    c.step("hotel", { run: () => bookHotel(req), compensate: cancelHotel }),
]);

// Bounded concurrency over an array
const receipts = await ctx.map(
  "notify",
  users,
  async (c, user) => c.step(`send-${user.id}`, () => sendEmail(user)),
  { concurrency: 5 },
);

// Race branches and cancel losers cleanly
const fastest = await ctx.race("quote", [
  (c) => c.step("vendor-a", () => quoteA(req)),
  (c) => c.step("vendor-b", () => quoteB(req)),
]);
```

## Supported Control Flow

All standard TypeScript control flow lowers cleanly across suspension points with lexical block scoping and automatic dead-slot deletion before persistence:

- `if` / `else`, ternaries (`?:`), and short-circuit `&&`, `||`, `??` containing `await ctx.*`
- `for`, `for..of`, `while`, `do..while`, `switch` (fallthrough and mid-positioned `default:`)
- Labeled `break` and `continue`, plus object/array destructuring with defaults and rest elements
- `try` / `catch` / `finally` (including `try { return x } finally { await ctx.step(...) }`)

## Compile-Time Rules

- **No raw `await` (`PREMIER_E101`):** Wrap external async I/O in `ctx.step(...)`.
- **No non-deterministic globals (`PREMIER_E243`):** Use `ctx.now()` and `ctx.uuid()`.
- **No outer state mutation (`PREMIER_E231` / `PREMIER_E221`):** Return new values from `ctx.step(...)`; a deep CDE runtime guard also catches dynamic mutations.

See [Error Codes](/docs/errors) for before-and-after fixes.
