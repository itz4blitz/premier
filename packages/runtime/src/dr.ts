// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0025: Disaster Recovery (PITR Safe-Mode Quarantine), TenantKeyRegistry with >=37d DECRYPT_ONLY
// key rotation & pre-retirement min_active_kid barrier, <60s GDPR Article 17 crypto-shredding +
// 4-step fenced physical scrub, and ML-DSA-65 (NIST FIPS 204) signed RFC 8785 JCS Erasure Certificates.
// Pure Web APIs only (runs identically on Cloudflare Workers / workerd and Node 24+).

import type { DoStorageAdapter } from "./schema.ts";
import { beginPurge, count, incomplete, purgeInventory, PURGE_DDL } from "./dr-purge.ts";
export { RestoreCoordinator, type RestoreProvider, type RestoreReview, type RecoveryOptions } from "./dr-recovery.ts";
import { importSigningPublicKey, sha256Hex } from "./crypto.ts";
import { canonicalizeJcs, type ReplayRecord } from "./replay.ts";
import { normalizeJurisdiction, type CheckpointBlobStore, type Jurisdiction } from "./spillover.ts";

const TE = new TextEncoder();

export const PITR_RETENTION_FLOOR_MS = 31 * 86_400_000; // 31 days (30d DO PITR + 24h margin)
export const KEY_ROTATION_RETENTION_FLOOR_MS = 37 * 86_400_000; // 37 days (30d PITR + 7d rekey buffer)
export const MAX_ISOLATE_KEY_CACHE_TTL_MS = 30_000; // <= 30s volatile RAM cache (ADR-0025 §2.2)

export type TenantLifecycleState = "ACTIVE" | "SHREDDING" | "SHREDDED";
export type KeyVersionState = "ACTIVE" | "DECRYPT_ONLY" | "RETIRED" | "SHREDDED";
export type CellOpMode = "ACTIVE" | "RESTORED_PAUSED" | "SHREDDING" | "SHREDDED";

function drErr(code: string, message: string, httpStatus?: number, retryable?: boolean): Error {
  return Object.assign(new Error(`${code}: ${message}`), {
    code,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  });
}

function toBytes(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof input === "string") {
    const enc = TE.encode(input);
    const out = new Uint8Array(new ArrayBuffer(enc.byteLength));
    out.set(enc);
    return out;
  }
  const out = new Uint8Array(new ArrayBuffer(input.byteLength));
  out.set(input);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(new ArrayBuffer(len));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function uint32Be(n: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, n >>> 0, false);
  return new Uint8Array(buf);
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) {
    throw drErr("PREMIER_E_DR_FORMAT", "Invalid base64url encoding");
  }
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function assertNonEmptyId(val: unknown, label: string): string {
  if (typeof val !== "string" || val.trim().length === 0 || /[\x00-\x1f\x7f]/.test(val)) {
    throw drErr("PREMIER_E_DR_INVALID_INPUT", `${label} must be a non-empty printable string`);
  }
  return val;
}

function assertFiniteMs(val: unknown, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw drErr("PREMIER_E_DR_INVALID_INPUT", `${label} must be a finite non-negative millisecond timestamp`);
  }
  return Math.floor(val);
}

async function hkdfSha256Bits(ikm: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, 256);
  return new Uint8Array(bits);
}

// --- 1. Revocable Per-Tenant HKDF-SHA256 Key Hierarchy (ADR-0025 §2.2 & ADR-0013 §2.5) ---

/**
 * Derive revocable per-tenant KEK:
 * `k_tenant_kek(tenant) := HKDF-SHA256(ikm = K_master, salt = tenant_salt || UTF8(tenantId), info = "premier:v3:tenant-kek:" || jurisdiction)`
 */
export async function deriveTenantKek(
  masterKey: Uint8Array | string,
  tenantSalt: Uint8Array,
  tenantId: string,
  jurisdiction: Jurisdiction = "global",
): Promise<Uint8Array<ArrayBuffer>> {
  const ikm = toBytes(masterKey);
  if (ikm.byteLength < 32) throw drErr("PREMIER_E_DR_KEY", "masterKey must be at least 32 bytes (256-bit)");
  if (!(tenantSalt instanceof Uint8Array) || tenantSalt.byteLength < 32) {
    throw drErr("PREMIER_E_DR_SALT", "tenantSalt must be a 256-bit (32-byte) Uint8Array");
  }
  assertNonEmptyId(tenantId, "tenantId");
  const jur = normalizeJurisdiction(jurisdiction);
  const tidBytes = TE.encode(tenantId);
  const salt = concatBytes(uint32Be(tenantSalt.byteLength), tenantSalt, uint32Be(tidBytes.byteLength), tidBytes);
  const info = toBytes(`premier:v3:tenant-kek:${jur}`);
  return hkdfSha256Bits(ikm, salt, info);
}

export type TenantSubkeyPurpose = "blob-dek" | "replay-key" | "redacted-pii";

/**
 * Derive domain-separated versioned per-tenant subkey (`k_dek`, `k_replay`, `k_pii`):
 * `k_sub(tenant, ver) := HKDF-SHA256(ikm = k_tenant_kek, salt = uint32be(ver), info = "premier:v3:" || purpose || ":" || UTF8(tenantId))`
 */
export async function deriveTenantSubkey(
  tenantKek: Uint8Array,
  version: number,
  purpose: TenantSubkeyPurpose,
  tenantId: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!(tenantKek instanceof Uint8Array) || tenantKek.byteLength < 32) {
    throw drErr("PREMIER_E_DR_KEY", "tenantKek must be a 32-byte Uint8Array");
  }
  if (!Number.isSafeInteger(version) || version < 1 || version > 0xffff_ffff) {
    throw drErr("PREMIER_E_DR_KEY_VERSION", "version must be a positive uint32 integer");
  }
  assertNonEmptyId(tenantId, "tenantId");
  return hkdfSha256Bits(toBytes(tenantKek), uint32Be(version), toBytes(`premier:v3:${purpose}:${tenantId}`));
}

/**
 * Derive optional single-subject PII subkey for `< 2s` single-subject erasure inside multi-tenant Cells (ADR-0025 §2.2).
 */
export async function deriveSubjectPiiKey(
  tenantKek: Uint8Array,
  subjectSalt: Uint8Array,
  version: number,
  tenantId: string,
  subjectId: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!(subjectSalt instanceof Uint8Array) || subjectSalt.byteLength < 32) {
    throw drErr("PREMIER_E_DR_SALT", "subjectSalt must be a 256-bit (32-byte) Uint8Array");
  }
  assertNonEmptyId(tenantId, "tenantId");
  assertNonEmptyId(subjectId, "subjectId");
  const basePii = await deriveTenantSubkey(tenantKek, version, "redacted-pii", tenantId);
  return hkdfSha256Bits(basePii, toBytes(subjectSalt), toBytes(`premier:v3:subject-pii:${tenantId}:${subjectId}`));
}

export type PlatformKeyDomain = "sealed-ref" | "idempotency" | "event-cap" | "cas";

/**
 * Derive domain-separated platform subkeys from `PREMIER_MASTER_KEY` / `WORKERD_CLUSTER_KEY` (ADR-0013 §2.5).
 */
export async function derivePlatformSubkey(
  masterKey: Uint8Array | string,
  domain: PlatformKeyDomain,
  scope?: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const ikm = toBytes(masterKey);
  if (ikm.byteLength < 32) throw drErr("PREMIER_E_DR_KEY", "masterKey must be at least 32 bytes (256-bit)");
  if (domain === "cas" && (!scope || scope.length === 0)) {
    throw drErr("PREMIER_E_DR_KEY", "cas subkey requires non-empty doId scope");
  }
  const infoStr = domain === "cas" ? `premier:kdf:v1:cas:${scope}` : `premier:kdf:v1:${domain}`;
  return hkdfSha256Bits(ikm, toBytes("premier:kdf:v1"), toBytes(infoStr));
}

export interface EncryptedPiiEnvelope {
  readonly v: 1;
  readonly kid: number;
  readonly subjectId?: string;
  readonly ivB64u: string;
  readonly ctB64u: string;
}

/** Envelope-encrypt a `Redacted<T>` PII payload using AES-256-GCM bound to `(tenantId, executionId, kid, subjectId?)`. */
export async function encryptPiiFrame(
  plaintext: Uint8Array | string,
  opts: {
    keyBytes: Uint8Array;
    kid: number;
    tenantId: string;
    executionId: string;
    subjectId?: string;
  },
): Promise<EncryptedPiiEnvelope> {
  assertNonEmptyId(opts.tenantId, "tenantId");
  assertNonEmptyId(opts.executionId, "executionId");
  if (!(opts.keyBytes instanceof Uint8Array) || opts.keyBytes.byteLength !== 32) {
    throw drErr("PREMIER_E_DR_KEY", "AES-256-GCM requires an exact 32-byte key");
  }
  if (opts.subjectId !== undefined && (typeof opts.subjectId !== "string" || opts.subjectId.length === 0)) {
    throw drErr("PREMIER_E_DR_INVALID_INPUT", "subjectId must be a non-empty string when provided");
  }
  if (!Number.isSafeInteger(opts.kid) || opts.kid < 1) throw drErr("PREMIER_E_DR_KEY_VERSION", "Invalid kid");
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  const aad = toBytes(
    JSON.stringify([1, opts.tenantId, opts.executionId, opts.kid, opts.subjectId !== undefined ? 1 : 0, opts.subjectId ?? ""]),
  );
  const aesKey = await crypto.subtle.importKey("raw", toBytes(opts.keyBytes), "AES-GCM", false, ["encrypt"]);
  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, aesKey, toBytes(plaintext));
  return {
    v: 1,
    kid: opts.kid,
    ...(opts.subjectId !== undefined ? { subjectId: opts.subjectId } : {}),
    ivB64u: toBase64Url(iv),
    ctB64u: toBase64Url(new Uint8Array(ctBuf)),
  };
}

/** Decrypt a `Redacted<T>` PII envelope; fails cryptographically after key rotation retirement or GDPR crypto-shredding. */
export async function decryptPiiFrame(
  envelope: EncryptedPiiEnvelope,
  opts: {
    keyBytes: Uint8Array;
    tenantId: string;
    executionId: string;
    subjectId?: string;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  if (!envelope || envelope.v !== 1 || !Number.isSafeInteger(envelope.kid) || envelope.kid < 1) {
    throw drErr("PREMIER_E_PII_ENVELOPE", "Malformed encrypted PII envelope");
  }
  if (!(opts.keyBytes instanceof Uint8Array) || opts.keyBytes.byteLength !== 32) {
    throw drErr("PREMIER_E_DR_KEY", "AES-256-GCM requires an exact 32-byte key");
  }
  if (opts.subjectId !== undefined && (typeof opts.subjectId !== "string" || opts.subjectId.length === 0)) {
    throw drErr("PREMIER_E_DR_INVALID_INPUT", "subjectId must be a non-empty string when provided");
  }
  if (envelope.subjectId !== opts.subjectId) {
    throw drErr("PREMIER_E_PII_AAD_MISMATCH", "PII envelope subjectId mismatch");
  }
  const iv = fromBase64Url(envelope.ivB64u);
  const ct = fromBase64Url(envelope.ctB64u);
  if (iv.byteLength !== 12 || ct.byteLength < 16) {
    throw drErr("PREMIER_E_PII_ENVELOPE", "Invalid AES-GCM IV or ciphertext length");
  }
  const aad = toBytes(
    JSON.stringify([1, opts.tenantId, opts.executionId, envelope.kid, opts.subjectId !== undefined ? 1 : 0, opts.subjectId ?? ""]),
  );
  const aesKey = await crypto.subtle.importKey("raw", toBytes(opts.keyBytes), "AES-GCM", false, ["decrypt"]);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, aesKey, ct);
    return new Uint8Array(pt);
  } catch {
    throw drErr("PREMIER_E_PII_DECRYPT_FAILED", "Failed to decrypt PII frame (wrong/shredded key or AAD mismatch)");
  }
}

// --- 2. Volatile Isolate Key Cache (<= 30s TTL + EVICT_TENANT_KEYS Broadcast Barrier) ---

interface CachedKeyEntry {
  readonly key: Uint8Array<ArrayBuffer>;
  readonly expiresAtMs: number;
}

export class TenantKeyCache {
  readonly #ttlMs: number;
  readonly #entries = new Map<string, Map<string, CachedKeyEntry>>();

  constructor(ttlMs: number = MAX_ISOLATE_KEY_CACHE_TTL_MS) {
    const clamped = Number.isFinite(ttlMs) ? Math.floor(ttlMs) : MAX_ISOLATE_KEY_CACHE_TTL_MS;
    this.#ttlMs = Math.max(1, Math.min(MAX_ISOLATE_KEY_CACHE_TTL_MS, clamped));
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  get(tenantId: string, cacheKey: string, nowMs: number): Uint8Array<ArrayBuffer> | undefined {
    const byTenant = this.#entries.get(tenantId);
    if (!byTenant) return undefined;
    const hit = byTenant.get(cacheKey);
    if (!hit) return undefined;
    if (!Number.isFinite(nowMs) || nowMs >= hit.expiresAtMs) {
      hit.key.fill(0);
      byTenant.delete(cacheKey);
      if (byTenant.size === 0) this.#entries.delete(tenantId);
      return undefined;
    }
    // Return a defensive copy so caller mutation/zeroing cannot corrupt cached bytes.
    const copy = new Uint8Array(new ArrayBuffer(hit.key.byteLength));
    copy.set(hit.key);
    return copy;
  }

  set(tenantId: string, cacheKey: string, keyBytes: Uint8Array, nowMs: number): void {
    const ts = assertFiniteMs(nowMs, "nowMs");
    let byTenant = this.#entries.get(tenantId);
    if (!byTenant) {
      byTenant = new Map();
      this.#entries.set(tenantId, byTenant);
    }
    const prev = byTenant.get(cacheKey);
    if (prev) prev.key.fill(0);
    const stored = new Uint8Array(new ArrayBuffer(keyBytes.byteLength));
    stored.set(keyBytes);
    byTenant.set(cacheKey, { key: stored, expiresAtMs: ts + this.#ttlMs });
  }

  /** `EVICT_TENANT_KEYS(tenantId)` barrier: zeroes all cached key material and removes the tenant immediately. */
  evictTenantKeys(tenantId: string): number {
    const byTenant = this.#entries.get(tenantId);
    if (!byTenant) return 0;
    let count = 0;
    for (const entry of byTenant.values()) {
      entry.key.fill(0);
      count++;
    }
    byTenant.clear();
    this.#entries.delete(tenantId);
    return count;
  }

  get size(): number {
    let total = 0;
    for (const m of this.#entries.values()) total += m.size;
    return total;
  }
}

// --- 3. TenantKeyRegistry (SQLite-Backed Regional DO) ---

export interface RestoreIntent {
  readonly restoreId: string;
  readonly tenantId: string;
  readonly cellId: string;
  readonly targetTs: number;
  readonly bookmark: string;
  readonly preRestoreBootEpoch: number;
  readonly createdAtMs: number;
  readonly appliedAtMs: number | null;
}

export interface TenantKeyVersionRecord {
  readonly version: number;
  readonly state: KeyVersionState;
  readonly salt: Uint8Array<ArrayBuffer>;
  readonly createdAtMs: number;
  readonly rotatedAtMs: number | null;
  readonly retainUntilMs: number | null;
}

export interface ColdBootCheckResult {
  readonly tenantId: string;
  readonly tenantState: TenantLifecycleState;
  readonly jurisdiction: Jurisdiction;
  readonly activeKeyVersion: number;
  readonly keyVersions: readonly TenantKeyVersionRecord[];
  readonly pendingRestore: RestoreIntent | null;
  /** A boot between arming and rewinding can consume the acknowledgement before storage is restored. */
  readonly lastAppliedRestore?: RestoreIntent;
}

export interface ShredApproval {
  readonly approverId: string;
  readonly roles: readonly string[];
  readonly tenantId: string;
  readonly approved: boolean;
  readonly expMs: number;
}

export interface ShredCellTarget {
  readonly cellId: string;
  readonly cellIdHex: string;
  enterShredFence(): Promise<unknown> | unknown;
  purgeAllData(): Promise<number> | number;
  /** Optional independent postcondition. A non-zero count prevents certification. */
  countRemainingRows?(): Promise<number> | number;
}

export interface Tier2SearchPurgeTarget {
  markTenantShredding?(tenantId: string): Promise<void> | void;
  deleteNamespace(tenantId: string): Promise<number>;
  countNamespace(tenantId: string): Promise<number>;
}

export interface ErasureCertificatePayload {
  readonly schemaVersion: "premier.erasure.v1";
  readonly tenantIdSha256: string;
  readonly jurisdiction: Jurisdiction;
  readonly keyFingerprintSha256: string;
  readonly cryptoShredDurationMs: number;
  readonly physicalPurge: {
    readonly cellsPurged: number;
    readonly rowsPurged: number;
    readonly r2ObjectsDeleted: number;
    readonly tier2VectorsDeleted: number;
    readonly residualCount: 0;
  };
  readonly issuedAtMs: number;
  readonly kid: string;
  readonly alg: "ML-DSA-65";
}

export interface SignedErasureCertificate extends ErasureCertificatePayload {
  readonly signatureB64u: string;
}

export interface TenantKeyRegistryClient {
  coldBootCheck(tenantId: string, cellId: string, nowMs: number): Promise<ColdBootCheckResult> | ColdBootCheckResult;
  markRestoreApplied(tenantId: string, cellId: string, restoreId: string, nowMs: number): Promise<void> | void;
  attestCellMinActiveKid(tenantId: string, cellId: string, minActiveKid: number, nowMs: number,
    fence?: { restoreId: string; activeKeyVersion: number }): Promise<void> | void;
}

const TKR_DDL = `
CREATE TABLE IF NOT EXISTS _premier_tkr_tenants (
  tenant_id               TEXT    PRIMARY KEY,
  jurisdiction            TEXT    NOT NULL,
  state                   TEXT    NOT NULL DEFAULT 'ACTIVE',
  active_key_version      INTEGER NOT NULL DEFAULT 1,
  erased_at_ms            INTEGER,
  key_fingerprint_sha256  TEXT,
  created_at_ms           INTEGER NOT NULL,
  updated_at_ms           INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS _premier_tkr_key_versions (
  tenant_id      TEXT    NOT NULL,
  version        INTEGER NOT NULL,
  state          TEXT    NOT NULL,
  salt_b64u      TEXT    NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  rotated_at_ms  INTEGER,
  retain_until_ms INTEGER,
  PRIMARY KEY (tenant_id, version)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS _premier_tkr_subject_salts (
  tenant_id     TEXT    NOT NULL,
  subject_id    TEXT    NOT NULL,
  state         TEXT    NOT NULL DEFAULT 'ACTIVE',
  salt_b64u     TEXT    NOT NULL,
  created_at_ms INTEGER NOT NULL,
  shredded_at_ms INTEGER,
  PRIMARY KEY (tenant_id, subject_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS _premier_tkr_restore_intents (
  tenant_id              TEXT    NOT NULL,
  cell_id                TEXT    NOT NULL,
  restore_id             TEXT    NOT NULL,
  target_ts              INTEGER NOT NULL,
  bookmark               TEXT    NOT NULL,
  pre_restore_boot_epoch INTEGER NOT NULL,
  created_at_ms          INTEGER NOT NULL,
  applied_at_ms          INTEGER,
  PRIMARY KEY (tenant_id, cell_id, restore_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS _premier_tkr_cell_attestations (
  tenant_id      TEXT    NOT NULL,
  cell_id        TEXT    NOT NULL,
  min_active_kid INTEGER NOT NULL,
  attested_at_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, cell_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS _premier_tkr_erasure_certs (
  tenant_id_sha256 TEXT    PRIMARY KEY,
  cert_json        TEXT    NOT NULL,
  issued_at_ms     INTEGER NOT NULL
) WITHOUT ROWID;
`;

export class TenantKeyRegistry implements TenantKeyRegistryClient {
  readonly #storage: DoStorageAdapter;
  readonly #caches = new Set<TenantKeyCache>();

  constructor(storage: DoStorageAdapter) {
    this.#storage = storage;
    this.#storage.exec(TKR_DDL);
    this.#storage.exec(PURGE_DDL);
  }

  /** Register an isolate key cache so rotations, retirements, and shreds broadcast `EVICT_TENANT_KEYS`. */
  registerCache(cache: TenantKeyCache): () => void {
    this.#caches.add(cache);
    return () => {
      this.#caches.delete(cache);
    };
  }

  #broadcastEvict(tenantId: string): number {
    let evicted = 0;
    for (const c of this.#caches) evicted += c.evictTenantKeys(tenantId);
    return evicted;
  }

  provisionTenant(
    tenantId: string,
    jurisdiction: Jurisdiction = "global",
    nowMs: number = Date.now(),
  ): { tenantId: string; jurisdiction: Jurisdiction; activeKeyVersion: number; salt: Uint8Array<ArrayBuffer> } {
    assertNonEmptyId(tenantId, "tenantId");
    const jur = normalizeJurisdiction(jurisdiction);
    const ts = assertFiniteMs(nowMs, "nowMs");

    const existing = this.#storage.get(
      `SELECT state, jurisdiction, active_key_version FROM _premier_tkr_tenants WHERE tenant_id = ?`,
      [tenantId],
    );
    if (existing) {
      if (existing.state !== "ACTIVE") {
        throw drErr("PREMIER_E_TENANT_SHREDDED", `Tenant "${tenantId}" is ${String(existing.state)} and cannot be re-provisioned`, 410);
      }
      if (existing.jurisdiction !== jur) {
        throw drErr("PREMIER_E_JURISDICTION_MISMATCH", `Tenant "${tenantId}" is pinned to "${String(existing.jurisdiction)}", not "${jur}"`, 403);
      }
      const ver = Number(existing.active_key_version);
      const kv = this.#storage.get(
        `SELECT salt_b64u FROM _premier_tkr_key_versions WHERE tenant_id = ? AND version = ?`,
        [tenantId, ver],
      );
      return {
        tenantId,
        jurisdiction: jur,
        activeKeyVersion: ver,
        salt: fromBase64Url(String(kv!.salt_b64u)),
      };
    }

    const salt = new Uint8Array(new ArrayBuffer(32));
    crypto.getRandomValues(salt);
    this.#storage.transactionSync(() => {
      this.#storage.run(
        `INSERT INTO _premier_tkr_tenants (tenant_id, jurisdiction, state, active_key_version, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'ACTIVE', 1, ?, ?)`,
        [tenantId, jur, ts, ts],
      );
      this.#storage.run(
        `INSERT INTO _premier_tkr_key_versions (tenant_id, version, state, salt_b64u, created_at_ms)
         VALUES (?, 1, 'ACTIVE', ?, ?)`,
        [tenantId, toBase64Url(salt), ts],
      );
    });
    return { tenantId, jurisdiction: jur, activeKeyVersion: 1, salt };
  }

  /**
   * Rotate `tenant_salt` to `activeKeyVersion + 1`, placing the prior version in `DECRYPT_ONLY`
   * with a mandatory `>= 37d` retention floor (30d PITR + 7d rekey buffer, ADR-0025 §2.1).
   */
  rotateTenantKey(
    tenantId: string,
    nowMs: number = Date.now(),
    retentionMs: number = KEY_ROTATION_RETENTION_FLOOR_MS,
  ): { previousVersion: number; activeKeyVersion: number; retainUntilMs: number } {
    assertNonEmptyId(tenantId, "tenantId");
    const ts = assertFiniteMs(nowMs, "nowMs");
    const floorMs = Math.max(KEY_ROTATION_RETENTION_FLOOR_MS, assertFiniteMs(retentionMs, "retentionMs"));

    const row = this.#storage.get(
      `SELECT state, active_key_version FROM _premier_tkr_tenants WHERE tenant_id = ?`,
      [tenantId],
    );
    if (!row) throw drErr("PREMIER_E_TENANT_NOT_FOUND", `Tenant "${tenantId}" not found`, 404);
    if (row.state !== "ACTIVE") {
      throw drErr("PREMIER_E_TENANT_SHREDDED", `Tenant "${tenantId}" is ${String(row.state)}`, 410);
    }

    const prevVer = Number(row.active_key_version);
    const nextVer = prevVer + 1;
    const retainUntilMs = ts + floorMs;
    const newSalt = new Uint8Array(new ArrayBuffer(32));
    crypto.getRandomValues(newSalt);

    this.#storage.transactionSync(() => {
      this.#storage.run(
        `UPDATE _premier_tkr_key_versions SET state = 'DECRYPT_ONLY', rotated_at_ms = ?, retain_until_ms = ?
         WHERE tenant_id = ? AND version = ?`,
        [ts, retainUntilMs, tenantId, prevVer],
      );
      this.#storage.run(
        `INSERT INTO _premier_tkr_key_versions (tenant_id, version, state, salt_b64u, created_at_ms)
         VALUES (?, ?, 'ACTIVE', ?, ?)`,
        [tenantId, nextVer, toBase64Url(newSalt), ts],
      );
      this.#storage.run(
        `UPDATE _premier_tkr_tenants SET active_key_version = ?, updated_at_ms = ? WHERE tenant_id = ?`,
        [nextVer, ts, tenantId],
      );
    });
    this.#broadcastEvict(tenantId);
    return { previousVersion: prevVer, activeKeyVersion: nextVer, retainUntilMs };
  }

  /** Record a Cell's attested minimum active `kid` across `_premier_blob_refs` + local AEAD tables (ADR-0025 §2.1). */
  attestCellMinActiveKid(tenantId: string, cellId: string, minActiveKid: number, nowMs: number = Date.now(),
    fence?: { restoreId: string; activeKeyVersion: number }): void {
    assertNonEmptyId(tenantId, "tenantId");
    assertNonEmptyId(cellId, "cellId");
    if (!Number.isSafeInteger(minActiveKid) || minActiveKid < 1) {
      throw drErr("PREMIER_E_DR_KEY_VERSION", "minActiveKid must be a positive integer");
    }
    const ts = assertFiniteMs(nowMs, "nowMs");
    const t = this.#storage.get(`SELECT state, active_key_version FROM _premier_tkr_tenants WHERE tenant_id = ?`, [tenantId]);
    if (!t) throw drErr("PREMIER_E_TENANT_NOT_FOUND", `Tenant "${tenantId}" not found`, 404);
    if (t.state !== "ACTIVE") throw drErr("PREMIER_E_TENANT_SHREDDED", `Tenant "${tenantId}" is ${String(t.state)}`, 410);
    const activeVer = Number(t.active_key_version);
    if (fence) {
      const latest = this.#storage.get(
        `SELECT restore_id, applied_at_ms FROM _premier_tkr_restore_intents
          WHERE tenant_id = ? AND cell_id = ? ORDER BY created_at_ms DESC, restore_id DESC LIMIT 1`,
        [tenantId, cellId],
      );
      if (latest?.restore_id !== fence.restoreId || latest.applied_at_ms == null || activeVer !== fence.activeKeyVersion) {
        throw drErr("FENCING_TOKEN_STALE", "Restore or active key changed while attesting", 409);
      }
    }
    if (minActiveKid > activeVer) {
      throw drErr(
        "PREMIER_E_ATTESTATION_INVALID",
        `Refusing inflated minActiveKid=${minActiveKid} > active_key_version=${activeVer} for cell "${cellId}"`,
        400,
      );
    }

    this.#storage.run(
      `INSERT INTO _premier_tkr_cell_attestations (tenant_id, cell_id, min_active_kid, attested_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(tenant_id, cell_id) DO UPDATE SET min_active_kid = excluded.min_active_kid, attested_at_ms = excluded.attested_at_ms`,
      [tenantId, cellId, minActiveKid, ts],
    );
  }

  /**
   * Retire a `DECRYPT_ONLY` key version ONLY after ALL of:
   *  (1) `nowMs >= retain_until_ms` (`>= 37d` PITR+rekey floor),
   *  (2) ZERO unapplied PITR restore intents exist for the tenant, AND
   *  (3) EVERY active Cell has a fresh post-rotation attestation (`attested_at_ms >= rotated_at_ms`) with `min_active_kid > version`!
   */
  retireKeyVersion(
    tenantId: string,
    version: number,
    nowMs: number = Date.now(),
    opts: { expectedCellIds?: readonly string[] } = {},
  ): void {
    assertNonEmptyId(tenantId, "tenantId");
    if (!Number.isSafeInteger(version) || version < 1) {
      throw drErr("PREMIER_E_DR_KEY_VERSION", "version must be a positive integer");
    }
    const ts = assertFiniteMs(nowMs, "nowMs");

    const t = this.#storage.get(
      `SELECT state, active_key_version FROM _premier_tkr_tenants WHERE tenant_id = ?`,
      [tenantId],
    );
    if (!t) throw drErr("PREMIER_E_TENANT_NOT_FOUND", `Tenant "${tenantId}" not found`, 404);
    if (t.state !== "ACTIVE") throw drErr("PREMIER_E_TENANT_SHREDDED", `Tenant "${tenantId}" is ${String(t.state)}`, 410);
    if (version >= Number(t.active_key_version)) {
      throw drErr("PREMIER_E_KEY_RETIREMENT_BLOCKED", `Cannot retire active/future key version ${version} (active=${String(t.active_key_version)})`);
    }

    const kv = this.#storage.get(
      `SELECT state, rotated_at_ms, retain_until_ms FROM _premier_tkr_key_versions WHERE tenant_id = ? AND version = ?`,
      [tenantId, version],
    );
    if (!kv) throw drErr("PREMIER_E_KEY_NOT_FOUND", `Key version ${version} not found for tenant "${tenantId}"`);
    if (kv.state !== "DECRYPT_ONLY") {
      throw drErr("PREMIER_E_KEY_RETIREMENT_BLOCKED", `Key version ${version} is in state "${String(kv.state)}", expected DECRYPT_ONLY`);
    }
    const rotatedAt = Number(kv.rotated_at_ms ?? 0);
    const retainUntil = Number(kv.retain_until_ms ?? 0);
    if (ts < retainUntil) {
      throw drErr(
        "PREMIER_E_KEY_RETIREMENT_BLOCKED",
        `Key version ${version} is within mandatory 37-day PITR retention window until ${retainUntil} (now=${ts})`,
      );
    }

    // Never retire any key version while a PITR restore intent is unapplied (Cell may rewind to an older kid!).
    const pendingRestoreCnt = Number(
      this.#storage.get(
        `SELECT COUNT(*) AS cnt FROM _premier_tkr_restore_intents WHERE tenant_id = ? AND applied_at_ms IS NULL`,
        [tenantId],
      )?.cnt ?? 0,
    );
    if (pendingRestoreCnt > 0) {
      throw drErr(
        "PREMIER_E_KEY_RETIREMENT_BLOCKED",
        `Tenant "${tenantId}" has ${pendingRestoreCnt} unapplied PITR restore intent(s); refusing to retire key version ${version}`,
      );
    }

    const attestations = this.#storage.all(
      `SELECT cell_id, min_active_kid, attested_at_ms FROM _premier_tkr_cell_attestations WHERE tenant_id = ?`,
      [tenantId],
    );
    const byCell = new Map<string, { minKid: number; attestedAtMs: number }>();
    for (const a of attestations) {
      byCell.set(String(a.cell_id), { minKid: Number(a.min_active_kid), attestedAtMs: Number(a.attested_at_ms) });
    }

    const expected = opts.expectedCellIds ?? [];
    for (const cid of expected) {
      if (!byCell.has(cid)) {
        throw drErr(
          "PREMIER_E_KEY_RETIREMENT_BLOCKED",
          `Cell "${cid}" has not attested min_active_kid > ${version}; refusing blind retirement`,
        );
      }
    }
    if (byCell.size === 0) {
      throw drErr(
        "PREMIER_E_KEY_RETIREMENT_BLOCKED",
        `Zero active Cell attestations for tenant "${tenantId}"; refusing blind retirement of key version ${version}`,
      );
    }
    for (const [cid, rec] of byCell) {
      if (rec.attestedAtMs < rotatedAt) {
        throw drErr(
          "PREMIER_E_KEY_RETIREMENT_BLOCKED",
          `Cell "${cid}" attestation (${rec.attestedAtMs}) predates key rotation (${rotatedAt}); fresh post-rotation attestation required`,
        );
      }
      if (rec.minKid <= version) {
        throw drErr(
          "PREMIER_E_KEY_RETIREMENT_BLOCKED",
          `Cell "${cid}" still reports min_active_kid=${rec.minKid} <= ${version}; complete rekey before retiring`,
        );
      }
    }

    this.#storage.run(
      `UPDATE _premier_tkr_key_versions SET state = 'RETIRED', salt_b64u = '' WHERE tenant_id = ? AND version = ?`,
      [tenantId, version],
    );
    this.#broadcastEvict(tenantId);
  }

  /** Record a PITR restore intent BEFORE arming `onNextSessionRestoreBookmark` (ADR-0025 §2.1). */
  armRestoreIntent(opts: {
    tenantId: string;
    cellId: string;
    restoreId: string;
    targetTs: number;
    bookmark: string;
    preRestoreBootEpoch: number;
    nowMs?: number;
  }): RestoreIntent {
    assertNonEmptyId(opts.tenantId, "tenantId");
    assertNonEmptyId(opts.cellId, "cellId");
    assertNonEmptyId(opts.restoreId, "restoreId");
    assertNonEmptyId(opts.bookmark, "bookmark");
    const targetTs = assertFiniteMs(opts.targetTs, "targetTs");
    const nowMs = assertFiniteMs(opts.nowMs ?? Date.now(), "nowMs");
    if (!Number.isSafeInteger(opts.preRestoreBootEpoch) || opts.preRestoreBootEpoch < 0 || opts.preRestoreBootEpoch >= Number.MAX_SAFE_INTEGER - 1) {
      throw drErr("PREMIER_E_DR_INVALID_INPUT", "preRestoreBootEpoch must be a non-negative integer");
    }

    const t = this.#storage.get(`SELECT state FROM _premier_tkr_tenants WHERE tenant_id = ?`, [opts.tenantId]);
    if (!t) throw drErr("PREMIER_E_TENANT_NOT_FOUND", `Tenant "${opts.tenantId}" not found`, 404);
    if (t.state !== "ACTIVE") {
      throw drErr("PREMIER_E_TENANT_SHREDDED", `Cannot restore shredded tenant "${opts.tenantId}"`, 410);
    }

    let storedRow: Record<string, unknown> | undefined;
    this.#storage.transactionSync(() => {
      const existing = this.#storage.get(
        `SELECT restore_id, target_ts, bookmark, pre_restore_boot_epoch, created_at_ms, applied_at_ms
         FROM _premier_tkr_restore_intents
         WHERE tenant_id = ? AND cell_id = ? AND restore_id = ?`,
        [opts.tenantId, opts.cellId, opts.restoreId],
      );
      if (existing) {
        // Idempotent replay of an existing (or already-applied) restoreId MUST NOT wipe a valid post-restore attestation!
        if (existing.bookmark !== opts.bookmark || Number(existing.target_ts) !== targetTs ||
            Number(existing.pre_restore_boot_epoch) !== opts.preRestoreBootEpoch) {
          throw drErr("PREMIER_E_DR_INVALID_INPUT", "Restore ID already identifies a different restore");
        }
        storedRow = existing;
        return;
      }
      // The timestamp also orders acknowledgements. Two arms can arrive within a
      // millisecond, and the caller's wall clock can lag the prior request.
      const latest = this.#storage.get(
        `SELECT MAX(created_at_ms) AS at FROM _premier_tkr_restore_intents WHERE tenant_id = ? AND cell_id = ?`,
        [opts.tenantId, opts.cellId],
      );
      const createdAt = Math.max(nowMs, Number(latest?.at ?? -1) + 1);
      if (!Number.isSafeInteger(createdAt)) throw drErr("PREMIER_E_DR_INVALID_INPUT", "Invalid restore timestamp");
      // Pin cell attestation at min_active_kid = 0 (instead of DELETE!) so retireKeyVersion & shredTenant
      // remain blocked/aware of this Cell even after coldBootSync calls markRestoreApplied() while still RESTORED_PAUSED!
      this.#storage.run(
        `INSERT INTO _premier_tkr_cell_attestations (tenant_id, cell_id, min_active_kid, attested_at_ms)
         VALUES (?, ?, 0, 0)
         ON CONFLICT(tenant_id, cell_id) DO UPDATE SET min_active_kid = 0, attested_at_ms = 0`,
        [opts.tenantId, opts.cellId],
      );
      this.#storage.run(
        `INSERT INTO _premier_tkr_restore_intents
           (tenant_id, cell_id, restore_id, target_ts, bookmark, pre_restore_boot_epoch, created_at_ms, applied_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        [opts.tenantId, opts.cellId, opts.restoreId, targetTs, opts.bookmark, opts.preRestoreBootEpoch, createdAt],
      );
      storedRow = this.#storage.get(
        `SELECT restore_id, target_ts, bookmark, pre_restore_boot_epoch, created_at_ms, applied_at_ms
         FROM _premier_tkr_restore_intents
         WHERE tenant_id = ? AND cell_id = ? AND restore_id = ?`,
        [opts.tenantId, opts.cellId, opts.restoreId],
      );
    });
    return {
      restoreId: String(storedRow!.restore_id),
      tenantId: opts.tenantId,
      cellId: opts.cellId,
      targetTs: Number(storedRow!.target_ts),
      bookmark: String(storedRow!.bookmark),
      preRestoreBootEpoch: Number(storedRow!.pre_restore_boot_epoch),
      createdAtMs: Number(storedRow!.created_at_ms),
      appliedAtMs: storedRow!.applied_at_ms != null ? Number(storedRow!.applied_at_ms) : null,
    };
  }

  /** Single cold-boot RPC returning tenant state, active + DECRYPT_ONLY key versions, and any unapplied restore intent. */
  coldBootCheck(tenantId: string, cellId: string, _nowMs: number = Date.now()): ColdBootCheckResult {
    assertNonEmptyId(tenantId, "tenantId");
    assertNonEmptyId(cellId, "cellId");
    const t = this.#storage.get(
      `SELECT state, jurisdiction, active_key_version FROM _premier_tkr_tenants WHERE tenant_id = ?`,
      [tenantId],
    );
    if (!t) throw drErr("PREMIER_E_TENANT_NOT_FOUND", `Tenant "${tenantId}" not found in TenantKeyRegistry`, 404);

    const tenantState = String(t.state) as TenantLifecycleState;
    const jurisdiction = normalizeJurisdiction(String(t.jurisdiction));
    const activeKeyVersion = Number(t.active_key_version);
    if (tenantState !== "ACTIVE") {
      return {
        tenantId,
        tenantState,
        jurisdiction,
        activeKeyVersion,
        keyVersions: [],
        pendingRestore: null,
      };
    }

    const kvRows = this.#storage.all(
      `SELECT version, state, salt_b64u, created_at_ms, rotated_at_ms, retain_until_ms
       FROM _premier_tkr_key_versions
       WHERE tenant_id = ? AND state IN ('ACTIVE', 'DECRYPT_ONLY')
       ORDER BY version ASC`,
      [tenantId],
    );
    const keyVersions: TenantKeyVersionRecord[] = kvRows.map((r) => ({
      version: Number(r.version),
      state: String(r.state) as KeyVersionState,
      salt: fromBase64Url(String(r.salt_b64u)),
      createdAtMs: Number(r.created_at_ms),
      rotatedAtMs: r.rotated_at_ms != null ? Number(r.rotated_at_ms) : null,
      retainUntilMs: r.retain_until_ms != null ? Number(r.retain_until_ms) : null,
    }));

    const pendingRow = this.#storage.get(
      `SELECT restore_id, target_ts, bookmark, pre_restore_boot_epoch, created_at_ms, applied_at_ms
       FROM _premier_tkr_restore_intents
       WHERE tenant_id = ? AND cell_id = ?
       ORDER BY created_at_ms DESC, restore_id DESC LIMIT 1`,
      [tenantId, cellId],
    );
    const pendingRestore: RestoreIntent | null = pendingRow
      ? {
          restoreId: String(pendingRow.restore_id),
          tenantId,
          cellId,
          targetTs: Number(pendingRow.target_ts),
          bookmark: String(pendingRow.bookmark),
          preRestoreBootEpoch: Number(pendingRow.pre_restore_boot_epoch),
          createdAtMs: Number(pendingRow.created_at_ms),
          appliedAtMs: pendingRow.applied_at_ms == null ? null : Number(pendingRow.applied_at_ms),
        }
      : null;

    return {
      tenantId, tenantState, jurisdiction, activeKeyVersion, keyVersions,
      pendingRestore: pendingRestore?.appliedAtMs == null ? pendingRestore : null,
      ...(pendingRestore?.appliedAtMs != null ? { lastAppliedRestore: pendingRestore } : {}),
    };
  }

  markRestoreApplied(tenantId: string, cellId: string, restoreId: string, nowMs: number = Date.now()): void {
    const ts = assertFiniteMs(nowMs, "nowMs");
    this.#storage.transactionSync(() => {
      const target = this.#storage.get(
        `SELECT created_at_ms FROM _premier_tkr_restore_intents WHERE tenant_id = ? AND cell_id = ? AND restore_id = ?`,
        [tenantId, cellId, restoreId],
      );
      if (!target) return;
      const targetCreated = Number(target.created_at_ms);
      // Mark this restore intent AND any superseded older unapplied intents for the same (tenant, cell) as applied.
      this.#storage.run(
        `UPDATE _premier_tkr_restore_intents
         SET applied_at_ms = COALESCE(applied_at_ms, ?)
         WHERE tenant_id = ? AND cell_id = ? AND applied_at_ms IS NULL
           AND (restore_id = ? OR created_at_ms <= ?)`,
        [ts, tenantId, cellId, restoreId, targetCreated],
      );
    });
  }

  /** Optional single-subject salt provisioning for `< 2s` single-subject erasure inside multi-tenant Cells. */
  getOrCreateSubjectSalt(tenantId: string, subjectId: string, nowMs: number = Date.now()): Uint8Array<ArrayBuffer> {
    assertNonEmptyId(tenantId, "tenantId");
    assertNonEmptyId(subjectId, "subjectId");
    const ts = assertFiniteMs(nowMs, "nowMs");
    const t = this.#storage.get(`SELECT state FROM _premier_tkr_tenants WHERE tenant_id = ?`, [tenantId]);
    if (!t || t.state !== "ACTIVE") {
      throw drErr("PREMIER_E_TENANT_SHREDDED", `Tenant "${tenantId}" is unavailable`, 410);
    }
    const existing = this.#storage.get(
      `SELECT state, salt_b64u FROM _premier_tkr_subject_salts WHERE tenant_id = ? AND subject_id = ?`,
      [tenantId, subjectId],
    );
    if (existing) {
      if (existing.state !== "ACTIVE") {
        throw drErr("PREMIER_E_SUBJECT_SHREDDED", `Subject "${subjectId}" was cryptographically erased`, 410);
      }
      return fromBase64Url(String(existing.salt_b64u));
    }
    const salt = new Uint8Array(new ArrayBuffer(32));
    crypto.getRandomValues(salt);
    this.#storage.run(
      `INSERT INTO _premier_tkr_subject_salts (tenant_id, subject_id, state, salt_b64u, created_at_ms)
       VALUES (?, ?, 'ACTIVE', ?, ?)`,
      [tenantId, subjectId, toBase64Url(salt), ts],
    );
    return salt;
  }

  /** Instant `< 2s` single-subject crypto-shredding inside a continuing multi-tenant Cell. */
  shredSubject(tenantId: string, subjectId: string, nowMs: number = Date.now()): { shredded: boolean } {
    assertNonEmptyId(tenantId, "tenantId");
    assertNonEmptyId(subjectId, "subjectId");
    const ts = assertFiniteMs(nowMs, "nowMs");
    const existing = this.#storage.get(
      `SELECT state FROM _premier_tkr_subject_salts WHERE tenant_id = ? AND subject_id = ?`,
      [tenantId, subjectId],
    );
    if (!existing) {
      // Write a SHREDDED tombstone so the subject cannot be re-provisioned later.
      this.#storage.run(
        `INSERT INTO _premier_tkr_subject_salts (tenant_id, subject_id, state, salt_b64u, created_at_ms, shredded_at_ms)
         VALUES (?, ?, 'SHREDDED', '', ?, ?)`,
        [tenantId, subjectId, ts, ts],
      );
    } else {
      this.#storage.run(
        `UPDATE _premier_tkr_subject_salts SET state = 'SHREDDED', salt_b64u = '', shredded_at_ms = ?
         WHERE tenant_id = ? AND subject_id = ?`,
        [ts, tenantId, subjectId],
      );
    }
    this.#broadcastEvict(tenantId);
    return { shredded: true };
  }

  /**
   * Sub-60s GDPR Article 17 Right-to-Erasure Orchestrator (ADR-0025 §2.2):
   * - Verifies dual-control RBAC approval (>=2 distinct valid approvers with requiredRole).
   * - Layer 2 (<2s): Destroys ALL `tenant_salt` v1..vN + subject salts, writes immutable tombstone, broadcasts `EVICT_TENANT_KEYS`.
   * - Layer 3 (<60s): 4-step fenced physical scrub across Cells (`enterShredFence` -> `purgeAllData`), R2 objects, and Tier-2 search
   *   (`deleteNamespace` retried until verified `countNamespace === 0`).
   * - Emits ML-DSA-65 (FIPS 204) signed RFC 8785 JCS Erasure Certificate (`premier.erasure.v1`, ZERO PII) ONLY after verified residual=0!
   */
  async shredTenant(opts: {
    tenantId: string;
    approvals: readonly ShredApproval[];
    requiredRole?: string;
    nowMs?: number;
    cells?: readonly ShredCellTarget[];
    blobStore?: CheckpointBlobStore;
    r2KeysToDelete?: readonly string[];
    tier2?: Tier2SearchPurgeTarget;
    maxTier2Retries?: number;
    signingKey: CryptoKey;
    signingKid: string;
  }): Promise<SignedErasureCertificate> {
    const tenantId = assertNonEmptyId(opts.tenantId, "tenantId");
    const nowMs = assertFiniteMs(opts.nowMs ?? Date.now(), "nowMs");
    const requiredRole = opts.requiredRole ?? "compliance-officer";
    assertNonEmptyId(opts.signingKid, "signingKid");

    // 1. Mandatory dual-control RBAC approval verification (fail closed; reject control/format chars + NFKC normalize!)
    const validApprovers = new Set<string>();
    if (Array.isArray(opts.approvals)) {
      for (const a of opts.approvals) {
        const rawId = typeof a?.approverId === "string" ? a.approverId : "";
        if (/[\p{Cc}\p{Cf}]/u.test(rawId)) continue;
        const normalizedId = rawId.normalize("NFKC").trim().toLowerCase();
        if (
          a &&
          a.approved === true &&
          normalizedId.length > 0 &&
          a.tenantId === tenantId &&
          typeof a.expMs === "number" &&
          Number.isFinite(a.expMs) &&
          a.expMs > nowMs &&
          Array.isArray(a.roles) &&
          a.roles.includes(requiredRole)
        ) {
          validApprovers.add(normalizedId);
        }
      }
    }
    if (validApprovers.size < 2) {
      throw drErr(
        "PREMIER_E_SHRED_APPROVAL_REQUIRED",
        `Dual-control approval requires at least 2 distinct valid "${requiredRole}" approvers for tenant "${tenantId}" (got ${validApprovers.size})`,
        403,
      );
    }

    const tenantIdSha256 = await sha256Hex(TE.encode(tenantId));
    const existing = this.getErasureCertificate(tenantIdSha256);
    if (existing) return existing;
    const providedCells = [...(opts.cells ?? [])];
    const keys = [...(opts.r2KeysToDelete ?? [])];
    const { blobStore, tier2 } = opts;
    if (keys.length && !blobStore) incomplete("Object purge requires a blob store");
    const inventory = await purgeInventory(providedCells, keys, !!tier2);
    const t = this.#storage.get(
      `SELECT state, jurisdiction, key_fingerprint_sha256 FROM _premier_tkr_tenants WHERE tenant_id = ?`,
      [tenantId],
    );
    if (!t) throw drErr("PREMIER_E_TENANT_NOT_FOUND", `Tenant "${tenantId}" not found`, 404);
    const jurisdiction = normalizeJurisdiction(String(t.jurisdiction));

    const shredStartMs = performance.now();

    // 2. Step (a) + Layer 2 (<2s Crypto-Shred): compute key fingerprint, destroy ALL v1..vN salts & subject salts, broadcast EVICT
    const saltRows = this.#storage.all(
      `SELECT version, salt_b64u FROM _premier_tkr_key_versions WHERE tenant_id = ? ORDER BY version ASC`,
      [tenantId],
    );
    const keyFingerprintSha256 =
      t.key_fingerprint_sha256 != null && String(t.key_fingerprint_sha256).length > 0
        ? String(t.key_fingerprint_sha256)
        : await sha256Hex(
            TE.encode(
              saltRows.map((r) => `${String(r.version)}:${String(r.salt_b64u)}`).join("|"),
            ),
          );

    const progress = this.#storage.transactionSync(() => {
      if (this.#storage.get("SELECT state FROM _premier_tkr_tenants WHERE tenant_id=?", [tenantId])?.state !== t.state ||
          t.state === "SHREDDED" || JSON.stringify(saltRows) !== JSON.stringify(this.#storage.all(
            "SELECT version, salt_b64u FROM _premier_tkr_key_versions WHERE tenant_id = ? ORDER BY version ASC", [tenantId],
          ))) incomplete("Tenant or key inventory changed during purge preparation");
      const progress = beginPurge(this.#storage, tenantId, inventory);
      this.#storage.run(
        `UPDATE _premier_tkr_tenants SET state = 'SHREDDING', erased_at_ms = COALESCE(erased_at_ms, ?), key_fingerprint_sha256 = ?, updated_at_ms = ?
         WHERE tenant_id = ?`,
        [nowMs, keyFingerprintSha256, nowMs, tenantId],
      );
      this.#storage.run(
        `UPDATE _premier_tkr_key_versions SET state = 'SHREDDED', salt_b64u = '' WHERE tenant_id = ?`,
        [tenantId],
      );
      this.#storage.run(
        `UPDATE _premier_tkr_subject_salts SET state = 'SHREDDED', salt_b64u = '', shredded_at_ms = COALESCE(shredded_at_ms, ?) WHERE tenant_id = ?`,
        [nowMs, tenantId],
      );
      return progress;
    });
    this.#broadcastEvict(tenantId);
    const cryptoShredDurationMs = progress.duration(Math.max(0, Math.round(performance.now() - shredStartMs)));
    await tier2?.markTenantShredding?.(tenantId);

    // 3. Step (b): Fence Cells (halt alarms & outbox -> 1->0 version drops -> purge SQLite) + delete R2 objects (bypassing gc_after)
    const attestedCells = this.#storage.all(
      `SELECT cell_id FROM _premier_tkr_cell_attestations WHERE tenant_id = ?`,
      [tenantId],
    );
    if (attestedCells.length > 0) {
      const providedIds = new Set(providedCells.map((c) => c.cellId));
      const missingCells = attestedCells.map((r) => String(r.cell_id)).filter((id) => !providedIds.has(id));
      if (missingCells.length > 0) {
        throw drErr(
          "PREMIER_E_SHRED_INCOMPLETE",
          `Attested active cell(s) [${missingCells.join(", ")}] were not included in physical purge; refusing Erasure Certificate`,
          500,
          true,
        );
      }
    }
    let cellsPurged = 0;
    let rowsPurged = 0;
    for (const [i, cell] of providedCells.entries()) {
      progress.fence();
      // A completed cell already holds its SHREDDED tombstone. Reentering its
      // fence would move it backwards to SHREDDING during a storage-only retry.
      if (!progress.target(inventory[i]).done) await cell.enterShredFence();
    }
    for (const [i, cell] of providedCells.entries()) {
      progress.fence();
      const key = inventory[i];
      const receipt = progress.target(key);
      if (!receipt.done) progress.record(key, await cell.purgeAllData());
      if (cell.countRemainingRows && count(await cell.countRemainingRows()) !== 0) {
        progress.record(key, 0, false);
        incomplete("Cell still contains tenant rows");
      }
      rowsPurged = count(rowsPurged + receipt.count);
      cellsPurged++;
    }
    let r2ObjectsDeleted = 0;
    for (const [i, key] of keys.entries()) {
      progress.fence();
      const id = inventory[providedCells.length + i];
      if (!progress.target(id).done) await blobStore!.delete(key);
      if (await blobStore!.get(key) !== null) {
        progress.record(id, 0, false);
        incomplete("A deleted object is still readable");
      }
      if (!progress.target(id).done) progress.record(id, 1);
      r2ObjectsDeleted++;
    }

    // 4. Step (c): Fenced Tier-2 search purge retried until verified count == 0!
    let tier2VectorsDeleted = 0;
    if (tier2) {
      const maxRetries = Math.max(1, Math.min(20, Math.floor(opts.maxTier2Retries ?? 5)));
      let remaining = -1;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        progress.fence();
        if (!progress.target("search").done) progress.record("search", await tier2.deleteNamespace(tenantId), false);
        remaining = count(await tier2.countNamespace(tenantId));
        progress.record("search", 0, remaining === 0);
        tier2VectorsDeleted = progress.target("search").count;
        if (remaining === 0) break;
      }
      if (remaining !== 0) {
        throw drErr(
          "PREMIER_E_SHRED_INCOMPLETE",
          `Tier-2 search purge left ${remaining} residual vectors for tenant "${tenantId}"; refusing to emit Erasure Certificate`,
          500,
          true,
        );
      }
    }

    // Verify zero residual active salts (key versions + subject salts) in registry before emitting certificate!
    const residualSalts =
      Number(
        this.#storage.get(
          `SELECT COUNT(*) AS cnt FROM _premier_tkr_key_versions WHERE tenant_id = ? AND (state != 'SHREDDED' OR salt_b64u != '')`,
          [tenantId],
        )?.cnt ?? 0,
      ) +
      Number(
        this.#storage.get(
          `SELECT COUNT(*) AS cnt FROM _premier_tkr_subject_salts WHERE tenant_id = ? AND (state != 'SHREDDED' OR salt_b64u != '')`,
          [tenantId],
        )?.cnt ?? 0,
      );
    if (residualSalts !== 0) {
      throw drErr("PREMIER_E_SHRED_INCOMPLETE", `Residual key material (${residualSalts}) detected; refusing certificate`);
    }

    // 5. Step (d): Mark SHREDDED & emit ML-DSA-65 signed RFC 8785 JCS Erasure Certificate (ZERO PII!)
    const payload: ErasureCertificatePayload = {
      schemaVersion: "premier.erasure.v1",
      tenantIdSha256,
      jurisdiction,
      keyFingerprintSha256,
      cryptoShredDurationMs,
      physicalPurge: {
        cellsPurged,
        rowsPurged,
        r2ObjectsDeleted,
        tier2VectorsDeleted,
        residualCount: 0,
      },
      issuedAtMs: nowMs,
      kid: opts.signingKid,
      alg: "ML-DSA-65",
    };
    const canonicalBytes = toBytes(canonicalizeJcs(payload));
    const sigBuf = await crypto.subtle.sign(
      { name: "ML-DSA-65" } as unknown as AlgorithmIdentifier,
      opts.signingKey,
      canonicalBytes,
    );
    const cert: SignedErasureCertificate = {
      ...payload,
      signatureB64u: toBase64Url(new Uint8Array(sigBuf)),
    };

    this.#storage.transactionSync(() => {
      progress.finish();
      this.#storage.run("DELETE FROM _premier_tkr_cell_attestations WHERE tenant_id = ?", [tenantId]);
      this.#storage.run(
        `UPDATE _premier_tkr_tenants SET state = 'SHREDDED', updated_at_ms = ? WHERE tenant_id = ?`,
        [nowMs, tenantId],
      );
      this.#storage.run(
        `INSERT INTO _premier_tkr_erasure_certs (tenant_id_sha256, cert_json, issued_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(tenant_id_sha256) DO UPDATE SET cert_json = excluded.cert_json, issued_at_ms = excluded.issued_at_ms`,
        [tenantIdSha256, JSON.stringify(cert), nowMs],
      );
    });

    return cert;
  }

  getErasureCertificate(tenantIdSha256: string): SignedErasureCertificate | null {
    const row = this.#storage.get(
      `SELECT cert_json FROM _premier_tkr_erasure_certs WHERE tenant_id_sha256 = ?`,
      [tenantIdSha256],
    );
    return row ? (JSON.parse(String(row.cert_json)) as SignedErasureCertificate) : null;
  }

  healthCheck(): { ok: true; activeTenants: number; shreddedTenants: number } {
    const activeTenants = Number(
      this.#storage.get(`SELECT COUNT(*) AS cnt FROM _premier_tkr_tenants WHERE state = 'ACTIVE'`)?.cnt ?? 0,
    );
    const shreddedTenants = Number(
      this.#storage.get(`SELECT COUNT(*) AS cnt FROM _premier_tkr_tenants WHERE state = 'SHREDDED'`)?.cnt ?? 0,
    );
    return { ok: true, activeTenants, shreddedTenants };
  }
}

const ERASURE_CERT_ALLOWED_KEYS = new Set([
  "schemaVersion",
  "tenantIdSha256",
  "jurisdiction",
  "keyFingerprintSha256",
  "cryptoShredDurationMs",
  "physicalPurge",
  "issuedAtMs",
  "kid",
  "alg",
  "signatureB64u",
]);
const PHYSICAL_PURGE_ALLOWED_KEYS = new Set([
  "cellsPurged",
  "rowsPurged",
  "r2ObjectsDeleted",
  "tier2VectorsDeleted",
  "residualCount",
]);
const HEX64_RE = /^[0-9a-f]{64}$/;

/** Verify an ML-DSA-65 signed RFC 8785 JCS GDPR Erasure Certificate (`premier.erasure.v1`). */
export async function verifyErasureCertificate(
  cert: SignedErasureCertificate,
  publicKeys: Record<string, CryptoKey | JsonWebKey>,
): Promise<{ valid: boolean; reason?: string }> {
  if (!cert || typeof cert !== "object" || Array.isArray(cert)) {
    return { valid: false, reason: "Certificate must be a plain object" };
  }
  const raw = cert as unknown as Record<string, unknown>;
  const ownKeys = Object.keys(raw);
  // Strict allowlist of own keys: rejects prototype-chain spoofing and any extra PII fields (e.g., tenantId, email)!
  for (const k of ownKeys) {
    if (!ERASURE_CERT_ALLOWED_KEYS.has(k)) {
      return { valid: false, reason: `Unexpected certificate field "${k}"` };
    }
  }
  const own = <K extends string>(obj: Record<string, unknown>, key: K): unknown =>
    Object.hasOwn(obj, key) ? obj[key] : undefined;

  if (own(raw, "schemaVersion") !== "premier.erasure.v1") {
    return { valid: false, reason: "Missing or unsupported own schemaVersion" };
  }
  if (own(raw, "alg") !== "ML-DSA-65") {
    return { valid: false, reason: "Algorithm must be own field ML-DSA-65" };
  }
  const tenantIdSha256 = own(raw, "tenantIdSha256");
  const keyFingerprintSha256 = own(raw, "keyFingerprintSha256");
  const jurisdiction = own(raw, "jurisdiction");
  const cryptoShredDurationMs = own(raw, "cryptoShredDurationMs");
  const issuedAtMs = own(raw, "issuedAtMs");
  const kid = own(raw, "kid");
  const signatureB64u = own(raw, "signatureB64u");
  if (typeof tenantIdSha256 !== "string" || !HEX64_RE.test(tenantIdSha256)) {
    return { valid: false, reason: "Missing or invalid tenantIdSha256" };
  }
  if (typeof keyFingerprintSha256 !== "string" || !HEX64_RE.test(keyFingerprintSha256)) {
    return { valid: false, reason: "Missing or invalid keyFingerprintSha256" };
  }
  if (typeof jurisdiction !== "string" || !["global", "eu", "fedramp"].includes(jurisdiction)) {
    return { valid: false, reason: "Missing or invalid jurisdiction" };
  }
  if (typeof cryptoShredDurationMs !== "number" || !Number.isFinite(cryptoShredDurationMs) || cryptoShredDurationMs < 0) {
    return { valid: false, reason: "Missing or invalid cryptoShredDurationMs" };
  }
  if (typeof issuedAtMs !== "number" || !Number.isFinite(issuedAtMs) || issuedAtMs < 0) {
    return { valid: false, reason: "Missing or invalid issuedAtMs" };
  }

  const purgeRaw = own(raw, "physicalPurge");
  if (!purgeRaw || typeof purgeRaw !== "object" || Array.isArray(purgeRaw)) {
    return { valid: false, reason: "Missing own physicalPurge object" };
  }
  const purge = purgeRaw as Record<string, unknown>;
  for (const pk of Object.keys(purge)) {
    if (!PHYSICAL_PURGE_ALLOWED_KEYS.has(pk)) {
      return { valid: false, reason: `Unexpected physicalPurge field "${pk}"` };
    }
  }
  const cellsPurged = own(purge, "cellsPurged");
  const rowsPurged = own(purge, "rowsPurged");
  const r2ObjectsDeleted = own(purge, "r2ObjectsDeleted");
  const tier2VectorsDeleted = own(purge, "tier2VectorsDeleted");
  const residualCount = own(purge, "residualCount");
  if (
    typeof cellsPurged !== "number" || !Number.isSafeInteger(cellsPurged) || cellsPurged < 0 ||
    typeof rowsPurged !== "number" || !Number.isSafeInteger(rowsPurged) || rowsPurged < 0 ||
    typeof r2ObjectsDeleted !== "number" || !Number.isSafeInteger(r2ObjectsDeleted) || r2ObjectsDeleted < 0 ||
    typeof tier2VectorsDeleted !== "number" || !Number.isSafeInteger(tier2VectorsDeleted) || tier2VectorsDeleted < 0 ||
    residualCount !== 0
  ) {
    return { valid: false, reason: "Erasure certificate physicalPurge must have own integer counts and residualCount === 0" };
  }

  if (typeof kid !== "string" || !Object.hasOwn(publicKeys, kid)) {
    return { valid: false, reason: `Unknown signing kid "${String(kid)}"` };
  }
  if (typeof signatureB64u !== "string" || signatureB64u.length === 0) {
    return { valid: false, reason: "Missing signature" };
  }

  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = fromBase64Url(signatureB64u);
  } catch {
    return { valid: false, reason: "Malformed signature base64url" };
  }
  const payload: ErasureCertificatePayload = {
    schemaVersion: "premier.erasure.v1",
    tenantIdSha256,
    jurisdiction: jurisdiction as Jurisdiction,
    keyFingerprintSha256,
    cryptoShredDurationMs,
    physicalPurge: {
      cellsPurged,
      rowsPurged,
      r2ObjectsDeleted,
      tier2VectorsDeleted,
      residualCount: 0,
    },
    issuedAtMs,
    kid,
    alg: "ML-DSA-65",
  };
  const canonicalBytes = toBytes(canonicalizeJcs(payload));
  const entry = publicKeys[kid];
  let pubKey: CryptoKey;
  try {
    pubKey =
      typeof CryptoKey !== "undefined" && entry instanceof CryptoKey
        ? entry
        : await importSigningPublicKey(entry as JsonWebKey, "ML-DSA-65");
  } catch {
    return { valid: false, reason: "Invalid public key material" };
  }
  try {
    const ok = await crypto.subtle.verify(
      { name: "ML-DSA-65" } as unknown as AlgorithmIdentifier,
      pubKey,
      sigBytes,
      canonicalBytes,
    );
    return ok ? { valid: true } : { valid: false, reason: "ML-DSA-65 signature verification failed" };
  } catch {
    return { valid: false, reason: "ML-DSA-65 signature verification threw" };
  }
}

// --- 4. Post-Restore PITR Reconciliation Classifier (ADR-0025 §2.1) ---

export type PostRestoreClassification =
  | "POST_RESTORE_ALREADY_EXECUTED"
  | "INDETERMINATE_SIDE_EFFECT"
  | "SAFE_PURE_COMPUTE";

export interface QuarantinedItemInput {
  readonly kind: "step" | "outbox" | "ai_ledger";
  readonly id: string;
  readonly executionId?: string;
  readonly label?: string;
  readonly status: string;
  readonly pureCompute?: boolean;
}

export type ScopedReplayRecord = ReplayRecord & {
  readonly executionId?: string;
  readonly recordedAtMs?: number;
};

export interface PostRestoreReplayTape {
  readonly executionId: string;
  readonly recordedAtMs?: number;
  readonly records: readonly ReplayRecord[];
}

export interface ReconciledItemResult {
  readonly kind: "step" | "outbox" | "ai_ledger";
  readonly id: string;
  readonly classification: PostRestoreClassification;
  readonly reason: string;
}

/**
 * Cross-reference quarantined post-restore items against non-rewound post-T_restore `PRMR` replay tapes in R2
 * (ADR-0025 §2.1). Conservative by default:
 * - Strictly scopes matches by `executionId` when present (never matches another execution's label!).
 * - When `opts.targetRestoreTsMs` is provided, ignores any replay record missing or predating `targetRestoreTsMs`.
 * - Unconfirmed side effects and `RESERVED`/`AMBIGUOUS_ESTIMATE` AI ledger rows stay `INDETERMINATE_SIDE_EFFECT`.
 */
export function reconcilePostRestoreFromReplays(
  quarantined: readonly QuarantinedItemInput[],
  postRestoreReplays: readonly (ScopedReplayRecord | PostRestoreReplayTape)[],
  opts: { targetRestoreTsMs?: number } = {},
): ReconciledItemResult[] {
  const minTs = opts.targetRestoreTsMs;
  const scopedSteps = new Set<string>();
  const scopedTargets = new Set<string>();
  const scopedLlm = new Set<string>();
  const unscopedSteps = new Set<string>();
  const unscopedTargets = new Set<string>();
  const unscopedLlm = new Set<string>();

  const addRec = (r: ReplayRecord, execId?: string, recTs?: number): void => {
    if (minTs !== undefined) {
      if (typeof recTs !== "number" || !Number.isFinite(recTs) || recTs < minTs) return;
    }
    const keyPrefix = execId !== undefined ? `${execId}\0` : null;
    if (r.type === "step_commit" && r.status === "COMPLETED") {
      if (keyPrefix !== null) scopedSteps.add(`${keyPrefix}${r.label}`);
      else unscopedSteps.add(r.label);
    } else if (r.type === "cap_result" && r.ok) {
      if (keyPrefix !== null) scopedTargets.add(`${keyPrefix}${r.target}`);
      else unscopedTargets.add(r.target);
    } else if (r.type === "llm_meta" && r.status === "SETTLED") {
      if (keyPrefix !== null) scopedLlm.add(`${keyPrefix}${r.label}`);
      else unscopedLlm.add(r.label);
    }
  };

  for (const entry of postRestoreReplays) {
    if ("records" in entry && Array.isArray(entry.records)) {
      for (const r of entry.records) {
        addRec(r, entry.executionId, (r as ScopedReplayRecord).recordedAtMs ?? entry.recordedAtMs);
      }
    } else {
      const r = entry as ScopedReplayRecord;
      addRec(r, r.executionId, r.recordedAtMs);
    }
  }

  const hasMatch = (
    scoped: Set<string>,
    unscoped: Set<string>,
    execId: string | undefined,
    label: string | undefined,
  ): boolean => {
    if (!label) return false;
    // If the quarantined item specifies an executionId, ONLY a record explicitly matching that executionId qualifies!
    if (execId !== undefined) return scoped.has(`${execId}\0${label}`);
    return unscoped.has(label);
  };

  return quarantined.map((item) => {
    if (item.kind === "ai_ledger") {
      if (hasMatch(scopedLlm, unscopedLlm, item.executionId, item.label)) {
        return {
          kind: item.kind,
          id: item.id,
          classification: "POST_RESTORE_ALREADY_EXECUTED",
          reason: `LLM reservation "${item.label}" settled in post-restore replay archive`,
        };
      }
      return {
        kind: item.kind,
        id: item.id,
        classification: "INDETERMINATE_SIDE_EFFECT",
        reason: `AI ledger reservation (${item.status}) remains conservatively locked until reconciled`,
      };
    }

    if (item.kind === "step") {
      if (
        hasMatch(scopedSteps, unscopedSteps, item.executionId, item.label) ||
        hasMatch(scopedTargets, unscopedTargets, item.executionId, item.label)
      ) {
        return {
          kind: item.kind,
          id: item.id,
          classification: "POST_RESTORE_ALREADY_EXECUTED",
          reason: `Step "${item.label}" completed in post-restore replay archive`,
        };
      }
      if (item.pureCompute === true) {
        return {
          kind: item.kind,
          id: item.id,
          classification: "SAFE_PURE_COMPUTE",
          reason: "Step marked pure compute with no external side effects",
        };
      }
      return {
        kind: item.kind,
        id: item.id,
        classification: "INDETERMINATE_SIDE_EFFECT",
        reason: `Step "${item.label ?? item.id}" has no post-restore replay confirmation`,
      };
    }

    // outbox
    if (hasMatch(scopedTargets, unscopedTargets, item.executionId, item.label)) {
      return {
        kind: item.kind,
        id: item.id,
        classification: "POST_RESTORE_ALREADY_EXECUTED",
        reason: `Outbox target "${item.label}" succeeded in post-restore replay archive`,
      };
    }
    return {
      kind: item.kind,
      id: item.id,
      classification: "INDETERMINATE_SIDE_EFFECT",
      reason: "Quarantined outbox row requires operator reconciliation or DLQ transfer",
    };
  });
}
