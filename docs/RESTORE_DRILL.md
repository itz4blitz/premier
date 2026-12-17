# Rehearse a cell restore

Use a disposable tenant with synthetic data and a recording provider. Keep the registry, provider receipts and audit export outside the database being restored. The host supplies the backup service and provider status adapter. Premier cannot infer a completed rewind from a cell acknowledgement.

## Repeat on local SQLite

From a checkout with dependencies and the native compiler built, run

```sh
node --test tests/e2e/runtime/restore-snapshot.test.ts packages/runtime/test/dr-recovery.test.ts tests/e2e/cloudflare/registry-workerd.test.ts
```

The [disk drill](../tests/e2e/runtime/restore-snapshot.test.ts) restores a SQLite backup while retaining a separate registry database. It loses the arm reply, boots before the rewind, reconciles a previously delivered invoice and forces the final registry write to fail after activation. Reopening the cell must recover one durable resume receipt with one invoice delivery. Other cases cover stale callbacks and a competing restore during alarm delivery. The workerd test exercises a separate registry on reconstruction. These fixtures use local storage and simulated provider receipts.

The [hosted approval drill](../benchmarks/hosted.md) separately proves a narrow logical copy between two real SQLite Durable Objects. It does not invoke provider point-in-time recovery or restore arbitrary application data.

## Repeat on the target host

1. Isolate a scratch cell from real recipients. Verify that the independent registry, keys, retained workflow bundles and blob versions can be read. Record the initial boot epoch, request counts and a provider bookmark for a waiting workflow with a pending outbox item. Keep a separate fallback backup. Stop if any test resource shares a rewind boundary with production.
2. Send the item once to the recording provider after taking the bookmark. Store its idempotency key and receipt externally. Pause admission and drain writers. Start the recovery timer and record the most recent durable event included in the backup.
3. Call `RestoreCoordinator.arm` with the exact bookmark, target time and current pre-restore boot epoch. Simulate losing the reply. Retry the same ID with identical inputs and confirm one provider operation. A distinct ID must advance the prior epoch reservation. If the provider reports an unknown state, keep traffic stopped until its independent evidence resolves the uncertainty.
4. Rewind only the scratch cell. Verify the provider receipt and the restored data marker. Run `recover` without requesting resume. Confirm `RESTORED_PAUSED`, a higher boot epoch, blocked alarms and dispatch, and rejection of a callback carrying the old token. Test missing bundle and registry failures. Each must leave the cell paused.
5. Match quarantined requests to provider receipts by idempotency key. Leave ambiguous items on hold. Reconcile unfinished steps and model reservations against their own records. Request resume only after checking bundle availability, rekeying any older local ciphertext and configuring an idempotent version-presence snapshot sink.
6. Retry recovery after a lost snapshot reply and again after activation. Check the durable resume receipt, alarm progress, exactly one invoice delivery and a completed waiting workflow. Export `restoreAudit()` before another rewind. Record the elapsed time to verified service and the difference between the last durable pre-failure event and the last recovered event. Compare both with the deployment's recovery objectives.

Keep the scratch cell isolated on any mismatch. Preserve both backups, provider receipts and registry history for reconciliation. Never rewind the registry to clear a failed recovery. Retire scratch resources after verifying the evidence.

## PostgreSQL (`createWorker`) PITR and restore drill

For workflows running on `createWorker` + `postgresStore` ([ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)), everything Premier stores lives in the configured PostgreSQL schema (`premier` by default). Unlike Cell PITR backed by an independent `TenantKeyRegistry`, `createWorker` does **not** enter a `RESTORED_PAUSED` quarantine on rewind: once workers connect to a restored database, due executions continue from the restored checkpoint and re-invoke any steps that ran after the restore point using their original step `idempotencyKey`.

Always rehearse this drill against a **scratch PostgreSQL database or database branch** with synthetic data and a recording provider before touching production. Never point a restore drill at a live provider or share a rewind boundary with production.

1. **Seed a pre-rewind baseline and post-rewind provider receipt.** On the scratch database, start a multi-step workflow with a side-effecting step (forwarding `idempotencyKey` to the recording provider) followed by a wait or second step. Record a PostgreSQL PITR target timestamp/LSN *before* the side-effecting step commits, let the step execute and record the external provider receipt outside PostgreSQL, then capture the current `<schema>.cells` state and an independent fallback backup.
2. **Fence and stop all active workers before restoring.** Stop every process calling `worker.run()` (graceful `worker.stop()` / scale worker replicas to `0`) and drain or terminate active PostgreSQL pool sessions (`pg_stat_activity`) for the worker role. Confirm zero active writers before rewinding so stale leases cannot commit, renew, or emit external calls during cutover.
3. **Rewind PostgreSQL to the target point in time.** Restore the scratch branch/instance to the recorded PITR timestamp while leaving the external recording provider untouched (so the provider still holds the post-rewind receipt). Verify the restored database still runs at `read committed` isolation (`SHOW default_transaction_isolation`) and contains the expected pre-step checkpoint in `<schema>.cells`.
4. **Clear or expire in-flight leases before restarting workers.** A backup taken mid-turn can contain rows with a non-null `owner` and `lease_until` in `<schema>.cells`. After confirming every pre-restore worker process is stopped, either wait until all restored `lease_until` timestamps pass on the database clock or explicitly clear stale leases and advance `epoch` so no stale owner can ever commit:
   ```sql
   UPDATE premier.cells
   SET epoch = epoch + 1, owner = NULL, lease_until = NULL
   WHERE lease_until IS NOT NULL;
   ```
   (Substitute your configured schema name for `premier`.)
5. **Start workers with all retained builds and verify idempotent reconciliation.** Boot workers against the restored scratch database with every build referenced by restored runs registered in `workflows` / `retainedWorkflows` (watch `onError` for `PREMIER_E_BUILD_MISSING`). Confirm:
   - the resumed execution re-calls the post-rewind step with the **same** `idempotencyKey`,
   - the recording provider returns the existing receipt rather than double-charging (exactly one external charge recorded),
   - `worker.list()` and `worker.inspect(id)` show the expected terminal status, step receipts, and compensations, and any failed rollback is reconciled via `worker.retryCompensations(id)`.
6. **Record evidence and tear down scratch resources.** Log elapsed recovery time (RTO), the gap between the last pre-failure durable step and the restored checkpoint (RPO), and any provider calls that lacked idempotency lookup keys. Keep the scratch database isolated on any discrepancy; destroy scratch instances only after verification passes.
