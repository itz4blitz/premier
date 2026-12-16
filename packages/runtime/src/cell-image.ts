// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { constants, crc32, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { StoredCell } from "./cell-store.ts";
import { PremierCellRuntime } from "./index.ts";
import { FileStorage } from "./node-sqlite.ts";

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

/** The image every new cell starts from. Workers on one engine and SQLite version build identical bytes. */
export function buildTemplate(): { hash: string; image: Buffer } {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA page_size = ${PAGE}`);
    const storage = new FileStorage(db, false);
    new PremierCellRuntime({ storage, clock: { now: () => 0 }, doId: "template" });
    storage.transactionSync(() => {
      // One execution per cell leaves nothing to sweep, so the engine's five-minute sweep would only cost a write.
      storage.run("INSERT OR REPLACE INTO _premier_meta (key, value) VALUES ('last_flow_sweep_ms', ?)", [String(Number.MAX_SAFE_INTEGER)]);
    });
    const image = captureImage(storage);
    return { hash: createHash("sha256").update(image).digest("hex"), image };
  } finally {
    db.close();
  }
}
