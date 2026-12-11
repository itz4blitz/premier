# ADR-0020: AI-Agent-Native Primitives, Zero-Boilerplate MCP v2 & Code Mode, `continueAsNew` & `premier replay` Wire Spec

> **Status: Implemented (runtime, compiler, core, AI agent, MCP v2 / Code Mode, O(1) `continueAsNew` chunk reaping, and encrypted `PRMR...RMRP` replay / `--live-fork` engine).** Checked against the source on 2026-12-11.
> - **Implemented:** `premier.mcp(...)` (`@premierdev/core`), stateless-first MCP v2 Streamable HTTP (`2026-07-28` + HMAC `Mcp-Session-Id` for `2025-11-25`), RFC 9728 OAuth Protected Resource discovery, `403 insufficient_scope` step-up, attenuated `SealedRef`, AOT `compileMcpCatalog` + `premier.d.ts` + BM25/trigram `catalogIndex`, Auto Code Mode (`>= 16` tools) with air-gapped Node `worker_threads` (`createNodeCodeModeLoader`) and Cloudflare Dynamic Worker (`createCloudflareCodeModeLoader`) executors, Cloudflare DO/Worker `mcp` mounting, Migration #13 (`_premier_generations` `REAPING -> ARCHIVED`, `generation` tagging on `_premier_steps`/`_premier_compensations`), compiler pre-flight `$ctx.__preflightContinueAsNew` (`PendingCompensationsError` skipping user `finally`), `t: 5` `IllegalStateError`, `ContinuationLoopError`, Alarm Pump P2 `reapGenerationsChunk(500)` with `_premier_blob_refs` release + `premier.compacted` lifecycle/channel fan-out, encrypted `PRMR...RMRP` replay container (pre-buffer secret scrubbing, verify-before-decompress, 64 MiB zip-bomb guard), `ReplayInterceptor` (`--live-fork --at-step N`, exit 42 divergence, `hard-deny-stub` egress firewall, `diffReplayTapes`), and `@premierdev/ai/agent` (`durableTool`, HITL RBAC `addToolApprovalResponse`/`verifyToolApprovalResponse`, `maxConsecutiveToolErrors = 5` circuit breaker, `maxGenBudgetNanos`).
> - **Remaining (tracked in Slice 10 / ADR-0011):** CLI subcommand shell wiring for `premier replay` (`writeForkReplayArtifact` and `writeMcpCatalogArtifacts` are already in `@premierdev/cli`).

- **Status:** Implemented (core/compiler/runtime/AI/MCP/replay)
- **Date:** 2026-12-09
- **Deciders:** Premier AI & Agent Platform Architecture
- **Depends On:** [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0013](ADR-0013-security-threat-model-and-capability-auth.md), [ADR-0014](ADR-0014-structured-concurrency-stacks-and-cancellation.md), [ADR-0015](ADR-0015-production-ops-billing-alarms-and-observability.md)

---

## 1. Zero-Boilerplate MCP Server v2 & Auto Code Mode (`premier.mcp(...)`)

### 1.1 Five-Line Production Export & Build-Time Catalog Compilation
Developers expose any subset of Premier `worker`, `cell`, or `durable` functions as a stateless-first **MCP v2 Streamable HTTP** server (`@modelcontextprotocol/server` v2, protocol `2026-07-28` + HMAC stateless `Mcp-Session-Id` compat for `2025-11-25`) with RFC 9728 OAuth Protected Resource Metadata in 5 lines:

```ts
export const opsMcp = premier.mcp({
  name: "acme-ops",
  version: "1.0.0",
  auth: { issuer: "https://auth.acme.com", audience: "https://mcp.acme.com" },
  tools: { getOrder, refundOrder, listInvoices, runTestsInSandbox },
  mode: "auto", // "direct" | "codemode" | "auto" (auto-switches to Code Mode when tools >= 16)
});
```

At build time (`premier build`), Premier emits a frozen `McpCompiledCatalog`:
1. Ahead-of-time **`StandardJSONSchemaV1`** (`draft-2020-12`) tool schemas + compiled synchronous `StandardSchemaV1` validators.
2. Automatic MCP tool annotations (`readOnlyHint`, `idempotentHint`, `destructiveHint`, `longRunningHint`).
3. Compact TypeScript ambient declarations (`premier.d.ts`) + static inverted BM25/trigram index (`catalogIndex.json`) for sub-millisecond Code Mode `search()`.

### 1.2 RFC 9728 OAuth Discovery, Step-Up Scopes & `SealedRef` Attenuation
- Auto-mounts `GET /.well-known/oauth-protected-resource` (and path-scoped `.../<mountPath>`).
- Returns `401` (`WWW-Authenticate: Bearer resource_metadata=...`) when unauthenticated and `403` (`error="insufficient_scope"`) for step-up authorization; filters `tools/list` and Code Mode `search()` strictly by `ctx.auth.scopes`.
- Mints a single-invocation attenuated **`SealedRef`** (`allowedTools`, `maxInvocations`, `tenantId`, `expMs <= now + 60_000`) before dispatching into any `cell`, `durable`, or Dynamic Worker isolate.

### 1.3 Cloudflare Code Mode (`search()` + `execute()`: 95%-99% Token Reduction)
When `mode === "codemode"` (or `auto` with `>= 16` tools), `premier.mcp(...)` collapses the catalog to two MCP tools (~900 tokens total):
- **`search({ query, tags?, limit? })`**: Sub-ms edge BM25/trigram search returning TypeScript signatures filtered by `ctx.auth.scopes`.
- **`execute({ code, timeoutMs? })`**: Runs LLM-generated async JS/TS inside an ephemeral, air-gapped Dynamic Worker (`env.LOADER.load({ globalOutbound: null, env: { HOST: ExecutionHostStub } })` inside `PREMIER_UNTRUSTED_EXECUTOR`, ADR-0009/0013 - zero `env` secrets, zero network egress!).
  - Every `await premier.<toolName>(args)` routes over Workers RPC to `ExecutionHostStub.invoke`, which verifies `sealedRef.allowedTools`, decrements `maxToolCalls` (default `32`), validates via `StandardSchemaV1`, enforces `maxReturnBytes = 512 KiB` & `maxConsoleBytes = 64 KiB`, and passes through **`CapabilityInterceptor`** so nested Code Mode tool calls are transparently recorded for `premier replay`!

---

## 2. `ctx.continueAsNew(nextInput, options?)` for Eternal / 1,000-Turn AI Agents

Prevents long-horizon agents from hitting `maxSteps = 1_000`, `maxRowsWritten = 10_000`, or 10 GB DO SQLite bloat while maintaining **zero WebSocket disconnects**, **zero lost early-arrival events**, and **zero single-transaction purge blowouts**:

1. **Pre-Flight & Fail-Fast Saga Guardrails (v5):** Before emitting `CompRecord { t: 5 }`, immediately fail-fast with `PendingCompensationsError` if any `REGISTERED` rows exist in `_premier_compensations` and `{ commitCompensations: true }` was NOT passed (preventing user `finally` blocks from running before an aborted handoff!). Then lower as `CompRecord { t: 5 }` (ADR-0005), unwinding enclosing `finally` blocks cleanly (aborting handoff if a `finally` throws; rejecting any new `ctx.compensate()`/`ctx.onRollback()` registration during `t: 5` unwind with `IllegalStateError`!). Validate `nextInput` against `StandardSchemaV1` (`<= 256 KiB` inline cap); trip `ContinuationLoopError` if `continuations_last_60s >= 20` OR `consecutive_zero_step_continuations >= 3`.
2. **Phase 1 (Async, Zero SQLite State Mutation - Idempotent R2 Archive):**
   - Spill `nextInput` (if `> 512 KiB`) using ADR-0007's `PENDING` `_premier_blob_refs` protocol, archive optional `archiveTranscript` (scrubbed → Zstd `<= 64 MiB` → AES-256-GCM), and flush Gen `g`'s replay segment (`replays/v1/${tenantId}/${executionId}/${bundleHash}.g${generationSeq}.ndjson.zst.enc`). **Do NOT mutate `_premier_generations` in Phase 1.**
3. **Phase 2 (Strictly O(1) Atomic `transactionSync` CAS Swap, v5):**
   - **Cancel-Race & Saga CAS Guard:** Assert `execution.status === 'RUNNING'`, `active_generation === g`, `fiber.fencing_token === expected`, AND (when `!commitCompensations`) zero `REGISTERED` rows in `_premier_compensations` (when `commitCompensations: true`, transition Gen `g` compensations to `REAPING` so P2 decrements their `blob_ids_json`!). If a `CANCEL` arrived during Phase 1's async R2 I/O, abort handoff immediately and let `CANCEL` unwind (never resurrect a cancelled workflow!).
   - Mark Gen `g` as `REAPING` in `_premier_generations` (ring-buffered to latest 100), increment `generation_seq = g + 1` & `lifetime_steps`, reset `step_seq = 0`, `rows_written = 0`, `same_label_streak = 0`, and insert fresh `depth = 0` root frame with `nextInput`: **strictly O(1) writes!**
   - **Zero-Write Carry-Forward of Buffered Events (v5 True O(1)):** Perform **NO** `UPDATE _premier_events` on rollover! Unconsumed events remain visible across generations via monotonic query `WHERE execution_id = ? AND event_key = ? AND visible_gen <= active_generation AND consumed_by_fiber IS NULL ORDER BY event_seq ASC LIMIT 1` (indexed by `idx_events_unconsumed`) - preserving true O(1) swap latency even under 10k-event backpressure while guaranteeing zero lost webhooks!
   - **PRESERVES (Generation-Agnostic):** `execution_id`, `tenant_id`, `trace_ctx.root`, attached Hibernation WebSockets (`ctx.getWebSockets()`), `_premier_inbox` (timestamp-TTL-pruned, NEVER purged on rollover!), `_premier_channel_log`, `_premier_channel_watermarks`, and `_premier_ai_ledger` lifetime totals!
4. **Incremental Background Reclamation:** Alarm Pump P2 chunk-deletes `REAPING` Gen `g` rows (`_premier_steps`, old frames, committed `_premier_compensations`, and **only** `consumed_by_fiber IS NOT NULL` Gen `< active_generation` rows from `_premier_events`, `LIMIT 500`/tick, atomically decrementing `_premier_blob_refs` for every deleted row's `blob_ids_json`!), emits `{ type: "premier.compacted", generation: g + 1, archiveKey }` over active channels, and runs `PRAGMA incremental_vacuum(128)` when `freelist_count > 512`.

---

## 3. First-Class Durable LLM & HITL Tool Pattern (`@premierdev/ai`)

- **Split-Plane Architecture with 2-Phase Reserve → Settle Budget Ledger (Zero DO Pinning & Zero Parallel Overspend!):**
  1. **DO Atomic Reserve (`< 2 ms`, `transactionSync`):** Track costs in exact integer **`usd_nanos`** (`10^-9 USD`, max `$9.2B`, preventing sub-micro truncation on ultra-cheap models; or `ceil()` to `usd_micros`). Before every outbound LLM call (including 10 parallel `ctx.map` calls!), atomically **RESERVE** worst-case `max_tokens` cost against `maxLlmTokens` (500k/gen, 5M lifetime) and `maxUsdEstimate` ($5/gen, $50 lifetime) inside `transactionSync()`: making parallel budget overspend mathematically impossible!
  2. **Stateless Edge Worker Streaming (`1-120 s`, $0 DO duration):** Dispatches Vercel AI SDK v6 `streamText(...)` on a stateless Worker (streaming deltas over `stream` / UI Message Stream protocol) while the DO hibernates.
  3. **1-Phase Settle Checkpoint (`< 2 ms`):** On completion, stateless Worker calls back into DO to commit the turn atomically via `{ idempotent: true }` 1-phase `transactionSync` and **SETTLE** the reservation to actual token usage (releasing unused headroom). On ambiguous timeout/crash after provider call, record `AMBIGUOUS_ESTIMATE` (never silently refunding reserved budget to `$0`!) and enforce `maxConsecutiveToolErrors = 5`.
- **Human-in-the-Loop Tool Approval:** Bridges Vercel AI SDK v6 `tool({ needsApproval })` directly to `ctx.waitEvent("approval:" + toolCallId, { timeout })`: hibernating the DO at $0 until an authenticated approver submits `addToolApprovalResponse(...)` (verified via `ctx.auth` RBAC), then executing approved tools inside `premier.container`.

---

## 4. `premier replay` (`v1.5`) Binary Container & `--live-fork` Algorithm

### 4.1 Encrypted Binary Container (`PRMR` … `RMRP`, `.ndjson.zst.enc`)
- **Path:** `replays/v1/${tenantId}/${executionId}/${bundleHash}.ndjson.zst.enc` (and `.g${generationSeq}.ndjson.zst.enc` for `continueAsNew` generations `g >= 1`).
- **Layout (Big-Endian):** `magic ("PRMR", 4B)` | `format_version (0x0001, 2B)` | `flags (2B)` | `kid_len (2B)` | `kid` | `nonce (12B)` | `decompressed_len (4B, MUST <= 64 MiB)` | `ciphertext_len (8B)` | `aad_hash (32B)` | `ciphertext (AES-256-GCM over Zstd)` | `gcm_tag (16B)` | `hmac_footer (32B HMAC-SHA256)` | `footer_magic ("RMRP", 4B)`.
- **Pre-Buffer Scrubbing & Verify-Before-Decompress:** Scrub secrets/tokens into deterministic sentinels `"[REDACTED:<rule>:<sha256_8>]"` BEFORE buffering; derive separate `encKey` and `macKey` via HKDF-SHA256; verify `magic`/`footer_magic` → `decompressed_len <= 64 MiB` → constant-time `hmac_footer` → `AES-256-GCM(AAD)` → streaming Zstd byte-cap abort.
- **Canonical NDJSON Records (RFC 8785 JCS):** `turn_start`, `cap_call`, `cap_result`, `step_commit`, `event_rx`, `llm_meta`, `turn_end`.

### 4.2 `--live-fork --at-step N --patch ./src` Matching & Egress Guard
1. **Prefix Phase (`step <= N`):** `ReplayInterceptor` intercepts every capability call (including nested Code Mode `ExecutionHostStub.invoke`), computes `canonicalArgsHash = SHA256(JCS(stripVolatileFields(scrub(args))))`, and checks exact `(capability, target, canonicalArgsHash)` match against the tape. Any mismatch before `step_commit(N)` **halts immediately with exit code `42`** (`REPLAY_DIVERGENCE_BEFORE_FORK`) printing a scrubbed side-by-side args diff and exact step hint.
2. **Fork Flip (`step >= N + 1`):** Flips to `LIVE_FORK` against an isolated ephemeral local DO SQLite (`zero prod writes`), restoring real clock/CSPRNG under a strict **`hard-deny-stub` egress firewall**:
   - External `http`/`llm`/webhooks/email/prod-DOs are **DENIED by default** (throws `ReplayEgressDeniedError` naming host + opt-in flag).
   - Explicit opt-in via `--allow-live-host api.anthropic.com` (rejects `*`), `--allow-live-cap llm|container`, `--mock-file`, or interactive TTY prompts for `ctx.waitEvent` HITL approvals.
   - Emits `.premier/replays/${executionId}.fork-${forkId}.ndjson.zst.enc` for `premier replay diff <orig> <fork>` (behavioral + token/USD delta comparison).
