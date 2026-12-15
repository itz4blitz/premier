// SPDX-License-Identifier: MIT OR Apache-2.0
// Native Cloudflare `workerd` DurableObjectStorage SQLite adapter (ADR-0010, ADR-0017)
// Bridges Cloudflare's synchronous `ctx.storage.sql` + `ctx.storage.kv` directly into `DoStorageAdapter`.

import type { DoStorageAdapter } from "./schema.ts";

// Capture primordials at module load so Array.prototype[Symbol.iterator] and Object.prototype[N] tampering cannot swap SQL bindings.
const wsFnCall = Function.prototype.call;
const wsReflectApply = Reflect.apply;
const wsDefineProp = Object.defineProperty;
const WsMap = Map;
const wsStrSlice = /* @__PURE__ */ wsFnCall.bind(String.prototype.slice) as (s: string, a: number, b?: number) => string;
const wsStrTrim = /* @__PURE__ */ wsFnCall.bind(String.prototype.trim) as (s: string) => string;
function wsArrPush<T>(a: T[], v: T): void {
  wsDefineProp(a, a.length, { value: v, writable: true, enumerable: true, configurable: true });
}
function buildExecArgs(sql: string, params: readonly unknown[]): unknown[] {
  const argv: unknown[] = [];
  wsDefineProp(argv, 0, { value: sql, writable: true, enumerable: true, configurable: true });
  for (let i = 0; i < params.length; i++) {
    wsDefineProp(argv, i + 1, { value: params[i], writable: true, enumerable: true, configurable: true });
  }
  return argv;
}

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
        const stmt = wsStrTrim(wsStrSlice(sql, start, i));
        if (stmt.length > 0) wsArrPush(out, stmt);
      }
      start = i + 1;
      hasCode = false;
      continue;
    }
    if (ch > " ") hasCode = true;
  }

  if (hasCode) {
    const tail = wsStrTrim(wsStrSlice(sql, start));
    if (tail.length > 0) wsArrPush(out, tail);
  }
  return out;
}

/**
 * Wrap a live Cloudflare Durable Object `ctx.storage` (SQLite-backed, `exports.durableObject({ storage: "sqlite" })`)
 * as a Premier `DoStorageAdapter` with zero `PRAGMA` calls and synchronous KV schema watermarking.
 */
export function createWorkerdStorageAdapter(
  storage: WorkerdDoStorageLike,
): DoStorageAdapter & { deleteAlarm(): void; flushAlarms(): Promise<void>; readonly lastAlarmError: unknown } {
  // The alarm is one slot where the last write wins, so writes must land in call order. With nothing in flight a call
  // goes straight through (a synchronous storage stays synchronous); otherwise it queues behind the one in flight.
  let alarmChain: Promise<void> = Promise.resolve();
  let alarmPending = 0;
  // Every waiter depends on the last write. Only a newer successful write can clear a failure.
  let alarmFailure: { error: unknown } | undefined;
  const recordFailure = (name: string, error: unknown) => {
    alarmFailure = { error };
    console.error(`Premier workerd storage: ${name} failed`, error);
  };
  const enqueue = (name: string, work: () => unknown, retryCall?: () => Promise<void> | void): void => {
    alarmPending++;
    alarmChain = alarmChain
      .then(async () => {
        try {
          await work();
          alarmFailure = undefined;
        } catch (firstErr) {
          // Retry a transient async setAlarm failure once if no newer alarm write has already superseded it.
          if (name === "setAlarm" && retryCall && alarmPending === 1) {
            try {
              await retryCall();
              alarmFailure = undefined;
              return;
            } catch (retryErr) {
              recordFailure(name, retryErr);
              return;
            }
          }
          recordFailure(name, firstErr);
        }
      })
      .finally(() => void alarmPending--);
  };
  const schedule = (name: string, call: () => Promise<void> | void): void => {
    if (alarmPending > 0) return enqueue(name, call, call);
    let res: Promise<void> | void;
    try {
      res = call();
    } catch (err) {
      if (name !== "setAlarm") return recordFailure(name, err);
      // Keep synchronous adapters synchronous, with the same one-retry budget.
      try {
        res = call();
      } catch (retryErr) {
        return recordFailure(name, retryErr);
      }
      if (res) return enqueue(name, () => res);
      alarmFailure = undefined;
      return;
    }
    if (res && typeof (res as Promise<void>).then === "function") enqueue(name, () => res, call);
    else alarmFailure = undefined;
  };
  const fallbackKv = new WsMap<string, unknown>();
  // Preserve bootstrap watermarks in their original location. Application keys
  // never read through to metadata, even when the new table is empty.
  const table = (key: string) => key.startsWith("_premier") ? "_premier_meta" : "_premier_app_kv";
  const isMissingTable = (err: unknown): boolean => err instanceof Error && /no such table/i.test(err.message);
  const kv = storage.kv ?? {
    get: (k: string) => {
      try {
        const rows = storage.sql.exec(`SELECT value FROM ${table(k)} WHERE key = ?`, k).toArray();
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
          `INSERT INTO ${table(k)} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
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
        storage.sql.exec(`DELETE FROM ${table(k)} WHERE key = ?`, k);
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
    canToggleForeignKeys: false,
    exec(sql: string): void {
      const stmts = splitSqlStatements(sql);
      for (let i = 0; i < stmts.length; i++) {
        storage.sql.exec(stmts[i]);
      }
    },
    run(sql: string, params: unknown[] = []): unknown {
      return wsReflectApply(storage.sql.exec, storage.sql, buildExecArgs(sql, params));
    },
    get(sql: string, params: unknown[] = []): Record<string, unknown> | undefined {
      const rows = (wsReflectApply(storage.sql.exec, storage.sql, buildExecArgs(sql, params)) as { toArray(): Record<string, unknown>[] }).toArray();
      return rows.length > 0 ? rows[0] : undefined;
    },
    all(sql: string, params: unknown[] = []): Record<string, unknown>[] {
      return (wsReflectApply(storage.sql.exec, storage.sql, buildExecArgs(sql, params)) as { toArray(): Record<string, unknown>[] }).toArray();
    },
    setAlarm(tsMs: number): void {
      schedule("setAlarm", () => storage.setAlarm(tsMs));
    },
    deleteAlarm(): void {
      schedule("deleteAlarm", () => storage.deleteAlarm?.());
    },
    get lastAlarmError(): unknown {
      return alarmFailure?.error;
    },
    async flushAlarms(): Promise<void> {
      // A call made while waiting chains on behind; wait until the chain stops growing.
      for (let c = alarmChain; ; c = alarmChain) {
        await c;
        if (c === alarmChain) break;
      }
      if (alarmFailure) throw alarmFailure.error;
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
