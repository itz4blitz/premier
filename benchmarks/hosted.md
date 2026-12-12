# Hosted approval and recovery drill

Run `node apps/demo/test/drill.ts 30 10 16` from a built checkout for 30 seconds at 10 scheduled workflow starts per second with up to 16 workflows in flight. The default target is a local workerd process. CI exercises a short run. The [driver](../apps/demo/test/drill.ts) exits on the first unexpected status, mismatched receipt, missing plan, repeated step or incorrect compensation order.

## What runs

1. Park a synthetic approval after two steps. Freeze the source, export the rows used by that approval and the alarm deadline, and save the image on the client. A separate Durable Object records the digest and a synthetic hold receipt. Reject an event against the frozen source and a modified image. Check the receipt, import the original into a fresh cell, reject a second import and finish the approval on its original plan with the original keys.
2. Fill a separate shared limiter with equal numbers of waiters from two tenants with weights 3 and 1. Reject overflow even when space remains for another tenant. Release and refill 400 times in 20 requests. Reconstruct the limiter on each request and require the regular tenant to stay within one grant of its expected share at every turn. This check was added for the second hosted run.
3. Schedule starts independently of response times. Half target one busy cell. The other half rotate across seven cells. Decline every third approval and check both rollback steps. Every eleventh event carries a 32 KiB approver field. The HTTP replies include database inspection and a round trip to a shared receipt store.

The backup fixture handles only one quiesced demo approval in matching schemas. It relies on the destination's own schema, code, bindings and simulated credentials. The image contains no live provider secrets. The timer covers backup, local disk I/O, negative checks, import and successful completion. It excludes the original start and any application routing changes. No writes are accepted on the source after the snapshot. For actual provider recovery use the [restore runbook](../docs/RESTORE_DRILL.md).

## Repeat in an isolated Cloudflare account

Use a fresh Worker called `premier-drill-<random hex>` with no production domains, routes, service bindings, recipients or shared storage. Bundle [drill-worker.ts](../apps/demo/test/drill-worker.ts) as an ES module. Use the demo compatibility settings and two new SQLite Durable Object classes. Bind `DEMO_CELL` to `DrillCell` and `RECEIPTS` to `Receipts` on that Worker. Set `DRILL_DIGEST` on the Worker to the lowercase SHA-256 hex digest of a fresh random 32-byte token encoded as hex. Hash the text that will be sent. Keep the token in the client's `DRILL_TOKEN` environment variable. Do not reuse any real credential.

Verify that an unauthenticated request returns 403. Set `DRILL_URL` to the exact HTTPS workers.dev origin without a trailing slash and run the same command. Redirect stdout to a JSON file. The driver rejects custom domains and redirects. Delete the disposable Worker and both namespaces after the run, including after a failure. Check that the Worker is absent. Hosting and request charges may apply.

## Reading the results

On 2026-12-12, both deployments completed every scheduled workflow with 24 available client slots. Of 6,600 workflows, 4,400 captured a simulated payment and 2,200 ran both compensations. The second deployment also awarded 300 and 100 grants to the two continuously queued tenants.

| Scheduled starts/s | Duration | Workflows | Resume p95 | Resume p99 | Total p99 | Backup through completion |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [10](hosted-10.json) | 300 s | 3,000 | 129.49 | 160.04 | 407.24 | 1,005 |
| [20](hosted-20.json) | 180 s | 3,600 | 105.02 | 134.63 | 317.46 | 843 |

At 20 starts per second, the busy cell handled 1,800 workflows with a p95 resume of 103 ms. The other seven cells each handled 257 or 258 with p95 values from 97 to 117 ms. The synthetic receipt lookup alone took 13 ms at the median in that run and 26 ms in the earlier one. Deployment placement and network conditions were uncontrolled.

All durations are milliseconds. Percentiles use nearest ranks within each group. Queue delay is the client's scheduled start to dispatch, including timer jitter and any backlog when all lanes are occupied. Park and resume measure client HTTP calls. Receipt round trip measures the synthetic provider lookup inside the resume request. Total runs from the scheduled arrival through the end of resume. These intervals overlap. Do not add their percentiles.

The sample uses one Windows client, a synthetic provider, one allocation of cells and fixed arrival rates. The two test runs used separate temporary deployments during 0.1.6 development. A difference between them cannot establish a capacity limit or an improvement. The test records neither internal Cloudflare queue time nor peak isolate heap. Per-cell timings measure interference in this workload. Weighted service applies to callers sharing one limiter key within one cell.
