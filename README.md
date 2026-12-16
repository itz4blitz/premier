<h1 align="center">
  <a href="https://premier.dev/"><img src="assets/brand/premier-readme.png" width="100%" alt="Premier — Async TypeScript that never loses its place. Replay-free durable workflows." /></a>
</h1>

<p align="center">
  <strong><a href="https://premier.dev/docs/quickstart/">Quickstart</a></strong> ·
  <a href="https://demo.premier.dev/">Live&nbsp;playground</a> ·
  <a href="https://premier.dev/compiler-examples/">Compiler&nbsp;examples</a> ·
  <a href="https://premier.dev/docs/api-reference/">API&nbsp;reference</a> ·
  <a href="https://premier.dev/docs/benchmarks/">Benchmarks</a>
</p>

**Premier is a TypeScript framework for workflows that outlive a request.** A refund can wait a week for approval. A trial can send a reminder on day three. Write the sequence as one async function, even when a different worker will finish it.

The compiler turns supported TypeScript into a state machine. Each checkpoint holds the next instruction and the variables the workflow still needs. A fresh process resumes there without replaying the function from the top. Run it [inside any Node app and keep the state in your PostgreSQL](#run-it-in-your-node-app), or on [Cloudflare Durable Objects](https://premier.dev/docs/deploy/).

## Run a refund locally

Use **Node.js 24.22+ (24.x) or 26.12+ (26.x)** for the starter. The compiler comes prebuilt. The starter simulates payments and risk checks, so you can test without credentials or a cloud account.

```bash
npx create-premier my-app
cd my-app
npm install
npm test
```

Look for **`capture after eviction`**. The test places a hold, advances the clock two days, discards the in-memory runtime and delivers an approval. It checks that the provider received **one hold** and that capture used the original receipt.

<picture>
  <source media="(max-width: 600px)" srcset="assets/brand/refund-workflow-compact.svg" />
  <img src="assets/brand/refund-workflow.svg" width="100%" alt="The refund records a hold in SQLite and waits through a worker restart. Approval captures the hold. Decline or timeout releases it." />
</picture>

See what the compiler keeps across the wait.

```bash
npx premier inspect src/refund.cell.ts
```

Find `await-mgr` in the checkpoint list. It keeps the hold receipt, risk assessment and a reference to the payment secret. Your app sends the event named `manager-approval` to resume that execution. [Try the signed HTTP request](https://premier.dev/docs/calling-from-your-app/#try-the-refund-starter).

## Write a workflow

Here’s the approval part on its own. The request time and order ID survive the wait. If nobody answers within seven days, the wait throws `PREMIER_E_WAIT_TIMEOUT`.

```ts
import { premier } from "@premierdev/core";

export const approval = premier.durable(
  { name: "approval" },
  async (ctx, order: { id: string }) => {
    const requestedAt = await ctx.now();
    const decision = await ctx.waitEvent<{ approved: boolean }>(
      "review", "manager-approval", { timeout: "7d" },
    );
    return { orderId: order.id, requestedAt, approved: decision.approved };
  },
);
```

<details>
<summary><strong>Run this example across a restart in the starter project</strong></summary>

In `my-app`, save the workflow above as `src/approval.cell.ts`. Compile it separately so the starter’s existing refund configuration stays intact.

```bash
npx premier compile src/approval.cell.ts -o .premier/generated/approval.compiled.ts
```

Save the following as `test/approval.test.ts`. The test harness uses a real SQLite database in memory. Eviction replaces the runtime while keeping that database.

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { createTestRuntime } from "@premierdev/testing";
import { approval } from "../.premier/generated/approval.compiled.ts";

test("approval survives a restart", async (t) => {
  const rt = await createTestRuntime({ clockStartMs: 1_800_000_000_000 });
  t.after(() => rt.close());

  const run = await rt.start(approval, { id: "ord_42" });
  assert.equal(run.status()?.waitKind, "WaitEvent");
  await rt.clock.advance("2d");
  await rt.simulateEviction(run);
  await rt.deliverEvent(run, "manager-approval", { approved: true });

  assert.deepEqual(await run.result(), {
    orderId: "ord_42", requestedAt: 1_800_000_000_000, approved: true,
  });
});
```

The starter’s `npm test` runs its refund file. Run your new test directly.

```bash
node --test test/approval.test.ts
```

The assertion checks that the timestamp still belongs to the original request, two days before approval. [Test timeouts and interrupted steps](https://premier.dev/docs/testing/).

</details>

## Where durability begins and ends

| Operation | What survives a restart | What your code handles |
| --- | --- | --- |
| `ctx.sleep` or `ctx.waitEvent` | The resume position, live variables and wake condition | Choose a deadline and decide what happens on timeout. |
| `ctx.step` | A recorded result, or the original key for a retry | Send the key to a provider that deduplicates writes. |
| `ctx.mutate` (cell hosts only) | SQLite writes and a recoverable result committed together in one cell | Keep network calls outside the transaction. |
| `compensate` | Registered undo handlers and their progress | Make each undo safe to retry and reconcile failed reversals. |

**A lost response can mean a successful write.** A provider may place a hold just before the worker loses the receipt. Save the hold’s idempotency key so you can look it up later. Give the release operation its own key. [Reproduce a lost response](https://premier.dev/docs/migrating-a-job/) or [walk through rollback](https://premier.dev/docs/sagas/).

## Run it in your Node app

Premier can run as a library inside your app, on any host that runs Node and can reach PostgreSQL. You need no queue, no extra server and no cloud account. This needs Node.js 24.22+ (24.x) or 26.1+. It is in this checkout and needs a newer build than npm 0.1.8.

```bash
npm install @premierdev/core @premierdev/runtime pg
npm install --save-dev @premierdev/cli @types/pg
npx premier compile src/approval.cell.ts -o src/generated/approval.compiled.ts
```

```ts
import pg from "pg";
import { postgresStore } from "@premierdev/runtime/postgres";
import { createWorker } from "@premierdev/runtime/worker";
import { approval } from "./generated/approval.compiled.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on("error", console.error);
const worker = createWorker({ store: postgresStore(pool), workflows: [approval] });
worker.run(); // wakes sleeping workflows and takes over from processes that died

await worker.start(approval, { id: "ord_42" }, { id: "ord_42" });
await worker.deliverEvent("ord_42", "manager-approval", { approved: true });
console.log(await worker.result("ord_42"));
```

Call the same `worker` from [Express, Fastify, NestJS, Next.js or Hono](https://premier.dev/docs/where-it-runs/#use-it-in-your-framework). Run as many processes as you like on one database. If one dies, another finishes its work. For local development, `sqliteStore("dev.sqlite")` needs no database server.

- **Compile first.** Your app imports the compiled file. Run `premier compile` before it builds or starts, or use the [Vite plugin](packages/vite). There is no plugin for Next.js, webpack or esbuild yet.
- **Keep one process running.** A serverless function can start runs and deliver events. Timers, long retry delays and recovery need a process that has called `worker.run()`.
- **Some features need a cell.** `ctx.mutate`, repositories, schedules, shared limits, channels, streams and search do not work here. There is no dashboard and no automatic removal of old runs yet. [What works where](https://premier.dev/docs/where-it-runs/#what-works-where).

The [postgres-worker example](examples/postgres-worker) is a complete app with a plain Node HTTP server. The guide covers [deploys, retries, secrets and migrations](https://premier.dev/docs/where-it-runs/#any-node-app-with-postgresql).

## Run it in a cell

A **cell** is a small host with its own SQLite database and one alarm. It can hold many workflow executions, and it has the features that need a shared database. Your server authenticates the user and [signs requests](https://premier.dev/docs/calling-from-your-app/) to the cell.

- **Cloudflare** runs cells as [Durable Objects](https://premier.dev/docs/deploy/). There is no database to set up and no process to keep alive. The starter includes a Worker entry point. You can run the same Worker yourself on [workerd](https://premier.dev/docs/hosting/).
- **Node.js 24+** can also run a single-owner cell backed by a SQLite file. The [Node starter](packages/create-premier/README.md) in this checkout includes signed HTTP, alarm recovery, a Dockerfile and an independent deployment lock. Choose `--target node`, `--target cloudflare` or `--target both`. The published 0.1.8 starter predates this selection.
- **VMs and Kubernetes** can host the [same container](examples/portable-host/) with a persistent volume. [One HTTP adapter](examples/portable-client/) covers Fetch, AWS Lambda, Azure Functions and Express-style requests, with examples for Vercel, Netlify, Google Cloud Run functions and other hosts. The example delegates durable work to the cell.
- **Other hosts** can implement [`CellStorageAdapter`](https://premier.dev/docs/where-it-runs/). The host must commit SQLite and key-value changes together, route each cell to one owner and deliver alarms after a restart.

Two things are the same on every host.

- **Local tests** use [`@premierdev/testing`](packages/testing) with Node’s built-in SQLite, a simulated clock and crash injection.
- **Upgrades** need a compatible checkpoint layout. The starter’s [deployment lock](https://premier.dev/docs/deploy/#4-run-and-deploy) records the reviewed build. Check changes against that baseline and keep older builds available until [all references have drained](https://premier.dev/docs/production-operations/#step-3-verify-drain-and-remove-the-old-version).

## Explore Premier

| I want to… | Start here |
| --- | --- |
| Decide between a queue and a workflow | [Why Premier?](https://premier.dev/docs/why-premier/) · [Benchmarks](https://premier.dev/docs/benchmarks/) |
| Build onboarding, billing or approval flows | [Recipes](https://premier.dev/docs/recipes/) · [Workflow syntax](https://premier.dev/docs/workflows/) · [AI approval example](examples/ai-approval-agent) |
| Understand a compiler decision | [Generated code](https://premier.dev/compiler-examples/) · [Checkpoint internals](https://premier.dev/docs/architecture/) · [Error codes](https://premier.dev/docs/errors/) |
| Operate it in production | [Secrets and security](https://premier.dev/docs/security/) · [Monitoring, recovery and retention](https://premier.dev/docs/production-operations/) |
| Check release status and limitations | [Releases](https://github.com/itz4blitz/premier/releases) · [Implementation review](docs/IMPLEMENTATION_REVIEW.md) · [Architecture decisions and open work](docs/adr/README.md) |

<details>
<summary><strong>Package directory</strong></summary>

| Package | Purpose |
| --- | --- |
| [`create-premier`](packages/create-premier) | Generate a project with a workflow, tests and a Worker entry point. |
| [`@premierdev/core`](packages/core) | Define workflows and durable operations. |
| [`@premierdev/cli`](packages/cli) | Check, inspect and compile workflows and verify deployment locks. |
| [`@premierdev/runtime`](packages/runtime) | Run workflows in your Node app or in a cell, and sign requests. |
| [`@premierdev/client`](packages/client) | Call cells over HTTP, use [query and SSR adapters](https://premier.dev/docs/adapters/) or add [Cap’n Web batches and WebSockets](https://premier.dev/docs/capnweb/). |
| [`@premierdev/testing`](packages/testing) | Advance time, simulate evictions and inject crashes. |
| [`@premierdev/ai`](packages/ai) | Record model results and account for per-execution costs. |
| [`@premierdev/cde`](packages/cde) | Encode checkpoint data with deterministic CBOR. |
| [`@premierdev/vite`](packages/vite) | Compile workflows for server builds and keep cells out of browser bundles. |

</details>

## Develop from source

The quickstart installs the published npm release. To test this checkout, use **Node.js** as above, **pnpm 12.18.0** and **Rust 1.98+**.

```bash
git clone https://github.com/itz4blitz/premier.git
cd premier
pnpm install --frozen-lockfile
cargo build --locked -p premier_compiler_cli -p premier_lsp
pnpm smoke:pack
```

`pnpm smoke:pack` installs the local package tarballs into a fresh project and exercises the signed refund guide. Run `pnpm test` for the framework suite. The [documentation site](apps/docs) has separate checks.

```bash
pnpm --filter @premierdev/docs test
pnpm --filter @premierdev/docs build
```

[Contribute](CONTRIBUTING.md) · [Report a vulnerability privately](SECURITY.md) · [Documentation](https://premier.dev/docs/)

Dual-licensed under [MIT](LICENSE-MIT) or [Apache 2.0](LICENSE-APACHE).
