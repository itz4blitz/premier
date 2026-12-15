# Comparing real engines

Use the same **application** in each engine and keep its SDK, compiler, durable storage and scheduler. The local [replay control](../run.ts) isolates the cost of re-reading history. It cannot establish performance against another product.

| Question | Evidence | What changes |
| --- | --- | --- |
| Does a new build improve resume latency? | [Paired revision measurements](../portable-worker.md) | Change only the Premier build and alternate their order. |
| Where does reading history become expensive? | [Replay matrices](../repeat-resume.ts) | Vary prior steps, dispatch and SQL reuse. Keep the replay implementation fixed. |
| How quickly does an application receive a result? | [Warm history](#does-a-longer-history-change-approval-time) and [queued approval](#approvals-before-the-receiver-is-ready) | Run the actual engines with matching inputs and verify durable effects. |
| Can one slow provider hold up an independent result? | [Two overdue executions](#a-slow-provider-beside-a-fast-one) | Compare bounded delivery across pages and isolate the startup timer. |
| Can a running worker find a retry sooner? | [Notifications on SQLite and PostgreSQL](#notifications-on-a-running-scheduler) | Change only the deadline notification with the same 25 ms recovery interval. |
| How much delay does a retry scheduler add? | [PostgreSQL alarm discovery](#discovering-a-retry-through-postgresql) | Compare two scan intervals with no deadline hint, under a fixed first-attempt rejection. |
| What happens when approvals arrive together? | [Concurrent approvals](#concurrent-approvals) | Include connection pool queueing and time through the last result. |
| How quickly does the backlog drain? | [Fixed arrival rate](#approvals-at-a-fixed-arrival-rate) | Start timing at the scheduled arrival and keep launching even while requests are queued. |
| What if a provider commits and the caller dies? | [Lost response](#lost-provider-response) | Verify stable keys, repeated requests, persisted receipts and distinct effects. |
| How does the full runtime handle a persisted wait? | [Local Workflows](#full-cells-and-local-cloudflare-workflows) | Restart workerd between phases and compare caller-visible completion. |
| How quickly does a fresh Node process recover from disk? | [SQLite restart](#sqlite-process-restart) | Kill a parked worker and time its replacement through caller-visible completion. |
| Can a new process find an expired timer by itself? | [Overdue timer recovery](#overdue-timer-recovery) | Kill before the deadline, wait for expiration and withhold the execution ID until the next callback. |
| What happens if a worker disappears? | [Process restart](#process-restart) | Kill the parked executor. Keep the database. Verify the replacement finishes without rerunning earlier calls. |

The PostgreSQL comparisons use Premier's **preview transition worker**. The local Workflows comparison uses Premier's **full cell runtime**. Each result applies to its workload, durability settings and host. Report those together.

## Full cells and local Cloudflare Workflows

The [workerd runner](./workerd.ts) executes one [TypeScript application](../host-workflow.ts) through two native entry points. Premier compiles the function and runs it in a SQLite Durable Object. The [Cloudflare entry point](./workerd-cell.ts) invokes that function through `step.do` and [`waitForEvent`](https://developers.cloudflare.com/workflows/build/events-and-parameters/). Both complete the same prior steps, wait for the same event and compute the same small result. No step makes an external request. Cloudflare describes [local Workflows as an emulation](https://developers.cloudflare.com/workflows/build/local-development/). These numbers measure local API calls and storage, and say nothing about global replication, production prices or managed service latency.

Each run on zeppelin used Miniflare 5.20261207.1, workerd 1.20261207.1 and Node 24.22.2. Four fresh processes shared a temporary persistence directory. The first parked every execution, the second checked persisted waits, the third resumed them and the fourth verified results, receipts and consumed events. Process startup is outside the timer. Each timed request addresses an ID for the first time in that process. Each depth used 12 warmup pairs and 100 measured pairs per run with alternating engine order.

The caller's clock runs from `dispatchFetch` through reading the response body. Premier dispatches and drives the workflow inline and flushes alarms. Premier's workflow clock is frozen to keep live alarms out of this test. Cloudflare looks up the instance, sends the event and gets the output through a completion subscription from the saved wait cursor. The coarse Worker clock also records the time through `sendEvent`. That is a separate admission measurement. Comparing it with Premier's completed result would mix endpoints and clocks.

| Delivery | Prior steps | Premier p50 / p95, ms | Workflows p50 / p95, ms | Premier repeat | Workflows repeat | Premier faster |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Pure final | 1 | 5.58 / 7.17 | 13.47 / 17.18 | 5.03 / 6.48 | 11.93 / 15.26 | 200 / 200 |
| Pure final | 5 | 5.85 / 8.24 | 15.18 / 20.99 | 5.02 / 6.88 | 13.28 / 16.41 | 200 / 200 |
| Pure final | 16 | 5.80 / 8.17 | 19.44 / 23.45 | 5.16 / 7.00 | 17.27 / 20.54 | 200 / 200 |
| Ordinary | 1 | 5.99 / 8.96 | 12.15 / 16.04 | 5.99 / 9.01 | 11.86 / 16.97 | 200 / 200 |
| Ordinary | 5 | 6.07 / 9.39 | 13.50 / 17.71 | 6.03 / 9.62 | 12.96 / 18.95 | 200 / 200 |
| Ordinary | 16 | 6.20 / 8.54 | 16.77 / 23.12 | 6.07 / 9.11 | 16.38 / 23.01 | 200 / 200 |

The full runtime returned the completed output sooner in 1,200 of 1,200 pairs. The [first pure run](./workerd-terminal-1.json), [pure repeat](./workerd-terminal-2.json), [first ordinary run](./workerd-ordinary-1.json) and [ordinary repeat](./workerd-ordinary-2.json) retain every measurement. These runs used the Premier runtime at `1dede09`. They do not cover external effects, concurrency or unplanned process termination.

Run the two modes in separate processes. Keep each report from `target/benchmarks/workerd-engines[-ordinary].json` before repeating. The ordinary mode disables the compiler's pure final-step evaluator. Both modes still execute a calculation without external I/O.

```sh
node benchmarks/engines/workerd.ts
node benchmarks/engines/workerd.ts --ordinary
node benchmarks/engines/check-pairs.ts benchmarks/engines/workerd-terminal-1.json benchmarks/engines/workerd-terminal-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/workerd-ordinary-1.json benchmarks/engines/workerd-ordinary-2.json
```

## PostgreSQL startup on an existing schema

By default `createPostgresTransitionStore(pool)` sends four setup statements before the first query. After provisioning the schema once, callers can pass `{ initializeSchema: false }` on subsequent starts. This skips those statements. A new schema still needs setup. The first query that touches a missing table fails. A missing due index can make scans slower.

The [attachment benchmark](./pg-attach.ts) times adapter creation through the first due scan with one persisted deadline. Both modes use an initialized schema. The reusable connection is open before measurement. The new connection includes opening the client and connecting to PostgreSQL. Checks of the exact alarm token, the five or one database requests and the unchanged state happen outside the timer. Connection close is excluded.

Each round on zeppelin used PostgreSQL 17.12 with fsync and synchronous commit enabled, 12 warmup pairs and 100 measured pairs per connection mode, alternating order. This measures PostgreSQL startup overhead before an existing worker's first scan. It excludes process startup, callback execution and network transit to a hosted database.

| Connection | Default p50 / p95, ms | Attach p50 / p95, ms | Default repeat | Attach repeat |
| --- | ---: | ---: | ---: | ---: |
| Reused | 3.423 / 3.971 | 0.726 / 0.855 | 3.529 / 3.857 | 0.746 / 0.839 |
| New | 11.985 / 12.611 | 9.031 / 9.988 | 12.002 / 13.442 | 8.991 / 10.266 |

In the [first run](./pg-attach-1.json) and [repeat](./pg-attach-2.json) on `32701b6`, skipping setup finished first in 400 of 400 pairs. The median dropped about 79% on an open connection and 25% with connection setup included. Both paths read the same deadline. The earlier [DBOS recovery comparison](#overdue-timer-recovery) uses default setup throughout.

```sh
node benchmarks/engines/pg-attach.ts
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-attach-1.json benchmarks/engines/pg-attach-2.json
```

## Versioned approvals on PostgreSQL

When the same worker receives an approval for a wait it just saved, the local copy can replace the preliminary read. At `2ced4da` this reduced delivery from **three SQL requests to two**. The first write checks the expected version and epoch and saves the event, intent and recovery deadline. The provider runs after it commits. The second write saves the receipt and result. [PostgreSQL rechecks an update's conditions](https://www.postgresql.org/docs/17/transaction-iso.html#XACT-READ-COMMITTED) after a conflicting update commits. A stale copy cannot authorize a provider call.

The [first](./wait-cache-1.json) and [reverse](./wait-cache-2.json) rounds ran the [history approval workflow](./history.ts) on PostgreSQL 17.12 with fsync and synchronous commit enabled, one warm loopback connection, a 1,023-byte JSON payload and an in-process provider. Each case had four warmups and 48 measured pairs. Execution order alternated within each round and reversed across rounds. Both arms used `deliverEventAt`. The only setting changed was the local budget, from zero to 65,536 bytes. Each trial verifies the event, result, keys, callback count, attempts, receipts, alarm, version, store calls and SQL count.

| Prior steps | Timer requested per delivery request | First delivery p50 / p95, ms | Reverse delivery p50 / p95, ms | Faster pairs |
| ---: | --- | --- | --- | ---: |
| 0 | None | 5.301 / 6.066 → 4.316 / 5.130 | 4.779 / 5.618 → 3.895 / 4.917 | 94/96 |
| 16 | None | 4.781 / 6.018 → 3.959 / 4.727 | 4.863 / 6.134 → 4.110 / 5.338 | 90/96 |
| 0 | 5 ms | 42.152 / 43.627 → 26.509 / 27.703 | 42.308 / 43.286 → 26.468 / 28.188 | 96/96 |
| 16 | 5 ms | 45.128 / 54.818 → 29.026 / 38.850 | 51.413 / 55.331 → 35.477 / 38.684 | 95/96 |

Delivery p50 and p95 improved in **4/4** cases twice. Active time, the sum of start through park and approval through result for each trial, improved at both percentiles twice in **3/4**. With 16 earlier calls and no injected delay, parking p95 rose by 1.47 and 1.70 ms. Active p95 rose from 46.718 to 48.103 ms and 47.824 to 48.733 ms. This comparison cannot attribute all variation in a 17-commit start to copying a single wait.

**The timer rows do not estimate a 5 ms network.** Windows timers overshot. Total median delay per delivery was 35–44 ms for three calls and 21–29 ms for two. Use the rows without timers for the measured local effect. Every cached request had worker affinity. Fresh processes, old compiler output lacking the relevant check, incompatible callbacks and evicted rows use a durable read. This comparison does not measure hosted providers or other engines.

```sh
node benchmarks/engines/wait-cache.ts > target/pg-first.json
node benchmarks/engines/wait-cache.ts --reverse > target/pg-reverse.json
node benchmarks/engines/check-wait-cache.ts --require-wins target/pg-first.json target/pg-reverse.json
```

The strict check exits nonzero on the active-time miss. The script uses the local PostgreSQL container fixture with a separate disposable database in each round.

## PostgreSQL event admission

The preview worker now uses a smaller PostgreSQL statement when an event opens a step and there is no previous receipt to complete. A [conditional update](https://www.postgresql.org/docs/17/transaction-iso.html#XACT-READ-COMMITTED) checks the owner and version. The event insert consumes its [returned ID](https://www.postgresql.org/docs/17/queries-with.html#QUERIES-WITH-MODIFYING) and passes that ID to the step insert. A stale writer inserts neither record. A duplicate key rolls back the whole transaction. An ordinary step still commits its intent before the callback. A pure step may save its result with that intent. Deliveries with an alarm token or a previous step's receipt still take the general path.

We alternated the [store](../../packages/runtime/src/transition.ts) with its version at `1b5cecf` on the same connection. Each run used 25 warmup and 250 measured pairs per size in a fresh local PostgreSQL 17.12 container on zeppelin with `fsync=on` and `synchronous_commit=on`. State was repeated bytes, which can compress. The other revision read the checkpoint and event after each commit. The writer read the intent and any receipt. The timed interval covers one commit and excludes reads for verification, pool startup and provider work.

| Event and state size | First p50 / p95, ms before → after | Repeat before → after | Faster pairs |
| --- | ---: | ---: | ---: |
| Pending intent, 512 B | 1.81 / 2.11 → 1.41 / 1.68 | 1.86 / 2.14 → 1.43 / 1.73 | 485/500 |
| Pending intent, 4,096 B | 1.86 / 2.06 → 1.51 / 1.68 | 1.87 / 2.23 → 1.51 / 1.85 | 493/500 |
| Pure receipt, 512 B | 1.77 / 2.15 → 1.36 / 1.66 | 1.81 / 2.02 → 1.39 / 1.61 | 495/500 |
| Pure receipt, 4,096 B | 1.86 / 2.12 → 1.50 / 1.72 | 1.88 / 2.17 → 1.51 / 1.70 | 492/500 |

All four cases improved at both percentiles twice, with 1,965 faster commits in 2,000 pairs. From the repository root run `node benchmarks/engines/checkpoint.ts --admit` and `node benchmarks/engines/checkpoint.ts --pure`. Preserve each `target/benchmarks/pg-{admit,pure}.json` and repeat in reverse order. Verify the [first](./pg-admit-1.json) and [second](./pg-admit-2.json) intent runs separately from the [first](./pg-pure-1.json) and [second](./pg-pure-2.json) pure runs.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-admit-1.json benchmarks/engines/pg-admit-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-pure-1.json benchmarks/engines/pg-pure-2.json
```

## PostgreSQL checkpoint cost

The [checkpoint runner](./checkpoint.ts) alternates two revisions of Premier's PostgreSQL store on the same connection. Both versions update an execution with a pending intent and change its deadline. Revision `1dede09` uses a conditional update when no events, intents, receipts or alarm deliveries are involved. [PostgreSQL rechecks the update predicate](https://www.postgresql.org/docs/17/transaction-iso.html) after a concurrent update at Read Committed. A stale epoch or version returns no row. The [concurrency test](../../packages/runtime/test/transition.test.ts) covers competing writers, takeover and history preservation.

Each run used 25 warmup pairs and 250 measured pairs per size, a new local PostgreSQL 17.12 container, `fsync=on` and `synchronous_commit=on`. The payloads contain repeated bytes and can compress. After each write, the other store implementation reads the state, deadline and version. The writer reads the pending intent. The test measures one checkpoint, such as setting a retry deadline, and excludes provider time, opening the connection and reading back the result.

| Payload | Previous p50 / p95, ms | Current p50 / p95, ms | Previous repeat | Current repeat |
| --- | ---: | ---: | ---: | ---: |
| 512 B | 1.83 / 2.08 | 1.19 / 1.41 | 1.87 / 2.11 | 1.24 / 1.44 |
| 4,096 B | 1.93 / 2.37 | 1.32 / 1.57 | 1.90 / 2.29 | 1.31 / 1.68 |

The new statement finished sooner in 994 of 1,000 paired writes. The median fell by 31–35% and p95 by 26–34% across both sizes and rounds. This path leaves event, receipt and intent transactions unchanged.

Run `node benchmarks/engines/checkpoint.ts` from a checkout with revision `3ab0fbd` and the [optional dependencies](#reproduce) available. Save `target/benchmarks/pg-checkpoint.json` before repeating. Verify the [first](./pg-checkpoint-1.json) and [second](./pg-checkpoint-2.json) samples with `node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-checkpoint-1.json benchmarks/engines/pg-checkpoint-2.json`.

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

## Concurrent approvals

The [burst runner](./load.ts) compares the Premier preview worker with DBOS 5.7.0 on local PostgreSQL 17.12 with fsync and synchronous commit. Both use ten-connection pools, fresh workflow IDs, a waiting receiver, a 1,024-byte JSON approval and one local asynchronous increment. Each pair runs sequentially with alternating engine order. The timer includes pool queueing, [DBOS message delivery](https://docs.dbos.dev/typescript/tutorials/workflow-communication) plus waiting on a live handle, or Premier inline delivery through the completed result. DBOS accepts messages before a receiver is ready. This experiment tests only active waits.

| Simultaneous approvals | Engine | First p50 / p95 / p99, ms | Repeat p50 / p95 / p99, ms | First / repeat approvals per active second |
| ---: | --- | ---: | ---: | ---: |
| 1 | Premier preview | 5.15 / 5.78 / 6.20 | 4.74 / 5.24 / 5.72 | 192 / 207 |
| 1 | DBOS | 19.05 / 20.86 / 23.64 | 17.88 / 19.47 / 20.42 | 52 / 55 |
| 32 | Premier preview | 21.35 / 26.02 / 27.50 | 21.56 / 25.86 / 26.90 | 1,258 / 1,241 |
| 32 | DBOS | 84.87 / 95.76 / 99.49 | 84.43 / 95.35 / 98.26 | 336 / 337 |
| 256 | Premier preview | 165.68 / 209.55 / 226.52 | 172.15 / 216.35 / 231.46 | 1,260 / 1,212 |
| 256 | DBOS | 504.92 / 742.73 / 784.22 | 517.25 / 766.32 / 831.27 | 340 / 335 |

The [first run](./pg-load-1.json) and [repeat](./pg-load-2.json) each verified 5,860 measured approvals per engine on zeppelin. Each execution had one provider call, a distinct key and the expected durable input, output and receipt. The runner aborts on an error, timeout or missing result. Each run measured 100 single-request pairs and 20 pairs at each higher width after 12 and four warmups respectively.

Request latency starts when the caller invokes delivery. The reports also include offsets from the common start, elapsed time to the last result, and the DBOS send acknowledgement. Throughput is total completions divided by summed burst durations, excluding setup and verification. Increasing the width from 32 to 256 grew the queue and latency with little increase in throughput. These closed bursts do not measure sustained offered load. Requests in a burst share the same conditions, so 5,120 requests at width 256 represent only 20 bursts per run.

At width 256, median process CPU per burst was 141 and 171 ms for Premier and 500 and 499 ms for DBOS. Median PostgreSQL WAL insertion was around 1.07 MB and 1.41 MB respectively. These diagnostics include background work. CPU excludes the database and can round to zero on short intervals. WAL insertion counts bytes generated across the entire test cluster.

Run `node benchmarks/engines/load.ts` twice, saving `target/benchmarks/pg-load.json` after each process. The [checker](./check-load.ts) recomputes percentiles and throughput from the two raw series and checks the environment, matrix, sample counts, unique runs and timing boundaries.

```sh
node benchmarks/engines/check-load.ts benchmarks/engines/pg-load-1.json benchmarks/engines/pg-load-2.json
```

### Grouping PostgreSQL approvals

The [opt-in store](../../packages/runtime/src/postgres-group.ts) shares each database call across up to 32 independent requests arriving in the same microtask. It keeps the state read, durable provider intent and receipt in separate statements. In the two runs at `877f409`, each Premier lane used the same compiled approval, ordinary-store parking and verification, and separate ten-connection pools on the same PostgreSQL primary. The first lane alternated. Each run checked 5,860 completions per lane with the same input, effect, key and durable result checks as the DBOS comparison.

| Burst | Store | [First p50 / p95 / p99, ms](./pg-load-grouped-1.json) | [Repeat p50 / p95 / p99, ms](./pg-load-grouped-2.json) | SQL calls per burst | First / repeat completions per active second |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Ordinary | 4.53 / 4.92 / 5.31 | 4.62 / 7.43 / 10.09 | 3 | 219 / 195 |
| 1 | Grouped | 4.57 / 4.92 / 5.59 | 4.59 / 8.73 / 11.91 | 3 | 217 / 195 |
| 32 | Ordinary | 19.58 / 23.19 / 24.29 | 20.26 / 27.28 / 29.98 | 96 | 1,374 / 1,298 |
| 32 | Grouped | 13.64 / 17.63 / 18.42 | 13.08 / 15.89 / 16.23 | 3 | 2,279 / 2,373 |
| 256 | Ordinary | 159.02 / 197.59 / 207.20 | 163.13 / 228.08 / 262.81 | 768 | 1,305 / 1,240 |
| 256 | Grouped | 30.64 / 44.62 / 52.27 | 35.06 / 88.97 / 156.70 | 24 | 7,331 / 5,446 |

Grouping improved all three percentiles in both concurrent workloads. At 256, throughput rose 5.62× and 4.39×, but grouped p99 varied from 52 to 157 ms. Single-request p99 was worse in both runs. Keep the ordinary store for sparse requests. SQL counts cover calls to `client.query` during delivery only. They exclude verification and do not measure disk syncs. Median WAL bytes at 256 were within 2% of the ordinary store in both runs. The benefit depends on simultaneous delivery and closely timed provider responses. Local increments create more opportunities to share a receipt statement than staggered HTTP calls.

Run `node benchmarks/engines/load.ts --grouped` twice and save `target/benchmarks/pg-load-grouped.json` after each process. Check both with `node benchmarks/engines/check-load.ts benchmarks/engines/pg-load-grouped-1.json benchmarks/engines/pg-load-grouped-2.json`. Only the delivery store changes. The DBOS SDK stays unloaded for this comparison.

### Approvals at a fixed arrival rate

The [runner](./load.ts) at `67a3ec4` scheduled 360 approvals at 200 or 600 per second in each window. Each deadline was relative to the original start, independent of earlier completions. A late timer released all overdue requests. This [open workload model](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/) includes queueing that a caller waiting for the previous result can miss. All three lanes used the same machine, PostgreSQL 17.12, ten connections per pool, a fresh active receiver per request, a 1,024-byte approval and one verified increment.

Each process ran 24 warmups per lane at each rate. Three windows per lane then rotated the order so each ran first, middle and last. The [checker](./check-paced.ts) includes late launches in scheduled-to-result latency and computes the number of outstanding results at the end of each arrival window. All 12,960 measured approvals completed. Parking and verification are outside timing.

| Offered per second | Lane | [First p50 / p95 / p99, ms](./pg-load-paced-1.json) | [Repeat p50 / p95 / p99, ms](./pg-load-paced-2.json) | Outstanding at cutoff across six windows | Median drain, first / repeat, ms |
| ---: | --- | ---: | ---: | ---: | ---: |
| 200 | DBOS 5.7.0 | 20.41 / 22.67 / 25.31 | 20.36 / 29.07 / 41.64 | 3–4 | 14.04 / 14.38 |
| 200 | Premier ordinary | 6.12 / 16.10 / 20.54 | 6.47 / 18.73 / 24.96 | 1–2 | 0.86 / 3.69 |
| 200 | Premier grouped | 6.37 / 18.32 / 22.89 | 6.38 / 18.27 / 22.19 | 0–1 | 1.56 / 0.94 |
| 600 | DBOS 5.7.0 | 338.70 / 439.83 / 447.64 | 322.59 / 428.08 / 440.16 | 182–198 | 422.57 / 412.87 |
| 600 | Premier ordinary | 5.83 / 7.68 / 9.64 | 5.97 / 8.89 / 10.70 | 3–4 | 3.73 / 3.87 |
| 600 | Premier grouped | 6.00 / 8.59 / 15.66 | 5.92 / 8.51 / 12.20 | 3 | 3.44 / 3.98 |

Both Premier lanes had lower p50, p95 and p99 than DBOS in each comparison. Grouping reduced SQL calls from 1,080 to 846–924 per window at 200 and 963–1,038 at 600. It had no consistent latency advantage over ordinary delivery here. At 600, grouped p99 was higher in both runs.

The load generator shared the application's Node process. At 200, launch lag p95 was 10.21–11.09 ms for Premier and 0.82–1.05 ms for DBOS. Ordinary Premier's invocation-to-result p95 was 6.36 and 9.29 ms there. The larger scheduled-to-result values above retain that delay. At 600, launch lag p95 was below 2 ms throughout. DBOS send acknowledgement p95 was 11.99 and 11.67 ms at 600, well before completion. These 1.8 and 0.6 second windows measure short arrivals on zeppelin. They cannot establish sustained capacity or separate server time from local scheduling.

Run `node benchmarks/engines/load.ts --paced` twice and save `target/benchmarks/pg-load-paced.json` after each process. Use `node benchmarks/engines/check-paced.ts benchmarks/engines/pg-load-paced-1.json benchmarks/engines/pg-load-paced-2.json` to recompute percentiles, backlog, drain, SQL calls, CPU and cluster WAL deltas.

## Self-hosted Vercel Workflow

The [Workflow SDK comparison](./vercel/README.md) uses the generated route, a real hook, Graphile Worker and Postgres World. It measures approval through the caller receiving the result in both SDKs. We tested a two-slot in-process handler with live subscriptions enabled and a one-slot loopback HTTP setup. The preview worker completed sooner at p50 and p95 for one and three calls in both runs of each configuration. The result includes Workflow's queue, while Premier resumes inline. [Separate observations](./vercel/README.md#approval-and-completion-milestones) cover queue acknowledgment, durable completion and the caller-visible result. Each comparison has its own paired Premier samples. Avoid ranking the other engines against one another across separate runs.

### Lost HTTP response with PostgreSQL World

Two independent [first](./vercel-loss-1.json) and [repeat](./vercel-loss-2.json) runs on zeppelin used the portable worker at `9743e14`, self-hosted Workflow 5.10.1 and PostgreSQL World 5.6.3. Both engines used one local PostgreSQL 17.12 cluster per round, with fsync and synchronous commit enabled. A separate provider connection committed the increment and a random receipt before the first HTTP socket closed without a response. The retry used the same key and returned the saved receipt. The receiver counted duplicate requests without applying another increment.

The time starts at approval of an already waiting execution and ends at the returned result. Each round used 10 warmup pairs and 100 measured pairs, alternating order. Both engines allowed one retry after 1,000 ms. Premier used a live notified scheduler with a 1,000 ms recovery sweep. Workflow used its generated in-process handler, its retry mechanism and a two-slot queue. The SDK warned about a fallback HTTP port on Windows. Handler delivery stayed in process. Both provider requests used real loopback HTTP.

| Engine | First p50 / p95, ms | Repeat p50 / p95, ms | First / repeat faster pairs |
| --- | ---: | ---: | ---: |
| Premier preview | 1024.34 / 1033.46 | 1023.18 / 1033.80 | 100 / 100 |
| Self-hosted Workflow | 1143.81 / 1665.75 | 1189.34 / 2178.14 | 0 / 0 |

All 400 measured executions made two requests and recovered the correct receipt for one applied effect. The receiver must durably deduplicate the key. The [checker](./vercel/check-retry.ts) passed with the existing one-millisecond tolerance on interval comparisons. The separate constant-offset diagnostic found two changes in round one and four in round two. Use the monotonic elapsed times for latency. The results cover this local retry policy, handler configuration and fault. Hosted Vercel, speculation, remote network latency and expired receiver keys remain unmeasured.

Run `node benchmarks/engines/vercel/retry.ts --lost-response` twice, saving `target/benchmarks/vercel-retry-lost-response.json` after each. Check the retained reports with `node benchmarks/engines/vercel/check-retry.ts benchmarks/engines/vercel-loss-1.json benchmarks/engines/vercel-loss-2.json`.

### Native retries with PostgreSQL World

**The timing audit failed for two Premier requests.** The table includes every sample from both completed runs. Treat these as observations. The strict checker still exits nonzero.

On zeppelin at `c1f85cf`, [the runner](./vercel/retry.ts) compared the preview worker with self-hosted Workflow 5.10.1 on PostgreSQL World 5.6.3. We used the SDK's [step retry controls](https://workflow-sdk.dev/docs/foundations/errors-and-retries) with one retry and a 1,000 ms delay. Both engines shared a warm pool to one local PostgreSQL 17.12 container per round with fsync and synchronous commit enabled. Workflow used two queue slots and its generated handler in process. Premier used a continuously running scheduler with a one-second recovery interval and a hint for each committed deadline.

For each 1,023-byte approval a loopback HTTP provider returned 503 before any effect, then accepted the retry. We timed approval through returned result with the monotonic clock. We also recorded the gap between requests at the HTTP server. Each run alternated which engine went first for ten warmup pairs and 100 measured pairs. Both engines made exactly two requests, kept the same key, produced one effect and returned 42. After timing we checked the durable retry deadline, stored completion, event and step receipt. Workflow's event log also had to show two starts and one retry of the same step. All requests arrived at or after their stored deadlines on the wall clock.

| Round | Engine | Approval p50 / p95, ms | HTTP gap p50 / p95, ms | Returned first |
| --- | --- | ---: | ---: | ---: |
| [First](./vercel/pg-retry-1.json) | Premier | 1019.33 / 1023.96 | 1013.47 / 1018.44 | 100/100 |
| First | Workflow | 1107.23 / 1126.30 | 1042.37 / 1054.22 | 0/100 |
| [Repeat](./vercel/pg-retry-2.json) | Premier | 1019.93 / 1025.11 | 1013.60 / 1018.90 | 100/100 |
| Repeat | Workflow | 1112.01 / 1144.81 | 1042.92 / 1063.36 | 0/100 |

In pair 15 of each round, the wall-clock interval from consuming the rejection through receiving the retry exceeded the monotonic gap between HTTP arrivals by 2.536 ms and 1.901 ms respectively. The limit was 1 ms. Wall and monotonic samples are separate reads. These data cannot distinguish scheduling pauses from clock drift. The checker prints both discrepancies and preserves the failure. An earlier process at `d120e1e` timed out waiting for Workflow before producing a report. We added stage diagnostics and restored normal SDK port discovery for these two rounds. The cause of the timeout is unknown. The SDK warned about the fallback URL, and both completed runs used the registered in-process handler.

The [follow-up runs](#retry-clock-diagnostics) recorded a monotonic timestamp immediately before and after each wall-clock read at both HTTP arrivals, rejection and completion. The checker reconstructs the request gap and elapsed time from the first timestamp at each boundary. When a comparison fails, it also reports whether the time spent reading the clocks plus the original 1 ms tolerance could explain the discrepancy. This diagnostic never converts a failed comparison into a win. The original reports lack those extra timestamps.

Run `node benchmarks/engines/vercel/retry.ts` twice and save each `target/benchmarks/vercel-retry.json`. Check the files together. The stored pair fails the clock check described above.

```sh
node benchmarks/engines/vercel/check-retry.ts benchmarks/engines/vercel/pg-retry-1.json benchmarks/engines/vercel/pg-retry-2.json
```

### Retry clock diagnostics

We repeated the native retry workload at `ddf3130` with both engines on the same local PostgreSQL 17.12 server. Neither run passed the strict timing audit. All 200 approval pairs passed the stored deadline, key reuse, receipt and one-effect checks. The SDK again reported its port discovery fallback. The benchmark used the in-process handler.

| Report | Engine | Approval p50 / p95, ms | HTTP gap p50 / p95, ms | Returned first |
| --- | --- | ---: | ---: | ---: |
| [First](./vercel/pg-retry-clock-1.json) | Premier | 1018.88 / 1025.35 | 1013.12 / 1020.08 | 100/100 |
| First | Workflow | 1113.90 / 1625.35 | 1044.87 / 1552.02 | 0/100 |
| [Repeat](./vercel/pg-retry-clock-2.json) | Premier | 1018.96 / 1025.37 | 1013.47 / 1019.14 | 100/100 |
| Repeat | Workflow | 1115.24 / 1620.86 | 1044.22 / 1549.49 | 0/100 |

In the 14th measured pair of each run, the wall interval between consuming a rejection and receiving the retry exceeded the whole monotonic HTTP request gap. Premier exceeded it by 1.242 ms in the first run and Workflow by 6.018 ms in the repeat. Even allowing the full time spent sampling the clocks, the measured wall interval exceeded the longest possible monotonic interval between those same readings by 1.415 and 6.315 ms. Both exceed the 1 ms tolerance.

The [checker](./vercel/check-retry.ts) also estimates when a single constant offset stops explaining the readings. For each integer wall time it allows the entire millisecond and the entire interval between monotonic reads. It intersects those offset ranges in observation order and begins a new segment when they have no overlap. The first incompatible readings were 61.791, 122.706, 185.869 and 245.733 seconds into the first process, then 61.590, 123.224, 182.429 and 243.873 seconds into the repeat.

That pattern is consistent with [V8's Windows wall-clock resampling in Node 24.22.2](https://github.com/nodejs/node/blob/v24.22.2/deps/v8/src/base/platform/time.cc#L291-L346). The [Node platform](https://github.com/nodejs/node/blob/v24.22.2/src/node_platform.cc#L696-L698) uses the V8 system clock, which [reads the OS time](https://github.com/nodejs/node/blob/v24.22.2/deps/v8/src/init/v8.cc#L277-L279) through [the Windows implementation](https://github.com/nodejs/node/blob/v24.22.2/deps/v8/src/base/platform/platform-win32.cc#L462-L464). We did not trace the actual resampling calls. The observations cannot establish the cause of each discrepancy. No time was subtracted from either engine, and the checker still exits nonzero.

```sh
node benchmarks/engines/vercel/check-retry.ts benchmarks/engines/vercel/pg-retry-clock-1.json benchmarks/engines/vercel/pg-retry-clock-2.json
```

## Start through completion on PostgreSQL

At `5acba16` Premier's preview worker finished sooner in **800/800 pairs** when we included the work before approval. All four comparisons had lower p50 and p95 in both rounds. Each engine ran its actual SDK on local PostgreSQL 17.12 with fsync and synchronous commit enabled. This tests one warm workflow at a time on zeppelin under Node 24.22.2.

The timer covers two intervals. First we start the workflow, run zero or sixteen sequential increments and observe the receiver. Premier returns a waiting snapshot. We observe DBOS registering a listener and finding no queued message. For self-hosted Workflow the generated handler persists a hook. Then we submit a 1,023-byte approval, execute one more increment and wait for the caller-visible result. We exclude test assertions and time spent waiting for the human decision. We sum each trial's two intervals **before** calculating percentiles.

| Comparison and reports | Steps before approval | Premier p50 / p95, ms | Peer p50 / p95, ms | Premier repeat | Peer repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| DBOS 5.7.0 [first](./pg-active-1.json) · [repeat](./pg-active-2.json) | 0 | 5.73 / 6.88 | 29.71 / 32.87 | 5.85 / 7.91 | 29.84 / 37.69 |
| DBOS | 16 | 37.53 / 42.96 | 119.55 / 128.46 | 38.37 / 46.73 | 121.13 / 145.53 |
| Workflow 5.10.1 [first](./vercel/pg-active-1.json) · [repeat](./vercel/pg-active-2.json) | 0 | 6.11 / 9.85 | 93.91 / 105.59 | 6.22 / 12.21 | 97.07 / 115.95 |
| Workflow | 16 | 39.98 / 49.78 | 423.04 / 472.94 | 39.83 / 49.59 | 415.37 / 483.67 |

**Where the time went.** At 16 steps, the median time just to reach the wait was 33–35 ms for Premier, 101–103 ms for DBOS and 349–354 ms for Workflow. Premier commits each receipt alongside the next intent and dispatches inline. DBOS keeps its listener live. Workflow uses Postgres World 5.6.3 with two queue slots and in-process delivery. Its Windows file-detection warning occurred in both rounds. Its handlers were registered in process. The [fixture](./vercel/workflow.ts) sets `maxRetries = 0`, which opts out of [speculative step execution](https://vercel.com/changelog/workflows-speculative-execution). These results cover single-attempt steps with a local provider. They leave retryable speculation, remote I/O, hosted latency and production concurrency open.

We used the [history workload and commands](#does-a-longer-history-change-approval-time), with 12 warmups and 100 measured pairs per depth and process. Both engines verify prior calls, completed effects and durable results. The reports preserve the original approval-to-result interval as well as the two new series.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-active-1.json benchmarks/engines/pg-active-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/vercel/pg-active-1.json benchmarks/engines/vercel/pg-active-2.json
```

## Approval after the PostgreSQL admission change

At `436333a` the preview worker returned the completed result first in 400/400 pairs against DBOS and 400/400 pairs against Workflow. These reruns use the [same history workload and commands](#does-a-longer-history-change-approval-time) as the earlier reports below. For each engine and history depth we ran two fresh processes, each with 12 warmup and 100 measured pairs. Each report records Premier's revision, runtime source hash, compiler, workflow bundle and PostgreSQL image.

| Local peer and reports | Prior steps | Premier p50 / p95, ms | Peer p50 / p95, ms | Premier repeat | Peer repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| DBOS 5.7.0 [first](./pg-approval-admit-1.json) · [repeat](./pg-approval-admit-2.json) | 0 | 4.24 / 4.78 | 18.17 / 19.61 | 4.38 / 4.85 | 18.70 / 19.83 |
| DBOS | 16 | 4.36 / 5.04 | 18.25 / 20.90 | 4.30 / 4.84 | 18.21 / 19.92 |
| Workflow 5.10.1 [first](./vercel/pg-approval-admit-1.json) · [repeat](./vercel/pg-approval-admit-2.json) | 0 | 4.34 / 6.16 | 63.38 / 76.26 | 4.33 / 4.81 | 62.32 / 75.30 |
| Workflow | 16 | 4.38 / 6.08 | 68.53 / 78.34 | 4.28 / 7.02 | 65.34 / 74.89 |

These are warm approvals to a live receiver, one workflow at a time on zeppelin. All used PostgreSQL 17.12 with full synchronization, Node 24.22.2, an in-process provider and a 1,023-byte event. Workflow used Postgres World 5.6.3 with two queue slots and its generated handler. Graphile Worker warned that executable file detection is unavailable on Windows. The runner registers its handlers in process. Premier dispatches inline.

The [paired revision test](#postgresql-event-admission) isolates the write improvement. Elapsed time between different SDK runs also includes storage, queueing, worker scheduling and delivering the result. In the 16-step Workflow repeat, for example, Premier's 7.02 ms p95 exceeded the earlier 6.95 ms despite a lower median. Neither comparison measures hosted latency, failover or throughput under load.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-approval-admit-1.json benchmarks/engines/pg-approval-admit-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/vercel/pg-approval-admit-1.json benchmarks/engines/vercel/pg-approval-admit-2.json
```

## Does a longer history change approval time?

The [same Premier workflow](./history.ts) ran against both SDKs. Each workflow increments a scalar zero or 16 times, parks, adds the approved amount and increments once more. Setup and prior steps are outside the timer. We time approval submission through the caller receiving the completed result. The harness checks the running total before approval, the final result, distinct provider keys, exact callback count and stored step records. Repeating an earlier provider call fails the trial even if the provider deduplicates it.

Each cell shows **p50 / p95 in milliseconds** on zeppelin. Each run used 12 warmup pairs and 100 alternating measured pairs per depth. The two SDKs have separate paired Premier samples. All four runs used Node 24.22.2, PostgreSQL 17.12 with fsync and synchronous commit, the same compiler and Premier bundle, a 1,023-byte approval and one active workflow.

| Paired reports | Prior steps | Premier preview, first | Peer, first | Premier preview, repeat | Peer, repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| DBOS 5.7.0 [first](./pg-approval-history-1.json) · [repeat](./pg-approval-history-2.json) | 0 | 4.86 / 5.51 | 17.99 / 19.32 | 4.93 / 5.44 | 18.18 / 19.71 |
| DBOS | 16 | 4.83 / 5.22 | 18.05 / 19.68 | 4.85 / 5.32 | 17.95 / 19.16 |
| Workflow 5.10.1 [first](./vercel/pg-approval-direct-history-1.json) · [repeat](./vercel/pg-approval-direct-history-2.json) | 0 | 4.72 / 5.45 | 63.67 / 72.44 | 4.90 / 5.61 | 63.84 / 74.72 |
| Workflow | 16 | 4.81 / 5.97 | 66.07 / 74.50 | 4.83 / 6.95 | 63.97 / 73.04 |

The preview worker returned first in 800 of 800 pairs. **All three engines showed similar medians across these two depths.** DBOS kept its receiver live. Workflow used its generated handler, two queue slots, live subscriptions and Postgres World. Premier resumed inline. The queue and caller notification contribute to the Workflow times. These results establish warm end-to-end latency under those configurations. They leave cold recovery, longer histories, concurrency, managed hosting and the full Premier runtime unmeasured against these SDKs.

Run each command in a fresh process after the setup steps for [DBOS](#reproduce) and [Workflow](./vercel/README.md). Save each report from `target/benchmarks` before repeating.

```sh
node benchmarks/engines/approval.ts --history
node benchmarks/engines/vercel/approval.ts --history --in-process
```

### Verifying paired results

The [pair checker](./check-pairs.ts) recomputes nearest-rank p50 and p95 from every raw series used for the comparison. It checks independent report dates, matching SDK and compiler metadata, database settings, sample counts and timing order. Each index is one pair. Ties stay separate. A valid report can include losses.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-approval-history-1.json benchmarks/engines/pg-approval-history-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/vercel/pg-approval-direct-history-1.json benchmarks/engines/vercel/pg-approval-direct-history-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-approval-reserved-1.json benchmarks/engines/pg-approval-reserved-2.json
```

## Overdue timer recovery

The [runner](./overdue.ts) tests whether a replacement can discover work from PostgreSQL after an unplanned process exit. The [child](./overdue-child.ts) executes a provider step, sleeps for 500 ms and executes a second step. Both implementations persist the first receipt and the deadline. The parent kills the first executor before that deadline and starts a replacement at least 100 ms after it. The database remains online.

The clock runs from **fork to parent receipt of the second callback's IPC message**. This includes process startup, imports, database setup, recovery and IPC. The replacement receives no execution ID, prior provider key or wake token until the callback reaches that point. DBOS recovers its [durable sleep](https://docs.dbos.dev/typescript/tutorials/workflow-tutorial#durable-sleep) on launch with the same executor identity. Premier's preview worker performs one startup `poll()`. After timing, each child verifies distinct provider keys, one callback per process, both receipts and the completed result. Premier also checks the persisted alarm index is empty.

The deliberate delay, callback completion and final commit are outside the measured interval. This tests the time to discover and begin overdue work on one host with one job. It does not estimate the latency of a cloud scheduler, the accuracy of a live timer, or the cost of launching PostgreSQL. The callback executes locally.

These local runs on zeppelin used Premier `6bf512c`, DBOS 5.7.0, Node 24.22.2 and PostgreSQL 17.12 with fsync and synchronous commit enabled. Each configuration used two warmups and 20 measured pairs per round with alternating engine order. DBOS used either its default recovery queue or a named queue configured with a [10 ms minimum polling interval](https://docs.dbos.dev/typescript/reference/queues) before parking. The replacement checks the recovered queue name. Actual polling intervals were not instrumented.

| DBOS configuration | Premier p50 / p95, ms | DBOS p50 / p95, ms | Premier repeat | DBOS repeat | Premier faster |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default recovery | [185.1 / 224.5](./pg-overdue-1.json) | 1378.5 / 1425.1 | [186.1 / 234.8](./pg-overdue-2.json) | 1375.4 / 1414.9 | 40/40 |
| 10 ms configured minimum | [190.3 / 231.2](./pg-overdue-fast-1.json) | 376.5 / 413.9 | [191.7 / 213.9](./pg-overdue-fast-2.json) | 376.9 / 402.9 | 40/40 |

Replay the two queue configurations in separate processes. Each command writes to `target/benchmarks`. Save the file before starting the next round. The comparison checks reject mixed queue settings, repeated timing series, an early restart or a percentile inconsistent with the raw times.

```sh
node benchmarks/engines/overdue.ts
node benchmarks/engines/overdue.ts --fast-queue
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-overdue-1.json benchmarks/engines/pg-overdue-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-overdue-fast-1.json benchmarks/engines/pg-overdue-fast-2.json
```

## Process restart

The [restart runner](./restart.ts) gives each engine a dedicated Node process, waits for the first execution to park and kills that child without calling shutdown. It waits for process exit before launching the replacement. One PostgreSQL container remains up throughout the run. The [child](./restart-child.ts) uses the same workflow ID on a fresh pool. DBOS uses its [normal restart recovery](https://docs.dbos.dev/typescript/tutorials/workflow-tutorial) and the same executor ID. Premier opens the store and inspects the persisted wait. We send the approval only after the replacement has reached that wait.

- **Ready** measures process creation through the parent's receipt of the ready message. It includes Node startup, module loading, connecting, SDK initialization and restoring the receiver.
- **Approval** runs inside that replacement, from submission through the result. DBOS uses a [retrieved handle](https://docs.dbos.dev/typescript/reference/methods#dbosretrieveworkflow) with a 1 ms polling interval. Premier returns inline.
- **Total** measures process creation through the parent receiving the result, including interprocess communication. The original execution, termination and verification are outside the interval. Compute percentiles on totals directly.

The parent supplies previous provider keys for verification **only after** receiving the timed result. The replacement checks that no prior effect ran again and that all original keys, outputs, the approval and the completed result are present. This failure point tests a parked execution. A process dying after a provider accepts a request but before its receipt commits requires a separate experiment with durable provider deduplication.

### Restart results on zeppelin

Each run used two warmup pairs and 20 measured pairs at each depth. We alternated SDK order. All four runs used PostgreSQL 17.12 with fsync and synchronous commit, Node 24.22.2, DBOS 5.7.0, the same Premier bundle as the warm history runs and the same compiled module across restarts. We measured DBOS first with a named queue configured for a 10 ms [minimum polling interval](https://docs.dbos.dev/typescript/reference/queues), then with the SDK's default recovery queue. This changes the queue used to start and recover the workflow. Each configuration has its own paired Premier samples. The DBOS result handle uses 1 ms polling in both.

Each entry shows **p50 / p95 in milliseconds**. With 20 observations p95 is the second slowest, so treat it as descriptive. The reports include individual intervals.

| Run | Prior steps | Premier ready | DBOS ready | Premier approval | DBOS approval | Premier total | DBOS total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [Default queue, first](./pg-restart-1.json) | 0 | 185.1 / 214.2 | 1379.2 / 1410.6 | 10.5 / 12.5 | 31.0 / 34.0 | 196.6 / 227.1 | 1410.3 / 1441.9 |
| [Default queue, first](./pg-restart-1.json) | 16 | 195.3 / 216.9 | 1424.0 / 1478.1 | 10.6 / 11.5 | 28.2 / 33.1 | 207.0 / 229.3 | 1452.0 / 1505.2 |
| [Default queue, repeat](./pg-restart-2.json) | 0 | 197.0 / 220.4 | 1383.5 / 1433.2 | 10.3 / 11.6 | 28.8 / 33.2 | 208.4 / 232.1 | 1415.5 / 1461.4 |
| [Default queue, repeat](./pg-restart-2.json) | 16 | 193.1 / 210.3 | 1420.3 / 1448.6 | 10.6 / 12.1 | 27.9 / 40.7 | 204.9 / 223.3 | 1453.5 / 1481.8 |
| [10 ms queue, first](./pg-restart-fast-1.json) | 0 | 187.2 / 224.1 | 396.9 / 437.0 | 10.2 / 12.0 | 40.8 / 57.6 | 198.7 / 236.6 | 438.4 / 486.9 |
| [10 ms queue, first](./pg-restart-fast-1.json) | 16 | 184.7 / 199.9 | 416.4 / 462.8 | 10.4 / 11.2 | 31.4 / 50.8 | 196.4 / 211.8 | 457.5 / 497.2 |
| [10 ms queue, repeat](./pg-restart-fast-2.json) | 0 | 201.5 / 219.3 | 392.8 / 427.1 | 10.9 / 13.0 | 40.3 / 45.7 | 213.2 / 231.8 | 425.4 / 463.7 |
| [10 ms queue, repeat](./pg-restart-fast-2.json) | 16 | 205.5 / 218.8 | 446.7 / 485.8 | 11.4 / 13.0 | 30.2 / 44.7 | 217.0 / 231.4 | 488.3 / 519.6 |

With 16 prior steps and the 10 ms queue, median restart through result took 196 and 217 ms for Premier and 457 and 488 ms for DBOS. Both SDKs completed without repeating an earlier provider call. The change in DBOS elapsed time between configurations came primarily before the replacement reported ready. These numbers include loading TypeScript sources for Premier and the installed Node package for DBOS. They measure these two local deployment paths. They cannot isolate the cost of replay or forecast a managed platform's restart time.

Save each report from `target/benchmarks` before repeating. The checker verifies the samples and metadata separately for the two configurations.

```sh
node benchmarks/engines/restart.ts --smoke
node benchmarks/engines/restart.ts --fast-queue
node benchmarks/engines/restart.ts
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-restart-fast-1.json benchmarks/engines/pg-restart-fast-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-restart-1.json benchmarks/engines/pg-restart-2.json
```

## Full runtime and Workflow Local World

The [full runtime comparison](./vercel/burst-cell.ts) adds a direct Premier cell to the existing [SQLite approval runner](./vercel/burst.ts). The `--full` report has three independent databases on zeppelin. Each receives the same 1,024-byte event for an already waiting workflow and calls the same in-process asynchronous increment. The full cell uses `dispatchAndDrive`. The preview uses `deliverEvent` on its default store. Workflow uses `resumeHook` and the live run's `returnValue` with its generated handler. The [shared Premier program](./history.ts) adds the amount to a local variable after the wait. There is no signed RPC, provider network request or artificial clock.

**Time from the common release through each result** includes time spent issuing earlier requests. Otherwise, a synchronous call can delay the start of later timers and hide part of the burst. Times are p50 / p95 in milliseconds. Burst time ends when the last request completes. Both Premier stores use WAL FULL. Workflow's installed Local World driver selects WAL NORMAL. [SQLite distinguishes the two power-loss guarantees](https://www.sqlite.org/pragma.html#pragma_synchronous). [Local World](https://workflow-sdk.dev/worlds/local) runs on the developer's machine. These figures describe the local SDKs at their native settings and do not measure Vercel hosting or equal durability.

### With checked arithmetic at `5f5bd1e`

The [first report](./vercel/local-burst-guarded-1.json) and [repeat](./vercel/local-burst-guarded-2.json) record one guarded update and no unconditional dispatch hints. The compiler can prove that the update uses numeric operands before reserving the intent. The [paired experiment](../portable-worker.md#checked-arithmetic-before-an-effect) isolates this change using identical compiled code with the hint enabled and disabled.

| Approvals released together | Engine | First release to result | Repeat release to result | First whole burst | Repeat whole burst |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Premier full cell | 1.54 / 2.43 | 1.20 / 1.47 | 1.54 / 2.43 | 1.20 / 1.47 |
| 1 | Premier preview | 1.15 / 1.43 | 0.91 / 1.16 | 1.15 / 1.43 | 0.91 / 1.16 |
| 1 | Workflow Local World | 17.70 / 18.62 | 17.40 / 18.44 | 17.70 / 18.62 | 17.40 / 18.44 |
| 32 | Premier full cell | 65.19 / 99.86 | 51.29 / 58.88 | 65.19 / 99.86 | 51.29 / 58.88 |
| 32 | Premier preview | 43.45 / 68.30 | 31.44 / 38.92 | 43.45 / 68.31 | 31.44 / 38.92 |
| 32 | Workflow Local World | 163.20 / 217.94 | 161.92 / 196.32 | 174.30 / 236.21 | 179.35 / 203.60 |

The full cell and the preview each finished sooner than Workflow in 96/96 matched bursts across both widths and rounds. The preview finished sooner than the full cell in 94/96. The full cell's p95 at width 32 still varied by 41 ms between rounds. Each round contains 24 measured bursts per width. Results inside a burst share a queue.

### Before checked arithmetic at `96b98ec`

The [original report](./vercel/local-burst-full-1.json) and [repeat](./vercel/local-burst-full-2.json) include the same offsets and durations for the earlier build. It could not prepare an intent across the assignment.

| Approvals released together | Engine | First release to result | Repeat release to result | First whole burst | Repeat whole burst |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Premier full cell | 2.19 / 2.64 | 2.00 / 2.46 | 2.19 / 2.64 | 2.00 / 2.46 |
| 1 | Premier preview | 1.18 / 1.39 | 0.98 / 1.24 | 1.18 / 1.39 | 0.98 / 1.24 |
| 1 | Workflow Local World | 18.02 / 18.85 | 17.39 / 18.59 | 18.02 / 18.85 | 17.39 / 18.59 |
| 32 | Premier full cell | 69.66 / 88.41 | 69.46 / 220.88 | 69.66 / 88.41 | 69.46 / 220.88 |
| 32 | Premier preview | 30.45 / 40.21 | 30.39 / 80.08 | 30.45 / 40.21 | 30.39 / 80.08 |
| 32 | Workflow Local World | 155.06 / 200.64 | 146.04 / 209.80 | 172.76 / 204.85 | 155.57 / 216.38 |

The full cell finished all requests sooner than Workflow in 48/48 single approvals and 47/48 bursts of 32. **Workflow had the lower p95 at width 32 in round two**, on both time from release and whole-burst time. The full cell needed 242.23 ms in burst 22 against Workflow's 192.77 ms. Its last request in burst 24 started 53.20 ms after release. The preview finished first against Workflow in all 96 bursts. The slowest three full-cell bursts at width 32 were the last three in each process. These timings do not identify the cause. Requests within a burst share a queue, so the 768 measured results at width 32 per round represent only 24 bursts.

### Method for both comparisons

All four processes ran Node 24.22.2, SQLite 3.53.4, Workflow 5.10.1 and Local World 5.6.6 on Windows x64. Six warmups per width precede 24 measured bursts. We rotate through all six engine orders four times during measurement. Each process checked 990 runs per engine including warmups, with one unique provider call per approval. We reopened all three stores to verify events, receipts, keys and results. The cell also checks its persisted alarm before boot reconciliation, root state, attempt counts, step counts and turn charges.

Rebuild the compiler, then run the first command in two fresh processes with the existing optional dependencies, keeping each `target/benchmarks/local-burst-full.json` before the next run. The checker validates the engine set, versions, source hashes, sample counts and recomputed timings. The original comparison with grouping still uses the default command.

```sh
node benchmarks/engines/vercel/burst.ts --full
node benchmarks/engines/vercel/check-burst.ts benchmarks/engines/vercel/local-burst-guarded-1.json benchmarks/engines/vercel/local-burst-guarded-2.json
```

## Warm SQLite approvals

The [local burst runner](./vercel/burst.ts) compares three live SQLite connections on zeppelin. Each serves already waiting workflows, using a separate database. The two Premier preview workers at `3ac77b1` use the default store and the [grouped store](../portable-worker.md#concurrent-sqlite-approvals) with a limit of 32. Workflow 5.10.1 uses [Local World](https://workflow-sdk.dev/worlds/local) 5.6.6 and the actual handler generated by the Workflow builder. Each receives a 1,024-byte approval and runs one asynchronous increment in process. There are no earlier steps or external requests.

The runner keeps native settings. Premier uses WAL FULL with exclusive ownership. The Local World driver selects WAL NORMAL. [SQLite documents different power-loss guarantees](https://www.sqlite.org/pragma.html#pragma_synchronous) for these settings. These results describe local SDK behavior. They cannot predict hosted Vercel latency, compare equal power-loss guarantees or establish a production capacity limit.

| Concurrent | Engine | First request p50 / p95, ms | Repeat p50 / p95, ms | First / repeat completions per active second |
| ---: | --- | ---: | ---: | ---: |
| 1 | Premier default | 1.03 / 1.30 | 0.93 / 1.15 | 967 / 1,047 |
| 1 | Premier grouped | 0.94 / 1.25 | 0.93 / 1.22 | 1,028 / 1,058 |
| 1 | Workflow Local World | 17.59 / 18.13 | 17.35 / 18.57 | 57 / 58 |
| 32 | Premier default | 31.09 / 35.95 | 26.26 / 32.16 | 1,030 / 1,192 |
| 32 | Premier grouped | 7.59 / 16.28 | 6.29 / 10.78 | 3,700 / 4,514 |
| 32 | Workflow Local World | 164.49 / 191.34 | 147.03 / 193.11 | 180 / 193 |

Both Premier stores returned completed results sooner at both percentiles in both rounds. At 32, grouping increased throughput over the default store by 3.59× and 3.79×. The gain differs from the fresh-file test, which uses a smaller payload and reopens the connection before each burst. At 1, the grouped p95 exceeded the default p95 in the repeat.

Each process cycles through all six engine orders. Each width uses six warmups and 24 measured bursts per engine. The [first run](./vercel/local-burst-1.json) and [repeat](./vercel/local-burst-2.json) each contain 792 measured requests per engine. The 32 requests in each burst share resources, so those 768 timings reflect 24 releases. Per-request time starts at invocation and ends with the result of `deliverEvent` or [`resumeHook`](https://workflow-sdk.dev/docs/api-reference/workflow-api/resume-hook) plus the live run's `returnValue`. The rate uses total completions divided by total release-to-last-result time. It excludes parking and verification.

The runner observes the committed wait or hook and removes its hook observer before timing. After closing the connections it opens each database again, with Workflow recovery disabled. It verifies completed runs, results, one event, the provider key and completed receipt for every approval including warmups. A failed assertion or timeout invalidates the run.

Use the existing optional dependencies in `benchmarks/engines/vercel`. Run the following command twice in separate processes, saving each `target/benchmarks/local-burst.json` before the next run. The verifier accepts two full reports.

```sh
node benchmarks/engines/vercel/burst.ts
node benchmarks/engines/vercel/check-burst.ts benchmarks/engines/vercel/local-burst-1.json benchmarks/engines/vercel/local-burst-2.json
```

## SQLite process restart

The [local runner](./vercel/local.ts) compares the Premier preview worker and Workflow 5.10.1 with Local World 5.6.6 on zeppelin. Each engine gets an empty directory and its own database. Both run the same approval workload on Node 24.22.2, keeping a running total through zero or 16 prior calls. Each engine uses its native SQLite settings. Premier uses WAL FULL with exclusive locking. Local World uses WAL NORMAL. [SQLite documents different power-loss guarantees](https://www.sqlite.org/pragma.html#pragma_synchronous) for these settings. Only the application process was terminated.

| Prior calls | Engine | First total p50 / p95, ms | Repeat total p50 / p95, ms | First approval p50 / p95, ms | Repeat approval p50 / p95, ms |
| ---: | --- | ---: | ---: | ---: | ---: |
| 0 | Premier preview | 151.1 / 175.5 | 136.6 / 171.9 | 5.4 / 6.6 | 5.0 / 6.6 |
| 0 | Workflow Local World | 985.3 / 1,122.7 | 974.3 / 1,183.1 | 43.5 / 50.6 | 42.0 / 57.1 |
| 16 | Premier preview | 145.0 / 168.2 | 137.0 / 155.6 | 5.2 / 6.8 | 5.2 / 6.3 |
| 16 | Workflow Local World | 1,003.5 / 1,276.0 | 997.4 / 1,265.4 | 52.2 / 61.9 | 50.8 / 61.1 |

The [first run](./vercel/local-restart-1.json) and [repeat](./vercel/local-restart-2.json) each used two warmups and 20 measured pairs per history depth with alternating order. The parent kills the [parked worker](./vercel/local-child.ts) after it confirms the committed wait or hook, then waits for exit. **Total** runs from starting the replacement until the parent receives its answer, including imports, startup, recovery and interprocess communication. Startup accounts for much of the difference. The 16-call median time to report readiness ranged from 131 to 137 ms for Premier and 879 to 893 ms for Workflow.

**Approval** starts inside the replacement after the persisted wait or hook has been checked. Premier calls `deliverEvent`. Workflow calls `resumeHook` and awaits `run.returnValue` with an in-process queue handler. Local World schedules recovery asynchronously, so some recovery can overlap approval. Each live provider checks the attempt number. A third process checks the saved completion, event count and step keys without calling providers again. It checks the stored attempts for Workflow and decodes the event and each receipt value for Premier. The comparison includes neither hosted Vercel services nor a remote client.

Run `node benchmarks/engines/vercel/local.ts` twice with the optional Workflow dependencies installed. Keep each `target/benchmarks/local-restart.json` before repeating. Verify both reports with the same paired checker used for PostgreSQL.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/vercel/local-restart-1.json benchmarks/engines/vercel/local-restart-2.json
```

## Lost provider response

The [fault runner](./ambiguous.ts) executed four controls and four interruptions for each engine on zeppelin. All [16 trials](./pg-ambiguous.json) passed on PostgreSQL 17.12 with fsync and synchronous commit. The provider runs in a separate process from the executor and commits to a separate schema in the same PostgreSQL cluster. This is a recovery test. There is no speed ranking.

| Engine | Trials | Provider requests | Distinct effects | Completed workflow receipts |
| --- | --- | ---: | ---: | ---: |
| Premier preview | 4 controls | 4 | 4 | 4 |
| Premier preview | 4 lost responses | 8 | 4 | 4 |
| DBOS 5.7.0 | 4 controls | 4 | 4 | 4 |
| DBOS 5.7.0 | 4 lost responses | 8 | 4 | 4 |

The HTTP receiver stores the increment and its own receipt before terminating the executor with the response withheld. The parent checks for an unfinished workflow and no completed receipt before it launches a replacement. DBOS recovers under the same executor ID. Premier recovers from the persisted alarm with a 100 ms deadline. The replacement gets the workflow ID and receiver address. It must recover the provider key itself.

**Each interrupted workflow sent two requests with one stable key.** The receiver's unique key prevented a second increment. Both engines persisted the original receiver receipt and returned the same result. This requires durable deduplication at the provider. The test keeps PostgreSQL and the receiver online. It does not cover an expired deduplication key, database failure, power loss or network partitions.

Run `node benchmarks/engines/ambiguous.ts` with the local PostgreSQL prerequisites above. The report under `target/benchmarks` includes every process exit, interruption state, receiver request and receipt. A failed run writes a separate timestamped file and exits nonzero.

## Retrying while the executor stays alive

The [previous experiment](#lost-provider-response) kills the executor. In this [additional workload](./rejected.ts), a live executor sees its HTTP connection drop after the receiver commits. The receiver uses a separate connection to the same local PostgreSQL 17.12 cluster with fsync and synchronous commit on. It saves the increment and a random receipt under a unique provider key. A duplicate increments only the request count. The receiver sends the original receipt back on attempt two.

On zeppelin, Node 24.22.2, the Premier preview worker at `a5b9b73` and DBOS 5.7.0 each ran six warmups and 50 measured trials per round. Engine order alternated. The timer runs from delivery of a 1,023-byte approval through the completed result. It includes the HTTP calls, provider SQL, socket failure and retry. Both allow two attempts with 10 ms backoff. DBOS uses its live retry timer. Premier writes a deadline, then the harness delivers that alarm directly when due. This excludes scheduler discovery, process startup and remote network time.

| Local PostgreSQL | [Round one](./pg-loss-1.json) p50 / p95, ms | [Round two](./pg-loss-2.json) p50 / p95, ms |
| --- | ---: | ---: |
| Premier preview | 34.54 / 39.69 | 36.31 / 41.65 |
| DBOS | 46.55 / 50.44 | 47.90 / 60.40 |

Premier finished sooner in **98 of 100 pairs**. Both engines issued two requests per run, committed one effect and returned its original receipt. Each workflow history contained one completed effect step. A receiver that forgets the key can still apply a duplicate. The [checker](./check-pairs.ts) rejects inconsistent receipt or key identities, reordered fault evidence, duplicated samples and mismatched environment metadata.

Run `node benchmarks/engines/rejected.ts --lost-response` twice and save `target/benchmarks/pg-rejected-lost-response.json` after each round. Verify the saved samples with `node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-loss-1.json benchmarks/engines/pg-loss-2.json`.

## Provider time and queueing

The earlier workload performs the effect immediately. These experiments use the same PostgreSQL settings and compiler and exercise two additional cases. Each row has 12 warmup pairs and 100 measured pairs in alternating order. Each pair compares Premier with a single engine in a fresh local database for that run. Times below are p50 / p95 in milliseconds.

### HTTP provider with a 20 ms delay

The [same loopback HTTP service](./http-effect.ts) handled every SDK's POST, waited 20 ms and deduplicated by the caller's stable provider key. The benchmark checks the request count, distinct keys, completed step records and workflow result. Each request includes the real HTTP stack and timer scheduling on Windows. The provider requests a 20 ms timer. We did not independently time that delay on each call. A single process holds the deduplication records for each trial. This fixture cannot measure recovery from provider loss.

| Peer and report | Calls | Premier preview | Peer |
| --- | ---: | ---: | ---: |
| [DBOS 5.7.0](./pg-approval-http-effect.json) | 1 | 35.24 / 38.31 | 50.18 / 53.18 |
| DBOS | 3 | 99.09 / 103.11 | 109.30 / 113.65 |
| [Workflow 5.10.1](./vercel/pg-approval-direct-http-effect.json) | 1 | 34.07 / 41.71 | 87.20 / 113.30 |
| Workflow | 3 | 101.57 / 104.16 | 175.09 / 203.09 |

Premier returned first in all 400 measured pairs. Workflow used two queue slots and in-process delivery to the generated handler. Both engines still made real HTTP provider requests. The median advantage over DBOS fell to 1.10× for three calls. The zero-delay SDK comparison above gave 3.22× on the repeat. This is why the measurements include provider time.

### Repeated HTTP approvals

Two further rounds on zeppelin at `a584438` kept the same 20 ms provider. Each peer had its own process and disk-backed PostgreSQL 17.12 container per round, with the same image, fsync and synchronous commit enabled. Peer order reversed in the repeat. DBOS used its live receiver. Workflow used PostgreSQL World 5.6.3, two queue slots and in-process delivery to the compiled handler. The preview worker used its inline driver. All three used the same HTTP provider implementation. Each run alternated engines for 12 warmups and 100 measured pairs at each count.

| Peer | Calls | Premier first | Peer first | Premier repeat | Peer repeat | Premier first to finish |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| DBOS 5.7.0 | 1 | 34.93 / 39.19 | 49.31 / 55.18 | 34.67 / 38.24 | 50.49 / 52.89 | 199/200 |
| DBOS 5.7.0 | 3 | 99.09 / 104.50 | 110.07 / 113.87 | 99.19 / 104.74 | 109.63 / 114.72 | 199/200 |
| Workflow 5.10.1 | 1 | 37.31 / 41.03 | 93.13 / 110.41 | 37.16 / 42.12 | 93.79 / 112.44 | 200/200 |
| Workflow 5.10.1 | 3 | 101.19 / 105.07 | 175.42 / 203.32 | 101.64 / 104.58 | 174.83 / 203.71 | 200/200 |

All four cases had lower p50 and p95 for Premier on both runs. The median lead against DBOS with three calls was 10.4–11.0 ms. Two individual DBOS requests finished first. The comparison covers approvals arriving at an active wait and one workflow at a time. A managed scheduler, external clients, concurrent work or a different provider delay can change the result.

The [DBOS first](./pg-approval-http-effect-1.json), [DBOS repeat](./pg-approval-http-effect-2.json), [Workflow first](./vercel/pg-approval-direct-http-effect-1.json) and [Workflow repeat](./vercel/pg-approval-direct-http-effect-2.json) contain the raw pairs. The reports now record the Git revision and a digest of Premier's runtime, core and CDE TypeScript source trees. The paired verifier rejects a changed digest or revision and still accepts earlier pairs where both reports predate these fields.

Run each of the first two commands twice from the checkout root. Save the respective `target/benchmarks/pg-approval-http-effect.json` and `target/benchmarks/vercel-approval-direct-http-effect.json` after each process. The last two commands check the recorded pairs.

```sh
node benchmarks/engines/approval.ts --http-effect
node benchmarks/engines/vercel/approval.ts --in-process --http-effect
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-approval-http-effect-1.json benchmarks/engines/pg-approval-http-effect-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/vercel/pg-approval-direct-http-effect-1.json benchmarks/engines/vercel/pg-approval-direct-http-effect-2.json
```

### Retry after a known provider rejection

The [rejection runner](./rejected.ts) sends one approval to a waiting workflow. The first POST returns HTTP 503 before the provider changes state. A second POST increments once. Both engines allow two attempts with 10 ms backoff. Each trial must produce the same key on both requests, attempts 1 and 2, one distinct effect, a durable step result, the original approval and the correct completed output. The [lost-response experiment](#lost-provider-response) covers the separate case where the first request already changed state.

On zeppelin each process alternated SDK order for six warmups and 50 measured pairs. Both SDKs shared a pool on a fresh PostgreSQL 17.12 container with fsync and synchronous commit. The caller clock runs from approval to returned result. The preview worker records a deadline, and the harness waits until it is due before delivering that alarm directly. DBOS retries inside its active executor. Timer scheduling, database I/O and HTTP all contribute to the observed delay.

| Engine | [First p50 / p95, ms](./pg-rejected-1.json) | [Repeat p50 / p95, ms](./pg-rejected-2.json) | Median gap between POSTs, ms |
| --- | ---: | ---: | ---: |
| Premier preview | 24.08 / 28.29 | 24.95 / 28.55 | 18.08 / 18.62 |
| DBOS 5.7.0 | 44.22 / 47.83 | 43.85 / 48.82 | 21.94 / 22.51 |

Premier returned first in all 100 pairs. Both engines produced exactly one effect in all trials. This workload forces one known rejection on every approval. It excludes worker restart, persistent provider deduplication, external scheduler delivery and mixed failure rates.

Run `node benchmarks/engines/rejected.ts` twice and save each `target/benchmarks/pg-rejected.json` before repeating. Verify with `node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-rejected-1.json benchmarks/engines/pg-rejected-2.json`. The checker verifies the configured policy, keys, attempts, effect counts, nonnegative Premier wake lateness and the two raw latency series. The request gap includes HTTP and scheduling work, so the report cannot isolate the time that DBOS spent in its retry timer.

### One percent of approvals need a retry

On zeppelin, two separate processes each measured 1,000 pairs after 12 warmups on PostgreSQL 17.12. Each pair used a waiting workflow per engine, a 1,023-byte JSON approval and one loopback HTTP provider. The first POST returned 503 before any effect at ten fixed pair indices, five in each engine order. DBOS ran first on even pairs. Both engines allowed two attempts with 10 ms backoff. Premier's preview worker persisted a deadline and the harness delivered the alarm directly. DBOS used its in-process timer. These are serial, warm approval-to-result times.

| Population per round | Engine | [First p50 / p95, ms](./pg-rejected-mixed-1.json) | [Repeat p50 / p95, ms](./pg-rejected-mixed-2.json) |
| --- | --- | ---: | ---: |
| All 1,000 | Premier preview | 5.39 / 6.74 | 5.44 / 6.78 |
| All 1,000 | DBOS 5.7.0 | 19.60 / 21.72 | 19.80 / 23.06 |
| 990 immediate | Premier preview | 5.38 / 6.53 | 5.43 / 6.66 |
| 990 immediate | DBOS 5.7.0 | 19.59 / 21.60 | 19.79 / 22.88 |
| 10 retried | Premier preview | 23.34 / 32.76 | 23.65 / 34.87 |
| 10 retried | DBOS 5.7.0 | 34.45 / 42.14 | 42.19 / 48.90 |

Premier returned first in all 2,000 pairs. Each engine sent 1,010 requests per round and produced one effect per approval. The harness verified each receipt, result and key outside the timer. The overall p95 hides the retry cost. The retry subset has just ten observations per round, so its p95 is the maximum. This comparison excludes worker crashes, external queue delay and provider-side durable deduplication.

Run `node benchmarks/engines/rejected.ts --mixed` in two separate processes, saving `target/benchmarks/pg-rejected-mixed.json` after each. Check both with `node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-rejected-mixed-1.json benchmarks/engines/pg-rejected-mixed-2.json`.

### Discovering a retry through PostgreSQL

On zeppelin at `d027aa9`, the first loopback HTTP request in **every** approval returned 503 before any effect. Both engines allowed two attempts with a 10 ms backoff. DBOS 5.7.0 kept its normal in-process retry timer. Premier's preview worker persisted the retry. A fresh worker called `pollPage()` on each scan with no execution ID, version or deadline. A completed scan had to find the same ID, version and deadline recorded at rejection. We checked the stable provider key, one effect, the step receipt, event and final result after timing.

Each row below is one process with a fresh PostgreSQL 17.12 database, ten warmup pairs and 100 measured pairs. Both engines shared the warm pool, with fsync and synchronous commit on. We alternated which engine went first and used the same 1,023-byte approval as the direct-delivery comparison. The execution order was 5, 25, 25, 5 ms. Each case starts when sending the approval to an already waiting workflow and ends at its completed result.

| Target interval and round | Premier p50 / p95, ms | DBOS p50 / p95, ms | Premier faster | Discovery lag p50 / p95, ms | Scans |
| --- | ---: | ---: | ---: | ---: | ---: |
| [5 ms, first](./pg-rejected-poll-5-1.json) | 25.56 / 28.29 | 34.88 / 46.78 | 100/100 | 6 / 10 | 110 |
| [5 ms, repeat](./pg-rejected-poll-5-2.json) | 25.92 / 28.46 | 43.17 / 48.54 | 100/100 | 6 / 10 | 106 |
| [25 ms, first](./pg-rejected-poll-25-1.json) | 28.81 / 44.19 | 43.10 / 47.48 | 77/100 | 10 / 25 | 101 |
| [25 ms, repeat](./pg-rejected-poll-25-2.json) | 33.30 / 43.80 | 44.02 / 47.95 | 82/100 | 15 / 25 | 100 |

Premier led at p50 and p95 in all four runs. **DBOS finished sooner in 41 of the 200 pairs at 25 ms.** DBOS medians also varied across runs, so the difference between rows cannot be attributed entirely to polling frequency.

Discovery lag runs from the persisted deadline through the PostgreSQL query returning the alarm. Each scan waits for the next multiple of the interval on the wall clock after delivery or the previous scan. Node can miss ticks. Times retain those delays. Only one approval was active at a time. The scheduler stopped scanning between approvals. This measures discovery on a warm database in one process, excluding process boot, external timer services and the cost of continuous idle polling.

Run `node benchmarks/engines/rejected.ts --poll-ms=5` or `--poll-ms=25` and save each report from `target/benchmarks` before repeating. Check the intervals separately.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-rejected-poll-5-1.json benchmarks/engines/pg-rejected-poll-5-2.json
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-rejected-poll-25-1.json benchmarks/engines/pg-rejected-poll-25-2.json
```

### Retrying a rejected HTTP request with the scheduler

On zeppelin at `abd6b96`, we used the same PostgreSQL 17.12 setup, DBOS 5.7.0, loopback HTTP 503, approval and two-attempt policy as in the [polling experiment](#discovering-a-retry-through-postgresql). After the first rejection, Premier started a fresh [scheduler](../../packages/runtime/src/transition-scheduler.ts) and notified it of the committed deadline. The scheduler scanned on startup, with a one-second recovery interval. Only the store supplied the alarm's execution ID and version. Timing includes scheduler shutdown. DBOS retried in process. Each round used ten warmup pairs, then 100 measured pairs in alternating order.

| Round | Premier p50 / p95, ms | DBOS p50 / p95, ms | Premier faster | Discovery lag p50 / p95, ms | Scans |
| --- | ---: | ---: | ---: | ---: | ---: |
| [First](./pg-rejected-scheduled-1.json) | 26.75 / 33.87 | 43.84 / 48.82 | 100/100 | 6 / 13 | 129 |
| [Repeat](./pg-rejected-scheduled-2.json) | 24.96 / 28.40 | 34.93 / 46.93 | 100/100 | 7 / 10 | 130 |

Both engines produced one effect per approval. **141 of 200 retries were already due at Premier's startup scan.** The remaining 59 needed a second scan. This comparison measures the whole approval on a warm pool. A separate test below isolates the effect of notifying a running scheduler.

Run `node benchmarks/engines/rejected.ts --scheduled` twice, saving `target/benchmarks/pg-rejected-scheduled.json` after each run. Verify the two files together.

```sh
node benchmarks/engines/check-pairs.ts benchmarks/engines/pg-rejected-scheduled-1.json benchmarks/engines/pg-rejected-scheduled-2.json
```

### A slow provider beside a fast one

Two independent executions were already due on the same worker. Each requested a single provider call. The first provider waited on a 30 ms local timer, and the second returned immediately. Both workflows had the same zero deadline on a fixed worker clock. Scheduling used real timers. We measured from scheduler startup through the immediate provider's effect, its `onResult` callback and the second result callback. The last measurement is the time to report **both** outcomes. Closing the scheduler and post-run checks are outside it.

Each process alternated the order within 60 pairs per store and page size after six warmups. Both runs used a local SQLite file with WAL and full synchronization and a separate PostgreSQL container with fsync and synchronous commits enabled. Each arm checked the initial and final state, exactly one effect and receipt per workflow, the keys, delivery tokens and an empty due index. We kept the startup clock, recovery interval (1 second) and store settings fixed within each experiment.

At `199b659`, we compared the default scheduler with `concurrency: 2`. Times are **p50 / p95 in ms**, default → concurrent. [First report](./concurrent-wakes-1.json) and [repeat](./concurrent-wakes-2.json).

| Store | Page size | Fast result, first | Fast result, repeat | Both reported, first | Both reported, repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite | 1 | 62.23 / 76.03 → 15.03 / 16.07 | 62.42 / 64.18 → 15.38 / 16.15 | 62.23 / 76.03 → 45.65 / 60.10 | 62.42 / 64.18 → 46.09 / 60.40 |
| SQLite | 2 | 46.49 / 61.18 → 15.67 / 16.15 | 46.32 / 61.57 → 15.40 / 16.00 | 46.49 / 61.18 → 46.52 / 61.10 | 46.32 / 61.57 → 46.37 / 61.29 |
| PostgreSQL | 1 | 72.39 / 83.97 → 10.46 / 22.31 | 72.66 / 74.61 → 10.43 / 22.68 | 72.39 / 83.97 → 53.22 / 64.29 | 72.66 / 74.61 → 53.48 / 64.71 |
| PostgreSQL | 2 | 54.53 / 55.52 → 10.94 / 11.91 | 54.34 / 55.40 → 10.88 / 11.73 | 54.53 / 55.52 → 54.65 / 55.66 | 54.34 / 55.40 → 54.38 / 55.79 |

With one row per page, concurrency let the second provider start sooner. With two rows per page, both modes started the fast provider promptly. Its result became visible sooner with concurrency, while the median time to report both results rose slightly in each run. The median number of page reads through shutdown rose from two to three with page size one and from one to two with page size two. The concurrent scheduler can follow the cursor while the slow provider is still running. We stopped at the second result, which cancels the default scheduler's pending check for an empty page. A long-lived scheduler would continue. These counts cannot establish a difference in steady-state read costs.

The [store conformance test](../../packages/runtime/test/transition-conformance.ts) also holds one provider open across two pages, reads the completed peer's receipt while the first is still pending, then reopens the store and verifies both receipts and cleared deadlines. It passed on a local SQLite file, PostgreSQL and DynamoDB Local. That check uses no latency threshold. The measurements above predate the subsequent elapsed-time and expired-cursor recovery changes at `25ed7e4`.

### Starting the first sweep

At `aba6e8b` both arms used two delivery slots and the same worker. The [comparison](./concurrent-wakes.ts) imported the scheduler from `199b659` on the timer side. The new scheduler starts its first scan in a microtask. Subsequent scans still use timers. Times are **p50 / p95 in ms**, timer → microtask. [First report](./concurrent-wakes-startup-1.json) and [repeat](./concurrent-wakes-startup-2.json).

| Store | Page size | Fast result, first | Fast result, repeat | Both reported, first | Both reported, repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQLite | 1 | 15.66 / 16.23 → 1.23 / 1.78 | 15.66 / 16.38 → 1.26 / 1.70 | 46.41 / 60.69 → 46.10 / 46.83 | 46.39 / 47.54 → 45.82 / 46.78 |
| SQLite | 2 | 15.61 / 16.14 → 1.15 / 1.47 | 15.63 / 16.28 → 1.28 / 1.52 | 46.63 / 60.67 → 45.94 / 46.81 | 46.55 / 62.35 → 45.92 / 47.01 |
| PostgreSQL | 1 | 11.41 / 11.82 → 6.16 / 6.69 | 11.36 / 11.87 → 6.15 / 6.67 | 54.40 / 55.55 → 38.76 / 40.02 | 54.41 / 55.32 → 38.98 / 40.04 |
| PostgreSQL | 2 | 11.16 / 11.81 → 5.76 / 6.08 | 11.10 / 11.77 → 5.69 / 6.16 | 54.53 / 55.98 → 39.13 / 41.69 | 54.62 / 55.94 → 39.08 / 39.95 |

All four cases improved for both times at both percentiles in both processes. Page read counts at p50 and p95 stayed the same. The magnitude depends on local timer granularity. This measures a newly started scheduler with overdue work. The [running scheduler test](#notifications-on-a-running-scheduler) measures a different situation.

To reproduce, run `node benchmarks/engines/concurrent-wakes.ts` twice at `199b659` and then `node benchmarks/engines/concurrent-wakes.ts --startup` twice at `aba6e8b`. Save each output from `target/benchmarks` before repeating. Check the stored reports from the current checkout.

```sh
node benchmarks/engines/check-concurrent-wakes.ts benchmarks/engines/concurrent-wakes-1.json benchmarks/engines/concurrent-wakes-2.json
node benchmarks/engines/check-concurrent-wakes.ts --startup benchmarks/engines/concurrent-wakes-startup-1.json benchmarks/engines/concurrent-wakes-startup-2.json
```

### Notifications on a running scheduler

[This comparison](./notifications.ts) at `25bfed2` keeps the same scheduler, worker and store open for both sides of each pair. It waits for the empty startup scan before warmup. Both modes recover by polling after 25 ms. One also calls `notify` with the committed retry deadline. Each event triggers a local callback that fails once and retries after 10 ms. We time event delivery through the scheduler's completion observer, then check the event, attempts, stable key, single effect, persisted result and receipt. There is no provider network call.

Each round on zeppelin ran ten warmup pairs and 100 measured pairs per store. SQLite used a local file with WAL and full synchronization. PostgreSQL used a fresh local database with fsync and synchronous commit enabled. Order alternated. Each side requested the same pre-delivery delay of `(pairIndex * 7) % 25` ms outside the timer. The actual position relative to the next poll varies with timer drift and the preceding operation.

| Round and store | Poll p50 / p95, ms | Notify p50 / p95, ms | Notify faster | Poll → notify discovery lag p95, ms | Scans during samples, poll → notify |
| --- | ---: | ---: | ---: | ---: | ---: |
| [First](./notifications-1.json), SQLite | 17.09 / 32.97 | 16.71 / 17.24 | 70/100 | 22 → 6 | 138 → 141 |
| [Repeat](./notifications-2.json), SQLite | 17.03 / 33.22 | 16.70 / 17.28 | 71/100 | 22 → 6 | 135 → 142 |
| First, PostgreSQL | 37.20 / 38.40 | 21.46 / 26.26 | 94/100 | 20 → 6 | 170 → 171 |
| Repeat, PostgreSQL | 36.82 / 38.35 | 21.07 / 22.10 | 93/100 | 20 → 5 | 168 → 170 |

Notifications cut p95 on both stores in both rounds. SQLite's median moved by less than 0.4 ms. **Polling alone finished first in 72 of 400 pairs.** Scans count queries that finished during a measured delivery, including queries already in flight. Notifications increased that count in each round. These serial runs do not measure idle traffic, concurrent backlog, remote databases or managed schedulers.

Run `node benchmarks/engines/notifications.ts` twice, preserving `target/benchmarks/notifications.json` before the next run. The checker verifies the environment, both latency series, timing order, deadlines, attempts, effects and receipts. It reports losses without dropping samples.

```sh
node benchmarks/engines/check-notifications.ts benchmarks/engines/notifications-1.json benchmarks/engines/notifications-2.json
```

### Approvals before the receiver is ready

The new workload waits for a release, then for an approval. Both senders submit the same approval twice with one ID **before release**, then send the release event. Both workflows perform one or three local effects. The timer starts before the first approval send. A separate timer reading records that first acknowledgment. The primary measurement ends when the caller has the result. The harness checks both distinct events, no pending duplicate, step results, provider calls and completed status.

DBOS handles messages with its native queue. The [Premier inbox example](../../examples/portable-inbox/README.md) uses a separate one-connection pool and schema in the same PostgreSQL database. The harness drives two deliveries immediately and reads the completed workflow. This includes inbox persistence and acknowledgement. A scheduled poller would add wake delay. Neither engine is tested here with a message sent before workflow creation.

| Method | Calls | Premier first ack | DBOS first ack | Premier result | DBOS result |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Separate initialization](./pg-approval-queued.json) | 1 | 5.36 / 5.95 | 3.35 / 3.64 | 33.87 / 35.88 | 37.16 / 39.39 |
| Separate initialization | 3 | 5.39 / 6.08 | 3.32 / 4.06 | 37.46 / 42.44 | 47.90 / 54.61 |
| [Atomic enqueue, first](./pg-approval-atomic-1.json) | 1 | 2.48 / 2.79 | 3.51 / 4.01 | 31.77 / 33.58 | 39.00 / 41.17 |
| Atomic enqueue, first | 3 | 2.43 / 2.98 | 3.47 / 4.18 | 35.72 / 39.30 | 50.30 / 55.96 |
| [Atomic enqueue, repeat](./pg-approval-atomic-2.json) | 1 | 2.48 / 3.86 | 3.47 / 4.42 | 31.57 / **51.26** | 38.37 / **45.00** |
| Atomic enqueue, repeat | 3 | 2.42 / 2.92 | 3.40 / 4.03 | 35.13 / 41.69 | 48.91 / 58.82 |
| [Reuse reservation, first](./pg-approval-reserved-1.json) | 1 | 2.35 / 2.67 | 3.31 / 3.67 | 27.36 / 30.08 | 36.94 / 39.69 |
| Reuse reservation, first | 3 | 2.32 / 2.76 | 3.38 / 3.73 | 31.55 / 33.51 | 48.97 / 51.98 |
| [Reuse reservation, repeat](./pg-approval-reserved-2.json) | 1 | 2.39 / 2.76 | 3.38 / 3.86 | 27.62 / 30.26 | 37.50 / 40.89 |
| Reuse reservation, repeat | 3 | 2.31 / 2.64 | 3.29 / 3.70 | 31.20 / 34.01 | 47.49 / 49.70 |

The initial implementation at `caa7ad8` waited for two commits to acknowledge the first message. DBOS acknowledged first in all 200 pairs. The next revision overlaps the first two reads and creates the queue, deadline and event in one commit. Both rounds led on first acknowledgement at both percentiles. These before and after measurements come from separate processes. They do not isolate the contribution of each change.

The preview worker returned the completed result first in 390 of 400 pairs with atomic enqueue. **One-call p95 lost on the repeat.** Eight Premier samples in that case exceeded 40 ms, including one at 156.80 ms. Its first acknowledgement took 2.64 ms. The harness cannot identify which later operation stalled. Both rounds are included without trimming or replacement.

The latest inbox avoids four serial reads in this uncontended sequence. It checks a duplicate against the still-pending message, rechecks the wait only when using reserved capacity and uses each of the two committed reservations for the first acknowledgment attempt. A stale acknowledgment reloads the inbox. Each delivery still requires proof of event consumption in the separate execution store. Premier completed first in 400 of 400 pairs and acknowledged first in 398. The one-call median fell from 31.77 and 31.57 ms to 27.36 and 27.62 ms across separate runs. Two better p95 results cannot rule out another stall.

```sh
node benchmarks/engines/approval.ts --http-effect
node benchmarks/engines/vercel/approval.ts --in-process --http-effect
node benchmarks/engines/approval.ts --queued
```

Run each command separately. Each writes a different file under `target/benchmarks`. Save the queued file before starting a repeat. The `--http-effect` flag changes the provider for both engines. The `--in-process` flag controls Workflow queue delivery. Detailed queue timing and the HTTP provider are separate experiments.

## Comparisons still required

| Workload | Implementation boundary | Check before publishing |
| --- | --- | --- |
| Temporal | Use [regular Activities](https://docs.temporal.io/encyclopedia/retry-policies) and a persistent server. Measure Local Activities separately. | Match attempt limits. Separate worker restart from server restart and record task queue delay. |
| Restate | Use a [persistent server](https://docs.restate.dev/server/deploy/docker), a workflow promise for approval and its native journal. | Keep its storage topology explicit. Verify duplicate resolution and attach to a completed workflow after restart. |
| Sustained load | Extend the [short fixed-rate windows](#approvals-at-a-fixed-arrival-rate) over minutes from a separate load generator with matched resource caps. | Track queue growth, retries, errors, CPU, database writes and unfinished work. |

Do not combine different persistence guarantees or count a missing capability as a speed win. Use a separate observer with the same transport when measuring remote clients. Keep the original replay suite as a regression test alongside these runs.
