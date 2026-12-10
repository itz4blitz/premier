# Premier Day-1 Starter Template (`npx create-premier`)

> **Status: design document, partly implemented.** `create-premier` scaffolds a different project from the one shown here (see `packages/create-premier/src/index.ts`). The terminal transcript and its timings are illustrative; they were not recorded from a run. The packages are not on npm, so `npx create-premier` does not work yet; the README has the steps that work from a clone. `scripts/time-local-loop.ts` times scaffold, check, compile and one crash test on the local machine and prints the times; it deploys nothing and compares them with no budget. Checked against the source on 2026-12-10. The [README](../../README.md) lists what works today.
>
> **Not in the codebase:** the CLI commands `premier dev`, `deploy`, `build`, `replay` and `doctor` (the CLI has `check`, `compile`, `inspect` and `lock-verify`); the framework adapter packages; the `premier.mcp`, `premier.webhook`, `premier.upload`, `premier.auth`, `premier.schedule`, `premier.limiter` and `premier.container` APIs.

Complete 6-file project scaffolded by `npx create-premier`. Zero string directives (`"use server"`, `"use workflow"`), zero TypeScript decorators, zero KV namespaces, and zero Cloudflare Queues - every Cell owns an isolated SQLite Durable Object with replay-free O(1) resumption, promoted LIFO Saga compensation, split-plane AI budgets (`usd_nanos`), and sub-20 ms local Vitest tests.

## 60-Second Time-to-First-Deploy

```bash
# 0:00 - Scaffold & install (6 files, zero boilerplate)
npx create-premier refund-starter --template durable-ai-agent
cd refund-starter && pnpm install

# 0:20 - Run deterministic SQLite + VirtualClock tests (< 20 ms, zero network)
pnpm test
# ✓ tests/refund-agent.test.ts (1 test) 14ms

# 0:30 - Static verification (tenant_id scope, SecretRef, types.lock, zero KV/Queues)
pnpm premier check
# ✓ 1 cell, 1 repo (tenant_id enforced), 1 upload policy, 1 webhook, 0 issues

# 0:40 - Build client (<= 15 kB min+gzip), generate .premier/wrangler.jsonc & deploy
pnpm premier deploy
# ✓ Deployed https://refund-starter.<account>.workers.dev in 16.4s
```

---

## 1. `package.json`

```json
{
  "name": "refund-starter",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "premier dev",
    "build": "premier build",
    "check": "premier check",
    "deploy": "premier deploy",
    "test": "vitest run"
  },
  "dependencies": {
    "@premierdev/ai": "^0.1.0",
    "@premierdev/client": "^0.1.0",
    "@premierdev/core": "^0.1.0",
    "@premierdev/react": "^0.1.0",
    "drizzle-orm": ">=0.44.7",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@premierdev/testing": "^0.1.0",
    "@premierdev/vite": "^0.1.0",
    "typescript": "^5.8.0",
    "vite": "^8.0.0",
    "vitest": "^3.1.0"
  }
}
```

---

## 2. `premier.config.ts` (+ Generated `.premier/wrangler.jsonc`)

```ts
import { defineConfig } from "@premierdev/core/config";

export default defineConfig({
  name: "refund-starter",
  jurisdiction: "eu", // "global" | "eu" | "fedramp" - fail-closed DO SQLite & R2 residency
  auth: {
    provider: "jwt",
    issuer: "https://auth.example.com",
    tenantClaim: "org_id",
  },
  blobs: {
    PREMIER_BLOBS_EU: { bucket: "refund-receipts-eu" },
  },
  assets: {
    dir: "dist/client",
    binding: "ASSETS",
    notFoundHandling: "single-page-application",
  },
  cells: ["./src/cells/refund-agent.ts"],
});
```

`premier build` compiles this into `.premier/wrangler.jsonc` (**zero** `kv_namespaces`, **zero** `queues`, `placement: { mode: "off" }` enforced automatically for multi-jurisdiction routing, and `nodejs_als` enabled for `$premierFrame` guards):

```jsonc
{
  "name": "refund-starter",
  "main": "./worker-entry.mjs",
  "compatibility_date": "2026-05-01",
  "compatibility_flags": ["nodejs_compat", "nodejs_als"],
  "placement": { "mode": "off" },
  "durable_objects": {
    "bindings": [{ "name": "REFUND_AGENT", "class_name": "RefundAgentCell" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["RefundAgentCell"] }],
  "r2_buckets": [{ "binding": "PREMIER_BLOBS_EU", "bucket_name": "refund-receipts-eu" }],
  "assets": {
    "directory": "../dist/client",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/__premier/*", "/api/*", "/webhooks/*"]
  }
}
```

---

## 3. `src/db/schema.ts` & `src/db/refunds.repo.ts`

```ts
// src/db/schema.ts
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const refunds = sqliteTable("refunds", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  orderId: text("order_id").notNull(),
  amountCents: integer("amount_cents").notNull(),
  receiptKey: text("receipt_key").notNull(),
  status: text("status").$type<"triaging" | "rejected" | "refunded" | "compensated">().notNull(),
  updatedAt: integer("updated_at").notNull(),
});
```

```ts
// src/db/refunds.repo.ts
import { and, eq } from "drizzle-orm";
import { premier } from "@premierdev/core";
import { refunds } from "./schema";

type RefundStatus = (typeof refunds.$inferSelect)["status"];

export const refundsRepo = premier.repo(
  "refunds",
  { schema: { refunds }, tenantColumn: refunds.tenantId },
  (db) => ({
    // Drizzle >=0.44.7 synchronous DO SQLite API (.run() / .get() - atomic inside transactionSync)
    create(tenantId: string, row: { id: string; orderId: string; amountCents: number; receiptKey: string; nowMs: number }) {
      db.insert(refunds).values({ ...row, tenantId, status: "triaging", updatedAt: row.nowMs }).run();
    },
    get(tenantId: string, id: string) {
      return db.select().from(refunds).where(and(eq(refunds.tenantId, tenantId), eq(refunds.id, id))).get();
    },
    setStatus(tenantId: string, id: string, status: RefundStatus, nowMs: number) {
      db.update(refunds)
        .set({ status, updatedAt: nowMs })
        .where(and(eq(refunds.tenantId, tenantId), eq(refunds.id, id)))
        .run();
      return { id, status };
    },
  }),
);
```

---

## 4. `src/cells/refund-agent.ts`

The 55-line Durable AI Refund Agent: zero-DO-buffering R2 receipt upload (`UploadHandle`), off-DO split-plane AI triage with exact integer `usd_nanos` 2-phase Reserve→Settle budget, `$0` hibernating sleep + 7-day approval wait, retry-safe `idempotencyKey` + LIFO Saga compensation, and zero-DO-wake Stripe inbound webhook gate.

```ts
import { premier, type UploadHandle } from "@premierdev/core";
import { generateText } from "@premierdev/ai";
import { refundsRepo } from "../db/refunds.repo";

export const receiptUpload = premier.upload.policy({
  name: "refund-receipt",
  allowedMime: ["application/pdf"],
  maxBytes: 5 * 1024 * 1024,
  visibility: "private",
});

export const stripeWebhook = premier.webhook.inbound({
  path: "/webhooks/stripe",
  provider: "stripe",
  secrets: [premier.secret("STRIPE_WEBHOOK_SECRET")],
  maxAgeSeconds: 300,
  async handle(ctx, event) {
    if (event.type === "charge.refund.updated") {
      await ctx.cells.refundAgent(event.data.object.metadata.refundId).sendEvent("stripe.settled", event.data.object);
    }
  },
});

export const refundAgent = premier.cell("refund-agent", {
  repos: { refunds: refundsRepo },
  channels: { status: premier.channel<{ state: string; note?: string }>() },
  actions: {
    approve: async (ctx, input: { approved: boolean }) => {
      ctx.auth.requireRole("support");
      await ctx.sendEvent("approval", { approved: input.approved, by: ctx.auth.userId });
    },
    requestRefund: premier.durable(async (ctx, input: { orderId: string; amountCents: number; receipt: UploadHandle }) => {
      const { tenantId } = ctx.auth.requireSession();
      ctx.repos.refunds.create(tenantId, {
        id: ctx.id, orderId: input.orderId, amountCents: input.amountCents,
        receiptKey: input.receipt.uploadId, nowMs: ctx.now(),
      });
      ctx.channels.status.broadcast({ state: "triaging" });

      const triage = await generateText(ctx, {
        id: "ai-triage", model: "anthropic/claude-sonnet-4-5",
        budget: { maxUsdNanos: 50_000_000n }, // $0.05 exact integer 2-phase cap; streams off-DO
        prompt: `Triage refund ${input.orderId} ($${(input.amountCents / 100).toFixed(2)}), receipt ${input.receipt.sizeBytes}B sha256:${input.receipt.sha256}`,
      });

      await ctx.sleep("1m"); // Hibernates DO at $0 during fraud cooling window
      ctx.channels.status.broadcast({ state: "awaiting_approval", note: triage.text });
      const decision = await ctx.waitEvent<{ approved: boolean; by: string }>("approval", { timeout: "7d" });
      if (!decision?.approved) return ctx.repos.refunds.setStatus(tenantId, ctx.id, "rejected", ctx.now());

      const refund = await ctx.step({
        id: "stripe-refund",
        retry: { maxAttempts: 3, backoff: "exponential", initialMs: 500 }, // same idempotencyKey across retries!
        run: ({ idempotencyKey }) =>
          fetch("https://api.stripe.com/v1/refunds", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ctx.secret("STRIPE_API_KEY")}`,
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify({ orderId: input.orderId, amount: input.amountCents }),
          }).then((r) => r.json<{ id: string }>()),
        compensate: async (res, { idempotencyKey }) => {
          await fetch(`https://api.stripe.com/v1/refunds/${res.id}/cancel`, {
            method: "POST",
            headers: { Authorization: `Bearer ${ctx.secret("STRIPE_API_KEY")}`, "Idempotency-Key": idempotencyKey },
          });
          ctx.repos.refunds.setStatus(tenantId, ctx.id, "compensated", ctx.now());
          ctx.channels.status.broadcast({ state: "compensated" });
        },
      });

      await ctx.step({
        id: "erp-ledger",
        retry: { maxAttempts: 2, backoff: "fixed", initialMs: 250 },
        run: async ({ idempotencyKey }) => {
          const r = await fetch("https://erp.internal/ledger", {
            method: "POST",
            headers: { "Idempotency-Key": idempotencyKey },
            body: JSON.stringify({ refundId: refund.id, tenantId }),
          });
          if (!r.ok) throw new Error("ERP_DOWN");
        },
      });

      ctx.repos.refunds.setStatus(tenantId, ctx.id, "refunded", ctx.now());
      ctx.channels.status.broadcast({ state: "refunded" });
      return { refundId: refund.id, status: "refunded" as const };
    }),
  },
});

export type AppCells = { refundAgent: typeof refundAgent; receiptUpload: typeof receiptUpload };
```

---

## 5. `src/client/App.tsx`

Uses `@premierdev/client` (`<= 15 kB` min+gzip) + `@premierdev/react` (`<= 4 kB` min+gzip): zero-DO-buffering presigned R2 upload returning a `Storable` `UploadHandle`, end-to-end typed Cap'n Web RPC, and live hibernatable WebSocket `channel` updates.

```tsx
import { useState } from "react";
import { createClient } from "@premierdev/client";
import { useChannel } from "@premierdev/react";
import type { AppCells } from "../cells/refund-agent";

const api = createClient<AppCells>({ baseUrl: "/__premier" });

export function App({ refundId = "rf_01" }: { refundId?: string }) {
  const [orderId, setOrderId] = useState("ord_99");
  const [file, setFile] = useState<File | null>(null);
  const cell = api.refundAgent(refundId);
  const live = useChannel(cell.channels.status);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    // Streams PDF straight to R2 via SealedRef URL (0 B DO RAM); DO only receives compact UploadHandle
    const receipt = await api.upload(api.receiptUpload, file);
    await cell.requestRefund({ orderId, amountCents: 4500, receipt });
  }

  return (
    <main>
      <form onSubmit={submit}>
        <input value={orderId} onChange={(e) => setOrderId(e.target.value)} />
        <input type="file" accept="application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <button type="submit">Request $45.00 Refund</button>
      </form>
      <p>Status: <strong>{live?.state ?? "idle"}</strong> {live?.note && ` -  ${live.note}`}</p>
      {live?.state === "awaiting_approval" && (
        <button onClick={() => cell.approve({ approved: true })}>Approve Refund</button>
      )}
    </main>
  );
}
```

---

## 6. `tests/refund-agent.test.ts`

Runs in **`< 20 ms`** in Vitest with an in-memory SQLite Durable Object and `VirtualClock`: proving 6-day virtual time travel, mid-flight isolate crash recovery via replay-free O(1) resumption (zero re-execution of completed steps), approval event delivery, tenant isolation, and LIFO Saga compensation.

```ts
import { describe, expect, it } from "vitest";
import { createTestHarness, VirtualClock } from "@premierdev/testing";
import { receiptUpload, refundAgent } from "../src/cells/refund-agent";

describe("refundAgent durable saga", () => {
  it("survives a 6-day sleep + crash, delivers approval, and runs LIFO compensation on ERP failure", async () => {
    const clock = new VirtualClock("2026-06-01T00:00:00Z");
    const harness = createTestHarness({
      cells: { refundAgent },
      uploads: [receiptUpload],
      clock,
      secrets: { STRIPE_API_KEY: "sk_test_123" },
    });

    // Valid %PDF magic header (4 KiB sniff passes)
    const receipt = await harness.uploads.put(receiptUpload, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    const aiSpy = harness.ai.mock("ai-triage", { text: "Low risk: valid receipt", usdNanos: 4_200_000n });

    let voidCalls = 0;
    harness.mockFetch("POST https://api.stripe.com/v1/refunds", () => Response.json({ id: "re_123" }));
    harness.mockFetch("POST https://api.stripe.com/v1/refunds/re_123/cancel", () => {
      voidCalls += 1;
      return new Response(null, { status: 200 });
    });
    harness.mockFetch("POST https://erp.internal/ledger", () => new Response("down", { status: 503 }));

    const auth = { tenantId: "org_acme", userId: "u_1", roles: ["support"] };
    const events: Array<{ state: string; note?: string }> = [];
    harness.subscribe(refundAgent, "rf_01", "status", (msg) => events.push(msg));

    const run = harness.cell(refundAgent, "rf_01", { auth }).requestRefund({ orderId: "ord_99", amountCents: 4500, receipt });

    await clock.advance("1m"); // Finish fraud cooling window
    await clock.advance("6d"); // Advance 6 days inside the 7-day approval waitEvent
    expect(events.at(-1)).toEqual({ state: "awaiting_approval", note: "Low risk: valid receipt" });

    // Simulate hard Worker/DO eviction mid-flight; O(1) resumption jumps straight to $pc without re-invoking AI
    await harness.simulateCrash(refundAgent, "rf_01");

    await harness.cell(refundAgent, "rf_01", { auth }).approve({ approved: true });
    await clock.flush(); // Drain erp-ledger retry backoff

    await expect(run).rejects.toThrow("ERP_DOWN");
    expect(aiSpy.calls).toBe(1); // Zero re-execution across simulateCrash()
    expect(voidCalls).toBe(1);   // LIFO Saga compensated stripe-refund
    expect(harness.repo(refundAgent, "rf_01", "refunds").get("org_acme", "rf_01")?.status).toBe("compensated");
    expect(harness.repo(refundAgent, "rf_01", "refunds").get("org_other", "rf_01")).toBeUndefined();
    expect(events.at(-1)).toEqual({ state: "compensated" });
  });
});
```
