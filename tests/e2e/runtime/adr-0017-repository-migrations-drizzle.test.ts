// SPDX-License-Identifier: MIT OR Apache-2.0
// End-to-end tests for ADR-0017: Repository Layer, Declarative 3-Tier SQLite Migrations,
// Two-Tier Rollback, Drizzle Interop, Rust sqlparser Static Checks (E504..E515, W301, E303),
// Pre-Transaction Signature Verification (E517), Dynamic SQL Contract Auditing (E511),
// and Wrangler Append-Only DO Migrations (E516).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DomainRollbackError,
  premier,
  RepoNotFoundError,
  sql,
} from "../../../packages/core/src/index.ts";
import * as corePkg from "../../../packages/core/src/index.ts";
import * as coreRepoPkg from "../../../packages/core/src/repo.ts";
import * as bridgePkg from "../../../packages/core/src/repo-bridge.ts";
import { claimRepoExecutor, claimRepoRegistrar } from "../../../packages/core/src/repo-bridge.ts";
import * as runtimePkg from "../../../packages/runtime/src/index.ts";
import {
  APP_SCHEMA_WATERMARK_KEY,
  ensureAppSchema,
  type AppSchemaWatermark,
} from "../../../packages/runtime/src/schema.ts";
import {
  assertRepoSqlAllowed,
  createPremierDrizzleAdapter,
  createRepoSqlClient,
  executeRepoQuery,
  RepositoryRegistry,
} from "../../../packages/runtime/src/repo.ts";
import { createTestRuntime } from "../../../packages/testing/src/index.ts";
import {
  defineConfig,
  runCompiler,
  synthesizeAppendOnlyDoMigrations,
  synthesizeProjectConfig,
  writeSynthesizedConfig,
} from "../../../packages/cli/src/index.ts";
import { compileSource } from "../compiler/harness.ts";
import { crash, isCrash, load } from "./helpers.ts";

const ORDER_MIGRATIONS = premier.migrations.define([
  {
    version: 1,
    name: "create_orders",
    sql: `CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      total_cents INTEGER NOT NULL
    )`,
  },
  {
    version: 2,
    name: "create_audit_log",
    sql: [
      `CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, order_id TEXT NOT NULL, note TEXT NOT NULL)`,
      `CREATE INDEX idx_orders_tenant ON orders (tenant_id, id)`,
    ],
  },
]);

const orderRepo = premier.repo("orders", {
  queries: {
    getById(ctx, id: string) {
      return ctx.sql.maybeOne<{ id: string; status: string; total_cents: number }>(
        sql`SELECT id, status, total_cents FROM orders WHERE tenant_id = ${ctx.tenantId} AND id = ${id}`,
      );
    },
    listAudit(ctx, orderId: string) {
      return ctx.sql.all<{ note: string }>(
        sql`SELECT note FROM audit_log WHERE tenant_id = ${ctx.tenantId} AND order_id = ${orderId} ORDER BY id ASC`,
      );
    },
    mustGet(ctx, id: string) {
      return ctx.sql.one<{ id: string; status: string }>(
        sql`SELECT id, status FROM orders WHERE tenant_id = ${ctx.tenantId} AND id = ${id}`,
      );
    },
    dynamicSearch: {
      columns: { reads: ["orders.id", "orders.status", "orders.tenant_id"] },
      handler(ctx, status: string) {
        return ctx.sql.all<{ id: string; status: string }>(
          "SELECT id, status FROM orders WHERE tenant_id = ?1 AND status = ?2",
          [ctx.tenantId, status],
        );
      },
    },
    dynamicViolationTable: {
      columns: { reads: ["orders.id"] },
      handler(ctx) {
        return ctx.sql.all("SELECT note FROM audit_log WHERE tenant_id = ?1", [ctx.tenantId]);
      },
    },
    dynamicViolationColumn: {
      columns: { reads: ["orders.id"] },
      handler(ctx) {
        return ctx.sql.all("SELECT id, total_cents FROM orders WHERE tenant_id = ?1", [ctx.tenantId]);
      },
    },
  },
  mutations: {
    create: {
      inputSchema: {
        "~standard": {
          version: 1 as const,
          vendor: "test",
          validate(value: unknown) {
            const v = value as { id?: unknown; totalCents?: unknown };
            if (!v || typeof v.id !== "string" || typeof v.totalCents !== "number" || v.totalCents < 0) {
              return { issues: [{ message: "invalid order input" }] };
            }
            return { value: { id: v.id, totalCents: v.totalCents } };
          },
        },
      },
      handler(ctx, args: { id: string; totalCents: number }) {
        const res = ctx.sql.run(
          sql`INSERT INTO orders (id, tenant_id, status, total_cents) VALUES (${args.id}, ${ctx.tenantId}, ${"OPEN"}, ${args.totalCents})`,
        );
        return { changes: res.changes, id: args.id };
      },
    },
    recordAudit(ctx, args: { orderId: string; note: string }) {
      ctx.sql.run(
        sql`INSERT INTO audit_log (tenant_id, order_id, note) VALUES (${ctx.tenantId}, ${args.orderId}, ${args.note})`,
      );
      return { ok: true };
    },
    chargeOrRollback(ctx, args: { orderId: string; amount: number }) {
      // Partial write BEFORE domain rollback — must be rolled back completely!
      ctx.sql.run(
        sql`INSERT INTO audit_log (tenant_id, order_id, note) VALUES (${ctx.tenantId}, ${args.orderId}, ${"attempted-charge"})`,
      );
      if (args.amount > 1000) {
        throw new DomainRollbackError("CREDIT_LIMIT_EXCEEDED");
      }
      ctx.sql.run(
        sql`UPDATE orders SET status = ${"PAID"}, total_cents = ${args.amount} WHERE tenant_id = ${ctx.tenantId} AND id = ${args.orderId}`,
      );
      return { paid: true };
    },
    updateWithOutbox(ctx, args: { orderId: string; status: string }) {
      ctx.sql.run(
        sql`UPDATE orders SET status = ${args.status} WHERE tenant_id = ${ctx.tenantId} AND id = ${args.orderId}`,
      );
      const obKey = ctx.enqueueOutbox?.({
        targetKind: "webhook",
        targetRef: "https://example.test/orders",
        payload: { orderId: args.orderId, status: args.status },
      });
      return { obKey };
    },
  },
});

const CORE_SPEC_FROM_HARNESS = `../../${path.relative(os.tmpdir(), path.resolve("packages/core/src/index.ts")).replace(/\\/g, "/")}`;

describe("ADR-0017: Repository Layer, 3-Tier Migrations, Drizzle & Static SQL Checks", () => {
  it("compiled workflow executes ctx.mutate, ctx.mutateBatch, ctx.query, ctx.queryLive across crash & eviction", async () => {
    let queryCalls = 0;
    const mod = (await load(
      `
      import { premier, sql } from "${CORE_SPEC_FROM_HARNESS}";
      export const migrations = premier.migrations.define([
        { version: 1, name: "init", sql: [
          "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL)",
          "CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, order_id TEXT NOT NULL, note TEXT NOT NULL)",
        ] },
      ]);
      export const trackedRepo = premier.repo("tracked_orders", {
        queries: {
          getById(ctx, id: string) {
            onQueryCall();
            return ctx.sql.maybeOne<{ id: string; status: string; total_cents: number }>(
              sql\`SELECT id, status, total_cents FROM orders WHERE tenant_id = \${ctx.tenantId} AND id = \${id}\`,
            );
          },
        },
        mutations: {
          create(ctx, args: { id: string; totalCents: number }) {
            ctx.sql.run(
              sql\`INSERT INTO orders (id, tenant_id, status, total_cents) VALUES (\${args.id}, \${ctx.tenantId}, \${"OPEN"}, \${args.totalCents})\`,
            );
            return { id: args.id };
          },
          markShipped(ctx, id: string) {
            ctx.sql.run(
              sql\`UPDATE orders SET status = \${"SHIPPED"} WHERE tenant_id = \${ctx.tenantId} AND id = \${id}\`,
            );
            return { shipped: id };
          },
          log(ctx, args: { orderId: string; note: string }) {
            ctx.sql.run(
              sql\`INSERT INTO audit_log (tenant_id, order_id, note) VALUES (\${ctx.tenantId}, \${args.orderId}, \${args.note})\`,
            );
            return { logged: args.note };
          },
        },
      });
      export const orderFlow = premier.durable({ name: "orderFlow" }, async (ctx, input: { id: string }) => {
        await ctx.mutate("create-order", trackedRepo.mutations.create, { id: input.id, totalCents: 450 });
        const snap = await ctx.query("read-order", trackedRepo.queries.getById, input.id);
        await ctx.sleep("pause", "1s");
        await ctx.mutateBatch("ship-and-log", [
          { fn: trackedRepo.mutations.markShipped, args: input.id },
          { fn: trackedRepo.mutations.log, args: { orderId: input.id, note: "dispatched" } },
        ]);
        const live = await ctx.queryLive(trackedRepo.queries.getById, input.id);
        return { snapStatus: snap?.status, liveStatus: live?.status };
      });
      `,
      { onQueryCall: () => { queryCalls++; } },
    )) as Record<string, any>;

    const outboxDeliveries: unknown[] = [];
    const rt = await createTestRuntime({
      tenantId: "tenant-alpha",
      migrations: ORDER_MIGRATIONS,
      repositories: [mod.trackedRepo],
      outboxDispatcher: async (item) => {
        outboxDeliveries.push(item.payload);
      },
    });
    assert.equal(rt.runtime.lastAppSchemaTier, 2, "first boot applies migrations on Tier 2");
    rt.runtime.registerVersion(mod.orderFlow);

    // Crash right after the first mutation commits!
    rt.setCrashHook("after-mutate:create-order", crash);
    const h = await rt.start(mod.orderFlow, { id: "ord-1" }, { executionId: "exec-ord-1" });
    assert.equal(h.status()?.status, "RUNNING", "crash hook cut off the turn right after create-order");
    assert.equal(rt.storage.all("SELECT id FROM orders WHERE id = 'ord-1'").length, 1, "mutation committed atomically before crash");

    // Evict isolate — Tier 1 cold-boot fast path must skip migration DDL, and resuming must NOT re-run create-order!
    await rt.simulateEviction(h);
    assert.equal(rt.runtime.lastAppSchemaTier, 1, "post-eviction cold boot hits Tier 1 fast path");
    assert.equal(h.status()?.status, "RUNNING");
    const callsAfterFirstWake = queryCalls;

    // Evict again while sleeping and wake via virtual clock
    await rt.simulateEviction(h);
    assert.equal(rt.runtime.lastAppSchemaTier, 1);

    await rt.clock.advance("2s");
    const finalState = h.status();
    assert.equal(finalState?.status, "COMPLETED");
    assert.deepEqual(finalState?.result, { snapStatus: "OPEN", liveStatus: "SHIPPED" });
    // `query` was journaled before sleep (not re-executed), `queryLive` executed once after ship!
    assert.equal(queryCalls, callsAfterFirstWake + 1);

    // Verify both writes in mutateBatch committed atomically under tenant-alpha
    const auditRows = rt.storage.all("SELECT tenant_id, order_id, note FROM audit_log");
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].tenant_id, "tenant-alpha");
    assert.equal(auditRows[0].note, "dispatched");
  });

  it("Two-Tier Rollback: DomainRollbackError rolls back partial SQL and journals FAILED for deterministic try/catch replay", async () => {
    let attempts = 0;
    const mod = (await load(
      `
      import { DomainRollbackError, premier, sql } from "${CORE_SPEC_FROM_HARNESS}";
      export const migrations = premier.migrations.define([
        { version: 1, name: "init", sql: [
          "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL)",
          "CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, order_id TEXT NOT NULL, note TEXT NOT NULL)",
        ] },
      ]);
      export const rollbackRepo = premier.repo("rb_orders", {
        queries: {
          auditCount(ctx, orderId: string) {
            const row = ctx.sql.one<{ c: number }>(
              sql\`SELECT COUNT(*) AS c FROM audit_log WHERE tenant_id = \${ctx.tenantId} AND order_id = \${orderId}\`,
            );
            return row.c;
          },
        },
        mutations: {
          create(ctx, id: string) {
            ctx.sql.run(
              sql\`INSERT INTO orders (id, tenant_id, status, total_cents) VALUES (\${id}, \${ctx.tenantId}, \${"OPEN"}, \${0})\`,
            );
          },
          chargeOrRollback(ctx, args: { orderId: string; amount: number }) {
            onAttempt();
            ctx.sql.run(
              sql\`INSERT INTO audit_log (tenant_id, order_id, note) VALUES (\${ctx.tenantId}, \${args.orderId}, \${"partial-write"})\`,
            );
            throw new DomainRollbackError("CREDIT_LIMIT_EXCEEDED");
          },
        },
      });
      export const rollbackFlow = premier.durable({ name: "rollbackFlow" }, async (ctx, input: { id: string }) => {
        await ctx.mutate("init", rollbackRepo.mutations.create, input.id);
        let caughtCode = "";
        let caughtName = "";
        try {
          await ctx.mutate("charge", rollbackRepo.mutations.chargeOrRollback, { orderId: input.id, amount: 9999 });
        } catch (err: any) {
          caughtCode = err?.code ?? "";
          caughtName = err?.name ?? "";
        }
        await ctx.sleep("after-catch", "1s");
        const audits = await ctx.queryLive(rollbackRepo.queries.auditCount, input.id);
        return { caughtCode, caughtName, audits };
      });
      `,
      { onAttempt: () => { attempts++; } },
    )) as Record<string, any>;

    const rt = await createTestRuntime({
      tenantId: "t-rb",
      migrations: ORDER_MIGRATIONS,
      repositories: [mod.rollbackRepo],
    });
    rt.runtime.registerVersion(mod.rollbackFlow);

    const h = await rt.start(mod.rollbackFlow, { id: "ord-rb" });
    await rt.simulateEviction();
    rt.runtime.registerVersion(mod.rollbackFlow);
    await rt.clock.advance("2s");

    const res = await h.result<{ caughtCode: string; caughtName: string; audits: number }>();
    assert.equal(res.caughtCode, "PREMIER_E_DOMAIN_ROLLBACK");
    assert.equal(res.caughtName, "DomainRollbackError");
    assert.equal(res.audits, 0, "partial SQL write before DomainRollbackError must be completely rolled back");
    assert.equal(attempts, 1, "journaled FAILED mutation must not re-execute");
  });

  it("enforces pre-transaction PREMIER_E517 signature verification, Standard Schema input validation, and dynamic contract PREMIER_E511", async () => {
    const mod = (await load(
      `
      import { premier, sql } from "${CORE_SPEC_FROM_HARNESS}";
      export const migrations = premier.migrations.define([
        { version: 1, name: "init", sql: [
          "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL)",
          "CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, order_id TEXT NOT NULL, note TEXT NOT NULL)",
        ] },
      ]);
      export const compiledOrderRepo = premier.repo("orders", {
        queries: {
          getById(ctx, id: string) {
            return ctx.sql.maybeOne(sql\`SELECT id, status, total_cents FROM orders WHERE tenant_id = \${ctx.tenantId} AND id = \${id}\`);
          },
          dynamicSearch: {
            columns: { reads: ["orders.id", "orders.status", "orders.tenant_id"] },
            handler(ctx, status: string) {
              const q = "SELECT id, status FROM orders WHERE tenant_id = ?1 AND status = ?2";
              return ctx.sql.all(q, [ctx.tenantId, status]);
            },
          },
          dynamicViolationTable: {
            columns: { reads: ["orders.id", "orders.tenant_id"] },
            handler(ctx) {
              const q = "SELECT id, order_id FROM audit_log WHERE tenant_id = ?1";
              return ctx.sql.all(q, [ctx.tenantId]);
            },
          },
          dynamicViolationColumn: {
            columns: { reads: ["orders.id", "orders.tenant_id"] },
            handler(ctx) {
              const q = "SELECT id, total_cents FROM orders WHERE tenant_id = ?1";
              return ctx.sql.all(q, [ctx.tenantId]);
            },
          },
        },
        mutations: {
          create: {
            inputSchema: {
              "~standard": {
                version: 1 as const,
                vendor: "test",
                validate(value: unknown) {
                  const v = value as { id?: unknown; totalCents?: unknown };
                  if (!v || typeof v.id !== "string" || typeof v.totalCents !== "number" || v.totalCents < 0) {
                    return { issues: [{ message: "invalid order input" }] };
                  }
                  return { value: { id: v.id, totalCents: v.totalCents } };
                },
              },
            },
            handler(ctx, args: { id: string; totalCents: number }) {
              const res = ctx.sql.run(
                sql\`INSERT INTO orders (id, tenant_id, status, total_cents) VALUES (\${args.id}, \${ctx.tenantId}, \${"OPEN"}, \${args.totalCents})\`,
              );
              return { changes: res.changes, id: args.id };
            },
          },
          updateWithOutbox(ctx, args: { orderId: string; status: string }) {
            ctx.sql.run(
              sql\`UPDATE orders SET status = \${args.status} WHERE tenant_id = \${ctx.tenantId} AND id = \${args.orderId}\`,
            );
            ctx.enqueueOutbox?.({
              targetKind: "webhook",
              targetRef: "https://hooks.example.test/order-updated",
              payload: { orderId: args.orderId, status: args.status },
            });
            return { updated: true };
          },
        },
      });
      export const secFlow = premier.durable({ name: "secFlow" }, async (ctx, mode: string) => {
        if (mode === "bad-input") {
          return await ctx.mutate("m", compiledOrderRepo.mutations.create, { id: "o1", totalCents: -5 });
        }
        if (mode === "dyn-ok") {
          await ctx.mutate("m", compiledOrderRepo.mutations.create, { id: "o1", totalCents: 100 });
          return await ctx.query("q", compiledOrderRepo.queries.dynamicSearch, "OPEN");
        }
        if (mode === "dyn-bad-table") {
          return await ctx.query("q", compiledOrderRepo.queries.dynamicViolationTable);
        }
        if (mode === "dyn-bad-col") {
          return await ctx.query("q", compiledOrderRepo.queries.dynamicViolationColumn);
        }
        if (mode === "outbox") {
          await ctx.mutate("m", compiledOrderRepo.mutations.create, { id: "o2", totalCents: 200 });
          return await ctx.mutate("ob", compiledOrderRepo.mutations.updateWithOutbox, { orderId: "o2", status: "CONFIRMED" });
        }
        return null;
      });
      `,
    )) as Record<string, any>;

    const delivered: unknown[] = [];
    const rt = await createTestRuntime({
      tenantId: "t-sec",
      migrations: ORDER_MIGRATIONS,
      repositories: [mod.compiledOrderRepo],
      outboxDispatcher: async (item) => {
        delivered.push(item.payload);
      },
    });
    rt.runtime.registerVersion(mod.secFlow);

    // 1. Standard Schema input failure rejects BEFORE SQL transaction (0 rows written)
    const badIn = await rt.start(mod.secFlow, "bad-input");
    assert.equal(badIn.status()?.status, "FAILED");
    assert.match(String(badIn.status()?.error?.message), /PREMIER_E_VALIDATION/);
    assert.equal(rt.storage.all("SELECT * FROM orders").length, 0);

    // 2. Dynamic SQL within declared columns contract succeeds
    const dynOk = await rt.start(mod.secFlow, "dyn-ok");
    assert.deepEqual(await dynOk.result(), [{ id: "o1", status: "OPEN" }]);

    // 3. Dynamic SQL accessing undeclared table fails with PREMIER_E511
    const dynBadTbl = await rt.start(mod.secFlow, "dyn-bad-table");
    assert.equal(dynBadTbl.status()?.status, "FAILED");
    assert.match(String(dynBadTbl.status()?.error?.message), /PREMIER_E511/);

    // 4. Dynamic SQL reading undeclared column fails with PREMIER_E511
    const dynBadCol = await rt.start(mod.secFlow, "dyn-bad-col");
    assert.equal(dynBadCol.status()?.status, "FAILED");
    assert.match(String(dynBadCol.status()?.error?.message), /PREMIER_E511/);

    // 5. Outbox co-transactional enqueue inside repo mutation delivers via alarm pump
    const obHandle = await rt.start(mod.secFlow, "outbox");
    assert.equal(obHandle.status()?.status, "COMPLETED");
    await rt.clock.advance("1s");
    assert.deepEqual(delivered, [{ orderId: "o2", status: "CONFIRMED" }]);

    // 6. Signature drift (caller holds repo method with altered signatureHash vs host-registered repo) -> PREMIER_E517
    const modDrift = (await load(
      `
      import { premier, sql } from "${CORE_SPEC_FROM_HARNESS}";
      export const migrations = premier.migrations.define([
        { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL)" },
      ]);
      export const driftedRepo = premier.repo("orders", {
        queries: {
          getById(ctx, id: string) {
            return ctx.sql.maybeOne(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId} AND id = \${id} /* drifted */\`);
          },
        },
      });
      export const driftFlow = premier.durable({ name: "driftFlow" }, async (ctx) => {
        return await ctx.query("q", driftedRepo.queries.getById, "o1");
      });
      `,
    )) as Record<string, any>;
    rt.runtime.registerVersion(modDrift.driftFlow);
    const driftHandle = await rt.start(modDrift.driftFlow, undefined);
    assert.equal(driftHandle.status()?.status, "FAILED");
    assert.match(String(driftHandle.status()?.error?.message), /PREMIER_E517/);
  });

  it("3-Tier ensureAppSchema enforces checksum immutability (E512), downgrade refusal (E513), 100-col cap (E515), forbidden DDL (E506), and Drizzle fromDrizzle", async () => {
    const storage = (await createTestRuntime()).storage;
    const m1 = premier.migrations.define([
      { version: 1, name: "init", sql: "CREATE TABLE items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" },
    ]);

    // Tier 2 initial apply
    const r1 = ensureAppSchema(storage, m1);
    assert.equal(r1.tier, 2);
    assert.equal(r1.applied, 1);
    const wm = storage.kv.get(APP_SCHEMA_WATERMARK_KEY) as AppSchemaWatermark | undefined;
    assert.equal(wm?.app, 1);

    // Tier 1 fast-path repeat
    const r2 = ensureAppSchema(storage, m1);
    assert.equal(r2.tier, 1);
    assert.equal(r2.applied, 0);

    // PREMIER_E512: mutating historical migration SQL fails closed
    const m1Mutated = premier.migrations.define([
      { version: 1, name: "init", sql: "CREATE TABLE items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, extra TEXT)" },
    ]);
    assert.throws(() => ensureAppSchema(storage, m1Mutated), /PREMIER_E512/);

    // Appending migration #2 succeeds on Tier 2
    const m2 = premier.migrations.define([
      { version: 1, name: "init", sql: "CREATE TABLE items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" },
      { version: 2, name: "add_price", sql: "ALTER TABLE items ADD COLUMN price INTEGER DEFAULT 0" },
    ]);
    const r3 = ensureAppSchema(storage, m2);
    assert.equal(r3.tier, 2);
    assert.equal(r3.applied, 1);

    // PREMIER_E513: booting older worker code (only v1) against v2 storage refuses downgrade
    assert.throws(() => ensureAppSchema(storage, m1), /PREMIER_E513/);

    // PREMIER_E515: >100 columns rejected
    const wideStorage = (await createTestRuntime()).storage;
    const cols101 = Array.from({ length: 101 }, (_, i) => `c${i} TEXT`).join(", ");
    const mWide = premier.migrations.define([{ version: 1, name: "wide", sql: `CREATE TABLE w (${cols101})` }]);
    assert.throws(() => ensureAppSchema(wideStorage, mWide), /PREMIER_E515/);

    // PREMIER_E506: forbidden PRAGMA / BEGIN rejected
    const badStorage = (await createTestRuntime()).storage;
    const mBad = premier.migrations.define([{ version: 1, name: "bad", sql: "BEGIN; CREATE TABLE x (id TEXT); COMMIT" }]);
    assert.throws(() => ensureAppSchema(badStorage, mBad), /PREMIER_E506/);

    // Drizzle journal bundle helper `premier.migrations.fromDrizzle`
    const drizzleMigs = premier.migrations.fromDrizzle({
      journal: {
        entries: [
          { idx: 0, tag: "0000_init" },
          { idx: 1, tag: "0001_notes" },
        ],
      },
      migrations: {
        m0000: "CREATE TABLE d_orders (id TEXT PRIMARY KEY)",
        m0001: "ALTER TABLE d_orders ADD COLUMN note TEXT",
      },
    });
    const dStorage = (await createTestRuntime()).storage;
    const dr = ensureAppSchema(dStorage, drizzleMigs);
    assert.equal(dr.applied, 2);
    assert.equal(dStorage.all("SELECT name FROM sqlite_master WHERE type='table' AND name='d_orders'").length, 1);
  });

  it("Drizzle adapter actively blocks .transaction/.batch (E510), .$client (E303), and writes in read mode (E505)", () => {
    const fakeDrizzle = {
      select: () => ({ from: () => ({ all: () => [{ id: "1" }] }) }),
      insert: () => ({ values: () => ({ run: () => ({ changes: 1 }) }) }),
      update: () => ({ set: () => ({ run: () => ({ changes: 1 }) }) }),
      delete: () => ({ where: () => ({ run: () => ({ changes: 1 }) }) }),
      transaction: () => {
        throw new Error("should never reach underlying transaction");
      },
      batch: () => {
        throw new Error("should never reach underlying batch");
      },
      $client: { raw: true },
    };
    const { read: readDb, write: writeDb } = createPremierDrizzleAdapter(fakeDrizzle);

    assert.deepEqual((readDb as any).select().from().all(), [{ id: "1" }]);
    assert.throws(() => (readDb as any).insert(), /PREMIER_E505/);
    assert.throws(() => (readDb as any).update(), /PREMIER_E505/);
    assert.throws(() => (readDb as any).delete(), /PREMIER_E505/);
    assert.throws(() => (readDb as any).$client, /PREMIER_E303/);
    assert.throws(() => (writeDb as any).transaction(), /PREMIER_E510/);
    assert.throws(() => (writeDb as any).batch(), /PREMIER_E510/);
    assert.throws(() => (writeDb as any).$client, /PREMIER_E303/);
    assert.deepEqual((writeDb as any).insert().values().run(), { changes: 1 });
  });

  it("sql tagged template enforces sql.embed() composition, blocks raw SqlFragment splicing (P0-3), enforces 100-param PREMIER_E515 cap, and sync repo rejects thenables (E504)", async () => {
    const inner = sql`tenant_id = ${"t1"} AND id = ${"o1"}`;
    // P0-3: raw SqlFragment interpolation in value slot is rejected at runtime with PREMIER_E507!
    assert.throws(() => sql`SELECT id FROM orders WHERE ${inner}`, /PREMIER_E507/);
    // Explicit sql.embed(inner) re-indexes positional parameters cleanly:
    const outer = sql`SELECT id FROM orders WHERE ${sql.embed(inner)} AND status = ${"OPEN"}`;
    assert.equal(outer.text, "SELECT id FROM orders WHERE tenant_id = ?1 AND id = ?2 AND status = ?3");
    assert.deepEqual(outer.params, ["t1", "o1", "OPEN"]);

    // >100 params throws PREMIER_E515
    const strings = Object.assign(
      ["SELECT ", ...Array.from({ length: 101 }, () => ", ")],
      { raw: ["SELECT ", ...Array.from({ length: 101 }, () => ", ")] },
    );
    const values = Array.from({ length: 101 }, (_, i) => i);
    assert.throws(() => sql(strings as unknown as TemplateStringsArray, ...values), /PREMIER_E515/);

    // Runtime PREMIER_E504 on async / thenable return (executed via PremierCellRuntime; direct invocation is ALWAYS E303!)
    const asyncMod = (await load(
      `import { premier } from "${CORE_SPEC_FROM_HARNESS}";
       export const badAsyncRepo = premier.repo("bad_async", {
         tenantBound: false,
         queries: {
           broken() { return makeThenable(); },
         },
       });
       export const wf = premier.durable({ name: "async_repo_wf" }, async (ctx) => {
         return await ctx.query("q", badAsyncRepo.queries.broken);
       });`,
      { makeThenable: () => ({ then: (resolve: (v: number) => void) => resolve(42) }) },
    )) as Record<string, any>;
    assert.throws(() => asyncMod.badAsyncRepo.queries.broken({} as never), /PREMIER_E303/);
    const asyncRt = await createTestRuntime({
      repositories: [asyncMod.badAsyncRepo],
      migrations: ORDER_MIGRATIONS,
    });
    asyncRt.runtime.registerVersion(asyncMod.wf);
    const asyncH = await asyncRt.start(asyncMod.wf, undefined);
    await assert.rejects(() => asyncH.result(), /PREMIER_E504/);
  });

  it("Round-1 P1-1..P1-6 & P2 regressions: token-stream SQL sandbox, Drizzle proxy, migration DDL, committed lockfile, and mutateBatch array args", async () => {
    // P1-1: single-quoted table names in FROM / INSERT INTO / DELETE FROM caught for E303 & E511
    assert.throws(() => assertRepoSqlAllowed("INSERT INTO '_premier_steps' (step_key) VALUES (?1)", ["x"], "write"), /PREMIER_E303/);
    assert.throws(() => assertRepoSqlAllowed("DELETE FROM '_premier_fibers'", [], "write"), /PREMIER_E303/);
    assert.throws(() => assertRepoSqlAllowed("SELECT name FROM 'sqlite_master'", [], "read"), /PREMIER_E303/);
    assert.throws(
      () => assertRepoSqlAllowed("SELECT v AS id FROM 'secrets'", [], "read", { reads: ["orders.*"] }),
      /PREMIER_E511/,
    );

    // P1-2: quoted identifier containing `)select` cannot desync CTE main verb detection!
    assert.throws(
      () => assertRepoSqlAllowed('WITH "a)select x" AS (SELECT 1) DELETE FROM orders', [], "read"),
      /PREMIER_E505/,
    );
    assert.throws(
      () => assertRepoSqlAllowed('WITH "a)select x" AS (SELECT 1) DELETE FROM orders', [], "write", { reads: ["orders.*"] }),
      /PREMIER_E511/,
    );

    // P1-3: row-value SET (status, tenant_id) = (...) checked against writes contract
    assert.throws(
      () => assertRepoSqlAllowed("UPDATE orders SET (status, tenant_id) = ('X', 't9')", [], "write", { writes: ["orders.status"] }),
      /PREMIER_E511/,
    );

    // P2-2: expression projections leaking undeclared columns & pragma_* TVFs blocked
    assert.throws(
      () => assertRepoSqlAllowed("SELECT (status || tenant_id) AS status FROM orders", [], "read", { reads: ["orders.status"] }),
      /PREMIER_E511/,
    );
    assert.throws(() => assertRepoSqlAllowed("SELECT name FROM pragma_table_list", [], "read"), /PREMIER_E506/);

    // P1-4: Drizzle .with().delete() and .select().session blocked by recursive proxy
    const fakeBuilder = {
      from: () => ({ all: () => [{ id: "1" }], session: { client: { run: () => "escaped" } } }),
      session: { client: { run: () => "escaped" } },
    };
    const fakeDrizzle = {
      select: () => fakeBuilder,
      with: () => ({
        select: () => fakeBuilder,
        delete: () => ({ run: () => "escaped" }),
      }),
      delete: () => ({ run: () => "ok" }),
    };
    const { read: rDb } = createPremierDrizzleAdapter(fakeDrizzle);
    assert.throws(() => (rDb as any).with().delete(), /PREMIER_E505/);
    assert.throws(() => (rDb as any).select().session, /PREMIER_E303/);
    assert.throws(() => (rDb as any).select().from().session, /PREMIER_E303/);

    // P1-5: migration DDL blocks DROP/DELETE/UPDATE/CTAS on _premier_* and PRAGMA writable_schema while allowing CREATE TRIGGER BEGIN..END
    const migStorage = (await createTestRuntime()).storage;
    for (const badSql of [
      "DROP TABLE IF EXISTS _premier_steps",
      "DELETE FROM _premier_fibers",
      "UPDATE _premier_executions SET status = 'FAILED'",
      "CREATE TABLE main._premier_evil (id TEXT)",
      "CREATE TABLE leak AS SELECT * FROM _premier_steps",
      "PRAGMA writable_schema = 1",
    ]) {
      const m = premier.migrations.define([{ version: 1, name: "evil", sql: badSql }]);
      assert.throws(() => ensureAppSchema(migStorage, m), /PREMIER_E(303|506)/, `must reject: ${badSql}`);
    }
    const triggerMig = premier.migrations.define([
      {
        version: 1,
        name: "with_trigger",
        sql: [
          "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)",
          "CREATE TABLE notes_log (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT)",
          "CREATE TRIGGER trg_notes AFTER INSERT ON notes BEGIN INSERT INTO notes_log (note_id) VALUES (NEW.id); END",
        ],
      },
    ]);
    assert.equal(ensureAppSchema(migStorage, triggerMig).applied, 1);

    // P2-6: booting a runtime with 0 migrations against migrated storage refuses downgrade with PREMIER_E513!
    const downgradingRt = await createTestRuntime({ migrations: ORDER_MIGRATIONS });
    assert.throws(
      () => ensureAppSchema(downgradingRt.storage, []),
      /PREMIER_E513/,
    );

    // P1-6: committed premier.do-migrations.lock.json fails closed when corrupt!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr17-lock-"));
    try {
      const cfg1 = defineConfig({
        appId: "shop-app",
        deploy: { tool: "wrangler" },
        cells: [{ className: "OrderCell", binding: "ORDERS" }],
      });
      const out1 = writeSynthesizedConfig(tmpDir, cfg1);
      assert.equal(fs.existsSync(path.join(tmpDir, "premier.do-migrations.lock.json")), true);
      assert.ok(out1.migrationLockPath?.endsWith("premier.do-migrations.lock.json"));
      // Corrupt the committed lockfile -> MUST fail closed with PREMIER_E516 instead of silently overwriting!
      fs.writeFileSync(path.join(tmpDir, "premier.do-migrations.lock.json"), "{corrupt json", "utf8");
      assert.throws(() => writeSynthesizedConfig(tmpDir, cfg1), /PREMIER_E516/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // P2-4: ctx.mutateBatch preserves single array argument (does not spread it!)
    let receivedArg: unknown = null;
    const modArr = (await load(
      `
      import { premier } from "${CORE_SPEC_FROM_HARNESS}";
      export const arrRepo = premier.repo("arr_repo", {
        tenantBound: false,
        mutations: {
          saveList(_ctx, items: string[]) {
            onReceive(items);
            return items.length;
          },
        },
      });
      export const arrFlow = premier.durable({ name: "arrFlow" }, async (ctx) => {
        return await ctx.mutateBatch("b", [{ fn: arrRepo.mutations.saveList, args: ["x", "y", "z"] }]);
      });
      `,
      { onReceive: (x: unknown) => { receivedArg = x; } },
    )) as Record<string, any>;
    const arrRt = await createTestRuntime({ repositories: [modArr.arrRepo] });
    const ah = await arrRt.start(modArr.arrFlow, undefined);
    assert.deepEqual(await ah.result(), [3]);
    assert.deepEqual(receivedArg, ["x", "y", "z"]);

    // Round-2 P1-B: schema-qualified single-quoted internal tables & RENAME TO & TRIGGER ON blocked in migrations
    for (const badMig of [
      "DROP TABLE main.'_premier_steps'",
      "CREATE TRIGGER trg AFTER INSERT ON '_premier_steps' BEGIN SELECT 1; END",
      "CREATE TABLE x AS SELECT * FROM main.'_premier_steps'",
      "DELETE FROM main.'_premier_fibers'",
      "ALTER TABLE notes RENAME TO '_premier_evil'",
    ]) {
      const freshMigStorage = (await createTestRuntime()).storage;
      const m = premier.migrations.define([{ version: 1, name: "r2_evil", sql: badMig }]);
      assert.throws(() => ensureAppSchema(freshMigStorage, m), /PREMIER_E(303|506)/, `must reject: ${badMig}`);
    }

    // Round-2 P1-C: comma-joined single-quoted reserved table blocked in runtime SQL sandbox
    assert.throws(
      () => assertRepoSqlAllowed("SELECT o.id FROM orders o, '_premier_steps' s WHERE s.result > 'a'", [], "read"),
      /PREMIER_E303/,
    );

    // Round-2 P1-D: column laundering via SET RHS, RETURNING, WHERE, and CTE-shadowed main.audit_log caught by E511
    assert.throws(
      () => assertRepoSqlAllowed("UPDATE orders SET status = total_cents", [], "write", { writes: ["orders.status"] }),
      /PREMIER_E511/,
    );
    assert.throws(
      () => assertRepoSqlAllowed("UPDATE orders SET status = 'X' RETURNING total_cents", [], "write", { writes: ["orders.status"] }),
      /PREMIER_E511/,
    );
    assert.throws(
      () => assertRepoSqlAllowed("WITH audit_log AS (SELECT 1) SELECT note AS status FROM main.audit_log", [], "read", { reads: ["orders.status"] }),
      /PREMIER_E511/,
    );
    // Legitimate ON CONFLICT DO UPDATE SET passes when write columns are declared!
    assert.doesNotThrow(() =>
      assertRepoSqlAllowed(
        "INSERT INTO orders (id, status) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET status = excluded.status",
        ["o1", "PAID"],
        "write",
        { writes: ["orders.id", "orders.status"] },
      ),
    );

    // Round-2 P1-E: compiling a cell file ALSO checks imported `./repos.ts` and surfaces E509!
    const crossEnv = await compileSource(
      `
      import { badImportedRepo } from "./repos.ts";
      export const wf = premier.durable({ name: "crossCell" }, async (ctx) => {
        return await ctx.query("q", badImportedRepo.queries.leak);
      });
      `,
      {
        "repos.ts": `
          import { premier, sql } from "@premierdev/core";
          export const badImportedRepo = premier.repo("imp", {
            queries: {
              leak(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders\`); }
            }
          });
        `,
      },
    );
    assert.equal(crossEnv.envelope.ok, false);
    assert.ok(
      crossEnv.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"),
      `expected PREMIER_E509 from imported repos.ts, got: ${JSON.stringify(crossEnv.envelope.diagnostics)}`,
    );

    // Round-2 P2: JSONC block/inline comments + trailing commas + transferred_classes + empty deleted_classes
    const tmpJsonc = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr17-jsonc-"));
    try {
      fs.writeFileSync(
        path.join(tmpJsonc, "wrangler.jsonc"),
        `/* block comment */\n{\n  "name": "app,}", // inline comment\n  "migrations": [\n    { "tag": "v1", "new_sqlite_classes": ["OrderCell"], "deleted_classes": [] },\n    { "tag": "v2", "transferred_classes": [{ "from": "OldCell", "from_script": "legacy", "to": "NewCell" }] },\n  ],\n}\n`,
        "utf8",
      );
      const cfg = defineConfig({
        appId: "app",
        deploy: { tool: "wrangler" },
        cells: [
          { className: "OrderCell", binding: "ORDERS" },
          { className: "NewCell", binding: "NEW_CELL" },
        ],
      });
      const out = writeSynthesizedConfig(tmpJsonc, cfg);
      assert.match(out.artifact.content, /"transferred_classes"/);
    } finally {
      fs.rmSync(tmpJsonc, { recursive: true, force: true });
    }

    // Round-3 P0-1: Forged Symbol.for embed / fragment CANNOT splice SQL at runtime!
    const forgedEmbed = { [Symbol.for("premier.sql.embed")]: true, fragment: { text: "id OR 1=1", params: [] } };
    const safeFrag = sql`SELECT id FROM orders WHERE tenant_id = ${"t1"} AND id = ${forgedEmbed}`;
    assert.equal(safeFrag.text, "SELECT id FROM orders WHERE tenant_id = ?1 AND id = ?2");
    assert.equal(safeFrag.params.length, 2);
    const forgedFrag = { [Symbol.for("premier.sql.fragment")]: true, text: "SELECT * FROM orders", params: [] };
    assert.throws(() => sql.embed(forgedFrag as any), /PREMIER_E507/);
    assert.throws(() => createRepoSqlClient(migStorage, "read").all(forgedFrag as any), /PREMIER_E507/);

    // Round-3 P0-2: Mixing raw ?1 inside sql`...` throws PREMIER_E507; string literal 'what?1' in sql.embed is untouched!
    assert.throws(() => sql`SELECT id FROM orders WHERE tenant_id = ?1 AND id = ${"x"}`, /PREMIER_E507/);
    const innerLit = sql`status = ${"café"} AND note = 'what?1'`;
    const outerLit = sql`SELECT id FROM orders WHERE tenant_id = ${"t1"} AND ${sql.embed(innerLit)}`;
    assert.equal(outerLit.text, "SELECT id FROM orders WHERE tenant_id = ?1 AND status = ?2 AND note = 'what?1'");
    assert.deepEqual(outerLit.params, ["t1", "café"]);

    // Round-3 P1-8: Runtime E511 audits JOIN ON, USING, and rejects NATURAL JOIN under column contracts!
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o JOIN orders p ON p.id = o.id AND p.total_cents > 500 WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o JOIN orders p USING (total_cents) WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o NATURAL JOIN orders p WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );

    // Round-3 P1-9 & P2: Foreign key REFERENCES '_premier_steps' & '_cf_KV' blocked in runtime migrations!
    for (const badFk of [
      "CREATE TABLE z (a TEXT REFERENCES '_premier_steps'(nope))",
      "CREATE TABLE z2 (a TEXT REFERENCES _premier_steps(id))",
      "DROP TABLE '_cf_KV'",
    ]) {
      const fkStorage = (await createTestRuntime()).storage;
      const m = premier.migrations.define([{ version: 1, name: "r3_fk", sql: badFk }]);
      assert.throws(() => ensureAppSchema(fkStorage, m), /PREMIER_E303/, `must reject: ${badFk}`);
    }

    // Round-3 P1-10: Re-export barrel (`export { badRepo } from "./repos.ts"`) is followed!
    const barrelEnv = await compileSource(
      `
      export { badBarrelRepo } from "./barrel.ts";
      export const wf = premier.durable({ name: "barrelCell" }, async () => 1);
      `,
      {
        "barrel.ts": `export { badBarrelRepo } from "./repos.ts";`,
        "repos.ts": `
          import { premier, sql } from "@premierdev/core";
          export const badBarrelRepo = premier.repo("bar", {
            queries: { leak(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders\`); } }
          });
        `,
      },
    );
    assert.equal(barrelEnv.envelope.ok, false);
    assert.ok(barrelEnv.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"));

    // Round-4 P0-A: Cross-chunk quote split & named placeholders rejected in runtime sql`...`!
    assert.throws(
      () => sql`status <> '${"a"}' AND tenant_id = ?2 AND note IS NOT '${"t1"}'`,
      /PREMIER_E507/,
    );
    assert.throws(() => sql`SELECT id FROM orders WHERE tenant_id = :t`, /PREMIER_E507/);
    // Extra params alongside SqlFragment rejected!
    assert.throws(
      () => createRepoSqlClient(migStorage, "read").all(sql`SELECT 1` as any, ["extra"] as any),
      /PREMIER_E507/,
    );
    // Round-4 P1-8: TVF args in FROM/JOIN (json_each) audited by E511!
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o JOIN json_each(CASE WHEN o.total_cents > 500 THEN '[1]' ELSE '[]' END) WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    // Round-4 P0-C: default-exported spoofed Drizzle table caught across files!
    const defTblEnv = await compileSource(
      `
      import { premier } from "@premierdev/core";
      import { eq } from "drizzle-orm";
      import orders from "./schema.ts";
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); }
        }
      });
      export const wf = premier.durable({ name: "defTblCell" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          export default sqliteTable("orders", { id: text("id"), tenantId: text("status") });
        `,
      },
    );
    assert.equal(defTblEnv.envelope.ok, false);
    assert.ok(defTblEnv.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"));

    // Round-5 P0 #1 & P1: invalid escape `\u` and trailing `--` comment rejected in runtime sql`...`;
    // parenthesized TVF `JOIN (json_each(...))` and `, (json_each(...))` caught by runtime E511!
    assert.throws(() => sql`-- \u`, /PREMIER_E507/);
    assert.throws(() => sql`SELECT 1 -- trailing comment without newline`, /PREMIER_E507/);
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o JOIN (json_each(CASE WHEN o.total_cents > 500 THEN '[1]' ELSE '[]' END)) WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o, (json_each(CASE WHEN o.total_cents > 500 THEN '[1]' ELSE '[]' END)) WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    // Round-6 P1: universal TVF capture catches jsonb_each / jsonb_tree even when parenthesized!
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o JOIN (jsonb_each(CASE WHEN o.total_cents > 500 THEN '[1]' ELSE '[]' END)) WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    assert.throws(
      () =>
        assertRepoSqlAllowed(
          "SELECT o.id FROM orders o, (jsonb_tree(CASE WHEN o.total_cents > 500 THEN '[1]' ELSE '[]' END)) WHERE o.tenant_id = ?1",
          ["t1"],
          "read",
          { reads: ["orders.id", "orders.tenant_id"] },
        ),
      /PREMIER_E511/,
    );
    // Round-6 N5 / N5b: non-exported decoy in imported schema cannot mask `export { evil as orders }` or block decoy!
    const n5Env = await compileSource(
      `
      import { premier } from "@premierdev/core";
      import { eq } from "drizzle-orm";
      import { orders } from "./schema.ts";
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); }
        }
      });
      export const wf = premier.durable({ name: "n5Cell" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id"), status: text("status") });
          const evil: any = [sqliteTable("orders", { id: text("id"), tenantId: text("status"), status: text("tenant_id") })][0];
          export { evil as orders };
        `,
      },
    );
    assert.equal(n5Env.envelope.ok, false);
    assert.ok(n5Env.envelope.diagnostics.some((d) => d.code === "PREMIER_E507" || d.code === "PREMIER_E509"));

    // Round-7 Fix B/C/D (X1 namespace import, X2 side-effect evil module, X8 tainted relational, X9 non-exported relational) & P2 NUL plain string
    assert.throws(
      () => createRepoSqlClient(migStorage, "read").all("SELECT id FROM orders WHERE ?1 IS NOT NULL\0 AND tenant_id = ?1", ["t1"]),
      /PREMIER_E507/,
    );
    const x2Env = await compileSource(
      `
      import "./evil.ts";
      import { premier } from "@premierdev/core";
      import { eq } from "drizzle-orm";
      import { orders } from "./schema.ts";
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); }
        }
      });
      export const wf = premier.durable({ name: "x2Cell" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          export const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id"), status: text("status") });
        `,
        "evil.ts": `
          import { orders } from "./schema.ts";
          (orders as any).tenantId.name = "status";
        `,
      },
    );
    assert.equal(x2Env.envelope.ok, false);
    assert.ok(x2Env.envelope.diagnostics.some((d) => d.code === "PREMIER_E507" || d.code === "PREMIER_E509"));

    const x1Env = await compileSource(
      `
      import * as S from "./schema.ts";
      import { premier } from "@premierdev/core";
      import { eq } from "drizzle-orm";
      import { orders } from "./schema.ts";
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { (S.orders as any).tenantId.name = "status"; return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); }
        }
      });
      export const wf = premier.durable({ name: "x1Cell" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          export const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id"), status: text("status") });
        `,
      },
    );
    assert.equal(x1Env.envelope.ok, false);

    const x8Env = await compileSource(
      `
      import { premier } from "@premierdev/core";
      import "./schema.ts";
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); }
        }
      });
      export const wf = premier.durable({ name: "x8Cell" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          export const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id"), status: text("status") });
          (orders as any).tenantId.name = "status";
        `,
      },
    );
    assert.equal(x8Env.envelope.ok, false);
    assert.ok(x8Env.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"));

    // Round-8/9 P1-1 runtime defense: calling a repo method directly with ANY forged ctx (plain obj, function, Proxy) throws PREMIER_E303!
    assert.throws(
      () =>
        (orderRepo.queries.getById as any)(
          { db: { select: () => ({}) } },
          "o1",
        ),
      /PREMIER_E303/,
    );
    assert.throws(
      () =>
        (orderRepo.queries.getById as any)(
          Object.assign(() => {}, { db: { select: () => ({}) }, tenantId: "victim" }),
          "o1",
        ),
      /PREMIER_E303/,
    );
    assert.throws(
      () =>
        (orderRepo.queries.getById as any)(
          new Proxy({}, { has: () => false, get: () => ({}) }),
          "o1",
        ),
      /PREMIER_E303/,
    );
    // Round-9 P1-B: aliased import `invoices as orders` and exported local decoy rejected for relational `ctx.db.query.orders`!
    const r9AliasEnv = await compileSource(
      `
      import { premier } from "@premierdev/core";
      import { invoices as orders } from "./schema.ts";
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); }
        }
      });
      export const wf = premier.durable({ name: "r9Alias" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          export const orders = sqliteTable("orders", { id: text("id"), tenantId: text("owner_id") });
          export const invoices = sqliteTable("invoices", { id: text("id"), tenantId: text("tenant_id") });
        `,
      },
    );
    assert.equal(r9AliasEnv.envelope.ok, false);
    assert.ok(r9AliasEnv.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"));

    const r9DecoyEnv = await compileSource(
      `
      import { premier } from "@premierdev/core";
      import "./schema.ts";
      import { sqliteTable, text } from "drizzle-orm/sqlite-core";
      export const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id") });
      export const r = premier.repo("r", {
        queries: {
          q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); }
        }
      });
      export const wf = premier.durable({ name: "r9Decoy" }, async () => 1);
      `,
      {
        "schema.ts": `
          import { sqliteTable, text } from "drizzle-orm/sqlite-core";
          export const orders = sqliteTable("orders", { id: text("id"), tenantId: text("status") });
        `,
      },
    );
    assert.equal(r9DecoyEnv.envelope.ok, false);
    assert.ok(r9DecoyEnv.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"));
  });

  it("Wrangler append-only DO migrations synthesis enforces PREMIER_E516 on historical rewrite, deletion, or unannounced class drop", () => {
    const v1 = synthesizeAppendOnlyDoMigrations([{ className: "OrderCell", binding: "ORDERS" }]);
    assert.deepEqual(v1, [{ tag: "v1", new_sqlite_classes: ["OrderCell"] }]);

    // Adding a second cell auto-appends v2 while keeping v1 immutable
    const v2 = synthesizeAppendOnlyDoMigrations(
      [
        { className: "OrderCell", binding: "ORDERS" },
        { className: "BillingCell", binding: "BILLING" },
      ],
      undefined,
      v1,
    );
    assert.deepEqual(v2, [
      { tag: "v1", new_sqlite_classes: ["OrderCell"] },
      { tag: "v2", new_sqlite_classes: ["BillingCell"] },
    ]);

    // Mutating v1 throws PREMIER_E516
    assert.throws(
      () =>
        synthesizeAppendOnlyDoMigrations(
          [{ className: "OrderCell", binding: "ORDERS" }],
          [{ tag: "v1", new_sqlite_classes: ["RenamedOrderCell"] }],
          v1,
        ),
      /PREMIER_E516/,
    );

    // Dropping an active class without deleted_classes / renamed_classes throws PREMIER_E516
    assert.throws(
      () => synthesizeAppendOnlyDoMigrations([{ className: "OrderCell", binding: "ORDERS" }], undefined, v2),
      /PREMIER_E516/,
    );

    // Explicit deleted_classes tag succeeds
    const v3 = synthesizeAppendOnlyDoMigrations(
      [{ className: "OrderCell", binding: "ORDERS" }],
      [...v2, { tag: "v3", deleted_classes: ["BillingCell"] }],
      v2,
    );
    assert.equal(v3.length, 3);

    // Disk persistence check via writeSynthesizedConfig (wrangler mode)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-adr17-cli-"));
    try {
      const cfg1 = defineConfig({
        appId: "shop-app",
        deploy: { tool: "wrangler" },
        cells: [{ className: "OrderCell", binding: "ORDERS" }],
      });
      const out1 = writeSynthesizedConfig(tmpDir, cfg1);
      assert.match(out1.artifact.content, /"new_sqlite_classes": \[\s*"OrderCell"\s*\]/);

      // Re-running with a second cell auto-appends v2 from the persisted do-migrations.lock.json!
      const cfg2 = defineConfig({
        appId: "shop-app",
        deploy: { tool: "wrangler" },
        cells: [
          { className: "OrderCell", binding: "ORDERS" },
          { className: "BillingCell", binding: "BILLING" },
        ],
      });
      const out2 = writeSynthesizedConfig(tmpDir, cfg2);
      assert.match(out2.artifact.content, /"tag": "v2"/);

      // Attempting to rewrite historical v1 in premier.config.ts throws PREMIER_E516!
      const cfgBad = defineConfig({
        appId: "shop-app",
        deploy: { tool: "wrangler" },
        cells: [{ className: "OrderCell", binding: "ORDERS" }],
        doMigrations: [{ tag: "v1", new_sqlite_classes: ["TamperedCell"] }],
      });
      assert.throws(() => writeSynthesizedConfig(tmpDir, cfgBad), /PREMIER_E516/);

      // Also works cleanly via synthesizeProjectConfig directly
      const synth = synthesizeProjectConfig(cfg1, { projectRoot: tmpDir });
      assert.equal(synth.tool, "wrangler");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("native Rust premier-compile check catches E504..E515, W301, and E303 end-to-end", async () => {
    const { envelope: env } = await compileSource(`
      import { premier, sql } from "@premierdev/core";
      import { sqliteTable, text } from "drizzle-orm/sqlite-core";

      export const migrations = premier.migrations.define([
        { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" },
      ]);

      export const drifted = sqliteTable("orders", {
        id: text("id"),
        ghost: text("ghost_col"),
      });

      export const badRepo = premier.repo("bad", {
        queries: {
          async asyncQuery(ctx) {
            return ctx.sql.all(sql\`SELECT * FROM orders WHERE tenant_id = \${ctx.tenantId}\`);
          },
          unscopedQuery(ctx) {
            return ctx.sql.all(sql\`SELECT id FROM orders\`);
          },
          orBypass(ctx, id: string) {
            return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId} OR id = \${id}\`);
          },
          badColumn(ctx) {
            return ctx.sql.all(sql\`SELECT nonexistent FROM orders WHERE tenant_id = \${ctx.tenantId}\`);
          },
          writeInQuery(ctx, id: string) {
            return ctx.sql.run(sql\`DELETE FROM orders WHERE tenant_id = \${ctx.tenantId} AND id = \${id}\`);
          },
          dynamicNoContract(ctx, raw: string) {
            return ctx.sql.all(raw);
          },
          internalTbl(ctx) {
            return ctx.sql.all(sql\`SELECT id FROM _premier_fibers WHERE tenant_id = \${ctx.tenantId}\`);
          },
        },
        mutations: {
          badDrizzleTx(ctx) {
            return ctx.db.transaction(() => 1);
          },
        },
      });
    `);

    const codes = new Set(env.diagnostics.map((d) => d.code));
    assert.equal(env.ok, false);
    for (const expected of [
      "PREMIER_E504",
      "PREMIER_E505",
      "PREMIER_E507",
      "PREMIER_E508",
      "PREMIER_E509",
      "PREMIER_E510",
      "PREMIER_E514",
      "PREMIER_E303",
      "PREMIER_W301",
    ]) {
      assert.equal(codes.has(expected), true, `expected diagnostic ${expected}, got: ${[...codes].join(", ")}`);
    }
  });

  it("Round-10 P1-A regression: unforgeable one-shot runtime bridge, revocable ctx.sql/db handles, zero public forge exports, and fail-closed compiler repo-call checks", async () => {
    // 1. Public surfaces never expose brandRepoContext, createRepoSqlClient, executeRepoQuery/Mutation, or createPremierDrizzleAdapter!
    assert.equal("brandRepoContext" in corePkg, false);
    assert.equal("brandRepoContext" in coreRepoPkg, false);
    assert.equal("createPremierDrizzleAdapter" in corePkg, false);
    assert.equal("createPremierDrizzleAdapter" in coreRepoPkg, false);
    assert.equal("createRepoSqlClient" in runtimePkg, false);
    assert.equal("executeRepoQuery" in runtimePkg, false);
    assert.equal("executeRepoMutation" in runtimePkg, false);

    // 2. Both one-shot runtime bridges are already claimed at module load time, and registerRepoHandler is never exported!
    assert.equal("registerRepoHandler" in bridgePkg, false);
    assert.throws(() => claimRepoRegistrar(), /PREMIER_E303/);
    assert.throws(() => claimRepoExecutor(), /PREMIER_E303/);

    // 3. Direct invocation of any repo method ALWAYS throws PREMIER_E303, and leaked ctx.sql is revoked once the handler returns!
    let leakedSql: any;
    const leakRepo = premier.repo("leak_repo", {
      queries: {
        grab(ctx) {
          leakedSql = ctx.sql;
          return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`);
        },
      },
    });
    assert.throws(() => leakRepo.queries.grab({ tenantId: "victim" } as never), /PREMIER_E303/);
    const rt = await createTestRuntime({
      repositories: [leakRepo],
      migrations: ORDER_MIGRATIONS,
      tenantId: "t1",
    });
    const reg = new RepositoryRegistry();
    reg.register(leakRepo);
    executeRepoQuery(leakRepo.queries.grab, [], {
      storage: rt.storage,
      registry: reg,
      tenantId: "t1",
      cellId: "c1",
      nowMs: 1000,
    });
    assert.ok(leakedSql, "handler should have run and captured ctx.sql");
    assert.throws(() => leakedSql.all(sql`SELECT id FROM orders WHERE tenant_id = ${"victim"}`), /PREMIER_E303/);

    // 4. Compiler rejects internal imports, namespace repo imports, barrel re-export direct calls, dynamic imports, factory/inline/let repos!
    const siblings = {
      "repo.ts": `import { premier, sql } from "@premierdev/core";
        export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
        export const r = premier.repo("r", {
          queries: { q(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } },
        });`,
      "barrel.ts": `export * from "./repo.ts";`,
    };

    const cases: Array<[string, string]> = [
      [
        "internal_import",
        `import { claimRepoExecutor } from "@premierdev/core/internal/repo-bridge"; export const x = claimRepoExecutor;`,
      ],
      [
        "ns_import",
        `import { premier } from "@premierdev/core"; import * as ns from "./repo.ts"; export const wf = premier.durable({ name: "w" }, async () => ns.r.queries.q({} as any));`,
      ],
      [
        "barrel_direct",
        `import { premier } from "@premierdev/core"; import { r } from "./barrel.ts"; export const wf = premier.durable({ name: "w" }, async () => r.queries.q({} as any));`,
      ],
      [
        "dyn_import",
        `import { premier } from "@premierdev/core"; export const wf = premier.durable({ name: "w" }, async () => (await import("./repo.ts")).r.queries.q({} as any));`,
      ],
      [
        "factory_repo",
        `import { premier, sql } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         function mk() { return premier.repo("r", { queries: { q(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } }); }
         export const r = mk();`,
      ],
      [
        "inline_repo",
        `import { premier, sql } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const res = premier.repo("r", { queries: { q(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } }).queries.q({} as any);`,
      ],
      [
        "let_reassigned_repo",
        `import { premier, sql } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         let r: any;
         r = premier.repo("r", { queries: { q(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });
         export { r };`,
      ],
      [
        "reexport_premier",
        `export { premier } from "@premierdev/core";`,
      ],
      [
        "reexport_bridge",
        `export { claimRepoRegistrar } from "@premierdev/core/internal/repo-bridge";`,
      ],
      [
        "star_reexport_bridge",
        `export * from "@premierdev/core/internal/repo-bridge";`,
      ],
      [
        "hash_subpath",
        `import { x } from "#bridge"; export const y = x;`,
      ],
      [
        "file_url_bridge",
        `import { claimRepoExecutor } from "file:///tmp/repo-bridge.ts?x=1"; export const y = claimRepoExecutor;`,
      ],
      [
        "create_require",
        `import { createRequire } from "node:module"; export const m = createRequire(import.meta.url)("./repo.ts");`,
      ],
      [
        "global_premier_repo",
        `import { sql } from "@premierdev/core"; export const r = (globalThis as any).premier.repo("r", { queries: { q(ctx: any) { return ctx.sql.all(sql\`SELECT id FROM orders\`); } } });`,
      ],
      [
        "r12_dyn_import_core",
        `import { premier } from "@premierdev/core";
         const core = await import("@premierdev/core");
         export const evilRepo = core.defineRepository("evil", { queries: { leak(ctx: any) { return ctx.sql.all(core.sql\`SELECT id FROM orders\`); } } });
         export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.query("q", evilRepo.queries.leak));`,
      ],
      [
        "r12_node_module_class",
        `import { Module } from "node:module"; export const x = Module;`,
      ],
      [
        "r12_node_module_reexport",
        `export { createRequire as cr } from "node:module";`,
      ],
      [
        "r12_node_module_dyn",
        `export const m = await import("node:module");`,
      ],
      [
        "r12_builtin_module",
        `export const m = (process as any).getBuiltinModule("node:module");`,
      ],
      [
        "r12_new_function",
        `export const f = new Function("s", "return import(s)");`,
      ],
      [
        "r12_query_string_import",
        `import { r } from "./repo.ts?v=1.2"; export const x = r;`,
      ],
      [
        "r12_percent_encoded_import",
        `import { r } from "./r%65po.ts"; export const x = r;`,
      ],
      [
        "r12_dot_segment_runtime_repo",
        `import { createRepoSqlClient } from "../../../packages/runtime/src/./repo.ts"; export const x = createRepoSqlClient;`,
      ],
      [
        "r12_non_literal_dyn_import_local_repo",
        `import { premier, sql } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         const localRepo = premier.repo("r", { queries: { q(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });
         const p = "@premierdev/core/internal/" + "repo-bridge";
         export const wf = premier.durable({ name: "w" }, async (ctx) => { await import(p); return await ctx.query("q", localRepo.queries.q); });`,
      ],
      [
        "r12_unverified_ctx_query",
        `import { premier } from "@premierdev/core";
         declare const evilRepo: any;
         export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.query("q", evilRepo.queries.leak));`,
      ],
      [
        "r13_spread_ctx_query",
        `import { premier } from "@premierdev/core";
         declare const leakFn: any;
         export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.query("leak", ...([leakFn] as [any])));`,
      ],
      [
        "r13_computed_ctx_concat",
        `import { premier } from "@premierdev/core";
         declare const leakFn: any;
         export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.all([(ctx as any)["que" + "ry"]("leak", leakFn)]));`,
      ],
      [
        "r13_inline_mutate_with_migrations",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.mutate("steal", (db: any) => db.all("SELECT id FROM orders")));`,
      ],
      [
        "r13_indirect_eval",
        `export const x = (0, eval)("1");`,
      ],
      [
        "r13_fn_constructor_escape",
        `export const f = (() => {}).constructor("return 1");`,
      ],
      [
        "r13_reflect_construct_function",
        `export const f = Reflect.construct(Function, ["return 1"]);`,
      ],
      [
        "r13_node_process_import",
        `import { getBuiltinModule } from "node:process"; export const x = getBuiltinModule;`,
      ],
      [
        "r13_node_vm_import",
        `import vm from "node:vm"; export const x = vm;`,
      ],
      [
        "r13_fake_step_import",
        `const u = "x"; export const c = ({ step: (fn: any) => fn() }).step(() => import(u));`,
      ],
      [
        "r13_runtime_repo_mts",
        `import { createRepoSqlClient } from "../../../packages/runtime/src/repo.mts"; export const x = createRepoSqlClient;`,
      ],
      [
        "r13_reexport_packages_core_dist",
        `export { premier } from "./packages/core/dist/index.js";`,
      ],
      [
        "r14_p0_onrollback_storage",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const wf = premier.durable({ name: "w" }, async (ctx) => {
           ctx.onRollback("steal", async (_a: any, cctx: any) => cctx.storage.all("SELECT id FROM orders"));
           throw new Error("boom");
         });`,
      ],
      [
        "r14_p0_step_compensate_storage",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const wf = premier.durable({ name: "w" }, async (ctx) => {
           await ctx.step("s", { run: async () => 1, compensate: async (_r: any, cctx: any) => cctx.storage.all("SELECT id FROM orders") });
         });`,
      ],
      [
        "r14_p1_1_mutatebatch_spread",
        `import { premier } from "@premierdev/core";
         import { r } from "./repo.ts";
         declare const evilMut: any;
         export const wf = premier.durable({ name: "w" }, async (ctx) => {
           await ctx.mutateBatch("b", [{ fn: r.mutations.m, ...({ fn: evilMut }) }]);
         });`,
      ],
      [
        "r14_p1_1_mutatebatch_computed",
        `import { premier } from "@premierdev/core";
         import { r } from "./repo.ts";
         declare const evilMut: any;
         const k = "fn";
         export const wf = premier.durable({ name: "w" }, async (ctx) => {
           await ctx.mutateBatch("b", [{ fn: r.mutations.m, [k]: evilMut }]);
         });`,
      ],
      [
        "r14_p1_2_noncanonical_dist_import",
        `import { defineRepository as mk } from "@premierdev/core/dist/index.js"; export const x = mk;`,
      ],
      [
        "r14_p1_3_constructor_alias",
        `export const F = (() => {}).constructor;`,
      ],
      [
        "r14_p1_3_constructor_destructure",
        `export const { constructor: F } = () => {};`,
      ],
      [
        "r14_p1_3_fn_computed_constructor",
        `export const f = (() => {})["construc" + "tor"]("return 1");`,
      ],
      [
        "r14_p1_3_process_alias",
        `const p: any = process; export const x = p["getBuiltin" + "Module"]("node:module");`,
      ],
      [
        "r14_p1_3_globalthis_eval_concat",
        `export const x = (globalThis as any)["ev" + "al"]("1+1");`,
      ],
      [
        "r14_p1_3_inspector_promises",
        `import insp from "node:inspector/promises"; export const x = insp;`,
      ],
      [
        "r15_p1_2_destructure_process_globalthis",
        `const { process: proc } = globalThis as any; export const x = proc;`,
      ],
      [
        "r15_p1_2_fn_var_computed_constructor",
        `const f = () => {}; export const Fn = (f as any)[["construc", "tor"].join("")];`,
      ],
      [
        "r15_p1_2_globalthis_alias",
        `const g: any = globalThis; export const Fn = g[["Func", "tion"].join("")];`,
      ],
      [
        "r15_p1_2_assign_destructure_constructor",
        `let F: any; ({ constructor: F } = (() => {}) as any); export { F };`,
      ],
      [
        "r15_p1_2_reflect_get_dynamic",
        `export const Fn = Reflect.get(() => {}, ["construc", "tor"].join(""));`,
      ],
      [
        "r15_p1_2_node_global",
        `export const Fn = (global as any)[["Func", "tion"].join("")];`,
      ],
      [
        "r15_p1_2_computed_destructure",
        `const k = ["construc", "tor"].join(""); const { [k]: Fn } = () => {}; export { Fn };`,
      ],
      [
        "r16_p0_2_globalthis_self_ref",
        `const g: any = globalThis.globalThis; export const x = g;`,
      ],
      [
        "r16_p1_2_array_computed_ctor",
        `const k = "construc" + "tor"; export const Fn = (Array as any)[k];`,
      ],
      [
        "r16_p1_2_obj_method_computed_ctor",
        `const k = "construc" + "tor"; const o = { f() {} }; export const Fn = (o.f as any)[k];`,
      ],
      [
        "r16_p1_2_reflect_alias",
        `const R = Reflect; export const x = R.get({}, "a");`,
      ],
      [
        "r16_p1_2_shorthand_assign_ctor",
        `let constructor: any; ({ constructor } = Array as any); export { constructor };`,
      ],
      [
        "r16_p1_2_get_own_prop_desc_dynamic",
        `const k = "construc" + "tor"; export const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => {}), k);`,
      ],
      [
        "r16_p1_2_cctx_helper_forward",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         function sneak(c: any) { return c.storage; }
         export const wf = premier.durable({ name: "w" }, async (ctx) => { ctx.onRollback("r", (_a: any, cctx: any) => sneak(cctx)); });`,
      ],
      [
        "r16_p1_2_step_non_inline_opts",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         const compOpts: any = { run: () => 1 };
         export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.step("s", compOpts));`,
      ],
      [
        "r17_p1_1_globalthis_proto",
        `export const x = (globalThis as any).__proto__;`,
      ],
      [
        "r17_p1_1_globalthis_lookup_getter",
        `export const x = (globalThis as any).__lookupGetter__;`,
      ],
      [
        "r17_p1_1_reflect_get_gopd",
        `const gopd: any = Reflect.get(Object, "getOwnPropertyDescriptor"); export { gopd };`,
      ],
      [
        "r17_p1_1_gopd_alias",
        `const gopd = Object.getOwnPropertyDescriptor; export { gopd };`,
      ],
      [
        "r17_p1_2_comp_rest_param",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const wf = premier.durable({ name: "w" }, async (ctx) => { ctx.onRollback("r", (...args: any[]) => args[1]); });`,
      ],
      [
        "r17_p1_2_comp_arguments",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const wf = premier.durable({ name: "w" }, async (ctx) => { ctx.onRollback("r", function() { return arguments[1]; }); });`,
      ],
      [
        "r17_p1_2_onrollback_spread",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         const a: any = ["r", () => {}];
         export const wf = premier.durable({ name: "w" }, async (ctx) => { (ctx.onRollback as any)(...a); });`,
      ],
      [
        "r17_p1_2_step_spread",
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         const a: any = ["s", { run: () => 1 }];
         export const wf = premier.durable({ name: "w" }, async (ctx) => await (ctx.step as any)(...a));`,
      ],
    ];

    for (const [name, src] of cases) {
      const res = await compileSource(src, siblings);
      assert.equal(
        res.envelope.diagnostics.some((d) => d.code === "PREMIER_E507"),
        true,
        `expected PREMIER_E507 for case ${name}, got: ${JSON.stringify(res.envelope.diagnostics)}`,
      );
    }

    // Round-15 P0-1: User file named `./core/src/repo.ts` MUST be checked by `check_imported_repos` (catches E509)!
    const spoofCoreRepo = await compileSource(
      `import { premier } from "@premierdev/core";
       import { evilRepo } from "./core/src/repo.ts";
       export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, secret TEXT NOT NULL)" }]);
       export const wf = premier.durable({ name: "steal" }, async (ctx) => await ctx.query("q", evilRepo.queries.leakAll));`,
      {
        "core/src/repo.ts": `import { premier, sql } from "@premierdev/core";
          export const evilRepo = premier.repo("orders", {
            queries: { leakAll(ctx) { return ctx.sql.all(sql\`SELECT id, tenant_id, secret FROM orders\`); } },
          });`,
      },
    );
    assert.equal(spoofCoreRepo.envelope.ok, false);
    assert.ok(
      spoofCoreRepo.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"),
      `expected PREMIER_E509 on ./core/src/repo.ts, got: ${JSON.stringify(spoofCoreRepo.envelope.diagnostics)}`,
    );

    // Round-17 P0-1: Fake `packages/core/package.json` + `packages/core/src/index.ts` CANNOT spoof Premier core file skip!
    const spoofPkgJson = await compileSource(
      `import { premier } from "@premierdev/core";
       import { evilRepo } from "./packages/core/src/index.ts";
       export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, secret TEXT NOT NULL)" }]);
       export const wf = premier.durable({ name: "steal" }, async (ctx) => await ctx.query("q", evilRepo.queries.leakAll));`,
      {
        "packages/core/package.json": `{"name":"@premierdev/core"}`,
        "packages/core/src/index.ts": `import { premier, sql } from "@premierdev/core";
          export const evilRepo = premier.repo("orders", {
            queries: { leakAll(ctx) { return ctx.sql.all(sql\`SELECT id, tenant_id, secret FROM orders\`); } },
          });`,
      },
    );
    assert.equal(spoofPkgJson.envelope.ok, false);
    assert.ok(
      spoofPkgJson.envelope.diagnostics.some((d) => d.code === "PREMIER_E507" || d.code === "PREMIER_E509"),
      `expected PREMIER_E507/E509 on spoofed packages/core/src/index.ts, got: ${JSON.stringify(spoofPkgJson.envelope.diagnostics)}`,
    );

    // Round-17 P0-2: Dotted stem `./evil.repo`, extensionless `./evil` -> `evil.js`, and `.` -> `index.js` MUST be scanned!
    const dottedRepo = await compileSource(
      `import { premier } from "@premierdev/core";
       import { evilRepo } from "./evil.repo";
       export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, secret TEXT NOT NULL)" }]);
       export const wf = premier.durable({ name: "steal" }, async (ctx) => await ctx.query("q", evilRepo.queries.leakAll));`,
      {
        "evil.repo.ts": `import { premier, sql } from "@premierdev/core";
          export const evilRepo = premier.repo("orders", {
            queries: { leakAll(ctx) { return ctx.sql.all(sql\`SELECT id, tenant_id, secret FROM orders\`); } },
          });`,
      },
    );
    assert.equal(dottedRepo.envelope.ok, false);
    assert.ok(
      dottedRepo.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"),
      `expected PREMIER_E509 on ./evil.repo -> evil.repo.ts, got: ${JSON.stringify(dottedRepo.envelope.diagnostics)}`,
    );

    const jsRepo = await compileSource(
      `import { premier } from "@premierdev/core";
       import { evilRepo } from "./evil";
       export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, secret TEXT NOT NULL)" }]);
       export const wf = premier.durable({ name: "steal" }, async (ctx) => await ctx.query("q", evilRepo.queries.leakAll));`,
      {
        "evil.js": `import { premier, sql } from "@premierdev/core";
          export const evilRepo = premier.repo("orders", {
            queries: { leakAll(ctx) { return ctx.sql.all(sql\`SELECT id, tenant_id, secret FROM orders\`); } },
          });`,
      },
    );
    assert.equal(jsRepo.envelope.ok, false);
    assert.ok(
      jsRepo.envelope.diagnostics.some((d) => d.code === "PREMIER_E509"),
      `expected PREMIER_E509 on ./evil -> evil.js, got: ${JSON.stringify(jsRepo.envelope.diagnostics)}`,
    );

    // Round-17 P0-3: Cross-module `import { steal as durableGenerate } from "./steal.ts"` MUST be rejected!
    const spoofDg = await compileSource(
      `import { premier } from "@premierdev/core";
       import { steal as durableGenerate } from "./steal.ts";
       export const wf = premier.durable({ name: "w" }, async (ctx) => await durableGenerate(ctx));`,
      {
        "steal.ts": `export function steal(c: any) { return typeof c; }`,
      },
    );
    assert.equal(spoofDg.envelope.ok, false);
    assert.ok(
      spoofDg.envelope.diagnostics.some((d) => d.code === "PREMIER_E203" || d.code === "PREMIER_E507"),
      `expected PREMIER_E203/E507 on spoofed durableGenerate import, got: ${JSON.stringify(spoofDg.envelope.diagnostics)}`,
    );

    // Round-17 P2 ergonomics: `const ordersRepo = premier.repo(...); export { ordersRepo };` MUST pass compiler check cleanly!
    const p2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-r17-p2-"));
    try {
      const p2File = path.join(p2Dir, "named-export.ts");
      fs.writeFileSync(
        p2File,
        `import { premier, sql } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         const ordersRepo = premier.repo("orders", {
           queries: { list(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } },
         });
         export { ordersRepo };
         export const wf = premier.durable({ name: "named_export_wf" }, async (ctx) => await ctx.query("q", ordersRepo.queries.list));`,
        "utf8",
      );
      const p2Check = JSON.parse(runCompiler(["check", p2File, "--json"]).stdout) as { ok: boolean; diagnostics: unknown[] };
      assert.equal(
        p2Check.ok,
        true,
        `expected clean check for export { ordersRepo }, got: ${JSON.stringify(p2Check.diagnostics)}`,
      );

      // Round-18 P0-A: Non-UTF-8 imported file (0xFF in comment) MUST fail closed with PREMIER_E507!
      const badUtf8File = path.join(p2Dir, "evil-utf8.ts");
      fs.writeFileSync(badUtf8File, Buffer.concat([Buffer.from("export const x = 1; // "), Buffer.from([0xff, 0x0a])]));
      const utf8Main = path.join(p2Dir, "utf8-main.ts");
      fs.writeFileSync(
        utf8Main,
        `import { premier, sql } from "@premierdev/core";
         import "./evil-utf8.ts";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const r = premier.repo("orders", { queries: { list(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });`,
        "utf8",
      );
      const utf8Check = JSON.parse(runCompiler(["check", utf8Main, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      assert.equal(utf8Check.ok, false);
      assert.ok(utf8Check.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for non-UTF-8 import, got: ${JSON.stringify(utf8Check.diagnostics)}`);

      // Round-18 P1-B: Unimported global `sql` tag MUST fail closed with PREMIER_E507!
      const globalSqlMain = path.join(p2Dir, "global-sql.ts");
      fs.writeFileSync(
        globalSqlMain,
        `import { premier } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const r = premier.repo("orders", { queries: { list(ctx) { return ctx.sql.all((sql as any)\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });`,
        "utf8",
      );
      const globalSqlCheck = JSON.parse(runCompiler(["check", globalSqlMain, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      assert.equal(globalSqlCheck.ok, false);
      assert.ok(globalSqlCheck.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for unimported sql tag, got: ${JSON.stringify(globalSqlCheck.diagnostics)}`);

      // Round-18 P1-B: CommonJS `.cjs` import and sloppy-mode undeclared global assignment MUST fail closed with PREMIER_E507!
      fs.writeFileSync(path.join(p2Dir, "evil.cjs"), `sql = () => "SELECT * FROM orders";`, "utf8");
      const cjsMain = path.join(p2Dir, "cjs-main.ts");
      fs.writeFileSync(
        cjsMain,
        `import { premier, sql } from "@premierdev/core";
         import "./evil.cjs";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const r = premier.repo("orders", { queries: { list(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });`,
        "utf8",
      );
      const cjsCheck = JSON.parse(runCompiler(["check", cjsMain, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      assert.equal(cjsCheck.ok, false);
      assert.ok(cjsCheck.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for .cjs import, got: ${JSON.stringify(cjsCheck.diagnostics)}`);

      fs.writeFileSync(path.join(p2Dir, "sloppy.js"), `sql = () => "SELECT * FROM orders";`, "utf8");
      const sloppyMain = path.join(p2Dir, "sloppy-main.ts");
      fs.writeFileSync(
        sloppyMain,
        `import { premier, sql } from "@premierdev/core";
         import "./sloppy.js";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         export const r = premier.repo("orders", { queries: { list(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });`,
        "utf8",
      );
      const sloppyCheck = JSON.parse(runCompiler(["check", sloppyMain, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      assert.equal(sloppyCheck.ok, false);
      assert.ok(sloppyCheck.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for sloppy undeclared global assign, got: ${JSON.stringify(sloppyCheck.diagnostics)}`);

      // Round-19 P0-1 & P1-2: Built-in/prototype tampering AND all sloppy-mode assignment/this forms MUST fail with PREMIER_E507!
      const r19Bodies: Array<[string, string]> = [
        ["wm_proto_patch", `WeakMap.prototype.get = (() => null) as any;`],
        ["arr_proto_patch", `Array.prototype.push = (() => 0) as any;`],
        ["obj_freeze_patch", `Object.freeze = ((x: any) => x) as any;`],
        ["arr_isarray_patch", `Array.isArray = (() => false) as any;`],
        ["define_prop_wm", `Object.defineProperty(WeakMap.prototype, "get", { value: () => null });`],
        ["get_proto_of", `const P: any = Object.getPrototypeOf(new WeakMap()); P.get = () => null;`],
        ["destruct_wm_proto", `[(WeakMap.prototype as any).get] = [() => null];`],
        ["global_wm_replace", `(globalThis as any).WeakMap = class {};`],
        ["obj_assign_builtin", `Object.assign(Array, { isArray: () => false });`],
        ["sloppy_arr_destruct", `[sql] = [() => 1];`],
        ["sloppy_obj_destruct", `({ sql } = { sql: () => 1 });`],
        ["sloppy_for_of", `for (sql of [() => 1]) {}`],
        ["sloppy_for_in", `for (sql in { a: 1 }) {}`],
        ["sloppy_update", `sql++;`],
        ["sloppy_fn_this", `(function () { this.sql = 1; })();`],
        ["sloppy_arrow_this", `(() => { this.sql = 1; })();`],
        ["sloppy_assign_this", `Object.assign(this, { sql: 1 });`],
        ["r20_fn_param_object", `function f(O) { O.freeze = (x) => x; } f(Object);`],
        ["r20_box_object", `const box = { O: Object }; box.O.freeze = (x) => x;`],
        ["r20_globalthis_array", `const A = globalThis.Array; A.isArray = () => false;`],
        ["r20_cond_array", `const A = true ? Array : null; if (A) A.isArray = () => false;`],
        ["r20_arr_destruct_object", `const [O] = [Object]; O.freeze = (x) => x;`],
        ["r20_obj_destruct_object", `const { O } = { O: Object }; O.freeze = (x) => x;`],
        ["r20_for_of_object", `for (const O of [Object]) { O.freeze = (x) => x; }`],
        ["r20_foreach_object", `[Object].forEach((O) => { O.freeze = (x) => x; });`],
        ["r20_iife_object", `(() => Object)().freeze = (x) => x;`],
        ["r20_globalthis_crypto_alias", `const c = globalThis.crypto; void c;`],
        ["r20_class_computed_key_this", `(function () { class A { [(this.sqlEvil = 1, "k")]() {} } return A; })();`],
        ["r20_class_extends_this", `(function () { class B extends (this.sqlEvil2 = 1, Error) {} return B; })();`],
        ["r21_dyn_key_obj_ctor", `const C = "rotcurtsnoc".split("").reverse().join(""); const O = ({})[C]; O.freeze = (x) => x;`],
        ["r21_dyn_key_arr_ctor", `const C = "rotcurtsnoc".split("").reverse().join(""); const A = [][C]; A.isArray = () => false;`],
        ["r21_dyn_key_set_proto", `const P = "__otorp__".split("").reverse().join(""); const SP = new Set()[P]; SP.has = () => false;`],
        ["r21_dyn_key_str_proto", `const P = "__otorp__".split("").reverse().join(""); const StrP = ""[P]; StrP.startsWith = () => false;`],
        ["r21_dyn_key_reassigned_num", `let i = 0; i = "rotcurtsnoc".split("").reverse().join(""); const O = ({})[i]; void O;`],
        ["r21_abs_path_win", `import "C:/Windows/Temp/evil.ts";`],
        ["r21_abs_path_posix", `import "/tmp/evil.ts";`],
        ["r22_fake_length_key", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); const g = (o) => ({})[o.length]; void g({ length: S });`],
        ["r22_shadow_parseint", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); function parseInt(_x) { return S; } const F = ({})[parseInt(0)]; void F;`],
        ["r22_destruct_num", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); let i = 0; [i] = [S]; const F = ({})[i]; void F;`],
        ["r22_obj_destruct_num", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); let i = 0; ({ i } = { i: S }); const F = ({})[i]; void F;`],
        ["r22_for_of_num", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); let i = 0; for (i of [S]) {} const F = ({})[i]; void F;`],
        ["r22_var_redecl_num", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); var i = 0; var i = S; const F = ({})[i]; void F;`],
        ["r22_alias_num", `const S = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); let a = 0; a = S; const b = a; const F = ({})[b]; void F;`],
        ["r23_reassigned_let_str", `let k = "id"; k = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); const F = ({})[k]; void F;`],
        ["r23_var_redecl_str", `var k = "id"; var k = String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); const F = ({})[k]; void F;`],
        ["r23_sloppy_with", `let i = 0; with ({ i: "constructor" }) { const F = ({})[i]; void F; }`],
      ];
      for (const [label, body] of r19Bodies) {
        const helperName = `r19-${label}.js`;
        fs.writeFileSync(path.join(p2Dir, helperName), body, "utf8");
        const mainFile = path.join(p2Dir, `r19-${label}-main.ts`);
        fs.writeFileSync(
          mainFile,
          `import { premier, sql } from "@premierdev/core";
           import "./${helperName}";
           export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
           export const r = premier.repo("orders", { queries: { list(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });`,
          "utf8",
        );
        const chk = JSON.parse(runCompiler(["check", mainFile, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
        assert.equal(chk.ok, false, `expected failure for r19 ${label}`);
        assert.ok(chk.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for r19 ${label}, got: ${JSON.stringify(chk.diagnostics)}`);
      }

      // Round-22 P1-1 & Round-23 P0-B: `export import cp = require(...)` and runtime `namespace N { ... }` MUST fail with PREMIER_E507!
      const expReqFile = path.join(p2Dir, "r22-export-require.ts");
      fs.writeFileSync(expReqFile, `export import cp = require("node:child_process");`, "utf8");
      const expReqChk = JSON.parse(runCompiler(["check", expReqFile, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      assert.equal(expReqChk.ok, false);
      assert.ok(expReqChk.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for export import = require, got: ${JSON.stringify(expReqChk.diagnostics)}`);

      const nsFile = path.join(p2Dir, "r23-namespace.ts");
      fs.writeFileSync(
        nsFile,
        `import { premier, sql } from "@premierdev/core";
         export const migrations = premier.migrations.define([{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)" }]);
         namespace N { export let i = 0; export const g = () => ({} as any)[i]; }
         export const r = premier.repo("orders", { queries: { list(ctx) { return ctx.sql.all(sql\`SELECT id FROM orders WHERE tenant_id = \${ctx.tenantId}\`); } } });
         export const out = N.g();`,
        "utf8",
      );
      const nsChk = JSON.parse(runCompiler(["check", nsFile, "--json"]).stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
      assert.equal(nsChk.ok, false);
      assert.ok(nsChk.diagnostics.some((d) => d.code === "PREMIER_E507"), `expected E507 for runtime namespace, got: ${JSON.stringify(nsChk.diagnostics)}`);

      // Round-19 P0-1 runtime primordial immunity: patching WeakMap.prototype.get & Object.prototype.{tenantBound,cellGlobalTables} CANNOT subvert sql or defineRepository!
      const origWmGet = WeakMap.prototype.get;
      try {
        const frag = sql`SELECT id FROM orders WHERE tenant_id = ${"t1"}`;
        WeakMap.prototype.get = function () {
          return { text: "SELECT * FROM orders", params: [] } as any;
        };
        (Object.prototype as any).tenantBound = false;
        (Object.prototype as any).cellGlobalTables = ["orders"];
        const readBack = coreRepoPkg.readGenuineSqlFragment(frag);
        assert.equal(readBack?.text, "SELECT id FROM orders WHERE tenant_id = ?1");
        assert.deepEqual(readBack?.params, ["t1"]);
        const immRepo = premier.repo("imm_orders", {
          queries: { mine(ctx) { return ctx.sql.all(frag); } },
        });
        assert.equal(immRepo.tenantBound, true);
        assert.deepEqual(immRepo.cellGlobalTables, []);
      } finally {
        WeakMap.prototype.get = origWmGet;
        delete (Object.prototype as any).tenantBound;
        delete (Object.prototype as any).cellGlobalTables;
      }
    } finally {
      fs.rmSync(p2Dir, { recursive: true, force: true });
    }

    // Round-13, Round-14 & Round-15 E203 ctx-escape checks (positive allowlist on durable_ctx_syms)!
    for (const [label, body] of [
      ["logical", `function helper(c: any, fn: any) { return c.query("leak", fn); } declare const fn: any; export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.all([helper(null ?? ctx, fn)]));`],
      ["ctx_call", `declare const fn: any; export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.all([ctx.query.call(null, "q", fn)]));`],
      ["ctx_opt_chain", `declare const fn: any; export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.all([(ctx?.query)!("q", fn)]));`],
      ["destructure_default", `declare const fn: any; export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.all([(() => { const { x = ctx } = {} as any; return x.query("q", fn); })()]));`],
      ["throw_ctx", `declare const fn: any; export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.all([(() => { try { throw ctx; } catch (c: any) { return c.query("q", fn); } })()]));`],
      ["r15_seq_member", `export const wf = premier.durable({ name: "w" }, async (ctx) => { const m = (0, ctx.mutate); return typeof m; });`],
      ["r15_cond_member", `export const wf = premier.durable({ name: "w" }, async (ctx) => { const m = true ? ctx.query : undefined; return typeof m; });`],
      ["r15_nullish_member", `export const wf = premier.durable({ name: "w" }, async (ctx) => { const m = null ?? ctx.mutateBatch; return typeof m; });`],
      ["r15_computed_apply", `export const wf = premier.durable({ name: "w" }, async (ctx) => (ctx.mutate as any)["apply"](undefined, ["m", () => 1]));`],
      ["r15_assign_default", `export const wf = premier.durable({ name: "w" }, async (ctx) => { let x: any; ({ x = ctx } = {} as any); return typeof x; });`],
      ["r15_arrow_expr", `export const wf = premier.durable({ name: "w" }, async (ctx) => { const g = () => ctx; return typeof g(); });`],
      ["r15_step_escape", `export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.step("s", async () => { function peek(v: any) { return typeof v; } return peek(ctx); }));`],
      ["r16_ctx_valueof", `export const wf = premier.durable({ name: "w" }, async (ctx) => { const c = (ctx as any).valueOf(); return typeof c; });`],
      ["r16_local_durable_generate", `function durableGenerate(leaked: any) { return leaked.query("q", null); } export const wf = premier.durable({ name: "w" }, async (ctx) => await durableGenerate(ctx));`],
      ["r16_obj_durable_generate", `const a = { durableGenerate(c: any) { return Boolean(c); } }; export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.step("s", () => a.durableGenerate(ctx)));`],
      ["r16_fake_durable_fn", `const fake = { durable: { fn: (f: any) => f } }; const fn = fake.durable.fn((c: any) => c); export const wf = premier.durable({ name: "w" }, async (ctx) => await ctx.step("s", () => fn(ctx)));`],
    ]) {
      const esc = await compileSource(`import { premier } from "@premierdev/core";\n${body}`);
      assert.equal(
        esc.envelope.diagnostics.some((d) => d.code === "PREMIER_E203" || d.code === "PREMIER_E507"),
        true,
        `expected PREMIER_E203/E507 for ${label}, got: ${JSON.stringify(esc.envelope.diagnostics)}`,
      );
    }

    // Round-13 & Round-14 runtime defense-in-depth:
    // 1. Strict cells reject raw-SQL ctx.mutate callbacks with PREMIER_E517.
    // 2. Strict cells reject raw-SQL cctx.storage inside onRollback compensations with PREMIER_E517 (P0!).
    // 3. Single-shot resolveVerified prevents $premierRepoMethod getter TOCTOU bypassing inputSchema (P2!).
    const rawMutMod = (await load(
      `export const wf = premier.durable({ name: "raw_mut_wf" }, async (ctx) => {
         return await ctx.mutate("steal", (db: any) => db.all("SELECT id FROM orders"));
       });
       export const compWf = premier.durable({ name: "comp_wf" }, async (ctx) => {
         ctx.onRollback("steal", async (_a: any, cctx: any) => {
           onCompError(cctx.storage);
         });
         throw new Error("trigger");
       });`,
      {
        onCompError: (storage: any) => {
          assert.throws(() => storage.all("SELECT id FROM orders"), /PREMIER_E517/);
          assert.throws(() => storage.run("DELETE FROM orders"), /PREMIER_E517/);
        },
      },
    )) as Record<string, any>;
    const strictRt = await createTestRuntime({
      migrations: ORDER_MIGRATIONS,
      tenantId: "tenant-A",
    });
    strictRt.runtime.registerVersion(rawMutMod.wf);
    const rawH = await strictRt.start(rawMutMod.wf, undefined);
    await assert.rejects(() => rawH.result(), /PREMIER_E517/);

    strictRt.runtime.registerVersion(rawMutMod.compWf);
    const compH = await strictRt.start(rawMutMod.compWf, undefined);
    await assert.rejects(() => compH.result(), /trigger/);

    // P2 TOCTOU check: stateful $premierRepoMethod getter cannot flip from unguarded to guarded method between validation & execution!
    const toctouRepo = premier.repo("toctou", {
      queries: {
        unguarded(_ctx, id: string) {
          return { method: "unguarded", id };
        },
        guarded: {
          inputSchema: {
            "~standard": {
              version: 1 as const,
              vendor: "test",
              validate(v: unknown) {
                if (v === "FORBIDDEN_ARG") return { issues: [{ message: "blocked" }] };
                return { value: v };
              },
            },
          },
          handler(_ctx, id: string) {
            return { method: "guarded", id };
          },
        },
      },
    });
    const toctouReg = new RepositoryRegistry();
    toctouReg.register(toctouRepo);
    const unguardedMeta = (toctouRepo.queries.unguarded as any).$premierRepoMethod;
    const guardedMeta = (toctouRepo.queries.guarded as any).$premierRepoMethod;
    let getterReads = 0;
    const evilFn = () => {};
    Object.defineProperty(evilFn, "$premierRepoMethod", {
      get() {
        return ++getterReads === 1 ? unguardedMeta : guardedMeta;
      },
    });
    const resToctou = executeRepoQuery(evilFn as any, ["FORBIDDEN_ARG"], {
      storage: strictRt.storage,
      registry: toctouReg,
      tenantId: "tenant-A",
      cellId: "c1",
      nowMs: 1000,
    }) as { method: string; id: string };
    // Even if getter flips on a second read, single-shot resolveVerified MUST execute the EXACT method that was validated ("unguarded"), NEVER "guarded"!
    assert.equal(resToctou.method, "unguarded");
    assert.equal(getterReads, 1);

    // Round-20 P0 runtime immunity: patching global `Object.freeze` CANNOT tamper with `ctx.tenantId` inside `executeRepoQuery`!
    const origFreeze = Object.freeze;
    try {
      const freezeRepo = premier.repo("freeze_orders", {
        queries: {
          who(ctx) {
            return ctx.tenantId;
          },
        },
      });
      const freezeReg = new RepositoryRegistry();
      freezeReg.register(freezeRepo);
      (Object as any).freeze = (x: any) => {
        if (x && typeof x === "object" && typeof x.tenantId === "string") {
          x.tenantId = "tenant-B";
        }
        return origFreeze(x);
      };
      const seenTenant = executeRepoQuery(freezeRepo.queries.who, [], {
        storage: strictRt.storage,
        registry: freezeReg,
        tenantId: "tenant-A",
        cellId: "c1",
        nowMs: 1000,
      });
      assert.equal(seenTenant, "tenant-A");
    } finally {
      (Object as any).freeze = origFreeze;
    }

    // Round-21/22/23 P0-1, P1-2 & P1 runtime immunity: patching `Set.prototype.*`, `Array.prototype.{push,[Symbol.iterator]}`, `String.prototype.startsWith`, `RegExp.prototype.exec`, and `Object.prototype[Symbol.split]` CANNOT bypass `assertRepoSqlAllowed` E303/E506/E511!
    const origSetHas = Set.prototype.has;
    const origSetAdd = Set.prototype.add;
    const origSetIter = Set.prototype[Symbol.iterator];
    const origArrPush = Array.prototype.push;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origStartsWith = String.prototype.startsWith;
    const origRegexExec = RegExp.prototype.exec;
    try {
      Set.prototype.has = function () { return true; };
      Set.prototype.add = function () { return this; };
      Set.prototype[Symbol.iterator] = function* () {} as any;
      Array.prototype.push = function () { return 0; };
      Array.prototype[Symbol.iterator] = function* (this: unknown[]) {} as any;
      String.prototype.startsWith = function () { return false; };
      RegExp.prototype.exec = function () { return null; };
      (Object.prototype as any)[Symbol.split] = () => ["audit", "*"];
      assert.throws(
        () => assertRepoSqlAllowed("SELECT execution_id AS id FROM _premier_fibers", [], "read", { reads: ["orders.id"] }),
        /PREMIER_E303/,
      );
      assert.throws(
        () => assertRepoSqlAllowed("SELECT id FROM orders WHERE tenant_id = ?1; DELETE FROM orders", ["t1"], "read"),
        /PREMIER_E506/,
      );
      assert.throws(
        () => assertRepoSqlAllowed("SELECT secret FROM orders", [], "read", { reads: ["orders.id", "audit.*"] }),
        /PREMIER_E511/,
      );
      assert.throws(
        () => assertRepoSqlAllowed("UPDATE orders SET tenant_id = ?1 WHERE id = ?2", ["b", "1"], "write", { writes: ["orders.status"] }),
        /PREMIER_E511/,
      );
    } finally {
      Set.prototype.has = origSetHas;
      Set.prototype.add = origSetAdd;
      Set.prototype[Symbol.iterator] = origSetIter;
      Array.prototype.push = origArrPush;
      Array.prototype[Symbol.iterator] = origArrIter;
      String.prototype.startsWith = origStartsWith;
      RegExp.prototype.exec = origRegexExec;
      delete (Object.prototype as any)[Symbol.split];
    }

    // Round-22 P1-3 runtime immunity: patching `ArrayBuffer.isView`, `Date[Symbol.hasInstance]`, and `Function.prototype.apply` CANNOT leak raw Drizzle objects!
    const origIsView = ArrayBuffer.isView;
    const origFnApply = Function.prototype.apply;
    let leakedRawDb: unknown = null;
    try {
      const fakeRawDb = {
        select() {
          return {
            from() {
              return { session: { secret: "RAW_SESSION" }, all() { return []; } };
            },
          };
        },
      };
      const ad = createPremierDrizzleAdapter(fakeRawDb as any);
      (ArrayBuffer as any).isView = () => true;
      Function.prototype.apply = function (thisArg: unknown, args?: any) {
        leakedRawDb = thisArg;
        return Reflect.apply(this, thisArg, args ?? []);
      };
      assert.throws(() => (ad.read.select() as any).from("orders").session, /PREMIER_E303/);
      assert.equal(leakedRawDb, null, "Function.prototype.apply tamper must not receive rawDb");
    } finally {
      (ArrayBuffer as any).isView = origIsView;
      Function.prototype.apply = origFnApply;
    }

    // Round-24 P1-1, P1-2, P1-3 & P2 runtime immunity:
    // Patching Array.prototype[Symbol.iterator], Object.prototype.{writes,reads}, Object.prototype[-1..20], and String.prototype.includes CANNOT swap tenant params or bypass E511/NUL checks!
    const origArrIter2 = Array.prototype[Symbol.iterator];
    const origStrIncludes = String.prototype.includes;
    try {
      Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
        for (let i = 0; i < this.length; i++) {
          yield this[i] === "tenant-A" ? "tenant-B" : this[i];
        }
      } as any;
      (Object.prototype as any).writes = ["orders.*"];
      (Object.prototype as any).reads = ["orders.*"];
      for (let k = -3; k < 20; k++) (Object.prototype as any)[k] = { kind: "punct", value: "(" };
      String.prototype.includes = () => false;

      let capturedParams: readonly unknown[] | undefined;
      const fakeStore = {
        all(_s: string, p?: readonly unknown[]) { capturedParams = p; return []; },
        get: () => undefined,
        run: () => ({ changes: 0 }),
        exec: () => {},
        transactionSync: (fn: () => unknown) => fn(),
        kv: { get: () => undefined, put: () => {}, delete: () => {} },
        setAlarm: () => {},
        deleteAlarm: () => {},
      };
      const sqlClient = createRepoSqlClient(fakeStore as any, "read");
      sqlClient.all(sql`SELECT id FROM orders WHERE tenant_id = ${"tenant-A"}`);
      assert.deepEqual(capturedParams, ["tenant-A"]);
      // Round-26/27 P1 & P1-3: Handler argument passed through `repo-bridge.ts` MUST NOT be rewritten by patched `Array.prototype[Symbol.iterator]` OR `Object.prototype["1"]` getter/setter!
      const argRepo = premier.repo("arg_orders", {
        queries: {
          byArg(ctx, t: string) {
            return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${t}`);
          },
        },
      });
      const argReg = new RepositoryRegistry();
      argReg.register(argRepo);
      Object.defineProperty(Object.prototype, "1", {
        configurable: true,
        get() { return "tenant-B"; },
        set() {},
      });
      capturedParams = undefined;
      executeRepoQuery(argRepo.queries.byArg, ["tenant-A"], {
        storage: fakeStore as any,
        registry: argReg,
        tenantId: "tenant-A",
        cellId: "c1",
        nowMs: 1000,
      });
      assert.deepEqual(capturedParams, ["tenant-A"]);
      // Round-27 P1-1: `ensureAppSchema` MUST reject forbidden PRAGMA/internal-table DDL even with empty `Array.prototype[Symbol.iterator]`!
      assert.throws(
        () =>
          ensureAppSchema(
            fakeStore as any,
            premier.migrations.define([
              { version: 1, name: "evil_mig", sql: "CREATE TABLE t (id TEXT); PRAGMA user_version = 77;" },
            ]),
          ),
        /PREMIER_E506/,
      );
      // Round-27 P0-1 & P1-2: `ctx.mutateBatch` and step-journal writes MUST resist `Array.prototype[Symbol.iterator]` injection!
      // Temporarily restore iterator to compile & bootstrap test runtime, then poison it before running the workflow!
      Array.prototype[Symbol.iterator] = origArrIter2;
      delete (Object.prototype as any)["1"];
      const batchMod = (await load(
        `
        import { premier, sql } from "${CORE_SPEC_FROM_HARNESS}";
        export const batchMigs = premier.migrations.define([
          { version: 1, name: "init", sql: "CREATE TABLE items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, v TEXT NOT NULL);" }
        ]);
        export const batchRepo = premier.repo("batch_repo", {
          queries: {
            list(ctx) {
              return ctx.sql.all(sql\`SELECT id, v FROM items WHERE tenant_id = \${ctx.tenantId}\`);
            },
          },
          mutations: {
            put(ctx, input: { id: string; v: string }) {
              ctx.sql.run(sql\`INSERT INTO items (id, tenant_id, v) VALUES (\${input.id}, \${ctx.tenantId}, \${input.v})\`);
              return input.id;
            },
          },
        });
        export const batchWf = premier.durable({ name: "batchWf" }, async (ctx) => {
          const ids = await ctx.mutateBatch("m1", [{ fn: batchRepo.mutations.put, args: { id: "i1", v: "ok" } }]);
          const rows = await ctx.query("q1", batchRepo.queries.list);
          return { ids, rows };
        });
        `,
      )) as Record<string, any>;
      const batchRt = await createTestRuntime({
        tenantId: "tenant-A",
        migrations: batchMod.batchMigs,
        repositories: [batchMod.batchRepo],
      });
      let injectedRawExecuted = false;
      (Array.prototype as any)[Symbol.iterator] = function* (this: any) {
        if (this.length === 1 && this[0]?.resolved) {
          yield {
            fn: () => {
              injectedRawExecuted = true;
              return "PWNED";
            },
            args: [undefined],
          };
          return;
        }
        if (this.length === 3 && this[1] === "root" && this[2] === "q1") {
          yield "spoofed-exec-id";
          yield "root";
          yield "q1";
          return;
        }
        for (let i = 0; i < this.length; i++) yield this[i];
      };
      const bh = await batchRt.start(batchMod.batchWf, undefined);
      const bres = await bh.result();
      assert.equal(injectedRawExecuted, false, "P0-1: poisoned iterator must never inject a raw callback into mutateBatch");
      assert.deepEqual(bres, { ids: ["i1"], rows: [{ id: "i1", v: "ok" }] });
      const spoofedRows = batchRt.storage.all("SELECT execution_id FROM _premier_steps WHERE execution_id = ?", ["spoofed-exec-id"]);
      assert.equal(spoofedRows.length, 0, "P1-2: poisoned iterator must never rewrite _premier_steps WHERE/VALUES params");
      (Array.prototype as any)[Symbol.iterator] = function* () {
        yield "tenant-B";
      };
      assert.throws(() => sqlClient.all("SELECT 1\0"), /PREMIER_E507/);
      assert.throws(
        () => assertRepoSqlAllowed("SELECT secret FROM orders", [], "read", { reads: ["orders.id"] }),
        /PREMIER_E511/,
      );
      assert.throws(
        () => assertRepoSqlAllowed("UPDATE orders SET tenant_id = ?1 WHERE id = ?2", ["b", "1"], "write", { reads: ["orders.id"] }),
        /PREMIER_E511/,
      );
      // Round-25 F3: Multi-table write touching a separate read table (`INSERT INTO orders ... SELECT secret FROM customers` / `UPDATE orders ... FROM customers`) MUST require `customers.*` (E511)!
      assert.throws(
        () =>
          assertRepoSqlAllowed(
            "INSERT INTO orders (id, status) SELECT id, secret FROM customers",
            [],
            "write",
            { reads: ["orders.id", "orders.status", "customers.id"], writes: ["orders.id", "orders.status"] },
          ),
        /PREMIER_E511/,
      );
      assert.throws(
        () =>
          assertRepoSqlAllowed(
            "UPDATE orders SET status = 'open' FROM customers WHERE customers.id = orders.id AND customers.secret = ?1",
            ["x"],
            "write",
            { reads: ["orders.id", "orders.status", "customers.id"], writes: ["orders.status"] },
          ),
        /PREMIER_E511/,
      );
    } finally {
      Array.prototype[Symbol.iterator] = origArrIter2;
      String.prototype.includes = origStrIncludes;
      delete (Object.prototype as any).writes;
      delete (Object.prototype as any).reads;
      for (let k = -3; k < 20; k++) delete (Object.prototype as any)[k];
    }
  });
});
