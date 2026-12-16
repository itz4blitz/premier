---
title: Glossary
description: Core terms used across Premier's compiler, runtime, and storage model.
---

- **Cell**: An isolated host with its own SQLite database and alarm that can run many executions. On Cloudflare, one Durable Object is one cell. You do not need one if you use a worker. See [How it works](/docs/architecture/).
- **Channel**: Carries named messages over WebSockets. Clients can use `ActorSocketPool` from `@premierdev/client/channel` to share connections across subscriptions. See [WebSocket channels](/docs/primitives/#websocket-channels-and-streams).
- **Checkpoint**: A committed position from which a workflow can continue. Work after the last commit can repeat.
- **Compensation (`compensate`)**: An undo handler registered with a step. During rollback the runtime tries registered handlers newest first. An undo may repeat, fail, or need to locate a missing receipt. See [Undo and rollback](/docs/sagas/).
- **`continueAsNew`**: Starts a generation with fresh local state and new input under the same execution ID. See [Workflows](/docs/workflows/).
- **Execution**: One run of a workflow, identified by the `executionId` you chose. Its status is `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED` or `BLOCKED`.
- **Frame**: What is stored at a checkpoint: a program counter and the variables that are still live.
- **Lease**: A worker's time-limited claim on an execution. A live worker renews it. If the worker dies, the lease ends and another worker takes over. See [Run several processes](/docs/where-it-runs/#run-several-processes).
- **`Premier-CDE` (`@premierdev/cde`)**: The deterministic CBOR codec used for checkpoint values and recorded results. See [The codec](/docs/primitives/#the-codec-premierdevcde).
- **Replay hash (`replayPlanHash`)**: Identifies the compiled checkpoint layout, including known live types. Matching hashes cannot prove that provider calls or business rules behave the same. See [Deploy](/docs/deploy/).
- **`SealedRef`**: A signed token made by `sealRef`. The signature protects integrity. Its payload remains readable. See [Secrets and security](/docs/security/).
- **`SecretRef` (`ctx.secret`)**: A reference to a secret by name. Safe to keep across a wait. The value is read inside a step with `secret(ref)`.
- **Step (`ctx.step`)**: A named operation with a recorded outcome. The callback can repeat if it is interrupted before the result commits. Forward its `idempotencyKey` to external providers.
- **Store**: Where a worker keeps executions. `postgresStore` uses your PostgreSQL and `sqliteStore` uses a file.
- **Turn**: One run of a workflow's state machine from where it was to its next wait or its end.
- **`types.lock`**: A project contract snapshot from `premier lock-gen`. `premier lock-verify` checks its integrity. With `typeOracle.strictLocks` enabled, `premier build` also requires the lock to match the configured cell entries. The starter’s `premier.deployment.lock.json` tracks a separate deployment baseline.
- **`verifyCrashSafety`**: A test helper that compares the final status and result or error with a baseline run after injecting crashes. Check remote effects separately. See [Testing](/docs/testing/).
- **Workflow (`premier.durable`)**: An `async` function compiled into a state machine.
- **Worker (`createWorker`)**: An object that runs workflows inside your Node app and keeps them in a store. Cloudflare Workers are something else. See [Any Node app with PostgreSQL](/docs/where-it-runs/#any-node-app-with-postgresql).
