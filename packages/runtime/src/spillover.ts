// SPDX-License-Identifier: MIT OR Apache-2.0
// Checkpoint spillover: a CDE blob too large for a SQLite row goes to a blob store (R2), and the row keeps a CDE Tag
// 40966 pointer to it. Web APIs only (Web Crypto, TextEncoder), so it runs in workerd and in Node alike.

import { decode as cdeDecode, encode as cdeEncode, FLAG_SPILLOVER, MAGIC, Tagged, tagOf } from "@premierdev/cde";

export const SPILLOVER_TAG = 40966;
export const DEFAULT_SPILLOVER_THRESHOLD_BYTES = 1_000_000;
export const DEFAULT_MAX_SPILLOVER_BYTES = 16 * 1024 * 1024;

/** What a spilled row holds instead of the checkpoint: where the bytes are and what they hash to. */
export type SpilloverRef = { key: string; sha256: string; bytes: number };

export interface CheckpointBlobStore {
  put(key: string, bytes: Uint8Array, meta?: { sha256: string; byteLength: number }): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** The part of a Cloudflare `R2Bucket` binding the store uses. */
export interface R2BucketLike {
  put(key: string, value: Uint8Array, options?: { customMetadata?: Record<string, string>; sha256?: string }): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}

const coded = (code: string, message: string): Error & { code: string } => Object.assign(new Error(`${code}: ${message}`), { code });

/** Rejects path-traversal or control characters in an execution id so spillover keys stay confined to `<executionId>/`. */
export function assertValidExecutionId(executionId: string): void {
  if (typeof executionId !== "string" || executionId.length === 0 || executionId.includes("/") || executionId.includes("\\") || executionId.includes("\0") || executionId.includes("..")) {
    throw coded("PREMIER_E_INVALID_EXECUTION_ID", `invalid executionId "${String(executionId)}"`);
  }
}

export function createR2BlobStore(bucket: R2BucketLike, opts: { prefix?: string } = {}): CheckpointBlobStore {
  const p = opts.prefix ?? "";
  return {
    // R2 checks the SHA-256 itself on upload, so a corrupted write is refused instead of stored.
    put: async (key, bytes, meta) => void (await bucket.put(p + key, bytes, meta && { sha256: meta.sha256, customMetadata: { sha256: meta.sha256 } })),
    get: async (key) => {
      const obj = await bucket.get(p + key);
      return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
    },
    delete: (key) => bucket.delete(p + key),
  };
}

/** For tests and local development: blobs in a Map, copied in and out so a caller cannot change what is stored. */
export function createInMemoryBlobStore(): CheckpointBlobStore & { keys(): string[]; readonly size: number } {
  const m = new Map<string, Uint8Array>();
  return {
    put: async (k, b) => void m.set(k, b.slice()),
    get: async (k) => m.get(k)?.slice() ?? null,
    delete: async (k) => void m.delete(k),
    keys: () => [...m.keys()],
    get size() {
      return m.size;
    },
  };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

type BinaryLike = ArrayLike<number> | ArrayBuffer | ArrayBufferView;

/** Normalizes SQLite BLOB values from both Node (`Uint8Array`) and Cloudflare `workerd` (`ArrayBuffer`). */
const asBytes = (b: BinaryLike): Uint8Array =>
  b instanceof Uint8Array ? b : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b as ArrayBuffer);

/** Only the 4-byte header is looked at: a full checkpoint is never decoded to find out it is not a pointer. */
export const isSpilloverPointer = (b: BinaryLike): boolean => {
  const u = asBytes(b);
  return u.length > 4 && MAGIC.every((m, i) => u[i] === m) && (u[3] & FLAG_SPILLOVER) !== 0;
};

/**
 * The pointer in `blob`, or null for an inline blob. `expectedKeyPrefix` (the runtime passes `<executionId>/`) confines
 * the key to the owning execution's blobs, so no row can name, read or free another execution's checkpoint.
 */
function refOf(blob: BinaryLike, expectedKeyPrefix?: string): SpilloverRef | null {
  const u = asBytes(blob);
  if (!isSpilloverPointer(u)) return null;
  const t = tagOf(cdeDecode(u, "STORAGE_LOCAL"));
  const r = t?.[0] === SPILLOVER_TAG ? (t[1] as SpilloverRef) : null;
  const ok =
    !!r &&
    typeof r.key === "string" &&
    typeof r.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(r.sha256) &&
    Number.isSafeInteger(r.bytes) &&
    r.bytes >= 0 &&
    !r.key.includes("\\") &&
    !r.key.includes("\0") &&
    !r.key.split("/").includes("..") &&
    (expectedKeyPrefix === undefined || (r.key.startsWith(expectedKeyPrefix) && r.key.length > expectedKeyPrefix.length));
  if (!ok) throw coded("PREMIER_E_SPILLOVER_BAD_REF", "the spillover pointer is malformed or names a blob outside its execution");
  return r;
}

/** Returns `blob` itself when it fits; otherwise stores it (before returning, so the pointer never names a missing blob) and returns the pointer. */
export async function spillIfNeeded(
  blob: Uint8Array,
  store: CheckpointBlobStore,
  opts: { executionId: string; thresholdBytes: number; keyPrefix?: string; onBeforePut?: (key: string) => void },
): Promise<Uint8Array> {
  // Spilling a pointer would store a pointer to a pointer; one arriving here was forged from data.
  if (isSpilloverPointer(blob)) throw coded("PREMIER_E_SPILLOVER_FORGED", "a checkpoint that is itself a spillover pointer cannot be spilled");
  if (blob.byteLength <= opts.thresholdBytes) return blob;
  assertValidExecutionId(opts.executionId);
  const sha256 = await sha256Hex(blob);
  // A fresh key per write: two rows never share a blob, so deleting one row's blob can never break another row.
  const key = `${opts.keyPrefix ?? ""}${opts.executionId}/${crypto.randomUUID()}`;
  opts.onBeforePut?.(key);
  await store.put(key, blob, { sha256, byteLength: blob.byteLength });
  return cdeEncode(new Tagged(SPILLOVER_TAG, { key, sha256, bytes: blob.byteLength } satisfies SpilloverRef), "STORAGE_LOCAL");
}

/** The checkpoint bytes a row stands for: `blob` itself, or the verified bytes its pointer names. */
export async function hydrateIfSpilled(blob: BinaryLike, store: CheckpointBlobStore | undefined, maxSpilloverBytes: number, expectedKeyPrefix?: string): Promise<Uint8Array> {
  const u = asBytes(blob);
  const ref = refOf(u, expectedKeyPrefix);
  if (!ref) return u;
  if (!store) throw coded("PREMIER_E_SPILLOVER_STORE_REQUIRED", `checkpoint "${ref.key}" was spilled, and this runtime has no blobStore`);
  if (ref.bytes > maxSpilloverBytes) throw coded("PREMIER_E_SPILLOVER_TOO_LARGE", `checkpoint "${ref.key}" is ${ref.bytes} bytes, over maxSpilloverBytes ${maxSpilloverBytes}`);
  const bytes = await store.get(ref.key);
  if (!bytes) throw coded("PREMIER_E_SPILLOVER_MISSING", `spilled checkpoint "${ref.key}" is not in the blob store`);
  if (bytes.byteLength !== ref.bytes || (await sha256Hex(bytes)) !== ref.sha256) {
    throw coded("PREMIER_E_SPILLOVER_INTEGRITY", `spilled checkpoint "${ref.key}" does not match the SHA-256 its pointer recorded`);
  }
  return bytes;
}

/** The blob-store key a row points to, or null for an inline row (for garbage collection). */
export function extractSpilloverKey(blob: BinaryLike | null | undefined, expectedKeyPrefix?: string): string | null {
  try {
    return blob ? (refOf(blob, expectedKeyPrefix)?.key ?? null) : null;
  } catch {
    return null;
  }
}
