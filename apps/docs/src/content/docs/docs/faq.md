---
title: FAQ
description: Common questions about Premier's compiler, checkpoints, hosts and runtime.
---

## 1. How do I install Premier?

Use Node.js 24.22+ (24.x) or 26.12+ (26.x). Run `npx create-premier my-app`, enter `my-app`, then run `npm install`, `npm run compile` and `npm test`. The [quickstart](/docs/quickstart/) uses simulated providers and needs no cloud credentials.

## 2. Do I need Rust installed?

The CLI uses optional npm packages for Windows x64, macOS x64 and ARM64, and Linux x64 and ARM64. On these targets, keep optional dependencies enabled and npm can install the native compiler without a Rust toolchain.

## 3. Can I use any npm package inside a workflow?

Use packages supported by the host. In your own Node app, that is any package your app can use. A Node-only dependency that works in a local test may fail in a Cloudflare Worker. Put asynchronous provider calls inside a `ctx.step` callback. The workflow body supports a narrower set of TypeScript constructs and durable waits. See [Workflows](/docs/workflows/).

## 4. How is this different from a replay-based engine?

Premier compiles supported workflows into a `switch ($f.$pc)` state machine. It restores the saved frame and jumps directly to the stored program counter. The time to read and decode that frame depends on the live data. See [Why Premier?](/docs/why-premier/) and [Benchmarks](/docs/benchmarks/).

## 5. What happens to waiting executions when I deploy new code?

Compare the checkpoint plans with `premier inspect <new> --diff <previous>`. For distinct plans with the same workflow name, keep both builds registered. Existing runs use their stored plan while new starts use V2. On a cell, pass `workflows: [FlowV1, FlowV2]`. With `createWorker`, pass `workflows: [FlowV2], retainedWorkflows: [FlowV1]`. If both versions share a replay hash, the latest implementation can run against old receipts. Test provider and compensation changes even when the hashes match.

Without a compatible plan, a run on a cell can become `BLOCKED`. With `createWorker` it waits, and the worker reports `PREMIER_E_BUILD_MISSING`. Keep the old compiled module and its dependencies until its runs drain. See [Deploy a new version](/docs/where-it-runs/#deploy-a-new-version) for Node and [Deploy](/docs/deploy/) for Cloudflare.

## 6. How are secrets kept out of the database?

`ctx.secret("NAME")` returns a reference containing the secret name. Resolve it with `secret(ref)` inside a step or compensation. The compiler checks known secret values across waits and the checkpoint codec rejects wrapped secrets. Once you expose a string to a provider, keep it out of logs and return values. See [Secrets and security](/docs/security/).

## 7. Does Premier call AI models directly?

You supply the provider. `durableGenerate` records completed results and accounts for model costs in integer nanodollars. A reservation limits what the runtime authorizes. The provider controls the actual charge, and interrupted calls can have a cost even when no response arrives. See [AI calls](/docs/primitives/#ai-calls-durablegenerate).

## 8. Does each workflow get its own database?

With `createWorker`, all runs are rows in one PostgreSQL schema or one SQLite file, and each run has its own private state. On a cell host, each cell owns one SQLite database and one alarm, and can host many executions. Route requests by cell key via `createPremierWorkerHandler`. A `ctx.mutate` transaction includes the domain writes and a recoverable result. The workflow can reuse that result if the next checkpoint is interrupted.

## 9. Can I list every run?

With `createWorker`, yes. `worker.list()` covers every process on the database and filters by status and workflow. Cells are isolated single-writer SQLite databases, so there you list one cell at a time. For cross-tenant analytics or reporting, write summaries to your external database from a `ctx.step`.

## 10. Am I locked into Cloudflare?

No. `createWorker` runs the same engine inside [any Node app and keeps its state in your PostgreSQL](/docs/where-it-runs/#any-node-app-with-postgresql). You need no Cloudflare account for it.

Some features need a cell: `ctx.mutate`, schedules, shared limits, channels, streams and search. A cell can run on Cloudflare Durable Objects, on [workerd that you run yourself](/docs/hosting/) or in a [Node service](/docs/where-it-runs/#persistent-node-service-preview), which is a preview with no automatic failover. [What works where](/docs/where-it-runs/#what-works-where) has the full list.

## 11. Can a payment or email happen twice?

Yes. A provider may accept a request just before the worker loses its connection. Forward the step's `idempotencyKey`, keep a way to look up a receipt, and make undo calls idempotent too. An RPC idempotency key, an execution ID or an `eventId` deduplicates requests to Premier. It cannot deduplicate a separate request to your provider. [Try a lost response](/docs/migrating-a-job/).

## 12. Can I use it with Express, Fastify, NestJS, Next.js or Hono?

Yes. `createWorker` returns a plain object that you call from your own routes. See [Use it in your framework](/docs/where-it-runs/#use-it-in-your-framework). Compile your `.cell.ts` files before the app builds or starts. There is a Vite plugin, but none for Next.js, webpack or esbuild yet.

## 13. Which databases work?

PostgreSQL 13 or later, and SQLite files for one machine. DynamoDB and MySQL are not supported.
