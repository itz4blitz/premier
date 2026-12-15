# Portable worker measurements

Unless labeled otherwise, measurements here used local hardware on zeppelin, Windows x64, Node 24.22.2. Rebuild the compiler and point `PREMIER_COMPILE_BIN` at that executable. The replay matrices record the compiler and generated module SHA-256 values. A workflow bundle hash alone cannot distinguish compiler optimizations.

## Pure ordinary tails, trusted CDE records and compact SQLite state

Measured on `zeppelin` (Windows x64, Node 24.20.0, SQLite 3.53.4) on the working tree after `b6c4bcd`. Key changes across compiler, runtime, CDE and storage:

- `pureTailCapturesV1` in `crates/premier_lower` plus synchronous `(tailFlags & 3) === 3` `#tailDispatch` execution in `PremierCellRuntime` (returning a hydrated `.result` via `decodeSafe(resultBlob)`) and positional `SqliteStatements` calls.
- Compiler-verified unflagged CDE `trusted` fast path in `packages/runtime/src/transition-record.ts`, `TextDecoder.decode` at 32+ UTF-8 bytes and direct `charCodeAt` in `packages/cde/src/index.ts`.
- Lazy `AbortSignal` getter and monomorphic 10-field `TransitionCommit` writes in `packages/runtime/src/transition-driver.ts`, eliminating 400k eager `AbortController` finalizers across 10k-step trials that previously spiked trailing 1-step latencies.
- Compact `WITHOUT ROWID` tables for `_premier_transition_state` and `_premier_transition_events` in `packages/runtime/src/transition.ts` while retaining `rowid` on `_premier_transition_steps` for deterministic `ORDER BY rowid` history inspection.

| Path on zeppelin | First | Repeat | p50 twice | p95 twice | Both twice |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full cell | [24/40](./resume-tail-1.json) | [26/40](./resume-tail-2.json) | 26/40 | 24/40 | **23/40** |
| Portable worker (open SQLite) | [40/40](./transition-tail-1.json) | [40/40](./transition-tail-2.json) | 40/40 | 40/40 | **40/40** |
| Worker reopening WAL FULL | [2/6](./reopen-tail-1.json) | [1/6](./reopen-tail-2.json) | 2/6 | 1/6 | **1/6** |

On open SQLite stores, the portable worker won all 40 cases at both percentiles in both rounds (`repeat-resume.ts --require-wins` exits `0`), including one-step ordinary wakes:
- `ordinary / reused / 1`: `0.1379 / 0.1726 ms` vs `0.1962 / 0.2326 ms` (Round 1), `0.1499 / 0.1909 ms` vs `0.2108 / 0.2303 ms` (Round 2).
- `ordinary / cleared / 1`: `0.1601 / 0.2026 ms` vs `0.1910 / 0.2237 ms` (Round 1), `0.1133 / 0.2116 ms` vs `0.1223 / 0.2612 ms` (Round 2).

For full cells (`PremierCellRuntime`), shortest histories winning both percentiles in both rounds were `5` (`terminal/reused`), `100` (`terminal/cleared`), `100` (`ordinary/reused`), and `250` (`ordinary/cleared`). Short cleared-SQLite histories pay C-level `sqlite3_prepare_v2` compilation across the 25-table/34-index schema (`ordinary/cleared/1`: `0.8019 / 1.2645 ms` vs `0.2538 / 0.6890 ms` and `0.7041 / 1.0841 ms` vs `0.2024 / 0.3348 ms`).

On WAL FULL file reopen (`reopen-tail-{1,2}.json`), `terminal/500` won both rounds (`2.492 / 3.767 ms` vs `3.386 / 4.626 ms` and `3.344 / 5.438 ms` vs `4.736 / 6.906 ms`) and `ordinary/500` won Round 1 (`3.050 / 4.663 ms` vs `3.328 / 5.120 ms`) plus Round 2 p50 (`3.833 ms` vs `4.977 ms`, missing p95 at `8.345 ms` vs `6.340 ms`). The `intent-cost.ts` WAL FULL breakdown at 1 step explains the fixed cost: one-commit `replay` took `2.219 / 5.524 ms` (5 SQL, 1 commit), two-commit `intent` replay took `2.679 / 7.033 ms` (6 SQL, 2 commits), and `worker` took `3.320 / 7.479 ms` (7 SQL, 2 commits); at 500 steps `worker` median dropped to `2.806 ms` vs `replay` `3.432 ms` and `intent` `3.862 ms`.

For concurrent wakes on a transactional cell (`cell-batch.ts`), opt-in `dispatchWaitingBatch` reduced WAL FULL write commits and wake latency across batches (`n=4` and `n=16`):
- `WAL FULL terminal 4`: `4 -> 1` commits, p50 `6.552 -> 1.041 ms`, p95 `12.754 -> 3.308 ms` (`30/32` pairs won).
- `WAL FULL terminal 16`: `16 -> 1` commits, p50 `9.887 -> 1.661 ms`, p95 `12.492 -> 2.264 ms` (`32/32` pairs won).
- `WAL FULL ordinary 4`: `8 -> 5` commits, p50 `5.500 -> 4.302 ms`, p95 `8.478 -> 5.386 ms` (`31/32` pairs won).
- `WAL FULL ordinary 16`: `32 -> 17` commits, p50 `22.691 -> 14.438 ms`, p95 `27.359 -> 31.817 ms` (`29/32` pairs won).
In-memory ordinary batches remained slower than individual wakes (`0.569 -> 1.014 ms` at `4`, `2.020 -> 3.090 ms` at `16`), so batching remains opt-in.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-tail-1.json benchmarks/transition-tail-2.json
node benchmarks/repeat-resume.ts benchmarks/resume-tail-1.json benchmarks/resume-tail-2.json
node benchmarks/repeat-resume.ts benchmarks/reopen-tail-1.json benchmarks/reopen-tail-2.json
```

## Recovery with wrapped workflows

At `9743e14` the portable worker verifies the exact compiled function before shallow copying a static frame or running a pure evaluator. A wrapper can edit a nested field before returning a step. The previous copy shared that field with the checkpoint, so a crash after intent could apply the edit again. Both event and previous-step reproductions returned 42 instead of 41. [Regression tests](../tests/e2e/runtime/portable-first-capture.test.ts) verify the original pre-reducer state survives with and without the new metadata. Older builds use the general path and can require a separate intent even for a pure step. Recompile to restore eligibility.

The file benchmark's untimed diagnostic used to replace the switch to observe every callback. That invalidated the new proof. The diagnostic now observes the pure evaluator on a terminal resume and requires exactly one invocation there. Callback counts, persisted rows, replay, timed code and timing boundaries are unchanged.

| Worker on zeppelin | First | Repeat | p50 twice | p95 twice | Both twice |
| --- | ---: | ---: | ---: | ---: | ---: |
| Open SQLite | [36/40](./transition-proof-1.json) | [36/40](./transition-proof-2.json) | 39/40 | 34/40 | **34/40** |
| WAL FULL reopen | [1/6](./reopen-proof-1.json) | [2/6](./reopen-proof-2.json) | 2/6 | 1/6 | **1/6** |

With cleared SQL after one previous step, ordinary delivery took 123.7 / 210.4 µs p50 / p95 versus replay's 117.9 / 196.8 µs, then 113.3 / 143.4 µs versus 108.9 / 135.2 µs. Five additional cases missed on p95 alone. These were pure reused at 1 and 10, ordinary reused at 1 and ordinary cleared at 5 and 10. The previous 38/40 and this 34/40 are separate control runs. They do not isolate the effect of the identity check.

On WAL FULL, only the pure step after 500 won both percentiles twice. Ordinary one-step reopen p50 was 2.34 and 2.61 ms against 1.74 and 1.88 ms. Each p95 is the slowest of 15 trials. The [full-cell results below](#cold-controls-after-the-initial-input-change) predate the worker-only recovery change. The [interactive report](./resume-report.html) includes both full-cell rounds and both newer worker rounds. Open the HTML locally and select a cell to inspect its four comparisons.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-proof-1.json benchmarks/transition-proof-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-proof-1.json benchmarks/reopen-proof-2.json
```

## Cold controls after the initial input change

Both rounds ran on zeppelin with the compiled fixture and native executable hashes in the reports. The tested code was `546046c`, before the portable worker started verifying the identity of every static reducer. Both groups used the original history lengths. A case passes only when both percentiles beat the replay script every time.

| Path | First | Repeat | p50 twice | p95 twice | Both twice |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full cell | [23/40](./resume-entry-1.json) | [21/40](./resume-entry-2.json) | 22/40 | 23/40 | **21/40** |
| Portable worker | [38/40](./transition-entry-1.json) | [39/40](./transition-entry-2.json) | 39/40 | 38/40 | **38/40** |
| Worker reopening WAL FULL | [1/6](./reopen-entry-1.json) | [2/6](./reopen-entry-2.json) | 2/6 | 1/6 | **1/6** |

For full cells the shortest history that passed at every larger measured count was 10 for pure final steps with reused statements, 100 for pure steps with cleared SQL, 100 for ordinary steps with reused SQL, and 500 for ordinary steps with cleared SQL. After one previous step the last case took 0.679 and 0.432 ms at p50 against 0.194 and 0.116 ms for replay.

The portable worker missed ordinary delivery at five prior steps with reused statements (first p95) and one with cleared statements (both medians and first p95). On file reopen, only the pure step at 500 passed twice. At one prior step the ordinary path took 2.930 and 2.633 ms at p50 against 1.957 and 2.008 ms for replay. All strict checks failed.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-entry-1.json benchmarks/resume-entry-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-entry-1.json benchmarks/transition-entry-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-entry-1.json benchmarks/reopen-entry-2.json
```

## Starting with a large input

The compiler identifies entries that create the first step without editing user input. The portable worker can copy the frame header and slot map, then take the independent mutation snapshot from the checkpoint writer. This avoids encoding and decoding the whole frame before the provider intent. The input is still detached from the caller. The provider still runs after the first commit and the receipt and result become durable together in the second.

The [paired test](./worker-first.ts) starts an initialized worker with an amount and optional binary input. It compares the same compiled workflow with and without the entry hint. Each local callback succeeds on its first attempt. The timer spans start through completion, including the two writes and excluding open and verification. Both arms share an open connection and alternate order. File trials use WAL FULL and verify all results and receipts after reopening. There are 192 pairs after 24 warmups per memory case, 64 after eight warmups per file case, in each of two fresh processes.

The [first](./worker-first-capture-1.json) and [reverse](./worker-first-capture-2.json) runs at `a5b9b73` improved both percentiles twice for both binary sizes on both stores. Always using the general checkpoint encoder cost the small memory case 1.1 and 4.9 µs at p50. It won 119/384 of those pairs.

The [revised forward](./worker-first-small-1.json) and [reverse](./worker-first-small-2.json) runs used the source hash of `546046c`, recorded before committing that change on top of `a5b9b73`. Small slot trees can use the existing record encoder. The two sets of reports compare each candidate to its own control.

| Input and store | First p50 / p95, ms | Reverse p50 / p95, ms | Faster pairs |
| --- | --- | --- | ---: |
| Amount only, memory | 0.0543 / 0.1044 → 0.0519 / 0.0922 | 0.0765 / 0.2138 → 0.0731 / 0.1525 | 272/384 |
| 64 KiB, memory | 0.6888 / 1.1956 → 0.4637 / 0.8526 | 0.7248 / 1.5820 → 0.4780 / 0.8385 | 368/384 |
| 256 KiB, memory | 1.8456 / 3.6904 → 1.2315 / 5.1853 | 1.8865 / 5.9139 → 1.3363 / 2.4733 | 346/384 |
| Amount only, file | 0.7087 / 1.0088 → 0.7249 / 1.7883 | 0.7065 / 0.9883 → 0.8217 / 1.4567 | 53/128 |
| 64 KiB, file | 1.5472 / 3.3475 → 1.2745 / 2.4976 | 1.6517 / 3.8147 → 1.3802 / 2.3888 | 109/128 |
| 256 KiB, file | 3.0296 / 7.6019 → 2.4962 / 4.2500 | 3.3248 / 7.4620 → 2.6210 / 7.0530 | 101/128 |

Four of six cases improved at both percentiles in both rounds. The amount-only file case regressed twice, and 256 KiB in memory lost its first p95. The large inputs model local processing, with no actual upload. [Recovery tests](../tests/e2e/runtime/portable-first-capture.test.ts) cover interrupted admission, mutation, caller isolation, a retry, shared references, old descriptors, wrapping and checkpoint limits.

```sh
node benchmarks/worker-first.ts > target/forward.json
node benchmarks/worker-first.ts --reverse > target/reverse.json
node benchmarks/check-worker-first.ts target/forward.json target/reverse.json
```

## Starting steps with literal retry policies

At `25e2aa9` the Rust compiler can reserve a step at creation, after a wait or with a preceding receipt when the callback and retry policy are both inline literals. The ordinary driver still executes the callback and handles failures. Custom keys, compensation, dynamic options, methods, getters, spreads and computed keys do not take this shortcut. [Compiler checks](../crates/premier_lower/src/terminal.rs) limit the proof to a function plus positive integer attempts or nonnegative integer backoff, both in the JavaScript safe integer range.

The [first](./retry-start-1.json) and [reverse](./retry-start-2.json) rounds compare the same compiled workflow with and without `firstStep` and `dispatchSteps`. Both arms use `startAndDrive` on a fresh initialized cell. Each local callback succeeds on its first attempt with `retry: { maxAttempts: 3, backoffMs: 20 }`. No provider network time, backoff, file setup or reopen is timed. Each round alternates 160 measured pairs in memory after 16 warmups and 64 pairs on separate WAL FULL files after eight warmups.

| Store and steps | Write commits | First p50 / p95, ms | Reverse p50 / p95, ms | Faster pairs |
| --- | ---: | --- | --- | ---: |
| Memory, 1 | 6 → 2 | 0.559 / 0.754 → 0.498 / 0.640 | 0.697 / 0.919 → 0.617 / 0.773 | 262/320 |
| Memory, 3 | 14 → 4 | 1.048 / 1.269 → 0.923 / 1.115 | 0.946 / 1.161 → 0.796 / 1.028 | 266/320 |
| Memory, 8 | 34 → 9 | 1.280 / 2.081 → 1.097 / 1.669 | 1.664 / 2.615 → 1.433 / 1.910 | 275/320 |
| File, 1 | 6 → 2 | 2.886 / 8.783 → 1.492 / 3.780 | 3.311 / 5.862 → 1.783 / 2.953 | 128/128 |
| File, 3 | 14 → 4 | 6.296 / 8.227 → 2.983 / 4.481 | 6.579 / 16.657 → 3.199 / 9.028 | 127/128 |
| File, 8 | 34 → 9 | 15.769 / 20.095 → 5.857 / 8.198 | 14.809 / 16.761 → 5.967 / 6.728 | 128/128 |

All six cases improved at both percentiles in both rounds. The file arm won **383/384 pairs**. The control charged each retryable step separately from its intent and wrote the receipt separately from the checkpoint. An initial diagnostic expected fewer writes and stopped on the first count mismatch. A separate trace identified the extra commits. The harness now asserts four writes per step plus two up front in the control and one per step plus one up front with hints.

In a separate diagnostic pair the harness counts write commits, including autocommitted changes. Every trial checks billing, wake counts, the result, step keys, attempts, receipts and the final alarm, including a second open for file storage. [Recovery tests](../tests/e2e/runtime/retry-claims.test.ts) cover loss after intent, loss before receipt, a timed retry after eviction and exhausted attempts at all three dispatch sites. An ambiguous external effect may still repeat with the original provider key. Providers must deduplicate it.

```sh
node benchmarks/start-comparison.ts --retry > target/first.json
node benchmarks/start-comparison.ts --retry --reverse > target/reverse.json
node benchmarks/check-start-comparison.ts target/first.json target/reverse.json
```

## Versioned events and cold controls at `2ced4da`

The optional [versioned event API](../packages/runtime/src/transition-waits.ts) identifies an individual wait by execution and version. A compatible compiler and a worker holding a private copy of that wait can replace one read with a conditional write. In [paired PostgreSQL delivery](./engines/README.md#versioned-approvals-on-postgresql), the option improved both delivery percentiles in all four cases twice. The no-delay, sixteen-step comparison lost p95 for total active time.

The cold controls below still create a new worker with no cache. Neither uses `deliverEventAt`. Results apply to the ordinary transition API on Windows x64 with Node 24.22.2, SQLite 3.53.4 and the compiler recorded in the reports.

| Cold resume | First round | Second round | Lower p50 twice | Lower p50 and p95 twice |
| --- | ---: | ---: | ---: | ---: |
| Open SQLite | [38/40](./transition-wait-1.json) | [39/40](./transition-wait-2.json) | 39/40 | **38/40** |
| Reopen WAL FULL | [2/6](./reopen-wait-1.json) | [2/6](./reopen-wait-2.json) | 2/6 | **1/6** |

Both open-store misses were ordinary delivery after one earlier step. The reused p95 lost in the first round. With cleared statements Premier took 117.5 / 130.7 µs at p50 / p95 versus replay's 113.6 / 122.0 µs. In the second round it took 114.4 / 133.8 µs versus 110.7 / 136.5 µs. The previous [open-store result](#unchanged-replay-controls) was 39/40.

On file reopen only the pure final step after 500 prior steps won both percentiles twice. Ordinary delivery after one earlier step took 2.96 and 2.72 ms at p50 versus 2.33 and 1.90 ms for replay. Each file case uses 15 measured trials, so p95 is the slowest sample. Both strict commands exit nonzero.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-wait-1.json benchmarks/transition-wait-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-wait-1.json benchmarks/reopen-wait-2.json
```

## Scheduling beside another workflow at `f7edb27`

The full runtime now finds the first eligible waiting fiber on startup, on park and at completion. It writes that deadline or clears the recovery alarm in the transaction that completes the root on transactional hosts. A live turn, retry, timer, lease, buffered schedule, retention cleanup or other source of work can still require the general scheduler. Only the choice of SQL statement carries over between calls. Each decision reads live rows.

[Two local file commits](../tests/e2e/runtime/idle-siblings.test.ts) cover an ordinary approval with one prior wait. Previously a parked sibling forced a third write commit to reconcile the alarm. Interrupting either alarm deletion or replacement leaves the receipt available on reopen. A [local workerd test](../tests/e2e/runtime/idle-workerd.test.ts) exercises the separate post-commit alarm path with a sleeping peer.

### Paired host measurements

The [forward](./idle-pairs-1.json) and [reverse](./idle-pairs-2.json) runs compare only `packages/runtime/src/index.ts` against `0c28491` with the same compiled workflow and storage adapter. Each measurement uses one earlier step and an ordinary final step. Park includes creating and running the target through its wait. Resume includes a new runtime, registration, alarm reconciliation and event delivery through completion. File resume starts before reopening WAL FULL storage. Each pair verifies the event, provider keys, receipts, counters, peer state and alarm, including another reopen on disk. The peer starts outside the timer.

Each cell has 128 measured pairs after 16 warmups in memory or 48 after eight warmups on separate files. Order alternates within each round. Active time adds the two intervals within each trial before computing percentiles.

| Resume, ms | First p50 | First p95 | Reverse p50 | Reverse p95 |
| --- | ---: | ---: | ---: | ---: |
| reused, none | 0.2669 → 0.261 | 0.3302 → 0.3759 | 0.3525 → 0.3418 | 0.5038 → 0.5168 |
| reused, untimed | 0.3399 → 0.2288 | 0.508 → 0.3405 | 0.4729 → 0.3278 | 0.6657 → 0.5595 |
| reused, timed | 0.3743 → 0.2179 | 0.426 → 0.2625 | 0.4966 → 0.2856 | 0.6521 → 0.3793 |
| cleared, none | 0.53 → 0.5031 | 0.8541 → 0.7283 | 0.7226 → 0.6813 | 0.8693 → 0.851 |
| cleared, untimed | 0.7456 → 0.4899 | 1.0535 → 0.6281 | 1.0028 → 0.6638 | 1.2105 → 0.8213 |
| cleared, timed | 0.865 → 0.5052 | 1.1626 → 0.7079 | 1.0788 → 0.652 | 1.3213 → 0.908 |
| reopen, none | 3.6451 → 3.4392 | 4.9618 → 4.5296 | 3.815 → 3.719 | 4.5231 → 4.2829 |
| reopen, untimed | 4.4342 → 3.8223 | 5.0269 → 4.6234 | 4.2454 → 3.6718 | 4.7549 → 4.2161 |
| reopen, timed | 4.8932 → 3.7789 | 6.4179 → 4.8477 | 4.5573 → 3.7557 | 5.4846 → 4.8223 |

**Active time improved in all nine cases** at both percentiles in both rounds. Resume alone improved in eight. The isolated reused-SQL p95 rose in both rounds. Time to park improved in seven. On file with an untimed peer the parking median rose from 3.155 to 3.165 ms and 3.008 to 3.041 ms. Without a peer the file parking p95 rose in the first round. The strict checker therefore exits nonzero.

```sh
node benchmarks/idle-pairs.ts > target/first.json
node benchmarks/idle-pairs.ts --reverse > target/reverse.json
node benchmarks/check-idle-pairs.ts --require-wins target/first.json target/reverse.json
```

### Isolated eviction against replay

The unchanged [first](./resume-idle-1.json) and [second](./resume-idle-2.json) full-runtime matrices at the same revision won **22/40** and **21/40** cases. **20/40** won both percentiles twice, down from [23/40](#full-runtime-against-replay). The median won 23/40 twice. At one prior step using ordinary delivery with cleared statements, Premier took 438 and 423 µs at p50 versus 116 and 114 µs for replay. The SQL budgets remain eight calls for pure and fourteen for ordinary.

This timer includes simulated eviction and excludes parking. It has no competing wait and does not reconcile the host alarm on open. These runs do not isolate the cause of the change in win count. They show that the gains on hosts with other waiting workflows do not close the isolated resume gap.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-idle-1.json benchmarks/resume-idle-2.json
```

## Portable capture cost at `87b1c54`

For an ordinary direct-return step after a wait, the compiler can certify that the exact switch leaves the live slots intact. If the previous checkpoint or event is larger than the 512-byte record writer, the worker can extract a **detached** copy of the slots while encoding the pending intent. The copy is compared after the callback. Reference tags require a standalone encoding. Wrapped switches, older builds and exhausted steps follow the original validation path. The on-disk encoding and both durable commits are unchanged. The [recovery tests](../tests/e2e/runtime/portable-tail-capture.test.ts) cover old and current switches, mutation, interruption, shared values and step exhaustion. The last case was fixed after timing in `efdd981`.

### Comparing the worker revisions

The [paired harness](./worker-pair.ts) compares `67a0038` with the changed worker on the same generated ordinary chain after one prior step. Each case has 160 pairs in memory or 48 pairs on separate WAL FULL files. The timer includes opening the file. The old worker reads and verifies the new state on a second open. A third module instance handles parking and verification, so neither timed worker gets those extra calls. Within a process the order alternates. The second process reverses the initial order.

An initial harness used the timed baseline to park every run. Even two identical builds then differed by about 30% at the small cleared median. We discarded that comparison. The table reports the corrected harness. **Same code** measures two copies of the candidate in separate module graphs, with a third candidate copy for setup. **Changed code** uses the old revision for setup. The same-code measurements indicate variability within a process. They are not corrections to subtract from the changed-code deltas.

| Additional input and SQL | Same code p50 change, rounds 1 / 2 | Changed code p50 change, rounds 1 / 2 | Changed p95 in µs, first | Changed p95 in µs, reverse | Faster pairs |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0, reused | −0.1% / −1.4% | −1.1% / −1.1% | 204 → 225 | 174 → 170 | 166/320 |
| 64 KiB, reused | −0.3% / +1.4% | −14.3% / −13.0% | 967 → 630 | 777 → 800 | 264/320 |
| 0, cleared | −0.3% / +0.4% | +4.9% / +2.6% | 202 → 217 | 253 → 242 | 102/320 |
| 64 KiB, cleared | −0.5% / −0.5% | −12.4% / −13.9% | 856 → 841 | 1,090 → 835 | 244/320 |
| 0, reopen | −0.2% / −0.1% | −0.3% / +5.5% | 2,802 → 2,906 | 3,078 → 3,275 | 46/96 |
| 64 KiB, reopen | −7.4% / +3.4% | −5.6% / <0.1% faster | 3,704 → 3,845 | 7,323 → 8,706 | 52/96 |

The 64 KiB cleared case was the only one to improve at both percentiles in both rounds. With small input and cleared SQL the median grew 7.5 and 3.9 µs. Every file p95 rose. The earlier `59860f7` prototype also extracted small records and improved both percentiles twice only for 64 KiB with reused SQL. It raised small cleared medians by 3.0% and 2.2%.

* Current [first](./worker-large-1.json), [reverse](./worker-large-2.json), [same code first](./worker-large-aa-1.json) and [same code reverse](./worker-large-aa-2.json).
* Earlier [first](./worker-guard-1.json), [reverse](./worker-guard-2.json), [same code first](./worker-same-1.json) and [same code reverse](./worker-same-2.json).

### Unchanged replay controls

[First](./transition-large-1.json) and [repeat](./transition-large-2.json) both passed **39/40** at p50 and p95. The remaining loss was ordinary delivery with cleared SQL and one prior step. Worker versus replay in µs was 184.5 vs 181.1 at p50 and 214.7 vs 210.1 at p95. On repeat it was 113.6 vs 112.0 at p50 and 190.1 vs 205.0 at p95. The matrix uses small inputs below the large-capture threshold. It times Premier first. Reused SQL lets Premier reuse statements while replay prepares on demand. The paired experiment above uses a separate control.

On WAL FULL file reopen, [first](./reopen-large-1.json) passed 1/6 and [repeat](./reopen-large-2.json) passed 2/6. **0/6** passed twice. With 15 samples the reported p95 is the slowest sample.

```sh
node benchmarks/worker-pair.ts --same-source > target/same-1.json
node benchmarks/worker-pair.ts --same-source --reverse > target/same-2.json
node benchmarks/worker-pair.ts > target/pair-1.json
node benchmarks/worker-pair.ts --reverse > target/pair-2.json
node benchmarks/check-worker-pair.ts target/same-1.json target/same-2.json target/pair-1.json target/pair-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-large-1.json benchmarks/transition-large-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-large-1.json benchmarks/reopen-large-2.json
```

## What the intent costs on file reopen

The [diagnostic](./intent-cost.ts) at `3a93031` compares the original native replay, [replay with an intent](./intent-replay.ts) and the ordinary worker on the same chain. All three run the final callback. The new replay records the event, stable key and recovery deadline before invoking it. The [restart test](../tests/e2e/runtime/intent-replay.test.ts) interrupts both after the intent and during the callback. This control assumes one owner and one run per file. It lacks the worker's general version checks, scheduling and capture enforcement.

Each round rotated the three engines over 48 triples per history after six warmups. A separate instrumented trial confirmed one, two and two write commits respectively. We timed WAL FULL file open through reading the response body. Verification used another reopen. The request was in-process with no network I/O.

| Prior steps | Round | Replay p50 / p95 ms | Replay with intent | Ordinary worker |
| ---: | --- | ---: | ---: | ---: |
| 1 | [First](./intent-cost-1.json) | 1.970 / 3.046 | 2.329 / 4.693 | 2.550 / 3.309 |
| 1 | [Reverse](./intent-cost-2.json) | 1.997 / 2.489 | 2.379 / 3.043 | 2.651 / 3.426 |
| 5 | First | 1.974 / 3.832 | 2.418 / 4.538 | 2.743 / 4.451 |
| 5 | Reverse | 1.923 / 2.494 | 2.441 / 3.012 | 2.761 / 3.436 |
| 500 | First | 2.800 / 3.816 | 3.373 / 5.555 | 2.775 / 5.577 |
| 500 | Reverse | 2.990 / 3.882 | 3.252 / 4.532 | 2.787 / 3.906 |

At one prior step, adding the event and intent transaction increased replay's median by 0.360 and 0.382 ms. That includes the extra SQL, data and synchronization. The worker still took 0.221 and 0.272 ms longer than replay with intent. At 500 steps, the worker beat both medians twice. It did not beat either p95 twice. This study leaves the original gate unchanged.

```sh
node benchmarks/intent-cost.ts > target/intent-1.json
node benchmarks/intent-cost.ts --reverse > target/intent-2.json
node benchmarks/check-intent-cost.ts target/intent-1.json target/intent-2.json
```

## Compiled ordinary delivery at 7fbc9c6

A direct step after an event wait can use the original compiled switch with a context containing only `step`. The compiler checks for a direct return, no frame edits and no callback access to the workflow context. It binds the proof to the exact switch function and parked instruction. The provider still runs outside SQL with the full step context. The runtime reuses the admitted bytes as the capture snapshot, keeps both mutation checks, and avoids encoding a discarded checkpoint for bounded, disjoint records with no active secrets. Cancellation and recovery still use the durable intent and receipt.

### Paired cost of the compiler hint

[First](./direct-dispatch-1.json) and [reverse](./direct-dispatch-2.json) used the same generated code and the same runtime on Windows. Both arms disabled the pure evaluator. Only the baseline removed `ordinaryTailV1`. The chain ran one earlier step and did arithmetic after a 12-byte event. The other workflow called an asynchronous local provider after a 1,024-byte approval, checking the provider key and attempt. Each process alternated 160 pairs per memory case and 48 per file case. The file timer includes reopening the WAL FULL cell. A second reopen verifies the saved state outside the timer.

Median / p95 in microseconds, baseline → candidate. The final column counts individual pairs in which the candidate resumed sooner.

| Case | First | Reverse | Faster pairs |
| --- | ---: | ---: | ---: |
| Chain, reused | 339 / 483 → 313 / 436 | 332 / 442 → 322 / 451 | 203/320 |
| Chain, cleared | 708 / 830 → 699 / 829 | 549 / 765 → 569 / 735 | 184/320 |
| Chain, reopen | 4,093 / 5,176 → 4,026 / 4,868 | 3,541 / 11,537 → 3,511 / 10,369 | 54/96 |
| Provider, reused | 456 / 565 → 415 / 529 | 427 / 544 → 366 / 478 | 245/320 |
| Provider, cleared | 759 / 897 → 725 / 889 | 516 / 786 → 490 / 720 | 227/320 |
| Provider, reopen | 3,899 / 4,729 → 3,888 / 4,593 | 3,389 / 16,981 → 3,279 / 11,690 | 51/96 |

Resume p50 and p95 both fell twice in **4/6** cases. Adding start through park to each trial's resume time leaves **1/6** repeatable improvements, the file-backed provider. File timings varied considerably. In memory the provider's repeated median improvement was 9–14% with reused statements and 4–5% with cleared statements. For the small chain, reused p95 and cleared p50 increased in the reverse round. The change keeps the admission and completion transactions, alarm checks and SQL counts intact. A subsequent compatibility fix handles accessor-wrapped switches and custom `call` properties. These reports cover the prototype before that fix.

```sh
node benchmarks/direct-dispatch.ts > target/direct-1.json
node benchmarks/direct-dispatch.ts --reverse > target/direct-2.json
node benchmarks/check-direct-dispatch.ts target/direct-1.json target/direct-2.json
```

### Full runtime against replay

[First](./resume-direct-1.json) and [second](./resume-direct-2.json) passed 24/40 and 23/40 respectively, **23/40** at both percentiles twice. Each comparison uses five warmups and 35 measured samples. The unchanged strict check fails. Compared with the [earlier 22/40](#full-runtime-resume-at-5d1c09e), the extra repeated win came from the pure step at ten prior steps with reused SQL. That case never invokes the new ordinary hint.

| Driver | Prior steps winning p50 and p95 twice |
| --- | --- |
| Pure, reused | All measured counts from 5 |
| Pure, cleared | All measured counts from 100 |
| Ordinary, reused | All measured counts from 100 |
| Ordinary, cleared | All measured counts from 250 |

With one prior step, ordinary delivery still makes 14 SQL calls. The cleared median took 634 and 433 µs against replay's 176 and 116 µs. Reducing callback setup alone cannot close that gap. The file and preview worker gates are separate experiments.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-direct-1.json benchmarks/resume-direct-2.json
```

## First intent at creation

The compiler now identifies a workflow that starts immediately with a plain, statically named step. The full runtime's `startAndDrive` commits the root, first intent and key, wake and step charges, and recovery alarm together. Only after commit can the original callback run. The previous receipt and next intent can then share each following transaction. Execution of **N** dependent callbacks in the tested chains requires **N + 1** durable commits.

On zeppelin at `1704177`, this reduced **both p50 and p95 in all six cases in both processes**. See the [first](./start-eager-1.json) and [reverse](./start-eager-2.json) measurements. Each row is split `startExecution` plus `driveTurn` → `startAndDrive` on the same build, in milliseconds. We measured 160 pairs per memory round and 64 per file round. Order alternated within a round and reversed between processes.

| Storage | Calls | Commits | First p50 / p95 | Reverse p50 / p95 | Faster pairs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Memory | 1 | 4 → 2 | 0.589 / 0.871 → 0.535 / 0.804 | 0.810 / 1.185 → 0.719 / 1.049 | 221/320 |
| Memory | 3 | 6 → 4 | 0.915 / 1.387 → 0.799 / 1.171 | 1.061 / 1.521 → 0.894 / 1.251 | 264/320 |
| Memory | 8 | 11 → 9 | 1.169 / 1.634 → 1.035 / 1.456 | 1.369 / 1.851 → 1.247 / 1.728 | 253/320 |
| File | 1 | 4 → 2 | 2.279 / 3.037 → 1.552 / 1.956 | 2.626 / 3.193 → 1.876 / 2.451 | 125/128 |
| File | 3 | 6 → 4 | 3.293 / 3.836 → 2.603 / 3.543 | 7.472 / 10.669 → 5.893 / 10.298 | 107/128 |
| File | 8 | 11 → 9 | 5.849 / 6.996 → 5.168 / 6.104 | 9.169 / 14.265 → 8.080 / 12.642 | 101/128 |

Both paths use the same compiled functions, a local increment provider and an open, initialized cell. Files use WAL and FULL synchronization. A separate diagnostic pair measures commits. Every timed trial verifies the result, keys, attempts, charges, receipts and alarm, reopening the file for verification. File latencies varied substantially between rounds. The benchmark excludes HTTP, file open, host startup and provider I/O.

Signed starts use the new API. The optimization needs nested savepoints, transactional alarms and an eligible first step. A split start still records no intent until driven. Older bundles, hooks, retries, intervening work and unsupported adapters retain conventional execution. The [fault tests](../tests/e2e/runtime/eager-start.test.ts) cover cancellation from the commit, a rejected claim, interrupted dispatch, lost provider responses and reuse of the persisted key. Provider deduplication remains necessary when a response is lost. A separate [RPC regression](../tests/e2e/cloudflare/terminal-event.test.ts) verifies that retrying a completed start after losing the reply charges one wake.

```sh
node benchmarks/start-comparison.ts --eager > target/start-eager-1.json
node benchmarks/start-comparison.ts --eager --reverse > target/start-eager-2.json
node benchmarks/check-start-comparison.ts target/start-eager-1.json target/start-eager-2.json
```

## Recording the absence of secondary work

**Decision — leave this out of the runtime.** The [experiment](./sparse-cells.ts) puts a single marker in fresh SQLite cells with no timers, schedules, leases, archived generations or compensations. The first insert into any of these tables removes the marker in the same transaction. The marker never comes back. Admission still checks for queued events and sibling fibers. Alarm and wait queries consult the marker directly and fall back to the original query on an inconclusive result. Each mode verifies rollback of an insertion, committed invalidation, and preservation of an independent timer.

The table shows resume p50 / p95 in microseconds, original → experiment. [First](./sparse-cells-1.json) and [reverse](./sparse-cells-2.json) ran the same one-prior-step host chain on Windows at `65aa4a9`. Each process alternated 160 pairs per memory case and 48 pairs per file case. The file case includes reopening through returned result.

| Path | First | Reverse |
| --- | ---: | ---: |
| Pure, reused | 107 / 167 → 108 / 169 | 103 / 149 → 104 / 156 |
| Ordinary, reused | 236 / 389 → 243 / 405 | 234 / 347 → 238 / 368 |
| Pure, cleared | 227 / 328 → 225 / 335 | 230 / 340 → 221 / 335 |
| Ordinary, cleared | 452 / 623 → 413 / 558 | 549 / 764 → 531 / 751 |
| Pure, reopen | 2529 / 3379 → 2445 / 3153 | 2720 / 8180 → 2559 / 6369 |
| Ordinary, reopen | 3083 / 3978 → 3021 / 3645 | 3693 / 10714 → 4004 / 11736 |

The proof improved ordinary cleared delivery but the active median including parking went from 1.73 to 1.79 ms in round two. Setup alone cost another 158–219 µs in memory and 527–913 µs on file at p50, measured separately. The experimental adapter includes a SQL selection wrapper. The marker and triggers would also need a deployment and restore path. This experiment measures freshly created cells with one active root. It does not change the replay test or demonstrate a production migration.

```sh
node benchmarks/check-sparse-cells.ts benchmarks/sparse-cells-1.json benchmarks/sparse-cells-2.json
```

## Full runtime resume at 5d1c09e

On zeppelin, [round one](./resume-cells-1.json) and [round two](./resume-cells-2.json) each passed 23 of 40 comparisons against the unchanged local replay script. **22/40** won at p50 and p95 in both rounds, down from [23/40](#full-runtime-resume-at-253e447). Counting the metrics separately gives 24 repeatable median wins and 23 repeatable p95 wins. Each scenario used five warmups and 35 measured samples on Windows. Both runs used the compiler and emitted module recorded in the reports.

| Full runtime | Prior steps winning both percentiles twice |
| --- | --- |
| Pure final step, reused SQL | 5 and all measured counts from 25 |
| Pure final step, cleared SQL | All measured counts from 100 |
| Ordinary, reused SQL | All measured counts from 100 |
| Ordinary, cleared SQL | All measured counts from 250 |

The two rounds disagreed on the 10-step pure p95 and the 50-step ordinary median, both with reused statements. With one prior step and cleared SQL, ordinary delivery took 675 and 425 µs at p50 versus 192 and 113 µs for replay. The previous [direct start work](#direct-starts-on-persistent-sqlite) and the new loaded-cell gains measure different costs. This gate includes eviction through delivery, excluding the initial workflow start.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-cells-1.json benchmarks/resume-cells-2.json
```

## Loaded full cells on Windows

Comparing `8c83d27` with `5d1c09e`, ordinary delivery with cleared SQL improved at p50 and p95 in all four loads in both processes. **No other case improved at both percentiles twice.** Each pair ran the same compiler output and inputs, alternating which revision ran first. The [first process](./cells-1.json) and [reverse process](./cells-2.json) kept all 3,200 measured pairs. To reproduce this historical experiment use the compiler at `5d1c09e` via `PREMIER_COMPILE_BIN`. The paired runner checks the prior module byte for byte. A newer compiler that adds an ordinary step hint produces a different module. Times below are p50 / p95 in microseconds.

| One prior step, cleared SQL | First, before → after | Reverse, before → after | New build faster |
| --- | ---: | ---: | ---: |
| Ordinary, no background work | 443 / 485 → 438 / 478 | 473 / 725 → 457 / 710 | 163/256 |
| Ordinary, 512 live leases | 456 / 498 → 440 / 480 | 467 / 684 → 443 / 661 | 209/256 |
| Ordinary, same 64 migrations | 492 / 552 → 446 / 494 | 627 / 926 → 539 / 892 | 220/256 |
| Ordinary, different previous chain | 495 / 560 → 490 / 543 | 797 / 980 → 759 / 963 | 158/256 |
| Pure final step, no background work | 227 / 276 → 225 / 286 | 249 / 379 → 254 / 380 | 149/256 |

The runtime checks lease expiry, instance ownership and both byte limits in one pass. The migration verifier remembers one bounded chain digest while rereading the migration fields and database watermark. Three inserts rely on the physical column order tested on fresh and migrated databases. The experiment changes all three together. Differences between rows cannot isolate any one change.

The memory runs used 16 warmups and 128 pairs per configuration, measuring simulated eviction through delivery. The background leases belong to other cells in the same isolate and each reserves 1 KiB. These runs simulate memory pressure without executing other workflows. Every migration runs the same idempotent table creation to hold schema size constant. The miss case primes the digest with a different chain before each timed resume. All migrated cases verify an existing watermark. Fresh migration application is outside timing.

Reusing statements helped the lease and repeated-history medians in both rounds but their p95s rose in the reverse run. File cases used eight warmups and 64 pairs, closing the WAL FULL file and timing a new connection and runtime through the returned result in the same process. They exclude HTTP and process startup. Reopening again checks completion, event consumption, alarm removal and synchronization. With no background work, ordinary file p95 rose from 3.85 to 4.02 ms and 4.33 to 4.44 ms. The paired median also favored the old build by 51 and 16 µs. Pure file p95 rose twice. File variability was large, with one cache-miss p95 reaching 19.27 ms.

```sh
node benchmarks/wake-comparison.ts --cells > target/cells-first.json
node benchmarks/wake-comparison.ts --cells --reverse > target/cells-reverse.json
node benchmarks/check-cells.ts target/cells-first.json target/cells-reverse.json
```

## Linux container on zeppelin

The [container runner](./README.md#run-the-same-builds-on-another-host) ran on Docker Desktop with WSL2, Node 24.24.0 x64, SQLite 3.54.1 and a writable overlay filesystem. The local image digest was `sha256:e0c60f90190aba3b9b2e7223750bf95e34cf8f4a6ad786494496f126f0fc24c6`. The Windows compiler produced both modules once. Both rounds used that manifest and the worker with retained-build routing enabled in code and no old versions registered. The Linux and Windows runs share a physical CPU. These results cannot isolate OS effects or predict hosted latency.

| Comparison against local replay | First | Second | Won p50 and p95 twice |
| --- | ---: | ---: | ---: |
| Full runtime | [17/40](./linux-resume-matrix-1.json) | [17/40](./linux-resume-matrix-2.json) | **17/40** |
| Preview worker | [39/40](./linux-transition-matrix-1.json) | [38/40](./linux-transition-matrix-2.json) | **37/40** |
| Preview worker after WAL FULL reopen | [1/6](./linux-worker-reopen-1.json) | [2/6](./linux-worker-reopen-2.json) | **1/6** |

The full runtime first won consistently at 50 prior steps for a pure final step with reused SQL, 250 for pure with cleared SQL or ordinary with reused SQL, and 500 for ordinary with cleared SQL. At one prior step, ordinary delivery with cleared SQL took 476 and 486 µs at p50 against 115 and 119 µs for replay. The measured full path includes reconstructing the runtime and checking for interrupted work.

The worker won every in-memory median twice. Three ordinary p95 measurements with cleared statements missed. At 25 steps in round one it took 235 µs against 190 µs for replay. At 1 and 5 steps in round two it took 199 and 232 µs against 161 and 196 µs. Each case has 35 measured samples after five warmups.

The only repeatable file win was pure delivery with 500 prior steps. At one prior step, ordinary delivery took 4.07 and 4.27 ms at p50 against 2.88 and 2.98 ms. Premier commits intent before dispatch and the receipt afterward. File replay commits once after the callback. The p95 here is the maximum of 15 samples. The second round included spikes up to 39.61 ms. The runner verified persisted results after a second reopen and kept every sample.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/linux-resume-matrix-1.json benchmarks/linux-resume-matrix-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/linux-transition-matrix-1.json benchmarks/linux-transition-matrix-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/linux-worker-reopen-1.json benchmarks/linux-worker-reopen-2.json
```

## Checked arithmetic before an effect

At `5f5bd1e`, the full runtime completed a 1,024-byte approval faster at both p50 and p95 in all three configurations in two independent processes on zeppelin. The same [compiled workflow](./engines/history.ts) and storage ran in each pair. The control removes only `guardedDispatchSteps`. Each process alternates which variant starts first. The second process reverses that order. Raw samples are in the [first](./dispatch-guarded-1.json) and [reverse](./dispatch-guarded-2.json) reports.

| Approval after eviction | First, off → on | Reverse order, off → on | Faster pairs |
| --- | ---: | ---: | ---: |
| Reused SQL | 0.3523 / 0.5401 → 0.3261 / 0.4984 | 0.3866 / 0.6582 → 0.3565 / 0.6187 | 248/320 |
| Cleared SQL | 0.6106 / 0.9284 → 0.5073 / 0.7868 | 0.6040 / 0.9330 → 0.4997 / 0.7267 | 283/320 |
| WAL FULL file reopen | 3.7713 / 4.8378 → 3.1401 / 3.9572 | 3.5714 / 4.0592 → 2.8347 / 3.4798 | 93/96 |

Times are p50 / p95 in milliseconds, from eviction or file open through the return of `dispatchAndDrive`. Each process measured 160 pairs after 16 warmups for each memory case, and 48 after eight warmups for file reopen. Every pair checked the provider key, consumed event, result, receipt, attempts, charges and cleared alarm. Files were closed and reopened again for verification. An untimed pass counted **four write commits without the hint and two with it**. SQL calls dropped from 17 to 14 in memory and from 23 to 20 on reopen.

The [compiler](../crates/premier_lower/src/terminal.rs) recognizes one update such as `total = total + event.amount` between an event wait and a step whose result the workflow returns directly. It emits a check for own data properties, a writable accumulator, numeric operands and a finite sum. The ordinary switch still performs the assignment. When the check passes, event admission can save the original operands, recovery alarm, charges and provider intent together. A separate transaction records the provider result and completion. The [recovery tests](../tests/e2e/runtime/guarded-dispatch.test.ts) cover lost acknowledgments, nonnumeric input and upgrades. Keep the original plan available for interrupted intents, especially when labels repeat. An ambiguous label cannot transfer a provider key to another plan.

This uses an isolated root, small uncompressed records, transactional alarms, nested savepoints and the existing dispatch eligibility checks. Finite generation deadlines, extra workflow functions and hooks can disqualify the path. Hosts that split admission and driving and the preview worker do not use this hint. The [local SDK comparison](./engines/README.md#full-runtime-and-workflow-local-world) uses the same program. The 40-case replay control has no intervening accumulator assignment and its score is separate.

```sh
node benchmarks/dispatch-comparison.ts --guarded > target/guard-first.json
node benchmarks/dispatch-comparison.ts --guarded --reverse > target/guard-reverse.json
node benchmarks/check-guarded-comparison.ts target/guard-first.json target/guard-reverse.json
```

## Full runtime resume at 253e447

The unchanged full-runtime matrix produced [23/40](./resume-start-1.json) and [24/40](./resume-start-2.json) wins. **23/40 won at both p50 and p95 in both rounds.** Repeated wins began at five prior steps for pure delivery with reused SQL, 100 for pure with cleared SQL and ordinary with reused SQL, and 250 for ordinary with cleared SQL. The strict gate still fails.

| Ordinary, cleared SQL | First Premier | First replay | Repeat Premier | Repeat replay |
| --- | ---: | ---: | ---: | ---: |
| 1 prior step | 522.3 / 701.5 | 152.6 / 215.7 | 422.9 / 569.6 | 111.6 / 185.2 |
| 10,000 prior steps | 497.6 / 775.0 | 14,465.6 / 28,913.2 | 488.2 / 766.0 | 15,314.4 / 37,580.0 |

Values are p50 / p95 in microseconds. Each process used five warmups and 35 measured pairs per cell on zeppelin with the same compiler and emitted module. The matrix varies the number of steps **before** the wait and times one step after it. It cannot establish whether chaining consecutive provider calls on a fresh start saves time. A few short regression tests ran on this shared machine during the first process. The scores reflect host variation as well as the code. The later rollback and race corrections were checked separately. The [preview and reopen reports](#repeatable-wins-at-031ae09) remain at `031ae09`, with 39/40 and 0/6 repeated wins respectively.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-start-1.json benchmarks/resume-start-2.json
```

## Direct starts on persistent SQLite

[Direct starts](./start-comparison.ts) compare two revisions of the full runtime. Each fresh cell starts on an open, initialized store. Timing runs from `startExecution` through `driveTurn` returning the result of one, three or eight dependent callbacks. The callbacks increment a number in process. There is no event, network request, file open or process restart in that interval. The file cases verify the records after closing and reopening. The comparison checks provider keys, attempts, receipts, charged steps and turns, the result, and the cleared alarm in every trial.

On zeppelin the corrected build **cut median direct-start latency by 11–13%, 18–21% and 28–31%** for the three file cases respectively. All three file p95s also improved twice. The old and new revisions used the same compiler, generated code, exclusive SQLite ownership, WAL and FULL synchronization. The [first](./start-chain-1.json) and [reverse](./start-chain-2.json) rounds each alternate 64 measured pairs in each file case after eight warmups and 160 in memory after 16 warmups. Round two reverses the first measured order. Values are **p50 / p95 in milliseconds**, `6857870` → `05437c2`. Commit counts come from a separate diagnostic pass.

| Store | Steps | SQLite write commits | First | Reverse order |
| --- | ---: | ---: | ---: | ---: |
| WAL FULL | 1 | 5 → 4 | 2.2476 / 8.3327 → 1.9956 / 6.7646 | 2.2541 / 3.0650 → 1.9582 / 2.3710 |
| WAL FULL | 3 | 9 → 6 | 3.7718 / 4.6803 → 2.9738 / 3.7213 | 4.0544 / 4.8546 → 3.3318 / 3.9674 |
| WAL FULL | 8 | 19 → 11 | 7.3005 / 8.8043 → 5.2611 / 7.2799 | 7.3697 / 9.1214 → 5.0677 / 5.9952 |
| Memory | 1 | 4 → 4 | 0.5391 / 0.7701 → 0.5436 / 0.8496 | 0.5535 / 0.8164 → 0.5588 / 0.7933 |
| Memory | 3 | 8 → 6 | 0.8174 / 1.2450 → 0.8702 / 1.2378 | 0.8901 / 1.2983 → 0.9295 / 1.3902 |
| Memory | 8 | 18 → 11 | 1.2011 / 1.8546 → 1.2037 / 1.7643 | 1.2247 / 1.8993 → 1.2215 / 1.6686 |

The current build finished first in 357 of 384 file pairs. **No in-memory case improved at both percentiles twice.** The three-step median rose 4–6%. The harness has no file sync to save. Its three-step path makes two fewer SQL calls but now prepares a query checking whether the first step can hand off the next intent.

On transactional hosts the initial root and recovery deadline now commit together. The optional `readAlarmSync()` on the storage adapter lets the runtime preserve an earlier alarm and check it again after a possible outer rollback. A direct file start now reads the persisted alarm twice. An eligible first receipt can carry the next intent and its charge, as in the existing event path. The provider still runs outside the transaction. A failed next intent rolls back to a savepoint and preserves the accepted receipt. Cancellation, intervening work and exhausted step budgets prevent the handoff. The [recovery tests](../tests/e2e/runtime/start-chain.test.ts) cover these boundaries. The [race regression](../tests/e2e/runtime/settled-order.test.ts) checks that an already recorded failure keeps its original ordering against a timer.

For these direct file runs, N step callbacks needed N + 3 write commits. The previous build used 2N + 3. Signed RPC already grouped start with its claim and alarm. The measurements do not predict RPC savings. Both file versions keep a separate wake charge and commit the first intent before calling the provider. The preview worker, which uses a different storage protocol, is outside this experiment.

To reproduce, use a clean checkout at `05437c2` with `6857870` in Git history and the same compiler for both rounds. The checker validates the source and compiler identifiers across rounds, raw timings, sample counts, percentiles and operation counts. It accepts both improvements and regressions.

```sh
node benchmarks/start-comparison.ts > target/start-1.json
node benchmarks/start-comparison.ts --reverse > target/start-2.json
node benchmarks/check-start-comparison.ts target/start-1.json target/start-2.json
```

### Initial direct start experiment

The [first report](./start-initial-1.json) and [reverse order report](./start-initial-2.json) compare `6857870` with `253e447`. Each cell shows **p50 / p95 in milliseconds**, previous → experiment. The count is SQLite transactions that changed rows, including autocommit writes. The in-memory harness uses a JavaScript slot for the alarm. Updating that slot separately in the previous build cost one extra operation outside the count.

| Store | Steps | Commits | First | Reverse order |
| --- | ---: | ---: | ---: | ---: |
| WAL FULL | 1 | 5 → 4 | 2.3365 / 3.0529 → 2.1201 / 2.9312 | 2.8335 / 3.7115 → 2.5960 / 3.0722 |
| WAL FULL | 3 | 9 → 6 | 3.8719 / 5.0209 → 3.0016 / 3.9140 | 4.9154 / 5.6369 → 3.9860 / 4.7075 |
| WAL FULL | 8 | 19 → 11 | 7.5865 / 16.8563 → 5.2508 / 9.9466 | 7.6341 / 10.0309 → 5.2670 / 6.7200 |
| Memory | 1 | 4 → 4 | 0.5582 / 0.8146 → 0.5659 / 0.8795 | 0.5717 / 0.8770 → 0.5833 / 0.8543 |
| Memory | 3 | 8 → 6 | 0.8380 / 1.1056 → 0.8941 / 1.1880 | 1.2984 / 1.6162 → 1.3738 / 1.6523 |
| Memory | 8 | 18 → 11 | 1.2082 / 1.5769 → 1.2034 / 1.5529 | 1.2211 / 2.0219 → 1.1931 / 1.9022 |

All three file cases improved at both percentiles twice. Memory showed higher medians at one and three steps. In a [rollback test](../tests/e2e/runtime/start-alarm.test.ts), a nested start left the scheduler relying on a deadline that the caller had rolled back. We kept the measurements of that revision to distinguish the initial experiment from the corrected implementation.

## Repeatable wins at 031ae09

For each scenario Premier must have **lower p50 and p95 in both independent processes**. Ties fail. Two complete rounds used the unchanged replay and reopen benchmarks and the same compiler binary. SQLite used its default page size. There were 35 measured trials after five warmups per in-memory case, and 15 after two warmups per file case. In a file case the measured p95 is the slowest observation.

| Comparison | First | Repeat | Both | [Previous both](#repeatable-wins-after-the-capture-change) |
| --- | ---: | ---: | ---: | ---: |
| Full runtime, simulated eviction | [24/40](./resume-utf8-1.json) | [22/40](./resume-utf8-2.json) | 22/40 | 23/40 |
| Preview worker on an open store | [40/40](./transition-utf8-1.json) | [39/40](./transition-utf8-2.json) | 39/40 | 35/40 |
| Preview worker, clean file reopen | [2/6](./reopen-utf8-1.json) | [0/6](./reopen-utf8-2.json) | 0/6 | 1/6 |

The preview worker beat replay at the median in every in-memory case twice. Its only missed p95 was ordinary dispatch after one step with cleared SQL. In the first round its p50 / p95 were 175.7 / 203.9 µs against 180.4 / 206.3 µs. The repeat measured 184.0 / 215.7 µs against 189.1 / 209.2 µs. **All three strict gates still fail.**

The full runtime's repeated wins started at five prior steps for the pure callback with reused SQL, 100 for both pure with cleared SQL and ordinary with reused SQL, and 500 for ordinary with cleared SQL. At one prior step, ordinary with cleared SQL measured 566.3 / 699.4 and 559.9 / 702.8 µs, versus replay at 152.6 / 220.9 and 145.8 / 204.3 µs.

With a fresh file connection, ordinary delivery at one prior step measured 2.679 / 3.891 and 2.267 / 4.335 ms, versus 2.051 / 3.129 and 1.621 / 3.367 ms. The worker commits its event and intent before the callback and commits the receipt afterward. The file replay control commits once after its callback. We kept that control and both worker commits.

These runs compare each driver with the replay script in the same process. Changes in scores across revisions include host noise. They cannot establish a speedup from the UTF-8 change, page-size option or the later scheduler work. The [actual SDK comparisons](./engines/README.md) answer different questions.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-utf8-1.json benchmarks/resume-utf8-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-utf8-1.json benchmarks/transition-utf8-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-utf8-1.json benchmarks/reopen-utf8-2.json
```

## Short multilingual checkpoints

The [decoder comparison](./decode-checkpoints.ts) loads the previous and current CDE code with the same Node TypeScript loader. In a small unflagged record, a short string containing a multibyte character used to restart decoding at the beginning of the record. Now only that string goes through the fatal UTF-8 decoder. Invalid text still reaches the general reader for diagnostics. The wire bytes are unchanged.

On zeppelin, each pair measured 64 decodes per version and alternated the order. Both rounds used 64 warmup pairs and 256 measured pairs per row. These are **p50 / p95 of batch means in microseconds per decode**, `c9bb69b` → `dd6274d`. They exclude storage, workflow code and provider calls.

| Record | [First](./decode-checkpoints-1.json) | [Repeat](./decode-checkpoints-2.json) |
| --- | ---: | ---: |
| ASCII only | 3.025 / 6.259 → 3.025 / 6.255 | 6.128 / 7.769 → 6.219 / 7.777 |
| Short UTF-8 value | 6.306 / 9.037 → 3.242 / 5.670 | 6.195 / 8.367 → 3.212 / 4.692 |
| Short UTF-8 key | 6.253 / 10.605 → 3.280 / 6.220 | 6.081 / 10.369 → 3.242 / 5.327 |
| Leading byte order mark | 6.198 / 9.152 → 3.552 / 4.664 | 6.742 / 13.097 → 3.545 / 7.531 |
| Long UTF-8 string | 3.223 / 4.169 → 3.222 / 4.275 | 3.237 / 4.158 → 3.233 / 4.209 |
| Over 512 bytes | 4.084 / 8.153 → 4.283 / 8.041 | 3.994 / 5.756 → 4.066 / 6.458 |

All three short multibyte cases improved at both percentiles in both rounds. The longer small-record string had a slightly higher p95 twice, and the general reader's median increased twice. ASCII timings varied substantially across processes. The replay fixture uses ASCII and cannot demonstrate the multibyte gain.

## SQLite page size

[SQLite WAL frames](https://sqlite.org/fileformat2.html#walformat) contain one database page and a 24-byte header. The [file experiment](./worker-pages.ts) compared new 4 KiB and 2 KiB databases on zeppelin. We ran it in the working tree before committing the runner as `dd6274d`. The reports include compiler and workflow hashes but lack a runtime source hash. Both had exclusive ownership and full synchronization. The timer covers clean reopen through reading the response. Setup and verification on another reopen were outside the timer. Each run checked every receipt, event, result, scope and deadline. Sizes are **WAL file lengths before close**, which cannot tell us actual SSD writes or cloud charges.

Each process alternated the page order and reversed the initial order in round two. Each case had three warmup pairs, then 96 pairs at one prior step or 12 pairs at 500. With 12 samples, p95 is the maximum. Times are **p50 / p95 in milliseconds**, 4 KiB → 2 KiB. Large events add a 64 KiB byte array.

| Delivery | Prior steps | Event | WAL bytes | [First](./worker-pages-1.json) | [Repeat](./worker-pages-2.json) |
| --- | ---: | --- | ---: | ---: | ---: |
| Pure | 1 | Small | 20,632 → 10,392 | 1.801 / 3.944 → 1.775 / 4.043 | 1.789 / 3.028 → 1.769 / 3.302 |
| Pure | 1 | Large | 90,672 → 78,768 | 2.305 / 5.418 → 2.265 / 4.683 | 2.324 / 2.983 → 2.222 / 3.270 |
| Pure | 500 | Small | 20,632 → 10,392 | 1.846 / 2.310 → 1.793 / 2.412 | 2.235 / 2.802 → 2.151 / 2.547 |
| Pure | 500 | Large | 90,672 → 78,768 | 2.192 / 4.425 → 2.350 / 3.097 | 2.758 / 4.251 → 2.606 / 3.394 |
| Ordinary | 1 | Small | 37,112 → 18,680 | 2.289 / 6.163 → 2.118 / 3.614 | 2.168 / 2.972 → 2.118 / 3.016 |
| Ordinary | 1 | Large | 181,312 → 157,504 | 3.147 / 6.300 → 3.137 / 5.654 | 3.119 / 4.135 → 3.143 / 4.355 |
| Ordinary | 500 | Small | 37,112 → 18,680 | 2.456 / 3.036 → 2.306 / 3.004 | 2.934 / 3.991 → 2.472 / 5.311 |
| Ordinary | 500 | Large | 181,312 → 157,504 | 3.381 / 8.890 → 3.375 / 6.889 | 3.988 / 4.631 → 4.225 / 5.045 |

Smaller pages saved about 50% of WAL bytes with small events and 13% with large events. **No case improved both latency percentiles twice.** The Node adapter keeps SQLite's default. Starting at `031ae09`, hosts can request `newFilePageSize: 2048` for new files before [entering WAL mode](https://sqlite.org/wal.html). The option never rewrites existing files. The standard replay and reopen tests keep their original settings.

```sh
node benchmarks/decode-checkpoints.ts > first.json
node benchmarks/decode-checkpoints.ts > repeat.json
node benchmarks/worker-pages.ts --round=1
node benchmarks/worker-pages.ts --round=2
```

## Consecutive provider calls after an event

A cancellation requested from a synchronous storage callback could arrive after an intent committed but before the provider started. The [regression tests](../tests/e2e/runtime/dispatch-reentry.test.ts) reproduce it at alarm publication, after the first and second commits and while rechecking the intent. The fix at `4a032bc` tracks calls to `requestCancel` across runtimes in the same module. If a cancellation intervenes, the driver checks the durable root, execution and intent before dispatch. An unrelated cancellation can cost one extra read. The signed host callback still requires revalidation. A provider already in flight can still commit an effect and must deduplicate the persisted key.

On a chain of eligible calls, the runtime now writes the next retry marker with the frame. The previous receipt survives a failed frame update, and the next intent and its charge roll back together. The [recovery tests](../tests/e2e/runtime/dispatch-recovery.test.ts) interrupt that combined update and check the calls and charges through recovery.

The [revision comparison](./dispatch-comparison.ts) at `e9589e9` alternated the old and new full runtimes, with `c1f85cf` as the baseline. Both used the same compiled dispatch hints. Times cover eviction or file reopen through event delivery and the completed result. Calls were local, returning one more than their input. We checked each key, receipt and value, the consumed event and the cleared alarm. A separate diagnostic counted SQL calls and confirmed **N + 1 write commits for N provider calls** on both revisions. The file test uses WAL and full synchronization and verifies the result after a second reopen.

Each process measured 160 pairs per in-memory row after 16 warmups and 48 pairs per file row after eight warmups. Times are **p50 / p95 in microseconds**, old → new. The count is the number of provider calls **after** the event.

| Calls | SQLite | SQL calls | [First](./dispatch-frame-1.json) | [Repeat](./dispatch-frame-2.json) |
| ---: | --- | ---: | ---: | ---: |
| 1 | Reused | 14 → 14 | 276.1 / 484.3 → 281.1 / 432.7 | 302.5 / 470.5 → 308.8 / 462.8 |
| 1 | Cleared | 14 → 14 | 491.2 / 758.1 → 494.1 / 755.2 | 675.9 / 854.6 → 695.6 / 835.9 |
| 1 | Reopen | 20 → 20 | 2971.2 / 4080.1 → 2887.4 / 4279.4 | 4149.2 / 9035.9 → 3980.2 / 9765.7 |
| 3 | Reused | 28 → 26 | 494.1 / 676.2 → 485.0 / 686.2 | 504.4 / 768.7 → 492.9 / 752.5 |
| 3 | Cleared | 28 → 26 | 720.5 / 1116.1 → 706.0 / 1021.2 | 741.0 / 1044.3 → 722.3 / 1014.4 |
| 3 | Reopen | 34 → 32 | 3760.8 / 4633.6 → 3757.5 / 4623.8 | 3771.6 / 4920.1 → 3851.6 / 4355.3 |
| 8 | Reused | 63 → 56 | 867.1 / 1374.5 → 829.5 / 1281.4 | 838.3 / 1248.0 → 820.4 / 1077.3 |
| 8 | Cleared | 63 → 56 | 1016.7 / 1680.2 → 996.8 / 1662.8 | 988.3 / 1336.0 → 964.4 / 1228.0 |
| 8 | Reopen | 69 → 62 | 7711.6 / 9756.8 → 7365.3 / 8773.4 | 5912.4 / 8066.3 → 5865.6 / 7809.3 |

Four of nine cases improved at both percentiles twice. All three eight-call rows and the three-call cleared row passed that test. With one call, both in-memory medians and the file p95 rose in both rounds. The paired change includes the correctness fix, so the results cannot separate its cost from the effect of combining writes. The replay matrix varies **prior** steps and still measures only one final call after the event.

Run the first command twice on the indicated checkout, keeping each JSON report. The checker recomputes percentiles, checks the samples and confirms that the commit counts match.

```sh
node benchmarks/dispatch-comparison.ts --revisions
node benchmarks/check-dispatch-revisions.ts benchmarks/dispatch-frame-1.json benchmarks/dispatch-frame-2.json
```

## Buffer growth after large checkpoint fields

On `c70dc30`, the [CDE encoder](../packages/cde/src/index.ts) reserves at least 512 spare bytes when its buffer grows. A large field followed by a few keys can then fit without another full copy. This can use more temporary memory on small records. Encoded lengths and byte limits stay the same.

The [runner](./wake-comparison.ts) alternated `65363d4` and `c70dc30` within each pair, using the same compiled workflow with one prior step and ordinary dispatch. Each round measured 256 pairs per in-memory case after 32 warmups and 64 pairs per file case after eight warmups. Times below are **p50 / p95 in microseconds**, old → new, with a 64 KiB byte array live across the wait.

| Driver | SQLite | [First round](./growth-pair-1.json) | [Repeat](./growth-pair-2.json) |
| --- | --- | ---: | ---: |
| Full | Reused SQL | 1309.0 / 2764.8 → 1122.1 / 1661.3 | 1366.6 / 2295.6 → 1200.1 / 2708.3 |
| Full | Cleared SQL | 1216.7 / 3218.4 → 1193.2 / 1729.9 | 1738.5 / 3995.0 → 1623.1 / 2254.5 |
| Preview | Reused SQL | 385.1 / 883.7 → 356.1 / 751.7 | 504.7 / 988.0 → 414.0 / 815.7 |
| Preview | Cleared SQL | 314.9 / 822.0 → 278.8 / 673.1 | 414.5 / 1023.7 → 374.5 / 779.7 |
| Full | File reopen | 8761.5 / 13758.9 → 8581.9 / 15406.1 | 7815.4 / 9418.1 → 7633.8 / 10394.4 |
| Preview | File reopen | 2786.1 / 3738.1 → 2735.9 / 4553.0 | 2650.1 / 3616.9 → 2549.4 / 3359.7 |

At 64 KiB all 12 medians improved. The p95 rose in three of four file comparisons and in the second full-runtime run with reused SQL. With **zero extra bytes**, both p50 and p95 rose twice for the full runtime with cleared SQL and the preview worker with reused SQL. At 1 KiB the full runtime improved at both percentiles twice on file reopen, while the preview worker's file median rose twice. These local revision pairs leave the replay scores below unchanged and establish no hosted performance claim.

A separate diagnostic counted growth during one ordinary wake with cleared SQL. At 64 KiB the full runtime grew its encode buffers five times, copying 320 bytes. Applying the old capacity rule to the same writes would have required ten growths and copied 328,135 bytes. The preview worker grew three times and copied 640 bytes, versus a modeled six growths and 197,585 bytes. These counts exclude the initial writes and final output copies. The zero-extra-byte case never grew a buffer in either driver. This probe cannot explain the small-case timing regressions.

To reproduce on `c70dc30`, run the first command twice in separate processes, saving its JSON output as `first.json` and `repeat.json` respectively. Then verify both series.

```sh
node benchmarks/wake-comparison.ts --growth
node benchmarks/check-captures.ts --growth first.json repeat.json
```

## Repeatable wins after the capture change

On `e0e05f7`, a win still requires Premier to beat the [unchanged replay script](./run.ts) at both p50 and p95 for the same case in two separate processes. Each in-memory case had five warmups and 35 measured trials. The file test had two warmups and 15 trials, so its p95 is the maximum.

| Driver | First | Repeat | Same cases won twice |
| --- | ---: | ---: | ---: |
| Full, in memory | [23/40](./resume-capture-1.json) | [23/40](./resume-capture-2.json) | **23/40** |
| Preview worker, in memory | [36/40](./transition-capture-1.json) | [38/40](./transition-capture-2.json) | **35/40** |
| Preview worker, WAL FULL file reopen | [2/6](./reopen-capture-1.json) | [1/6](./reopen-capture-2.json) | **1/6** |

The previous [queue experiment](#queue-and-checkpoint-cost) recorded 22, 37 and 2 repeated wins respectively. The strict gates still fail. The separate processes and reverted encoder experiment limit attribution. Use the paired revision experiment below to evaluate the code change.

- **Full runtime.** Pure final steps won from five prior steps with reused SQL and from 100 with cleared SQL. Ordinary steps won from 100 and 250 respectively. With one prior step and cleared statements, ordinary p50 was 425.4 and 428.9 µs against 112.4 and 113.4 µs. With 10,000 steps in the same lane it was 0.496 and 0.483 ms against 14.804 and 15.503 ms.
- **Preview worker.** The median won in 39 of 40 cases twice. With one prior step and cleared statements, ordinary p50 was 114.2 and 157.8 µs against 110.5 and 138.8 µs. Four more cases missed on p95 in one run. Those were pure cleared at ten steps, ordinary cleared at five and ten, and ordinary reused at one.
- **File reopen.** Only pure delivery at 500 steps won twice. Ordinary delivery at 500 won both medians but missed the second p95 at 17.168 ms against 6.986 ms. One-step ordinary p95 reached 76.678 ms against 39.520 ms on the repeat. The timer includes opening the connection and reading the response. Ordinary Premier commits an intent before the callback and completion afterward. The file replay script persists the event and result together afterward.

The [interactive matrix](../apps/docs/src/components/ResumeMatrix.astro) reads these six reports. Recompute each strict gate with the following commands. They exit nonzero if even one case ties or loses.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-capture-1.json benchmarks/resume-capture-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-capture-1.json benchmarks/transition-capture-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-capture-1.json benchmarks/reopen-capture-2.json
```

## Cost of checking step captures

The [paired runner](./wake-comparison.ts) alternates `dde1ec9` and `e0e05f7` using the same compiler output and one prior step. It measures ordinary dispatch with the pure final evaluator disabled. The input carries an optional byte array that stays live through the last step. Before timing, the runner checks that the parked record contains at least the additional byte count. Before accepting a result it checks the output and two completed steps. The full in-memory run includes simulated eviction. The preview run creates a new worker against an open store. Reopen includes opening a fresh file connection before delivery.

The new code takes a reference to [Node's native byte comparator](https://nodejs.org/docs/latest-v24.x/api/buffer.html#static-method-buffercomparebuf1-buf2) when loading the module. It tests for equality on the same separately encoded frames as before. Canonical key ordering and stored bytes are unchanged. The full runtime also shortens whitespace in one step claim statement, so full-runtime deltas cover both changes. The [mutation regression](../tests/e2e/runtime/step-capture-bytes.test.ts) changes only the last byte of a 16 KiB capture and confirms both drivers reject it.

Each in-memory row has 256 pairs after 32 warmup pairs. Each file row has 64 pairs after eight warmups. All times are **microseconds**. Paired savings are the median of the old time minus the new time for each pair. Negative values favor the old code. They can differ from the change in individual medians.

| Driver | SQL | Additional bytes | [First p50 / p95, old → new](./capture-pair-1.json) | [Repeat p50 / p95, old → new](./capture-pair-2.json) | Paired savings |
| --- | --- | ---: | ---: | ---: | ---: |
| Full | reused | 0 | 247.1 / 389.6 → 245.3 / 396.1 | 246.8 / 430.2 → 247.7 / 420.8 | 0.1 / 0.3 |
| Full | reused | 1 KiB | 539.0 / 789.4 → 527.9 / 795.8 | 533.3 / 740.1 → 515.9 / 734.5 | 12.3 / 16.5 |
| Full | reused | 64 KiB | 2350.8 / 3349.4 → 1507.4 / 2928.1 | 2033.7 / 3083.7 → 1313.3 / 2498.4 | 818.5 / 715.8 |
| Worker | reused | 0 | 109.6 / 183.0 → 114.3 / 176.6 | 98.9 / 157.2 → 100.9 / 161.7 | -2.9 / -2.6 |
| Worker | reused | 1 KiB | 148.2 / 224.9 → 152.7 / 237.8 | 115.9 / 189.0 → 118.0 / 191.1 | -2.3 / -1.6 |
| Worker | reused | 64 KiB | 546.5 / 1184.3 → 477.6 / 1047.6 | 459.7 / 1043.4 → 388.4 / 916.2 | 92.0 / 58.6 |
| Full | cleared | 0 | 455.5 / 569.0 → 453.9 / 544.4 | 478.5 / 743.2 → 481.7 / 745.2 | 0.6 / 4.5 |
| Full | cleared | 1 KiB | 920.2 / 1333.2 → 905.4 / 1330.0 | 1413.7 / 1595.6 → 1385.9 / 1603.8 | 12.2 / 18.6 |
| Full | cleared | 64 KiB | 2066.7 / 3689.3 → 1324.3 / 2365.8 | 2699.3 / 3861.6 → 1656.2 / 2808.0 | 735.6 / 922.8 |
| Worker | cleared | 0 | 119.1 / 189.6 → 123.9 / 197.0 | 123.4 / 181.7 → 124.0 / 185.1 | -4.5 / -0.7 |
| Worker | cleared | 1 KiB | 164.4 / 284.2 → 166.1 / 288.7 | 157.7 / 254.0 → 158.6 / 248.1 | -1.5 / 1.3 |
| Worker | cleared | 64 KiB | 458.4 / 1006.4 → 364.7 / 887.0 | 439.4 / 975.3 → 414.5 / 935.9 | 65.7 / 62.8 |
| Full | reopen | 0 | 2948.0 / 3698.0 → 3015.3 / 3966.3 | 2945.1 / 3848.3 → 2944.7 / 3956.6 | -91.3 / -18.6 |
| Full | reopen | 1 KiB | 5484.2 / 7165.4 → 5453.7 / 7047.2 | 5765.9 / 9257.4 → 5408.1 / 9360.4 | -162.0 / 8.8 |
| Full | reopen | 64 KiB | 8348.5 / 16884.4 → 8278.7 / 20584.3 | 8680.4 / 11247.7 → 8760.6 / 13643.7 | -56.3 / -144.7 |
| Worker | reopen | 0 | 2834.2 / 11933.9 → 2772.8 / 10444.0 | 2287.2 / 5138.9 → 2386.9 / 5512.7 | 141.4 / -62.5 |
| Worker | reopen | 1 KiB | 4933.2 / 21024.6 → 4504.8 / 14409.6 | 2250.4 / 5596.7 → 2207.0 / 9467.9 | 233.4 / -21.8 |
| Worker | reopen | 64 KiB | 3411.1 / 7135.7 → 3199.0 / 8482.3 | 2831.4 / 8233.0 → 2862.2 / 8903.6 | 90.8 / -4.6 |

With **64 KiB in memory**, both drivers improved at both percentiles in both rounds. The full runtime's median fell by 35–39%. With zero extra bytes the worker median rose in both cache modes in both rounds. With 1 KiB the worker medians also rose, while the full runtime's fell. On **file reopen**, neither driver had a repeatable advantage at both percentiles at any size. The 64 KiB p95 got worse in all four file comparisons. These tests use local Node SQLite. They give no timing evidence for workerd or other hosts.

Run `node benchmarks/wake-comparison.ts --captures` twice on the revision being evaluated and save each JSON report separately. The [checker](./check-captures.ts) verifies both series, warmups, sample sizes, workload shape, dates and summary arithmetic.

```sh
node benchmarks/check-captures.ts benchmarks/capture-pair-1.json benchmarks/capture-pair-2.json
```

## Queue and checkpoint cost

Revision `6bf512c` tested a full-runtime queue change and a separate preview-worker encoder change. These are the two planned rounds against the [unchanged replay controls](./README.md#performance-acceptance-test). Each win requires both a lower p50 and a lower p95 for that case. A repeated win must pass in both rounds.

| Driver | First | Repeat | Same cases won twice |
| --- | ---: | ---: | ---: |
| Full, in memory | [23/40](./resume-queue-1.json) | [23/40](./resume-queue-2.json) | **22/40** |
| Preview worker, in memory | [38/40](./transition-queue-1.json) | [38/40](./transition-queue-2.json) | **37/40** |
| Preview worker, WAL FULL file reopen | [2/6](./reopen-queue-1.json) | [2/6](./reopen-queue-2.json) | **2/6** |

The full runtime won twice on pure dispatch from five steps with reused SQL and from 250 steps with cleared SQL. Ordinary dispatch won twice from 100 steps with reused SQL and from 250 with cleared SQL. With cleared statements and one prior step the ordinary median was 425.0 and 416.8 µs against replay's 112.8 and 111.9 µs. That gap remains despite the lower promise count. In a separate instrumented profile before these edits, SQLite preparation alone took a median 298 µs of a 584 µs wake.

The worker won 38 cases twice, with 37 wins in common. All 20 pure cases passed in both rounds. Three ordinary cases missed at least once.

| SQL, prior steps | First Premier vs replay p50 / p95, µs | Repeat Premier vs replay p50 / p95, µs |
| --- | ---: | ---: |
| reused, 5 | 88.6 / 138.4 vs 118.9 / 134.1 | 97.6 / 151.1 vs 156.7 / 219.3 |
| cleared, 1 | 111.5 / 147.1 vs 107.8 / 169.4 | 112.3 / 343.9 vs 108.7 / 175.4 |
| cleared, 5 | 111.6 / 128.9 vs 119.2 / 129.4 | 140.1 / 173.7 vs 123.4 / 195.6 |

On a fresh WAL FULL file both modes beat replay twice at 500 steps. Neither mode won at one or five. Ordinary dispatch at one prior step took 2.787 / 3.329 ms against 2.060 / 2.978 ms in the first round and 2.255 / 2.794 ms against 1.598 / 3.126 ms in the second. There are 15 samples in each file case, making p95 the maximum. The file control persists its event and receipt together after the callback, while ordinary Premier persists intent before calling and completion afterwards. No provider network time is included.

### Effect of the code change

The [first paired comparison](./queue-pair-1.json) and [repeat](./queue-pair-2.json) alternate `31271a7` and `6bf512c` with one prior step and identical compiler output. Each uses 256 pairs after 32 warmups in memory and 64 pairs after eight warmups on file reopen. The paired saving is the median of each old time minus its matching new time. A positive value favors the new build. It can differ from the change in marginal medians.

| Driver, SQL, dispatch | First p50 / p95, µs | Repeat p50 / p95, µs | Paired saving, µs |
| --- | ---: | ---: | ---: |
| Full, reused, pure | 110.6 / 159.2 → 109.8 / 162.7 | 115.6 / 172.7 → 116.0 / 163.1 | 0.8 / -0.5 |
| Full, reused, ordinary | 295.0 / 380.1 → 289.6 / 405.4 | 326.1 / 411.1 → 322.9 / 417.1 | 2.6 / 2.7 |
| Worker, reused, pure | 72.0 / 107.7 → 71.9 / 112.0 | 109.1 / 133.8 → 110.0 / 142.3 | 0.0 / -1.2 |
| Worker, reused, ordinary | 93.2 / 150.6 → 92.6 / 152.1 | 94.0 / 138.8 → 93.8 / 139.0 | 0.8 / 0.1 |
| Full, cleared, pure | 226.3 / 319.1 → 225.2 / 319.2 | 225.5 / 343.4 → 226.1 / 346.0 | 0.1 / -0.9 |
| Full, cleared, ordinary | 525.5 / 759.7 → 545.7 / 746.9 | 430.6 / 640.0 → 427.8 / 577.8 | 2.4 / 1.7 |
| Worker, cleared, pure | 80.8 / 131.2 → 80.9 / 134.8 | 81.9 / 147.2 → 84.0 / 143.1 | 0.1 / -0.9 |
| Worker, cleared, ordinary | 108.4 / 172.6 → 108.1 / 158.2 | 109.8 / 160.8 → 110.1 / 164.0 | 0.3 / -0.5 |
| Full, reopen, pure | 2316.2 / 2941.9 → 2365.3 / 2973.0 | 2197.4 / 3001.4 → 2235.4 / 2809.9 | -20.6 / -15.9 |
| Full, reopen, ordinary | 3020.6 / 3938.4 → 3023.5 / 3898.8 | 2928.4 / 3636.7 → 2913.0 / 3500.1 | 26.2 / 22.2 |
| Worker, reopen, pure | 1936.8 / 3571.2 → 2008.6 / 2511.6 | 1609.0 / 2098.9 → 1646.8 / 2214.7 | -51.0 / -51.4 |
| Worker, reopen, ordinary | 2478.9 / 4580.4 → 2499.1 / 3650.1 | 2515.6 / 3046.6 → 2576.3 / 2985.7 | 45.1 / 9.5 |

The full runtime registers an execution queue entry before starting prepared work, releases waiters even if completion fails and avoids copying an owned row twice. A [separate count](./queue-promises.json) using Node async hooks recorded **34 → 30 promise initializations** per ordinary in-memory resume and **30 → 26** on reopen. Counts were unchanged on pure paths and the worker. No instrumented times enter these comparisons. The [interrupted completion test](../tests/e2e/runtime/terminal-step.test.ts) queues a second turn during a live provider call and verifies that recovery uses the committed receipt.

For ordinary full-runtime dispatch the paired medians improved in both rounds in all three modes. Reused SQL p95 regressed twice, and the first cleared SQL median rose despite positive paired savings. Pure full-runtime dispatch bypasses this queue and still showed movement, including two slower file medians. The worker experiment wrote ASCII keys directly. It showed no consistent advantage with cleared statements and the pure file path cost about 51 µs at the paired median in each round. We reverted that encoder edit after the two rounds and kept the boundary tests. The two worker reports above describe the experiment. The full-runtime queue change remains in place.

A separate exploratory file layout test rotated 72 samples per variant after 12 warmups. Using SQLite [WITHOUT ROWID](https://sqlite.org/withoutrowid.html) for events alone or for events and state reduced the WAL by 4,120 bytes but raised the median at all three payload sizes. With 64 KiB of padding the medians were 3.305 ms for the original, 3.465 ms for events and 3.334 ms for both. The stored schema remains unchanged.

```sh
node benchmarks/wake-comparison.ts --queue
node benchmarks/wake-comparison.ts --queue --promises
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-queue-1.json benchmarks/resume-queue-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-queue-1.json benchmarks/transition-queue-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-queue-1.json benchmarks/reopen-queue-2.json
```

## Worker validation and portability

The worker at `3166c20` accepts SDK binary data from another JavaScript context while keeping the returned value independent of the SDK buffer. Node's [binary type checks](https://nodejs.org/api/util.html#utiltypesisuint8arrayvalue) replace the same-context constructor check. The worker also shares integer validation for deadlines, step limits and retry settings. The [full runtime measurements](#replay-after-the-checkpoint-changes) still apply to its unchanged code at `a584438`.

| Default worker against replay | First | Repeat | Same cases won twice |
| --- | ---: | ---: | ---: |
| In-memory SQLite | [39/40](./transition-validation-1.json) | [39/40](./transition-validation-2.json) | **39/40** |
| WAL FULL file reopen | [0/6](./reopen-validation-1.json) | [0/6](./reopen-validation-2.json) | **0/6** |

A win requires a lower median and p95 in both fixed rounds. Each in-memory case used five warmups and 35 measurements. The only miss in either round was **one prior step, ordinary dispatch, cleared SQL**. Premier took 112.3 / 149.0 µs against replay's 110.4 / 142.9 µs, then 113.5 / 164.3 µs against 108.7 / 151.4 µs. At 10,000 prior steps in this mode, Premier took 0.175 / 0.261 ms and 0.188 / 0.281 ms against replay's 14.50 / 31.14 ms and 18.18 / 39.29 ms.

With a fresh file per request, both modes beat replay at the median after 500 prior steps but lost p95. The ordinary one-step median was 2.251 ms in both rounds against 1.715 and 2.059 ms. Reopen uses 15 samples after two warmups, so p95 is the slowest observation. The ordinary one-step p95 rose from 5.51 to 13.24 ms for Premier and 3.76 to 15.58 ms for replay. The measurements do not identify the cause of those spikes.

The [first paired comparison](./validation-pair-1.json) and [repeat](./validation-pair-2.json) alternated `a584438` with `3166c20` on identical StepChain output, using 256 pairs in memory and 64 on file reopen. The compatibility change **added 0.2–1.4 µs** at the paired median in memory. Ordinary reopen saved 98.2 µs in the first round and cost 42.7 µs in the repeat. The higher win count against replay does not establish that the compatibility change improved performance. Across all four worker matrices spanning these two revisions, 35 cases beat replay at both percentiles every time.

Run `node benchmarks/wake-comparison.ts --validation` for the paired comparison with `a584438`. The [replay controls](./README.md#performance-acceptance-test) use separate processes and the default store. Both strict checks below exit nonzero on these reports.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-validation-1.json benchmarks/transition-validation-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-validation-1.json benchmarks/reopen-validation-2.json
```

## Checkpoint decoding and retry recovery

Revision `a584438` keeps small records containing booleans, null and undefined on the bounded CDE reader. A pending step saves a null result slot. Previously the reader restarted the entire decode on that field. Flat checkpoint records now avoid allocating an identity set. The full runtime uses separate index lookups for active statuses so SQLite can skip building a temporary table. The adapter still records an intent before calling an ordinary provider.

The [retry test](./retry-recovery.ts) starts a payment, fails the first attempt, then switches worker revisions before delivering its due alarm. It checks both upgrade directions between `ab5664f` and `a584438`, the pending intent, exact alarm, two attempts with one key, receipt, completed result and cleared deadline. The timer starts at construction of the second worker and includes alarm delivery, the successful local callback and the SQLite transaction that stores the result in memory. A separate decode measurement averages 64 reads of the actual 367-byte checkpoint. The payload includes all four simple values. Provider wait time and disk sync are outside this test.

Each cache mode used 50 warmup pairs and 400 alternating measured pairs per round. Values are p50 / p95 in µs.

| Operation | SQL | Before | After | Before repeat | After repeat |
| --- | --- | ---: | ---: | ---: | ---: |
| Decode | Reused | 8.20 / 13.65 | 4.83 / 8.61 | 6.52 / 12.30 | 4.02 / 7.92 |
| Decode | Cleared | 6.78 / 13.68 | 4.11 / 8.41 | 6.48 / 13.18 | 3.95 / 8.15 |
| Retry | Reused | 81.00 / 133.00 | 75.90 / 131.90 | 66.20 / 122.50 | 62.80 / 123.70 |
| Retry | Cleared | 128.00 / 236.70 | 118.10 / 226.70 | 120.40 / 223.90 | 113.80 / 230.60 |

Decode p50 fell by 38–41%. End-to-end retry p50 fell by 5–8%. Retry p95 increased on the repeat by 1.2 µs with reused SQL and 6.7 µs with cleared SQL. All [first](./retry-recovery-1.json) and [repeat](./retry-recovery-2.json) observations are retained. SQL cache state applies to retry, while the isolated decode uses no SQL.

A separate [one-step comparison](./wake-comparison.ts) alternated the same revisions with the same StepChain compiler output. In memory the full runtime uses the test harness's eviction and event delivery. On disk it includes opening the file, restoring the scheduler and calling `dispatchAndDrive`. The preview worker constructs a new driver in both cases. This compares revisions within a mode. The replay matrix below has separate timing boundaries.

In the [first](./wake-pair-1.json) and [second](./wake-pair-2.json) rounds, both percentiles improved for the full runtime in all four in-memory cases. With ordinary dispatch and cleared SQL, p50 / p95 fell from 458.5 / 739.5 to 443.8 / 722.2 µs, then from 438.4 / 634.6 to 430.7 / 560.9 µs. The preview worker improved both percentiles twice only for ordinary dispatch with reused SQL. No file mode improved both twice. The ordinary worker's paired median on file reopen got **slower** by 93.1 and 15.7 µs. These diagnostic reports store rounded summaries of 256 pairs after 32 warmups in memory and 64 pairs after eight warmups on disk. The retry reports retain the raw samples.

Run in a checkout containing `ab5664f` with the compiler pinned as above. Save each report before repeating in a fresh process. The one-step runner checks the emitted SHA-256 against the original fixture. Both scripts load historical sources from Git and share unchanged dependencies with the working tree.

```sh
node benchmarks/retry-recovery.ts
node benchmarks/check-retry.ts benchmarks/retry-recovery-1.json benchmarks/retry-recovery-2.json
node benchmarks/wake-comparison.ts
```

### Replay after the checkpoint changes

The two fixed rounds kept the existing replay handler, ordinary stores, compiler and cache clearing behavior. Each in-memory case uses 35 measurements after five warmups. Each WAL FULL reopen case uses 15 after two. With 15 measurements nearest-rank p95 is the maximum. Each win requires strictly lower p50 and p95 in both rounds for the same case.

| Test | First | Repeat | Repeatable wins | Previous study |
| --- | ---: | ---: | ---: | ---: |
| Full runtime | [23/40](./resume-wake-1.json) | [25/40](./resume-wake-2.json) | **23/40** | 23/40 |
| Preview worker | [37/40](./transition-wake-1.json) | [37/40](./transition-wake-2.json) | **35/40** | 38/40 |
| Preview worker, file reopen | [1/6](./reopen-wake-1.json) | [0/6](./reopen-wake-2.json) | **0/6** | 0/6 |

The full runtime won from 5 prior steps on the pure final path with reused SQL, 100 with cleared SQL, 50 on ordinary dispatch with reused SQL and 500 on ordinary dispatch with cleared SQL. The last case at one prior step took 466.7 / 696.3 µs and 418.8 / 455.2 µs. Replay took 120.3 / 201.9 and 112.1 / 156.8 µs. By 10,000 prior steps the same full path took 480.5 / 683.8 and 477.4 / 724.3 µs against 14.91 / 26.33 and 14.67 / 27.93 **ms** for replay.

The preview worker beat replay at p50 in 39/40 cases and at p95 in 36/40 across both runs. Only ordinary cleared SQL at one prior step lost the median, by 2.0 and 0.6 µs. The four other misses were all at p95, on different cases between rounds. The [previous study](#default-stores-against-replay) used separate processes at an earlier time. Use the within-process comparison above to assess a revision, since the replay times also vary.

A candidate SQLite layout combined the event and step tables into a single history table with a record kind. It inserted the event and intent together, retained the independent receipt commit, and checked duplicate-event and duplicate-step rollback. The scratch probe used two alternating rounds with the same one-step workload. On ordinary dispatch it saved 34.6 and 67.5 µs at the paired median on file reopen, but added 6.4 and 5.8 µs with reused statements and 2.6 and 2.2 µs with cleared statements. We kept the existing schema. A migration would also affect direct table readers and triggers.

These checks fail until every case beats replay. The verifier rejects changed workload, environment or compiler metadata.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-wake-1.json benchmarks/resume-wake-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-wake-1.json benchmarks/transition-wake-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-wake-1.json benchmarks/reopen-wake-2.json
```

## Concurrent SQLite approvals

At `dc43eb1`, the preview worker can group writes from independent executions on **one** SQLite connection. For simultaneous approvals, a group of up to 32 intents commits before any of their providers run. A later group commits the receipts. The provider still needs a stable idempotency key if it accepts a request and the worker stops before persisting the result.

The [runner](./group-commit.ts) compares the ordinary store with `createGroupedSqliteTransitionStore`. Each trial uses a new WAL file with exclusive ownership and `synchronous=FULL`. It parks all executions on the ordinary store, closes the file and reopens it **before** timing. The timer covers issuing approvals, a local increment for each and returning completed results. The ordinary store reopens the file afterward to check keys, events, receipts, versions, results and deadlines. A separate pass counts write transactions and checks the committed intent outside a transaction at every provider call.

Each round alternated order for 20 measured pairs after four warmups per width. Times below are per-request p50 and p95 in milliseconds. The rates divide all measured completions by the sum of the burst durations, from release to the last response. They exclude parking, opening and verification. Adjacent requests in a burst share the same disk work.

| Concurrent | Outer commits per burst | Default, first | Grouped, first | Default, repeat | Grouped, repeat | Throughput ratio first / repeat |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2 → 2 | 1.821 / 2.146 | 1.938 / 2.139 | 1.964 / 2.105 | 1.895 / 2.228 | 0.965× / 0.999× |
| 8 | 16 → 2 | 8.248 / 9.442 | 2.479 / 2.786 | 7.171 / 8.723 | 1.890 / 2.661 | 3.26× / 3.50× |
| 32 | 64 → 2 | 25.357 / 56.641 | 2.878 / 5.697 | 24.029 / 26.295 | 2.840 / 3.851 | 9.29× / 7.93× |
| 128 | 256 → 8 | 115.181 / 125.593 | 11.793 / 13.557 | 133.181 / 222.307 | 11.441 / 17.178 | 9.60× / 10.56× |

The [first report](./sqlite-guarded-1.json) and [repeat](./sqlite-guarded-2.json) include all request timings. Grouping improved both percentiles at 8, 32 and 128. At 1, throughput fell 3.5% and 0.1%. Keep the default for sparse arrivals. Slow remote calls can spread out receipts and shrink the groups. These measurements say nothing about sustained arrival rates or multiple writers.

[Earlier measurements](./sqlite-group-1.json) and their [repeat](./sqlite-group-2.json) preceded the changes to rollback failure handling and input snapshots. Their rate ratios at 8, 32 and 128 were 3.47× / 3.49×, 7.55× / 8.06× and 10.03× / 10.16× respectively. Throughput fell 3.3% / 1.7% at 1. These results are separate from the table. [SQLite savepoints](https://www.sqlite.org/lang_savepoint.html) are provisional until the outermost commit. The [fault tests](../packages/runtime/test/sqlite-group.test.ts) cover failure to release the group, isolated item rollback and a failed rollback that must abort all members.

Run `node benchmarks/group-commit.ts` twice and save `target/benchmarks/group-commit.json` under a different name after each run. Recompute percentiles, commit counts and rates from a pair with the following command.

```sh
node benchmarks/check-group.ts benchmarks/sqlite-guarded-1.json benchmarks/sqlite-guarded-2.json
```

### Single requests on the default stores

A separate [one-step comparison](./group-pair.json) alternated `927a88f` and `dc43eb1` in the same process, with the same compiled module. It used 256 pairs after 32 warmups in memory and 64 pairs after eight warmups on file reopen. Grouping was disabled. There is no consistent latency improvement. On the full runtime with reused SQL, ordinary p50 / p95 rose from 223.1 / 346.5 µs to 230.3 / 369.5 µs. Reopening the ordinary preview worker rose from 2.529 / 3.010 ms to 2.587 / 3.084 ms. The file results varied, with the pure preview p95 falling from 5.828 to 5.268 ms.

Two isolated experiments also stayed out of the runtime. In two runs of 256 alternating pairs on the one-prior-step ordinary worker, a view with an `INSTEAD OF INSERT` trigger saved 7.6 and 6.5 µs at the paired median on reused statements, but **added** 10.4 and 14.5 µs on cleared statements. The table schema and conflict handling would also need changes. Replacing the small-record encoder's identity set with a linear array saved 1 and 3 µs at the paired median on cleared statements. The cost grows quadratically with the number of objects. A separate variant capped at 12 objects exceeded the existing gzip limit.

### Default stores against replay

The two fixed rounds at `dc43eb1` use the original fixture and the ordinary stores. The `grouped` filenames identify the revision under test. The opt-in grouped store is disabled. Only cases beating replay at both p50 and p95 in **each** round count. Each matrix case uses five warmups and 35 measurements. Reopen uses two warmups and 15 measurements, so its nearest-rank p95 is the maximum.

| Test | First | Repeat | Same cases won in both |
| --- | ---: | ---: | ---: |
| Full runtime | [23/40](./resume-grouped-1.json) | [23/40](./resume-grouped-2.json) | **23/40** |
| Preview worker | [39/40](./transition-grouped-1.json) | [38/40](./transition-grouped-2.json) | **38/40** |
| Preview worker, file reopen | [1/6](./reopen-grouped-1.json) | [1/6](./reopen-grouped-2.json) | **0/6** |

The full runtime won from five prior steps with the pure final evaluator and reused SQL, 100 with cleared SQL, 100 with ordinary reused SQL and 250 with ordinary cleared SQL. At one prior step with ordinary cleared SQL, the repeat took 429.1 / 504.9 µs against 109.5 / 143.5 µs. The unchanged full matrix still has a large short-history gap.

The preview worker missed ordinary delivery with cleared SQL at one and five prior steps. At one, the first p50 / p95 was 108.6 / 137.7 µs against 108.0 / 151.4 µs. The repeat was 114.2 / 175.8 µs against 111.0 / 156.4 µs. At five the repeat p95 was 146.1 µs against 141.0 µs. Reopening a WAL FULL file won only at 500 steps, ordinary in the first round and pure final in the second. No file case passed both times.

A later [paired check](./owned-pair.json) covers the adapter guard at `3ac77b1` that rejects host-owned transactions. Paired median differences ranged from 1.3 µs slower to 1.2 µs faster in memory. The ordinary preview worker on file reopen moved from 2.101 / 2.521 ms to 2.080 / 2.624 ms. This is a correctness change. The full matrices above predate this guard.

The strict checks below return a failing exit status for these reports. The [verifier](./repeat-resume.ts) also checks workload, compiler and generated module identity.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-grouped-1.json benchmarks/resume-grouped-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-grouped-1.json benchmarks/transition-grouped-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-grouped-1.json benchmarks/reopen-grouped-2.json
```

## Consecutive calls with discarded results

An awaited step may have a durable effect even if the application ignores its return value. The compiler now marks adjacent static callbacks in that case. On eligible full cells, the event commits with the first intent, then each receipt commits with the next intent. The final receipt commits with completion. An aborted next intent preserves the prior receipt. [Recovery tests](../tests/e2e/runtime/discarded-dispatch.test.ts) also cover cancellation, replaying a pending key after eviction, and a still-live event in the preview worker.

The [comparison](./dispatch-comparison.ts) keeps the event live through three or eight callbacks, discards all intermediate results and returns the final value. Both variants use one compiled module. The control removes only the dispatch hints. The previous compiler emitted zero hints in these two workflows. Its replay plan and generated step function match the new compiler. Every trial verifies the event, every stored result, unique provider keys, execution status and alarm. Counts come from a separate untimed pass.

| Full cell, ms | Calls | First control p50 / p95 | First enabled | Repeat control p50 / p95 | Repeat enabled |
| --- | ---: | ---: | ---: | ---: | ---: |
| Reused SQL | 3 | 0.637 / 1.033 | 0.545 / 0.767 | 0.589 / 0.870 | 0.493 / 0.750 |
| Cleared SQL | 3 | 0.820 / 1.287 | 0.720 / 1.075 | 0.796 / 1.151 | 0.673 / 0.964 |
| WAL FULL reopen | 3 | 6.295 / 7.320 | 4.727 / 5.527 | 5.280 / 6.754 | 3.941 / 4.799 |
| Reused SQL | 8 | 1.101 / 1.678 | 0.908 / 1.316 | 0.886 / 1.368 | 0.749 / 1.257 |
| Cleared SQL | 8 | 1.595 / 2.080 | 1.378 / 1.724 | 1.169 / 1.882 | 0.990 / 1.629 |
| WAL FULL reopen | 8 | 9.472 / 11.497 | 6.465 / 8.090 | 8.710 / 10.968 | 6.166 / 8.824 |

Both percentiles improved in all six cases in the [first run](./dispatch-discarded-1.json) and [repeat](./dispatch-discarded-2.json). Three callbacks took four write commits instead of eight. Eight took nine instead of eighteen. Both lengths saved three SQL calls. These in-process increments have no network delay. They measure the cost of dispatch and persistence. The original 40-case fixture uses the final step result and its emitted module hash is unchanged. The [latest fixed rounds](#default-stores-against-replay) measure that fixture separately.

Run `node benchmarks/dispatch-comparison.ts --discarded` twice in separate processes, saving each JSON report from stdout. Each in-memory case alternates 160 measured pairs after 16 warmups. Reopen uses 48 after eight warmups and includes opening the database. The timed interval ends when `dispatchAndDrive` returns. The runner reopens the file again outside timing to verify durable state.

## Deferred exclusion checks

Revision `d65ff47` lets SQLite look up the execution and root fiber by primary key before checking for queued events, children, detached compensation and buffered schedules. A [lazy SQL CASE](https://www.sqlite.org/lang_expr.html#the_case_expression) keeps those checks conditional on the wait being eligible. The [rollback and delivery tests](../tests/e2e/runtime/wait-eligibility.test.ts) exercise all four exclusions. The eight and 14 statement limits and the commit boundaries are unchanged. Revision `1dede09` also shares the CDE byte comparator in the preview worker and reduces the cost of [PostgreSQL checkpoints](./engines/README.md#postgresql-checkpoint-cost). The PostgreSQL optimization does not apply to the SQLite rows below.

The [one-step comparison](./guard-pair.json) alternated `3ab0fbd` and `1dede09` with one compiled module. In-memory rows used 32 warmups and 256 measured pairs. File reopen used eight warmups and 64 pairs. The last column is the median of paired differences. Negative values mean the new code took longer. The runner initially labeled the current checkout with the previous experiment's revision. The report records the metadata correction. All timings are unchanged.

| Full runtime, µs | Previous p50 / p95 | Current p50 / p95 | Median time saved per pair |
| --- | ---: | ---: | ---: |
| Final, reused | 101.4 / 155.1 | 101.4 / 168.4 | -0.4 |
| Ordinary, reused | 226.1 / 362.4 | 225.8 / 359.3 | -0.5 |
| Final, cleared | 254.5 / 393.2 | 250.1 / 406.9 | 9.2 |
| Ordinary, cleared | 460.2 / 711.7 | 447.9 / 691.5 | 7.4 |
| Final, reopen | 2545.6 / 3486.9 | 2698.9 / 3434.8 | 43.2 |
| Ordinary, reopen | 3272.1 / 4160.6 | 3206.8 / 4093.6 | 138.0 |

Ordinary delivery with cleared statements improved at both percentiles. The final step's p95 worsened with both reused and cleared SQL. Reopening a file showed considerable variation, including a higher median for the final step despite positive paired savings. The [separate instrumented run](./resume-guard-profile.json) measured 344.4 µs of SQL preparation for ordinary cleared delivery at the median, up from 254 µs in the previous profile. Wait admission and the idle check still cost 98.3 and 66.7 µs respectively in that run. The paired improvement is small relative to the remaining gap.

### Two independent rounds

The strict score counts a case only when Premier beats the corresponding replay control at both p50 and p95 in each round. Ties count as misses. The matrix uses five warmups and 35 trials per case. File reopen uses two warmups and 15 trials per case. With only 15 observations the nearest-rank p95 is the maximum. The file run includes opening the SQLite file with WAL and `synchronous=FULL` and reading the response body. Closing and post-run checks fall outside the timer.

| Test | First | Repeat | Won in both |
| --- | ---: | ---: | ---: |
| Full runtime | [22/40](./resume-guard-1.json) | [24/40](./resume-guard-2.json) | **22/40** |
| Preview worker | [38/40](./transition-guard-1.json) | [39/40](./transition-guard-2.json) | **38/40** |
| Preview worker, file reopen | [2/6](./reopen-guard-1.json) | [1/6](./reopen-guard-2.json) | **1/6** |

The preview worker missed ordinary delivery with one prior step and cleared SQL twice. The first p50 / p95 was 113.8 / 156.7 µs versus 112.7 / 157.7 µs for replay. The second was 113.2 / 167.2 µs versus 112.2 / 137.2 µs. At five prior steps the first p95 missed by 0.2 µs, so the repeat win does not count toward the strict score.

With a file reopen, only the final step after 500 prior steps won in both rounds. Ordinary delivery after 500 prior steps won once, then lost at p50 by 24 µs. At one prior step, ordinary delivery took 2.65 and 2.30 ms at the median versus 1.93 and 1.71 ms for replay. The worker commits its intent before calling the provider, while the reference script saves the event and the new result together after the callback.

The full runtime won the same nine final-step cases with reused statements and five with cleared statements in both rounds. Both ordinary modes led at 250, 500, 1,000 and 10,000 prior steps. Reused SQL also won at 50 and 100 steps in the repeat only. With one prior step and cleared statements, ordinary delivery took 437.9 / 571.6 µs against 112.7 / 160.5 µs for replay in the first round, then 558.7 / 589.5 µs against 145.6 / 158.3 µs. Compared with the [previous study](#shared-checkpoint-encoder), both in-memory scores dropped by one repeated win. File reopen held steady. The measurements do not establish a broad improvement.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-guard-1.json benchmarks/resume-guard-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-guard-1.json benchmarks/transition-guard-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/reopen-guard-1.json benchmarks/reopen-guard-2.json
```

The commands above intentionally exit with an error on any loss. The file checker also recomputes percentiles and validates callback counts. See [the separate engine comparisons](./engines/README.md) for caller-visible completion with the local Cloudflare Workflows emulator and two PostgreSQL SDKs.

## Shared checkpoint encoder

Revision `8a745cc` uses the preview worker's bounded encoder in the full runtime. It keeps the STORAGE_LOCAL representation. Explicit byte limits still use the general codec, as do tagged values, shared references, accessors and unsupported shapes. The SQL changes remove whitespace in 46 statements. The call budgets remain eight for a terminal wake and 14 for an ordinary wake.

The [paired comparison](./shared-pair.json) alternated `28fe79a` and `8a745cc` on the same one-step module. Each in-memory row used 32 warmups and 256 pairs. File reopen used eight warmups and 64 pairs. The harness checked results and durable receipts after timing. The signed median difference is computed on paired times. It can differ from subtracting the two marginal medians.

| Full runtime, µs | Before p50 / p95 | After p50 / p95 | Median time saved per pair |
| --- | ---: | ---: | ---: |
| Final, reused | 101.6 / 147.0 | 99.3 / 146.2 | 2.9 |
| Final, cleared | 236.5 / 355.7 | 235.5 / 339.8 | 2.9 |
| Ordinary, reused | 237.1 / 349.8 | 224.7 / 316.2 | 11.4 |
| Ordinary, cleared | 499.7 / 737.9 | 483.5 / 719.3 | 12.4 |
| Final, reopen | 2,873.0 / 3,609.9 | 2,856.1 / 3,249.1 | −28.9 |
| Ordinary, reopen | 3,427.4 / 4,053.7 | 3,459.4 / 4,016.1 | −13.2 |

The faster encoder helped in memory. The paired medians on file reopen regressed slightly. In the [instrumented full runtime](./resume-shared-profile.json), one ordinary wake with cleared statements spent 254 µs at the median on SQL preparation alone. Wait admission took 76.7 µs and the cell idle probe took 47.0 µs. Instrumented timings are diagnostic. These checks cover unrelated pending work, cancellation and recovery.

### Replay results on the same revision

Two independent rounds ran the preview worker, file reopen and full runtime in that order. Each in-memory case used five warmups and 35 measured pairs. File reopen used two warmups and 15 pairs, where p95 is the maximum. The strict score requires p50 and p95 to beat replay in the same case in **both** rounds. All reports are retained.

| Test | Round 1 | Round 2 | Won in both |
| --- | ---: | ---: | ---: |
| Full runtime | [23/40](./resume-shared-1.json) | [23/40](./resume-shared-2.json) | **23/40** |
| Preview worker | [39/40](./transition-shared-1.json) | [39/40](./transition-shared-2.json) | **39/40** |
| Preview worker, file reopen | [1/6](./reopen-shared-1.json) | [2/6](./reopen-shared-2.json) | **1/6** |

- The full runtime won nine terminal cases with reused statements, five terminal cases with cleared SQL, five ordinary cases with reused SQL and four ordinary cases with cleared SQL. With cleared SQL it first led at 100 prior steps on the terminal path and 250 on the ordinary path. The one-step ordinary medians were 573.9 and 460.2 µs against 145.6 and 110.1 µs for replay.
- The preview worker lost the one-step ordinary case with cleared SQL in both rounds. Its p50 / p95 measured 113.9 / 172.3 µs against 110.9 / 155.5 µs, then 115.7 / 165.3 µs against 110.3 / 134.6 µs.
- The only repeated file win was the terminal step after 500 prior steps. Ordinary file reopen with one prior step took 2.09 and 2.46 ms at p50 versus 1.60 and 1.68 ms for replay. The ordinary worker persists an intent before the callback.

A scratch SQLite experiment combined the preview worker's intent insert and conditional receipt update into one guarded UPSERT. In 256 alternating pairs the cleared ordinary median rose from 110.9 to 134.3 µs. The change was discarded. A separate savepoint experiment showed mixed results. We kept the transaction boundaries and existing cache behavior.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-shared-1.json benchmarks/resume-shared-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-shared-1.json benchmarks/transition-shared-2.json
```

The commands fail when any case misses. The [real SDK comparisons](./engines/README.md) run a different workload on local PostgreSQL. Read those results separately.

## Earlier fixed rounds on the same host

At `a32e4bd` we ran two rounds, each in this order. We measured a new preview worker on an open SQLite store, the preview worker reopening a WAL file with FULL synchronization, then the full runtime after simulated eviction. No other benchmarks ran concurrently. Each matrix used the same ten history counts and the original replay implementation. A case passes only if p50 and p95 are both strictly lower. The last column requires the **same case** to pass in both rounds.

| Test | Round 1 | Round 2 | Passed both |
| --- | ---: | ---: | ---: |
| Full runtime | [23/40](./resume-records-1.json) | [22/40](./resume-records-2.json) | **22/40** |
| Preview worker | [39/40](./transition-records-1.json) | [38/40](./transition-records-2.json) | **38/40** |
| Preview worker, file reopen | [2/6](./reopen-records-1.json) | [2/6](./reopen-records-2.json) | **2/6** |

| In-memory matrix | Final, reused | Final, cleared | Ordinary, reused | Ordinary, cleared |
| --- | ---: | ---: | ---: | ---: |
| Full runtime, passed both | 9/10 | 5/10 | 5/10 | 3/10 |
| Preview worker, passed both | 10/10 | 10/10 | 9/10 | 9/10 |

- The preview worker's one-step ordinary resume with cleared SQL took 114.6 / 124.6 µs in round one versus replay at 111.3 / 133.5 µs. In round two it took 112.8 / 161.0 µs versus 110.2 / 153.1 µs. At five steps with reused SQL the second round missed at p95 by 4.7 µs. Both rounds used five warmups and 35 pairs per case.
- The full runtime's corresponding one-step cleared medians were 441.7 and 457.6 µs. The [one-step profile](./resume-records-profile.json) measured 245.4 µs of preparation at the median, including 75.0 µs on wait admission and 47.1 µs on the idle check. Its checks cover buffered schedules, competing work, children and compensation. The preview worker has a smaller feature set.
- Both file runs beat replay only at 500 prior steps, once per driver. At one step the ordinary worker took 2.22 and 2.15 ms at the median versus 1.57 and 1.55 ms. Each reopen case has 15 pairs, so p95 is the slowest sample. The ordinary worker commits intent before the provider call. Replay commits after the callback.

The runtime shares one parameterized tenant and operating-mode read, and the idle probe stops after the first match. The small-record reader and the preview worker's bounded encoder retain the existing CDE storage format. Node can resolve all three transition tables and their due index on reopen without issuing schema writes. The current compiler emitted the same module as the earlier matrix. These observations include host variability and cannot attribute any change in win count to a single edit.

### Check repeated results

Run `node benchmarks/run.ts --transition-matrix`, `node benchmarks/worker-reopen.ts` and `node benchmarks/run.ts --resume-matrix --require-wins` in each round. Copy each JSON from `target/benchmarks/` before the next round. The full gate writes its report before exiting with an error on a latency miss. Validate all collected matrices with the [repeat checker](./repeat-resume.ts). Both commands below intentionally exit nonzero on the recorded losses.

```sh
node benchmarks/repeat-resume.ts --require-wins benchmarks/resume-records-1.json benchmarks/resume-records-2.json
node benchmarks/repeat-resume.ts --require-wins benchmarks/transition-records-1.json benchmarks/transition-records-2.json
```

The checker requires distinct dates, identical environment and compiler metadata, matching emitted code and optimization flags, all 40 cases and the original trial counts. It cannot establish that two files came from independent runs or that a machine was idle. Keep every run in a prespecified series.

## Earlier single-run results

At `23dbf24` the [full runtime](./resume-evictions.json) won **21 of 40** and the [preview worker](./transition-bindings.json) won **39 of 40** against local SQLite replay. Both the median and p95 must be strictly lower. The [previous full run](./resume-startup-matrix.json) won 21 and the [previous worker run](./transition-startup-matrix.json) won 37. These are individual observations, not evidence that the two extra wins are repeatable. Each case has five warmups and 35 measured pairs. The compiler and emitted module hashes match across all four reports.

| Driver | Final, reused | Final, cleared | Ordinary, reused | Ordinary, cleared |
| --- | ---: | ---: | ---: | ---: |
| Full runtime | 9/10 | 5/10 | 4/10 | 3/10 |
| Preview worker | 10/10 | 10/10 | 10/10 | 9/10 |

The worker's remaining miss was ordinary dispatch at one prior step with cleared statements. Its p50 / p95 was 121.6 / 206.3 µs versus 111.8 / 200.4 µs for replay. The full runtime took 462.0 / 714.7 µs in that case versus 113.1 / 204.9 µs for its own replay sample. At 100 prior steps with reused statements the full runtime led at the median but missed at p95. At 250 with cleared statements it missed at the median but led at p95.

The [combined dispatch profile](./resume-evictions-profile.json) measured 256.7 µs of preparation at the median for ordinary dispatch with cleared SQL. The wait admission and idle checks accounted for 73.9 and 48.4 µs respectively. With reused SQL, preparation happens when parking. The full runtime uses 14 calls and checks cancellation, buffered schedules, other fibers and pending work. The preview worker uses six calls and supports a narrower workflow model. Instrumented times overlap. The [previous profile](./resume-fused-profile.json) used the same combined dispatch path.

### Repeated evictions on Node

Node 24.22.2 [copies the async context map](https://github.com/nodejs/node/blob/v24.22.2/lib/internal/async_context_frame.js) when [entering and leaving a scope](https://github.com/nodejs/node/blob/v24.22.2/lib/internal/async_local_storage/async_context_frame.js). A per-cell key can survive with an undefined value in the caller's context. In a diagnostic loop with 400 one-step cells, each started, evicted, resumed and closed in sequence, the old context grew from 83 keys after 80 cells to 403 after 400. Sharing one key across cells held it at four, including a diagnostic key. Each scope is still associated with the cell's instance epoch. The [regression tests](../tests/e2e/runtime/hydration-admission.test.ts) check key reuse and memory accounting when two cells share an execution ID. This fixes context growth in a long-lived process. The full replay win count stayed flat.

### Effect after a wait that discards its payload

The compiler can now give the full runtime a dispatch hint for `await ctx.waitEvent("gate", "go")` immediately followed by a static step. It emits a null event slot only when the workflow ignores the result. The runtime still persists the consumed event, a recovery alarm and the intent before calling the provider. A missing slot without that compiler hint takes the general path.

Run `node benchmarks/bare-wait.ts` for the [paired experiment](./bare-wait.json). It alternates the same compiled module with the hint enabled and disabled, using 24 warmups and 120 measured pairs per cache mode. Each sample includes simulated eviction through event delivery and one asynchronous provider call. The checks cover the returned value, provider key, receipt, consumed event and alarm. The [recovery tests](../tests/e2e/runtime/dispatch-recovery.test.ts) also interrupt the turn after admission and cancel before dispatch.

| SQL cache | Generic p50 / p95, ms | Compiled p50 / p95, ms | SQL calls |
| --- | ---: | ---: | ---: |
| Reused | 0.595 / 0.898 | 0.284 / 0.463 | 25 → 14 |
| Cleared | 0.883 / 1.319 | 0.502 / 0.757 | 25 → 14 |

This experiment used a newer compiler than the matrices above. The matrix workflow reads the event payload and already qualified for dispatch. This expansion does not add any matrix wins.

### Preview worker on persistent SQLite

`node benchmarks/worker-reopen.ts` opens a new file connection for each phase and verifies WAL, FULL synchronization and exclusive locking. Both sides use the same [workflow](./host-workflow.ts) and the Node host's [existing replay handler](./hosts-cell.ts). The timer starts before opening the parked database and ends after reading the response body. Close and verification are outside timing. Another reopen verifies the persisted result. A separate diagnostic pair counts callbacks. The two engines alternate order over two warmups and 15 measured pairs per case.

The worker won **2 of 6** in the [first run](./worker-reopen-first.json) and **1 of 6** in the [repeat](./worker-reopen.json). No case won at both percentiles in both runs. The repeat had much higher tail latency. With 15 samples nearest-rank p95 is the largest sample, so these tails are sensitive to individual stalls.

| Driver | Prior steps | Worker first | Replay first | Worker repeat | Replay repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pure final | 1 | 1.677 / 1.913 | 1.517 / 1.844 | 1.936 / 5.623 | 2.227 / 9.422 |
| Pure final | 5 | 1.787 / 2.286 | 1.600 / 2.174 | 2.156 / 5.232 | 1.905 / 7.400 |
| Pure final | 500 | 1.782 / 2.149 | 2.258 / 2.880 | 2.503 / 7.237 | 2.471 / 7.459 |
| Ordinary | 1 | 2.147 / 3.018 | 1.584 / 3.087 | 2.485 / 6.778 | 1.960 / 12.819 |
| Ordinary | 5 | 2.125 / 2.579 | 1.560 / 1.802 | 3.247 / 8.951 | 1.957 / 6.496 |
| Ordinary | 500 | 2.196 / 2.664 | 2.278 / 3.120 | 2.921 / 5.924 | 2.404 / 5.340 |

Each pair is p50 / p95 in milliseconds. The ordinary path persists intent before dispatch, then commits the provider receipt with the result. Replay executes the callback before committing the event and result together. The pure final path needs one commit. No hosted provider was measured.

### Starting a new workflow

Run `node benchmarks/transition-start.ts` for a [paired startup comparison](./transition-start.json). It toggles the store's atomic-start capability in the same worker, alternates order for 20 warmup and 100 measured pairs per workload, and verifies results, intent keys, receipt data and the initial version. SQLite used one open disk file with WAL and FULL synchronization. The local provider returns immediately.

| Initial workload | Durable writes before → after | Median before → after | p95 before → after |
| --- | ---: | ---: | ---: |
| Park on an event | 2 → 1 | 0.635 → 0.332 ms | 0.844 → 0.503 ms |
| Complete one provider step | 3 → 2 | 1.047 → 0.750 ms | 1.319 → 0.959 ms |

The counts are outer committed operations. A single commit can write several rows. The built-in stores insert version one with its first checkpoint, optional deadline and first intent. Existing rows reject conditional creation. The provider still runs outside the transaction after its intent commits. PostgreSQL 17 and DynamoDB Local passed the same creation and collision checks. Only SQLite was timed for startup.

The [DBOS and self-hosted Workflow comparisons](./engines/README.md) measure a separate warm PostgreSQL approval workload. They describe the different delivery contracts and include each pair of raw samples.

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
