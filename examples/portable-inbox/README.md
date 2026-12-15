# Buffering early approvals

This example adds a durable inbox to a preview transition worker. It handles a workflow that already exists but has not reached its approval wait. It also handles a sender retrying after a lost acknowledgement. Direct `worker.deliverEvent` continues to require an active matching wait.

## Use a separate store

Create two [transition stores](../../packages/runtime/src/transition.ts) with distinct backing data. Use two SQLite files, two PostgreSQL schemas with fixed search paths, or two DynamoDB tables with their own due indexes. A second client pointing at the same data can corrupt state. The example rejects the same object but cannot detect aliases across connections. Poll both stores on startup and on a schedule.

```ts
const worker = createTransitionWorker({ store: executions, workflows: [Approval] });
const inbox = createInbox({ queue, executions, worker });
await worker.start("order-1", Approval.name, {});
// Approval is waiting for "release" before it will wait for "approval".
await inbox.send("order-1", "decision-1", "approval", { amount: 42 });
await inbox.send("order-1", "release-1", "release", true);
await inbox.pump("order-1"); // consumes release
await inbox.pump("order-1"); // consumes approval
const state = await worker.inspect("order-1");
```

The [PostgreSQL benchmark](../../benchmarks/engines/approval.ts) includes the workflow and complete configuration. Use one execution ID per run and a unique event ID across every name in that execution. Route **all** events for these executions through the inbox. Keep provider idempotency enabled.

## Delivery and recovery

- `send` returns `accepted` after a versioned queue commit. Stores with `supportsAtomicEnqueue` create the first pending entry, event identity and retry deadline in one transaction. Older adapters initialize an empty row first. An identical event ID, name and canonical wire payload returns `duplicate`, even after consumption. A different name or payload under the same ID fails. Admission cannot fence a provider because it only writes the queue.
- `pump` handles at most one message. It reserves the oldest message matching the current wait and records a retry deadline. The execution store commits the consumed event with its workflow transition. The inbox verifies that event before removing the message. A crash between those commits leaves the reservation available for reconciliation. Concurrent pumps can both report delivery for the same ID.
- `pollPage` returns settled outcomes and an optional cursor. Handle rejections, continue through all pages with that cursor, then begin a fresh sweep on the next tick. Also run the worker's own alarm sweep for sleeps and interrupted providers. A single-page schedule can miss work behind a backlog. Treat cursors as internal host state.
- Acceptance is independent of completion. A workflow can finish between inspection and admission. A terminal receiver leaves unmatched messages recorded and stops further wakes. There is no automatic expiry, purge or dead-letter service. Plan retention for event history on both stores.

## Limits

Each event envelope, including ID, name and canonical `WIRE_EXTERNAL` payload, is limited to 64 KiB. Ordinary pending messages use up to 63 slots and 192 KiB of encoded state. The first message for the current wait can use the remaining slot and bytes up to 64 slots and 256 KiB. A full queue rejects new messages before acknowledgement. Retry later with the same ID.

This is a reference implementation. Each edit rewrites the bounded pending list and the host must drive delivery. Queue and workflow writes are separate durable transactions. The extra operations matter on a remote database. Use the [paired benchmark](../../benchmarks/engines/README.md) when comparing early delivery, and measure the actual host's queue depth, wake delay and retention costs before deployment.
