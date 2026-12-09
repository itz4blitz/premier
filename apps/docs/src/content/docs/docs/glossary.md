---
title: Glossary
description: Concise definitions for every shipped v0.1 concept, tag, and runtime invariant in Premier.
---

Definitions for the core primitives shipped in Premier `v0.1`, linked to their canonical docs.

- **`Async` vs `Durable`**: Static effect boundary enforced at compile time (`PREMIER_E101`). Durable functions compile to resumable state machines and invoke external async I/O only through `ctx.step`. See [Durable Workflows](/docs/workflows).
- **`Cell`**: Single-threaded durable actor mapped 1:1 to a Cloudflare Durable Object with embedded SQLite, alarm-backed timers, and `$0` idle hibernation. See [Architecture](/docs/architecture).
- **`Channel` (Hibernatable WebSocket)**: Persistent bidirectional WebSocket on a Cell using `setWebSocketAutoResponse("ping", "pong")` for zero-wake heartbeats and `?afterSeq=N` gap replay. See [Channels, Cron & AI](/docs/primitives).
- **`Class A / B / C`**: `types.lock` deploy classifications: bisimilar hot-swap (`A`), pure `premier.upgrade` migration (`B`), or version-pinned breaking change (`C`). See [Deploy with cf 1.0](/docs/deploy).
- **`CompRecord` (`0..5`)**: Persisted abrupt-completion record on `$f.$comp`. `t: 4` (`CANCEL`) skips user `catch {}` blocks while draining `finally` and LIFO compensations; `t: 5` drives `continueAsNew`. See [Sagas & Rollback](/docs/sagas).
- **`continueAsNew`**: O(1) generation rollover that archives completed history and starts a clean root frame for infinite-horizon actors. See [Durable Workflows](/docs/workflows).
- **`DecodeProfile`**: Mandatory trust profile for `@premier/cde` decoding: `WIRE_EXTERNAL` (strict public input), `WIRE_SANDBOX` (untrusted replies), or `STORAGE_LOCAL` (SQLite checkpoints with Tag `28/29` cycles and internal tags). See [Channels, Cron & AI](/docs/primitives#premier-cde-codec).
- **`GCRA` (Generic Cell Rate Algorithm)**: Exact integer rate limiter (`evaluateGcra`) storing one timestamp per key, rejecting excess traffic with `0 rowsWritten` and exact `retryAfterMs`. See [Channels, Cron & AI](/docs/primitives#cron-and-gcra-rate-limiting).
- **`Premier-CDE` (`PC\x01`)**: Zero-dependency RFC 8949 section 4.2 deterministic CBOR codec (`<= 4 KiB` gzip) supporting `Date`, `BigInt`, `Map`, `Set` (`40960`), `URL` (`40968`), `RegisteredError` (`40962`), and cyclic graphs (`28/29`).
- **Promoted Saga**: Automatic LIFO compensation ledger (`_premier_compensations`) where completed child fibers promote their undo steps to the enclosing scope in deterministic `branchIdx` order. See [Sagas & Rollback](/docs/sagas).
- **Replay-Free Continuation**: Compiling durable `async` functions into flat `switch ($f.$pc)` state machines with dead-slot collection so crash recovery resumes at `$f.$pc` in O(1) without replaying history. See [Architecture](/docs/architecture).
- **`SealedRef` (`Tag 40964`)**: WebCrypto `HMAC-SHA256` capability token with dual-`kid` rotation and domain-separated CBOR AAD binding jurisdiction, tenant, purpose, and expiry. See [Secrets & Security](/docs/security).
- **`Secret<T>` and `SecretRef` (`Tag 40965`)**: Compile-time secret boundary (`PREMIER_E301`). `SecretRef` holds only `{ keyName }` across checkpoints; `.reveal()` yields a `Secret<T>` restricted strictly inside `ctx.step`. See [Secrets & Security](/docs/security).
- **`SingleAlarmMultiplexer`**: Schedules sleeps, retries, and cron wakeups over Cloudflare Durable Objects' single `setAlarm` slot, re-arming reliably after every commit. See [Deploy with cf 1.0](/docs/deploy).
- **`STIR` (Semantic Type IR)**: Canonical automaton representation of TypeScript types minimized via Moore bisimulation to power `types.lock` structural diffing.
- **`types.lock`**: Committed RFC 8785 canonical JSON contract tracking workflow STIR types, suspension labels, and schemas across deploys.
- **`usd_nanos`**: Exact 64-bit integer nanodollar unit (`10^-9 USD`) used by `@premier/ai`'s 2-phase Reserve-to-Settle budget ledger. See [Channels, Cron & AI](/docs/primitives#ai-budget-ledger-premierai).
