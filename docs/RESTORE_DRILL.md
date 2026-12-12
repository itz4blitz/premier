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
