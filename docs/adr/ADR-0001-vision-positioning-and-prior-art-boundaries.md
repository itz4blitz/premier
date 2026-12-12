# ADR-0001. Premier's purpose and design boundaries

> **Partial.** The compiler lowers explicit waits to resumable TypeScript. SQLite persists steps, timers, events and rollback state across eviction. The Vite 8 application plugin checks explicit browser, Worker, cell and optional container entrypoints. It projects cell imports to workflow references outside the cell. Developers still own endpoint policies, transport selection and placement of shared helpers. [Signed request through built entries](../../packages/vite/test/app.test.ts) · [Checkpoint recovery](../../tests/e2e/vertical-slice/vs01-to-vs10.test.ts) · [Implementation review](../IMPLEMENTATION_REVIEW.md)

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** Premier Core Architecture

---

## 1. The problem

An order can outlive its HTTP request, its process and several deployments. If a provider accepts a refund and the machine fails before saving the receipt, a queue redelivery can move money twice. If a manager approves next week, the old local variables may have a different meaning in the current build.

A developer should be able to read that business process as one TypeScript function and identify every place where work can pause, repeat or require a human decision. An operator should be able to explain why an execution stopped and recover it without guessing which side effects committed.

## 2. Four design goals

1. **Explicit placement.** Keep ordinary TypeScript and existing UI and database tools. A browser, Worker, SQLite cell and container have different privileges and lifetimes. Make each crossing visible. The first production target is a Worker calling a Durable Object.
2. **Resumable control flow.** Compile supported durable functions to state machines. At a wait, store the continuation and the live values needed to resume. Keep external operations inside named steps. Use a local transaction for domain writes, their recorded result and outbox intent. Provide stable keys for retries that extend beyond SQLite.
3. **Typed boundaries.** Distinguish values that can travel over RPC from values that can survive a restart. Validate untrusted inputs and make authorization explicit. A caller's ability to reach a method says nothing about permission to use another tenant's data.
4. **Deploy safety.** Preserve a reviewable contract for frames, methods, events and shared data. Resume compatible frames, explicitly transform incompatible ones or retain the previous build. Block when no safe choice is available.

## 3. How to evaluate the design

Compare implementations on the same workload and failure schedule. Record the build, host, dataset, cold and warm latencies, storage I/O and recovery result. A claim about novelty or a competitor's percentage overlap cannot establish any of these properties.

| Question | Evidence required |
| --- | --- |
| Does the workflow survive a lost provider response? | Interrupt the step after the provider accepts it. Count both attempts and externally committed effects. |
| What does resumption cost? | Vary completed history and live bytes independently. Include decoding, blob fetches, joins and alarm work. Direct control flow avoids re-running the prefix. Total latency still depends on the state restored. |
| Can a sleeping order cross a deploy? | Start it with a previous binary and resume it with a new one. Change a live type while keeping the slot name. Exercise refusal, a tested lens and the previous build. |
| Can an operator recover? | Restart between restore, acknowledgement and reconciliation. Check fencing, delivery quarantine, key availability and the audit trail. |
| Can a new user reproduce it? | Install the packed artifacts in an empty project, run the scaffold, compile a workflow and test eviction. |

## 4. Scope boundaries

- Keep valid, erasable TypeScript. Reject unsupported suspension points with a source diagnostic. Never depend on serializing an arbitrary third-party stack or a DOM closure.
- Keep database evolution explicit. A lens transforms private frame state. Shared SQLite tables need compatible migrations while two builds are live.
- Keep the UI framework, ORM, JavaScript engine and identity provider replaceable. Add placement or hosting targets only with a tested lifecycle and failure model. See [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md) for the experimental workerd cluster target.

## 5. Consequences

The compiler and runtime jointly define a storage format. A compiler change can be a data migration even if the public TypeScript signature is unchanged. Each extension to the supported language needs diagnostics, restart tests and an upgrade story. The cost is a narrower subset today. The benefit is a workflow whose failure behavior can be explained and tested.
