// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

const apply = Reflect.apply;
const CAPACITY = 256;

/** SQL portion of a Node DoStorageAdapter. Bind it to one connection and use
 * that same connection for transactionSync. Only SQL text is cached, never rows. */
export class SqliteStatements {
  readonly reportsChanges = true as const;
  readonly db: DatabaseSync;
  #statements = new Map<string, StatementSync>();
  #recent?: Map<string, StatementSync>;
  readonly #onQuery?: (sql: string) => void;

  constructor(db: DatabaseSync, onQuery?: (sql: string) => void) {
    this.db = db;
    this.#onQuery = onQuery;
  }

  prepare(sql: string): void {
    this.#statement(sql);
  }

  // Savepoint control is internal to transactionSync. Use the same bounded
  // statement cache (and the same invalidation on exec) as application SQL.
  protected savepoint(op: "SAVEPOINT" | "RELEASE", depth: number): void {
    this.#statement(op + " premier_tx_" + depth).get();
  }

  #statement(sql: string): StatementSync {
    const cached = this.#statements.get(sql);
    if (cached) {
      // Near capacity, retain up to half the cache for statements actually
      // reused. A stream of one-off application queries cannot flush them all.
      if (this.#statements.size >= CAPACITY * 3 / 4) {
        const recent = this.#recent ??= new Map();
        if (recent.size < CAPACITY / 2) recent.set(sql, cached);
      }
      return cached;
    }
    const statement = this.db.prepare(sql);
    if (this.#statements.size === CAPACITY) {
      this.#statements = this.#recent ?? new Map();
      this.#recent = undefined;
    }
    this.#statements.set(sql, statement);
    return statement;
  }

  exec(sql: string): void {
    this.#onQuery?.(sql);
    this.#statements.clear();
    this.#recent = undefined;
    this.db.exec(sql);
  }

  run(sql: string, params?: unknown[]): unknown {
    this.#onQuery?.(sql);
    const stmt = this.#statement(sql);
    return params ? apply(stmt.run, stmt, params as SQLInputValue[]) : stmt.run();
  }

  get(sql: string, params?: unknown[]): Record<string, unknown> | undefined {
    this.#onQuery?.(sql);
    const stmt = this.#statement(sql);
    return params ? apply(stmt.get, stmt, params as SQLInputValue[]) : stmt.get();
  }

  all(sql: string, params?: unknown[]): Record<string, unknown>[] {
    this.#onQuery?.(sql);
    const stmt = this.#statement(sql);
    return params ? apply(stmt.all, stmt, params as SQLInputValue[]) : stmt.all();
  }

  close(): void {
    this.#statements.clear();
    this.#recent = undefined;
    this.db.close();
  }
}
