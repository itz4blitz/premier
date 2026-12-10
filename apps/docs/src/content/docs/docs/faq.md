---
title: FAQ
description: Answers to common questions about Premier's replay-free architecture, provider-agnostic SQLite runtime, Cloudflare Durable Objects flagship target, and v0.1 status.
---

## 1. Can I install it from npm?

Yes. `v0.1.0` is published on npm under `@premierdev/*` and `create-premier` with GitHub Actions OIDC SLSA provenance. Run `npx create-premier my-app` to scaffold, compile, and test a project without installing Rust. See the [quickstart](/docs/quickstart).

## 2. Is it ready for production?

It is early pre-1.0 (`v0.1.0`). The runtime is tested across Node (`node:sqlite`), real `workerd` (Miniflare), and the live Cloudflare SQLite Durable Object demo at [demo.premier.dev](https://demo.premier.dev), but the API can still change before `1.0`.

## 3. Can I use any npm package inside a workflow?

Inside a `ctx.step` callback, yes: it is ordinary code. The workflow body itself is compiled, and the compiler restricts it. It refuses a raw `await` of anything that is not a `ctx` operation, `function` and `class` declarations inside the handler, an operation that is not awaited where it is made, and a few `await` positions. See [Workflows](/docs/workflows).

## 4. How is this different from a replay-based workflow engine?

A replay-based engine wakes a workflow by running the function again from the top against the recorded results of its finished steps. Premier compiles the function into a state machine and stores its live variables at each checkpoint, so a wake-up continues from the stored frame.

What this does not remove: code between two checkpoints can still run twice after a crash, and changing a workflow while executions wait is still a compatibility problem. See [Why Premier?](/docs/why-premier). Premier is TypeScript-only and unproven. An established engine is the safer choice for production work today.

## 5. What happens to waiting executions when I deploy new code?

Each compiled workflow carries a hash of its checkpoint layout. If the new build's hash equals the old one, waiting executions continue on the new code. If it differs, each affected execution becomes `BLOCKED` when the new build picks it up: nothing runs and nothing stored changes. Redeploying a build with the original hash unblocks it.

`premier inspect <new> --diff <previous>` tells you before the deploy. You have to run it yourself. There is no migration of stored state and no way to run two versions side by side. See [Deploy](/docs/deploy).

## 6. How are secrets kept out of stored state?

`ctx.secret("NAME")` gives the workflow a reference that holds only the name. The value is read inside a step with `secret(ref)`. A `Secret` object cannot be encoded into a checkpoint, and a compiler lint (`PREMIER_E301`) reports a secret value held across a wait. Errors stored from a step have the secrets that step read replaced with a placeholder.

The limits: the raw string from `.expose()` is an ordinary string, and if your step returns it, it is stored. The lint does not follow a value through a function call. See [Secrets and security](/docs/security).

## 7. Does Premier call AI models?

No. `durableGenerate` from `@premierdev/ai` wraps a model call that you provide as a function. It stores the output once, so a resumed workflow does not make the call again, and it counts the cost you report against a per-execution budget. See [AI calls](/docs/primitives#ai-calls-durablegenerate).

## 8. Does each workflow get its own database?

Each cell does. A cell is an isolated runtime instance with one SQLite database and one alarm—on the flagship Cloudflare Durable Objects target, one Durable Object—and it can hold many executions. Which cell a request goes to is your choice: `createPremierWorkerHandler` routes by the `x-premier-cell` header, or by a function you pass. `ctx.mutate` lets a workflow read and write tables in its cell's database in the same transaction as its checkpoint.

A cell runs on one thread. Each execution runs one turn at a time. Different executions can be in a turn at once, interleaving while their steps wait on I/O. A cell keeps every finished execution, so its storage grows. When running on Cloudflare Durable Objects, it is subject to Cloudflare's limits for a Durable Object. The project has not measured throughput or cost.

## 9. Can I query across cells?

No. There is no cross-cell query, no export pipeline and no analytics integration. If you need reporting across all your data, keep that data in your own database and write to it from steps.

## 10. Am I tied to Cloudflare?

Architecturally, no — in v0.1 out of the box, **Cloudflare Durable Objects** is the flagship and only built-in production target.

The Rust compiler (`@premierdev/cli`) emits plain TypeScript with zero Cloudflare imports, and `PremierCellRuntime` talks to storage exclusively through the minimal `DoStorageAdapter` interface in `packages/runtime/src/schema.ts` (SQLite + KV + `transactionSync` + `setAlarm`). Two implementations ship in v0.1: `createWorkerdStorageAdapter` / `createPremierCellClass` for Cloudflare Durable Objects, and the in-memory `node:sqlite` adapter in `@premierdev/testing` for local Node tests.

No built-in adapters ship in v0.1 for Postgres, AWS, Fly, or self-hosted clusters (self-hosting is described in a design document with no code). If you want another host today, you would need to implement `DoStorageAdapter` and supply single-writer routing and wake alarms yourself. See [Where does it run?](/docs/where-it-runs).

## 11. What exists today and what is planned?

**Exists:** the compiler (`@premierdev/cli`: `check`, `compile`, `inspect`, `lock-verify`), the provider-agnostic SQLite runtime (`PremierCellRuntime` + `DoStorageAdapter`) with checkpoints, steps, waits, fan-out and compensations, the flagship Cloudflare Durable Objects adapter (`createWorkerdStorageAdapter`, `createPremierCellClass`, `createPremierWorkerHandler`), the signed RPC route and client, the Node `node:sqlite` test harness (`@premierdev/testing`), the codec, cron and rate-limit functions, the AI ledger, a Vite plugin and a scaffolder.

**Partly:** lints for determinism, secrets and SQL, with stated limits; WebSocket channel helpers that no route serves; a minimal language server.

**Planned, with no code:** built-in production adapters outside Cloudflare (Postgres, AWS, Fly, self-hosted clusters), a type oracle, state migrations, streaming RPC, schedules as a primitive, search, webhooks, uploads, authentication, observability, compression and spillover of large values.

The [README](https://github.com/itz4blitz/premier#what-works-what-is-partial-what-is-planned) has the table.
