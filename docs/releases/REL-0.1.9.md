# Premier 0.1.9

This developer preview runs Premier inside any Node app with PostgreSQL, and fixes cases where a crash, a cancel or a lost race left a charge without its refund. The fixes apply to every host, so upgrade existing cells too. The runtime schema stays at 17.

## Run it in your Node app

`createWorker` from `@premierdev/runtime/worker` runs compiled workflows in your own process. `postgresStore` from `@premierdev/runtime/postgres` keeps them in your database. Start as many processes as you like. If one dies, another takes over its runs. `sqliteStore` from `@premierdev/runtime/sqlite` does the same with one file.

```ts
const worker = createWorker({ store: postgresStore(pool), workflows: [approval] });
worker.run();
const { id } = await worker.start(approval, { id: "ord_42" }, { id: "ord_42" });
await worker.deliverEvent(id, "manager-approval", { approved: true });
```

- It is the same engine that runs in a cell. Steps, retries, waits, `try/catch/finally`, compensations, `ctx.all`, `ctx.race`, `ctx.any` and `ctx.map` all work.
- Nothing reaches a provider or a caller before PostgreSQL has accepted the writes it depends on. See [ADR-0031](../adr/ADR-0031-one-engine-postgres-store.md).
- `list`, `get` and `inspect` cover every process. `retryCompensations` runs a refund again after it gave up.
- It needs Node.js 24.22 or later in 24.x, or 26.1 or later.
- `ctx.mutate`, `ctx.query`, repositories, schedules, shared limits, channels, streams and search still need a cell. The worker refuses a workflow that uses them when you register it.

Read [Where it runs](https://premier.dev/docs/where-it-runs/) to set it up, and the [benchmarks](https://premier.dev/docs/benchmarks/) for a comparison with DBOS and Workflow SDK.

## Other hosts

- `create-premier` can scaffold a Node service, a Cloudflare Worker or both with `--target`.
- `@premierdev/runtime/node-host` serves a cell over signed HTTP from a SQLite file. `@premierdev/runtime/host` does the same for your own server.
- `@premierdev/client/http` adapts the client to Fetch, AWS Lambda, Azure Functions and Express-style handlers.

## Fixed

- **`ctx.race` returns at its time limit.** A sleep in a race no longer waits about two seconds for the next wake-up.
- **Late charges are undone.** This covers a losing branch that commits after the race, after `continueAsNew`, or after the run has failed.
- **A cancel after a crash settles the cut-off call first.** The step is called again with its idempotency key and then undone. This is for steps with a compensation, and can take up to 30 seconds.
- **A race keeps its winner.** It is stored before the other branches are aborted, so a crash cannot change it.
- **Cleanup finishes.** A `finally` block in a branch keeps running when its race is lost, its group fails or its run is cancelled during a wait.
- **`ctx.all` throws the first failure by time,** not by position.
- **Retrying an undo** no longer turns a completed run into a failed one.

## Upgrade

1. Deploy the new runtime with your retained workflow builds, as for any release. The upgrade check resumes runs that were started on every release from 0.1.0 to 0.1.8.
2. A deploy or crash that cuts a step off no longer uses up one of its `retry.maxAttempts`. After 10 cut-off runs in a row the step fails with `PREMIER_E_STEP_POISONED`. Before, a step without `retry` failed on the second one. Compensations follow the same rule.
3. If you call `retryFailedCompensations` on a run that is not rolling back, only the failed undo runs again. The status of the run stays as it is.

## Known limits

- If the process dies while a branch that has already lost its race is on its first call, only a step with `compensateOnAmbiguousTimeout` is undone.
- A cancel or a lost race can cut short a `finally` block that had already started by itself.
- On the worker, one input, event or step result can have at most 1.5 MB, and finished runs stay until you [delete them](https://premier.dev/docs/production-operations/#running-on-postgresql).
