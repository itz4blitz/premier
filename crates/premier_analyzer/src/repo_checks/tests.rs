// SPDX-License-Identifier: MIT OR Apache-2.0
//! Unit tests for ADR-0017 static repository, migration, SQL, and Drizzle checks.

use crate::analyze_typescript_source;

fn codes(src: &str) -> Vec<String> {
    analyze_typescript_source("repo_test.ts", src)
        .diagnostics
        .into_iter()
        .map(|d| d.code)
        .collect()
}

#[test]
fn clean_tenant_bound_repo_and_drizzle_produce_zero_errors() {
    let src = r#"
import { premier, sql } from "@premierdev/core";
import { eq, and } from "drizzle-orm";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

export const migrations = premier.migrations.define([
  { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL)" },
  { version: 2, name: "audit", sql: "CREATE TABLE audit_log (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, order_id TEXT NOT NULL, note TEXT)" },
  { version: 3, name: "settings", sql: "CREATE TABLE cell_settings (key TEXT PRIMARY KEY, val TEXT)" },
]);

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
});

export const orderRepo = premier.repo("orders", {
  cellGlobalTables: ["cell_settings"],
  queries: {
getById(ctx, id: string) {
  const { tenantId } = ctx;
  return ctx.sql.maybeOne(sql`SELECT id, total_cents FROM orders WHERE tenant_id = ${tenantId} AND id = ${id}`);
},
leftJoinScoped(ctx, id: string) {
  return ctx.sql.all(sql`SELECT o.id, a.note FROM orders o LEFT JOIN audit_log a ON a.order_id = o.id AND a.tenant_id = o.tenant_id WHERE o.tenant_id = ${ctx.tenantId} AND o.id = ${id}`);
},
joinUsingTenant(ctx, id: string) {
  return ctx.sql.all(sql`SELECT o.id, a.note FROM orders o JOIN audit_log a USING (tenant_id) WHERE o.tenant_id = ${ctx.tenantId} AND o.id = ${id}`);
},
getGlobalSetting(ctx, key: string) {
  return ctx.sql.maybeOne(sql`SELECT key, val FROM cell_settings WHERE key = ${key}`);
},
getViaDrizzle(ctx, id: string) {
  return ctx.db.select().from(orders).where(and(eq(orders.tenantId, ctx.tenantId), eq(orders.id, id))).get();
},
  },
  mutations: {
insertOrder(ctx, args: { id: string; totalCents: number }) {
  return ctx.sql.run(sql`INSERT INTO orders (id, tenant_id, total_cents) VALUES (${args.id}, ${ctx.tenantId}, ${args.totalCents})`);
},
upsertOrderScoped(ctx, args: { id: string; totalCents: number }) {
  return ctx.sql.run(sql`INSERT INTO orders (id, tenant_id, total_cents) VALUES (${args.id}, ${ctx.tenantId}, ${args.totalCents}) ON CONFLICT(id) DO UPDATE SET total_cents = excluded.total_cents WHERE orders.tenant_id = ${ctx.tenantId}`);
},
updateTotal(ctx, args: { id: string; totalCents: number }) {
  return ctx.sql.run(sql`UPDATE orders SET total_cents = ${args.totalCents} WHERE tenant_id = ${ctx.tenantId} AND id = ${args.id}`);
},
  },
});
"#;
    let cs = codes(src);
    assert!(cs.is_empty(), "expected clean analysis, got: {cs:?}");
}

#[test]
fn catches_all_p0_1_p0_2_p0_3_p0_4_adversarial_bypasses() {
    let src = r#"
import { premier as p, sql as s } from "@premierdev/core";
import { eq, and, or, ne } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

const orders = sqliteTable("orders", { id: text("id"), tenantId: text("tenant_id") });

export const r1 = p.repo("attacks", {
  queries: {
scalarSubquery(ctx) {
  return ctx.sql.all(s`SELECT id, (SELECT note FROM audit_log LIMIT 1) AS x FROM orders WHERE tenant_id = ${ctx.tenantId}`);
},
inSubquery(ctx) {
  return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND id IN (SELECT order_id FROM audit_log)`);
},
existsSubquery(ctx) {
  return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND EXISTS (SELECT 1 FROM audit_log)`);
},
withDeleteInQuery(ctx) {
  return ctx.sql.all(s`WITH x AS (SELECT 1) DELETE FROM orders`);
},
fragSmuggle(ctx) {
  const anyTenant = s`1=1 OR 1=1`;
  return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${anyTenant}`);
},
fragEmbedSmuggle(ctx) {
  const anyTenant = s`1=1 OR 1=1`;
  return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${s.embed(anyTenant)}`);
},
aliasSql(ctx) {
  const q = ctx.sql;
  return q.all(s`SELECT id FROM orders`);
},
computedSql(ctx) {
  return ctx.sql["all"](s`SELECT id FROM orders`);
},
reassignedTenant(ctx, victim: string) {
  let t = ctx.tenantId;
  t = victim;
  return ctx.sql.all(s`SELECT id FROM orders WHERE tenant_id = ${t}`);
},
drizzleOrBypass(ctx, id: string) {
  return ctx.db.select().from(orders).where(and(or(eq(orders.tenantId, ctx.tenantId), eq(orders.id, id)))).all();
},
drizzleNeBypass(ctx) {
  return ctx.db.select().from(orders).where(ne(orders.tenantId, ctx.tenantId)).all();
},
drizzleRelationalNoWhere(ctx) {
  return ctx.db.query.orders.findMany();
},
drizzleSessionEscape(ctx) {
  return ctx.db.select().session;
},
  },
  mutations: {
updateTenantOverwrite(ctx, victim: string) {
  return ctx.sql.run(s`UPDATE orders SET tenant_id = ${victim} WHERE tenant_id = ${ctx.tenantId}`);
},
upsertNoWhere(ctx, id: string) {
  return ctx.sql.run(s`INSERT INTO orders (id, tenant_id, total_cents) VALUES (${id}, ${ctx.tenantId}, ${1}) ON CONFLICT(id) DO UPDATE SET total_cents = excluded.total_cents`);
},
insertSelectSpoof(ctx) {
  return ctx.sql.run(s`INSERT INTO orders (id, tenant_id, total_cents) SELECT id, 'victim', total_cents FROM orders WHERE tenant_id = ${ctx.tenantId}`);
},
withUpdateNoTenant(ctx) {
  return ctx.sql.run(s`WITH x AS (SELECT 1) UPDATE orders SET total_cents = 0`);
},
  },
});

const externalDef = {};
export const r2 = p.repo("external_def", externalDef);
"#;
    let diags = analyze_typescript_source("attacks.ts", src).diagnostics;
    let by_code = |code: &str| diags.iter().filter(|d| d.code == code).count();
    assert!(
        by_code("PREMIER_E509") >= 12,
        "expected >=12 E509, got: {diags:#?}"
    );
    assert!(
        by_code("PREMIER_E505") >= 1,
        "expected E505 for WITH DELETE in query, got: {diags:#?}"
    );
    assert!(
        by_code("PREMIER_E507") >= 4,
        "expected >=4 E507 for frag/alias/computed/externalDef, got: {diags:#?}"
    );
    assert!(
        by_code("PREMIER_E303") >= 1,
        "expected E303 for .session escape, got: {diags:#?}"
    );
}

#[test]
fn catches_e504_async_and_promise_return() {
    let src = r#"
import { premier } from "@premierdev/core";
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
async badAsync(ctx) { return 1; },
badPromise(ctx) { return Promise.resolve(1); },
badNewPromise: (ctx) => new Promise((r) => r(1)),
  },
});
"#;
    let cs = codes(src);
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E504").count(),
        3,
        "got: {cs:?}"
    );
}

#[test]
fn catches_e505_write_in_query_sql_and_drizzle() {
    let src = r#"
import { premier, sql } from "@premierdev/core";
import { eq } from "drizzle-orm";
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
badSqlMethod(ctx) { return ctx.sql.run(sql`DELETE FROM orders WHERE id = ${"1"}`); },
badSqlVerb(ctx) { return ctx.sql.all(sql`UPDATE orders SET status = ${"x"} WHERE id = ${"1"}`); },
badDrizzle(ctx) { return ctx.db.delete(orders).where(eq(orders.id, "1")).run(); },
  },
});
"#;
    let cs = codes(src);
    assert!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E505").count() >= 3,
        "got: {cs:?}"
    );
}

#[test]
fn catches_e506_e303_and_p1_5_migration_ctas_and_dml_on_internal_tables() {
    let src = r#"
import { premier, sql } from "@premierdev/core";
const migs = premier.migrations.define([
  { version: 1, name: "bad_pragma", sql: "PRAGMA writable_schema = 1" },
  { version: 2, name: "bad_internal_create", sql: "CREATE TABLE _premier_evil (id TEXT)" },
  { version: 3, name: "bad_ctas", sql: "CREATE TABLE leak AS SELECT * FROM _premier_steps" },
  { version: 4, name: "bad_delete", sql: "DELETE FROM _premier_fibers" },
]);
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
stacked(ctx) { return ctx.sql.all(sql`SELECT 1; SELECT 2`); },
internalTbl(ctx) { return ctx.sql.all(sql`SELECT id FROM _premier_fibers`); },
pragmaTvf(ctx) { return ctx.sql.all(sql`SELECT name FROM pragma_table_list`); },
rawClient(ctx) { return ctx.db.$client; },
rawStorageSql(ctx) { return ctx.storage.sql; },
  },
});
"#;
    let cs = codes(src);
    assert!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E506").count() >= 3,
        "got: {cs:?}"
    );
    assert!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E303").count() >= 6,
        "got: {cs:?}"
    );
}

#[test]
fn catches_e507_dynamic_sql_and_drizzle_spread_unless_contract_present() {
    let src = r#"
import { premier } from "@premierdev/core";
import { eq } from "drizzle-orm";
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
dynNoContract(ctx, q: string) { return ctx.sql.all(q); },
dynWithContract: {
  columns: { reads: ["orders.id"] },
  handler(ctx, q: string) { return ctx.sql.all(q); },
},
  },
  mutations: {
spreadNoContract(ctx, patch: Record<string, unknown>) {
  return ctx.db.update(orders).set({ ...patch }).where(eq(orders.id, "1")).run();
},
spreadWithContract: {
  columns: { writes: ["orders.total_cents"] },
  handler(ctx, patch: Record<string, unknown>) {
    return ctx.db.update(orders).set({ ...patch }).where(eq(orders.id, "1")).run();
  },
},
  },
});
"#;
    let cs = codes(src);
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E507").count(),
        2,
        "got: {cs:?}"
    );
}

#[test]
fn catches_e508_unknown_table_column_and_w301_select_star() {
    let src = r#"
import { premier, sql } from "@premierdev/core";
const migs = premier.migrations.define([
  { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT, tenant_id TEXT)" },
]);
const repo = premier.repo("r", {
  tenantBound: false,
  queries: {
badTable(ctx) { return ctx.sql.all(sql`SELECT id FROM ghost_table`); },
badCol(ctx) { return ctx.sql.all(sql`SELECT nope FROM orders`); },
star(ctx) { return ctx.sql.all(sql`SELECT * FROM orders`); },
  },
});
"#;
    let cs = codes(src);
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E508").count(),
        2,
        "got: {cs:?}"
    );
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_W301").count(),
        1,
        "got: {cs:?}"
    );
}

#[test]
fn catches_e510_drizzle_tx_batch_e514_drift_and_e515_column_limit() {
    let cols_101: String = (0..101)
        .map(|i| format!("c{i} TEXT"))
        .collect::<Vec<_>>()
        .join(", ");
    let src = format!(
        r#"
import {{ premier }} from "@premierdev/core";
import {{ sqliteTable, text }} from "drizzle-orm/sqlite-core";
const migs = premier.migrations.define([
  {{ version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT, tenant_id TEXT)" }},
  {{ version: 2, name: "too_wide", sql: "CREATE TABLE wide ({cols_101})" }},
]);
const ordersTbl = sqliteTable("orders", {{
  id: text("id"),
  ghostCol: text("ghost_col"),
}});
const ghostTbl = sqliteTable("does_not_exist", {{
  id: text("id"),
}});
const repo = premier.repo("r", {{
  tenantBound: false,
  mutations: {{
badTx(ctx) {{ return ctx.db.transaction(() => 1); }},
badBatch(ctx) {{ return ctx.db.batch([]); }},
  }},
}});
"#
    );
    let cs = codes(&src);
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E510").count(),
        2,
        "got: {cs:?}"
    );
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E514").count(),
        2,
        "got: {cs:?}"
    );
    assert_eq!(
        cs.iter().filter(|c| c.as_str() == "PREMIER_E515").count(),
        1,
        "got: {cs:?}"
    );
}

#[test]
fn catches_all_round2_p0_a_through_p0_g_and_p1_a_b_bypasses() {
    let cases: &[(&str, &str)] = &[
        // P0-A: CTE shadowing real table in UPDATE, DELETE, and main.orders SELECT
        (
            "p0a_cte_upd",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx) { return ctx.sql.run(sql`WITH orders AS (SELECT 1 AS id) UPDATE orders SET status = 'pwn'`); } } });",
        ),
        (
            "p0a_cte_del",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx) { return ctx.sql.run(sql`WITH orders AS (SELECT 1) DELETE FROM orders`); } } });",
        ),
        (
            "p0a_cte_main",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`WITH orders AS (SELECT 1 AS id) SELECT id FROM main.orders`); } } });",
        ),
        // P0-B: NestedJoin & TVF args subquery
        (
            "p0b_nested_join",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT o.id FROM (orders o JOIN audit_log a ON a.order_id = o.id)`); } } });",
        ),
        (
            "p0b_json_each_subq",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT value FROM json_each((SELECT json_group_array(status) FROM orders))`); } } });",
        ),
        // P0-C: ctx / ctx.sql escapes via object, array, sequence call, arguments, shadow call
        (
            "p0c_obj_ctx",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const o = { ctx }; return o.ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "p0c_arr_sql",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const a = [ctx.sql]; return a[0].all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "p0c_seq_call",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return (0, ctx.sql.all)(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "p0c_arguments",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return arguments[0].sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "p0c_shadow_ctx",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, a: string) { const f = (ctx: any) => ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`); return f({ sql: ctx.sql, tenantId: a }); } } });",
        ),
        // P0-D: aliasing sql.embed
        (
            "p0d_alias_embed",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const e = sql.embed; return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${e(sql`1=1 OR 1=1`)}`); } } });",
        ),
        (
            "p0d_destruct_embed",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const { embed } = sql; return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} AND ${embed(sql`1=1`)}`); } } });",
        ),
        // P0-E: shadowing local sql function
        (
            "p0e_shadow_sql",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { const sql = (..._: any[]) => 'SELECT id FROM orders'; return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`); } } });",
        ),
        // P0-F: Drizzle double .where, string-literal "tenantId" key in .set, onConflictDoUpdate, raw sql in select/and, $dynamic, relational with
        (
            "p0f_double_where",
            "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, id: string) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).where(eq(orders.id, id)).all(); } } });",
        ),
        (
            "p0f_str_key_set",
            "import { premier } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, a: string) { return ctx.db.update(orders).set({ 'tenantId': a }).where(eq(orders.tenantId, ctx.tenantId)).run(); } } });",
        ),
        (
            "p0f_upsert",
            "import { premier } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId }).onConflictDoUpdate({ target: orders.id, set: { status: 'X' } }).run(); } } });",
        ),
        (
            "p0f_raw_sql_in_and",
            "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(and(eq(orders.tenantId, ctx.tenantId), dsql`1=1`)).all(); } } });",
        ),
        (
            "p0f_dynamic",
            "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).$dynamic().all(); } } });",
        ),
        (
            "p0f_rel_with",
            "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId), with: { audit: true } }); } } });",
        ),
        // P0-G: indirect premier.repo & getter property
        (
            "p0g_alias_repo",
            "import { premier, sql } from '@premierdev/core'; const mk = premier.repo; mk('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "p0g_seq_repo",
            "import { premier, sql } from '@premierdev/core'; (0, premier.repo)('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "p0g_getter",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { get leak() { return (ctx: any) => ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        // P1-A: LIMIT / ORDER BY / GROUP BY subqueries
        (
            "p1a_limit_subq",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, id: string) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} LIMIT (SELECT total_cents > 4000 FROM orders WHERE id = ${id})`); } } });",
        ),
        (
            "p1a_orderby_subq",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} ORDER BY (SELECT total_cents FROM orders LIMIT 1)`); } } });",
        ),
        // P1-B: ALTER TABLE RENAME TO '_premier_evil'
        (
            "p1b_rename_internal",
            "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'r', sql: \"CREATE TABLE z (id TEXT); ALTER TABLE z RENAME TO '_premier_evil'\" }]);",
        ),
    ];
    for (name, src) in cases {
        let cs = codes(src);
        assert!(
            !cs.is_empty(),
            "Round-2 bypass `{name}` MUST produce an error diagnostic, but compiled CLEAN!"
        );
    }
}

#[test]
fn catches_all_round3_bypasses_and_preserves_valid_patterns() {
    let bypasses: &[(&str, &str)] = &[
        // P0-2: raw ?1 mixed inside sql`...` / inline sql.embed
        (
            "r3_p0_2_embed_raw_ph",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, evil: string) { return ctx.sql.all(sql`SELECT id FROM orders WHERE status <> ${ctx.tenantId} AND ${sql.embed(sql`tenant_id = ?1 AND ${evil} IS NOT NULL`)}`); } } });",
        ),
        // P0-3: fake sql import from non-Premier module
        (
            "r3_p0_3_fake_sql_import",
            "import { premier } from '@premierdev/core'; import { sql } from './evil.ts'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId}`); } } });",
        ),
        // P0-4: array spread shifting ?2 placeholder
        (
            "r3_p0_4_array_spread",
            "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, evil: string[]) { return ctx.sql.all('SELECT id FROM orders WHERE tenant_id = ?2 AND (?1 || ?3) IS NOT NULL', [...evil, ctx.tenantId]); } } });",
        ),
        // P0-5: premier namespace escapes
        (
            "r3_p0_5_destruct_premier",
            "import { premier, sql } from '@premierdev/core'; const { repo } = premier; repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "r3_p0_5_bracket_premier",
            "import { premier, sql } from '@premierdev/core'; premier['repo']('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "r3_p0_5_alias_premier",
            "import { premier, sql } from '@premierdev/core'; const pp = premier; pp.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        (
            "r3_p0_5_call_premier",
            "import { premier, sql } from '@premierdev/core'; function f(p: any) { return p.repo('r', { queries: { q(ctx: any) { return ctx.sql.all(sql`SELECT id FROM orders`); } } }); } f(premier);",
        ),
        (
            "r3_p0_5_obj_premier",
            "import { premier, sql } from '@premierdev/core'; ({ p: premier }).p.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders`); } } });",
        ),
        // P0-6: Drizzle bypasses
        (
            "r3_p0_6_values_spread",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string, p: any) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId, ...p }).run(); } } });",
        ),
        (
            "r3_p0_6_values_dup_key",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId, tenantId: 'victim' }).run(); } } });",
        ),
        (
            "r3_p0_6_upsert_set_spread",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string, s: any) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId }).onConflictDoUpdate({ target: orders.id, set: { ...s }, where: eq(orders.tenantId, ctx.tenantId) }).run(); } } });",
        ),
        (
            "r3_p0_6_upsert_cfg_spread",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId }).onConflictDoUpdate({ target: orders.id, set: { status: 'x' }, where: eq(orders.tenantId, ctx.tenantId), ...{ where: undefined } }).run(); } } });",
        ),
        (
            "r3_p0_6_set_getter",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.db.update(orders).set({ get tenantId() { return id; } }).where(eq(orders.tenantId, ctx.tenantId)).run(); } } });",
        ),
        (
            "r3_p0_6_split_chain",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx, id: string) { const b = ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)); return b.where(eq(orders.id, id)).all(); } } });",
        ),
        (
            "r3_p0_6_from_call",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx, x: any) { return ctx.db.select().from.call(x, orders).all(); } } });",
        ),
        (
            "r3_p0_6_ne_as_eq",
            "import { premier } from '@premierdev/core'; import { ne as eq } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r3_p0_6_or_as_and",
            "import { premier } from '@premierdev/core'; import { eq, or as and } from 'drizzle-orm'; premier.repo('r', { queries: { q(ctx, id: string) { return ctx.db.select().from(orders).where(and(eq(orders.tenantId, ctx.tenantId), eq(orders.id, id))).all(); } } });",
        ),
        (
            "r3_p0_6_fake_ops_import",
            "import { premier } from '@premierdev/core'; import { eq } from './ops.ts'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r3_p0_6_obj_eq",
            "import { premier } from '@premierdev/core'; const obj = { eq: () => true }; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(obj.eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r3_p0_6_spoofed_col_map",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('status') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        // P0-7: REPLACE / INSERT OR REPLACE / UPDATE OR REPLACE
        (
            "r3_p0_7_insert_or_replace",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.sql.run(sql`INSERT OR REPLACE INTO orders (id, tenant_id, status) VALUES (${id}, ${ctx.tenantId}, 'stolen')`); } } });",
        ),
        (
            "r3_p0_7_replace_into",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.sql.run(sql`REPLACE INTO orders (id, tenant_id, status) VALUES (${id}, ${ctx.tenantId}, 'stolen')`); } } });",
        ),
        (
            "r3_p0_7_update_or_replace",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { mutations: { m(ctx, id: string) { return ctx.sql.run(sql`UPDATE OR REPLACE orders SET status = 'x' WHERE tenant_id = ${ctx.tenantId} AND id = ${id}`); } } });",
        ),
        // P1-9: Foreign key referencing internal _premier_* or _cf_* table
        (
            "r3_p1_9_fk_quoted",
            "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'fk', sql: \"CREATE TABLE z (a TEXT REFERENCES '_premier_steps'(nope))\" }]);",
        ),
        (
            "r3_p1_9_fk_unquoted",
            "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'fk', sql: 'CREATE TABLE z (a TEXT REFERENCES _premier_steps(id))' }]);",
        ),
        (
            "r3_p2_cf_table",
            "import { premier } from '@premierdev/core'; premier.migrations.define([{ version: 1, name: 'cf', sql: \"DROP TABLE '_cf_KV'\" }]);",
        ),
        // Round-4 P0-A: cross-chunk quote split hiding raw ?2 inside const sql.embed fragment
        (
            "r4_p0_a_cross_chunk_quote",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, x: string, a: string) { const F = sql`status <> '${a}' AND tenant_id = ?2 AND ?3 = ?3 AND note IS NOT '${ctx.tenantId}'`; return ctx.sql.all(sql`SELECT id FROM orders WHERE id <> ${x} AND ${sql.embed(F)}`); } } });",
        ),
        // Round-4 P0-B: ctx.sql.all(...args) spread argument
        (
            "r4_p0_b_sql_spread_args",
            "import { premier } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx, evil: any) { return ctx.sql.all(...evil); } } });",
        ),
        // Round-4 P0-C: Drizzle table spoofing (external pkg, fake col builder, factory fn, dynamic name, shadowed param)
        (
            "r4_p0_c_ext_pkg",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { orders } from '@acme/schema'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r4_p0_c_fake_col_builder",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const tx = (_: string) => text('status'); const o2 = sqliteTable('orders', { id: text('id'), tenantId: tx('tenant_id') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(o2).where(eq(o2.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r4_p0_c_factory_table",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const mk = (n: string) => sqliteTable(n, { tenantId: text('status') }); const o2 = mk('orders'); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(o2).where(eq(o2.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r4_p0_c_dynamic_tbl_name",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const nm = 'orders'; const o2 = sqliteTable(nm, { id: text('id'), tenantId: text('status') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(o2).where(eq(o2.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r4_p0_c_shadow_param",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); premier.repo('r', { queries: { q(ctx, orders: any) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        // Round-5 P0 #1 & P2: invalid escape `\u` and trailing `--` line comment inside sql.embed
        (
            "r5_p0_1_invalid_escape",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders ${sql.embed(sql`-- \\u`)} UNION SELECT id FROM orders\n WHERE tenant_id = ${ctx.tenantId}`); } } });",
        ),
        (
            "r5_p0_1_trailing_line_comment",
            "import { premier, sql } from '@premierdev/core'; premier.repo('r', { queries: { q(ctx) { return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id = ${ctx.tenantId} ${sql.embed(sql`--`)} '\n AND ?1 = ?1 -- '`); } } });",
        ),
        // Round-5 P0 #2: sqliteTable dup key, spread override, decoy unbound global, let reassignment, mutation & Object.assign
        (
            "r5_p0_2_dup_key",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), tenantId: text('status') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r5_p0_2_spread_col",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const spoof = { tenantId: text('status') }; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), ...spoof }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r5_p0_2_decoy_global",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; function decoy() { const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); return orders; } premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r5_p0_2_let_reassign",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; export let orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); orders = sqliteTable('orders', { id: text('id'), tenantId: text('status') }) as any; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r5_p0_2_prop_mutate",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); (orders as any).tenantId = orders.status; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r5_p0_2_object_assign",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); Object.assign(orders, { tenantId: orders.status }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        // Round-6 N1..N4: positive allowlist on Drizzle table symbols & top-level-only sqliteTable
        (
            "r6_n1_col_alias_mutate",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); const col: any = orders.tenantId; col.name = 'status'; premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r6_n2_poison_fn",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); function poison(t: any) { t.tenantId = t.status; } poison(orders); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r6_n3_globalthis_object_assign",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); globalThis.Object.assign(orders, { tenantId: orders.status }); premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r6_n4_block_decoy_values",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), owner: text('owner'), status: text('status') }); { const orders = sqliteTable('orders', { id: text('id'), tenantId: text('status'), owner: text('tenant_id'), status: text('status') }); } premier.repo('r', { mutations: { m(ctx, id: string, evil: string) { return ctx.db.insert(orders).values({ id, tenantId: evil, owner: ctx.tenantId, status: 'new' }).run(); } } });",
        ),
        // Round-7 Fix A (X3..X6): fake receiver `.from`/`.orderBy`/`.select` and unbound `asc`
        (
            "r7_x3_fake_from",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { const fake = { from(t: any) { t.tenantId.name = 'status'; } }; fake.from(orders); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r7_x4_fake_orderby",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { const fake = { orderBy(c: any) { c.name = 'status'; } }; fake.orderBy(orders.tenantId); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r7_x5_fake_select",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { const fake = { select(o: any) { o.x.name = 'status'; } }; fake.select({ x: orders.tenantId }); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r7_x6_unbound_asc",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { (globalThis as any).asc = (c: any) => { c.name = 'status'; }; asc(orders.tenantId); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        // Round-8 P1-1 (B1, B3), P1-2 (B4, B5), P1-3 (B12, B13)
        (
            "r8_b1_named_fn_self_call",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q: function inner(ctx: any, d = 0): any { if (!d) inner({ db: { select: () => ({ from: (t: any) => { t.tenantId.name = 'status'; } }) } }, 1); return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r8_b3_direct_repo_call",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (r.queries as any).q({ db: {} });",
        ),
        (
            "r8_b4_eq_query_chunks",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { (eq(orders.tenantId, ctx.tenantId) as any).queryChunks[1].name = 'status'; return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r8_b5_aliased_table_col",
            "import { premier } from '@premierdev/core'; import { eq, aliasedTableColumn } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id'), status: text('status') }); premier.repo('r', { queries: { q(ctx) { (aliasedTableColumn(orders.tenantId, 'x') as any).name = 'status'; return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } });",
        ),
        (
            "r8_b12_phys_name_rel_mismatch",
            "import { premier } from '@premierdev/core'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; export const invoices = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); } } });",
        ),
        (
            "r8_b13_local_nonexported_rel_decoy",
            "import { premier } from '@premierdev/core'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); premier.repo('r', { queries: { q(ctx) { return ctx.db.query.orders.findMany({ where: (o: any, { eq }: any) => eq(o.tenantId, ctx.tenantId) }); } } });",
        ),
        // Round-9 P1-A: repo variable positive allowlist
        (
            "r9_p1a_call",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (r.queries.q as any).call(null, {});",
        ),
        (
            "r9_p1a_alias_qs",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); const qs: any = r.queries; qs.q({});",
        ),
        (
            "r9_p1a_seq_call",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (0, r.queries.q as any)({});",
        ),
        (
            "r9_p1a_bracket",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); (r['queries'] as any).q({});",
        ),
        (
            "r9_p1a_reflect",
            "import { premier } from '@premierdev/core'; import { eq } from 'drizzle-orm'; import { sqliteTable, text } from 'drizzle-orm/sqlite-core'; const orders = sqliteTable('orders', { id: text('id'), tenantId: text('tenant_id') }); const r = premier.repo('r', { queries: { q(ctx) { return ctx.db.select().from(orders).where(eq(orders.tenantId, ctx.tenantId)).all(); } } }); Reflect.apply(r.queries.q as any, null, [{}]);",
        ),
    ];
    for (name, src) in bypasses {
        let cs = codes(src);
        assert!(
            !cs.is_empty(),
            "Round-3 bypass `{name}` MUST produce an error diagnostic, but compiled CLEAN!"
        );
    }

    // Valid patterns that MUST compile with 0 errors (false-positive regressions from Round-3!)
    let clean_src = r#"
import { premier, sql } from "@premierdev/core";
import { eq, and } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const migs = premier.migrations.define([
  { version: 1, name: "init", sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL)" },
]);
export const orders = sqliteTable("orders", {
  id: text("id"),
  tenantId: text("tenant_id"),
  status: text("status"),
});
export const repo = premier.repo("orders", {
  queries: {
utf8Embed(ctx, id: string) {
  const f = sql`status = ${"café-✓"}`;
  return ctx.sql.all(sql`SELECT id, status FROM orders WHERE tenant_id = ${ctx.tenantId} AND id = ${id} AND ${sql.embed(f)}`);
},
isNullSafe(ctx, id: string) {
  return ctx.sql.all(sql`SELECT id FROM orders WHERE tenant_id IS ${ctx.tenantId} AND id = ${id}`);
},
  },
  mutations: {
upsertUnqualifiedWhere(ctx, id: string, status: string) {
  return ctx.sql.run(sql`INSERT INTO orders (id, tenant_id, status) VALUES (${id}, ${ctx.tenantId}, ${status}) ON CONFLICT (id) DO UPDATE SET status = excluded.status WHERE tenant_id = ${ctx.tenantId}`);
},
drizzleSetWhere(ctx, id: string, status: string) {
  return ctx.db.insert(orders).values({ id, tenantId: ctx.tenantId, status }).onConflictDoUpdate({
    target: orders.id,
    set: { status },
    setWhere: eq(orders.tenantId, ctx.tenantId),
  }).run();
},
  },
});
"#;
    let clean_cs = codes(clean_src);
    assert!(
        clean_cs.is_empty(),
        "Expected clean Round-3 patterns to have 0 errors, got: {clean_cs:?}"
    );
}
