# Premier Benchmark Suite

Reproducible local benchmarks measuring Premier's shipped Rust compiler (`premier-compile`), `@premierdev/core`, `@premierdev/runtime`, `@premierdev/cde`, and `@premierdev/testing` (`node:sqlite` + real `simulateEviction` cold starts).

## Run it yourself

Use Node.js 24.22+ (24.x) or 26.12+ (26.x), pnpm 12.18.0, and Rust 1.98+ to build the workspace compiler (`cargo build --locked -p premier_compiler_cli`).

```bash
node benchmarks/run.ts
```

This runs all three benchmarks end-to-end, verifies that Premier and the event-sourced replay baseline produce identical outputs, prints summary tables to stdout, and writes machine-readable results (including Node version, OS, CPU model, compiler profile, and exact timings) to [results.json](./results.json).

## What is measured

1. **Cold-eviction resume latency (`10, 50, 100, 250, 500` steps):**
   - **Premier (shipped):** Compiles a real N-step `premier.durable` workflow (`for` loop of `ctx.step` + `ctx.waitEvent` + final `ctx.step`) into a `switch ($f.$pc)` state machine, runs through step N on `@premierdev/testing` (`node:sqlite`), invokes `simulateEviction()` to tear down the isolate and construct a fresh `PremierCellRuntime`, and measures wall-clock latency (`performance.now()`, p50/p95/p99 over 35 measured trials after 5 warmups) to deliver the event, load the single checkpoint from `_premier_fibers`, and execute step N+1.
   - **Event-sourced replay baseline (in-process SQLite reference model):** Executes the **exact same uncompiled TypeScript workflow function** on an in-process `node:sqlite` database using the standard event-sourced replay algorithm (Temporal / Cloudflare Workflows model): cold-start a fresh engine instance, read all N historical step rows from SQLite, replay the workflow function from line 1 validating determinism and deserializing each cached result, then execute step N+1.
   - **How to read the result.** The horizontal axis counts steps in one workflow. The timer includes runtime reconstruction, event delivery and one final step. The reference script does less setup and reads one result for each completed step. Both use local SQLite. This experiment measures neither throughput nor how response time changes with user traffic.
   - **What survives eviction.** Both engines keep their SQLite connection. Premier’s `SqliteStatements` can reuse parameterized statements prepared when the workflow parked. The replay script prepares SQL on demand. To measure a cache miss, call `rt.storage.exec("SELECT 1")` just before `const sqlBefore` in the benchmark. This clears the adapter’s statement cache while preserving all rows. Replay was quicker at 10 steps in that control.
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

## Files

- [run.ts](./run.ts) — single-command benchmark harness (pure TypeScript, runs natively on Node 24+).
- [results.json](./results.json) — exact machine-readable output from the latest run.
- [docs/benchmarks.mdx](../apps/docs/src/content/docs/docs/benchmarks.mdx) — Starlight documentation page presenting the measured results and methodology.
