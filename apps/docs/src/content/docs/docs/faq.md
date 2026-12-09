---
title: FAQ
description: Direct answers to the sharpest engineering questions about Premier.
---

### Does Premier replace Cloudflare Workers or Durable Objects?
No — it compiles directly **onto** them. Premier emits standard ESM deployed via Cloudflare's **`cf` 1.0 GA** (`cloudflare.config.ts`) using Durable Objects with SQLite storage, Alarms, Hibernatable WebSockets, and R2.

### Why compile instead of replaying from step 0?
Replay engines re-execute user code from line 1 on every wakeup, causing subtle non-determinism bugs and wasted CPU. Premier compiles your async function into an explicit `switch ($f.$pc)` CFG so resumption is strictly **O(1)** with dead variables automatically cleared before every checkpoint.

### How do I test workflows locally without deploying?
`@premier/testing` runs your real compiled workflows on Node 24's built-in `node:sqlite` with a virtual clock (`clock.advance("7d")`), isolate eviction (`simulateEviction`), and automated crash-boundary fuzzing (`verifyCrashSafety`) in under `20 ms`.

### Can I self-host outside Cloudflare?
Yes. The compiler and runtime are 100% MIT / Apache-2.0 licensed and target `workerd` + SQLite (`ADR-0022`).
