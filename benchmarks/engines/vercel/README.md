# Self-hosted Workflow SDK and Premier on PostgreSQL

Both configurations used Node 24.22.2 and PostgreSQL 17.12 on zeppelin. Results apply to one warm approval at a time with local effects and a 1,023-byte payload. Each row compares SDK calls through the completed result. Use each configuration's own Premier times.

## In-process delivery, two worker slots

The [first run](./pg-approval-direct-first.json) and [repeat](./pg-approval-direct.json) use Graphile Worker and the Postgres World's `registerHandler` API. Two slots allow live event subscriptions. The runner observes the successful `hook_created` write and checks registration through `getHookByToken` before starting the timer. It checks that no HTTP requests reached the loopback server.

| Calls after approval | Engine | First p50 / p95, ms | Repeat p50 / p95, ms |
| --- | --- | ---: | ---: |
| 1 | Premier preview | 4.852 / 5.225 | 4.898 / 5.386 |
| 1 | Workflow 5.10.1 + Postgres World 5.6.3 | 62.979 / 74.228 | 63.512 / 76.709 |
| 3 | Premier preview | 9.025 / 9.892 | 8.883 / 9.524 |
| 3 | Workflow 5.10.1 + Postgres World 5.6.3 | 96.512 / 104.210 | 96.228 / 105.059 |

An earlier setup waited for the first handler to return. That let Workflow's five-second hook listener expire before sending approval. We stopped the incomplete run and changed the readiness check so the listener can stay active.

## Loopback HTTP delivery, one worker slot

The [first run](./pg-approval-first.json) and [repeat](./pg-approval.json) use one queue slot. Postgres World 5.6.3 disables live event subscriptions in this configuration. Waiting for the first HTTP response establishes that Workflow has parked.

| Calls after approval | Engine | First p50 / p95, ms | Repeat p50 / p95, ms |
| --- | --- | ---: | ---: |
| 1 | Premier preview | 4.994 / 5.360 | 4.955 / 5.395 |
| 1 | Workflow 5.10.1 + Postgres World 5.6.3 | 60.553 / 71.280 | 60.197 / 71.407 |
| 3 | Premier preview | 9.189 / 10.015 | 9.104 / 9.796 |
| 3 | Workflow 5.10.1 + Postgres World 5.6.3 | 100.996 / 111.024 | 103.311 / 115.469 |

Premier's preview worker resumes inline in both comparisons. Workflow uses its durable queue in both. Changing queue slots and transport together prevents attributing any difference to HTTP alone. These measurements cannot isolate compiler speed, predict hosted performance, or establish feature parity.

## Approval and completion milestones

The `--phases` runs used Premier at `a32e4bd`. The observer records when the SDK or store promise resolves on the same Node clock. Each value below is cumulative from approval submission in milliseconds, p50 / p95. These are client observations, which include the database reply and scheduling delays. The probe issues no extra queries during the timed call.

| Workflow delivery | Calls | Workflow wake enqueued | Workflow completion | Workflow result | Premier event + intent | Premier completion | Premier result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [In process](./pg-phases-direct.json) | 1 | 12.39 / 13.99 | 60.25 / 67.88 | 62.34 / 70.26 | 2.84 / 3.29 | 4.85 / 5.63 | 4.87 / 5.64 |
| In process | 3 | 12.37 / 14.90 | 95.82 / 109.64 | 97.68 / 111.66 | 2.77 / 3.19 | 8.93 / 9.75 | 8.94 / 9.76 |
| [Local HTTP](./pg-phases-http.json) | 1 | 12.24 / 13.81 | 58.60 / 67.29 | 60.56 / 69.51 | 2.76 / 3.05 | 4.76 / 5.11 | 4.77 / 5.12 |
| Local HTTP | 3 | 12.04 / 13.37 | 99.90 / 111.09 | 101.85 / 113.36 | 2.77 / 3.19 | 8.85 / 9.84 | 8.86 / 9.85 |

Workflow records the approval, queues the wake, then later writes `run_completed`. Premier commits the event and first provider intent together and resumes inline. The final receipt and completed state share a transaction. Both engines performed the same number of local provider calls. Each file also records the hook write and the return from `resumeHook`.

Premier reached both observed completion and the client-visible result first in all 400 measured pairs. Within each Workflow sample, subtracting observed completion from the returned result gave median gaps of 1.92–2.10 ms across the four cases. Most of the difference occurred earlier. This test cannot attribute that time to queueing alone. It covers a warm receiver and a single active workflow.

## Reproduce

From the repository root, use Node 24, the built Premier compiler and installed workspace dependencies. Docker must already have the `postgres:17-alpine` image. Use a local environment without custom `WORKFLOW_*` settings. The benchmark creates a disposable database on a random loopback port. It needs no Vercel account or deployment.

```sh
npm --prefix benchmarks/engines/vercel --workspaces=false --ignore-scripts --no-audit --no-fund ci
node benchmarks/engines/vercel/approval.ts --smoke
node benchmarks/engines/vercel/approval.ts
node benchmarks/engines/vercel/approval.ts --in-process --smoke
node benchmarks/engines/vercel/approval.ts --in-process
node benchmarks/engines/vercel/approval.ts --phases --in-process
node benchmarks/engines/vercel/approval.ts --phases
```

The pinned [standalone compiler](https://github.com/vercel/workflow/blob/workflow%405.10.1/packages/builders/src/standalone.ts) builds the real workflow and combined route under this directory's ignored `target/`. The harness starts the generated workflow by its manifest ID. It uses [Postgres World](https://workflow-sdk.dev/worlds/postgres), its official bootstrap migrations and Graphile Worker. Both engines share one ten-connection pool. The harness requires `fsync` and synchronous commits.

Each case parks one execution before timing. Workflow must return the run's [registered hook](https://workflow-sdk.dev/docs/foundations/hooks). Premier must report a waiting execution. The timer covers sending the same approval through each SDK and receiving the completed result, including `await run.returnValue` for Workflow.

Both run one or three sequential calls to the same in-process provider, with retries disabled. Each run checks the returned number, completed status, durable event, step receipts and distinct provider keys. Setup, verification and 12 warmup pairs per case stay outside the samples. The engines alternate order across 100 pairs per case. Reports include raw samples and nearest-rank percentiles in `target/benchmarks/vercel-approval.json` or `target/benchmarks/vercel-approval-direct.json` at the repository root. Smoke runs write a separate `-smoke.json`.
