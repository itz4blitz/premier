---
title: Durable Workflows
description: Write plain async TypeScript that compiles into replay-free switch($f.$pc) state machines with dead-slot collection and structured concurrency.
---

Premier compiles `premier.durable(...)` functions into explicit `switch ($f.$pc)` state machines. When a Durable Object wakes from a crash, eviction, or multi-week sleep, it jumps straight to the saved program counter `$f.$pc` in O(1) without replaying prior steps.

## Core Primitives

Every suspension point inside a `premier.durable` function goes through `ctx`:

| Primitive | Behavior |
| :--- | :--- |
| `ctx.step(label, fn \| { run, compensate, retry })` | Executes side-effecting I/O outside any SQLite transaction, commits the result atomically, and optionally registers a LIFO compensation. |
| `ctx.mutate(label, fn, args)` | Executes a co-transactional SQLite write inside the Cell's Phase 3 `transactionSync()` commit alongside the frame checkpoint. |
| `ctx.sleep(label, duration)` | Arms a Durable Object alarm (`"30s"`, `"15m"`, `"7d"`, or milliseconds) and hibernates the Cell at `$0` idle. |
| `ctx.waitEvent(label, eventName, { timeout })` | Suspends until an external webhook, UI click, or RPC delivers `eventName`, or times out via DO alarm. |
| `ctx.uuid()` | Deterministic UUID derived from the Cell's persisted `rng_seq` counter. Identical across crashes before step commit. |
| `ctx.now()` | Deterministic wall-clock timestamp anchored to the turn's committed clock. |
| `ctx.continueAsNew(nextInput)` | Atomically rolls over long-running actors into a fresh generation in O(1) time. |

## Supported Control Flow

The Rust compiler (`premier_ir` + `premier_lower`) keys every local variable by Oxc `SymbolId` (preventing inner-block shadowing bugs) and lowers standard TypeScript control flow across suspension points:

- `if` / `else` and ternary `cond ? a : b`
- Short-circuit `&&`, `||`, and `??` containing `await ctx.*`
- `for`, `for..of` (materialized into a Premier-CDE array + index cursor), `while`, `do..while`
- `switch` statements (including mid-positioned `default:` and fallthrough)
- Labeled `break` and `continue`
- Object and array destructuring (`const { id, ...rest } = await ctx.step(...)`)
- `try` / `catch` / `finally` (including `try { return x } finally { await ctx.step(...) }`) with strictly disjoint laminar exception tables

## Dead-Slot Collection

Before emitting each checkpoint, backward liveness analysis computes the exact set of variables still read on any future path from that `$pc`. Dead slots are explicitly deleted (`delete $f.s.req`) before serialization, keeping SQLite checkpoints tiny and preventing stale large inputs from leaking into future frames.

## Structured Concurrency

Run parallel durable branches with deterministic commit and rollback ordering:

```ts
// Fan out all branches concurrently; fails fast and cancels siblings on error
const [flight, hotel] = await ctx.all("book-trip", [
  (c) => c.step("flight", { run: () => bookFlight(req), compensate: cancelFlight }),
  (c) => c.step("hotel", { run: () => bookHotel(req), compensate: cancelHotel }),
]);

// Bounded concurrency over an array
const receipts = await ctx.map(
  "notify-users",
  users,
  async (c, user) => c.step(`send-${user.id}`, () => sendEmail(user)),
  { concurrency: 5 },
);

// Race branches and cancel the loser cleanly
const fastest = await ctx.race("quote-race", [
  (c) => c.step("vendor-a", () => quoteA(req)),
  (c) => c.step("vendor-b", () => quoteB(req)),
]);
```

## Rules Enforced at Compile Time

To keep state machines replay-free and crash-safe, the compiler rejects hazards before your code ever deploys:

1. **No raw `await` (`PREMIER_E101`):** Wrap external async calls in `ctx.step(...)`.
2. **No non-deterministic globals (`PREMIER_E243`):** Use `ctx.now()` and `ctx.uuid()` instead of `Date.now()`, `new Date()`, `Math.random()`, or `crypto.randomUUID()`.
3. **No outer state mutation inside steps (`PREMIER_E231` / `PREMIER_E221`):** Return new values from `ctx.step(...)` instead of mutating outer arrays, objects, or module-level variables.

See [Error Codes](/docs/errors) for the complete diagnostic reference.
