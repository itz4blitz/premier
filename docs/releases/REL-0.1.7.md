# Premier 0.1.7

This developer preview fixes three correctness bugs. Storage stays at schema 16.

## Event delivery

An event arriving during the last part of a turn or immediately after `await runtime.driveTurn(id)` could leave a workflow ready with no alarm. The runtime now finishes queue cleanup before returning and schedules work that arrived while the execution was busy. For cells already idle on an earlier release, call `runtime.syncAlarm()` on the active cell after upgrading to pick up ready work. Do not resend accepted events.

## Computed object keys

In `{ [key]: await ctx.step(...) }`, JavaScript converts the key before evaluating the value. Earlier builds could run the step first, even if conversion threw. Recompile affected workflows. If your application accepted unvalidated object keys, reconcile past calls against provider receipts before retrying them.

## Restore and retained versions

Restore now checks the same references as version pruning, including dead-letter outbox entries pinned after their parent execution expires. Keep the referenced bundles available. If verification fails, restore the missing artifacts and retry while the cell is paused. Continue to verify active schedule targets and reconcile external effects independently.

## Upgrade

Update Premier packages together, rebuild and check the deployment lock. Computed keys that span a suspension can change the checkpoint layout. Keep previous plans and providers available until their executions and deferred work finish. The upgrade suite covers 0.1.0 through 0.1.6.

The [tenant routing example](https://premier.dev/docs/production-operations/) now binds signing keys to permitted cells. If you copied an earlier example, update the application policy too. Installing the runtime alone cannot change your authorization rules.
