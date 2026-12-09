---
title: Deploy with cf 1.0
description: Configure and deploy Premier Workers, SQLite Durable Objects, and static assets using Cloudflare's cf 1.0 CLI and cloudflare.config.ts.
---

Premier targets Cloudflare's **`cf 1.0` GA CLI** and typed **`cloudflare.config.ts`** natively.

## 1. Configure `cloudflare.config.ts`

```ts title="cloudflare.config.ts" {1,10-15}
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

## 2. Wire the Durable Object and Worker

Cloudflare Durable Objects expose a single `setAlarm` slot per object. `createPremierCellClass` wires `SingleAlarmMultiplexer` automatically so sleeps, retries, and cron wakeups never overwrite each other and re-arm in `finally` after every commit:

```ts title="src/worker.ts" {7-9,11-13}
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

## 3. Run Locally and Deploy

```bash title="terminal"
npx cf dev
npx cf deploy
```

## 4. Safe Rollouts With `types.lock`

Run `checkFile` / `inspectFile` via `@premier/cli` in CI to diff your build against `types.lock` before `cf deploy`:

- **Class A:** Bisimilar types and labels; hot-swaps in place.
- **Class B:** State shape change; requires a pure `premier.upgrade` forward lens (`PREMIER_E402` if missing).
- **Class C:** Breaking control-flow or label change; pins in-flight executions to their signed historical bundle until completion or `continueAsNew` (`PREMIER_E403` if unacknowledged).

See [Architecture](/docs/architecture#4-deploy-evolution-typeslock) for Tiered Dynamic Worker routing details.
