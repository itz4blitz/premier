# Benchmarks

Local measurements of the compiler and `PremierCellRuntime`. They need Node.js 24 or later, installed workspace dependencies and the compiler from `cargo build --locked -p premier_compiler_cli`. Run every command from the checkout root. Use an idle machine for timings and record its hardware, filesystem and compiler build.

| Question | Run |
| --- | --- |
| How do resume time, checkpoint size and build-time compatibility checks behave as a workflow grows? | `node benchmarks/run.ts` |
| Does a resume stay within its SQL call budget? CI runs this. | `node benchmarks/run.ts --check-resume-sql` |
| What do the final-step evaluator and reused SQL statements save? | `node benchmarks/run.ts --resume-controls` |
| Where does a one-step resume spend its time? | `node benchmarks/run.ts --profile-resume` |
| What does choosing the next alarm cost with 5,000 parked executions? | `node benchmarks/run.ts --profile-scheduler` |
| Do results survive closing and reopening Node SQLite and workerd? CI runs this on Linux. | `node benchmarks/hosts.ts --smoke` and again with `--ordinary` |
| How long does that cold reopen take? | `node benchmarks/hosts.ts` ([method and 0.1.8 sample](./hosts.md)) |
| What did approvals, backup and recovery measure on deployed Durable Objects? | [Hosted drill](./hosted.md), driven by `apps/demo/test/drill.ts` |
| How does the PostgreSQL worker compare with DBOS and the Workflow SDK? | `node benchmarks/engines/run.ts` ([method](./engines/README.md)) |

## The main suite

`run.ts` checks every result before reporting a time. The default run overwrites [results.json](./results.json), the data behind the website chart. The other modes print to the terminal or write under `target/benchmarks/`.

1. **Resume time** at 10, 50, 100, 250 and 500 completed steps, with 35 trials after five warmups. The timer covers a simulated eviction, event delivery and the final step. The database connection stays open.
2. **Checkpoint size** when each step returns about 2 KiB that the workflow no longer needs at the wait. It compares the stored frame with the same program without pruning. Step receipts are reported separately.
3. **Compatibility checks** with `premier inspect --diff` on compatible, removed and reordered checkpoints.

The replay control in `run.ts` and `hosts.ts` is a small local script that rereads its step history. It skips most of the work a real engine does, so use it to see how cost grows with history. It can finish sooner on short histories and does not represent another product.

## Checking the resume optimization

`--check-resume-sql` allows 8 SQL calls when the compiler can evaluate a pure final step and 14 through the ordinary driver, with prepared statements reused and cleared. `--resume-controls` times the same four combinations. Both remove only the optional evaluator for the ordinary runs and verify the output, the consumed event and one receipt per step.

## Other files

- `hosts-cell.ts` and `host-workflow.ts` hold the workflow and request handler for `hosts.ts`.
- `dispatch-metrics.ts` counts SQL calls and durable commits for the runtime tests.
- `hosted-10.json` and `hosted-20.json` hold the recorded hosted drills. `hosts-*-0.1.8.json` hold the cold reopen sample.

Older comparisons between Premier revisions, and the preview transition worker they measured, are in git history. [ADR-0031](../docs/adr/ADR-0031-one-engine-postgres-store.md) explains why that worker was removed.
