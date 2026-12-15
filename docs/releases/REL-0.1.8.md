# Premier 0.1.8

This developer preview adds a persistent Node host, fixes workflow upgrades and event delivery, and reduces resume work. The runtime schema advances from 16 to 17. Read the upgrade steps before opening an existing cell.

## Run without a cloud account

The same compiled workflow can run in a single-owner Node 24+ service with a local SQLite file, in self-hosted workerd or in a Cloudflare Durable Object. Import `openNodeSqliteStorage` from `@premierdev/runtime/node-sqlite` and `startCellAlarms` from `@premierdev/runtime`. The Node host needs a persistent volume, stable cell IDs, routing, backups and process supervision. It has no distributed failover. The server-side client can call a Worker from other application hosts.

See [Where it runs](https://premier.dev/docs/where-it-runs/). Existing `DoStorageAdapter` implementations also satisfy the new `CellStorageAdapter` alias.

## Resume and scheduling

- For eligible ordinary waits the event and the ready frame now commit together. The next step runs after that commit. First attempts on eligible root steps record the running receipt and attempt count in one write before calling the provider.
- The Node adapter avoids rewriting unchanged alarm deadlines and KV values. The [cold restart harness](../../benchmarks/hosts.md) checks both drivers on persistent Node SQLite and local workerd, including a second restart to verify receipts.

- An eligible event can complete a pure final step atomically before a timeout, including workflows with a finite duration limit. An existing receipt still wins. Provider calls, pending recovery and other ineligible work use the ordinary driver.
- The runtime combines the wake count and execution read, rechecks deadlines when another turn parks during an active alarm, and retries a transient synchronous alarm write once. Invalid service deadlines now produce a diagnostic with bounded exponential backoff.
- Replacing a named timer replaces its identity and payload together. Delivery and acknowledgement check the timer generation.
- The expanded [benchmark](../../benchmarks/README.md) checks 1 through 10,000 prior steps at ten selected counts. Replay can still win on short histories. Compare both drivers and both statement-cache conditions before making latency claims.

## Compiler and deployments

- A method lookup that cannot safely span an awaited argument now produces `PREMIER_E105`. If resolving the method after the wait is correct for your application, await into a local variable first. Otherwise validate the receiver and restructure the operation before the effect.
- Generated iterator and operand slots contribute to replay compatibility. A suspended numeric loop cannot silently resume under a plan expecting strings. Unknown representations can conservatively pin a plan to source.
- The deployment lock covers statically resolved Worker imports, package inputs and a bundled Worker digest. Review the final deployment artifact independently when platform tooling applies additional transforms.

## Upgrade safely

1. Back up cell data and keep the matching old plans, host code and provider adapters. Test recovery before migrating. Once schema 17 is applied, older runtimes reject the newer watermark. Roll back with a compatible runtime or a reconciled pre-upgrade backup.
2. If a custom workerd host omitted native KV, application values previously shared `_premier_meta` with runtime state. Before accepting traffic, identify application-owned keys from your own inventory. After the schema upgrade, copy only those reviewed JSON rows to `_premier_app_kv` in a transaction and verify reads. Do not copy the entire metadata table. Native KV users have no data to move.
3. Upgrade servers before typed clients. Typed event and cancellation requests now include the expected workflow name. Old servers ignore that field. For an in-flight retry, use the original payload and key or reconcile the existing receipt. Changing the request fingerprint can produce an idempotency conflict.
4. Reissue outstanding channel tickets. New tickets preserve principal kind, tenant and jurisdiction. Configure `channels.requiredAuthFields` when those claims are mandatory. Channel reconnects resume from consumed messages and stream callbacks are scoped to the active socket.
5. Recompile, review the lock candidate, and retain older plans for all pinned executions and deferred work. A source-only edit can change the plan for an opaque generated value. The upgrade fixture covers published releases 0.1.0 through 0.1.7.

The starter explicitly limits execution and selects workflow secrets. Existing applications keep their configured limits. The router import used in the uploads guide is now exported. Release verification retries stale registry metadata without republishing packages.
