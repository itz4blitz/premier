// SPDX-License-Identifier: MIT OR Apache-2.0
// Native Cloudflare `workerd` DurableObjectStorage SQLite adapter (ADR-0010, ADR-0017)
// Bridges Cloudflare's synchronous `ctx.storage.sql` + `ctx.storage.kv` directly into `DoStorageAdapter`.

import type { DoStorageAdapter } from "./schema.ts";

export interface WorkerdSqlCursorLike {
  toArray(): Record<string, unknown>[];
  one?(): Record<string, unknown>;
}

export interface WorkerdSqlStorageLike {
  exec(query: string, ...bindings: unknown[]): WorkerdSqlCursorLike;
}

export interface WorkerdKvLike {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): void;
}

export interface WorkerdDoStorageLike {
  sql: WorkerdSqlStorageLike;
  kv?: WorkerdKvLike;
  setAlarm(scheduledTime: number | Date): Promise<void> | void;
  deleteAlarm?(): Promise<void> | void;
  transactionSync<T>(closure: () => T): T;
}

/**
 * Split a multi-statement SQL string into individual executable statements while respecting
 * single-quoted strings (`'...'`), double-quoted identifiers (`"..."`), line comments (`--`),
 * and block comments (`/* ... *\/`).
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let hasCode = false;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i++;
        else inDouble = false;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasCode = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasCode = true;
      continue;
    }
    if (ch === ";") {
      if (hasCode) {
        const stmt = sql.slice(start, i).trim();
        if (stmt.length > 0) out.push(stmt);
      }
      start = i + 1;
      hasCode = false;
      continue;
    }
    if (ch > " ") hasCode = true;
  }

  if (hasCode) {
    const tail = sql.slice(start).trim();
    if (tail.length > 0) out.push(tail);
  }
  return out;
}

/**
 * Wrap a live Cloudflare Durable Object `ctx.storage` (SQLite-backed, `exports.durableObject({ storage: "sqlite" })`)
 * as a Premier `DoStorageAdapter` with zero `PRAGMA` calls and synchronous KV schema watermarking.
 */
export function createWorkerdStorageAdapter(storage: WorkerdDoStorageLike): DoStorageAdapter & { deleteAlarm(): void } {
  const fallbackKv = new Map<string, unknown>();
  const isMissingTable = (err: unknown): boolean => err instanceof Error && /no such table/i.test(err.message);
  const kv = storage.kv ?? {
    get: (k: string) => {
      try {
        const rows = storage.sql.exec(`SELECT value FROM _premier_meta WHERE key = ?`, k).toArray();
        if (rows.length > 0) {
          const parsed = JSON.parse(String(rows[0].value));
          fallbackKv.set(k, parsed);
          return parsed;
        }
        fallbackKv.delete(k);
        return undefined;
      } catch (err) {
        if (isMissingTable(err)) return fallbackKv.get(k);
        throw err;
      }
    },
    put: (k: string, v: unknown) => {
      try {
        storage.sql.exec(
          `INSERT INTO _premier_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          k,
          JSON.stringify(v),
        );
        fallbackKv.set(k, v);
      } catch (err) {
        if (isMissingTable(err)) {
          fallbackKv.set(k, v);
          return;
        }
        throw err;
      }
    },
    delete: (k: string) => {
      try {
        storage.sql.exec(`DELETE FROM _premier_meta WHERE key = ?`, k);
        fallbackKv.delete(k);
      } catch (err) {
        if (isMissingTable(err)) {
          fallbackKv.delete(k);
          return;
        }
        throw err;
      }
    },
  };

  return {
    kv,
    exec(sql: string): void {
      for (const stmt of splitSqlStatements(sql)) {
        storage.sql.exec(stmt);
      }
    },
    run(sql: string, params: unknown[] = []): unknown {
      return storage.sql.exec(sql, ...params);
    },
    get(sql: string, params: unknown[] = []): Record<string, unknown> | undefined {
      const rows = storage.sql.exec(sql, ...params).toArray();
      return rows.length > 0 ? rows[0] : undefined;
    },
    all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
      return storage.sql.exec(sql, ...params).toArray();
    },
    setAlarm(tsMs: number): void {
      const res = storage.setAlarm(tsMs);
      if (res && typeof (res as Promise<void>).catch === "function") {
        (res as Promise<void>).catch((err) => {
          console.error("Premier workerd storage: setAlarm failed", err);
        });
      }
    },
    deleteAlarm(): void {
      const res = storage.deleteAlarm?.();
      if (res && typeof (res as Promise<void>).catch === "function") {
        (res as Promise<void>).catch((err) => {
          console.error("Premier workerd storage: deleteAlarm failed", err);
        });
      }
    },
    transactionSync<T>(fn: () => T): T {
      try {
        return storage.transactionSync(fn);
      } catch (err) {
        // Clear in-memory fallback cache on rollback so uncommitted writes never leak across transactions.
        fallbackKv.clear();
        throw err;
      }
    },
  };
}
