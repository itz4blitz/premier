# Premier short-workflow performance research

Investigated revision `4ba01bf` on zeppelin, Windows x64, Node 24.22.2. The [production runtime matrix](./resume-savepoints.json) still passes 22 of 40 cases on both p50 and p95. No production path or gate changed. The following tests are architecture experiments with one prior step. They cannot qualify a release.

## Statement lifetime on Node 24.22.2

A zeppelin experiment called `StatementSync.close()` on cache eviction and before `exec()` invalidated the cache. Each arm ran 1,000 worker starts in a separate process after 100 warmups, alternating arm order between rounds. With an explicit cache clear and a 64 KiB input, peak extra resident memory fell from 61.82 to 14.08 MiB and from 74.41 to 43.41 MiB. However, p95 increased from 935 to 969 µs and 835 to 878 µs. With pressure from 16 rotating statements, the first round instead grew from 19.87 to 47.36 MiB. Keep the existing cache semantics. This test measured memory under churn and does not qualify as a resume win.

## Decision

Prototype a compiler-described handoff from an isolated event wait to an ordinary step. Keep the current tables for the first implementation. Compare this change alone with the compact storage experiment before committing to a migration. Use a separate path for a proven pure calculation. Preserve the current driver as the recovery and compatibility path.

The strongest reason to try this is the cost of constructing the same state several times. [Event admission](../packages/runtime/src/index.ts#L3522) decodes, injects and stores the event. [Turn entry](../packages/runtime/src/index.ts#L4975) updates wake accounting and rereads the execution and root. [Step dispatch](../packages/runtime/src/index.ts#L7051) captures the frame again and records intent. A provider with synchronous durable storage pays for each commit. A remote store would also pay for the round trips.

## What was measured

The experiment uses the existing chain, generated switch and terminal evaluator, a real checkpoint from the testing runtime, storage-local CDE, a fresh SQLite statement set, and the original replay control. The ordinary probe invokes the generated callback outside SQL, checks both frame copies for mutation, and commits twice. The pure probe invokes the compiler's terminal evaluator within one transaction. The guarded trials include an operational mode, a version predicate, plan, jurisdiction, generation, step limit, an eligibility flag, step and wake counters, a due index, and separate event and receipt writes.

This is an optimistic test. It uses a fixed valid fixture, fixed generation, simplified counters and a precomputed empty eligibility flag. It **does not** maintain this flag through mutations, handle receipt conflicts, queue alarms on a real host, run full policy, cancellation, secrets, upgrade or recovery logic, or measure the cost of parking that layout. Only the current runtime lanes exercise the complete runtime. The arithmetic callback has no external side effects. Inline storage retains the last event payload, provider key and result on the state row, dropping the separate latest event and receipt rows. That variant cannot provide existing table semantics by itself.

### Three independent process runs per experiment

Each table entry is p50 / p95 in **microseconds**. Every cycle rotated the order of the lanes. Raw wall-clock samples varied across processes on the shared workstation. Compare within each column. No sub-percent conclusion or confidence interval is implied.

**Open connection, cleared SQL** used 100 warmups and 1,000 samples per lane. The current runtime uses simulateEviction and delivery. The compact version reads its own fixture directly. Both retain an open in-memory database. The original [replay control](./run.ts#L163) constructs another engine and repeats its schema checks. The extra control reuses the engine with fresh SQL, still rereading all history.

| One previous step | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Current pure | 229.8 / 351.4 | 283.6 / 394.7 | 234.3 / 415.4 |
| Compact pure | 71.6 / 114.4 | 89.1 / 124.9 | 73.5 / 122.2 |
| Current ordinary | 571.1 / 887.3 | 713.7 / 987.3 | 582.4 / 1011.2 |
| Compact ordinary | 100.4 / 169.1 | 128.3 / 183.5 | 101.8 / 184.2 |
| Original replay | 107.7 / 189.8 | 141.8 / 215.4 | 110.3 / 208.4 |
| Replay without repeated schema checks | 95.1 / 169.7 | 120.9 / 193.9 | 97.4 / 188.3 |

The ordinary prototype has only 7–14 µs of median headroom against original replay. Its median loses to the cheaper replay control in all three runs. Treat the missing production work as a major risk.

**Reopened Node file** used 10 warmups and 100 samples per lane with the [Node file adapter](../packages/runtime/src/node-sqlite.ts#L116), WAL and FULL synchronization. Each sample starts before opening the file, includes local request creation, parsing and response construction, and ends before response consumption and closing. A second reopen verifies persisted results. The prototype stores a prior receipt and uses a simplified request path. The [host replay control](./hosts-cell.ts#L47) executes the callback and commits the event, history and result afterward. A first pilot created adapter metadata during the timed reopen only for the prototype. Those results were discarded. All recorded file lanes assert that both host tables exist before closing the parked database.

| One previous step | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Current pure | 3714.6 / 7581.7 | 3317.9 / 4066.6 | 3237.3 / 3782.7 |
| Compact pure | 2432.4 / 6589.5 | 2275.3 / 3475.1 | 2164.9 / 2504.6 |
| Current ordinary | 5861.3 / 18165.6 | 5248.1 / 7023.5 | 5015.7 / 5739.2 |
| Compact ordinary | 2970.6 / 7349.0 | 2714.0 / 3988.5 | 2638.1 / 3048.3 |
| Host replay | 2124.6 / 4732.1 | 2085.6 / 3326.4 | 1999.7 / 2321.6 |

The prototype cuts ordinary restart median by 47–49% compared with current Premier, but still needs a further 23–29% reduction to reach replay. These savings combine multiple changes and omitted runtime work. They cannot be attributed solely to reducing commits.

**Removing separate event and receipt writes** used the same file procedure with new runs. Removing them improved ordinary median by 4–5%. Even inline pure computation lost to replay on median each time. The ordinary inline p95 worsened in run 3. This rules out relying on duplicate-write removal alone.

| One previous step | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Compact pure | 2250.4 / 3502.1 | 2182.2 / 2618.9 | 2227.0 / 2746.8 |
| Inline pure | 2146.9 / 2876.7 | 2093.4 / 3249.6 | 2104.7 / 2664.0 |
| Compact ordinary | 2741.0 / 4261.8 | 2730.6 / 4089.5 | 2752.0 / 3361.4 |
| Inline ordinary | 2631.5 / 3883.2 | 2616.7 / 3534.0 | 2608.8 / 4109.1 |
| Host replay | 2023.9 / 3393.1 | 2052.2 / 2788.2 | 2041.5 / 3092.9 |

## Why these particular changes

1. **Compile dispatch separately from execution.** [Kappa §3.2](https://people.eecs.berkeley.edu/~zhangwen/papers/kappa.pdf#page=5) shows how to generate continuations with live variables. Extend [Premier lowering](../crates/premier_lower/src/lib.rs#L784) to describe the direct wait successor, label, result slot, live captures and return shape. Initially permit only a static step with no intervening statements. Require an exclusive turn before admission. Never invoke a provider in a transaction or assume arbitrary JavaScript is pure.
2. **Commit the event, READY frame, wake accounting, charge, recoverable intent and deadline together.** Persist the pre-dispatch continuation so retry regenerates the same step key. If preparing intent fails, preserve admitted READY work under an inner savepoint where supported. After the outer commit, dispatch with the stored key. If cancellation, ownership or generation changes, discard the handoff. Keep split admission, unsupported adapters, retries, compensations, hooks, branching and spilled state on the full path.
3. **Chain receipts with the next intent.** For N dependent external effects, target N+1 durable barriers under Premier's pre-effect intent contract. One before the first call, one per result including the next recoverable intent where safe, and completion with the last result. For a pure terminal step target one. This is a protocol target under these assumptions, not a universal theorem. [ExoFlow §3.3](https://www.usenix.org/system/files/osdi23-zhuang.pdf#page=8) explains the dependency boundary for irreversible effects. [Netherite §§3 and 5](https://www.vldb.org/pvldb/vol15/p1591-burckhardt.pdf) studies pipelined persistence and the risk of replaying external calls. A provider that accepts a request before the receipt commits can see another call. Deduplication must cover the recovery period.
4. **Offer transaction-local effects separately.** When application data and checkpoint share a transaction, a database change and receipt can commit together, as in [DBOS transactions](https://docs.dbos.dev/typescript/tutorials/transaction-tutorial). HTTP, payment and email calls do not share this property. [AWS step semantics](https://docs.aws.amazon.com/durable-execution/sdk-reference/operations/step/) also distinguish optional asynchronous checkpointing from ordinary step completion. Preserve Premier's current acknowledgement boundary.
5. **Minimize cold preparation without hiding it.** A two-statement local probe replaced UPDATE RETURNING * plus a root read with a plain update and projected LEFT JOIN. Cold prepare plus execute dropped from 131.4 to 104.0 µs p50 and 206.8 to 143.9 µs p95 in one 1,000-sample run. It excludes conversion, reopening and fsync. Validate missing roots, status aliases and upgrade reads before adopting it. [SQLite buffers RETURNING output](https://www.sqlite.org/lang_returning.html#processing_order). [Prepared statements belong to a database connection](https://www.sqlite.org/c3ref/db_handle.html). A cache cannot be credited to a reopened connection.

## Provider-neutral execution

Today the [client examples](../examples/portable-client/README.md) use signed RPC to reach another host. Local request fixtures verify compatibility. They do not exercise native cloud persistence. The [storage contract](../packages/runtime/src/schema.ts#L17) requires synchronous SQL. Adapting a remote store one statement at a time would put many network round trips on each wake.

Keep an embedded SQLite implementation and add an **asynchronous transition interface** above SQL. A transition reads a versioned frame, then atomically checks the owner epoch, execution version, generation and event identity and stores the next frame, receipt or intent, counters and durable wake request. Check authority at each commit. Reject stale owners and deduplicate inbound events. Store wake requests in the transaction, deliver them through a retrying dispatcher, and validate the wake token when it arrives. A periodic repair scan covers a crash between commit and publication. The alarm index and receipt history stay separately queryable. A remote conditional write does not by itself prevent a stale process calling an external provider. Require a stable provider key or downstream fencing.

First prototype a regional relational implementation with transactions and a due-work queue. [PostgreSQL SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE) can coordinate queue consumers, with version conditions on state updates. Benchmark a second implementation using [DynamoDB atomic transactions](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html). Treat both as hypotheses until measured.

| Target | Placement and wake strategy to test |
| --- | --- |
| Self-hosted | Keep a local disk, a single writer and FULL durability. Route by cell. Exercise power-loss recovery and stale-owner rejection. [SQLite WAL](https://sqlite.org/wal.html) requires the same host, so avoid shared network WAL files. |
| AWS | [Lambda scratch space](https://docs.aws.amazon.com/lambda/latest/dg/configuration-ephemeral-storage.html) is environment-local. Compare regional workers against conditional DynamoDB transactions. [EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html) has 60-second precision. Use a separate low-latency queue or active worker for shorter waits. |
| Google Cloud | [Cloud Run local storage](https://docs.cloud.google.com/run/docs/container-contract) disappears at shutdown. Test same-region transactional state and [Cloud Tasks](https://docs.cloud.google.com/tasks/docs/quotas) with a durable scheduler for deadlines beyond 30 days. |
| Azure | Follow [Azure Functions stateless guidance](https://learn.microsoft.com/en-us/azure/azure-functions/performance-reliability). Test a regional transactional host and queued wakes. Benchmark a continuously running worker separately from scale-to-zero. |
| Vercel | [Function scratch space](https://vercel.com/docs/functions/runtimes) cannot serve as the durable owner. Test regional state and [Vercel Queues](https://vercel.com/docs/queues) with duplicate-delivery checks. Include a Vercel Workflow QuickJS snapshot competitor. |
| Cloudflare | Use the same transition semantics over [Durable Object SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). Multiplex deadlines into [one at-least-once alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) and verify output gating and duplicate wakes. Do not assume Node fsync timings apply. |

No live provider ranking follows from documentation. Per provider, report commit round trips, p50/p95/p99, wake lateness, cost per completed workflow including storage operations, warm throughput, cold recovery, and a hot cell versus many cells. Hold region, payload, arrival rate, retry contract and durability constant within each pair.

## What to implement and what would disprove it

1. **Pin compiler provenance first.** Two local compiler builds emitted the same workflow bundle hash but different executable code. Only the R-drive compiler emitted `returnClears`. Its output was byte-identical to the module used here. Record compiler SHA-256, generated module SHA-256 and enabled optimizations in each benchmark. The logical bundle hash alone cannot establish which executable ran. This does not prove earlier reports used an old compiler.
2. **Build the descriptor handoff first, then test compact storage independently.** Run the same case with the full driver, handoff alone, compact state alone and both. Include the cost of parking, eligibility invalidation, version drains, migration of interrupted workflows and maximum retained bytes. Keep the existing 40-case test and SQL budgets unchanged. No deferred projection after the timer stops.
3. **Test crashes before accepting speedups.** Kill after event acceptance, durable intent, provider acceptance, receipt, checkpoint and before acknowledgement. Inject failed alarms, concurrent cancellation, stale ownership, upgrades, duplicate events and already-completed receipts. Require matching persisted rows, stable keys, no lost wake, no second call after a durable receipt, and no second effect at an idempotent test provider. Reject any design that loses these guarantees.
4. **Measure genuinely strong competitors.** Keep the existing pure replay script. Add a matched external-effect replay lane and measure the provider independently. Test warm caches and forced eviction as described in [Temporal's worker guidance](https://docs.temporal.io/best-practices/worker). Test bounded replay tails because [Vercel's QuickJS runtime](https://github.com/vercel/workflow/blob/main/skills/workflow/SKILL.md#L192) can restore snapshots. Include snapshot creation and bytes. Record randomized paired samples and uncertainty across fresh processes. The current 15-trial host p95 is the maximum under nearest-rank estimation. A tiny lead on one machine is weak evidence.
5. **Release claim.** Require reproducible wins on both percentiles in every original case, then state precisely which additional hosts, versions and workloads were measured. A 40-case local win cannot establish universal superiority.

## Rejected scheduler shortcuts at `5597ea2`

[All paired samples and exact SQL](./idle-sql-shapes.json) were collected on zeppelin, Node 24.22.2 and SQLite 3.53.4. The probe substituted only the `AFTER_TERMINAL` statement in both `get` and `prepare`. The two indexed checks for running and blocked executions stayed intact. Each candidate used a single `EXISTS` over five tables, followed by the existing exact fallback when busy. The plain query accepted any row as busy. The hybrid kept predicates on timers, generations and compensations. The exact variant kept all five sets of predicates. Both arms paid for the interception.

Each case evicted and resumed one ordinary step after one earlier step, alternating 144 pairs after 20 warmups, then reversing the starting order in a fresh process. All returned the expected value with both receipts complete and the right final alarm. The table shows p50 / p95 in microseconds with cleared SQL.

| Probe and timer state | First, current → candidate | Reverse, current → candidate |
| --- | --- | --- |
| Plain, empty | 706.1 / 948.3 → 685.7 / 865.6 | 757.4 / 962.9 → 718.7 / 1061.1 |
| Plain, already fired | 670.6 / 809.9 → 751.1 / 992.8 | 696.7 / 866.5 → 821.3 / 1022.9 |
| Hybrid, empty | 748.6 / 924.4 → 708.9 / 898.6 | 609.8 / 833.3 → 630.1 / 884.8 |
| Exact, empty | 527.2 / 809.0 → 501.5 / 804.3 | 628.6 / 850.6 → 638.9 / 1013.9 |

A single expired timer forced an extra fallback for the plain probe. Neither filtered alternative even improved the empty case twice. Keep the existing indexed statements. Timings from this instrumented probe are separate from the unchanged replay matrices.

## Reproduction notes

This historical study used a separate local archive, `target/resume-research-4ba01bf.zip`, outside the source tree. Use the [checked-in experiments](./portable-worker.md) to measure the implemented drivers from a fresh checkout.

The research archive contains the original chain, compiled module, replay class extracted from the benchmark, scripts and raw samples. Extract into a directory two levels under the repository root, such as `target/resume-study`. With the repository dependencies present and Node 24.22.2, run `node setup.ts` once in the extracted directory to link the local core and CDE packages. Then run `node guarded.ts`, `node files-fair.ts`, and `node inline-fair.ts` separately from that directory. Repeat each in three fresh processes. The first output line contains the raw microsecond vectors for each lane. The following lines report nearest-rank p50 and p95. The earlier `paired.ts` exploratory run omits additional guards and is excluded from the tables. The archive contains no compiled native binaries or database files.

Compiler SHA-256 was `fb01d1d81d8965e69c280d43934ee01b3ffdef87e5853aa023dc62083e3a289f`. Generated module SHA-256 was `bd789c1c653d29c05463c58f73750d9364219cca808481953cbf401c54e802c4`.
