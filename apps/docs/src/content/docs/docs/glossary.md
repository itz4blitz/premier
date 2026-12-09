---
title: Glossary
description: Plain-English and technically exact definitions for every core concept, protocol, wire format, and runtime invariant in Premier.
---

A plain-English and technically exact reference for every core concept, protocol, wire format, and runtime invariant in Premier. Each entry starts with a short intuition before giving the exact specification.

## A

### `Async` vs `Durable` (Two-Color Effect Lattice)

- **Intuition:** Premier splits TypeScript functions into two flavors: `Async` functions run ephemerally in memory like normal Workers code, while `Durable` functions automatically checkpoint their execution state to SQLite so they survive crashes, deploys, and multi-week sleeps.
- **Technical:** A static two-color effect lattice (`Sync <= Async`, `Durable` separate) enforced at compile time (`PREMIER_E101`, `PREMIER_E102`). `Durable` functions compile to resumable state machines and call ephemeral `Async` I/O strictly through `ctx.step(...)`. Calling raw un-stepped `Async` or non-deterministic `Date.now()` / `Math.random()` inside `Durable` is rejected at compile time (`PREMIER_E101`, `PREMIER_E243`).

## C

### `Cell` (SQLite-Backed Durable Actor)

- **Intuition:** A Cell is a lightweight, single-threaded virtual server addressed by a stable ID (like `order:123`) with its own private SQLite database that processes messages strictly in order and sleeps at `$0` when idle.
- **Technical:** Premier's core unit of compute and state, mapped 1:1 to a Cloudflare Durable Object with embedded SQLite (`ctx.storage.sql`) or a self-hosted `celld` partition. Provides single-writer linearizability, ACID commits spanning user repositories and 21 `_premier_*` system tables, alarm-backed timers, hibernatable WebSockets, and a `10 GiB` DO SQLite ceiling backed by transparent R2 spillover.

### `celld` (Self-Hosted Stateful Cell Daemon and S3 CAS Leases)

- **Intuition:** `celld` is Premier's open-source self-hosted daemon that runs your exact same Cell code on Kubernetes or bare metal, with zero Cloudflare lock-in and no etcd or ZooKeeper cluster to operate.
- **Technical:** Pairs open-source `workerd` with local SQLite WAL files replicated to S3-compatible object storage. Single-writer ownership uses S3 conditional compare-and-swap leases (`If-Match: <etag>`). Planned Blue/Green upgrades run a strict 3-step `preStop` handoff (stop writes and drain, flush final WAL/snapshot, write `(last_lsn, fencing_token)` via `If-Match` CAS) delivering `< 5s` failover with zero split-brain.

### `channel` vs `stream` (Hibernatable WebSockets vs Credit-Based Streams)

- **Intuition:** Use a `channel` for long-lived two-way live connections (chat, multiplayer, dashboards) that stay open at `$0` while the Cell sleeps; use a `stream` for one-way backpressured flows (LLM tokens, bulk exports) where the consumer controls speed.
- **Technical:** `channel` wraps Cloudflare Hibernatable WebSockets (`setWebSocketAutoResponse` for zero-wake pings), bounded `_premier_channel_log` replay (`?afterSeq=N`), Dual-Gate auth checks on both inbound `webSocketMessage()` and outbound `ws.send()`, and `~3m` lease renewals (`authExpiresAt <= 6m`). `stream` provides credit-based SSE/RPC backpressure with `maxOpenStreamsPerSession = 8` and `streamIdleTimeoutMs = 30_000`.

### `Class A / Class B / Class C` (Deploy Evolution Classification)

- **Intuition:** Before every deploy, Premier compares your new code against `types.lock` and classifies every change as safe to hot-swap (`Class A`), upgradeable with a small migration function (`Class B`), or breaking so running workflows stay pinned to their original bundle (`Class C`).
- **Technical:** Computed by coinductive `is_subtype` over Moore-minimized `STIR` fingerprints and CFG suspension labels: **Class A** (structural subtype and compatible CFG, instant hot-swap), **Class B** (state shape changed with compiler-verified `premier.upgrade` forward lens; `PREMIER_E402` if missing), **Class C** (control-flow, label, or jurisdiction break; pinned Ed25519 R2 bundle executed via Tiered Dynamic Workers; `PREMIER_E403` if unacknowledged).

### `CompRecord` (`0..5`, especially `t: 4` `CANCEL` and `t: 5` `CONTINUE_AS_NEW`)

- **Intuition:** When a durable function finishes, throws, breaks out of a loop, gets canceled, or rolls over into a new generation, Premier tracks why control is unwinding so `finally` blocks and Saga undo steps always run in the exact right order.
- **Technical:** Compiler-lowered abrupt completion record persisted on `$f.$comp` across `try`/`finally` suspension points: `0` (`NORMAL`), `1` (`RETURN`), `2` (`THROW`), `3` (`BREAK`/`CONTINUE`), `4` (`CANCEL`: skips user `catch {}` blocks so cancellation cannot be swallowed while draining `finally` blocks and LIFO `_premier_compensations`), and `5` (`CONTINUE_AS_NEW`: unwinds `finally` blocks cleanly before O(1) generation swap while rejecting new `ctx.compensate()` registrations).

### `continueAsNew` (True O(1) Two-Phase Generation Rollover)

- **Intuition:** Long-running AI agents or eternal billing loops would eventually bloat their history; `ctx.continueAsNew(nextInput)` cleanly starts a fresh generation without disconnecting open WebSockets or losing incoming webhooks.
- **Technical:** Fail-fast checks pending compensations before emitting `CompRecord { t: 5 }`. Phase 1 (Async) spills `nextInput` if `> 512 KiB` and flushes generation `g` replay data to R2 with zero SQLite mutation. Phase 2 (strictly O(1) `transactionSync` CAS) guards `status === 'RUNNING'` and `fencing_token`, marks generation `g` `REAPING`, bumps `generation_seq = g + 1`, and inserts a fresh root frame with zero bulk `UPDATE` on `_premier_events`.

## D

### `DecodeProfile` (`WIRE_EXTERNAL` / `WIRE_SANDBOX` / `STORAGE_LOCAL`)

- **Intuition:** Bytes coming off the public internet need far tighter restrictions than bytes read from your own SQLite database; every `Premier-CDE` decode call must explicitly name which trust level applies.
- **Technical:** Explicit non-defaulted decoder policy: **`WIRE_EXTERNAL`** (`maxBytes = 256 KiB`, `maxDepth = 32`, rejects `deflate-raw`, cycles `Tag 28/29`, internal tags `40963`/`40965`/`40966`/`40967`, and error `stack`), **`WIRE_SANDBOX`** (container / untrusted executor replies: `maxDecompressedBytes = 4 MiB` streaming abort, `maxDepth = 64`, rejects cycles and internal tags), and **`STORAGE_LOCAL`** (DO SQLite / verified R2 spillover: permits backward `Tag 28/29` refs and internal tags with `4 MiB` streaming inflate abort).

### `DurableFnRef` (`Tag 40967`)

- **Intuition:** Plain JavaScript functions cannot be written to SQLite; a `DurableFnRef` is a safe, serializable pointer to a compiled durable function so Saga compensations and callbacks survive restarts.
- **Technical:** `Premier-CDE` internal **`Tag 40967`** encoding `[fnId, fnHash]`. Permitted only under `STORAGE_LOCAL` (hard-rejected on `WIRE_EXTERNAL` and `WIRE_SANDBOX`).

## F

### `Forward Lens` (`premier.upgrade`)

- **Intuition:** A Forward Lens is a small, pure function you write to convert an old saved checkpoint shape into the new shape so sleeping workflows upgrade seamlessly the next time they wake up.
- **Technical:** Pure, deterministic, side-effect-free upgrade function registered via `premier.upgrade(...)` that upgrades a Class B breaking local-variable or schema change (`V1 -> V2 -> ... -> Vk`). Applied lazily on hydration after R2 spillover reads complete, and committed atomically inside a single `transactionSync()`.

## G

### `GCRA` (Generic Cell Rate Algorithm in `premier.limiter`)

- **Intuition:** GCRA is a mathematically exact rate limiter that stores just one timestamp per key, with no sliding-window request logs and no background refill timers.
- **Technical:** Built-in `premier.limiter({ strategy: "rateLimit" })` stored as `kind = 2` (`expires_at_ms = tat_ms`) in `_premier_leases`. Admits iff `newTat - burst * T <= now` (1 `rowsWritten` in exact mode, 0 `rowsWritten` on hot path in soft RAM mode) and rejects with **0 `rowsWritten`** (immune to DDoS write amplification) and exact `retryAfterMs`.

## H

### `Hibernation` (`$0` Idle DO Sleep and `setWebSocketAutoResponse`)

- **Intuition:** When a Cell is not actively running a turn, Cloudflare unloads it from RAM while keeping alarms armed and WebSockets open at the edge, so idle workflows and live sockets cost `$0`.
- **Technical:** Cells yield to hibernation immediately after Phase 3 `transactionSync()` + same-turn `setAlarm()`. `channel` WebSockets configure `setWebSocketAutoResponse("ping", "pong")` for zero-wake heartbeat pings, enforce a compact `serializeAttachment()` budget, and never store raw JWTs or cookies in attachments.

## I

### `Isolate Memory Lease Table`

- **Intuition:** Multiple Durable Objects share one 128 MiB Cloudflare V8 isolate; this internal memory ledger prevents concurrent R2 reads or aborted DOs from leaking memory or OOM-crashing neighboring Cells.
- **Technical:** Module-scoped `Map<symbol, { doId, instanceEpoch, bytes, expiresAt }>` capping active hydration/pump heap at **`8 MiB/DO`** and **`32 MiB` isolate-wide** (accounting `decompressedBytes * 2`). Concurrent ops within the same `instanceEpoch` stack their leases; prior leases for `doId` auto-evict only when `lease.instanceEpoch !== currentInstanceEpoch` or `now >= expiresAt` (`30s` TTL).

## J

### `Jurisdiction Pinning` (`eu` / `fedramp`)

- **Intuition:** For EU GDPR or US FedRAMP customers, data and compute must never leave their legal region; Premier enforces this fail-closed so a misconfiguration fails safely instead of silently leaking across borders.
- **Technical:** Pins DO namespaces (`jurisdiction: "eu" | "fedramp"`), regional R2 buckets, regional Tier B LRU caches, `SealedRef` (`Tag 40964`) jurisdiction tags, and regional per-tenant `TenantKeyRegistry` cold-boot RPCs (failing closed with `503` on outage). Mandates `placement: { mode: "off" }` on multi-jurisdiction Edge Ingress Workers.

## M

### `MCP Code Mode`

- **Intuition:** When an AI agent has dozens of tools, calling them one JSON round-trip at a time burns tokens and latency; MCP Code Mode lets the agent submit a short TypeScript snippet that runs in a zero-secret sandbox against your typed tools.
- **Technical:** `premier.mcp(...)` v2 automatically activates Code Mode for `>= 16` tools, executing agent-authored code strictly inside `PREMIER_UNTRUSTED_EXECUTOR` (zero `env` secrets, `PremierOutboundGuard`, `WIRE_SANDBOX` `DecodeProfile`, bounded CPU/memory caps).

## O

### `Outbox / Inbox Pattern` (`_premier_outbox` / `_premier_inbox`)

- **Intuition:** To make sure inter-Cell calls, logout fan-outs, and outbound webhooks are never lost and never double-processed across crashes, the sender writes outgoing jobs alongside its database update, and the receiver deduplicates incoming keys.
- **Technical:** Two `WITHOUT ROWID` Core tables: `_premier_outbox` (commits outbound dispatches atomically inside `transactionSync()`, drained by Alarm Pump P1 at concurrency 4, deleted on ack) and `_premier_inbox` (deduplicates incoming calls and webhook `delivery_id`s with TTL pruning).

## P

### `PITR` and `RESTORED_PAUSED`

- **Intuition:** If a bug corrupts a Cell, you can rewind its SQLite database to any second in the past 30 days, and Premier wakes it in a paused quarantine state so old side effects do not re-fire before you reconcile them.
- **Technical:** Combines `>= 31d` R2 soft-delete/Object-Lock and `DECRYPT_ONLY` key retention with a fail-closed cold-boot restore check against regional `TenantKeyRegistry`. On rewind, bumps `boot_epoch`, increments all active `fencing_token`s, transitions `PENDING` outbox rows to `QUARANTINED_POST_RESTORE`, and cross-references R2 `PRMR` replay logs before resuming.

### `Premier-CDE` (`PC\x01` RFC 8949 Section 4.2 Deterministic CBOR Codec)

- **Intuition:** `Premier-CDE` is Premier's tiny (`<= 4 kB` gzip), zero-dependency binary format, richer than JSON (supporting `Date`, `BigInt`, `Map`, `Set`, `URL`, `Uint8Array`, and cyclic graphs) and guaranteed to produce bit-identical bytes in both TypeScript and Rust.
- **Technical:** 4-byte envelope header `0x50 0x43 0x01 <flags>` (`PC\x01`, `bit 0 = deflate-raw`, `bit 1 = R2 spillover`, `bit 2 = Tag 28/29 cycles`) followed by RFC 8949 section 4.2 deterministic CBOR (`-0.0 -> +0`, canonical quiet `NaN` `0xf97e00`, definite lengths, shortest ints/floats, length-first sorted keys, forbidden `__proto__`/`constructor`/`prototype`). Machine-verified across 12 normative vectors (`TV-01` to `TV-12`) and 10 reject vectors (`AV-01` to `AV-10`).

### `PremierOutboundGuard`

- **Intuition:** Whenever a workflow, webhook, or sandboxed worker calls an external URL, `PremierOutboundGuard` blocks private and cloud-metadata IPs and prevents DNS-rebinding tricks at the transport layer.
- **Technical:** Host-side egress firewall injected via `globalOutbound`. Resolves DNS once, rejects RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), loopback (`127/8`, `::1`), link-local/metadata (`169.254/16`, `fe80::/10`), CGNAT (`100.64/10`), and IPv6-mapped IPv4 (`::ffff:0:0/96`), pins the validated IP to defeat DNS-rebinding TOCTOU, disables redirects by default, and enforces step-barrier tokens.

## R

### `R2 Spillover` and `_premier_blob_refs`

- **Intuition:** When a checkpoint value or upload gets too big for SQLite, Premier automatically encrypts and stores it in R2 while keeping a tiny, crash-proof reference-counted pointer in SQLite.
- **Technical:** Spills frames `> 512 KiB` compressed (`> 4 MiB` raw) to `${jur}/${cellIdHex}/${blob_id}` (UUIDv7) encrypted with per-blob HKDF `K_blob` and immutable AAD. Tracked in `_premier_blob_refs` (`WITHOUT ROWID`) with key-version-isolated dedup and strictly monotonic `PENDING -> ACTIVE -> DELETING` states.

### `Replay-Free Continuation`

- **Intuition:** Older durable workflow engines recover from sleep by re-running your function from line 1 against an event log; Premier compiles `Durable` functions into a state machine that jumps straight to the exact line where it paused.
- **Technical:** Rust compiler lowers AST to CFG IR to flat `switch ($f.$pc)` dispatch persisting only live local variables per suspension point. Eliminates `O(N)` replay CPU/billing, replay-history size ceilings, and non-determinism replay bugs.

## S

### `Saga` and `_premier_compensations`

- **Intuition:** If step 3 of a booking workflow fails after flights and hotels were reserved in steps 1 and 2, Premier automatically runs the undo functions in reverse order, even if the server crashed in between.
- **Technical:** Persisted in `_premier_compensations` (`WITHOUT ROWID`, keyed by `(execution_id, generation, seq)` with `promoted_seq`, `blob_ids_json`, status `REGISTERED -> RUNNING -> SUCCEEDED | DLQ`, and deterministic `idempotency_key`). Child frames and `ctx.all` branches promote compensations to their parent on normal exit and unwind in strict LIFO order on unhandled throws or `CANCEL`.

### `SealedRef<T>` (`Tag 40964`)

- **Intuition:** A `SealedRef<T>` is a tamper-proof encrypted claim check you can hand to a browser or container so they can upload/download a file or call a scoped Cell without seeing internal IDs or crossing regions.
- **Technical:** HMAC/AEAD capability token serialized as `Premier-CDE` **`Tag 40964`** binding resource identity, expiry, `kid`, caller AAD, and `jurisdiction`. Permitted on `WIRE_EXTERNAL` and verified fail-closed before routing.

### `Secret<T>` and `SecretRef` (`Tag 40965`)

- **Intuition:** Wrapping API keys in `Secret<T>` makes it impossible to accidentally log them, return them to a browser, or save plaintext credentials inside a workflow checkpoint.
- **Technical:** Static value-kind boundary (`PREMIER_E301`, `PREMIER_E312`) forbidding raw `Secret<T>` values from crossing suspension points or wire boundaries. Durable workflows hold an opaque **`SecretRef` (`Tag 40965`, `{ keyName }`)** resolved via `ctx.secret(...)` strictly inside a `ctx.step` at execution time.

### `Shadow-Stack Guard`

- **Intuition:** Because compiled durable functions track their call stack in SQLite, this 4-layer safety net guarantees no uncompiled JavaScript callback can ever corrupt or call into a durable workflow illegally.
- **Technical:** Four-layer runtime enforcement around the active `$premierFrame` handle: static effect/escape diagnostics, non-enumerable branded `$premierFrame` token checked on every suspension entry, `AsyncLocalStorage` per-turn fencing token preventing detached microtask smuggling, and per-fiber `fencing_token` CAS inside `transactionSync()`.

### `STIR` (Semantic Type IR)

- **Intuition:** Reordering fields or renaming a type alias does not change what your data means; `STIR` hashes the true structural meaning of your TypeScript types so clean refactors never cause false breaking-change alarms.
- **Technical:** Canonical deterministic finite automaton representation of `PremierTypeIR` minimized via Tarjan SCC + Moore bisimulation for equi-recursive equivalence (`t1:<sha256>`), powering coinductive `is_subtype` and `types.lock` Class A/B/C deploy diffs.

### `Storable` vs `Wire` Value Kinds

- **Intuition:** `Storable` values can be safely frozen in SQLite for months (strings, objects, `Date`, `BigInt`, `UploadHandle`), while `Wire` values only exist during live network calls (streams, RPC stubs, channels).
- **Technical:** Compile-time value-kind classification enforced by `premier_analyzer`: `Storable` values serialize deterministically via `Premier-CDE` (`PC\x01`) and may cross durable suspension points; `Wire` values trigger `PREMIER_E301` if live across a suspension point.

## T

### `types.lock`

- **Intuition:** `types.lock` is a committed lockfile for your live workflows, RPC contracts, and database schemas, letting CI prove a deploy will not corrupt sleeping workflows before a single byte hits production.
- **Technical:** Canonical JSON lockfile sorted by RFC 8785 section 3.2.3 UTF-16 code units with a `lock1:<sha256>` integrity digest. Records STIR types, workflow suspension labels, Cell jurisdictions, RPC/event contracts, and DB columns.

## U

### `UploadHandle`

- **Intuition:** Instead of uploading a 50 MB PDF through a Durable Object (which would OOM it), the client streams straight to R2 using a signed `SealedRef` URL and hands your workflow a tiny `UploadHandle` once verified.
- **Technical:** Compact `Storable` CBOR struct (`{ uploadId, cellId, jur, sizeBytes, mime, sha256, etag }`) returned after magic-byte verification and `PENDING -> ACTIVE` commit in `_premier_blob_refs` (`0 B` DO RAM during transfer).

### `usd_nanos`

- **Intuition:** Floating-point decimals cause rounding bugs on sub-cent AI token bills; `usd_nanos` tracks every LLM call and tenant cost in whole billionths of a US dollar (`10^-9 USD`).
- **Technical:** Exact 64-bit integer used in `_premier_ai_ledger`'s 2-phase Reserve-to-Settle budget accounting and real-time per-tenant COGS attribution.

## Quick Reference: Tags, Tables, and Budgets

| Artifact | Identifier / Budget | Purpose |
| :--- | :--- | :--- |
| `Premier-CDE` Header | `PC\x01<flags>` (`0x50 0x43 0x01 <flags>`) | Deterministic RFC 8949 section 4.2 CBOR 4-byte envelope |
| CBOR Semantic Tags | `40963` / `40964` / `40965` / `40966` / `40967` | `InternalDurableRef` / `SealedRef` / `SecretRef` / `R2SpilloverPointer` / `DurableFnRef` |
| `CompRecord` Kinds | `t: 0..5` | `0` Normal, `1` Return, `2` Throw, `3` Break/Continue, `4` `CANCEL`, `5` `CONTINUE_AS_NEW` |
| SQLite System Schema | **21 tables** (13 Core + 8 Subsystem), **17 partial indexes** | Zero KV, zero Queues, zero `PRAGMA user_version` |
| Isolate and Bundle Caps | `8 MiB/DO`, `32 MiB/isolate`, `<= 15 kB` client, `<= 4 kB` codec | `instanceEpoch`-tagged Lease Table and CI size gates |
