# ADR-0022: Ecosystem Migration & Incremental Adoption Guides (Temporal, Cloudflare Workflows, Vercel WDK, Inngest, Astro, Hono, TanStack Start & Next.js/Vinext)

> **Status: design document, not implemented.** No migration guide or adapter described here exists in the repository. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** `celld` and `premier serve`; `capnweb` (RPC is a JSON batch over `POST /_premier/rpc`); the framework adapter packages; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

- **Status:** Proposed (v3 - Ecosystem Migration & Interop Specification)
- **Date:** 2026-12-09
- **Deciders:** Premier Developer Experience & Adoption Architecture
- **Depends On:** [ADR-0006](ADR-0006-wire-rpc-capnweb-and-standard-schema.md), [ADR-0008](ADR-0008-types-lock-semantic-fingerprinting-and-evolution.md), [ADR-0011](ADR-0011-self-hosting-workerd-cluster-and-replay-hook.md), [ADR-0016](ADR-0016-public-api-frontend-testing-and-adoption.md), [ADR-0017](ADR-0017-repository-layer-migrations-and-drizzle.md), [ADR-0019](ADR-0019-wire-protocols-config-and-cli.md), [ADR-0020](ADR-0020-ai-agents-mcp-continue-as-new-and-replay.md), [ADR-0021](ADR-0021-jurisdictions-sagas-and-memory-budgets.md)

---

## 1. Context & Incremental Adoption Principle

Teams evaluating Premier rarely have the luxury of a greenfield rewrite. Most already run production workflows on **Temporal**, **Cloudflare Workflows**, **Vercel Workflow DevKit (WDK)**, or **Inngest**, wired into **Astro**, **Hono**, **TanStack Start / React**, or **Next.js / Vinext** frontends.

**Core Principle - Zero Big-Bang Rewrite:** Premier is designed to be adopted **one Cell or workflow at a time** in under 5 minutes without replacing the host router, bundler, auth stack, or existing workflow engine:

1. **In-App Adoption (Vite 8 Environment API):** Add `premier.config.ts` and register the framework plugin (`@premierdev/astro`, `@premierdev/tanstack`, or `@premierdev/vite`). Premier compiles `client | worker | cell | container` environments while the host app calls Cells over typed `capnweb` HTTP Batch RPC.
2. **Sidecar / Strangler Adoption (Service Binding Worker):** Deploy a standalone Premier Worker alongside an existing Cloudflare Worker, Cloudflare Workflow, or Next.js deployment. Existing callers invoke Premier Cells over a zero-latency Cloudflare **Service Binding** (or HTTPS `capnweb` batch endpoint) and migrate workflows incrementally.
3. **Zero Lock-In Exit Ramp:** Every Cell and `premier.config.ts` runs identically on Cloudflare Workers + Durable Objects SQLite (`$0` idle billing) or self-hosted via `premier serve` (`workerd` + `celld`, ADR-0011).

```text
Existing App (Astro / Hono / TanStack Start / Next.js)
  ├── Existing routes, auth, & legacy workflows (untouched)
  └── + 1 Premier Cell (premier.config.ts)
        ├── Vite 8 Environment API (local dev + unified deploy)
        └── OR Cloudflare Service Binding / capnweb HTTPS Batch RPC
              └── Durable Object SQLite (O(1) checkpoints, $0 idle, WS channels)
```

---

## 2. Side-by-Side Concept Mapping & Code Migrations

All Premier v3 examples below follow the **decorator-free** `@premierdev/core` API (ADR-0016), enforce **Repository-mediated co-transactional `ctx.mutate(...)`** (ADR-0008/0010/0017 - never raw `ctx.storage.sql` inside durable bodies, preventing `PREMIER_E303`), resolve **`ctx.secret("KEY")` strictly inside `ctx.step(...)`** (preventing `PREMIER_E301`), and accept any **Standard Schema v1.1** validator (`premier.schema<T>()`, Zod, Valibot, ArkType, TypeBox).

### 2.1 Temporal (`@temporalio/workflow`) → Premier

#### Why Migrate
- **Eliminates replay non-determinism bugs:** Temporal replays the entire event history on every worker cache miss or restart, requiring a strict deterministic VM sandbox, `proxyActivities()` boilerplate, and permanent `workflow.patched()` version-branch debt. Premier executes **replay-free $O(1)$ checkpoints** persisted in co-located DO SQLite.
- **Eliminates Temporal Server ops cost:** No Temporal Frontend/History/Matching clusters, Cassandra/Postgres/Elasticsearch, or always-on polling workers. Premier bills `$0` idle on DO SQLite (or self-hosts via `premier serve` on `workerd`+`celld`).
- **Safe upgrades without `patched()` accumulation:** `types.lock` classifies changes into **Class A** (auto-upgrade), **Class B** (pure `premier.upgrade(...)` forward lens), and **Class C** (pinned on Tiered Dynamic Workers until active frames drain).

| Temporal (`@temporalio/*`) | Premier v3 (`@premierdev/core`) | Notes |
|---|---|---|
| Workflow + Worker + Task Queue | `premier.durable(...)` / `premier.cell(...)` | Single cohesive unit; state + durable execution + RPC |
| `proxyActivities<typeof acts>()` | `ctx.step(label, { run, retry, timeout })` | No separate activity worker or stub boilerplate |
| Manual `compensations[]` + `try/catch` | `ctx.step({ run, compensate })` + `ctx.onRollback(...)` | Compiler-lifted durable LIFO Saga (survives `CANCEL`!) |
| `workflow.patched("v2")` | `types.lock` + `premier.upgrade(...)` + Tiered DW | Zero dead-code patch branches in business logic |
| `defineSignal` + `setHandler` + `condition` | `ctx.waitEvent(label, name, { timeout })` | Typed Standard Schema v1.1 wakeup + anti-replay nonce |
| `defineQuery` + `setHandler` | `premier.cell` Repository read RPC | Instant indexed SQLite read, zero replay |
| `sleep("24h")` | `ctx.sleep("cooldown", "24h")` | DO alarm wakeup; `$0` idle |
| `continueAsNew<typeof wf>(...)` | `ctx.continueAsNew(nextInput)` | 2-phase generation handoff (`_premier_generations`) |
| `uuid4()` (deterministic PRNG) | `ctx.uuid()` | Persisted `_premier_fibers.rng_seq`; crash-deterministic |
| Activity env vars | `ctx.secret("STRIPE_KEY")` resolved inside `ctx.step` | Compiler-enforced non-`Storable` `Secret<T>` (`E301`) |
| Heavy native/CPU Activity | `premier.container(...)` | Sidecar microVM via `SANDBOX_TRANSPORT: "rpc"` |

#### Before (Temporal)
```ts
import { proxyActivities, defineSignal, setHandler, condition, patched, continueAsNew, uuid4 } from "@temporalio/workflow";
import type * as activities from "./activities";

const { reserveStock, releaseStock, chargeCard, refundCard, shipOrder } =
  proxyActivities<typeof activities>({ startToCloseTimeout: "30s", retry: { maximumAttempts: 3 } });

export const approveSignal = defineSignal<[{ approvedBy: string }]>("approve");

export async function orderWorkflow(order: { id: string; amount: number; seq?: number }) {
  let approval: { approvedBy: string } | undefined;
  const compensations: Array<() => Promise<void>> = [];
  setHandler(approveSignal, (p) => { approval = p; });

  try {
    const resId = await reserveStock(order.id, uuid4());
    compensations.push(() => releaseStock(resId));
    if (patched("require-manual-approval-v2")) {
      const ok = await condition(() => approval !== undefined, "72h");
      if (!ok) throw new Error("Approval timed out");
    }
    const chargeId = await chargeCard(order.id, order.amount);
    compensations.push(() => refundCard(chargeId));
    await shipOrder(order.id, resId);
  } catch (err) {
    for (const undo of compensations.reverse()) await undo();
    throw err;
  }
  if ((order.seq ?? 0) > 100) await continueAsNew<typeof orderWorkflow>({ ...order, seq: 0 });
  return { status: "shipped", approvedBy: approval?.approvedBy };
}
```

#### After (Premier v3)
```ts
import { premier } from "@premierdev/core";
import { orderRepo } from "./order.repo";

export const OrderWorkflow = premier.durable(
  {
    name: "order-workflow",
    auth: { scopes: ["orders:write"], tenantBind: "ctx.auth.tenantId" },
    events: { approved: premier.schema<{ approvedBy: string }>() },
  },
  async (ctx, order: { id: string; amount: number; seq?: number }) => {
    const idemId = ctx.uuid();
    const stripeKeyRef = ctx.secret("STRIPE_SECRET_KEY"); // Storable SecretRef (key name only)

    await ctx.mutate("init-order", orderRepo.setStatus, order.id, "pending");
    ctx.onRollback("mark-rolled-back", orderRepo.setStatus, { id: order.id, status: "rolled_back" });

    const resId = await ctx.step("reserve-stock", {
      timeout: "30s",
      retry: { maxAttempts: 3 },
      run: ({ idempotencyKey }) => reserveStock(order.id, idempotencyKey),
      compensate: (id, { idempotencyKey }) => releaseStock(id, idempotencyKey),
    });

    await ctx.mutate("mark-awaiting", orderRepo.setStatus, order.id, "awaiting_approval");

    // Zero patched() branches: types.lock + Tiered Dynamic Workers handle in-flight versions cleanly
    const approval = await ctx.waitEvent("manual-approval", "approved", { timeout: "72h" });

    await ctx.step("charge-card", {
      timeout: "30s",
      retry: { maxAttempts: 3 },
      run: ({ idempotencyKey, secret }) => chargeCard(secret(stripeKeyRef), order.id, order.amount, idempotencyKey),
      compensate: (chargeId, { idempotencyKey, secret }) => refundCard(secret(stripeKeyRef), chargeId, idempotencyKey),
    });

    await ctx.step("ship-order", () => shipOrder(order.id, resId));
    await ctx.mutate("mark-shipped", orderRepo.setStatus, order.id, "shipped");

    if ((order.seq ?? 0) > 100) {
      return ctx.continueAsNew({ ...order, seq: 0 });
    }
    return { status: "shipped" as const, approvedBy: approval.approvedBy, idemId };
  }
);
```

### 2.2 Cloudflare Workflows (`WorkflowEntrypoint`) → Premier

Cloudflare Workflows lack co-located transactional Drizzle SQLite (`ctx.mutate`), hibernatable WebSocket `channel` push (`setWebSocketAutoResponse`), structured `ctx.race` cancellation, compiler-native LIFO Saga `compensate`, and build-time `types.lock` deploy safety.

| Cloudflare Workflows | Premier v3 (`@premierdev/core`) | Upgrade Gained |
|---|---|---|
| `class X extends WorkflowEntrypoint` | `premier.durable(...)` / `premier.cell(...)` | Co-located SQLite + RPC + hibernatable WS |
| `step.do("name", cfg, fn)` | `ctx.step("name", { run, compensate, retry, timeout })` | Co-transactional SQLite + durable LIFO Saga |
| `step.sleep("wait", "1 hour")` | `ctx.sleep("wait", "1h")` | Identical `$0` idle alarm |
| `step.waitForEvent("ev", { type, timeout })` | `ctx.waitEvent("ev", "type", { timeout })` | Standard Schema v1.1 + edge webhook HMAC + `ctx.race` cancel |
| External D1/KV polling | `ctx.mutate(...)` + hibernatable WS `channel` | Zero-hop ACID state + real-time push at `$0` idle |
| Ad-hoc deploy skew risk | `types.lock` Class A/B/C + Tiered DW | Build-time compatibility guarantee |

#### Incremental Strangler Bridge (Existing Cloudflare Workflow → Premier Cell via Service Binding)
During migration, an existing `WorkflowEntrypoint` delegates a stateful/real-time sub-flow to a Premier Cell via a Cloudflare Service Binding (`wrangler.jsonc` `services`):
```ts
import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { createServiceClient } from "@premierdev/client";
import type { VideoIngest } from "../premier/video-ingest";

export class LegacyCheckoutWorkflow extends WorkflowEntrypoint<{ PREMIER: Fetcher }, { videoId: string; sourceUrl: string }> {
  async run(event: WorkflowEvent<{ videoId: string; sourceUrl: string }>, step: WorkflowStep) {
    const premier = createServiceClient(this.env.PREMIER);
    return await step.do("delegate-video-ingest", () =>
      premier.call<typeof VideoIngest>("video-ingest", event.payload)
    );
  }
}
```

### 2.3 Vercel Workflow DevKit (`"use workflow"` / `"use step"`) → Premier

| Architectural Dimension | Vercel Workflow DevKit | Premier v3 (`premier.dev`) |
|---|---|---|
| **Execution Model** | Event-log replay (`O(N)` replay per resume) | **Replay-free `O(1)`** compiled state-machine frame in DO SQLite |
| **Static Safety** | Runtime failures on non-serializable values / secret leaks | **Rust compiler (`PREMIER_E101`-`E517`)** rejects non-`Storable` & `Secret<T>` leaks at build time |
| **Co-Located State & Real-Time** | Stateless compute; external DB + polling/Pusher | Co-transactional **Drizzle SQLite** + **$0 idle hibernatable WS `channel`** + credit `stream` |
| **Deploy Evolution** | Manual versioning discipline | **`types.lock` Class A/B/C** + `premier.upgrade` lenses + Tiered Dynamic Workers |
| **Portability** | Vercel-coupled primitives | Cloudflare Workers/DO (`$0` idle) **or** self-hosted `premier serve` (`workerd`+`celld`) |

### 2.4 Inngest → Premier

Inngest orchestrates every `step.run` via **external WAN HTTP webhook ping-pong** (`/api/inngest`) + full replay from line 1 on every step. Premier replaces 20+ WAN round-trips with **local <10 ms DO SQLite O(1) commits**, eliminates public webhook tunnel surfaces, and replaces `Promise.all(items.map(step.run))` with bounded **`ctx.map(items, fn, { concurrency: 5 })`** (ADR-0014).

---

## 3. Full-Stack Framework Drop-In Recipes (`<= 4 kB` Adapters)

Every framework adapter layers cleanly onto **`@premierdev/client` (`<= 15 kB` min+gzip, native `capnweb` JSON - zero CBOR/deflate by default)** and enforces a hard CI budget of **`<= 4 kB` min+gzip** per adapter.

### 3.1 Astro (`@premierdev/astro`) - Strategic Tier-1 Integration

Because Cloudflare acquired Astro with first-class Vite 8 + Cloudflare adapter support, `@premierdev/astro` integrates directly into Astro SSR, Actions, and Islands:
```js
// astro.config.mjs
import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import premier from "@premierdev/astro";

export default defineConfig({
  output: "server",
  adapter: cloudflare(),
  integrations: [premier({ config: "./premier.config.ts", mountPath: "/_premier" })],
});
```
- **Astro Actions:** Call `getPremier(context.locals)` to invoke Cells via zero-hop Service Binding / `capnweb` batching.
- **SSR Prefetch + Island Zero-Gap Hydration:** SSR fetches `{ snapshot, cursor }` over `capnweb` HTTP Batch; the hydrated Island opens a hibernatable DO WebSocket `channel` with `?sinceCursor=<cursor>` (ADR-0016/0019), replaying any gap events seamlessly at `$0` idle cost.

### 3.2 Hono (`@premierdev/hono`)

Mount Premier's `capnweb` RPC, `premier.mcp` v2 endpoint (RFC 9728 OAuth metadata + auto Code Mode `>=16` tools, ADR-0020), and hibernatable WS `channel` handler inside an existing Hono Worker sharing existing JWT/Better Auth middleware:
```ts
import { Hono } from "hono";
import { jwt } from "hono/jwt";
import { premierHandler } from "@premierdev/hono";
import { OrderWorkflow, OrderMcp } from "./orders";

const app = new Hono<{ Bindings: Env }>();
app.use("/api/*", jwt({ secret: (c) => c.env.JWT_SECRET }));

app.all(
  "/api/premier/*",
  premierHandler({
    basePath: "/api/premier",
    workflows: [OrderWorkflow],
    mcp: OrderMcp, // mounts Streamable HTTP MCP at /api/premier/mcp
    async onAuth(c) {
      const payload = c.get("jwtPayload");
      return payload?.sub ? { principalId: String(payload.sub), tenantId: String(payload.tid), scopes: payload.scopes ?? [] } : null;
    },
  })
);
export default app;
```

### 3.3 TanStack Start & React (`@premierdev/tanstack`, `@premierdev/react`)

- `premierQueryOptions(OrderCell.get(id).getStatus)` handles SSR prefetch and TanStack Query dehydration over 1-RTT `capnweb` HTTP Batch.
- `useChannelPatch(OrderCell.get(id).channel("updates"), queryKey, (draft, msg) => ...)` patches TanStack Query caches live over hibernatable WebSockets (auto-falling back to credit-based SSE `stream` behind restrictive enterprise proxies).
- Plain React SPAs import `useWorkflow`, `useChannel`, `useStream`, and `useAction` directly from `@premierdev/react` (`<= 4 kB`).

### 3.4 Next.js / Vinext

Next.js (Webpack/Turbopack) and Vinext apps avoid all server-bundler conflicts by importing **type-only** Cell contracts (`import type`) and connecting over a Cloudflare Service Binding (Vinext/OpenNext) or HTTPS `capnweb` HTTP Batch (`@premierdev/client`), automatically coalescing parallel Server Component `Promise.all` RPCs into a single HTTP request.

---

## 4. Automated Codemod Spec (`premier migrate`)

Powered by `oxc` `0.160.x` AST parsing + semantic analysis inside the `premier` CLI:
```bash
premier migrate --from <temporal|cf-workflows|vercel-wdk|inngest> [--dry-run] [--write] [--json] <paths...>
```
- **~80% Automated Transforms:** Rewrites `WorkflowEntrypoint`, `"use workflow"`/`"use step"`, `inngest.createFunction`, `proxyActivities`, `step.do`/`step.run`, `sleep`, `waitForEvent`/`defineSignal`+`condition`/`defineHook`, `Promise.all(arr.map(...))` → `ctx.map`, `continueAsNew`, `uuid4()` → `ctx.uuid()`, `process.env.*` → `ctx.secret(...)`, and `try/catch` compensation arrays → `ctx.step({ run, compensate })` + `ctx.onRollback(...)`.
- **~20% Structured `TODO(premier-migrate[PM001..PM007])` Diagnostics (`--json`):** Flags non-`Storable` closure/class captures (`PM001`), Temporal `patched()` branches (`PM002`), untyped `any` inputs (`PM003`), secret values returned out of steps (`PM004`), native binary/long-CPU steps needing `premier.container` (`PM005`), external status-polling DB writes replaceable by `ctx.mutate`+`channel` (`PM006`), and custom rate-limit/search-attribute policies (`PM007`).

---

## 5. Consequences & Adoption Risk Mitigations

- **Positive:** Sub-5-minute adoption via Strangler Bridge or `@premierdev/hono`/`@premierdev/astro`; immediate TCO and tail-latency win replacing Temporal clusters or Inngest HTTP ping-pong; authentic zero-lock-in exit ramp via `premier serve` (`workerd`+`celld`).
- **Risks & Mitigations:**
  - *In-flight legacy runs during cutover:* Route new execution IDs to Premier while legacy engines drain existing runs (or delegate sub-flows via Service Binding).
  - *Enterprise proxies blocking WebSockets:* `@premierdev/client` automatically downgrades `stream`/`channel` subscriptions to credit-based HTTP SSE with zero app code changes.
  - *Client bundle creep:* CI hard-enforces `@premierdev/client <= 15 kB` and `@premierdev/{astro,hono,tanstack,react} <= 4 kB` min+gzip on every PR.
