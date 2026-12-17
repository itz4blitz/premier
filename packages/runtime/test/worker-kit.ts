// SPDX-License-Identifier: MIT OR Apache-2.0
// Shared by the worker conformance suite and the multi-process kill test.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CellStore } from "../src/cell-store.ts";
import { postgresStore, type PostgresPool } from "../src/postgres.ts";
import { sqliteStore } from "../src/sqlite.ts";

export const postgresUrl = process.env.PREMIER_TEST_POSTGRES_URL;
/** `pg` is a root workspace test devDependency (in private package.json), so published packages never depend on a driver. */
function loadPg(): { Pool: new (config: { connectionString?: string; max: number; options?: string }) => PostgresPool & { end(): Promise<void> } } {
  try {
    return createRequire(new URL("../../../package.json", import.meta.url))("pg");
  } catch {
    return createRequire(import.meta.url)("pg");
  }
}
export const openPool = (max = 10, options?: string): PostgresPool & { end(): Promise<void> } =>
  new (loadPg().Pool)({ connectionString: postgresUrl, max, options });

/** A fake payment provider for the kill test. It keeps its first answer for a key, and counts repeats. */
export function openProvider(target: string): { call(run: string, step: string, key: string): Promise<string>; all(): Promise<{ run: string; step: string; answer: string; calls: number }[]>; create(): Promise<void>; close(): Promise<void> } {
  const columns = "(key text PRIMARY KEY, run text NOT NULL, step text NOT NULL, answer text NOT NULL, calls int NOT NULL DEFAULT 1)";
  const insert = (table: string, p: (n: number) => string) => `INSERT INTO ${table} AS e (key, run, step, answer) VALUES (${[1, 2, 3, 4].map(p)})
    ON CONFLICT (key) DO UPDATE SET calls = e.calls + 1 RETURNING answer`;
  let query: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>, close: () => Promise<void>, table: string, sql: string;
  if (target.endsWith(".sqlite")) {
    const db = new DatabaseSync(target);
    db.exec("PRAGMA busy_timeout = 10000");
    query = async (text, values = []) => db.prepare(text).all(...values as SQLInputValue[]);
    close = async () => db.close();
    sql = insert(table = "effects", () => "?");
  } else {
    const pool = openPool(4);
    query = async (text, values) => (await pool.query(text, values)).rows;
    close = () => pool.end();
    sql = insert(table = `"${target}".effects`, n => "$" + n);
  }
  return {
    call: async (run, step, key) => (await query(sql, [key, run, step, Math.random().toString(36)]))[0].answer as string,
    all: async () => await query(`SELECT * FROM ${table}`) as never,
    create: async () => { await query(`CREATE TABLE ${table} ${columns}`); },
    close,
  };
}

let schemas = 0;
export interface Database {
  /** Where another process finds the same tables: a schema name, or a file ending in .sqlite. */
  target: string;
  /** Each worker gets its own store object, as separate processes would. */
  store(): CellStore;
  /** Run one statement against the store's tables. `cells` and friends resolve to this test's copy. */
  sql(text: string, ...values: unknown[]): Promise<Record<string, unknown>[]>;
  /** Statements sent so far. Counted for PostgreSQL only. */
  statements: string[];
  /** Milliseconds on the clock that measures leases. */
  now(): Promise<number>;
}

export async function openPostgres(t: TestContext): Promise<Database & { pool: PostgresPool }> {
  const pool = openPool(), schema = `test_${process.pid}_${++schemas}`, statements: string[] = [];
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  t.after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });
  const counted: PostgresPool = { query: (text, values) => { statements.push(text); return pool.query(text, values); } };
  return {
    pool, target: schema, statements,
    now: async () => Number((await pool.query("SELECT extract(epoch FROM now()) * 1000 AS now")).rows[0].now),
    store: () => postgresStore(counted, { schema }),
    sql: async (text, ...values) => (await pool.query(text.replace(/\b(cells|cell_log|cell_inbox|templates)\b/g, `"${schema}".$1`), values)).rows,
  };
}

export async function openSqlite(t: TestContext): Promise<Database> {
  const dir = mkdtempSync(join(tmpdir(), "premier-worker-")), file = join(dir, "cells.sqlite");
  const store = sqliteStore(file), side = new DatabaseSync(file);
  side.exec("PRAGMA busy_timeout = 5000");
  t.after(() => {
    side.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { target: file, store: () => store, statements: [], now: async () => Date.now(), sql: async (text, ...values) => side.prepare(text.replace(/\$\d+/g, "?")).all(...values as SQLInputValue[]) };
}

/** Wrap chosen store methods, to delay, fail or observe one worker's view of the database. */
export function tap(store: CellStore, hooks: { [K in keyof CellStore]?: (next: CellStore[K]) => CellStore[K] }): CellStore {
  return new Proxy(store, {
    get(target, key) {
      const method = (target as unknown as Record<PropertyKey, unknown>)[key];
      const hook = (hooks as Record<PropertyKey, ((next: unknown) => unknown) | undefined>)[key];
      const bound = typeof method === "function" ? method.bind(target) : method;
      return hook ? hook(bound) : bound;
    },
  });
}

export async function until<T>(read: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, ms = 15_000): Promise<T> {
  for (const end = performance.now() + ms; ;) {
    const value = await read();
    if (value) return value;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

/**
 * Judge lease timing only on a run where the database's clock kept pace with ours. Docker Desktop steps its virtual
 * machine's clock forward by more than a second every half minute, which ends leases early for real.
 */
export async function onSteadyClock(t: TestContext, db: Database, run: () => Promise<() => void>): Promise<void> {
  const offset = async () => await db.now() - performance.now();
  for (;;) {
    const before = await offset(), check = await run();
    if (await offset() - before < 100) return check();
    t.diagnostic("the database clock stepped during the run, so it is repeated");
  }
}
