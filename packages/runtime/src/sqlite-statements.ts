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
  #aborted?: { error: unknown };
  readonly #onQuery?: (sql: string) => void;

  constructor(db: DatabaseSync, onQuery?: (sql: string) => void) {
    this.db = db;
    this.#onQuery = onQuery;
  }

  prepare(sql: string): void {
    this.#statement(sql);
  }

  // SQLite matches the innermost savepoint with this name. All depths can
  // reuse two statements, subject to the usual cache limit and invalidation.
  // https://www.sqlite.org/lang_savepoint.html
  protected savepoint(op: "SAVEPOINT" | "RELEASE", _depth: number): void {
    this.#statement(op === "SAVEPOINT" ? "SAVEPOINT premier_tx" : "RELEASE premier_tx").get();
  }

  protected rollback(depth: number, error: unknown): void {
    // RAISE(ROLLBACK) removes every savepoint. Preserve the original failure
    // even when the caller catches the inner error to commit an outer receipt.
    if (this.db.isTransaction === false) {
      this.#aborted = depth ? { error } : undefined;
      return;
    }
    this.db.exec("ROLLBACK TO premier_tx; RELEASE premier_tx");
  }

  #statement(sql: string): StatementSync {
    if (this.#aborted) throw this.#aborted.error;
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
    if (this.#aborted) throw this.#aborted.error;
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
