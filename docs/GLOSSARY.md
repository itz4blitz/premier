# Premier Glossary

> **Design vocabulary.** This glossary covers the architecture specifications alongside `0.1.9` runtime concepts. For the concise developer-facing terms used in the public docs, see the [developer glossary](../apps/docs/src/content/docs/docs/glossary.md) and [implementation review](IMPLEMENTATION_REVIEW.md).

A plain-English + technically exact reference for every core concept, protocol, wire format, and runtime invariant in **Premier (`premier.dev`) v5.3** (**31 ADRs**, **21 DO SQLite system tables**). Every entry starts with a 1-2 sentence intuition before giving the exact specification and authoritative ADR link.

**A-Z Index:** [A](#a) · [C](#c) · [D](#d) · [F](#f) · [G](#g) · [H](#h) · [I](#i) · [J](#j) · [L](#l) · [M](#m) · [O](#o) · [P](#p) · [R](#r) · [S](#s) · [T](#t) · [U](#u) · [W](#w) · [Quick Reference](#quick-reference-tags-tables--budgets)

---

## A

### `Async` vs `Durable` (Two-Color Effect Lattice)

- **Intuition:** Premier splits TypeScript functions into two flavors: `Async` functions run ephemerally in memory like normal Workers code, while `Durable` functions automatically checkpoint their execution state to SQLite so they survive crashes, deploys, and multi-week sleeps.
- **Technical (v5):** A static two-color effect lattice (`Sync ⊑ Async`, `Durable` separate) enforced at compile time (`PREMIER_E101`-`E102`). `Durable` functions are compiled to resumable state machines and call ephemeral `Async` I/O strictly through `ctx.step(...)`; calling raw un-stepped `Async` or non-deterministic `Date.now()`/`Math.random()` inside `Durable` is rejected at compile time (`PREMIER_E101`, `PREMIER_E243`).
- **Authoritative ADR:** [ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md)

## C

### `Cell` (SQLite-Backed Durable Actor)

- **Intuition:** A Cell is a lightweight, single-threaded virtual server addressed by a stable ID (like `order:123`) with its own private SQLite database that processes messages strictly in order and sleeps at `$0` when idle.
- **Technical (v5):** Premier's core unit of compute and state, mapped 1:1 to a Cloudflare Durable Object with embedded SQLite (`ctx.storage.sql`) or a self-hosted `celld` partition. Provides single-writer linearizability, ACID commits spanning user Drizzle repositories and 21 `_premier_*` system tables, alarm-backed timers, hibernatable WebSockets, and a `10 GiB` DO SQLite ceiling backed by transparent R2 spillover.
- **In a Node app (0.1.8 / 0.1.9):** You can run either a persistent single-owner Node 24+ SQLite cell (`openNodeSqliteStorage` from `@premierdev/runtime/node-sqlite`, `@premierdev/runtime/node-host`) or `createWorker` (`@premierdev/runtime/worker`), which gives each execution its own gated in-memory SQLite image persisted in PostgreSQL (`postgresStore`) or a SQLite file (`sqliteStore`) with no state shared across executions.
- **Authoritative ADR:** [ADR-0001](adr/ADR-0001-vision-positioning-and-prior-art-boundaries.md), [ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0017](adr/ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)

### `celld` (Self-Hosted Stateful Cell Daemon & S3 CAS Leases)

- **Intuition:** `celld` is Premier's open-source self-hosted daemon that runs your exact same Cell code on Kubernetes or bare metal - with zero Cloudflare lock-in and no etcd/ZooKeeper cluster to operate.
- **Technical (v5):** Pairs open-source `workerd` with local SQLite WAL files replicated to S3-compatible object storage. Single-writer ownership uses S3 conditional compare-and-swap leases (`If-Match: <etag>`). Planned Blue/Green upgrades run a strict 3-step `preStop` handoff (`stop writes & drain → flush final WAL/snapshot → write (last_lsn, fencing_token) via If-Match CAS`) delivering `< 5s` failover with zero split-brain.
- **Authoritative ADR:** [ADR-0011](adr/ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)

### `channel` vs `stream` (Hibernatable WebSockets vs Credit-Based SSE/RPC Streams)

- **Intuition:** Use a `channel` for long-lived two-way live connections (chat, multiplayer, dashboards) that stay open at `$0` while the Cell sleeps; use a `stream` for one-way backpressured flows (LLM tokens, bulk exports) where the consumer controls speed.
- **Technical (v5):** `channel` wraps Cloudflare Hibernatable WebSockets (`setWebSocketAutoResponse` for zero-wake pings), bounded `_premier_channel_log` replay, Dual-Gate auth checks on **both** inbound `webSocketMessage()` and outbound `ws.send()`, and `~3m` lease renewals (`authExpiresAt <= 6m`). `stream` provides credit-based SSE/RPC backpressure with `maxOpenStreamsPerSession = 8` and `streamIdleTimeoutMs = 30_000`.
- **Authoritative ADR:** [ADR-0006](adr/ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0019](adr/ADR-0019-wire-protocols-config-and-cli.md)

### `Class A / Class B / Class C` (Deploy Evolution Classification)

- **Intuition:** Before every deploy, Premier compares your new code against `types.lock` and classifies every change as safe to hot-swap (`Class A`), upgradeable with a tiny migration function (`Class B`), or breaking so running workflows stay pinned to their original bundle (`Class C`).
- **Technical (v5):** Computed by coinductive `is_subtype` over Moore-minimized `STIR` fingerprints and CFG suspension labels: **Class A** (structural subtype & compatible CFG → instant hot-swap), **Class B** (state shape changed with compiler-verified `premier.upgrade` forward lens → lazy hydration-time transform; `PREMIER_E402` if lens missing), **Class C** (control-flow/label/jurisdiction break → pinned `ML-DSA-65` (FIPS 204) R2 bundle executed via Tiered Dynamic Workers; `PREMIER_E403` if unacknowledged).
- **Authoritative ADR:** [ADR-0008](adr/ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0018](adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md)

### `CompRecord` (`0..5`, esp. `t: 4` `CANCEL` and `t: 5` `CONTINUE_AS_NEW`)

- **Intuition:** When a durable function finishes, throws, breaks out of a loop, gets canceled, or rolls over into a new generation, Premier tracks why control is unwinding so `finally` blocks and Saga undo steps always run in the exact right order.
- **Technical (v5):** Compiler-lowered abrupt completion record persisted on `$f.$comp` across `try`/`finally` suspension points: `0` (`NORMAL`), `1` (`RETURN`), `2` (`THROW`), `3` (`BREAK`/`CONTINUE`), `4` (`CANCEL`: skips user `catch {}` blocks so cancellation cannot be swallowed while draining shielded `finally` blocks and LIFO `_premier_compensations`), and `5` (`CONTINUE_AS_NEW`: unwinds `finally` blocks cleanly before O(1) generation swap while rejecting new `ctx.compensate()` registrations).
- **Authoritative ADR:** [ADR-0005](adr/ADR-0005-cfg-lowering-liveness-and-source-maps.md), [ADR-0014](adr/ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)

### `continueAsNew` (True O(1) Two-Phase Generation Rollover)

- **Intuition:** Long-running AI agents or eternal billing loops would eventually bloat their history; `ctx.continueAsNew(nextInput)` cleanly starts a fresh generation without disconnecting open WebSockets or losing incoming webhooks.
- **Technical (v5):** Fail-fast checks pending compensations before emitting `CompRecord { t: 5 }`. **Phase 1 (Async):** Spills `nextInput` if `> 512 KiB` and flushes Gen `g`'s `PRMR` replay segment to R2 with zero SQLite mutation. **Phase 2 (Strictly O(1) `transactionSync` CAS):** Guards `status === 'RUNNING'` and `fencing_token`, marks Gen `g` `REAPING`, bumps `generation_seq = g + 1`, and inserts a fresh root frame - with **zero** bulk `UPDATE` on `_premier_events` (unconsumed events stay visible via `visible_gen <= active_generation`). Alarm Pump P2 chunk-reaps Gen `g` (`LIMIT 500`/tick) and decrements `_premier_blob_refs`.
- **Authoritative ADR:** [ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)

## D

### `DecodeProfile` (`WIRE_EXTERNAL` / `WIRE_SANDBOX` / `STORAGE_LOCAL`)

- **Intuition:** Bytes coming off the public internet need far tighter restrictions than bytes read from your own SQLite database; every `Premier-CDE` decode call must explicitly name which trust level applies.
- **Technical (v5):** Explicit non-defaulted decoder policy: **`WIRE_EXTERNAL`** (`maxBytes = 256 KiB`, `maxDepth = 32`, rejects `deflate-raw`, cycles `Tag 28/29`, internal tags `40963`/`40965`/`40966`/`40967`, and error `stack`), **`WIRE_SANDBOX`** (container / untrusted executor replies: `maxDecompressedBytes = 4 MiB` streaming abort, `maxDepth = 64`, rejects cycles & internal tags), and **`STORAGE_LOCAL`** (DO SQLite / verified R2 spillover: permits backward `Tag 28/29` refs and internal tags with `4 MiB` streaming inflate abort).
- **Authoritative ADR:** [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0013](adr/ADR-0013-security-threat-model-and-capability-auth.md)

### `DurableFnRef` (`Tag 40967`)

- **Intuition:** Plain JavaScript functions cannot be written to SQLite; a `DurableFnRef` is a safe, serializable pointer to a compiled durable function so Saga compensations and callbacks survive restarts.
- **Technical (v5):** `Premier-CDE` internal **`Tag 40967`** encoding `[fnId, fnHash]`. Permitted only under `STORAGE_LOCAL` (hard-rejected on `WIRE_EXTERNAL`/`WIRE_SANDBOX`). Referenced bundles are tracked in `_premier_compensations` and protected from premature GC by `0→1`/`1→0` version-presence accounting.
- **Authoritative ADR:** [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0009](adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

## F

### `Forward Lens` (`premier.upgrade`)

- **Intuition:** A Forward Lens is a small, pure function you write to convert an old saved checkpoint shape into the new shape so sleeping workflows upgrade seamlessly the next time they wake up.
- **Technical (v5):** Pure, deterministic, side-effect-free upgrade function registered via `premier.upgrade(...)` that upgrades a Class B breaking local-variable or schema change (`V1 → V2 → ... → Vk`). Applied lazily on hydration after R2 spillover reads complete, and committed atomically inside a single `transactionSync()` alongside `_premier_blob_refs` diffs.
- **Authoritative ADR:** [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0008](adr/ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md)

## G

### `GCRA` (Generic Cell Rate Algorithm in `premier.limiter`)

- **Intuition:** GCRA is a mathematically exact rate limiter that stores just one timestamp per key - no sliding-window request logs and no background refill timers.
- **Technical (v5):** Built-in `premier.limiter({ strategy: "rateLimit" })` stored as `kind = 2` (`expires_at_ms = tat_ms`) in `_premier_leases` (excluded from both partial indexes!). Admits iff `newTat - burst * T <= now` (1 `rowsWritten` in `durability: "exact"`, **0 `rowsWritten`** on hot path in `"soft"` RAM mode); rejects with **0 `rowsWritten`** (immune to DDoS write amplification) and exact `retryAfterMs`.
- **Authoritative ADR:** [ADR-0023](adr/ADR-0023-schedules-concurrency-debounce-and-rate-limiting.md)

## H

### `Hibernation` (`$0` Idle DO Sleep & `setWebSocketAutoResponse`)

- **Intuition:** When a Cell isn't actively running a turn, Cloudflare unloads it from RAM while keeping alarms armed and WebSockets open at the edge - so idle workflows and live sockets cost `$0`.
- **Technical (v5):** Cells yield to hibernation immediately after Phase 3 `transactionSync()` + same-turn `setAlarm()`. `channel` WebSockets configure `setWebSocketAutoResponse` for zero-wake heartbeat pings, enforce a `<= 2 KiB` Premier `serializeAttachment()` budget (vs Cloudflare's `16 KiB` ceiling), and never store raw JWTs/cookies in attachments.
- **Authoritative ADR:** [ADR-0006](adr/ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0015](adr/ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0019](adr/ADR-0019-wire-protocols-config-and-cli.md)

## I

### `Isolate Memory Lease Table` (`instanceEpoch`-Tagged `8 MiB/DO` & `32 MiB` Isolate Budget)

- **Intuition:** Multiple Durable Objects share one 128 MiB Cloudflare V8 isolate; this internal memory ledger prevents concurrent R2 reads or aborted DOs from leaking memory or OOM-crashing neighboring Cells.
- **Technical (v5):** Module-scoped `Map<symbol, { doId, instanceEpoch, bytes, expiresAt }>` capping active hydration/pump heap at **`8 MiB/DO`** and **`32 MiB` isolate-wide** (accounting `decompressedBytes * 2`). Concurrent ops within the same `instanceEpoch` stack (sum) their leases; prior leases for `doId` auto-evict **only** when `lease.instanceEpoch !== currentInstanceEpoch` (post-crash/abort reconstruction) or `now >= expiresAt` (`30s` TTL), backed by `FinalizationRegistry` and jittered alarm deferral (`250-1000 ms`) on contention.
- **Authoritative ADR:** [ADR-0015](adr/ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

## J

### `Jurisdiction Pinning` (`eu` / `fedramp` Fail-Closed Isolation & `placement: { mode: "off" }`)

- **Intuition:** For EU GDPR or US FedRAMP customers, data and compute must never leave their legal region; Premier enforces this fail-closed so a misconfiguration fails safely instead of silently leaking across borders.
- **Technical (v5):** Pins DO namespaces (`jurisdiction: "eu" | "fedramp"`), regional R2 buckets (`PREMIER_BLOBS_EU`/`FEDRAMP`, `PREMIER_BUNDLES_EU`/`FEDRAMP`), regional Tier B LRU caches, `SealedRef` (`Tag 40964`) jurisdiction tags, and regional per-tenant `TenantKeyRegistry` cold-boot RPCs (failing closed with `503` on outage). Mandates `placement: { mode: "off" }` on multi-jurisdiction Edge Ingress Workers to prevent cross-region Smart Placement detours.
- **Authoritative ADR:** [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)

## L

### `Lease` (Worker Execution Ownership)

- **Intuition:** A lease is a time-limited claim a Node worker holds on a running execution so two processes do not drive the same run at once; if the worker dies, the lease expires and another worker takes over.
- **Technical (0.1.9):** Claimed via `FOR UPDATE SKIP LOCKED` on `<schema>.cells` by advancing monotonic `epoch` and setting DB-clock `lease_until`. Active workers renew leases in batches on a timer (so steps can outlive a single lease duration); every write checks `epoch` and `seq`, and a lost lease aborts the step signal and discards the in-memory SQLite image.
- **Authoritative ADR:** [ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)

## M

### `MCP Code Mode` (`premier.mcp` v2 + `PREMIER_UNTRUSTED_EXECUTOR`)

- **Intuition:** When an AI agent has dozens of tools, calling them one JSON round-trip at a time burns tokens and latency; MCP Code Mode lets the agent submit a short TypeScript snippet that runs in a zero-secret sandbox against your typed tools.
- **Technical (v5):** `premier.mcp(...)` v2 automatically activates Code Mode for `>= 16` tools, executing agent-authored code strictly inside **`PREMIER_UNTRUSTED_EXECUTOR`** (zero `env` secrets, `globalOutbound: null` or `PremierOutboundGuard`, `WIRE_SANDBOX` `DecodeProfile`, bounded CPU/memory caps) invoking host tools only through `StandardSchemaV1`-validated RPC capabilities.
- **Authoritative ADR:** [ADR-0009](adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md)

## O

### `Outbox / Inbox Pattern` (`_premier_outbox` / `_premier_inbox`)

- **Intuition:** To make sure inter-Cell calls, logout fan-outs, and outbound webhooks are never lost and never double-processed - even across crashes - the sender writes outgoing jobs alongside its database update, and the receiver deduplicates incoming keys.
- **Technical (v5):** Two `WITHOUT ROWID` Core tables: **`_premier_outbox`** (commits outbound dispatches atomically inside `transactionSync()`, drained by Alarm Pump P1 at concurrency 4, `DELETE`d on ack) and **`_premier_inbox`** (deduplicates incoming calls and webhook `delivery_id`s with timestamp TTL pruning, preserved across `continueAsNew` rollovers).
- **Authoritative ADR:** [ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0027](adr/ADR-0027-webhooks-outbound-delivery-and-edge-gate.md)

## P

### `PITR & RESTORED_PAUSED` (30-Day DO SQLite Point-in-Time Recovery & `PRMR` Reconciliation)

- **Intuition:** If a bug corrupts a Cell, you can rewind its SQLite database to any second in the past 30 days - and Premier wakes it in a paused quarantine state so old side effects don't re-fire before you reconcile them.
- **Technical (v5):** Combines `>= 31d` R2 soft-delete/Object-Lock + `DECRYPT_ONLY` key retention with a **fail-closed** cold-boot restore check against regional `TenantKeyRegistry`. On rewind, bumps `boot_epoch`, increments all active `fencing_token`s, transitions `PENDING` outbox rows to `QUARANTINED_POST_RESTORE`, fast-forwards `active_key_version`, and cross-references non-rewound R2 `PRMR` replay logs so operators reconcile before `--resume`.
- **Authoritative ADR:** [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)

### `Premier-CDE` (`PC\x01` RFC 8949 §4.2 Deterministic CBOR Codec)

- **Intuition:** `Premier-CDE` is Premier's tiny (`~3.5 kB`), zero-dependency binary format - richer than JSON (supporting `Date`, `BigInt`, `Map`, `Set`, `Uint8Array`, and cycles) and guaranteed to produce bit-identical bytes in both TypeScript and Rust.
- **Technical (v5):** 4-byte envelope header `0x50 0x43 0x01 <flags>` (`PC\x01`, `bit 0 = deflate-raw`, `bit 1 = R2 spillover`, `bit 2 = Tag 28/29 cycles`) followed by RFC 8949 §4.2 deterministic CBOR (`-0.0 → +0`, canonical quiet `NaN` `0xf97e00`, definite lengths, shortest ints/floats, length-first sorted keys, forbidden `__proto__`/`constructor`/`prototype`). Tested against 12 hex vectors (`TV-01`-`TV-12`) and 10 reject vectors (`AV-01`-`AV-10`) in V8.
- **Authoritative ADR:** [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [PREMIER_CDE_WIRE_SPEC.md](specs/PREMIER_CDE_WIRE_SPEC.md)

### `PremierOutboundGuard` (Host-Mediated Egress & DNS-Rebinding SSRF Firewall)

- **Intuition:** Whenever a workflow, webhook, or sandboxed worker calls an external URL, `PremierOutboundGuard` blocks private/cloud-metadata IPs and prevents DNS-rebinding tricks at the transport layer.
- **Technical (v5):** Host-side egress firewall injected via `globalOutbound` on Dynamic Workers and outbound webhook delivery. Resolves DNS once, rejects RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), loopback (`127/8`, `::1`), link-local/metadata (`169.254/16`, `fe80::/10`), CGNAT (`100.64/10`), and IPv6-mapped IPv4 (`::ffff:0:0/96`), pins the validated IP to defeat DNS-rebinding TOCTOU, disables redirects by default, and enforces step-barrier tokens + `10s`/`64 KiB` caps.
- **Authoritative ADR:** [ADR-0009](adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0013](adr/ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0027](adr/ADR-0027-webhooks-outbound-delivery-and-edge-gate.md)

## R

### `R2 Spillover & _premier_blob_refs` (UUIDv7 `blob_id`, `Tag 40966`, Monotonic `PENDING→ACTIVE→DELETING`, `kid` Isolation)

- **Intuition:** When a checkpoint value or upload gets too big for SQLite, Premier automatically encrypts and stores it in R2 while keeping a tiny, crash-proof reference-counted pointer in SQLite.
- **Technical (v5):** Spills frames `> 512 KiB` compressed (`> 4 MiB` raw) to `${jur}/${cellIdHex}/${blob_id}` (UUIDv7, never reused) encrypted with per-blob HKDF `K_blob` and immutable `AAD = (jur, cellIdHex, blob_id, 0x01, kid)`. Tracked in `_premier_blob_refs` (`WITHOUT ROWID`) with key-version-isolated dedup `UNIQUE (content_hmac, kid) WHERE state = 'ACTIVE'` and strictly monotonic/terminal `PENDING → ACTIVE → DELETING` states (all `+1` before `-1` inside `transactionSync()`, never reviving `DELETING`, `31d` `gc_after` floor under `pitrSafeMode`).
- **Authoritative ADR:** [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md), [ADR-0025](adr/ADR-0025-disaster-recovery-pitr-gdpr-and-celld-ops.md)

### `Replay-Free Continuation` (`switch ($f.$pc)` CFG Lowering vs Event-Sourcing Replay)

- **Intuition:** Older durable workflow engines recover from sleep by re-running your function from line 1 against an event log; Premier compiles `Durable` functions into a state machine that jumps straight to the exact line where it paused.
- **Technical (v5):** Rust compiler lowers AST → ANF-Lite → CFG IR → flat `switch ($f.$pc)` dispatch persisting only live local variables per suspension point. Eliminates `O(N)` replay CPU/billing, replay-history size ceilings, and non-determinism replay bugs - waking from multi-week hibernation in `O(1)`.
- **Authoritative ADR:** [ADR-0005](adr/ADR-0005-cfg-lowering-liveness-and-source-maps.md), [CFG_LOWERING_WORKED_EXAMPLES.md](specs/CFG_LOWERING_WORKED_EXAMPLES.md)

## S

### `Saga & _premier_compensations` (Execution-Scoped Promoted LIFO Rollbacks)

- **Intuition:** If step 3 of a booking workflow fails after flights and hotels were reserved in steps 1 and 2, Premier automatically runs the undo functions in reverse order - even if the server crashed in between.
- **Technical (v5):** Persisted in Core Table #13 `_premier_compensations` (`WITHOUT ROWID`, keyed by `(execution_id, generation, seq)` with `promoted_seq`, `blob_ids_json`, status `REGISTERED → RUNNING → SUCCEEDED | DLQ`, and deterministic `idempotency_key`). `ctx.saga` defaults to `{ onSuccess: "promote" }`: child frames and `ctx.all` branches promote compensations to their parent on normal exit, respect the `ctx.all` join barrier on failure, wrap block-level `ctx.retry` attempts in implicit sub-sagas, and unwind in strict LIFO order on unhandled throws or `CANCEL`.
- **Authoritative ADR:** [ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

### `SealedRef<T>` (`Tag 40964` Jurisdiction-Pinned Capability Token)

- **Intuition:** A `SealedRef<T>` is a tamper-proof encrypted claim check you can hand to a browser or container - they can present it later to upload/download a file or call a scoped Cell without seeing internal IDs or crossing regions.
- **Technical (v5):** AEAD/HMAC capability token serialized as `Premier-CDE` **`Tag 40964`** (`{ v: 1, iv, alg, keyId, ciphertext }`) binding resource identity, expiry, `kid`, caller AAD, and `jurisdiction`. Permitted on `WIRE_EXTERNAL` and verified fail-closed before routing; replaces raw `InternalDurableRef` (`Tag 40963`, which is hard-rejected on the wire).
- **Authoritative ADR:** [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0013](adr/ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0028](adr/ADR-0028-static-assets-uploads-and-media-pipelines.md)

### `Secret<T>` & `SecretRef` (`Tag 40965` Zero-Leak Secret Boundary)

- **Intuition:** Wrapping API keys in `Secret<T>` makes it impossible to accidentally log them, return them to a browser, or save plaintext credentials inside a workflow checkpoint.
- **Technical (v5):** Static value-kind boundary (`PREMIER_E301`, `PREMIER_E312`) forbidding raw `Secret<T>` values from crossing suspension points or wire boundaries. Durable workflows hold an opaque **`SecretRef` (`Tag 40965`, `{ keyName }`)** resolved via `ctx.secret(...)` strictly inside a `ctx.step` at execution time; hard-rejected by `WIRE_EXTERNAL` and `WIRE_SANDBOX` decode profiles.
- **Authoritative ADR:** [ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md), [ADR-0013](adr/ADR-0013-security-threat-model-and-capability-auth.md)

### `Shadow-Stack Guard` (`$premierFrame` 4-Layer Runtime Invariant)

- **Intuition:** Because compiled durable functions track their call stack in SQLite, this 4-layer safety net guarantees no uncompiled JavaScript callback can ever corrupt or call into a durable workflow illegally.
- **Technical (v5):** Four-layer runtime enforcement around the active `$premierFrame` handle: **(1)** static effect/escape diagnostics (`PREMIER_E201`-`E205`), **(2)** non-enumerable branded `$premierFrame` token checked on every suspension entry, **(3)** `AsyncLocalStorage` (`nodejs_als`) active-frame verification preventing orphaned/escaped `ctx` use, and **(4)** per-fiber `fencing_token` CAS inside `transactionSync()` preventing stale-turn commits.
- **Authoritative ADR:** [ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0014](adr/ADR-0014-structured-concurrency-stacks-and-cancellation.md)

### `Standard Schema v1.1` (`StandardSchemaV1` + `StandardJSONSchemaV1` Zero-Dep Codegen)

- **Intuition:** Premier automatically turns your plain TypeScript types into fast runtime validators and JSON Schemas - and also interoperates cleanly with Zod, Valibot, or ArkType via the Standard Schema v1.1 spec.
- **Technical (v5):** Rust compiler lowers `PremierTypeIR` directly into monomorphic, zero-`eval`, zero-dependency objects implementing **both** `StandardSchemaV1` and `StandardJSONSchemaV1` (`@standard-schema/spec` v1.1), powering boundary RPC validation (`ADR-0006`), `premier.mcp` tool schemas (`ADR-0020`), and `premier.webhook` payload gates (`ADR-0027`).
- **Authoritative ADR:** [ADR-0006](adr/ADR-0006-wire-rpc-capnweb-and-standard-schema.md)

### `STIR` (Semantic Type IR - Moore-Bisimulation Equi-Recursive Fingerprinting)

- **Intuition:** Reordering fields or renaming a type alias doesn't change what your data means; `STIR` hashes the true structural meaning of your TypeScript types so clean refactors never cause false breaking-change alarms.
- **Technical (v5):** Canonical deterministic finite automaton representation of `PremierTypeIR` minimized via Tarjan SCC + Moore bisimulation for equi-recursive equivalence (`t1:<sha256>`), powering coinductive `is_subtype` (ground-proved-only global memoization) and `types.lock` Class A/B/C deploy diffs.
- **Authoritative ADR:** [ADR-0008](adr/ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0018](adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md)

### `Storable` vs `Wire` Value Kinds

- **Intuition:** `Storable` values can be safely frozen in SQLite for months (strings, objects, `Date`, `BigInt`, `UploadHandle`), while `Wire` values only exist during live network calls (streams, RPC stubs, channels).
- **Technical (v5):** Compile-time value-kind classification enforced by `premier_analyzer`: **`Storable`** values serialize deterministically via `Premier-CDE` (`PC\x01`) and may cross durable suspension points; **`Wire`** values (`RpcStub`, `stream`, `channel`, raw callbacks) cross RPC boundaries via Cap'n Web but trigger `PREMIER_E301` if live across a suspension point.
- **Authoritative ADR:** [ADR-0004](adr/ADR-0004-effect-lattice-value-kinds-and-shadow-stack-guard.md), [ADR-0006](adr/ADR-0006-wire-rpc-capnweb-and-standard-schema.md)

### `Store` (`postgresStore` / `sqliteStore`)

- **Intuition:** A Store is where `createWorker` keeps durable workflow executions — `postgresStore` stores them in your PostgreSQL database across multiple processes, and `sqliteStore` stores them in a single local SQLite file.
- **Technical (0.1.9):** Implements the conditional-write and ordered-wake `CellStore` contract behind `@premierdev/runtime/postgres` (PostgreSQL 13+, requiring `read committed` isolation on the pool) and `@premierdev/runtime/sqlite` (single-machine SQLite file). Stores page-diffed, compressed SQLite images (`DatabaseSync.serialize()`/`deserialize()`), write-idempotency tokens, and indexed visibility columns (`workflow`, `status`, `wake_at`, `lease_until`).
- **Authoritative ADR:** [ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)

## T

### `Tier A / Tier B / Tier C Dynamic Workers` (Bounded Multiplexer, Regional LRU, Split Executors)

- **Intuition:** To run old versions of in-flight workflows safely without hitting Cloudflare's per-DO Dynamic Worker limit or mixing untrusted AI code with your secrets, Premier splits Dynamic Workers into three strictly bounded tiers.
- **Technical (v5):** **Tier A (Slots 0-1, never evicted):** current bundle (native = 0 slots) + canary `N-1`. **Tier B (Slots 2-5, max 4 slots):** regional LRU-evicting cache over deploy-pinned `ML-DSA-65`-verified (FIPS 204) R2 bundles (`PREMIER_BUNDLES[_EU|_FEDRAMP]`), staying safely below Cloudflare's 10-DW ceiling and eliminating `eu`/`fedramp` 7-version deadlocks. **Split Tier C (0 DO slots):** overflow global legacy runs route to `PREMIER_LEGACY_EXECUTOR` (secret-broker RPC only), while all untrusted AI/MCP Code Mode runs strictly in zero-secret `PREMIER_UNTRUSTED_EXECUTOR`.
- **Authoritative ADR:** [ADR-0009](adr/ADR-0009-bounded-dynamic-worker-multiplexer-and-versions-cli.md), [ADR-0021](adr/ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

### `types.lock` (RFC 8785 JCS Deploy-Safety Contract)

- **Intuition:** `types.lock` is a committed lockfile for your live workflows, RPC contracts, and database schemas - letting CI prove a deploy won't corrupt sleeping workflows before a single byte hits production.
- **Technical (v5):** Canonical JSON lockfile sorted by **RFC 8785 §3.2.3 UTF-16 code units** with a `lock1:<sha256>` integrity digest, validated against [types-lock.v1.schema.json](specs/types-lock.v1.schema.json). Records STIR types, workflow suspension labels (`labelKind: "explicit"|"auto"`), Cell jurisdictions, RPC/event contracts, and DB columns to drive Class A/B/C diffing and Expand-and-Contract DB gates.
- **Authoritative ADR:** [ADR-0008](adr/ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0018](adr/ADR-0018-rust-compiler-ir-stir-subtyping-and-ffi.md)

## U

### `UploadHandle` (Zero-DO-Buffering `Storable` File Reference)

- **Intuition:** Instead of uploading a 50 MB PDF through a Durable Object (which would OOM it), the client streams straight to R2 using a signed `SealedRef` URL and hands your workflow a tiny `UploadHandle` once verified.
- **Technical (v5):** Compact **`Storable`** CBOR struct (`{ uploadId, cellId, jur, sizeBytes, mime, sha256, etag }`) returned after Phase 3 `PENDING → ACTIVE` commit in `_premier_blob_refs` (magic-byte MIME verified on the first 4 KiB; `0 B` DO RAM during transfer). Passed safely into durable steps and `premier.container` media pipelines (`PREMIER_E314` blocks raw `File`/`Blob`/`ReadableStream` in durable args).
- **Authoritative ADR:** [ADR-0028](adr/ADR-0028-static-assets-uploads-and-media-pipelines.md)

### `usd_nanos` (Exact Integer Monetary Unit)

- **Intuition:** Floating-point decimals cause rounding bugs on sub-cent AI token bills; `usd_nanos` tracks every LLM call and tenant cost in whole billionths of a US dollar (`10^-9 USD`).
- **Technical (v5):** Exact 64-bit integer (`INTEGER` in SQLite, max `$9.2B`) used in `_premier_ai_ledger`'s 2-phase **Reserve → Settle** budget accounting (preventing parallel overspend and sub-micro truncation on ultra-cheap models) and in real-time per-tenant COGS attribution exported via `_premier_outbox`.
- **Authoritative ADR:** [ADR-0020](adr/ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0026](adr/ADR-0026-observability-cost-attribution-and-doctor.md)

## W

### `Worker` (`createWorker` from `@premierdev/runtime/worker`)

- **Intuition:** A Worker is a plain JavaScript object you create inside your own Node app (Express, Fastify, Hono, Next.js, etc.) to start, resume, list, and inspect durable workflows backed by PostgreSQL or SQLite — distinct from a Cloudflare Worker.
- **Technical (0.1.9):** Runs `PremierCellRuntime` per execution against an in-memory SQLite image gated by `DoStorageAdapter.flush` before every external provider call or async return. Supports steps, retries, waits, `try`/`catch`/`finally`, compensations, `ctx.all`, `ctx.race`, `ctx.any`, `ctx.map`, `list`, `get`, `inspect`, and `retryCompensations`. Refuses cell-only features (`ctx.mutate`, `ctx.query`, repositories, schedules, shared limits, channels, streams, search) at registration time; enforces a 1.5 MiB per-value cap.
- **Authoritative ADR:** [ADR-0031](adr/ADR-0031-one-engine-postgres-store.md)

---

## Quick Reference: Tags, Tables & Budgets

| Artifact | Identifier / Budget | Purpose | ADR |
| :--- | :--- | :--- | :--- |
| `Premier-CDE` Header | `PC\x01<flags>` (`0x50 0x43 0x01 <flags>`) | Deterministic RFC 8949 §4.2 CBOR 4-byte envelope | [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md) |
| CBOR Semantic Tags | `40963` / `40964` / `40965` / `40966` / `40967` | `InternalDurableRef` / `SealedRef` / `SecretRef` / `R2SpilloverPointer` / `DurableFnRef` | [ADR-0007](adr/ADR-0007-durable-checkpoint-codec-and-r2-spillover.md) |
| `CompRecord` Kinds | `t: 0..5` | `0` Normal, `1` Return, `2` Throw, `3` Break/Continue, `4` `CANCEL`, `5` `CONTINUE_AS_NEW` | [ADR-0005](adr/ADR-0005-cfg-lowering-liveness-and-source-maps.md) |
| SQLite System Schema | **21 tables** (13 Core + 8 Subsystem), **17 partial indexes** | Zero KV, zero Queues, zero `PRAGMA user_version` | [ADR-0010](adr/ADR-0010-cotransactional-sqlite-outbox-facets-and-containers.md) |
| Isolate & Bundle Caps | `8 MiB/DO` · `32 MiB/isolate` · `<= 15 kB` client · `<= 4 kB` adapters | `instanceEpoch`-tagged Lease Table + CI size gates | [ADR-0015](adr/ADR-0015-production-ops-billing-alarms-and-observability.md), [ADR-0016](adr/ADR-0016-public-api-frontend-testing-and-adoption.md) |
