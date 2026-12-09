---
title: Deploy with cf 1.0
description: Configure and deploy Premier Workers, SQLite Durable Objects, and static assets using Cloudflare's cf 1.0 CLI and typed cloudflare.config.ts.
---

Premier targets Cloudflare's **`cf 1.0` GA CLI** and typed **`cloudflare.config.ts`** natively.

## `cloudflare.config.ts`

Declare your Worker entrypoint, SQLite Durable Objects, and bindings with `cf/config`:

```ts
import { defineConfig, bindings, exports } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  name: "premier-refund-agent",
  compatibilityDate: "2026-12-08",
  compatibilityFlags: ["nodejs_compat", "nodejs_als"],
  entrypoint,
  exports: {
    RefundCell: exports.durableObject({ storage: "sqlite" }),
  },
  bindings: {
    REFUND_CELL: bindings.durableObject({ className: "RefundCell" }),
  },
});
```

## Wiring the Durable Object and Worker

`@premier/runtime` exports `createPremierCellClass`, `createPremierWorkerHandler`, `createWorkerdStorageAdapter`, and `SingleAlarmMultiplexer`.

Because Cloudflare Durable Objects expose a single `setAlarm` slot per object, `createPremierCellClass` wires `SingleAlarmMultiplexer` automatically so sleeps, retries, and cron wakeups never overwrite each other and always re-arm in `finally` after commit.

```ts
import {
  createPremierCellClass,
  createPremierWorkerHandler,
} from "@premier/runtime";
import { Refund } from "./generated/refund.compiled.ts";

export const RefundCell = createPremierCellClass({
  workflows: { refund: Refund },
});

export default createPremierWorkerHandler({
  cellBinding: "REFUND_CELL",
});
```

## Local Dev and Deploy

```bash
# Run locally on workerd
npx cf dev

# Deploy Workers + SQLite Durable Objects
npx cf deploy
```

## Safe Rollouts With `types.lock`

Run `checkFile` / `inspectFile` via `@premier/cli` in CI to diff your build against `types.lock` before `cf deploy`:

- **Class A:** Bisimilar types and labels; hot-swaps in place.
- **Class B:** State shape change; requires a pure `premier.upgrade` forward lens (`PREMIER_E402` if missing).
- **Class C:** Breaking control-flow or label change; pins in-flight executions to their signed historical bundle until completion or `continueAsNew` (`PREMIER_E403` if unacknowledged).

See [Architecture](/docs/architecture#4-deploy-evolution-typeslock) for Tiered Dynamic Worker routing details.
