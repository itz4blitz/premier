---
title: Durable Workflows
description: Replay-free switch($f.$pc) compilation and core ctx primitives.
---

Premier compiles every `premier.durable(...)` function in Rust (`oxc`) into a deterministic `switch ($f.$pc)` state machine. When a Durable Object wakes after a crash, sleep, or 6-day approval wait, it jumps straight to `$f.$pc` in **O(1)** — zero replay from step 0.

### Primitives

| Primitive | Behavior |
| :--- | :--- |
| `ctx.step(label, fnOrOpts)` | Idempotent side effect checkpointed in `_premier_steps`. Supports `retry` and `compensate`. |
| `ctx.mutate(label, fn, args)` | Co-transactional Durable Object SQLite mutation (`transactionSync`). |
| `ctx.sleep(label, duration)` | Schedules a single DO alarm and hibernates (`$0` idle cost). |
| `ctx.waitEvent(label, name, opts)` | Suspends until an external event arrives or `timeout` elapses. |
| `ctx.all` / `ctx.race` / `ctx.map` | Structured concurrent execution with sibling cancellation and deterministic compensation ordering. |
| `ctx.uuid()` / `ctx.random()` | Crash-safe deterministic PRNG backed by `_premier_fibers.rng_seq`. |
| `ctx.continueAsNew(nextInput)` | O(1) generation rollover for infinite actors. |

### Language Support

The Rust compiler supports `if`/`else`, `while`, `do..while`, `for`, `for..of`, `switch` (including fallthrough), labeled `break`/`continue`, destructuring (`{ a, ...rest }`, `[x, ...tail]`), short-circuit `&&`/`||`/`??`/`?:`, `SymbolId`-isolated block/`catch (e)` shadowing, and `try`/`catch`/`finally`.
