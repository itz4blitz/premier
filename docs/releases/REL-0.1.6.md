# Premier 0.1.6

[GH-12](https://github.com/itz4blitz/premier/issues/12) covers admission to shared queues, alarm scheduling, recovery and JavaScript iteration. Storage remains at schema 16.

## Sharing a limiter

When several tenants share one limiter key in a cell, set a smaller per-tenant waiting limit so a single backlog cannot fill the queue.

```ts
const permit = runtime.limiters.acquirePermit({
  key: "shared-exports",
  tenantId, // from the authenticated request
  maxConcurrent: 4,
  leaseTtl: "1m",
  queue: { maxDepth: 64, maxDepthPerTenant: 16, waitTimeout: "30s" },
});
```

Both limits return `queue_full`. Active leases do not count as waiters. Apply the same policy to every caller. The optional cap leaves existing behavior unchanged when omitted. Multiple tenants can still fill the shared queue together. Weight influences the order of queued grants. It does not preempt an active lease or coordinate capacity across cells.

The [fairness tests](../../tests/e2e/runtime/tenant-fairness.test.ts) check weighted service through cold starts, expired waiters, rollback of a rate-limit batch, and alarms with many due fibers from a single execution. A failing turn can enter rollback immediately. Repeated failures in the retry bookkeeping yield to other executions.

## Restore safety

The registry now rejects a new restore ID with an epoch at or below a previous reservation for that cell. Retry an uncertain request with its original ID and inputs. Before a distinct restore, check the registry and the current cell epoch. Activation checks the registry again after flushing alarms. See the [operator drill](../RESTORE_DRILL.md) and [hosted fixture](../../benchmarks/hosted.md) for what each test verifies.

## Compiler changes

Nested array bindings and synchronous defaults consume values in binding order. Simple synchronous `for…of` loops now use native iterator closing on break, return or throw. A default containing a wait reads only the requested prefix of a non-array iterator unless a rest binding needs the tail.

A live iterator cannot be serialized. In patterns that suspend, iteration or closing can still occur before the wait. Loops with suspension, closures, labels, nested control flow or `var` can still materialize the iterable before the body runs. Use plain arrays there. See the [differential cases](../../tests/e2e/compiler/await-positions.test.ts).

## Upgrade

Update the compiler, runtime and testing packages together. Recompile, review the deployment lock and retain the old workflow plans until parked executions finish. The [upgrade test](../../scripts/verify-upgrade.ts) exercises 0.1.0 through 0.1.5 with signed workerd requests and SQLite resumes. Custom storage adapters must return rows for both `UPDATE … RETURNING` and `DELETE … RETURNING`.
