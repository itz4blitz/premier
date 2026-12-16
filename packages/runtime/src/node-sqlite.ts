// SPDX-License-Identifier: MIT OR Apache-2.0
import { DatabaseSync } from "node:sqlite";
import { deserialize, serialize } from "node:v8";
import type { DoStorageAdapter } from "./schema.ts";
import { SqliteStatements } from "./sqlite-statements.ts";

const TABLES = `
  CREATE TABLE IF NOT EXISTS _premier_node_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS _premier_node_alarm (slot INTEGER PRIMARY KEY CHECK (slot = 1), deadline INTEGER NOT NULL);
`;

export interface NodeSqliteOptions {
  /** Preferred page size in bytes at creation. Existing files keep their original size. */
  newFilePageSize?: number;
}

export interface NodeSqliteStorage extends DoStorageAdapter {
  /** Persisted epoch milliseconds. Reading the deadline never consumes it. */
  getAlarm(): number | null;
  deleteAlarm(): void;
  /** Release exclusive ownership after the host has drained in-flight work. */
  close(): void;
}

/** @internal Shared with cell-image.ts, which runs the same adapter over an in-memory copy. */
export class FileStorage extends SqliteStatements implements NodeSqliteStorage {
  readonly transactionalAlarms = true as const;
  readonly nestedSavepoints = true as const;
  #depth = 0;
  #closed = false;
  #ready: boolean;

  constructor(db: DatabaseSync, ready: boolean, onQuery?: (sql: string) => void) {
    super(db, onQuery);
    this.#ready = ready;
  }

  get canProbeSchema(): boolean { return this.#ready; }

  // KV, schema watermarks, alarms and workflow rows share a single transaction.
  readonly kv = {
    get: (key: string): unknown => {
      if (!this.#ready && !this.#closed) return undefined;
      const row = this.get("SELECT value FROM _premier_node_kv WHERE key = ?", [key]);
      return row ? deserialize(row.value as Uint8Array) : undefined;
    },
    put: (key: string, value: unknown): void => {
      if (!this.#ready) return this.transactionSync(() => this.kv.put(key, value));
      this.run(`INSERT INTO _premier_node_kv (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`, [key, serialize(value)]);
    },
    delete: (key: string): void => {
      if (!this.#ready && !this.#closed) return;
      this.run("DELETE FROM _premier_node_kv WHERE key = ?", [key]);
    },
  };

  readAlarmSync(): number | null { return this.getAlarm(); }

  getAlarm(): number | null {
    if (!this.#ready && !this.#closed) return null;
    const row = this.get("SELECT deadline FROM _premier_node_alarm WHERE slot = 1");
    return row ? Number(row.deadline) : null;
  }

  setAlarm(tsMs: number): void {
    if (!Number.isSafeInteger(tsMs) || tsMs < 0) throw new RangeError("Expected a non-negative epoch millisecond deadline");
    if (!this.#ready) return this.transactionSync(() => this.setAlarm(tsMs));
    // Reconciliation often computes the same deadline after a restart or a
    // non-advancing turn. Compare in SQLite so rollback and reopen need no JS cache.
    this.run(`INSERT INTO _premier_node_alarm (slot, deadline) VALUES (1, ?)
      ON CONFLICT(slot) DO UPDATE SET deadline = excluded.deadline WHERE deadline <> excluded.deadline`, [tsMs]);
  }

  deleteAlarm(): void {
    if (!this.#ready && !this.#closed) return;
    this.run("DELETE FROM _premier_node_alarm WHERE slot = 1");
  }

  transactionSync<T>(fn: () => T): T {
    const depth = this.#depth;
    // Releasing our outermost savepoint must commit. Inside a host-owned
    // transaction a later rollback could erase an acknowledged intent.
    if (!depth && this.db.isTransaction) throw new Error("SQLite transaction already open outside transactionSync");
    const ready = this.#ready;
    this.savepoint("SAVEPOINT", depth);
    this.#depth++;
    try {
      // Bootstrap the adapter alongside the first transaction on a pristine
      // file. The readiness flag follows the same rollback as both tables.
      if (!ready) {
        this.db.exec(TABLES);
        this.#ready = true;
      }
      const result = fn();
      if (typeof (result as { then?: unknown } | null)?.then === "function") {
        throw new TypeError("transactionSync requires a synchronous callback");
      }
      this.savepoint("RELEASE", depth);
      return result;
    } catch (error) {
      this.#ready = ready;
      this.rollback(depth, error);
      throw error;
    } finally {
      this.#depth--;
    }
  }

  override close(): void {
    if (this.#closed) return;
    if (this.#depth) throw new Error("Cannot close SQLite during a transaction");
    super.close();
    this.#closed = true;
  }
}

/**
 * Open one local SQLite file per cell on Node.js 24+. SQLite holds an exclusive
 * file lock for the life of this connection. A second owner fails immediately.
 * Use a persistent local filesystem with SQLite locking and a trusted database.
 *
 * The host owns routing, backups and alarm delivery. Register retained workflows
 * and services on every boot, complete any registry checks, then call runtime.syncAlarm().
 * Recheck getAlarm() after startup and each operation. When due, await runtime.alarm()
 * once and recheck the deadline. Retry failures with backoff. Drain before close().
 * No background timer or worker is started by this adapter.
 */
export function openNodeSqliteStorage(path: string, options?: NodeSqliteOptions): NodeSqliteStorage {
  if (!path || path === ":memory:") throw new TypeError("Expected a persistent SQLite file path");
  const size = options?.newFilePageSize;
  if (size !== undefined && (!Number.isInteger(size) || size < 512 || size > 65536 || (size & (size - 1)))) {
    throw new RangeError("newFilePageSize must be a power of two from 512 to 65536");
  }
  const db = new DatabaseSync(path);
  try {
    // SQLite applies page_size to new files before WAL is enabled.
    // Resizing an existing database would require a separate offline migration.
    if (size !== undefined) db.exec("PRAGMA page_size=" + size);
    // EXCLUSIVE locking mode retains the OS lock between commits. A process
    // exit releases it without requiring a separate lock-file recovery protocol.
    // A zero-row query resolves both adapter tables without scanning them or
    // compiling DDL on every reopen. A missing table stops exec before COMMIT.
    try {
      db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        BEGIN EXCLUSIVE;
        SELECT 1 FROM _premier_node_kv, _premier_node_alarm LIMIT 0;
        COMMIT;
      `);
      return new FileStorage(db, true);
    } catch (error) {
      if (!db.isTransaction || !(error instanceof Error) ||
          !/^no such table: _premier_node_(kv|alarm)$/.test(error.message)) throw error;
    }
    // Older files may have just one adapter table. Keep pristine files
    // untouched until the first write, as before.
    const existing = !!db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    db.exec(existing ? TABLES + "COMMIT" : "COMMIT");
    return new FileStorage(db, existing);
  } catch (error) {
    db.close();
    throw error;
  }
}
