# Premier Benchmark Suite

Reproducible local benchmarks measuring Premier's shipped Rust compiler (`premier-compile`), `@premierdev/core`, `@premierdev/runtime`, `@premierdev/cde`, and `@premierdev/testing` (`node:sqlite` + real `simulateEviction` cold starts).

## Current local evidence

[Literal retry policies](./portable-worker.md#starting-steps-with-literal-retry-policies) improved all six paired start comparisons at both percentiles twice. With eight first-attempt successes, file commits fell from 34 to nine and median latency fell 60–63%. These measurements exclude backoff and reopen.

The [Windows preview worker at `2ced4da`](./portable-worker.md#versioned-events-and-cold-controls-at-2ced4da) won **38/40** on open stores and **1/6** on file reopen at p50 and p95 in both rounds. [Versioned wait delivery](./engines/README.md#versioned-approvals-on-postgresql) reduced PostgreSQL requests from three to two with a local copy. On loopback with no simulated delay, the delivery median improved 15–19%. Active p95 increased with sixteen prior steps.

The [Windows preview worker at `87b1c54`](./portable-worker.md#unchanged-replay-controls) won **39/40** cases in memory and **0/6** on file reopen at both percentiles twice. [Large captures](./portable-worker.md#comparing-the-worker-revisions) resumed 12–14% sooner at the median in memory. The small cleared-SQL median and file p95 regressed. [Replay with a durable intent](./portable-worker.md#what-the-intent-costs-on-file-reopen) still led Premier by 0.22–0.27 ms at one prior step on file.

[Where Premier can gain time](./execution-model.md) connects the real engine comparisons, compiler and storage changes, and remaining cold-resume costs. [First intent at creation](./portable-worker.md#first-intent-at-creation) removed two durable commits from eligible starts and improved p50 and p95 in all six cases twice. A separate [SQLite experiment](./portable-worker.md#recording-the-absence-of-secondary-work) slowed reused statements and stayed outside the runtime.

The [Windows full runtime](./portable-worker.md#isolated-eviction-against-replay) at `f7edb27` won **20/40** cases at p50 and p95 twice, down from 23/40. In a [separate comparison with the previous Premier code](./portable-worker.md#paired-host-measurements), start plus resume improved on both percentiles in all nine cases twice. On WAL FULL files with a sleeping peer, median resume fell 18–23%. The isolated reused-SQL resume p95 increased. The [compiled ordinary step](./portable-worker.md#paired-cost-of-the-compiler-hint) improved four of six paired resumes across two rounds. The extra win against replay was on the pure path. [Loaded cells](./portable-worker.md#loaded-full-cells-on-windows) improved on ordinary delivery with cleared SQL. The [start-through-completion comparison](./engines/README.md#start-through-completion-on-postgresql) includes all earlier steps. The preview worker finished sooner in 800/800 local PostgreSQL pairs against DBOS and self-hosted Workflow with single-attempt steps.

The [Linux replay matrices](./portable-worker.md#linux-container-on-zeppelin) on zeppelin produced 17/40 repeated wins for the full runtime, 37/40 for the preview worker and 1/6 for the worker on file reopen. The worker won all 40 in-memory medians. Three p95s kept it below the target. A win requires both percentiles to be lower in every round.

A separate [PostgreSQL comparison](./engines/README.md#approval-after-the-postgresql-admission-change) at `436333a` used the real DBOS and Workflow SDKs. The preview worker returned warm approvals sooner in all 800 pairs at zero and 16 prior steps. These tests cover one active workflow on a local database.

## Which benchmark answers which question?

- Use the [replay matrix](#performance-acceptance-test) to track fixed resume costs and the cost of reading longer histories. Replay is a local reference script. It cannot rank products.
- Use the [real-engine comparisons](./engines/README.md) to compare caller-visible behavior. Keep the other SDK's compiler, storage, scheduler and normal recovery path. Reduce the application to a shared workload and verify actual effects.
- Use [persistent host checks](./hosts.md) and [hosted drills](./hosted.md) to test deployment assumptions. A dedicated PostgreSQL container on a workstation does not establish cloud latency or pricing.

The [full-runtime dispatch comparison](./portable-worker.md#consecutive-provider-calls-after-an-event) found repeatable p50 and p95 gains for eight calls after a wait. One-call in-memory medians rose. The [native retry comparison with Workflow](./engines/README.md#native-retries-with-postgresql-world) includes two failed clock checks.

The [resident scheduler comparison](./engines/README.md#notifications-on-a-running-scheduler) held recovery polling at 25 ms. A deadline notification reduced p95 in both rounds on local file SQLite and PostgreSQL, with more scans during measured deliveries. The [HTTP comparison with DBOS](./engines/README.md#retrying-a-rejected-http-request-with-the-scheduler) starts a fresh scheduler per retry. Most alarms were due at startup.

Recent measurements cover [PostgreSQL worker startup](./engines/README.md#postgresql-startup-on-an-existing-schema), [repeated HTTP approvals with DBOS and Workflow](./engines/README.md#repeated-http-approvals), [retrying a rejected request](./engines/README.md#retry-after-a-known-provider-rejection), [a 1% retry workload](./engines/README.md#one-percent-of-approvals-need-a-retry), [retries with PostgreSQL polling](./engines/README.md#discovering-a-retry-through-postgresql), [warm SQLite approvals with Workflow Local World](./engines/README.md#warm-sqlite-approvals), [concurrent approvals with DBOS](./engines/README.md#concurrent-approvals), [grouped PostgreSQL delivery](./engines/README.md#grouping-postgresql-approvals), [approvals at a fixed arrival rate](./engines/README.md#approvals-at-a-fixed-arrival-rate), [SQLite restarts with Workflow Local World](./engines/README.md#sqlite-process-restart) and [recovery when a provider response is lost](./engines/README.md#lost-provider-response). The separate [discarded-result comparison](./portable-worker.md#consecutive-calls-with-discarded-results) measures the compiler's effect on adjacent provider calls in the full runtime.

The [direct start comparison](./portable-worker.md#direct-starts-on-persistent-sqlite) measures full-runtime changes on initialized cells. Median time for eight dependent steps fell 28–31% on WAL FULL files in two rounds. In memory the one- and three-step medians increased. [Checked arithmetic](./portable-worker.md#checked-arithmetic-before-an-effect) reduced an eligible approval from four commits to two and improved p50 and p95 across three paired configurations twice. [Full cells and the preview](./engines/README.md#full-runtime-and-workflow-local-world) each finished faster than Workflow Local World in 96/96 local bursts at `5f5bd1e`. The earlier full-cell p95 loss remains in that report.

The [full runtime at 253e447](./portable-worker.md#full-runtime-resume-at-253e447) won **23/40** on simulated eviction. The [preview worker at 031ae09](./portable-worker.md#repeatable-wins-at-031ae09) won **39/40** on open stores and **0/6** on file reopen. Each case must beat replay at p50 and p95 in both rounds. The [paired capture measurements](./portable-worker.md#cost-of-checking-step-captures) show gains for 64 KiB in memory alongside small-input and file regressions.

At [`6bf512c`](./portable-worker.md#queue-and-checkpoint-cost) the full runtime won **22/40**, the preview worker **37/40** and the worker on file reopen **2/6** at both p50 and p95 in both rounds. The previous [worker measurement](./portable-worker.md#worker-validation-and-portability) won 39/40 and 0/6. The experimental worker encoder was subsequently reverted. The strict gates remain open. The [overdue timer comparison](./engines/README.md#overdue-timer-recovery) covers process recovery with DBOS. The [local Workflows emulator](./engines/README.md#full-cells-and-local-cloudflare-workflows) tests the full runtime. [DBOS and self-hosted Workflow](./engines/README.md) test the preview worker on PostgreSQL.

## Run it yourself

Use Node.js 24.22+ (24.x) or 26.12+ (26.x), pnpm 12.18.0, and Rust 1.98+ to build the workspace compiler (`cargo build --locked -p premier_compiler_cli`).

```bash
node benchmarks/run.ts
```

This runs all three benchmarks end-to-end, verifies that Premier and the event-sourced replay baseline produce identical outputs, prints summary tables to stdout, and writes machine-readable results (including Node version, OS, CPU model, compiler profile, and exact timings) to [results.json](./results.json).

## What is measured

1. **Cold-eviction resume latency (`10, 50, 100, 250, 500` steps):**
   - **Premier (shipped):** Compiles a real N-step `premier.durable` workflow (`for` loop of `ctx.step` + `ctx.waitEvent` + final `ctx.step`) into a `switch ($f.$pc)` state machine, runs through step N on `@premierdev/testing` (`node:sqlite`), invokes `simulateEviction()` to tear down the isolate and construct a fresh `PremierCellRuntime`, and measures wall-clock latency (`performance.now()`, p50/p95/p99 over 35 measured trials after 5 warmups) to deliver the event, load the single checkpoint from `_premier_fibers`, and execute step N+1.
   - **Event-sourced replay baseline (in-process SQLite reference model):** Executes the **exact same uncompiled TypeScript workflow function** on an in-process `node:sqlite` database using the local replay control. It constructs a fresh engine, reads all N historical step rows from SQLite, runs the workflow from line 1 while validating determinism and deserializing each cached result, then executes step N+1. It runs no third-party SDK.
   - **How to read the result.** The horizontal axis counts steps in one workflow. The timer includes runtime reconstruction, event delivery and one final step. The reference script does less setup and reads one result for each completed step. Both use local SQLite. This experiment measures neither throughput nor how response time changes with user traffic.
   - **What survives eviction.** Both engines keep their SQLite connection. Premier’s `SqliteStatements` can reuse parameterized statements prepared when the workflow parked. The replay script prepares SQL on demand. Run `node benchmarks/run.ts --resume-controls` to measure both drivers with prepared statements reused and cleared. Replay was quicker at 10 steps in the cleared-cache control for 0.1.4.
   - **When this optimization applies.** The final step here is a pure calculation on small records after an untimed event wait. The compiler emits a guarded evaluator for that shape. The runtime reads the checkpoint and checks for a prior receipt, then commits the consumed event, receipt, result and completed root together. Calls with side effects, timers, or pending recovery work follow the ordinary driver.

2. **Checkpoint frame byte size with exact backward-liveness pruning (`10, 50, 100, 250, 500` steps):**
   - Compiles an N-step workflow where each step produces a ~2 KiB temporary payload (`2048`-byte string + metadata) that is consumed into a numeric digest and then goes dead before the next suspension.
   - Measures Premier's actual stored `_premier_fibers.slots_cde` byte length (after `premier_ir` / `premier_lower` emits `delete $f.s.<dead>;` before suspending), compared against:
     - **Unpruned frame:** the exact same compiled state machine with `delete $f.s.<dead>;` stripped (same runtime, same CDE codec, same SQLite column).
     - **Event-sourced replay history log:** the cumulative serialized bytes stored in `_replay_history` that a replay engine must load and parse on every wake.
   - **Storage.** Premier also stores per-step idempotency receipts in `_premier_steps` for crash recovery. The `premierStepReceiptsOnDiskBytes` field reports their size separately from the active frame.

3. **Build-time deploy-safety detection (`premier inspect --diff`):**
   - Measures both end-to-end CLI wall-clock time (including OS subprocess spawn) and internal Rust compiler time (`envelope.durationMs`) for `premier inspect <new> --diff <old>` across compatible edits (exit `0`) and breaking edits (removing or reordering checkpoints, exit `1` with `PREMIER_E_VERSION_MISMATCH`).
   - Contrasts this directly against running the same breaking edit on the event-sourced replay baseline, where the build succeeds silently and the workflow crashes at runtime with `REPLAY_NONDETERMINISM` when a parked execution wakes.

## Run the same builds on another host

Run `node benchmarks/run.ts --prepare-resume` on the build machine. Copy the checkout and `target/benchmarks/resume-artifacts.json` to the runtime host. Set `PREMIER_RESUME_ARTIFACTS` to that file for `--resume-matrix`, `--transition-matrix`, their SQL and smoke checks, or `node benchmarks/worker-reopen.ts`. Each host still runs the original TypeScript replay fixture. The compiled module, fixture source and bundle are checked against the manifest before timing. The reports identify the compiler and build platform separately from the executing Node host. Precompiled runs omit native compilation time. Only load files you built or trust. A matching hash in the same file cannot establish who produced the code.

For an existing local Linux image with Node 24, run both commands from the checkout. Replace `my-node-image` with the local image name.

```sh
node benchmarks/resume-container.ts my-node-image --smoke
node benchmarks/resume-container.ts my-node-image
```

The container runner compiles the fixtures on the host, disables Docker pulls and networking, and copies a small source tree into the writable container layer. It runs two rounds in a fixed order using a new Node process for each suite. SQLite files stay inside the container. It writes six reports to a fresh `target/benchmarks/container-*/reports` directory and scores the two rounds together for each suite. Use `repeat-resume.ts --require-wins` with each pair to enforce the [strict gate](#performance-acceptance-test). Keep results from different hosts separate.

## Checking the resume optimization

`node benchmarks/run.ts --resume-controls` writes `target/benchmarks/resume-controls.json` and leaves the published results intact. The ordinary run removes only the optional terminal evaluator from the compiled module. Each cache miss clears the Node adapter’s prepared statements before the timer starts. The connection and database remain open.

Every combination runs the same five history lengths. After timing, the harness verifies the result against replay, checks that one event was consumed and counts the single-attempt step receipts. The replay reference runs alongside each combination. Use repeated runs on an idle machine to assess small differences. A process restart, a remote database or a provider request adds work outside this measurement.

## Performance acceptance test

Run `node benchmarks/run.ts --resume-matrix --require-wins` on an idle host. It runs 35 measured pairs after five warmups for each driver and cache combination at 1, 5, 10, 25, 50, 100, 250, 500, 1,000 and 10,000 prior steps. It increases the turn budget so the setup loop can finish in a single turn. It writes `target/benchmarks/resume-matrix.json` before exiting with a failure if any Premier median or p95 is greater than or equal to its paired replay measurement. Omit `--require-wins` to collect observations only.

Compare each driver with its own replay measurements. All three paths keep an in-memory SQLite connection open. Ordinary dispatch removes only the pure terminal evaluator. Dispatch and direct-return hints stay available. Cleared SQL discards Premier's prepared statements before timing. Replay prepares on demand in either configuration.

| Path | Timed operation |
| --- | --- |
| Full runtime | Simulate eviction, rebuild and register the cell, check for work and deliver the event. The handle's result read is outside the timer. |
| Preview worker | Construct a worker over an initialized store, deliver the event and return the result. This excludes cell reconstruction and scheduler startup. |
| Replay in either matrix | Rebuild the driver with schema checks, read the complete history and replay through the result. The event is persisted before the callback. Replay has no durable provider intent. |

Premier runs first in each pair. Each score compares the two sets of 35 observations at p50 and p95. It does not count individual pairs won. Small margins can change sign between rounds. The [paired revision diagnostic](./portable-worker.md#queue-and-checkpoint-cost) alternates build order and answers a separate question about a code change. The [file benchmark](./worker-reopen.ts) uses a different replay implementation. Use the [approval drill](./hosted.md) for provider, queue and recovery behavior.

The [0.1.8 candidate run](./resume-0.1.8.json) passed both latency thresholds in 21 of 40 cases. Release checks ran concurrently on the same Windows desktop, so use the sample to identify the remaining gaps and repeat it on an idle host before drawing conclusions about small differences. No hosted provider was measured.

| Driver | Statements | Prior step counts where Premier won both p50 and p95 |
| --- | --- | --- |
| Pure final step | Reused | 5, 10, 25, 50, 100, 250, 500, 1,000, 10,000 |
| Pure final step | Cleared | 100, 250, 500, 1,000, 10,000 |
| Ordinary | Reused | 250, 500, 1,000, 10,000 |
| Ordinary | Cleared | 500, 1,000, 10,000 |

CI uses `node benchmarks/run.ts --check-resume-sql` to enforce deterministic query budgets of eight and 14 calls respectively, including simulated eviction. The ordinary driver runs the actual step, records its receipt and folds an empty return continuation when safe. This one-trial check validates results and receipts. Only the full matrix tests the latency objective.

### Profiling the fixed cost

Run `node benchmarks/run.ts --profile-resume` separately to measure one prior step in all four configurations. The profiler uses 20 warmups and 100 samples. It records eviction, combined event delivery and execution, SQL calls and total time. The SQLite preparation timer overlaps these phases and includes savepoint statements. The per-statement details in `target/benchmarks/resume-profile.json` include only statements compiled during the measured wake. Reused connections can pay for preparation when parking. The cleared configuration discards those statements before eviction.

The profiler follows the same combined dispatch as the matrix and verifies the result and durable rows. Earlier profiles separated admission and execution, which bypassed the compiler handoff. Instrumentation changes the timings, so use the uninstrumented matrix for comparisons with replay.

The [persistent host tests](./hosts.md) also close and reopen real SQLite files and restart local workerd. They use a separate replay control and include host overhead. Compare engines within one host and test methodology.

### Development runs after 0.1.8

See [portable worker measurements](./portable-worker.md) for atomic startup, the full replay gate, the separate worker experiment and the persistent host results. The [DBOS and self-hosted Vercel Workflow comparisons](./engines/README.md) use real SDKs and a fresh local PostgreSQL instance shared by each pair. The [architecture study](./resume-research.md) predates these implementations.

#### Checkpoint savepoints and scheduler indexes

The [strict matrix](./resume-savepoints.json) failed. Premier won 22 of 40 cases at both percentiles and 23 at the median. The one-step final case with reused SQL lost at p95 (220 µs versus 207 µs). The first winning lengths were 5 and 100 for the final step with reused and cleared SQL, and 100 and 500 for ordinary dispatch. The one-step ordinary case with cleared SQL still took 561 µs at the median against 111 µs for replay. Resume uses 8 SQL calls for the final step and 17 for ordinary dispatch.

On adapters with nested savepoints, eligible ordinary steps now share a commit with the next checkpoint. The intent still commits before the provider runs. A checkpoint statement abort leaves the receipt available for recovery. A full rollback can repeat the call with the same provider key.

The [file comparison](./savepoints-paired-file.json) alternated the working tree with `5ff59ea` on the same Windows machine using Node 24.22.2, with 8 warmups and 50 pairs per case. Each trial closed the parked database and reopened it before delivery. Times in ms include the reopen. Combined time adds creation and parking.

| Path | Prior steps | Resume p50 | Resume p95 | Combined p50 |
| --- | ---: | ---: | ---: | ---: |
| Ordinary | 1 | 4.23 → 3.78 | 5.38 → 5.55 | 14.63 → 13.74 |
| Ordinary | 10 | 4.18 → 3.86 | 5.67 → 5.13 | 25.62 → 21.68 |
| Pure final step | 1 | 2.33 → 2.33 | 3.33 → 3.26 | 12.74 → 12.31 |
| Pure final step | 10 | 2.56 → 2.49 | 3.54 → 3.41 | 23.52 → 20.46 |

The [in-memory comparison](./savepoints-paired-memory.json) used 25 warmups and 160 alternating pairs. Three resume medians improved and two p95 values regressed. Replay won all eight persistent restart medians in the separate [final](./savepoints-host-terminal.json) and [ordinary](./savepoints-host-ordinary.json) host runs on Node and local workerd. These are local measurements. They do not establish performance on a hosted platform.

Run `node benchmarks/run.ts --profile-scheduler` to time alarm selection separately. It clones a parked execution and root fiber, warms each configuration 20 times, and checks the selected deadline on all 200 measured calls. The following paired measurements alternate versions with reused statements. Each cell contains 5,001 executions. Times are in µs.

| Cell contents | Previous p50 | Current p50 | Previous p95 | Current p95 |
| --- | ---: | ---: | ---: | ---: |
| Untimed waits | 792.8 | 56.2 | 1535.7 | 113.6 |
| Timed waits | 2459.7 | 59.4 | 2634.5 | 79.6 |
| Every wait overridden by retry | 2435.7 | 1554.2 | 4037.6 | 2547.9 |

The scheduler starts recovery from the partial compensation index and reads the earliest eligible deadline from each index. When all waits have a retry, it still has to reject every superseded wake. The scheduler speedup applies to shared cells and does not predict single-workflow resume latency.

#### Grouping durable writes

The [turn benchmark](./resume-turn.json) passed 23 of 40 cases at both percentiles and 24 at the median. The strict gate failed. The pure final step with reusable statements passed every length in this sample. Its one-step p95 was 232.5 µs against replay's 236.9 µs, too close to rely on across runs. With cleared statements, the [diagnostic run](./turn-profile.json) spent a median of 163 µs on preparation for a pure final step and 331 µs for ordinary dispatch.

| Driver | Statements | Cases passing both thresholds | Shortest passing history | Premier / replay at one prior step, p50 (µs) |
| --- | --- | ---: | ---: | ---: |
| Pure final step | Reused | 10/10 | 1 | 168 / 187 |
| Pure final step | Cleared | 5/10 | 100 | 235 / 115 |
| Ordinary | Reused | 5/10 | 100 | 265 / 128 |
| Ordinary | Cleared | 3/10 | 500 | 564 / 113 |

The [Node file comparison](./turn-paired-file.json) used the runtime and storage modules from `86a4803` (base) and this change (new). It alternated order over eight warmup pairs and 50 measured pairs per case. Each sample used a fresh SQLite file, closed it after parking, reopened and reconciled alarms before delivery, then verified the completed status, alarm removal and receipt counts. Times are milliseconds. The combined column sums park and resume per sample, excluding the close and verification. This test compares two Premier revisions on zeppelin.

| Driver | Prior steps | Resume p50, base → new | Resume p95, base → new | Combined p50, base → new |
| --- | ---: | ---: | ---: | ---: |
| Ordinary | 1 | 5.08 → 4.39 | 8.74 → 8.19 | 18.43 → 16.65 |
| Ordinary | 10 | 4.88 → 4.36 | 8.76 → 8.58 | 31.07 → 27.55 |
| Pure final step | 1 | 2.49 → 2.61 | 5.27 → 4.77 | 14.88 → 14.96 |
| Pure final step | 10 | 2.53 → 2.58 | 4.20 → 5.13 | 29.95 → 24.53 |

The [in-memory comparison](./turn-paired-memory.json) used the same one-step protocol as the earlier alternating test below. All four resume medians improved, with smaller gains on the cleared paths. Three of four p95 values regressed. In the independent persistent [pure final step](./turn-host-terminal.json) and [ordinary](./turn-host-ordinary.json) comparisons, replay won all eight medians across Node and local workerd. All restart and receipt checks passed. No hosted provider was measured.

#### Conditional step intent

The [previous run](./resume-intent.json) passed 22 of 40 cases at both percentiles. The median alone passed 23. The strict gate failed. The [intermediate scheduler run](./resume-scheduler.json) passed 20. These are separate samples on zeppelin, a shared Windows workstation, and absolute latency varied substantially between runs. Small changes in pass count can be noise.

| Driver | Statements | Cases passing both thresholds | Shortest passing history | Premier / replay at one prior step, p50 (µs) |
| --- | --- | ---: | ---: | ---: |
| Pure final step | Reused | 9/10 | 5 | 269 / 237 |
| Pure final step | Cleared | 5/10 | 100 | 392 / 199 |
| Ordinary | Reused | 5/10 | 100 | 401 / 194 |
| Ordinary | Cleared | 3/10 | 500 | 980 / 220 |

The [one-step diagnostic](./resume-profile.json) recorded zero statement preparations on both reused paths. With a cleared cache, preparation alone took a median of 251 µs for the pure final step and 474 µs for the ordinary driver. The largest single cost was the admission query checking the wait, queued events, child fibers, detached compensations and buffered schedules. The ordinary driver also prepares the alarm check and the wake counter update. Any replacement must still recover between event admission, provider dispatch, receipt storage and workflow completion.

An [alternating local comparison](./resume-paired.json) loaded the runtime, statement cache, codec and test harness from `58ecfbc` (base) and this change (new) in the same process. It used the same compiled workflow, one prior step, 25 warmup pairs and 160 measured pairs per configuration, reversing order on each pair. Times are milliseconds. The harness checked the result and SQL count on each run. This comparison isolates changes within Premier and has no replay competitor.

| Driver | Statements | Median resume, base → new | Median park + resume, base → new |
| --- | --- | ---: | ---: |
| Pure final step | Reused | 0.169 → 0.144 | 1.875 → 1.754 |
| Pure final step | Cleared | 0.452 → 0.411 | 2.144 → 2.029 |
| Ordinary | Reused | 0.758 → 0.439 | 2.427 → 2.144 |
| Ordinary | Cleared | 1.444 → 1.041 | 3.103 → 2.743 |

Ordinary parking cost an additional 38–49 µs at the median. The combined measurements include that cost. In the separate persistent [final-step](./intent-host-terminal.json) and [ordinary](./intent-host-ordinary.json) runs, Premier won both percentiles in one of eight comparisons, the Node final step at 500 prior steps. All eight passed the restart and receipt checks. No hosted cloud was timed.

### Earlier portable host development run

The [development matrix](./portable-resume.json) passed both latency thresholds in 20 of 40 cases. The strict command exited unsuccessfully. The first measured win at both percentiles was 5 prior steps for a pure final step with reused statements, 250 with cleared statements, 250 for the ordinary driver with reused statements and 500 with cleared statements. At one prior step replay won in all four cases. SQL budgets passed at eight and 23 calls. Lower query counts alone do not establish lower latency.

In separate persistent runs, replay won the median at 1 and 500 steps on both Node and local workerd for both the [ordinary driver](./portable-host-ordinary.json) and [final step](./portable-host-terminal.json). These measurements shared a Windows development machine with other checks. No hosted provider was timed.

## Files

- [run.ts](./run.ts) — single-command benchmark harness (pure TypeScript, runs natively on Node 24+).
- [results.json](./results.json) — historical output behind the 0.1.4 chart.
- [docs/benchmarks.mdx](../apps/docs/src/content/docs/docs/benchmarks.mdx) — Starlight documentation page presenting the measured results and methodology.
