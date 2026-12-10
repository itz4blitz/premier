---
title: Glossary
description: Plain-English definitions for the key terms used across Premier.
---

Plain-English definitions for the main terms you will see in Premier.

- **Cell:** A tiny, isolated server unit with its own private SQLite database and timers. Each customer, room, or workflow gets its own Cell that sleeps for free when idle. See [How It Works](/docs/architecture).
- **Channel (Hibernatable WebSocket):** A persistent live WebSocket connection on a Cell that answers `ping`/`pong` heartbeats at the edge without waking your app, and replays missed messages on reconnect. See [WebSockets, Cron & AI](/docs/primitives).
- **Checkpoint / Bookmark:** The saved snapshot of your local variables right before a `ctx.step`, `ctx.sleep`, or `ctx.waitEvent`. When a workflow wakes up, it loads only that bookmark and continues on the next line.
- **`compensate` (Undo / Rollback):** A cleanup function attached to a `ctx.step` (like releasing a card hold). If a later step fails or the workflow is canceled, Premier runs all finished undo functions in reverse order. See [Undo & Rollback](/docs/sagas).
- **`continueAsNew`:** Cleanly resets a long-running workflow (like a monthly billing loop) into a fresh run so history never grows forever. See [Workflows](/docs/workflows).
- **Durable Function (`premier.durable`):** A regular `async` TypeScript function compiled by Premier so it survives crashes, sleeps for free while waiting, and resumes on the exact line it stopped.
- **`Premier-CDE` (`@premier/cde`):** Premier's tiny built-in serializer that saves rich JavaScript values (`Date`, `BigInt`, `Map`, `Set`, `URL`, `Uint8Array`, circular objects, and custom errors) without manual JSON conversion.
- **Rate Limiter (`evaluateGcra`):** Built-in per-user request limiter that caps request rate and short bursts without writing to the database when traffic is rejected. See [WebSockets, Cron & AI](/docs/primitives).
- **`SealedRef`:** A short-lived, cryptographically signed token (like an upload ticket) locked to a specific customer and purpose. See [Secrets & Security](/docs/security).
- **`SecretRef` (`ctx.secret`):** A safe handle to an API key that only stores the key's name. You pass it freely across pauses and unwrap it only inside the `ctx.step` that needs it via `secret(ref).expose()`. See [Secrets & Security](/docs/security).
- **`types.lock`:** A committed lockfile that checks every deploy for breaking workflow changes so paused workflows in production never crash when you ship new code. See [Deploy](/docs/deploy).
- **`verifyCrashSafety`:** A local test helper that crashes your workflow before and after every step to verify recovery always produces the exact same result. See [Testing](/docs/testing).
