# Comparing real engines

Use the same **application** in each engine and keep its SDK, compiler, durable storage and scheduler. The local [replay control](../run.ts) isolates the cost of re-reading history. It cannot establish performance against another product.

## PostgreSQL approval

[The runner](./approval.ts) uses Premier's preview transition worker and the open-source DBOS TypeScript SDK. Both share one Node process, one pg pool, one fresh local PostgreSQL 17 container with disk-backed storage and one application callback. Each process runs one workflow at a time. The container listens on a random loopback port and is removed with its anonymous volume on exit. The harness ignores external database URLs.

| Calls after approval | Engine | First p50 / p95, ms | Repeat p50 / p95, ms |
| --- | --- | ---: | ---: |
| 1 | Premier preview | 4.926 / 5.410 | 4.990 / 5.533 |
| 1 | DBOS 5.7.0 | 18.421 / 19.657 | 18.310 / 19.360 |
| 3 | Premier preview | 8.899 / 9.542 | 8.922 / 9.478 |
| 3 | DBOS 5.7.0 | 28.875 / 30.018 | 28.760 / 30.987 |

[First run](./pg-approval-first.json) and [repeat](./pg-approval.json) each include raw times, SDK versions, compiler hash, bundle hash and database settings. Both used Node 24.22.2 on zeppelin, PostgreSQL 17.12, synchronous commit and fsync. The repeat used the typed runner after adding TypeScript annotations and forwarding the pool observer via Reflect.apply. Each case alternates which engine goes first for 12 warmup pairs and 100 measured pairs. Premier finished earlier in 400 of 400 measured pairs.

### Timing boundary

1. Compile the Premier workflow, register the DBOS workflow and warm both engines. Use fresh random execution IDs.
2. Confirm that the receiver is waiting. Premier returns a waiting snapshot. DBOS 5.7.0 registers its listener, then checks for messages. The harness observes the first empty query for that ID and fails on timeout if the query changes. No engine state is modified by the observer.
3. Start the timer, deliver the same 1,023-byte JSON approval, run one or three sequential steps, and stop when the caller receives the completed result. Premier uses `deliverEvent`. DBOS uses [send and recv](https://docs.dbos.dev/typescript/tutorials/workflow-communication) and waits for [the invoked handle's result](https://docs.dbos.dev/typescript/reference/methods). Timing only the DBOS send would measure enqueue acknowledgment.
4. After timing, verify the workflow output, durable status, receipt count, call count and distinct provider keys. Each provider is the same local asynchronous increment with deduplication by key. It has no network delay. Neither workload retries rejected callbacks.

DBOS durably enqueues and consumes a message, including messages sent before an active receive. Premier's preview requires a matching active wait and can commit consumption with the next intent. This difference matters when events can arrive early. DBOS keeps the waiting receiver live. The comparison excludes process recovery, startup, queue depth, external HTTP, multi-tenant load and hosted cost. It has no bearing on a full cell with compensations or cancellation. A DBOS win or loss here says nothing about a different engine.

### Reproduce

Run from the repository root with Node 24, the workspace dependencies, a current Premier compiler, Docker and `postgres:17-alpine` already present. The optional SDKs live under this directory. Production packages do not depend on them.

```sh
npm ci --prefix benchmarks/engines --workspaces=false --ignore-scripts --no-audit --no-fund
node benchmarks/engines/approval.ts --smoke
node benchmarks/engines/approval.ts
```

The full command writes `target/benchmarks/pg-approval.json`. Each index in the two sample arrays identifies a pair. Compare image IDs as well as version numbers when reproducing the result.

## Self-hosted Vercel Workflow

The [Workflow SDK comparison](./vercel/README.md) uses the generated route, a real hook, Graphile Worker and Postgres World. It measures approval through the caller receiving the result in both SDKs. We tested a two-slot in-process handler with live subscriptions enabled and a one-slot loopback HTTP setup. The preview worker completed sooner at p50 and p95 for one and three calls in both runs of each configuration. The result includes Workflow's queue, while Premier resumes inline. Each comparison has its own paired Premier samples. Avoid ranking the other engines against one another across separate runs.

## Comparisons still required

| Workload | Implementation boundary | Check before publishing |
| --- | --- | --- |
| Early or duplicate approval | Enqueue before a receiver exists, then resend the same identity | Require durable deduplication and a single provider effect. Record an unsupported case if the engine cannot buffer it. |
| Self-hosted Vercel Workflow breakdown | Keep the same [Postgres World](https://workflow-sdk.dev/worlds/postgres) and [hook](https://workflow-sdk.dev/docs/foundations/hooks) | Separate enqueue and durable completion from the client-visible time already measured. |
| Temporal | Use [regular Activities](https://docs.temporal.io/encyclopedia/retry-policies) and a persistent server. Measure Local Activities separately. | Match attempt limits. Separate worker restart from server restart and record task queue delay. |
| Restate | Use a [persistent server](https://docs.restate.dev/server/deploy/docker), a workflow promise for approval and its native journal. | Keep its storage topology explicit. Verify duplicate resolution and attach to a completed workflow after restart. |
| Provider faults and latency | Shared HTTP fixture with independent deduplication. Include 0 and 20 ms delay, 1% transient errors and termination just after acceptance. | Count requests, distinct effects and key changes. Separate ambiguous crashes from known failures. |
| Throughput and tails | Fixed offered load at 1, 32 and 256 active workflows, same resource caps | Report achieved requests per second, errors, p50, p95, p99, CPU and durable writes separately. Include queued time and unfinished work. |

Do not combine different persistence guarantees or count a missing capability as a speed win. Use a separate observer with the same transport when measuring remote clients. Keep the original replay suite as a regression test alongside these runs.
