# Premier Benchmark Suite

Reproducible local benchmarks measuring Premier's shipped Rust compiler (`premier-compile`), `@premierdev/core`, `@premierdev/runtime`, `@premierdev/cde`, and `@premierdev/testing` (`node:sqlite` + real `simulateEviction` cold starts).

## Run it yourself

Prerequisites: Node.js 24+, pnpm 10+, and the workspace Rust compiler built (`cargo build -p premier_compiler_cli`).

```bash
node benchmarks/run.ts
```

This runs all three benchmarks end-to-end, verifies that Premier and the event-sourced replay baseline produce identical outputs, prints summary tables to stdout, and writes machine-readable results (including Node version, OS, CPU model, compiler profile, and exact timings) to [results.json](./results.json).

## What is measured

1. **Cold-eviction resume latency (`10, 50, 100, 250, 500` steps):**
   - **Premier (shipped):** Compiles a real N-step `premier.durable` workflow (`for` loop of `ctx.step` + `ctx.waitEvent` + final `ctx.step`) into a `switch ($f.$pc)` state machine, runs through step N on `@premierdev/testing` (`node:sqlite`), invokes `simulateEviction()` to tear down the isolate and construct a fresh `PremierCellRuntime`, and measures wall-clock latency (`performance.now()`, p50/p95/p99 over 35 measured trials after 5 warmups) to deliver the event, load the single checkpoint from `_premier_fibers`, and execute step N+1.
   - **Event-sourced replay baseline (in-process SQLite reference model):** Executes the **exact same uncompiled TypeScript workflow function** on an in-process `node:sqlite` database using the standard event-sourced replay algorithm (Temporal / Cloudflare Workflows model): cold-start a fresh engine instance, read all N historical step rows from SQLite, replay the workflow function from line 1 validating determinism and deserializing each cached result, then execute step N+1.
   - **Transparency note:** Because the replay baseline runs in-process against local `node:sqlite` with zero network, gRPC, or cluster round-trip overhead and small ~50 B step results, it is **intentionally optimistic** relative to remote workflow orchestrators. Even under those favorable conditions, replay scales linearly **O(N)** while Premier remains flat **O(1)**.

2. **Checkpoint frame byte size with exact backward-liveness pruning (`10, 50, 100, 250, 500` steps):**
   - Compiles an N-step workflow where each step produces a ~2 KiB temporary payload (`2048`-byte string + metadata) that is consumed into a numeric digest and then goes dead before the next suspension.
   - Measures Premier's actual stored `_premier_fibers.slots_cde` byte length (after `premier_ir` / `premier_lower` emits `delete $f.s.<dead>;` before suspending), compared against:
     - **Unpruned frame:** the exact same compiled state machine with `delete $f.s.<dead>;` stripped (same runtime, same CDE codec, same SQLite column).
     - **Event-sourced replay history log:** the cumulative serialized bytes stored in `_replay_history` that a replay engine must load and parse on every wake.
   - **Transparency note:** Premier also stores per-step idempotency receipts in `_premier_steps` on disk (`premierStepReceiptsOnDiskBytes` in [results.json](./results.json)) for crash recovery, but those rows are **not** read during checkpoint resume — only `_premier_fibers.slots_cde` is loaded and rewritten on wake.

3. **Build-time deploy-safety detection (`premier inspect --diff`):**
   - Measures both end-to-end CLI wall-clock time (including OS subprocess spawn) and internal Rust compiler time (`envelope.durationMs`) for `premier inspect <new> --diff <old>` across compatible edits (exit `0`) and breaking edits (removing or reordering checkpoints, exit `1` with `PREMIER_E_VERSION_MISMATCH`).
   - Contrasts this directly against running the same breaking edit on the event-sourced replay baseline, where the build succeeds silently and the workflow crashes at runtime with `REPLAY_NONDETERMINISM` when a parked execution wakes.

## Files

- [run.ts](./run.ts) — single-command benchmark harness (pure TypeScript, runs natively on Node 24+).
- [results.json](./results.json) — exact machine-readable output from the latest run.
- [docs/benchmarks.mdx](../apps/docs/src/content/docs/docs/benchmarks.mdx) — Starlight documentation page presenting the measured results and methodology.
