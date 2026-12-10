---
title: Glossary
description: The terms used on this site, with a note on each one that is only partly implemented or only planned.
---

- **Cell:** One Cloudflare Durable Object made by `createPremierCellClass`. It has its own SQLite database and one alarm, and can hold many executions. See [How it works](/docs/architecture).
- **Channel:** A named stream of messages over WebSockets. *Partly implemented:* the cell class has `acceptChannelSocket` and `publishChannel` helpers, but no route serves them and the client has no channel API. See [WebSocket channels](/docs/primitives#websocket-channels-helpers-only).
- **Checkpoint:** A point in a workflow where its state is stored: every `await` of a `ctx` operation. Also the stored state itself.
- **Compensation (`compensate`):** A function attached to a step that undoes it. Compensations of finished steps run newest first when the workflow fails or is cancelled. See [Undo and rollback](/docs/sagas).
- **`continueAsNew`:** Ends a run and starts the same workflow again with a new input and an empty frame. See [Workflows](/docs/workflows).
- **Execution:** One run of a workflow, identified by the `executionId` you chose. Its status is `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED` or `BLOCKED`.
- **Frame:** What is stored at a checkpoint: a program counter and the variables that are still live.
- **`Premier-CDE` (`@premierdev/cde`):** The deterministic CBOR codec used for everything the runtime stores. See [The codec](/docs/primitives#the-codec-premiercde).
- **Replay hash:** A hash of a compiled workflow's checkpoint layout. Two builds with the same hash can resume each other's executions. See [Deploy](/docs/deploy).
- **`SealedRef`:** A signed token made by `sealRef`. Its payload is readable; it is signed, not encrypted. See [Secrets and security](/docs/security).
- **`SecretRef` (`ctx.secret`):** A reference to a secret by name. Safe to keep across a wait. The value is read inside a step with `secret(ref)`.
- **Step (`ctx.step`):** A function whose result is stored once. It runs at least once.
- **Turn:** One run of a workflow's state machine from where it was to its next wait or its end.
- **`types.lock`:** A lock file described in the design documents. *Mostly planned:* `premier lock-verify` checks the integrity of such a file, but nothing generates one and deploys do not use it. Deploy checks use the replay hash.
- **`verifyCrashSafety`:** A test helper that crashes a workflow at three points around each step you name and compares the outcome with a run without crashes. See [Testing](/docs/testing).
- **Workflow (`premier.durable`):** An `async` function compiled into a state machine.
