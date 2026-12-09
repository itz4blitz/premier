---
title: Channels, Cron & AI
description: Shipped v0.1 primitives for Hibernatable WebSockets, DST-safe cron, GCRA rate limiting, AI budget ledgers, typed RPC clients, and Premier-CDE.
---

Five production primitives ship inside `@premier/runtime`, `@premier/ai`, `@premier/client`, and `@premier/cde`.

## Hibernatable WebSockets (Channels)

`createPremierCellClass` manages Cloudflare Hibernatable WebSockets with zero-wake heartbeats (`setWebSocketAutoResponse("ping", "pong")`), a `1536 B` attachment cap (`MAX_WS_ATTACHMENT_BYTES`), and `?afterSeq=N` reconnect replay:

```ts title="src/chat-client.ts" {3}
// Reconnect with lastSeq to replay missed frames
const url = `wss://api.example.com/cells/room-42/ws?afterSeq=${lastSeq}`;
const ws = new WebSocket(url);

// Auto-answered at edge proxy: 0 DO wakeups
ws.addEventListener("open", () => ws.send("ping"));
ws.addEventListener("message", (ev) => {
  if (ev.data === "pong") return;
  const frame = JSON.parse(ev.data);
  lastSeq = frame.seq;
});
```

## Cron and GCRA Rate Limiting

Zero-dependency V8-ICU `hourCycle: "h23"` cron (midnight, DST spring-forward/fall-back, leap days) and exact integer GCRA rate limiting (`0 rowsWritten` on rejected traffic):

```ts title="src/schedulers.ts" {4,9}
import { parseCron, nextCronFireUtcMs, evaluateGcra } from "@premier/runtime";

// Next 02:30 AM America/New_York fire time (DST safe)
const schedule = parseCron("30 2 * * *");
const nextUtcMs = nextCronFireUtcMs(
  schedule,
  Date.now(),
  "America/New_York",
  "advance",
);

// Exact integer GCRA rate limiter (1 req/s, burst 5)
const decision = evaluateGcra({
  nowMs: Date.now(),
  tatMs: storedTatMs,
  emissionIntervalMs: 1000,
  burstToleranceMs: 5000,
});
// { allowed, nextTatMs, retryAfterMs }
```

## AI Budget Ledger (`@premier/ai`)

Wrap LLM calls in `durableGenerate` to enforce hard per-execution spending caps in integer `usd_nanos` (`10^-9 USD`):

```ts title="src/agent.cell.ts" {7}
import { durableGenerate } from "@premier/ai";

const risk = await durableGenerate<{ score: number; summary: string }>(
  ctx,
  "assess-risk",
  {
    model: "claude-sonnet-4-5",
    prompt: `Score refund risk for order ${input.orderId}`,
    maxCostNanos: 250_000_000n, // $0.25 hard pre-call cap
  },
);
```

Phase 1 atomically reserves `maxCostNanos` inside `transactionSync`; Phase 3 settles actual spend and releases unused headroom. Crashed in-flight calls stay locked so crash loops cannot bypass your cap.

## Typed Client (`@premier/client`)

Batch RPC calls over HTTP (`protocol: "premier-capnweb-json-v1"`) with Standard Schema v1.1 validation, idempotency keys, and `AbortSignal`:

```ts title="src/client.ts" {6-7}
import { createPremierClient } from "@premier/client";

const client = createPremierClient({ baseUrl: "https://api.example.com" });

const res = await client.call(
  "refund.start",
  [{ orderId: "ord_1", amountCents: 4200 }],
  {
    idempotencyKey: "refund-ord_1",
    signal: AbortSignal.timeout(5000),
  },
);
```

## `Premier-CDE` Codec

`@premier/cde` (`<= 4 KiB` gzip, zero dependencies) encodes canonical RFC 8949 section 4.2 CBOR (`PC\x01`):

```ts title="src/codec.ts" {7,10}
import { encode, decode } from "@premier/cde";

const bytes = encode({
  created: new Date(),
  ids: new Set(["a", "b"]),
  amount: 42n,
});
// Permits Tag 28/29 cycles and internal tags
const local = decode(bytes, { profile: "STORAGE_LOCAL" });
// Strict 256 KiB / depth 32 public gate
const pub = decode(bytes, { profile: "WIRE_EXTERNAL" });
```

- **Supported types:** primitives, sorted objects, arrays, `Date`, `BigInt`, `Uint8Array`, `Map`, `Set` (`40960`), `RegisteredError` (`40962`), `URL` (`40968`), cycles (`28/29`).
- **Internal tags:** `40964` (`SealedRef`), `40965` (`SecretRef`), `40966` (`R2SpilloverPointer`), `40967` (`DurableFnRef`).
