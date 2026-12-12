# Premier 0.1.3

## Upgrade an existing deployment

Upgrade the compiler, runtime and testing packages together. The runtime keeps schema 16 and the provider keys of existing executions. The [upgrade tests](../../scripts/verify-upgrade.ts) open real SQLite state from 0.1.0 through 0.1.2 and replace a running workerd Worker. They cover a retry after an interrupted external effect, a decline with compensation, a successful approval and a missing historical plan.

Run the deployment lock check before rollout. Retain older compiled modules while they still own parked work. A change in a module's durable helper plans also changes its caller's replay plan. A slot migration for the root cannot rewrite an active stack.

## What changed

- Use [durable functions](../../tests/e2e/runtime/durable-functions.test.ts) to call a helper that can suspend. Keep helpers in the same module and pass the context first. The stack limit is 64 frames. Parallel branches have separate checkpoint graphs. Cancellation waits for [child cleanup](../../tests/e2e/runtime/branch-cleanup.test.ts).
- The compiler handles suspending logical assignments. The CLI supports [native compiler sessions](../../packages/cli/test/native-session.test.ts) and an optional [TypeScript 7 project checker](../../tests/e2e/semantic/tsgo.test.ts). The [Vite integration](../../packages/vite/README.md) builds separate browser, Worker, cell and container entries and retains earlier development plans.
- The [playground](../../apps/demo/test/wasm.test.ts) compiles local edits in a browser worker. Live execution stays limited to deployed examples.
- The [workerd host](../../packages/cli/HOSTING.md) supports cluster handoff. The [versions command](../../packages/cli/test/version-fleet.test.ts) accepts multiple databases. The [recovery coordinator](../../packages/runtime/test/dr-recovery.test.ts) persists receipts and unfinished purge targets.
- [Direct R2 uploads](../../packages/runtime/test/uploads-r2.test.ts) use the optional `@premierdev/runtime/uploads/r2` entry. [Search diagnostics](../../tests/e2e/compiler/search.test.ts) validate static index declarations and queries. Dynamic values still require runtime checks.

## Verification boundaries

The [decision index](../adr/README.md) tracks the scope of all 30 ADRs. The workerd takeover tests use a loopback conditional object store. Local R2 tests exercise real bindings and simulate the S3 completion endpoint. Live availability, erasure deadlines, conditional object writes and billing all require evidence from the intended environment.
