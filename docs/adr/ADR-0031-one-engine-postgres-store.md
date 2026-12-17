# ADR-0031: One engine, durable in your own database

- **Status:** Accepted
- **Date:** 2026-12-16
- **Replaces:** the preview transition worker (`@premierdev/runtime/transitions`), which was never published

## 1. Context

Premier had two runtimes. `PremierCellRuntime` runs the whole language but needs a SQLite database with one owner. The preview transition worker ran on SQLite, PostgreSQL and DynamoDB but only understood steps, fixed sleeps, untimed waits and returns. Every feature had to be built twice or stay on SQLite. The preview also let a step outlive its recovery deadline, so two workers could call the provider forever, and it rejected unsupported workflows after the first step had already run.

## 2. Decision

Keep one engine, `PremierCellRuntime`. Change only where its database lives.

A worker process runs each execution against an **in-memory SQLite image**. PostgreSQL holds the durable copy. **Nothing leaves the process until PostgreSQL has accepted the writes it depends on.** This is the output gate Cloudflare Durable Objects give the same engine natively.

Measured on the design prototype with 1,024-byte pages: an empty image is 92 KB in memory, a parked execution stores about 1 KB, finding and compressing a change takes about 0.2 ms, and a cold boot through completion takes about 1.5 ms before database time.

Measured on the finished worker with a local PostgreSQL 17 (`benchmarks/engines/results.json`): an approval resumes in 6 ms at the median, ten steps take 22 ms, and 804 one-step workflows finish per second at a concurrency of 32. DBOS 5.7.0 on the same machine needs 19 ms and 62 ms, and finishes 858 per second.

## 3. Contract

### 3.1 The gate (`DoStorageAdapter.flush`)

`flush?(): Promise<void> | undefined`. When it resolves, every transaction committed before the call is durable. It returns `undefined` when there is nothing to write. Adapters that are durable on commit (Node file, workerd) omit it and keep their current path and cost.

The engine awaits it:

1. before every provider call, including steps, retries, model calls, compensations and outbox dispatch;
2. before any public async method returns a state or result to its caller.

A rejected flush means the image is no longer authoritative. The engine must not call the provider, record a result or retry against that storage. The host discards the runtime and reloads.

### 3.2 The image

- Page-level copy through `DatabaseSync.serialize()` and `deserialize()`. It preserves rowids, schema, migrations and FTS tables exactly.
- New cells start from a template image for the current schema. A cell stores only pages that differ from its template, compressed. Templates are stored once by content hash and kept while any cell refers to them.
- Small cells rewrite one value on the cell row. Larger cells append a delta per commit and fold the deltas in when they outgrow the base.
- One write is in flight per cell. Later commits join the next write.
- Every write carries a token that is stored on the row. When an answer is lost, the same write is sent again: if the store finds the token, it repeats the answer and applies nothing.
- Receipts are written soon after they commit locally even when no gate is reached, so a fast branch is not lost while a slow sibling runs.

### 3.3 Ownership

- A claim increments the cell's `epoch` and sets `lease_until` from the **database** clock. Every write checks the epoch and the sequence number. A stale owner changes nothing and stops.
- The worker renews leases for its active cells in one statement on a timer. **A step may run longer than the lease.** Only a dead or disconnected worker loses its cell.
- A worker that cannot renew before its own deadline aborts the step signal and discards the image.
- No store call may wait longer than a quarter of the lease. A connection can die without a word, and one hung query must not cost the worker its cells. A late answer that took a lease gives it back.
- The PostgreSQL pool must run at `read committed`. At any other level PostgreSQL refuses a statement that met a concurrent one, so the store checks the level and refuses to start.
- The last write of a turn releases the lease. The worker may keep the image and skip the load if the sequence number is unchanged.
- Due cells are claimed with `FOR UPDATE SKIP LOCKED`, so workers do not race for the same page.

### 3.4 Events and cancellation from another process

If a live worker owns the cell, the request is stored durably and acknowledged. The owner drains it during the turn or before releasing. A release cannot miss a request committed before it. Delivery is deduplicated by the caller's event ID. Events that arrive before the wait are buffered by the engine.

### 3.5 Visibility

The cell row carries workflow name, status, error, timestamps and next wake time, updated in the same write as the image. Listing and filtering runs is one indexed query across the deployment.

## 4. Consequences

- One cell holds one execution on this host. Cell-wide services (schedules, shared limits, channels, streams) stay on the cell hosts until they have a deployment-wide design.
- DynamoDB support from the preview is removed. A store needs conditional writes and an ordered wake index, so it can return behind the same interface.
- An execution's live state must fit in memory. This host has no blob store, so a value over 1.5 MB is refused. Store large files yourself and keep their key.
- Finished executions stay until the operator deletes their rows.
- A provider that commits just before the worker dies is called again with the same idempotency key. No engine can remove that window.

### 4.1 Rules the merge exposed in the engine

These hold on every host, not only on PostgreSQL:

- A cut-off run is not a failed attempt. Only errors use attempts. Ten cut-off runs in a row end the step or the undo.
- The winner of `ctx.race` is stored before the losers are aborted, so a crash cannot change it.
- A call that a crash cut off in a group that is already over, or in a run that is cancelled before it resumes, is made again with its idempotency key, because its answer says what to undo. This is for steps with a compensation. The call is aborted after 30 seconds. The duration limit of a run waits for such a call too.
- A group stores how it ended after the `finally` blocks of the functions it stopped, because storing it drops their fibers.
- `ctx.all` reports the first failure by time, not by position.

Known gap: if the process dies while a race loser is still on its very first call, after the race has already returned, only a compensation with `compensateOnAmbiguousTimeout` covers that call.
