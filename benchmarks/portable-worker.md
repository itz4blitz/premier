# Portable worker measurements

All measurements here used local hardware on zeppelin, Windows x64, Node 24.22.2. Rebuild the compiler and point `PREMIER_COMPILE_BIN` at that executable. The reports record the compiler and generated module SHA-256 values. A workflow bundle hash alone cannot distinguish compiler optimizations.

## Latest results

The [full runtime](./resume-startup-matrix.json) won **21 of 40** and the [preview worker](./transition-startup-matrix.json) won **37 of 40** against local SQLite replay. Both totals are unchanged. These measurements cover the compiler and SQL changes through `0bfdae0`. The preview measurement preceded a final fix to retry policy validation, duplicate start errors and zero-delay poll fairness. Its benchmark used plain steps and event delivery. All three [profile](./resume-fused-profile.json) and matrix runs used the same compiler binary and generated module.

| Driver | Final, reused | Final, cleared | Ordinary, reused | Ordinary, cleared |
| --- | ---: | ---: | ---: | ---: |
| Full runtime | 9/10 | 5/10 | 4/10 | 3/10 |
| Preview worker | 10/10 | 10/10 | 9/10 | 8/10 |

The worker lost at one prior step with reused SQL by 0.6 µs at p95. With cleared SQL it lost by 10.9 µs at the median with one prior step and 0.2 µs with five. The latter difference is too small to interpret as a reliable ranking. Every miss still counts. On the full path with one prior step and cleared SQL, ordinary dispatch measured 460.1 µs versus 110.9 µs for replay.

The profiler now measures the actual combined dispatch. With one prior step, the warm ordinary path compiled no statements during delivery. Preparation happens when parking and must be accounted for in end-to-end comparisons. With cleared SQL, preparation cost 259.8 µs at p50, including 74.1 µs for wait admission and 48.9 µs for the post-completion idle check. Instrumented time overlaps execution. The full path still makes 14 calls, versus six for the preview. The full check covers cancellation, buffered schedules, other fibers and pending work. Removing those checks without an equivalent durable invariant would change the contract.

### Starting a new workflow

Run `node benchmarks/transition-start.ts` for a [paired startup comparison](./transition-start.json). It toggles the store's atomic-start capability in the same worker, alternates order for 20 warmup and 100 measured pairs per workload, and verifies results, intent keys, receipt data and the initial version. SQLite used one open disk file with WAL and FULL synchronization. The local provider returns immediately.

| Initial workload | Durable writes before → after | Median before → after | p95 before → after |
| --- | ---: | ---: | ---: |
| Park on an event | 2 → 1 | 0.635 → 0.332 ms | 0.844 → 0.503 ms |
| Complete one provider step | 3 → 2 | 1.047 → 0.750 ms | 1.319 → 0.959 ms |

The counts are outer committed operations. A single commit can write several rows. The built-in stores insert version one with its first checkpoint, optional deadline and first intent. Existing rows reject conditional creation. The provider still runs outside the transaction after its intent commits. PostgreSQL 17 and DynamoDB Local passed the same creation and collision checks. Only SQLite was timed for startup.

The [DBOS comparison](./engines/README.md) measures a separate warm PostgreSQL approval-to-result workload. It also describes which delivery contracts differ and what the next cross-framework tests need to establish.

## Previous revision

Revision `1123416` **fails the 40-case gate**. A win requires lower p50 and p95 in the same case.

| Driver | Final, reused | Final, cleared | Ordinary, reused | Ordinary, cleared | Overall |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Full cell](./resume-speed.json) | 9/10 | 5/10 | 4/10 | 3/10 | 21/40 |
| [Preview worker](./transition-speed.json) | 9/10 | 10/10 | 10/10 | 8/10 | 37/40 |

The full runtime previously won 22. The one lost case was a pure final calculation at one prior step with reused SQL. Its median beat replay, while p95 was 227.3 µs versus 222.1 µs. Ordinary dispatch with cleared SQL at one prior step took 464.9 µs versus 113.5 µs. The preview worker is an opt-in subset with its own storage and scheduling contract. Neither result establishes hosted performance.

The [paired revision comparison](./layer-pairs.json) alternated the same generated module on `5677673` and `1123416` in one Node process. The harness loaded the previous runtime, adapter, codec, worker and testing modules from Git. Each row used one prior step and either 256 in-memory pairs after 32 warmups or 64 reopen pairs after eight warmups. Each trial verified the result and durable receipts. Positive median savings mean a faster new build within pairs. A median of differences can differ from a difference of medians.

Both percentiles improved in seven of 12 rows. The worker's ordinary median with cleared SQL fell from 135.6 to 120.6 µs. The corresponding full cell median fell from 468.7 to 457.2 µs. Three medians regressed. The reused final calculation on the full cell went from 98.7 to 101.8 µs, the reopened ordinary cell from 3.903 to 3.973 ms and the reopened pure worker from 1.608 to 1.612 ms. Results varied enough that small wins need repetition on dedicated hardware.

## Full runtime

The full release check remains `node benchmarks/run.ts --resume-matrix --require-wins`. It checks the median and p95 against the original in-process SQLite replay script, using five warmups and 35 measured samples per case. The [previous revision](./resume-savepoints.json) won 22 of 40. The [first implementation](./resume-dispatch-initial.json) and [quieter repeat](./resume-dispatch-quiet.json) each won 20. Small differences across runs are sensitive to host load and tail variance.

After fixing the cancellation billing and recovery labels, the [final run](./resume-dispatch.json) won 22 of 40. It failed the gate. The final step won ten cases with reused SQL and five with cleared SQL. Ordinary dispatch won four with reused SQL and three with cleared SQL. With one prior step and cleared SQL, ordinary dispatch took 0.5032 ms at p50 and 0.7589 ms at p95. Replay took 0.1114 and 0.2031 ms respectively. The handoff reduced ordinary SQL calls from 17 to 14. That improvement did not increase the total number of wins compared with the previous revision.

The compiled handoff lets eligible event waits, wake accounting, recovery alarms and the first provider intent commit together. Each following commit stores the receipt and either the next intent or the terminal result. A failed nested intent can roll back independently. The callback runs outside the transaction. An interrupted provider may be called again with the same idempotency key. The provider must deduplicate that key.

Run `node benchmarks/dispatch-comparison.ts` to test that change in isolation. Each pair uses one compiled program with the static dispatch descriptor enabled or removed. The order alternates. The timer includes eviction or file reopen. A separate pass counts nonempty outer commits. Each sample checks the persisted outputs, receipts and keys. The [first sample](./dispatch-comparison.json) improved p50 and p95 in six pairs. In the [repeat](./dispatch-comparison-final.json) p95 improved in all six, while one reused-memory median rose from 0.3404 to 0.3429 ms.

| Ordinary callbacks after a wait | Write commits | Node reopen p50, ms | Node reopen p95, ms |
| --- | ---: | ---: | ---: |
| One | 4 → 2 | 3.9269 → 3.1138 | 5.1243 → 4.1073 |
| Three | 8 → 4 | 5.2794 → 3.9578 | 6.9699 → 5.0841 |

An earlier paired check loaded runtime and testing sources from `4ba01bf` and the development checkout in one process with matching compiled fixtures. It alternated 160 [in-memory pairs](./dispatch-paired-memory.json) after 25 warmups and 50 [file pairs](./dispatch-paired-file.json) after eight warmups. Ordinary one-step median fell from 3.7844 to 3.1244 ms after reopen and from 0.6882 to 0.5699 ms with cleared statements. With reused statements it rose from 0.3242 to 0.3431 ms. These summary files are exploratory. Use the descriptor comparison above to reproduce the isolation experiment.

## Preview worker

Run `node benchmarks/run.ts --transition-matrix` separately. It uses the same compiled step chain, prior step counts, replay class, trial counts, and two-percentile scoring. It creates a fresh worker over an already initialized store. Both engines keep the SQLite connection. The timer covers worker creation, registry lookup, event delivery and completion. The replay control calls its normal `coldClone()`, including schema checks. Every trial checks the persisted event, receipt count, disarmed deadline, result after rebuilding the worker, and equality with replay. This measures the preview subset. It omits full cell services, automatic alarm delivery, signing, network latency and process startup. The full runtime gate cannot use these results.

The [first worker matrix](./transition-matrix-initial.json) won 32 of 40 at both percentiles and 33 at the median. With ordinary dispatch and cleared SQL, it took 0.1554 ms at one prior step against 0.1109 ms for replay.

The [worker with compiler hints](./transition-matrix.json) won 37 of 40 at both percentiles. The compiler identifies blocks where the only work before dispatch is discarding dead slots and constructing the callback. The worker can snapshot the two containers instead of round-tripping the whole frame through the codec. A direct return reuses the canonical step result. The callback still runs after the intent commit. The remaining misses in this run all used ordinary dispatch and cleared SQL.

| Prior steps | Worker p50, µs | Replay p50, µs | Worker p95, µs | Replay p95, µs |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 137.3 | 111.0 | 202.1 | 177.3 |
| 5 | 142.2 | 123.2 | 223.8 | 188.8 |
| 10 | 143.9 | 134.1 | 196.8 | 200.7 |

One prior step with reused SQL won by just 2.3 µs at p50 for ordinary dispatch. Treat small margins as provisional.

An [independent repeat](./transition-matrix-repeat.json) won 36 cases at both percentiles and 37 at the median. The Rust workspace build produced a different compiler executable between runs. Both emitted exactly the same module bytes, SHA-256 `dc1d380001da6d18ec117e3f728aef7f49f39171a289fd1f003fbe7500f85053`.

In a separate diagnostic on this machine, 320 measured one-step samples followed 40 warmups with cleared statements. An instrumented worker spent a median 95.4 µs in SQLite, including 54.9 µs in preparation, on a 162.9 µs total. Timers add overhead and the individual medians do not sum to the median total. An uninstrumented worker in the same rotation measured 153.4 µs against 118.1 µs for replay. A scratch format that separated JSON metadata and CDE payloads took 147.7 µs at p50 and 240.1 µs at p95 versus the existing 235.0 µs p95. We kept the existing format. This local probe is outside the two reproducible matrices.

Run `node benchmarks/transition-comparison.ts` for a different question. How much does the preview worker save against the full runtime when schema initialization or file reopen is included? The [first comparison](./transition-comparison.json) rotates the full runtime, an explicit ownership takeover and a worker using conditional commits. Worker p50 and p95 beat the full runtime in six pairs. With one provider callback after the wait on a reopened file, p50 went from 3.4911 to 2.2943 ms and p95 from 5.2320 to 3.1439 ms. The provider callbacks in this experiment run locally. Account for network and provider costs separately.

The [repeat with compiler hints](./transition-comparison-final.json) again favored the worker at both percentiles in all six pairs. On a reopened file with one callback, worker p50 was 2.0329 ms versus 2.9358 ms for the full runtime. With three callbacks it was 2.9326 ms versus 3.9423 ms. Since the drivers implement different features, these figures apply only to workloads supported by both.

## What the Rust compiler contributes

Run `node benchmarks/run.ts --transition-hints`. It compiles once, then rotates five variants in each of 40 warmup groups and 320 measured groups. Every variant uses the same generated switch and a fresh worker with cleared SQLite statements. Compilation is outside the timer. Only the pure control skips ordinary dispatch. The experiment verifies two durable transitions for ordinary callbacks and one for the pure calculation, plus the saved result, receipt count and input event.

| Enabled compiler information | [First run](./transition-hints.json) p50 / p95, µs | [Repeat](./transition-hints-repeat.json) p50 / p95, µs |
| --- | ---: | ---: |
| Neither optimization | 207.0 / 302.4 | 157.6 / 264.1 |
| Static dispatch only | 194.6 / 286.3 | 150.7 / 244.8 |
| Direct return only | 188.6 / 284.9 | 144.4 / 236.3 |
| Both | 178.4 / 262.6 | 139.4 / 226.7 |
| Pure final calculation | 129.8 / 183.3 | 98.8 / 165.2 |

Both hints together reduced ordinary median by 13.8% and 11.5% in these two runs. The compiler proves which operations are safe to skip. The TypeScript driver uses those proofs to avoid work. This experiment cannot predict the effect of porting the runtime to another language.

With the updated codec and database layer the [same hint test](./transition-hints-speed.json) measured 139.1 µs without the two hints and 121.7 µs with both. That is a 12.5% reduction at p50. P95 fell from 267.3 to 222.0 µs. With only static dispatch the median was 132.4 µs and with only direct return it was 126.2 µs.

## Codec and database changes

The codec now writes ASCII strings up to 255 bytes directly and starts with more space for wider records. A local mix of real compiled frames, events and receipts took 14.58 µs per iteration versus 17.99 µs before. The codec differential test compared 10,500 cases.

Nested transactions reuse the same pair of [SQLite savepoint statements](https://www.sqlite.org/lang_savepoint.html). Tests cover nested rollback, transaction-wide rollback and invalidation after a schema operation. File-open timings varied, so the WAL and FULL synchronization settings remain unchanged.

The worker asks for fewer columns and adds the armed-deadline condition only for alarms. Both conditional updates still match the owner epoch and version. The two history tables each have one unique key, so their [SQLite inserts](https://www.sqlite.org/lang_upsert.html) can omit the conflict target. A zero change count still aborts the transaction. The SQLite-only experiment saved a paired median 6.5 µs with cleared statements and 2.5 µs with reused statements over 1,120 pairs per mode.

With these changes the [worker matrix](./transition-speed.json) won 37 of 40 at both percentiles, 38 at the median. One prior step with a pure final calculation and reused SQL lost at p95. Ordinary dispatch with cleared SQL lost at one and five prior steps. Two further full-runtime experiments, one that skipped some frame encoding and one that bypassed idle lifecycle observers, showed mixed paired timings. Neither is included.

## Persistent hosts

Run `node benchmarks/hosts.ts` and `node benchmarks/hosts.ts --ordinary`. In the [final-step](./dispatch-host-terminal.json) and [ordinary](./dispatch-host-ordinary.json) samples, the full runtime lost all eight median comparisons with the host replay script. This includes cold Node file reopen and local workerd restart at one and 500 prior steps. At 15 samples the nearest-rank p95 is the maximum. The host replay script executes the final calculation before committing the event. It does less durable work than a provider call requiring committed intent.

None of these runs measures a hosted cloud, a real payment service, request throughput or provider cost.

The latest [pure](./speed-host-terminal.json) and [ordinary](./speed-host-ordinary.json) repeats also lost all eight host medians. For example, on a reopened Node file after one prior step, ordinary dispatch took 3.3915 ms against 1.7464 ms. The closest host median was a pure final calculation after 500 steps on Node at 2.6437 ms against 2.4662 ms.

## Correctness checks

The [store contract](../packages/runtime/test/transition-conformance.ts) ran against a reopened SQLite file, PostgreSQL 17 via independent local connections and DynamoDB Local. It checks concurrent claims, conditional commits, duplicate events, interrupted receipts and recovery with the same provider key. The [workerd test](../tests/e2e/runtime/transition-workerd.test.ts) uses six fresh local runtimes over persistent Durable Object storage. The [HTTP contract](../examples/portable-client/contract.test.ts) exercises two paths using function request fixtures. The first runs the worker directly over a reopened file. The second sends signed calls to a Node cell, including requests from a local workerd isolate.

The runtime and testing gzip budgets increased from 144,000 to 145,000 bytes and 101,500 to 103,000 bytes respectively. Measured sizes were 144,990 and 102,668 bytes. The optional worker and HTTP adapter measured 12,308 and 1,003 bytes in isolation. The bundle check forbids the full runtime entrypoint from the worker and runtime imports from the HTTP bridge.
