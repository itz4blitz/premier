# Premier, DBOS and Workflow SDK on PostgreSQL

One runner compares Premier's PostgreSQL worker with DBOS 5.7.0 and the self-hosted Workflow SDK 5.10.1 (Postgres World 5.6.3), each through its own SDK.

```sh
npm ci --prefix benchmarks/engines --ignore-scripts
npm ci --prefix benchmarks/engines/vercel --workspaces=false --ignore-scripts
docker pull postgres:17-alpine
node benchmarks/engines/run.ts --smoke   # under a minute, checks that everything works
node benchmarks/engines/run.ts           # about 20 minutes, on an idle machine
```

Run from the checkout root with Node 24.22 or later, workspace dependencies installed and the compiler built. Unset any `WORKFLOW_*` and `DBOS_*` variables. The database is a disposable container on a loopback port. Each run writes every sample to one `target/benchmarks/engines-*.json`. `results.json` is the run of 2026-12-16 that the [benchmarks page](https://premier.dev/docs/benchmarks/) quotes.

## What it measures

| Workload | Timed interval |
| --- | --- |
| `steps-10` | Start to result of ten sequential steps |
| `approval-0`, `approval-16` | Event sent to result received, with the receiver live, after 0 or 16 earlier steps. One step follows the event |
| `throughput` | 1,000 one-step workflows through 32 concurrent start-to-result loops, in workflows per second |
| `cold-0`, `cold-16` | The same approval after the process that parked it was killed. Timed inside a new process, which adds `-boot` |

Every trial checks the result, the stored completed status, and that each step called the provider once under its own key.

PostgreSQL 17 runs with `fsync` and `synchronous_commit` on. Each engine runs alone in its own process with the same in-process provider, 34 connections and, where it has the setting, a concurrency of 32. Six rounds cover all six engine orders. Each starts with ten warmups per workload.

## Settings that matter

- **Workflow** gets `allowSpeculativeDecisions`, which its documentation recommends and its published benchmarks use. Steps keep the default three retries, because `maxRetries = 0` turns off its early step start. Deliveries stay in the process instead of the default loopback HTTP. An approval arrives within the five seconds that a parked delivery keeps listening.
- **DBOS** starts workflows directly, without a queue, so it has no concurrency setting to match. Its cold boot includes `launch()` recovering the parked workflow from a queue polled once a second. Its new process reads the result with a 1 ms poll instead of the default second.
- **Premier** runs from TypeScript source, which adds to its boot. Its first load of the execution falls inside the cold call, where DBOS does that work at boot. Compare boot and call together.

## What it does not measure

Network latency to a real database, HTTP providers, retries, timers, large payloads, several worker processes, database CPU or storage, or hosted Vercel and DBOS Cloud. Each extra step cost about 1 SQL statement in Premier, 7 in DBOS and 24 in Workflow, so a longer round trip to PostgreSQL widens those gaps and a shorter one narrows them.

## Files

`run.ts` is the runner and `engine.ts` the contract. The adapters are `premier.ts` (workflows in `history.ts`), `dbos.ts` and `vercel/adapter.ts` (workflows in `vercel/workflow.ts`). The runtime tests load `pg` through `package.json`.
