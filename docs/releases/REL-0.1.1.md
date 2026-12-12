# REL-0.1.1 · Premier 0.1.1

This release focuses on recovering work after a crash or a deployment. The [implementation review](../IMPLEMENTATION_REVIEW.md) records the tested boundaries and remaining work.

## What changes

- Large SQL mutation results are journaled in SQLite before blob upload. Restarting can recover the receipt without repeating the domain write.
- A retried step reuses its recorded provider key even if application configuration changes between attempts.
- Buffered schedules, permit notifications, compensation and confirmed model usage survive additional failure windows. Tenant registry checks can quarantine a restored cell until reconciliation.
- The compiler tracks live slot types, RPC contracts and events. Project builds stage generated files, and strict builds can compare the current lock with a previous release.
- The starter includes project configuration, a provider lookup key for missing receipts and an eviction test. The Vite plugin follows resolved dependencies.
- The live demo keeps the five workflow builds from `20466bb` available for pending runs. After the storage upgrade, a rollback must retain a runtime that understands schema 15.

## Upgrading from 0.1.0

1. Update the Premier packages together. Build the project with the matching compiler. Keep the prior compiled modules and their adapters available for executions already in flight.
2. Review [deploy compatibility](../../apps/docs/src/content/docs/docs/deploy.mdx). New type information can change a replay fingerprint. Test a workflow-level upgrade lens on a saved execution or drain the original build. A frame hash alone cannot select a runtime migration.
3. Treat a compensation receipt as `T | undefined`. Keep the original request key available for provider lookup. The compensation key identifies the undo request.
4. Back up storage before rollout. The runtime upgrades its internal schema to version 15. A legacy completed mutation missing its receipt stops for reconciliation. Avoid reapplying its SQL.
5. Drain existing IDs containing `/`, `\` or `..` on inline storage before configuring a blob store. New starts reject these IDs, empty strings and NUL characters. Finish any empty or NUL-containing IDs on the original runtime before upgrading.

## Limits to consider before rollout

Keep effectful calls in their own statements. Earlier expressions in a method call, template literal or spread can be evaluated out of order when an argument suspends. Use an explicit, unique provider key for each external operation. If a provider times out, reconcile its state before cancelling a retry. Test interrupted first turns on your host and monitor for stalled work. For dependent signed calls with asynchronous input validation, await the first response before issuing the next call. Avoid racing external writes. If a losing branch's compensation fails during recovery, the race can return the winner without reporting the failure.

## Release checks

The [v0.1.1 release](https://github.com/itz4blitz/premier/releases/tag/v0.1.1) passed [CI on Linux, macOS and Windows](https://github.com/itz4blitz/premier/actions/runs/48907418876). All nine JavaScript packages and five platform packages downloaded from npm matched the [release artifacts](https://github.com/itz4blitz/premier/actions/runs/48908077553) and the digests in their provenance. The Windows package carries native x64 and ARM64 binaries. File headers were checked for all six targets. The fresh registry install ran on Windows x64.

The generated app passed its compiler check, type check and three tests. Local doctor checks passed with remote checks skipped. A separate server with production dependencies ran the [signed refund example](../../apps/docs/src/content/docs/docs/calling-from-your-app.mdx) in workerd. The live demo finished both a simulated approval started before deployment and a new approval started afterward. These checks use a simulated provider.
