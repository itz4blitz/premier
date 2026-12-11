---
title: FAQ
description: Common questions about Premier's compiler, SQLite checkpoints, and runtime.
---

## 1. How do I install Premier?

Run `npx create-premier my-app`, or install `@premierdev/core`, `@premierdev/runtime`, and `@premierdev/cli` from npm. Prebuilt compiler binaries install automatically — no Rust toolchain required. See the [quickstart](/docs/quickstart).

## 2. Do I need Rust installed?

No. `@premierdev/cli` ships prebuilt static binaries for Windows, macOS, and Linux via npm optional dependencies.

## 3. Can I use any npm package inside a workflow?

Inside a `ctx.step` callback, yes — it runs as normal TypeScript. The workflow body itself is compiled into a state machine, so raw `await` on non-`ctx` promises, nested `function`/`class` declarations, and un-awaited `ctx.*` calls are rejected at compile time. See [Workflows](/docs/workflows).

## 4. How is this different from a replay-based engine?

Replay engines wake a workflow by re-executing the function from line 1 against recorded history. Premier compiles the function into a `switch ($f.$pc)` state machine and saves only live local variables at each checkpoint, resuming directly at `$pc` in O(1). See [Why Premier?](/docs/why-premier) and [Benchmarks](/docs/benchmarks).

## 5. What happens to waiting executions when I deploy new code?

Each compiled workflow carries a `replayPlanHash` of its checkpoint layout. Compatible edits resume seamlessly. When a breaking layout change is needed, pass `[FlowV1, FlowV2]` to `createPremierCellClass({ workflows })` so in-flight runs drain on `FlowV1` while new executions start on `FlowV2`. If an incompatible build is deployed without keeping the old version registered, affected executions are marked `BLOCKED` without corrupting state, and `premier inspect <new> --diff <previous>` catches breaking changes in CI before deploy. See [Deploy](/docs/deploy) and [Production Operations](/docs/production-operations).

## 6. How are secrets kept out of SQLite?

`ctx.secret("NAME")` returns a `SecretRef` holding only the secret name, never the value. Secrets can only be read inside a `ctx.step` via `secret(ref)`. Holding a `Secret` across an `await` is flagged at compile time (`PREMIER_E301`) and refused by the checkpoint codec. See [Secrets and security](/docs/security).

## 7. Does Premier call AI models directly?

No. `durableGenerate` from `@premierdev/ai` wraps your own model call, caches its output once across restarts, and enforces a per-execution `usd_nanos` budget cap. See [AI calls](/docs/primitives#ai-calls-durablegenerate).

## 8. Does each workflow get its own database?

Each cell owns one SQLite database and one alarm, and can host many executions. Route requests by cell key via `createPremierWorkerHandler`. `ctx.mutate` reads and writes your cell's tables in the same SQLite transaction as the workflow checkpoint.

## 9. Can I query across cells?

No. Cells are isolated single-writer SQLite databases. For cross-tenant analytics or reporting, write summaries to your external database from a `ctx.step`.

## 10. Am I locked into Cloudflare?

No. The compiler emits plain TypeScript with zero cloud imports, and `@premierdev/runtime` persists strictly through `DoStorageAdapter` (SQLite + KV + single alarm). Built-in adapters ship for Cloudflare Durable Objects and Node `node:sqlite`; other hosts can implement `DoStorageAdapter`. See [Where does it run?](/docs/where-it-runs).
