---
title: Channels, Cron & AI
description: Shipped v0.1 runtime primitives for Hibernatable WebSockets, DST-safe cron, GCRA rate limiting, AI budget ledgers, typed RPC clients, and Premier-CDE.
---

Beyond workflows and sagas, Premier ships five production primitives directly inside `@premier/runtime`, `@premier/ai`, `@premier/client`, and `@premier/cde`.

## Hibernatable WebSockets (Channels)

`createPremierCellClass` manages Cloudflare Hibernatable WebSockets on every Cell:

- Configures `setWebSocketAutoResponse("ping", "pong")` so heartbeat pings resolve at the edge with **zero isolate wakeups**.
- Enforces `MAX_WS_ATTACHMENT_BYTES = 1536` per socket attachment so metadata stays well under Cloudflare's hibernation limit.
- Supports `?afterSeq=N` cursor replay on reconnect so clients recover missed frames cleanly after a drop.

## Cron and GCRA Rate Limiting

`@premier/runtime` ships zero-dependency, V8-ICU-backed scheduling and exact integer rate limiting:

```ts
import { parseCron, nextCronFireUtcMs, evaluateGcra } from "@premier/runtime";

// V8-ICU hourCycle: "h23" cron (handles midnight, DST spring-forward/fall-back, leap days)
const schedule = parseCron("30 2 * * *");
const nextUtcMs = nextCronFireUtcMs(schedule, Date.now(), "America/New_York", "advance");

// Exact integer GCRA rate limiter (0 rowsWritten on rejected traffic)
const decision = evaluateGcra({
  nowMs: Date.now(),
  tatMs: storedTatMs,
  emissionIntervalMs: 1000, // 1 req/s
  burstToleranceMs: 5000,   // burst of 5
});
// decision: { allowed: boolean, nextTatMs: number, retryAfterMs: number }
```

## AI Budget Ledger (`@premier/ai`)

Wrap LLM calls in `durableGenerate` to enforce hard per-execution spending caps denominated in exact integer `usd_nanos` (`10^-9 USD`):

```ts
import { durableGenerate } from "@premier/ai";

const risk = await durableGenerate<{ score: number; summary: string }>(ctx, "assess-risk", {
  model: "claude-sonnet-4-5",
  prompt: `Score refund risk for order ${input.orderId}`,
  maxCostNanos: 250_000_000n, // $0.25 hard reservation cap
});
```

Phase 1 atomically reserves `maxCostNanos` inside `transactionSync`; Phase 3 settles actual spend and releases unused headroom. If an isolate crashes mid-call, the reservation stays locked so crash loops cannot bypass your budget.

## Typed Client (`@premier/client`)

`@premier/client` batches calls over HTTP (`protocol: "premier-capnweb-json-v1"`) with optional Standard Schema v1.1 validation, idempotency keys, and cancellation:

```ts
import { createPremierClient } from "@premier/client";

const client = createPremierClient({ baseUrl: "https://api.example.com" });

const res = await client.call("refund.start", [{ orderId: "ord_1", amountCents: 4200 }], {
  idempotencyKey: "refund-ord_1",
  signal: AbortSignal.timeout(5000),
});
```

## `Premier-CDE` Codec

`@premier/cde` (`<= 4 KiB` gzip, zero dependencies) encodes deterministic RFC 8949 section 4.2 CBOR (`PC\x01`) for all checkpoints and wire tokens:

- **Supported types:** primitives, plain objects (length-first sorted keys), arrays, `Date`, `BigInt`, `Uint8Array`, `Map`, `Set` (`Tag 40960`), `RegisteredError` (`Tag 40962`), `URL` (`Tag 40968`), and cyclic/DAG graphs (`Tag 28/29` under `STORAGE_LOCAL`).
- **Internal semantic tags:** `40964` (`SealedRef`), `40965` (`SecretRef`), `40966` (`R2SpilloverPointer`), `40967` (`DurableFnRef`).
- **`DecodeProfile` limits:** `WIRE_EXTERNAL` (`256 KiB`, depth `32`, rejects cycles and internal tags), `WIRE_SANDBOX` (`4 MiB`, depth `64`, rejects cycles and internal tags), `STORAGE_LOCAL` (`4 MiB`, permits cycles and internal tags).
