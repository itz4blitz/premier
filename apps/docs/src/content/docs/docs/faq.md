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

Premier compiles supported workflows into a `switch ($f.$pc)` state machine. It restores the saved frame and jumps directly to the stored program counter. The time to read and decode that frame depends on the live data. See [Why Premier?](/docs/why-premier) and [Benchmarks](/docs/benchmarks).

## 5. What happens to waiting executions when I deploy new code?

Each compiled workflow carries a `replayPlanHash` of its checkpoint layout. Compatible edits resume seamlessly. When a breaking layout change is needed, pass `[FlowV1, FlowV2]` to `createPremierCellClass({ workflows })` so in-flight runs drain on `FlowV1` while new executions start on `FlowV2`. If an incompatible build is deployed without keeping the old version registered, affected executions are marked `BLOCKED` without corrupting state, and `premier inspect <new> --diff <previous>` catches breaking changes in CI before deploy. See [Deploy](/docs/deploy) and [Production Operations](/docs/production-operations).

## 6. How are secrets kept out of SQLite?

`ctx.secret("NAME")` returns a reference containing the secret name. Resolve it with `secret(ref)` inside a step or compensation. The compiler checks known secret values across waits and the checkpoint codec rejects wrapped secrets. Once you expose a string to a provider, keep it out of logs and return values. See [Secrets and security](/docs/security).

## 7. Does Premier call AI models directly?

No. `durableGenerate` from `@premierdev/ai` wraps your own model call, caches its output once across restarts, and enforces a per-execution `usd_nanos` budget cap. See [AI calls](/docs/primitives#ai-calls-durablegenerate).

## 8. Does each workflow get its own database?

Each cell owns one SQLite database and one alarm, and can host many executions. Route requests by cell key via `createPremierWorkerHandler`. A `ctx.mutate` transaction includes the domain writes and a recoverable result. The workflow can reuse that result if the next checkpoint is interrupted.

## 9. Can I query across cells?

No. Cells are isolated single-writer SQLite databases. For cross-tenant analytics or reporting, write summaries to your external database from a `ctx.step`.

## 10. Am I locked into Cloudflare?

The runtime uses `DoStorageAdapter` for SQLite, key-value storage and a single alarm. The supported deployment path targets Cloudflare Durable Objects. The Node adapter is for testing. Another production host needs its own adapter, single-writer routing, wake-ups and recovery testing. See [Where does it run?](/docs/where-it-runs).
