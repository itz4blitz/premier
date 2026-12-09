---
title: Deploy with cf 1.0
description: Configure and deploy Premier Workers, SQLite Durable Objects, and static assets using Cloudflare's cf 1.0 CLI and typed cloudflare.config.ts.
---

Premier targets Cloudflare's **`cf 1.0` GA CLI** and typed **`cloudflare.config.ts`** natively. No hand-maintained JSONC boilerplate or legacy Wrangler wrappers required.

## `cloudflare.config.ts`

Define your Worker entrypoint, SQLite Durable Object classes, static assets, and migrations in one typed TypeScript file:

```ts
import { defineConfig } from "cloudflare/config";

export default defineConfig({
  name: "premier-refund-agent",
  main: "./src/worker.ts",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"],
  assets: {
    directory: "./dist",
    binding: "ASSETS",
  },
  durableObjects: {
    bindings: [
      {
        name: "REFUND_CELL",
        className: "RefundCell",
      },
    ],
  },
  migrations: [
    {
      tag: "v1",
      newSqliteClasses: ["RefundCell"],
    },
  ],
});
```

## Wiring the Durable Object and Worker

`@premier/runtime` ships `createPremierCellClass` and `createWorkerdStorageAdapter` so your Cloudflare Durable Object runs directly on `ctx.storage.sql` and `ctx.storage.kv`:

```ts
import {
  createPremierCellClass,
  createPremierWorkerHandler,
} from "@premier/runtime/cloudflare";
import { Refund } from "./generated/refund.compiled.ts";

export const RefundCell = createPremierCellClass({
  workflows: { refund: Refund },
});

export default createPremierWorkerHandler({
  cellBinding: "REFUND_CELL",
  fallbackAssets: true,
});
```

## Local Dev and Production Deploy

```bash
# Run locally on workerd
npx cf dev

# Verify types.lock deploy safety in CI
npx premier check

# Deploy Workers + SQLite Durable Objects + Static Assets
npx cf deploy
```

## Zero-Downtime Upgrades With `types.lock`

Before `cf deploy`, `premier check` compares your candidate build against the committed `types.lock`:

- **Class A:** Bisimilar change, safe to hot-swap immediately.
- **Class B:** State shape change, requires a `premier.upgrade` forward lens (`PREMIER_E402` if missing).
- **Class C:** Breaking control-flow or label change, pins active executions to their signed historical bundle until they finish or `continueAsNew` (`PREMIER_E403` if unacknowledged).
