// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { constants, crc32, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { StoredCell } from "./cell-store.ts";
import { PremierCellRuntime } from "./index.ts";
import { FileStorage } from "./node-sqlite.ts";
import type { DoStorageAdapter } from "./schema.ts";

const PAGE = 1024;
const FAST = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };

export const compress = (bytes: Uint8Array): Buffer => zstdCompressSync(bytes, FAST);
export const decompress = (bytes: Uint8Array): Buffer => zstdDecompressSync(bytes);
export const checksum = (image: Uint8Array): number => crc32(image);

/** The pages of `to` that differ from `from`, or undefined when nothing changed. */
export function diff(from: Buffer, to: Buffer): Buffer | undefined {
  const changed: number[] = [];
  for (let at = 0; at < to.length; at += PAGE) {
    if (at >= from.length || to.compare(from, at, at + PAGE, at, at + PAGE)) changed.push(at);
  }
  if (!changed.length && from.length === to.length) return;
  const head = Buffer.alloc(8 + changed.length * 4);
  head.writeUInt32LE(to.length / PAGE, 0);
  head.writeUInt32LE(changed.length, 4);
  changed.forEach((at, i) => head.writeUInt32LE(at / PAGE, 8 + i * 4));
  return compress(Buffer.concat([head, ...changed.map(at => to.subarray(at, at + PAGE))]));
}

function apply(image: Buffer, change: Uint8Array): Buffer {
  const bytes = decompress(change), size = bytes.readUInt32LE(0) * PAGE, count = bytes.readUInt32LE(4);
  const out = Buffer.alloc(size);
  image.copy(out);
  for (let i = 0, from = 8 + count * 4; i < count; i++, from += PAGE) {
    bytes.copy(out, bytes.readUInt32LE(8 + i * 4) * PAGE, from, from + PAGE);
  }
  return out;
}

/** Log entries carry their length so a store can return the whole log as one value. */
export function frame(change: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32LE(change.length);
  return Buffer.concat([head, change]);
}

/** Undefined when the log does not reach `seq`: a claim can read it just before the previous owner's last append. */
export function restore(template: Buffer, cell: StoredCell): Buffer | undefined {
  let image: Buffer, frames = 0;
  try {
    image = apply(template, cell.base);
    const log = Buffer.from(cell.log.buffer, cell.log.byteOffset, cell.log.byteLength);
    for (let at = 0; at < log.length; frames++) {
      const end = at + 4 + log.readUInt32LE(at);
      image = apply(image, log.subarray(at + 4, end));
      at = end;
    }
  } catch (cause) {
    throw corrupt(cell, cause);
  }
  if (frames < cell.seq - cell.baseSeq) return;
  if (frames > cell.seq - cell.baseSeq || checksum(image) !== cell.checksum) throw corrupt(cell);
  return image;
}

const corrupt = (cell: StoredCell, cause?: unknown) => Object.assign(
  new Error(`PREMIER_E_IMAGE_CORRUPT: the stored image of execution "${cell.id}" does not match its checksum at sequence ${cell.seq}`, { cause }),
  { code: "PREMIER_E_IMAGE_CORRUPT" });

export function openImage(image: Uint8Array, onQuery?: (sql: string) => void): FileStorage {
  const db = new DatabaseSync(":memory:");
  db.deserialize(image);
  return new FileStorage(db, true, onQuery);
}

export function captureImage(storage: FileStorage): Buffer {
  const bytes = storage.db.serialize();
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function openTemplate(): FileStorage {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA page_size = ${PAGE}`);
  const storage = new FileStorage(db, false);
  new PremierCellRuntime({ storage, clock: { now: () => 0 }, doId: "template" });
  storage.transactionSync(() => {
    // One execution per cell leaves nothing to sweep, so the engine's five-minute sweep would only cost a write.
    storage.run("INSERT OR REPLACE INTO _premier_meta (key, value) VALUES ('last_flow_sweep_ms', ?)", [String(Number.MAX_SAFE_INTEGER)]);
  });
  return storage;
}

/** The image every new cell starts from. Workers on one engine and SQLite version build identical bytes. */
export function buildTemplate(): { hash: string; image: Buffer } {
  const storage = openTemplate(), image = captureImage(storage);
  storage.close();
  return { hash: createHash("sha256").update(image).digest("hex"), image };
}

/** The adapter one cell hands to its engine. */
export interface CellStorage extends DoStorageAdapter {
  getAlarm(): number | null;
}

export interface CellImage {
  readonly storage: CellStorage;
  capture(): Buffer;
  /** End this cell's access for good: whatever it still runs gets an error, never the rows of the next cell. */
  release(): void;
}

function lend(image: FileStorage, flush: () => Promise<void> | undefined, capture: () => Buffer, done: () => void): CellImage {
  const { proxy, revoke } = Proxy.revocable<CellStorage>({
    reportsChanges: true, transactionalAlarms: true, nestedSavepoints: true, canProbeSchema: true, flush, kv: image.kv,
    get inTransaction() { return image.inTransaction; },
    prepare: sql => image.prepare(sql), exec: sql => image.exec(sql),
    run: (sql, values) => image.run(sql, values), get: (sql, values) => image.get(sql, values), all: (sql, values) => image.all(sql, values),
    getAlarm: () => image.getAlarm(), readAlarmSync: () => image.getAlarm(), setAlarm: at => image.setAlarm(at), deleteAlarm: () => image.deleteAlarm(),
    transactionSync: fn => image.transactionSync(fn),
  }, {});
  return { storage: proxy, capture, release: () => { revoke(); done(); } };
}

/** Runs inside one transaction that is never committed. The engine's own transactions are savepoints in it. */
class Rewindable extends FileStorage {
  #depth = 0;
  override get inTransaction(): boolean { return this.#depth > 0; }

  override transactionSync<T>(fn: () => T): T {
    const depth = this.#depth;
    this.savepoint("SAVEPOINT", depth);
    this.#depth++;
    try {
      const result = fn();
      if (typeof (result as { then?: unknown } | null)?.then === "function") throw new TypeError("transactionSync requires a synchronous callback");
      this.savepoint("RELEASE", depth);
      return result;
    } catch (error) {
      this.rollback(depth, error);
      throw error;
    } finally {
      this.#depth--;
    }
  }
}

/**
 * Connections for new cells. Opening one means building the schema, and each statement compiles again on it, which
 * costs more than everything else a short execution does here. So a cell runs inside a transaction, and rolling that
 * back returns the connection to the exact bytes of the template with its statements still compiled.
 */
export class ImagePool {
  readonly #free: { image: Rewindable; hook: { onQuery?: (sql: string) => void } }[] = [];
  readonly #size: number;

  constructor(size: number) { this.#size = size; }

  open(onQuery: (sql: string) => void, flush: () => Promise<void> | undefined): CellImage {
    let slot = this.#free.pop();
    if (!slot) {
      const hook: { onQuery?: (sql: string) => void } = {}, { db } = openTemplate();
      db.exec("BEGIN");
      slot = { hook, image: new Rewindable(db, true, sql => hook.onQuery?.(sql)) };
    }
    const { image, hook } = slot;
    hook.onQuery = onQuery;
    return lend(image, flush, () => {
      // SQLite ends the whole transaction when it runs out of memory, and with it everything this cell wrote.
      if (!image.db.isTransaction) throw new Error("SQLite rolled back the image of this execution");
      return captureImage(image);
    }, () => {
      hook.onQuery = undefined;
      if (this.#free.length >= this.#size || !image.db.isTransaction) return image.close();
      image.db.exec("ROLLBACK; BEGIN");
      this.#free.push(slot);
    });
  }

  close(): void {
    for (const { image } of this.#free.splice(0)) image.close();
  }
}

/** A connection of its own for an image that came from the store. */
export function lendImage(bytes: Uint8Array, onQuery: (sql: string) => void, flush: () => Promise<void> | undefined): CellImage {
  const image = openImage(bytes, onQuery);
  return lend(image, flush, () => captureImage(image), () => image.close());
}
