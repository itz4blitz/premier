// SPDX-License-Identifier: MIT OR Apache-2.0
// Checkpoint spillover: inline deflate-raw (>4 KiB) + >512 KiB / >4 MiB encrypted multi-owner R2 spillover (ADR-0007, ADR-0021).
// Pure Web APIs only (Web Crypto, CompressionStream/DecompressionStream, TextEncoder), so it runs in workerd and Node alike.

import {
  DEFAULT_COMPRESS_KEEP_RATIO,
  DEFAULT_INLINE_COMPRESS_THRESHOLD,
  DEFAULT_SPILLOVER_COMPRESSED_THRESHOLD,
  DEFAULT_SPILLOVER_RAW_THRESHOLD,
  FLAG_CYCLES,
  FLAG_DEFLATE,
  FLAG_SPILLOVER,
  MAGIC,
  Tagged,
  decode as cdeDecode,
  deflateRawStream,
  encode as cdeEncode,
  inflateRawBounded,
  tagOf,
} from "@premierdev/cde";

export const SPILLOVER_TAG = 40966;
export const DEFAULT_SPILLOVER_THRESHOLD_BYTES = DEFAULT_SPILLOVER_COMPRESSED_THRESHOLD; // 512 KiB post-compression
export const DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES = DEFAULT_SPILLOVER_RAW_THRESHOLD; // 4 MiB raw
export const DEFAULT_MAX_SPILLOVER_BYTES = 4 * 1024 * 1024; // 4 MiB (ADR-0007 maxSingleBlobBytes; matches 8 MiB/DO decoded lease cap)

export type Jurisdiction = "global" | "eu" | "fedramp";

/** Legacy unencrypted spillover pointer shape (kept readable for backward compatibility). */
export type LegacySpilloverRef = { key: string; sha256: string; bytes: number };

/** Spec v4 encrypted R2 spillover pointer (Tag 40966, Wire Spec §2.2 & §4). */
export type EncryptedSpilloverRef = {
  v: 1;
  iv: Uint8Array;
  alg: "AES-256-GCM";
  key: string;
  bucket: string;
  sha256: Uint8Array;
  rawBytes: number;
  compressedBytes: number;
  kid?: number;
};

export type SpilloverRef = LegacySpilloverRef | EncryptedSpilloverRef;

export interface CheckpointBlobStore {
  put(
    key: string,
    bytes: Uint8Array,
    meta?: { sha256?: string; byteLength: number; ifNoneMatch?: boolean },
  ): Promise<void>;
  get(key: string, expectedBytes?: number): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** The part of a Cloudflare `R2Bucket` binding the store uses. */
export interface R2BucketLike {
  put(
    key: string,
    value: Uint8Array,
    options?: { customMetadata?: Record<string, string>; sha256?: string; onlyIf?: { etagDoesNotMatch?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ size?: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}

export interface SpilloverEncryptionContext {
  /** Lowercase hex cell ID (32 or 64 hex chars); non-hex names are hashed to 64 hex chars via SHA-256. */
  cellId: string;
  jurisdiction?: Jurisdiction | null;
  bucketName: string;
  /** Active key version (uint16 >= 1) used for new uploads and key-version-isolated dedup. */
  activeKid: number;
  /** Map of kid -> DEK bytes. Older kids remain readable during key rotation. */
  keys: Record<number, Uint8Array>;
  /** Optional dedicated CAS HMAC key for intra-Cell content dedup (derived from active DEK if omitted). */
  casKey?: Uint8Array;
}

export interface ClaimedBlobMeta {
  blobId: string;
  r2Key: string;
  compressedBytes: number;
  iv: Uint8Array;
  deduplicated: boolean;
}

export interface SpilloverDedupHooks {
  /**
   * Look up an ACTIVE spillover blob matching `(contentHmac, contentSha256, kid)` scoped to `expectedKeyPrefix`.
   * Must atomically increment `workflow_ref_count` while `state = 'ACTIVE'` and return the existing pointer metadata
   * ONLY if `changes === 1` (Phase-2 TOCTOU guard); returns null on miss or lost race.
   */
  claimActiveByHmac(contentHmac: Uint8Array, contentSha256: Uint8Array, kid: number, expectedKeyPrefix: string): ClaimedBlobMeta | null;
  /** Record a fresh UUIDv7 `PENDING` row in `_premier_blob_refs` before uploading to R2. */
  recordPending(entry: {
    blobId: string;
    r2Key: string;
    contentHmac: Uint8Array;
    contentSha256: Uint8Array;
    iv: Uint8Array;
    compressedBytes: number;
    byteLength: number;
    kid: number;
  }): void;
  /**
   * Promote a `PENDING` row to `ACTIVE` after the R2 PUT succeeds.
   * - If a concurrent writer already promoted an `ACTIVE` row for `(contentHmac, kid)`, atomically adopts the
   *   winner (incrementing its refcount, marking this duplicate `PENDING` row `DELETING`, and returning the winner).
   * - Throws `PREMIER_E_SPILLOVER_LEASE_EXPIRED` if the `PENDING` row expired before promotion.
   */
  promoteActive(entry: {
    blobId: string;
    r2Key: string;
    contentHmac: Uint8Array;
    contentSha256: Uint8Array;
    iv: Uint8Array;
    compressedBytes: number;
    byteLength: number;
    kid: number;
    expectedKeyPrefix: string;
  }): ClaimedBlobMeta;
}

const TE = new TextEncoder();
const AAD_DOMAIN = TE.encode("PCDE-AAD-v1");
const coded = (code: string, message: string): Error & { code: string } => Object.assign(new Error(`${code}: ${message}`), { code });

/** Validate and normalize a jurisdiction value (`undefined | null | "global" | "eu" | "fedramp"`). Fail-closed on unknowns. */
export function normalizeJurisdiction(jurisdiction?: string | null): Jurisdiction {
  if (jurisdiction === undefined || jurisdiction === null || jurisdiction === "global") return "global";
  if (jurisdiction === "eu" || jurisdiction === "fedramp") return jurisdiction;
  throw coded("PREMIER_E_CDE_UNKNOWN_JURISDICTION", `unsupported jurisdiction "${String(jurisdiction)}"`);
}

/**
 * Fail-closed jurisdictional R2 bucket resolver (ADR-0007 §2.2, ADR-0021 §2.2, Wire Spec §4.3).
 * NEVER falls back to global `PREMIER_BLOBS` for `"eu"` or `"fedramp"` Cells.
 */
export function resolveJurisdictionalBucket(
  env: Record<string, unknown>,
  jurisdiction?: string | null,
): { jurisdictionLabel: Jurisdiction; bucketName: string; bucket: R2BucketLike } {
  const jurisdictionLabel = normalizeJurisdiction(jurisdiction);
  const bucketName =
    jurisdictionLabel === "eu"
      ? "PREMIER_BLOBS_EU"
      : jurisdictionLabel === "fedramp"
        ? "PREMIER_BLOBS_FEDRAMP"
        : "PREMIER_BLOBS";
  const bucket = env[bucketName] as R2BucketLike | undefined;
  if (!bucket || typeof bucket.put !== "function" || typeof bucket.get !== "function" || typeof bucket.delete !== "function") {
    throw coded(
      "PREMIER_E_JURISDICTION_BUCKET_MISSING",
      `jurisdiction "${jurisdictionLabel}" requires R2 binding "${bucketName}" (fail-closed; global fallback is forbidden)`,
    );
  }
  return { jurisdictionLabel, bucketName, bucket };
}

/** Generate a time-ordered RFC 9562 UUIDv7 (unique never-reused `blob_id`). */
export function generateUuidV7(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const ts = BigInt(Math.max(0, Math.trunc(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC 4122/9562
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Rejects path-traversal or control characters in an execution id so spillover keys stay confined to `<executionId>/`. */
export function assertValidExecutionId(executionId: string): void {
  if (typeof executionId !== "string" || executionId.length === 0 || executionId.includes("/") || executionId.includes("\\") || executionId.includes("\0") || executionId.includes("..")) {
    throw coded("PREMIER_E_INVALID_EXECUTION_ID", `invalid executionId "${String(executionId)}"`);
  }
}

export function createR2BlobStore(bucket: R2BucketLike, opts: { prefix?: string; writeOnce?: boolean } = {}): CheckpointBlobStore {
  const p = opts.prefix ?? "";
  return {
    put: async (key, bytes, meta) => {
      const putOpts: { customMetadata?: Record<string, string>; sha256?: string; onlyIf?: { etagDoesNotMatch?: string } } = {};
      if (meta?.sha256) {
        putOpts.sha256 = meta.sha256;
        putOpts.customMetadata = { sha256: meta.sha256 };
      }
      if (opts.writeOnce || meta?.ifNoneMatch) {
        putOpts.onlyIf = { etagDoesNotMatch: "*" };
      }
      await bucket.put(p + key, bytes, Object.keys(putOpts).length ? putOpts : undefined);
    },
    get: async (key, expectedBytes) => {
      const obj = await bucket.get(p + key);
      if (obj?.size !== undefined && expectedBytes !== undefined && obj.size !== expectedBytes) {
        throw coded("PREMIER_E_SPILLOVER_INTEGRITY", `R2 object "${key}" has ${obj.size} bytes, expected ${expectedBytes}`);
      }
      return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
    },
    delete: (key) => bucket.delete(p + key),
  };
}

/** For tests and local development: blobs in a Map, copied in and out so a caller cannot change what is stored. */
export function createInMemoryBlobStore(): CheckpointBlobStore & { keys(): string[]; readonly size: number; putCount: number } {
  const m = new Map<string, Uint8Array>();
  let puts = 0;
  return {
    put: async (k, b, meta) => {
      if (meta?.ifNoneMatch && m.has(k)) throw coded("PREMIER_E_SPILLOVER_EXISTS", `blob "${k}" already exists`);
      puts++;
      m.set(k, b.slice());
    },
    get: async (k) => m.get(k)?.slice() ?? null,
    delete: async (k) => void m.delete(k),
    keys: () => [...m.keys()],
    get size() {
      return m.size;
    },
    get putCount() {
      return puts;
    },
    set putCount(v: number) {
      puts = v;
    },
  };
}

export async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await sha256Bytes(bytes);
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Normalize a cell ID to lowercase hex (32 or 64 hex chars per Wire Spec §4.1). */
export async function normalizeCellIdHex(cellId: string): Promise<string> {
  const lower = cellId.toLowerCase();
  if (/^[0-9a-f]{32}([0-9a-f]{32})?$/.test(lower)) return lower;
  return sha256Hex(TE.encode(cellId));
}

/**
 * Build the immutable AES-256-GCM AAD per Wire Spec §4.2:
 * `PCDE-AAD-v1 (11 B) || uint16_be(cellIdLen) || cellIdHex || uint16_be(blobKeyLen) || blobKey || uint16_be(0x0001) || uint16_be(kid)`.
 */
export function buildSpilloverAad(cellIdHex: string, blobKey: string, kid: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(kid) || kid < 0 || kid > 0xffff) throw coded("PREMIER_E_SPILLOVER_BAD_KID", `invalid kid ${kid}`);
  const cellBytes = TE.encode(cellIdHex);
  const keyBytes = TE.encode(blobKey);
  const out = new Uint8Array(new ArrayBuffer(AAD_DOMAIN.byteLength + 2 + cellBytes.byteLength + 2 + keyBytes.byteLength + 4));
  const dv = new DataView(out.buffer);
  let p = 0;
  out.set(AAD_DOMAIN, p);
  p += AAD_DOMAIN.byteLength;
  dv.setUint16(p, cellBytes.byteLength, false);
  p += 2;
  out.set(cellBytes, p);
  p += cellBytes.byteLength;
  dv.setUint16(p, keyBytes.byteLength, false);
  p += 2;
  out.set(keyBytes, p);
  p += keyBytes.byteLength;
  dv.setUint16(p, 0x0001, false); // immutable CDE format version 0x0001
  p += 2;
  dv.setUint16(p, kid, false);
  return out;
}

/** Derive the per-blob 256-bit AES-GCM subkey via HKDF-SHA256 (Wire Spec §4.1). */
export async function deriveBlobEncryptionKey(
  dekBytes: Uint8Array,
  cellIdBytes: Uint8Array,
  jurisdictionLabel: Jurisdiction,
  blobId: string,
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey("raw", toArrayBufferView(dekBytes), "HKDF", false, ["deriveKey"]);
  const info = TE.encode(`premier-cde:v1:r2-blob:${jurisdictionLabel}:${blobId}`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: toArrayBufferView(cellIdBytes), info: toArrayBufferView(info) },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Compute `content_hmac = HMAC-SHA256(k_do_cas, sha256Raw)` for intra-Cell content deduplication (Wire Spec §4.1). */
export async function computeContentHmac(casKeyBytes: Uint8Array, sha256Raw: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", toArrayBufferView(casKeyBytes), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, toArrayBufferView(sha256Raw)));
}

async function resolveCasKey(enc: SpilloverEncryptionContext, cellIdBytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (enc.casKey) return toArrayBufferView(enc.casKey);
  const dek = enc.keys[enc.activeKid];
  if (!dek || dek.byteLength === 0) throw coded("PREMIER_E_SPILLOVER_MISSING_KEY", `missing active DEK for kid ${enc.activeKid}`);
  const baseKey = await crypto.subtle.importKey("raw", toArrayBufferView(dek), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: toArrayBufferView(cellIdBytes), info: toArrayBufferView(TE.encode("premier-cde:v1:do-cas")) },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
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

/** True iff `b` is a Premier-CDE envelope carrying `FLAG_DEFLATE`. */
export const isDeflatedEnvelope = (b: BinaryLike): boolean => {
  const u = asBytes(b);
  return u.length > 4 && MAGIC.every((m, i) => u[i] === m) && (u[3] & FLAG_DEFLATE) !== 0;
};

export function isEncryptedSpilloverRef(r: SpilloverRef): r is EncryptedSpilloverRef {
  return "v" in r && r.v === 1 && r.alg === "AES-256-GCM";
}

function isSafeBlobKey(key: string): boolean {
  return typeof key === "string" && key.length > 0 && !key.includes("\\") && !key.includes("\0") && !key.split("/").includes("..");
}

function refOf(blob: BinaryLike, expectedKeyPrefix?: string): { ref: SpilloverRef; outerFlags: number } | null {
  const u = asBytes(blob);
  if (!isSpilloverPointer(u)) return null;
  const outerFlags = u[3];
  if ((outerFlags & FLAG_DEFLATE) !== 0) throw coded("PREMIER_E_CDE_BAD_FLAGS", "spillover pointer envelope must never set FLAG_DEFLATE");
  const t = tagOf(cdeDecode(u, "STORAGE_LOCAL"));
  const raw = t?.[0] === SPILLOVER_TAG ? (t[1] as Record<string, unknown> | null) : null;
  if (!raw || typeof raw !== "object") {
    throw coded("PREMIER_E_SPILLOVER_BAD_REF", "the spillover pointer is malformed or names a blob outside its execution");
  }
  if (raw.v === 1 && raw.alg === "AES-256-GCM") {
    const iv = raw.iv;
    const sha = raw.sha256;
    const ok =
      iv instanceof Uint8Array &&
      iv.byteLength === 12 &&
      sha instanceof Uint8Array &&
      sha.byteLength === 32 &&
      typeof raw.key === "string" &&
      isSafeBlobKey(raw.key) &&
      typeof raw.bucket === "string" &&
      raw.bucket.length > 0 &&
      Number.isSafeInteger(raw.rawBytes) &&
      (raw.rawBytes as number) > 0 &&
      Number.isSafeInteger(raw.compressedBytes) &&
      (raw.compressedBytes as number) > 0 &&
      (raw.kid === undefined || (Number.isInteger(raw.kid) && (raw.kid as number) >= 0 && (raw.kid as number) <= 0xffff));
    if (!ok) throw coded("PREMIER_E_SPILLOVER_BAD_REF", "the encrypted spillover pointer failed schema validation");
    const r = raw as EncryptedSpilloverRef;
    return { ref: r, outerFlags };
  }
  const r = raw as LegacySpilloverRef;
  const ok =
    typeof r.key === "string" &&
    typeof r.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(r.sha256) &&
    Number.isSafeInteger(r.bytes) &&
    r.bytes >= 0 &&
    isSafeBlobKey(r.key) &&
    (expectedKeyPrefix === undefined || (r.key.startsWith(expectedKeyPrefix) && r.key.length > expectedKeyPrefix.length));
  if (!ok) throw coded("PREMIER_E_SPILLOVER_BAD_REF", "the spillover pointer is malformed or names a blob outside its execution");
  return { ref: r, outerFlags };
}

/**
 * Apply the ADR-0007 / Wire Spec §1.3 compression + spillover pipeline.
 */
export async function spillIfNeeded(
  blob: Uint8Array,
  store: CheckpointBlobStore,
  opts: {
    executionId: string;
    thresholdBytes: number;
    rawThresholdBytes?: number;
    keyPrefix?: string;
    compress?: boolean;
    compressThresholdBytes?: number;
    encryption?: SpilloverEncryptionContext;
    dedup?: SpilloverDedupHooks;
    nowMs?: number;
    /** Checked BEFORE any PENDING insert or R2 upload (e.g., per-execution spilled-bytes breaker). */
    onBeforeUpload?: (storedBytes: number) => void;
    onBeforePut?: (key: string) => void;
    onSpilled?: (info: { key: string; blobId?: string; rawBytes: number; storedBytes: number; deduplicated: boolean }) => void;
  },
): Promise<Uint8Array> {
  if (isSpilloverPointer(blob)) throw coded("PREMIER_E_SPILLOVER_FORGED", "a checkpoint that is itself a spillover pointer cannot be spilled");

  const useCompression = opts.compress ?? Boolean(opts.encryption);
  const rawThreshold = opts.rawThresholdBytes ?? DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES;
  const compressThreshold = opts.compressThresholdBytes ?? DEFAULT_INLINE_COMPRESS_THRESHOLD;
  const isCdeEnvelope = blob.byteLength >= 4 && MAGIC.every((m, i) => blob[i] === m);

  // Step 1: Inline deflate-raw for compressible envelopes > 4 KiB (Wire Spec §1.3).
  let candidate = blob;
  let compressedBody: Uint8Array | null = null;
  if (useCompression && isCdeEnvelope && (blob[3] & FLAG_DEFLATE) === 0 && blob.byteLength - 4 > compressThreshold) {
    const rawPayload = blob.subarray(4);
    const deflated = await deflateRawStream(rawPayload);
    if (deflated.byteLength < rawPayload.byteLength * DEFAULT_COMPRESS_KEEP_RATIO) {
      compressedBody = deflated;
      const framed = new Uint8Array(4 + deflated.byteLength);
      framed.set(MAGIC, 0);
      framed[3] = blob[3] | FLAG_DEFLATE;
      framed.set(deflated, 4);
      candidate = framed;
    }
  }

  // Step 2: Check post-compression threshold and 4 MiB raw ceiling.
  const mustSpill = candidate.byteLength > opts.thresholdBytes || (useCompression && blob.byteLength > rawThreshold);
  if (!mustSpill) return candidate;

  assertValidExecutionId(opts.executionId);

  // Step 3a: Encrypted ADR-0007 v4 spillover path (HKDF + AES-256-GCM + immutable AAD + UUIDv7 + race-safe dedup).
  if (opts.encryption) {
    const enc = opts.encryption;
    const jurisdictionLabel = normalizeJurisdiction(enc.jurisdiction);
    const cellIdHex = await normalizeCellIdHex(enc.cellId);
    const cellIdBytes = hexToBytes(cellIdHex);
    const expectedKeyPrefix = `${jurisdictionLabel}/${cellIdHex}/`;
    const dek = enc.keys[enc.activeKid];
    if (!dek || dek.byteLength === 0) throw coded("PREMIER_E_SPILLOVER_MISSING_KEY", `missing active DEK for kid ${enc.activeKid}`);

    const rawPayload = isCdeEnvelope ? blob.subarray(4) : blob;
    const hasCycles = isCdeEnvelope && (blob[3] & FLAG_CYCLES) !== 0;
    const sha256Raw = await sha256Bytes(rawPayload);
    const toEncrypt = compressedBody ?? (await deflateRawStream(rawPayload));

    // Intra-Cell key-version-isolated content dedup (ADR-0007 §2.2), scoped to expectedKeyPrefix.
    const casKey = await resolveCasKey(enc, cellIdBytes);
    const contentHmac = await computeContentHmac(casKey, sha256Raw);
    if (opts.dedup) {
      const hit = opts.dedup.claimActiveByHmac(contentHmac, sha256Raw, enc.activeKid, expectedKeyPrefix);
      if (hit) {
        const ptrObj: EncryptedSpilloverRef = {
          v: 1,
          iv: hit.iv,
          alg: "AES-256-GCM",
          key: hit.r2Key,
          bucket: enc.bucketName,
          sha256: sha256Raw,
          rawBytes: rawPayload.byteLength,
          compressedBytes: hit.compressedBytes,
          kid: enc.activeKid,
        };
        const ptr = cdeEncode(new Tagged(SPILLOVER_TAG, ptrObj), "STORAGE_LOCAL");
        if (hasCycles) ptr[3] |= FLAG_CYCLES;
        opts.onSpilled?.({ key: hit.r2Key, blobId: hit.blobId, rawBytes: rawPayload.byteLength, storedBytes: 0, deduplicated: true });
        return ptr;
      }
    }

    // Check pre-upload budget BEFORE inserting PENDING or uploading to R2 (prevents leaked blobs on breaker trip).
    const ciphertextLen = toEncrypt.byteLength + 16;
    opts.onBeforeUpload?.(ciphertextLen);

    const blobId = generateUuidV7(opts.nowMs);
    const blobKey = `${expectedKeyPrefix}${blobId}`;
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const kBlob = await deriveBlobEncryptionKey(dek, cellIdBytes, jurisdictionLabel, blobId);
    const aad = buildSpilloverAad(cellIdHex, blobKey, enc.activeKid);
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toArrayBufferView(iv), additionalData: aad },
        kBlob,
        toArrayBufferView(toEncrypt),
      ),
    );

    opts.dedup?.recordPending({
      blobId,
      r2Key: blobKey,
      contentHmac,
      contentSha256: sha256Raw,
      iv,
      compressedBytes: toEncrypt.byteLength,
      byteLength: ciphertext.byteLength,
      kid: enc.activeKid,
    });
    opts.onBeforePut?.(blobKey);
    await store.put(blobKey, ciphertext, { byteLength: ciphertext.byteLength, ifNoneMatch: true });

    let finalMeta: ClaimedBlobMeta = { blobId, r2Key: blobKey, compressedBytes: toEncrypt.byteLength, iv, deduplicated: false };
    if (opts.dedup) {
      finalMeta = opts.dedup.promoteActive({
        blobId,
        r2Key: blobKey,
        contentHmac,
        contentSha256: sha256Raw,
        iv,
        compressedBytes: toEncrypt.byteLength,
        byteLength: ciphertext.byteLength,
        kid: enc.activeKid,
        expectedKeyPrefix,
      });
    }

    const ptrObj: EncryptedSpilloverRef = {
      v: 1,
      iv: finalMeta.iv,
      alg: "AES-256-GCM",
      key: finalMeta.r2Key,
      bucket: enc.bucketName,
      sha256: sha256Raw,
      rawBytes: rawPayload.byteLength,
      compressedBytes: finalMeta.compressedBytes,
      kid: enc.activeKid,
    };
    const ptr = cdeEncode(new Tagged(SPILLOVER_TAG, ptrObj), "STORAGE_LOCAL");
    if (hasCycles) ptr[3] |= FLAG_CYCLES;
    opts.onSpilled?.({
      key: finalMeta.r2Key,
      blobId: finalMeta.blobId,
      rawBytes: rawPayload.byteLength,
      storedBytes: ciphertext.byteLength,
      deduplicated: finalMeta.deduplicated,
    });
    return ptr;
  }

  // Step 3b: Legacy unencrypted spillover path (when no encryption context is configured).
  opts.onBeforeUpload?.(candidate.byteLength);
  const sha256 = await sha256Hex(candidate);
  const key = `${opts.keyPrefix ?? ""}${opts.executionId}/${generateUuidV7(opts.nowMs)}`;
  opts.onBeforePut?.(key);
  await store.put(key, candidate, { sha256, byteLength: candidate.byteLength });
  opts.onSpilled?.({ key, rawBytes: blob.byteLength, storedBytes: candidate.byteLength, deduplicated: false });
  return cdeEncode(new Tagged(SPILLOVER_TAG, { key, sha256, bytes: candidate.byteLength } satisfies LegacySpilloverRef), "STORAGE_LOCAL");
}

/**
 * The checkpoint bytes a row stands for: `blob` itself (streaming-inflated with a hard 4 MiB ceiling if `FLAG_DEFLATE` is set),
 * or the verified (and decrypted + streaming-inflated) bytes its `Tag 40966` pointer names.
 */
export async function hydrateIfSpilled(
  blob: BinaryLike,
  store: CheckpointBlobStore | undefined,
  maxSpilloverBytes: number,
  expectedKeyPrefix?: string,
  encryption?: SpilloverEncryptionContext,
  /** Reserve at least this many bytes before a fetch or retaining inflated chunks. */
  reserve?: (bytes: number) => void,
): Promise<Uint8Array> {
  const u = asBytes(blob);
  const parsed = refOf(u, expectedKeyPrefix);
  if (!parsed) {
    reserve?.(u.byteLength);
    // Inline compressed envelope: strict 4 MiB ADR-0007/0021 zip-bomb ceiling (never raised to 16 MiB!).
    if (isDeflatedEnvelope(u)) {
      const inlineCap = Math.min(DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES, maxSpilloverBytes);
      const inflated = await inflateRawBounded(u.subarray(4), inlineCap, reserve && ((n) => reserve(n + 4)));
      const out = new Uint8Array(4 + inflated.byteLength);
      out.set(MAGIC, 0);
      out[3] = u[3] & ~FLAG_DEFLATE;
      out.set(inflated, 4);
      return out;
    }
    return u;
  }

  const { ref, outerFlags } = parsed;
  if (isEncryptedSpilloverRef(ref)) {
    if (!encryption) throw coded("PREMIER_E_SPILLOVER_KEY_REQUIRED", `spilled checkpoint "${ref.key}" is encrypted and requires encryption context`);
    const jurisdictionLabel = normalizeJurisdiction(encryption.jurisdiction);
    const cellIdHex = await normalizeCellIdHex(encryption.cellId);
    const expectedPrefix = `${jurisdictionLabel}/${cellIdHex}/`;
    // Wire Spec §4.3 Step 2: Scope Check BEFORE any R2 GET!
    if (ref.bucket !== encryption.bucketName || !ref.key.startsWith(expectedPrefix) || ref.key.length <= expectedPrefix.length) {
      throw coded(
        "PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION",
        `spillover pointer "${ref.bucket}:${ref.key}" violates scope "${encryption.bucketName}:${expectedPrefix}*"`,
      );
    }
    if (!store) throw coded("PREMIER_E_SPILLOVER_STORE_REQUIRED", `checkpoint "${ref.key}" was spilled, and this runtime has no blobStore`);
    if (ref.rawBytes > maxSpilloverBytes) {
      throw coded("PREMIER_E_SPILLOVER_TOO_LARGE", `checkpoint "${ref.key}" is ${ref.rawBytes} bytes, over maxSpilloverBytes ${maxSpilloverBytes}`);
    }
    const blobId = ref.key.slice(expectedPrefix.length);
    if (!blobId || blobId.includes("/")) {
      throw coded("PREMIER_E_CDE_SPILLOVER_SCOPE_VIOLATION", `malformed blobId in spillover key "${ref.key}"`);
    }
    // Step 3: Fetch ciphertext and verify exact ciphertext length = compressedBytes + 16 (GCM tag).
    reserve?.(Math.max(ref.rawBytes + 4, ref.compressedBytes + 16));
    const ciphertext = await store.get(ref.key, ref.compressedBytes + 16);
    if (!ciphertext) throw coded("PREMIER_E_SPILLOVER_MISSING", `spilled checkpoint "${ref.key}" is not in the blob store`);
    if (ciphertext.byteLength !== ref.compressedBytes + 16) {
      throw coded("PREMIER_E_CDE_DECRYPT_FAILED", `ciphertext length ${ciphertext.byteLength} != expected ${ref.compressedBytes + 16}`);
    }
    // Step 4: Derive K_blob for pointer's kid, construct immutable AAD, decrypt AES-256-GCM.
    const kid = ref.kid ?? encryption.activeKid;
    const dek = encryption.keys[kid];
    if (!dek || dek.byteLength === 0) throw coded("PREMIER_E_CDE_DECRYPT_FAILED", `missing DEK for kid ${kid}`);
    const cellIdBytes = hexToBytes(cellIdHex);
    const kBlob = await deriveBlobEncryptionKey(dek, cellIdBytes, jurisdictionLabel, blobId);
    const aad = buildSpilloverAad(cellIdHex, ref.key, kid);
    let compressed: Uint8Array;
    try {
      compressed = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: toArrayBufferView(ref.iv), additionalData: aad },
          kBlob,
          toArrayBufferView(ciphertext),
        ),
      );
    } catch {
      throw coded("PREMIER_E_CDE_DECRYPT_FAILED", `AES-256-GCM authentication failed for "${ref.key}"`);
    }
    // Step 5: Stream-inflate with hard cap min(pointer.rawBytes, maxSpilloverBytes) and assert exact length.
    const cap = Math.min(ref.rawBytes, maxSpilloverBytes);
    const rawPayload = await inflateRawBounded(compressed, cap);
    if (rawPayload.byteLength !== ref.rawBytes) {
      throw coded("PREMIER_E_CDE_SHA256_MISMATCH", `inflated length ${rawPayload.byteLength} != pointer rawBytes ${ref.rawBytes}`);
    }
    // Step 6: Constant-time SHA-256 equality check.
    const actualSha = await sha256Bytes(rawPayload);
    if (!constantTimeEqual(actualSha, ref.sha256)) {
      throw coded("PREMIER_E_CDE_SHA256_MISMATCH", `spilled checkpoint "${ref.key}" SHA-256 mismatch`);
    }
    // Step 7: Reconstruct uncompressed Premier-CDE envelope preserving FLAG_CYCLES from outerFlags.
    const out = new Uint8Array(4 + rawPayload.byteLength);
    out.set(MAGIC, 0);
    out[3] = outerFlags & FLAG_CYCLES;
    out.set(rawPayload, 4);
    return out;
  }

  // Legacy unencrypted spillover pointer.
  if (!store) throw coded("PREMIER_E_SPILLOVER_STORE_REQUIRED", `checkpoint "${ref.key}" was spilled, and this runtime has no blobStore`);
  if (ref.bytes > maxSpilloverBytes) throw coded("PREMIER_E_SPILLOVER_TOO_LARGE", `checkpoint "${ref.key}" is ${ref.bytes} bytes, over maxSpilloverBytes ${maxSpilloverBytes}`);
  reserve?.(ref.bytes);
  const bytes = await store.get(ref.key, ref.bytes);
  if (!bytes) throw coded("PREMIER_E_SPILLOVER_MISSING", `spilled checkpoint "${ref.key}" is not in the blob store`);
  if (bytes.byteLength !== ref.bytes || (await sha256Hex(bytes)) !== ref.sha256) {
    throw coded("PREMIER_E_SPILLOVER_INTEGRITY", `spilled checkpoint "${ref.key}" does not match the SHA-256 its pointer recorded`);
  }
  if (isDeflatedEnvelope(bytes)) {
    const inflated = await inflateRawBounded(bytes.subarray(4), maxSpilloverBytes, reserve && ((n) => reserve(n + 4)));
    const out = new Uint8Array(4 + inflated.byteLength);
    out.set(MAGIC, 0);
    out[3] = bytes[3] & ~FLAG_DEFLATE;
    out.set(inflated, 4);
    return out;
  }
  return bytes;
}

/** The blob-store key a row points to, or null for an inline row (for garbage collection). */
export function extractSpilloverKey(blob: BinaryLike | null | undefined, expectedKeyPrefix?: string): string | null {
  try {
    return blob ? (refOf(blob, expectedKeyPrefix)?.ref.key ?? null) : null;
  } catch {
    return null;
  }
}
