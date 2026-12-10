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
 * Wrap a live Cloudflare Durable Object `ctx.storage` (SQLite-backed, `exports.durableObject({ storage: "sqlite" })`)
 * as a Premier `DoStorageAdapter` with zero `PRAGMA` calls and synchronous KV schema watermarking.
 */
export function createWorkerdStorageAdapter(storage: WorkerdDoStorageLike): DoStorageAdapter & { deleteAlarm(): void } {
  const fallbackKv = new Map<string, unknown>();
  const kv = storage.kv ?? {
    get: (k: string) => {
      try {
        const rows = storage.sql.exec(`SELECT value FROM _premier_meta WHERE key = ?`, k).toArray();
        if (rows.length > 0) return JSON.parse(String(rows[0].value));
      } catch {
        // _premier_meta may not exist on very first cold boot before DDL runs
      }
      return fallbackKv.get(k);
    },
    put: (k: string, v: unknown) => {
      fallbackKv.set(k, v);
      try {
        storage.sql.exec(
          `INSERT INTO _premier_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          k,
          JSON.stringify(v),
        );
      } catch {
        // ignore if called prior to DDL
      }
    },
    delete: (k: string) => {
      fallbackKv.delete(k);
      try {
        storage.sql.exec(`DELETE FROM _premier_meta WHERE key = ?`, k);
      } catch {
        // ignore
      }
    },
  };

  return {
    kv,
    exec(sql: string): void {
      // Split multi-statement DDL cleanly for Cloudflare `storage.sql.exec`
      for (const stmt of sql.split(";")) {
        const trimmed = stmt.trim();
        if (trimmed.length > 0) storage.sql.exec(trimmed);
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
      void storage.setAlarm(tsMs);
    },
    deleteAlarm(): void {
      void storage.deleteAlarm?.();
    },
    transactionSync<T>(fn: () => T): T {
      return storage.transactionSync(fn);
    },
  };
}
