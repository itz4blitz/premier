---
title: Durable Workflows
description: Core ctx primitives, supported TypeScript control flow, retry policies, structured concurrency, and compile-time safety rules.
---

`premier.durable(...)` compiles plain `async` TypeScript into replay-free state machines. Waking from a crash, eviction, or multi-week sleep resumes at the exact checkpoint in O(1) without re-running prior steps.

## Core `ctx` Primitives

| Primitive | Behavior |
| :--- | :--- |
| `ctx.step(label, fn \| { run, compensate, retry })` | Runs side-effecting I/O outside any SQLite transaction, commits the result atomically, and optionally registers retries or a LIFO compensation. |
| `ctx.mutate(label, fn, args)` | Runs a co-transactional SQLite write inside the Cell's Phase 3 `transactionSync()` commit. |
| `ctx.sleep(label, duration)` | Arms a DO alarm (`"30s"`, `"15m"`, `"7d"`, or ms) and hibernates at `$0` idle. |
| `ctx.waitEvent(label, eventName, { timeout })` | Suspends until an external event arrives or the DO alarm timeout fires. |
| `ctx.uuid()` / `ctx.now()` | Deterministic UUID (backed by persisted `rng_seq`) and committed turn clock. |
| `ctx.continueAsNew(nextInput)` | Rolls long-running actors into a fresh generation in O(1). |

## Step Retries and Typed Errors

Configure exponential backoff on `ctx.step`, and register recoverable domain errors with `premier.error` (`Tag 40962`) so typed errors survive checkpoints intact:

```ts
import { premier } from "@premier/core";

export const DeclinedError = premier.error("DeclinedError");

const charge = await ctx.step("charge", {
  run: () => stripe.charge(req.id, req.cents),
  retry: { maxAttempts: 4, initialDelay: "500ms", backoff: 2 },
  compensate: (c) => stripe.refund(c.id),
});
```

## Supported Control Flow

All standard TypeScript control flow lowers cleanly across suspension points with lexical block scoping (`SymbolId`-keyed frame slots) and automatic dead-slot deletion before persistence:

- `if` / `else`, ternaries (`?:`), and short-circuit `&&`, `||`, `??` containing `await ctx.*`
- `for`, `for..of`, `while`, `do..while`, `switch` (including fallthrough and mid-positioned `default:`)
- Labeled `break` and `continue`
- Object and array destructuring with defaults and rest elements
- `try` / `catch` / `finally` (including `try { return x } finally { await ctx.step(...) }`)

## Structured Concurrency

Fan out parallel branches with deterministic join and rollback order:

```ts
// Parallel fan-out; fails fast and cancels siblings on error
const [flight, hotel] = await ctx.all("book-trip", [
  (c) => c.step("flight", { run: () => bookFlight(req), compensate: cancelFlight }),
  (c) => c.step("hotel", { run: () => bookHotel(req), compensate: cancelHotel }),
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

## Compile-Time and Runtime Purity Rules

- **No raw `await` (`PREMIER_E101`):** Wrap external async I/O in `ctx.step(...)`.
- **No non-deterministic globals (`PREMIER_E243`):** Use `ctx.now()` and `ctx.uuid()` instead of `Date.now()`, `new Date()`, `Math.random()`, or `crypto.randomUUID()`.
- **No outer state mutation (`PREMIER_E231` / `PREMIER_E221`):** Return new values from `ctx.step(...)` instead of mutating outer objects, arrays, or module-level containers. A deep CDE snapshot guard also catches runtime mutations if bypassed dynamically.

See [Error Codes](/docs/errors) for the full diagnostic reference.
