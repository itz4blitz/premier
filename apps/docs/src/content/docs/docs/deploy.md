---
title: Deploy with cf 1.0
description: First-class cloudflare.config.ts deployment on Cloudflare Workers & Durable Objects.
---

Premier targets Cloudflare's **`cf` 1.0 GA** CLI (`cloudflare.config.ts` via `cf/config`) by default — no legacy `wrangler.toml` required.

```ts
import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  name: "my-premier-app",
  compatibilityDate: "2026-12-08",
  compatibilityFlags: ["nodejs_compat", "nodejs_als"],
  entrypoint,
  exports: {
    AppCell: exports.durableObject({ storage: "sqlite" }),
  },
  bindings: {
    APP_CELL: bindings.durableObject({ className: "AppCell" }),
  },
});
```

### Durable Object Production Guarantees
- **Single-Alarm Multiplexer:** All sleeps, retries, and V8-ICU crons share Cloudflare's single DO alarm slot via `_premier_timers` without clobbering.
- **KV Schema Watermark:** Cold-boot DDL runs once using synchronous `ctx.storage.kv` — zero `PRAGMA user_version`.
- **Hibernatable WebSockets:** Auto-responds `"ping"` → `"pong"` with 0 isolate wakeups and supports `?afterSeq=N` lossless replay.
