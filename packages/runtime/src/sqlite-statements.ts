// SPDX-License-Identifier: MIT OR Apache-2.0
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

const apply = Reflect.apply;

/** SQL portion of a Node DoStorageAdapter. Bind it to one connection and use
 * that same connection for transactionSync. Only SQL text is cached, never rows. */
export class SqliteStatements {
  readonly db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  readonly #onQuery?: (sql: string) => void;

  constructor(db: DatabaseSync, onQuery?: (sql: string) => void) {
    this.db = db;
    this.#onQuery = onQuery;
  }

  prepare(sql: string): void {
    this.#statement(sql);
  }

  #statement(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      if (this.#statements.size >= 256) this.#statements.clear();
      statement = this.db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  exec(sql: string): void {
    this.#onQuery?.(sql);
    this.#statements.clear();
    this.db.exec(sql);
  }

  run(sql: string, params: unknown[] = []): unknown {
    this.#onQuery?.(sql);
    const stmt = this.#statement(sql);
    return apply(stmt.run, stmt, params as SQLInputValue[]);
  }

  get(sql: string, params: unknown[] = []): Record<string, unknown> | undefined {
    this.#onQuery?.(sql);
    const stmt = this.#statement(sql);
    return apply(stmt.get, stmt, params as SQLInputValue[]) as Record<string, unknown> | undefined;
  }

  all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    this.#onQuery?.(sql);
    const stmt = this.#statement(sql);
    return apply(stmt.all, stmt, params as SQLInputValue[]) as Record<string, unknown>[];
  }

  close(): void {
    this.#statements.clear();
    this.db.close();
  }
}
