# Where Premier can gain time

The most useful optimization so far is to **combine work that already has to become durable together**. The largest unresolved cost is rebuilding a general-purpose execution environment to run one known continuation. These are distinct problems.

## What the measurements say

| Cost | Evidence on zeppelin | Decision |
| --- | --- | --- |
| Versioned approval | [One fewer PostgreSQL request](./engines/README.md#versioned-approvals-on-postgresql) improved warm delivery p50 and p95 twice. With 16 prior steps total active p95 increased. | Keep wait retention opt-in. Compare cold delivery separately. |
| Retryable steps | [Compiler-recognized retry policies](./portable-worker.md#starting-steps-with-literal-retry-policies) reduced eight successful calls from 34 file commits to nine. | Preserve the normal retry loop, key and charge on each recovery. |
| First effect | [One, three and eight calls](./portable-worker.md#first-intent-at-creation) all got faster at p50 and p95 twice, in memory and on disk. | Keep the first intent with creation. Preserve the split API for deferred execution. |
| Cold ordinary delivery | [The full runtime](./portable-worker.md#isolated-eviction-against-replay) won 20 of 40 cases across two rounds. At one prior step with cleared SQL it took 423–438 µs at p50. | Treat full runtime resume as a separate architectural project. |
| Durable intent | [One prior step on WAL FULL](./portable-worker.md#what-the-intent-costs-on-file-reopen) added 0.36–0.38 ms to replay's median with a separate intent commit. The worker still took 0.22–0.27 ms longer. | Measure the remaining cost separately from the pre-callback commit. |
| Large live variables | [Extracting a detached capture](./portable-worker.md#comparing-the-worker-revisions) reduced median resume time by 12–14% at 64 KiB in memory. Small cleared medians rose 2.6–4.9%. | Keep large and small benchmarks separate and include file p95. |
| Parked peers | [Reusing the deadline query](./portable-worker.md#paired-host-measurements) and writing the next wake at completion improved eight of nine paired resumes twice. | Keep live deadline checks. Track the isolated reused-SQL p95 increase. |
| Checking for other work | [A durable marker](./portable-worker.md#recording-the-absence-of-secondary-work) saved 18–39 µs on cleared ordinary resumes and regressed both reused cases. | Reject the marker as a standalone schema change. |
| One compiled plan on different stores | [The preview worker](./portable-worker.md#linux-container-on-zeppelin) won all 40 in-memory medians on Linux but lost three p95s across two rounds. It won one of six file cases twice. | Keep reporting file open, process restart and active-worker latency separately. |
| SDK overhead | [Whole active workflows](./engines/README.md#start-through-completion-on-postgresql) finished sooner in 800/800 pairs against DBOS and self-hosted Workflow. | The advantage already exists at zero prior steps. Those numbers cannot establish that skipping history replay caused it. |

The benchmarks use multiple revisions and workloads. Compare each pair within its own experiment. The 40-case control measures resume time after the workflow has parked. A change to starting a workflow can save two synchronous commits without moving a single cell in that table.

## What other engines optimize

| Approach | Implication for Premier |
| --- | --- |
| [Temporal](https://docs.temporal.io/workflow-execution#workflow-cache) caches workflow state and [can hand an Activity directly to a worker](https://docs.temporal.io/develop/worker-performance#eager-task-execution). [Azure Durable Functions](https://learn.microsoft.com/en-us/azure/durable-task/durable-functions/durable-functions-perf-and-scale) documents cache behavior specific to each provider. | Include both a warm receiver and a genuinely evicted receiver. Replaying the entire history on every delivery overstates the costs of a warm competitor. |
| [DBOS](https://docs.dbos.dev/architecture) checkpoints outputs with database writes. [Restate](https://restate.dev/blog/building-a-modern-durable-execution-engine-from-first-principles) places an invocation's journal, state and deduplication together in a partition. | Make the execution ID the unit of routing and the transaction boundary for receipt, continuation and next intent. Keep large histories out of the live state. |
| [Cloudflare Workflows](https://blog.cloudflare.com/workflows-v2/) uses SQLite-backed Durable Objects and separates capacity management from individual engines. [Inngest](https://www.inngest.com/docs/durable-execution/guides-and-advanced/checkpointing) allows buffering checkpoints. | Keep local execution independent of fleet-wide scheduling. Batch independent commits only when no caller sees success before its own commit. |
| [Vercel Workflow](https://vercel.com/changelog/workflows-speculative-execution) can speculate idempotent steps. The [AWS durable SDK](https://docs.aws.amazon.com/durable-execution/patterns/best-practices/idempotency/) can start a default step while its start checkpoint is outstanding. | Benchmark retryable, deduplicated work separately. A cheaper protocol with a different crash window needs its own result. Premier's ordinary path must still commit intent first. |

## The next architectural experiment

**Compile the continuation and its storage operation together.** Begin with a single isolated root waiting for an event, followed immediately by an ordinary step and a direct return. The [first prototype](./portable-worker.md#compiled-ordinary-delivery-at-7fbc9c6) reuses the generated switch as the callback factory, avoiding a second copy of the callback. It keeps the existing storage layout. Consolidating the root and changing the storage operation remain proposals.

1. **Lowering.** Emit a versioned descriptor with the actual callback factory, resume PC, live slots and result projection. Bind it to the exact generated step function. Unsupported code, wrapped functions, exceptions, helpers and unknown versions keep the current interpreter. Keep the ordinary callback outside the transaction even when it happens to do pure arithmetic.
2. **Parking.** Keep one canonical current root with its program identity, generation, revision, deadline and live captures. Preserve separately addressable events and receipts. A compiler hint may describe how to run the next step. Only committed state can authorize running it. A second, stale copy of the root would make upgrades and cancellation ambiguous.
3. **Admission.** Check the expected revision, plan, ownership, event identity, policy, budgets and deadline. Atomically record the event, wake charge, pre-effect continuation, provider key, first intent and recovery deadline. If the guard misses, take the ordinary path before calling any provider.
4. **Dispatch.** After commit, recheck intervening cancellation. Run the real callback with the same trace, attempt, abort signal, step barrier and captured-state checks. Only elide a copy when the compiler can prove the callback cannot observe or mutate an alias. Once dispatch begins, never fall back by executing the callback again.
5. **Completion.** Commit the receipt even if cancellation or a failed checkpoint prevents completion. Remove only this execution's recovery deadline. The scheduler must retain other outstanding deadlines and find interrupted work after a restart.
6. **Portability.** Use the same guarded transition contract for SQLite, PostgreSQL and DynamoDB. Each store should implement it with its native atomic write. Measure the added cost of maintaining the deadline index, old-build routing and stored history. Keep the current full-cell layout until raw SQL readers, backup, restore, version pins and existing triggers have a compatible path.

A useful early test is whether the completely integrated one-step ordinary path reaches 100 µs at p50 with cleared SQL on the reference host. That design target is below the faster of the last two replay medians. The 40-case objective remains lower p50 and p95 in every case across independent rounds. Also compare start through park, file reopen, payload growth and unrelated concurrent work. Reject any version that loses a committed event, repeats a receipted effect, changes a provider key, undercounts work, loses a timer or makes a previous checkpoint unreadable.

## Evidence still missing

- A retryable, provider-deduplicated comparison with Workflow speculation enabled and a lost-response fault. The current PostgreSQL fixture explicitly disables retries.
- Actual Temporal and Restate servers using their native scheduling and persistence. A replay script cannot replace either.
- Matched cloud measurements of commit latency, wake delay, failover and cost. DynamoDB Local, a local Workflows emulator and two operating systems on one physical workstation cannot establish these.
