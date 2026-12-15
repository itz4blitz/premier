// SPDX-License-Identifier: MIT OR Apache-2.0
// Hibernatable WebSocket `channel` v2 hub: zero-wake auto-response, 2 KiB attachment budget,
// Dual-Gate inbound+outbound auth revocation & lease renewal, single-use tickets, and
// bounded SQLite `_premier_channel_log` + `_premier_channel_watermarks` ring buffer (ADR-0006 §2.2, ADR-0019 §1).

import { decode as cdeDecode, encode as cdeEncode } from "@premierdev/cde";
import { sha256Hex } from "./crypto.ts";
import type { DoStorageAdapter } from "./schema.ts";

export const WS_CLOSE = Object.freeze({
  NORMAL: 1000,
  PROTOCOL_ERROR: 4000,
  AUTH_EXPIRED: 4001,
  SESSION_REVOKED: 4003,
  SLOW_CONSUMER: 4008,
  PAYLOAD_TOO_LARGE: 4013,
  RATE_LIMITED: 4029,
  AUTH_REQUIRED: 4401,
  ACTOR_RESET: 4500,
} as const);

export const CHANNEL_LIMITS = Object.freeze({
  maxAttachmentBytes: 2_048,
  maxSubsPerSocket: 32,
  maxInboundBytes: 65_536,
  maxFramesPer10s: 60,
  maxUnackedFrames: 128,
  maxUnackedBytes: 262_144,
  defaultMaxEvents: 256,
  minEventsCap: 32,
  maxEventsCap: 10_000,
  defaultTtlMs: 900_000,
  maxActorRingBytes: 4_194_304,
  maxReplayEvents: 500,
  refreshBeforeMs: 60_000,
  authGraceMs: 10_000,
  ticketTtlMs: 30_000,
  defaultLeaseTtlMs: 360_000,
} as const);

export const CURSOR_RE = /^[0-9a-z]{8}:[0-9]+$/;

export interface ChannelWebSocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close?(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface ChannelStateLike {
  acceptWebSocket?(ws: ChannelWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): ChannelWebSocketLike[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

export interface ChannelSubscriptionState {
  /** Channel name */
  ch: string;
  /** Scope hash (empty string for unscoped channel) */
  sh: string;
  /** Last delivered cursor `<epoch>:<seq>` */
  cur: string;
  /** Unacked outbound frames count (slow-consumer backpressure) */
  ua?: number;
  /** Unacked outbound bytes (slow-consumer backpressure) */
  ub?: number;
}

/** Compact hibernatable WebSocket attachment (strictly <= 2,048 B; NEVER carries raw cookies or JWTs). */
export interface WsChannelAttachment {
  v: 2;
  connId: string;
  /** Jurisdiction code (e.g. "global" | "eu") */
  j?: string;
  /** Tenant ID */
  tid?: string;
  /** Principal / user ID */
  uid: string;
  /** Session or API key ID */
  sid: string;
  /** Credential kind */
  k: "user" | "apikey";
  /** Auth epoch at authentication time */
  ep: number;
  /** Auth / lease expiration timestamp (epoch ms), strictly <= leaseExpiresAt */
  exp: number;
  codec: "json" | "cde";
  connectedAtMs: number;
  subs: Record<string, ChannelSubscriptionState>;
  /** Fixed 10s rate-limit window `{ w: windowStartMs, n: count }` */
  rl: { w: number; n: number };
  /** True once in-band `4401 auth_required` was emitted for the current lease window */
  an?: boolean;
}

export interface ChannelAuthContext {
  principalId: string;
  sessionId: string;
  authEpoch: number;
  authExpMs: number;
  kind?: "user" | "apikey";
  tenantId?: string;
  jurisdiction?: string;
}

export interface AuthRefreshResult {
  ok: boolean;
  revoked?: boolean;
  authExpMs?: number;
  leaseExpMs?: number;
  authEpoch?: number;
}

export interface ChannelHubOptions {
  actorName: string;
  /** Scope fields a host requires on both direct connections and ticket credentials. */
  requiredAuthFields?: readonly ("kind" | "tenantId" | "jurisdiction")[];
  storage: DoStorageAdapter;
  state: ChannelStateLike;
  clock?: { now(): number };
  maxActorRingBytes?: number;
  defaultMaxEvents?: number;
  defaultTtlMs?: number;
  /** Optional authorization hook for each `sub` frame. */
  authorizeSubscribe?: (
    att: WsChannelAttachment,
    channel: string,
    params: unknown,
  ) => boolean | { allowed: boolean; scopeHash?: string } | Promise<boolean | { allowed: boolean; scopeHash?: string }>;
  /** Optional lease/token renewal hook called on `c2s.auth_refresh`. */
  onAuthRefresh?: (att: WsChannelAttachment, token?: string) => AuthRefreshResult | Promise<AuthRefreshResult>;
  /** Optional per-event authorization tag matcher. */
  matchAuthzTag?: (att: WsChannelAttachment, authzTag: string) => boolean;
}

export interface PublishChannelOptions {
  scopeHash?: string;
  authzTag?: string | null;
  maxEvents?: number;
  ttlMs?: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const EPOCH_META_KEY = "channel_epoch";
const MIN_EPOCH_PREFIX = "channel_min_auth_epoch:";
const GLOBAL_MIN_EPOCH_KEY = "channel_min_auth_epoch";

function randomBase36(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) out += (bytes[i] % 36).toString(36);
  return out;
}

function randomBase64Url(bytesLen: number): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function byteLen(s: string): number {
  return enc.encode(s).byteLength;
}

export function parseChannelCursor(cursor: string): { epoch: string; seq: number } | null {
  if (typeof cursor !== "string" || !CURSOR_RE.test(cursor)) return null;
  const idx = cursor.indexOf(":");
  const epoch = cursor.slice(0, idx);
  const seq = Number(cursor.slice(idx + 1));
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return { epoch, seq };
}

function safeJsonStringify(v: unknown): string {
  return JSON.stringify(v);
}

/**
 * Hibernatable WebSocket `channel` v2 hub backed by a Cell's synchronous DO SQLite storage.
 * Works identically inside Cloudflare `workerd` (hibernatable WebSockets) and Node/test harnesses.
 */
export class PremierChannelHub {
  readonly #opts: ChannelHubOptions;
  readonly #clock: { now(): number };
  readonly #maxActorRingBytes: number;
  readonly #defaultMaxEvents: number;
  readonly #defaultTtlMs: number;
  /** In-memory counter fallback when a mock WebSocket doesn't persist mutations cleanly across sends */
  #epochCache: string | null = null;

  constructor(opts: ChannelHubOptions) {
    this.#opts = opts;
    this.#clock = opts.clock ?? { now: () => Date.now() };
    this.#maxActorRingBytes = opts.maxActorRingBytes ?? CHANNEL_LIMITS.maxActorRingBytes;
    this.#defaultMaxEvents = Math.max(
      CHANNEL_LIMITS.minEventsCap,
      Math.min(CHANNEL_LIMITS.maxEventsCap, opts.defaultMaxEvents ?? CHANNEL_LIMITS.defaultMaxEvents),
    );
    this.#defaultTtlMs = opts.defaultTtlMs ?? CHANNEL_LIMITS.defaultTtlMs;
  }

  /** Register Cloudflare's zero-wake WebSocket auto-response pair for ping/pong keepalive ($0 idle billing). */
  registerAutoResponse(): void {
    const PairCtor = (globalThis as unknown as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown })
      .WebSocketRequestResponsePair;
    if (PairCtor && typeof this.#opts.state.setWebSocketAutoResponse === "function") {
      this.#opts.state.setWebSocketAutoResponse(new PairCtor('{"t":"ping"}', '{"t":"pong"}'));
    }
  }

  /** Current 8-char `[0-9a-z]{8}` actor channel epoch (persisted in `_premier_meta`). */
  getEpoch(): string {
    if (this.#epochCache) return this.#epochCache;
    const row = this.#opts.storage.get(`SELECT value FROM _premier_meta WHERE key = ?`, [EPOCH_META_KEY]);
    if (row && typeof row.value === "string" && /^[0-9a-z]{8}$/.test(row.value)) {
      this.#epochCache = row.value;
      return row.value;
    }
    const fresh = randomBase36(8);
    this.#opts.storage.transactionSync(() => {
      this.#opts.storage.run(`INSERT OR REPLACE INTO _premier_meta (key, value) VALUES (?, ?)`, [EPOCH_META_KEY, fresh]);
    });
    this.#epochCache = fresh;
    return fresh;
  }

  /** Rotate epoch (e.g. on PITR/reset), clearing ring log and closing active sockets with `4500 ActorReset`. */
  resetEpoch(): string {
    const fresh = randomBase36(8);
    this.#opts.storage.transactionSync(() => {
      this.#opts.storage.run(`INSERT OR REPLACE INTO _premier_meta (key, value) VALUES (?, ?)`, [EPOCH_META_KEY, fresh]);
      this.#opts.storage.run(`DELETE FROM _premier_channel_log`);
      this.#opts.storage.run(`DELETE FROM _premier_channel_watermarks`);
    });
    this.#epochCache = fresh;
    for (const ws of this.#allSockets()) {
      try {
        ws.close?.(WS_CLOSE.ACTOR_RESET, "ActorReset");
      } catch {
        // ignore closed sockets
      }
    }
    return fresh;
  }

  #validAuth(auth: ChannelAuthContext): boolean {
    const present = (field: unknown) => typeof field === "string" && field.trim().length > 0;
    return present(auth.principalId) && present(auth.sessionId) &&
      Number.isSafeInteger(auth.authEpoch) && auth.authEpoch >= 0 && Number.isFinite(auth.authExpMs) &&
      (auth.kind === undefined || auth.kind === "user" || auth.kind === "apikey") &&
      (auth.tenantId === undefined || present(auth.tenantId)) &&
      (auth.jurisdiction === undefined || present(auth.jurisdiction)) &&
      (this.#opts.requiredAuthFields ?? []).every(field => present(auth[field]));
  }

  #assertAuth(auth: ChannelAuthContext): void {
    if (!this.#validAuth(auth)) {
      throw Object.assign(new Error("Incomplete channel identity"), { code: "PREMIER_E_UNAUTHORIZED" });
    }
  }

  /** Mint a single-use 30s opaque channel handshake ticket (Zero-JWT-in-URL, ADR-0019 §1.1). */
  async mintTicket(
    actorKind: string,
    actorId: string,
    auth: ChannelAuthContext,
    ttlMs = CHANNEL_LIMITS.ticketTtlMs,
  ): Promise<{ ticket: string; expiresAtMs: number }> {
    this.#assertAuth(auth);
    const scope = JSON.stringify({ kind: auth.kind ?? "user", tenantId: auth.tenantId, jurisdiction: auth.jurisdiction });
    const { principalId, sessionId, authEpoch, authExpMs } = auth;
    const now = this.#clock.now();
    const ticket = randomBase64Url(24);
    const hash = await sha256Hex(enc.encode(ticket));
    const effectiveTtl = Math.max(1_000, Math.min(CHANNEL_LIMITS.ticketTtlMs, ttlMs));
    const expiresAtMs = Math.min(authExpMs, now + effectiveTtl);
    if (expiresAtMs <= now) {
      throw Object.assign(new Error("PREMIER_E_AUTH_EXPIRED: cannot mint ticket for expired auth"), {
        code: "PREMIER_E_AUTH_EXPIRED",
      });
    }
    this.#opts.storage.transactionSync(() => {
      this.#opts.storage.run(`DELETE FROM _premier_channel_tickets WHERE expires_at_ms <= ?`, [now]);
      this.#opts.storage.run(
        `INSERT INTO _premier_channel_tickets
           (ticket_hash, actor_kind, actor_id, principal_id, session_id, auth_epoch, auth_exp_ms, expires_at_ms, auth_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [hash, actorKind, actorId, principalId, sessionId, authEpoch, authExpMs, expiresAtMs, scope],
      );
    });
    return { ticket, expiresAtMs };
  }

  /** Atomically redeem & delete a single-use channel ticket, verifying actor binding, expiry, and revocation. */
  async redeemTicket(ticket: string, actorKind: string, actorId: string): Promise<ChannelAuthContext | null> {
    if (!ticket) return null;
    const now = this.#clock.now();
    const hash = await sha256Hex(enc.encode(ticket));
    let auth: ChannelAuthContext | null = null;
    this.#opts.storage.transactionSync(() => {
      const row = this.#opts.storage.get(
        `SELECT actor_kind, actor_id, principal_id, session_id, auth_epoch, auth_exp_ms, expires_at_ms, auth_scope
           FROM _premier_channel_tickets WHERE ticket_hash = ?`,
        [hash],
      );
      if (!row) return;
      // Single-use: always delete on first presentation attempt!
      this.#opts.storage.run(`DELETE FROM _premier_channel_tickets WHERE ticket_hash = ?`, [hash]);
      if (String(row.actor_kind) !== actorKind || String(row.actor_id) !== actorId) return;
      if (Number(row.expires_at_ms) <= now || Number(row.auth_exp_ms) <= now) return;
      const sid = String(row.session_id);
      const uid = String(row.principal_id);
      const ep = Number(row.auth_epoch);
      if (this.isSessionRevoked(sid, now) || ep < this.getMinAuthEpoch(uid)) return;
      if (typeof row.auth_scope !== "string") return;
      let scope: Pick<ChannelAuthContext, "kind" | "tenantId" | "jurisdiction">;
      try { scope = JSON.parse(row.auth_scope); } catch { return; }
      if (!scope || (scope.kind !== "user" && scope.kind !== "apikey")) return;
      const restored: ChannelAuthContext = {
        principalId: uid,
        sessionId: sid,
        authEpoch: ep,
        authExpMs: Number(row.auth_exp_ms),
        kind: scope.kind,
        ...(scope.tenantId !== undefined ? { tenantId: scope.tenantId } : {}),
        ...(scope.jurisdiction !== undefined ? { jurisdiction: scope.jurisdiction } : {}),
      };
      if (this.#validAuth(restored)) auth = restored;
    });
    return auth;
  }

  /** Record a revoked session in SQLite and immediately sever every live/hibernated socket on that session. */
  revokeSession(sessionId: string, ttlMs = 24 * 3_600_000): number {
    const now = this.#clock.now();
    this.#opts.storage.transactionSync(() => {
      this.#opts.storage.run(
        `INSERT OR REPLACE INTO _premier_revoked_sessions (session_id, revoked_at_ms, expires_at_ms) VALUES (?, ?, ?)`,
        [sessionId, now, now + Math.max(60_000, ttlMs)],
      );
    });
    return this.kick(undefined, sessionId);
  }

  /**
   * Kick sockets matching `(principalId?, sessionId?)` where `att.ep < minAuthEpoch` (if given).
   * Persists `minAuthEpoch` so reconnecting or hibernated sockets with stale epochs are also closed with `4003`.
   */
  kick(principalId?: string, sessionId?: string, minAuthEpoch?: number): number {
    if (typeof minAuthEpoch === "number" && Number.isFinite(minAuthEpoch)) {
      const key = principalId ? `${MIN_EPOCH_PREFIX}${principalId}` : GLOBAL_MIN_EPOCH_KEY;
      const cur = this.getMinAuthEpoch(principalId);
      if (minAuthEpoch > cur) {
        this.#opts.storage.transactionSync(() => {
          this.#opts.storage.run(`INSERT OR REPLACE INTO _premier_meta (key, value) VALUES (?, ?)`, [key, String(minAuthEpoch)]);
        });
      }
    }
    let closed = 0;
    for (const ws of this.#allSockets()) {
      const att = this.#readAttachment(ws);
      if (!att) continue;
      if (principalId && att.uid !== principalId) continue;
      if (sessionId && att.sid !== sessionId) continue;
      if (typeof minAuthEpoch === "number" && att.ep >= minAuthEpoch) continue;
      try {
        ws.close?.(WS_CLOSE.SESSION_REVOKED, "SessionRevoked");
      } catch {
        // ignore
      }
      closed++;
    }
    return closed;
  }

  isSessionRevoked(sessionId: string, now = this.#clock.now()): boolean {
    const row = this.#opts.storage.get(
      `SELECT 1 AS hit FROM _premier_revoked_sessions WHERE session_id = ? AND expires_at_ms > ?`,
      [sessionId, now],
    );
    return Boolean(row);
  }

  getMinAuthEpoch(principalId?: string): number {
    const globalRow = this.#opts.storage.get(`SELECT value FROM _premier_meta WHERE key = ?`, [GLOBAL_MIN_EPOCH_KEY]);
    const globalEp = globalRow ? Number(globalRow.value) || 0 : 0;
    if (!principalId) return globalEp;
    const userRow = this.#opts.storage.get(`SELECT value FROM _premier_meta WHERE key = ?`, [`${MIN_EPOCH_PREFIX}${principalId}`]);
    const userEp = userRow ? Number(userRow.value) || 0 : 0;
    return Math.max(globalEp, userEp);
  }

  /** Sweep expired tickets and expired revocation rows (called from Cell `alarm()`). */
  sweepExpired(now = this.#clock.now()): void {
    this.#opts.storage.transactionSync(() => {
      this.#opts.storage.run(`DELETE FROM _premier_channel_tickets WHERE expires_at_ms <= ?`, [now]);
      this.#opts.storage.run(`DELETE FROM _premier_revoked_sessions WHERE expires_at_ms <= ?`, [now]);
    });
  }

  /**
   * Accept a hibernatable WebSocket onto the v2 channel protocol, validating auth & the 2 KiB attachment cap,
   * and immediately emitting `s2c.welcome`.
   */
  acceptConnection(
    ws: ChannelWebSocketLike,
    auth: ChannelAuthContext,
    opts: { codec?: "json" | "cde"; leaseExpMs?: number; connId?: string } = {},
  ): WsChannelAttachment {
    this.#assertAuth(auth);
    const now = this.#clock.now();
    if (this.isSessionRevoked(auth.sessionId, now) || auth.authEpoch < this.getMinAuthEpoch(auth.principalId)) {
      ws.close?.(WS_CLOSE.SESSION_REVOKED, "SessionRevoked");
      throw Object.assign(new Error("PREMIER_E_SESSION_REVOKED: session has been revoked"), {
        code: "PREMIER_E_SESSION_REVOKED",
      });
    }
    const exp = Math.min(auth.authExpMs, opts.leaseExpMs ?? now + CHANNEL_LIMITS.defaultLeaseTtlMs);
    if (exp <= now) {
      ws.close?.(WS_CLOSE.AUTH_EXPIRED, "AuthExpired");
      throw Object.assign(new Error("PREMIER_E_AUTH_EXPIRED: credentials already expired"), {
        code: "PREMIER_E_AUTH_EXPIRED",
      });
    }
    const connId = opts.connId ?? `c_${randomBase36(10)}`;
    const att: WsChannelAttachment = {
      v: 2,
      connId,
      ...(auth.jurisdiction ? { j: auth.jurisdiction } : {}),
      ...(auth.tenantId ? { tid: auth.tenantId } : {}),
      uid: auth.principalId,
      sid: auth.sessionId,
      k: auth.kind ?? "user",
      ep: auth.authEpoch,
      exp,
      codec: opts.codec ?? "json",
      connectedAtMs: now,
      subs: {},
      rl: { w: now, n: 0 },
    };
    this.#assertAttachmentFits(att);
    this.#opts.state.acceptWebSocket?.(ws, ["__premier_ch_v2", `uid:${att.uid}`, `sid:${att.sid}`]);
    ws.serializeAttachment(att);
    this.#sendFrame(ws, att.codec, {
      t: "welcome",
      connId,
      actor: this.#opts.actorName,
      epoch: this.getEpoch(),
      serverTimeMs: now,
      authExpMs: att.exp,
      refreshBeforeMs: CHANNEL_LIMITS.refreshBeforeMs,
      maxSubsPerSocket: CHANNEL_LIMITS.maxSubsPerSocket,
    });
    return att;
  }

  /**
   * Handle an inbound `webSocketMessage(ws, raw)` wake with Dual-Gate auth revalidation,
   * 64 KiB payload cap (`4013`), 60 frames/10s rate limit (`4029`), `sub`/`unsub`/`ack`/`auth_refresh`/`ping`.
   */
  async handleMessage(ws: ChannelWebSocketLike, raw: string | ArrayBuffer | Uint8Array): Promise<void> {
    const att = this.#readAttachment(ws);
    if (!att) return;
    const now = this.#clock.now();

    // 1. Payload size cap (64 KiB -> 4013 PayloadTooLarge)
    const rawBytes =
      typeof raw === "string" ? enc.encode(raw) : raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (rawBytes.byteLength > CHANNEL_LIMITS.maxInboundBytes) {
      ws.close?.(WS_CLOSE.PAYLOAD_TOO_LARGE, "PayloadTooLarge");
      return;
    }

    // 2. Per-socket inbound rate limit (60 frames / 10s -> 4029 RateLimited)
    if (now - att.rl.w >= 10_000) {
      att.rl = { w: now, n: 1 };
    } else {
      att.rl.n += 1;
      if (att.rl.n > CHANNEL_LIMITS.maxFramesPer10s) {
        ws.serializeAttachment(att);
        ws.close?.(WS_CLOSE.RATE_LIMITED, "RateLimited");
        return;
      }
    }
    // Persist updated rate-limit counter immediately so no early-return/error path can bypass rate limiting!
    ws.serializeAttachment(att);

    // 3. Parse frame
    let msg: Record<string, unknown>;
    try {
      const decoded: unknown =
        typeof raw === "string"
          ? JSON.parse(raw)
          : att.codec === "cde"
            ? cdeDecode(rawBytes, "WIRE_EXTERNAL")
            : JSON.parse(dec.decode(rawBytes));
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
        throw new Error("expected frame object");
      }
      msg = decoded as Record<string, unknown>;
    } catch {
      ws.close?.(WS_CLOSE.PROTOCOL_ERROR, "ProtocolError");
      return;
    }

    const t = msg.t;
    // Allow `auth_refresh` ONLY within the bounded grace window (30s past expiry), with a non-empty token, and NEVER after revocation!
    const AUTH_REFRESH_GRACE_MS = 30_000;
    if (t === "auth_refresh") {
      if (this.isSessionRevoked(att.sid, now) || att.ep < this.getMinAuthEpoch(att.uid)) {
        ws.close?.(WS_CLOSE.SESSION_REVOKED, "SessionRevoked");
        return;
      }
      if (now > att.exp + AUTH_REFRESH_GRACE_MS) {
        ws.close?.(WS_CLOSE.AUTH_EXPIRED, "AuthExpired");
        return;
      }
      const token = typeof msg.token === "string" ? msg.token.trim() : "";
      if (!token) {
        ws.close?.(WS_CLOSE.AUTH_EXPIRED, "AuthExpired");
        return;
      }
      if (!this.#opts.onAuthRefresh) {
        this.#sendFrame(ws, att.codec, {
          t: "error",
          id: msg.id,
          code: "PREMIER_E_AUTH_REFRESH_UNAVAILABLE",
          message: "Auth refresh handler is not configured on this cell",
          retryable: false,
        });
        return;
      }
      const res = await this.#opts.onAuthRefresh(att, token);
      if (!res || !res.ok) {
        ws.close?.(res?.revoked ? WS_CLOSE.SESSION_REVOKED : WS_CLOSE.AUTH_EXPIRED, res?.revoked ? "SessionRevoked" : "AuthExpired");
        return;
      }
      const nextExp = Math.min(
        res.authExpMs ?? now + CHANNEL_LIMITS.defaultLeaseTtlMs,
        res.leaseExpMs ?? now + CHANNEL_LIMITS.defaultLeaseTtlMs,
      );
      if (nextExp <= now) {
        ws.close?.(WS_CLOSE.AUTH_EXPIRED, "AuthExpired");
        return;
      }
      att.exp = nextExp;
      if (typeof res.authEpoch === "number") att.ep = res.authEpoch;
      att.an = false;
      this.#saveAttachment(ws, att);
      this.#sendFrame(ws, att.codec, {
        t: "auth_ok",
        id: msg.id,
        authExpMs: att.exp,
        refreshBeforeMs: CHANNEL_LIMITS.refreshBeforeMs,
      });
      return;
    }

    // 4. Dual-Gate Inbound Auth Revalidation (ADR-0006 §2.2 & ADR-0019 §1.1)
    if (!this.#validateSocketAuth(ws, att, now, true)) return;

    if (t === "ping") {
      this.#saveAttachment(ws, att);
      this.#sendFrame(ws, att.codec, { t: "pong" });
      return;
    }

    if (t === "ack") {
      const subId = typeof msg.subId === "string" ? msg.subId : "";
      if (!subId || subId === "__proto__" || subId === "constructor" || subId === "prototype") {
        ws.close?.(WS_CLOSE.PROTOCOL_ERROR, "ProtocolError");
        return;
      }
      const sub = Object.prototype.hasOwnProperty.call(att.subs, subId) ? att.subs[subId] : undefined;
      if (sub) {
        sub.ua = 0;
        sub.ub = 0;
        if (typeof msg.cursor === "string" && CURSOR_RE.test(msg.cursor)) sub.cur = msg.cursor;
        this.#saveAttachment(ws, att);
      }
      return;
    }

    if (t === "unsub") {
      const subId = typeof msg.subId === "string" ? msg.subId : "";
      if (!subId || subId === "__proto__" || subId === "constructor" || subId === "prototype") {
        ws.close?.(WS_CLOSE.PROTOCOL_ERROR, "ProtocolError");
        return;
      }
      if (Object.prototype.hasOwnProperty.call(att.subs, subId)) {
        delete att.subs[subId];
        this.#saveAttachment(ws, att);
      }
      this.#sendFrame(ws, att.codec, { t: "unsub_ok", id: msg.id, subId });
      return;
    }

    if (t === "sub") {
      await this.#handleSubscribe(ws, att, msg, now);
      return;
    }

    this.#saveAttachment(ws, att);
    this.#sendFrame(ws, att.codec, {
      t: "error",
      id: msg.id,
      code: "PREMIER_E_UNKNOWN_FRAME",
      message: `Unknown channel frame type "${String(t)}"`,
      retryable: false,
    });
  }

  /**
   * Publish an event into the bounded SQLite ring buffer (`_premier_channel_log` + `_premier_channel_watermarks`)
   * and fan out to every subscribed hibernated WebSocket after Dual-Gate outbound auth revalidation.
   */
  publish(channelName: string, payload: unknown, opts: PublishChannelOptions = {}): { seq: number; cursor: string } {
    const now = this.#clock.now();
    const scopeHash = opts.scopeHash ?? "";
    const maxEvents = Math.max(
      CHANNEL_LIMITS.minEventsCap,
      Math.min(CHANNEL_LIMITS.maxEventsCap, opts.maxEvents ?? this.#defaultMaxEvents),
    );
    const ttlMs = Math.max(1_000, opts.ttlMs ?? this.#defaultTtlMs);
    const blob = cdeEncode(payload, "STORAGE_LOCAL");
    // Validate JSON fan-out up front so an un-fan-outable payload never commits to the log.
    safeJsonStringify(payload);
    const entryBytes = blob.byteLength;
    const epoch = this.getEpoch();
    const storage = this.#opts.storage;
    let seq = 0;

    storage.transactionSync(() => {
      // 1. Insert event row
      storage.run(
        `INSERT INTO _premier_channel_log (channel_name, scope_hash, payload_cde, byte_size, authz_tag, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [channelName, scopeHash, blob, entryBytes, opts.authzTag ?? null, now],
      );
      const inserted = storage.get(`SELECT last_insert_rowid() AS seq`);
      seq = Number(inserted?.seq ?? 0);

      // 2. Upsert watermark
      const wm = storage.get(
        `SELECT min_seq, max_seq, event_count, total_bytes FROM _premier_channel_watermarks WHERE channel_name = ? AND scope_hash = ?`,
        [channelName, scopeHash],
      );
      const prevCount = wm ? Number(wm.event_count) : 0;
      const prevBytes = wm ? Number(wm.total_bytes) : 0;
      const minSeq = wm && prevCount > 0 ? Number(wm.min_seq) : seq;
      const newCount = prevCount + 1;
      const newBytes = prevBytes + entryBytes;
      storage.run(
        `INSERT INTO _premier_channel_watermarks (channel_name, scope_hash, min_seq, max_seq, event_count, total_bytes)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (channel_name, scope_hash) DO UPDATE SET
           min_seq = excluded.min_seq,
           max_seq = excluded.max_seq,
           event_count = excluded.event_count,
           total_bytes = excluded.total_bytes`,
        [channelName, scopeHash, minSeq, seq, newCount, newBytes],
      );

      // 3. Deterministic per-scope TTL & maxEvents + 32 pruning
      const cutoffMs = now - ttlMs;
      const expired = storage.get(
        `SELECT 1 AS hit FROM _premier_channel_log WHERE channel_name = ? AND scope_hash = ? AND created_at_ms < ? LIMIT 1`,
        [channelName, scopeHash, cutoffMs],
      );
      let scopeDirty = false;
      if (expired) {
        storage.run(
          `DELETE FROM _premier_channel_log WHERE channel_name = ? AND scope_hash = ? AND created_at_ms < ?`,
          [channelName, scopeHash, cutoffMs],
        );
        scopeDirty = true;
      }
      if (newCount > maxEvents + 32 || scopeDirty) {
        const curRow = storage.get(
          `SELECT COUNT(*) AS cnt FROM _premier_channel_log WHERE channel_name = ? AND scope_hash = ?`,
          [channelName, scopeHash],
        );
        const curCnt = Number(curRow?.cnt ?? 0);
        if (curCnt > maxEvents) {
          const drop = curCnt - maxEvents;
          storage.run(
            `DELETE FROM _premier_channel_log WHERE seq IN (
               SELECT seq FROM _premier_channel_log WHERE channel_name = ? AND scope_hash = ? ORDER BY seq ASC LIMIT ?
             )`,
            [channelName, scopeHash, drop],
          );
          scopeDirty = true;
        }
      }
      if (scopeDirty) this.#refreshWatermarkInTx(channelName, scopeHash);

      // 4. Hard per-actor ring ceiling (4 MiB default)
      const totRow = storage.get(`SELECT COALESCE(SUM(total_bytes), 0) AS total FROM _premier_channel_watermarks`);
      let actorBytes = Number(totRow?.total ?? 0);
      if (actorBytes > this.#maxActorRingBytes) {
        const affected = new Set<string>();
        while (actorBytes > this.#maxActorRingBytes) {
          const batch = storage.all(
            `SELECT seq, channel_name, scope_hash, byte_size FROM _premier_channel_log ORDER BY seq ASC LIMIT 64`,
          );
          if (batch.length === 0) break;
          let maxDropSeq = 0;
          for (const r of batch) {
            maxDropSeq = Number(r.seq);
            actorBytes -= Number(r.byte_size);
            affected.add(`${String(r.channel_name)}\0${String(r.scope_hash)}`);
            if (actorBytes <= this.#maxActorRingBytes) break;
          }
          storage.run(`DELETE FROM _premier_channel_log WHERE seq <= ?`, [maxDropSeq]);
        }
        for (const pair of affected) {
          const sep = pair.indexOf("\0");
          this.#refreshWatermarkInTx(pair.slice(0, sep), pair.slice(sep + 1));
        }
      }
    });

    const cursor = `${epoch}:${seq}`;

    // Fan out to every subscribed hibernated socket with Dual-Gate OUTBOUND auth check & slow-consumer guard!
    for (const ws of this.#allSockets()) {
      const att = this.#readAttachment(ws);
      if (!att) continue;
      const matchingSubs = Object.entries(att.subs).filter(([, s]) => s.ch === channelName && s.sh === scopeHash);
      if (matchingSubs.length === 0) continue;
      // Fail closed on tagged events when `matchAuthzTag` is not configured (P0 #11)!
      if (opts.authzTag && (!this.#opts.matchAuthzTag || !this.#opts.matchAuthzTag(att, opts.authzTag))) continue;

      // Dual-Gate OUTBOUND auth revalidation BEFORE pushing sensitive data!
      if (!this.#validateSocketAuth(ws, att, now, true)) continue;

      let closed = false;
      for (const [subId, sub] of matchingSubs) {
        const frameObj = { t: "event", subId, channel: channelName, cursor, ts: now, payload };
        const wireBytes = this.#measureFrameBytes(att.codec, frameObj);
        const nextUa = (sub.ua ?? 0) + 1;
        const nextUb = (sub.ub ?? 0) + wireBytes;
        if (nextUa > CHANNEL_LIMITS.maxUnackedFrames || nextUb > CHANNEL_LIMITS.maxUnackedBytes) {
          try {
            ws.close?.(WS_CLOSE.SLOW_CONSUMER, "SlowConsumer");
          } catch {
            // ignore
          }
          closed = true;
          break;
        }
        try {
          this.#sendFrame(ws, att.codec, frameObj);
          sub.cur = cursor;
          sub.ua = nextUa;
          sub.ub = nextUb;
        } catch {
          closed = true;
          break;
        }
      }
      if (!closed) {
        try {
          this.#saveAttachment(ws, att);
        } catch {
          // ignore if socket closed concurrently
        }
      }
    }

    return { seq, cursor };
  }

  /** Inspect a channel scope's watermark (for diagnostics & tests). */
  getWatermark(channelName: string, scopeHash = ""): { minSeq: number; maxSeq: number; eventCount: number; totalBytes: number } | null {
    const row = this.#opts.storage.get(
      `SELECT min_seq, max_seq, event_count, total_bytes FROM _premier_channel_watermarks WHERE channel_name = ? AND scope_hash = ?`,
      [channelName, scopeHash],
    );
    if (!row) return null;
    return {
      minSeq: Number(row.min_seq),
      maxSeq: Number(row.max_seq),
      eventCount: Number(row.event_count),
      totalBytes: Number(row.total_bytes),
    };
  }

  async #handleSubscribe(
    ws: ChannelWebSocketLike,
    att: WsChannelAttachment,
    msg: Record<string, unknown>,
    now: number,
  ): Promise<void> {
    const reqId = msg.id;
    const channel = typeof msg.channel === "string" ? msg.channel : "";
    if (!channel) {
      this.#sendFrame(ws, att.codec, {
        t: "error",
        id: reqId,
        code: "PREMIER_E_INVALID_CHANNEL",
        message: "Subscription requires a non-empty channel name",
        retryable: false,
      });
      return;
    }
    const subId = typeof msg.subId === "string" && msg.subId ? msg.subId : `s_${randomBase36(6)}`;
    if (subId === "__proto__" || subId === "constructor" || subId === "prototype") {
      ws.close?.(WS_CLOSE.PROTOCOL_ERROR, "ProtocolError");
      return;
    }
    const alreadySub = Object.prototype.hasOwnProperty.call(att.subs, subId);
    if (!alreadySub && Object.keys(att.subs).length >= CHANNEL_LIMITS.maxSubsPerSocket) {
      this.#sendFrame(ws, att.codec, {
        t: "error",
        id: reqId,
        code: "PREMIER_E_MAX_SUBS",
        message: `At most ${CHANNEL_LIMITS.maxSubsPerSocket} subscriptions per socket`,
        retryable: false,
      });
      return;
    }

    // NEVER trust a client-supplied `scopeHash` (P0 #10): scope is always determined server-side!
    let scopeHash = "";
    if (this.#opts.authorizeSubscribe) {
      const verdict = await this.#opts.authorizeSubscribe(att, channel, msg.params);
      const allowed = typeof verdict === "boolean" ? verdict : verdict.allowed;
      if (!allowed) {
        this.#sendFrame(ws, att.codec, {
          t: "error",
          id: reqId,
          code: "PREMIER_E_FORBIDDEN",
          message: `Subscription to "${channel}" denied`,
          retryable: false,
        });
        return;
      }
      if (typeof verdict === "object" && typeof verdict.scopeHash === "string") scopeHash = verdict.scopeHash;
    }

    const epoch = this.getEpoch();
    const wm = this.getWatermark(channel, scopeHash);
    const latestSeq = wm?.maxSeq ?? 0;
    const latestCursor = `${epoch}:${latestSeq}`;
    const oldestCursor = wm && wm.eventCount > 0 ? `${epoch}:${wm.minSeq}` : latestCursor;

    let replayItems: Array<{ cursor: string; ts: number; payload: unknown }> = [];
    let needsGapResync: string | null = null;
    const sinceCursor = typeof msg.sinceCursor === "string" ? msg.sinceCursor : undefined;

    if (sinceCursor !== undefined) {
      const parsed = parseChannelCursor(sinceCursor);
      if (!parsed) {
        this.#sendFrame(ws, att.codec, {
          t: "error",
          id: reqId,
          code: "PREMIER_E_INVALID_CURSOR",
          message: `Invalid cursor "${sinceCursor}"`,
          retryable: false,
        });
        return;
      }
      if (parsed.epoch !== epoch) {
        needsGapResync = "epoch_mismatch";
      } else if (parsed.seq > latestSeq) {
        needsGapResync = "cursor_ahead_or_evicted";
      } else if (wm && wm.eventCount > 0 && parsed.seq < wm.minSeq - 1) {
        needsGapResync = "evicted_from_ring";
      } else if (latestSeq > parsed.seq) {
        const missedRows = this.#opts.storage.all(
          `SELECT seq, created_at_ms, payload_cde, authz_tag FROM _premier_channel_log
            WHERE channel_name = ? AND scope_hash = ? AND seq > ?
            ORDER BY seq ASC LIMIT ?`,
          [channel, scopeHash, parsed.seq, CHANNEL_LIMITS.maxReplayEvents + 1],
        );
        if (missedRows.length > CHANNEL_LIMITS.maxReplayEvents) {
          needsGapResync = "gap_too_large";
        } else {
          for (const row of missedRows) {
            const tag = row.authz_tag ? String(row.authz_tag) : null;
            // Fail closed on tagged events when `matchAuthzTag` is unset (P0 #11)!
            if (tag && (!this.#opts.matchAuthzTag || !this.#opts.matchAuthzTag(att, tag))) continue;
            replayItems.push({
              cursor: `${epoch}:${Number(row.seq)}`,
              ts: Number(row.created_at_ms),
              payload: cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL"),
            });
          }
        }
      }
    }

    const nextSub: ChannelSubscriptionState = { ch: channel, sh: scopeHash, cur: latestCursor, ua: 0, ub: 0 };
    const candidate: WsChannelAttachment = { ...att, subs: { ...att.subs, [subId]: nextSub } };
    try {
      this.#assertAttachmentFits(candidate);
    } catch {
      this.#sendFrame(ws, att.codec, {
        t: "error",
        id: reqId,
        code: "PREMIER_E_WS_ATTACHMENT_LIMIT",
        message: `WebSocket attachment exceeds ${CHANNEL_LIMITS.maxAttachmentBytes} B budget`,
        retryable: false,
      });
      return;
    }

    // Check slow-consumer 4008 budget on replay BEFORE sending replay frames!
    let replayFrame: { t: "events"; subId: string; channel: string; items: typeof replayItems } | null = null;
    let replayBytes = 0;
    if (!needsGapResync && replayItems.length > 0) {
      replayFrame = { t: "events", subId, channel, items: replayItems };
      replayBytes = this.#measureFrameBytes(att.codec, replayFrame);
      if (replayItems.length > CHANNEL_LIMITS.maxUnackedFrames || replayBytes > CHANNEL_LIMITS.maxUnackedBytes) {
        ws.close?.(WS_CLOSE.SLOW_CONSUMER, "SlowConsumer");
        return;
      }
    }

    att.subs[subId] = nextSub;
    this.#saveAttachment(ws, att);

    // Send `sub_ok` FIRST, then replay / gap_resync!
    this.#sendFrame(ws, att.codec, {
      t: "sub_ok",
      id: reqId,
      subId,
      channel,
      cursor: latestCursor,
      replayedCount: replayFrame ? replayItems.length : 0,
      ts: now,
    });

    if (needsGapResync && sinceCursor) {
      this.#sendFrame(ws, att.codec, {
        t: "gap_resync",
        subId,
        channel,
        requestedCursor: sinceCursor,
        oldestAvailableCursor: oldestCursor,
        latestCursor,
        reason: needsGapResync,
      });
    } else if (replayFrame) {
      this.#sendFrame(ws, att.codec, replayFrame);
      nextSub.ua = replayItems.length;
      nextSub.ub = replayBytes;
      this.#saveAttachment(ws, att);
    }
  }

  #validateSocketAuth(ws: ChannelWebSocketLike, att: WsChannelAttachment, now: number, emitPrompt: boolean): boolean {
    if (this.isSessionRevoked(att.sid, now) || att.ep < this.getMinAuthEpoch(att.uid)) {
      try {
        ws.close?.(WS_CLOSE.SESSION_REVOKED, "SessionRevoked");
      } catch {
        // ignore
      }
      return false;
    }
    if (att.exp <= now) {
      try {
        ws.close?.(WS_CLOSE.AUTH_EXPIRED, "AuthExpired");
      } catch {
        // ignore
      }
      return false;
    }
    if (emitPrompt && !att.an && now >= att.exp - CHANNEL_LIMITS.refreshBeforeMs) {
      att.an = true;
      try {
        this.#saveAttachment(ws, att);
        this.#sendFrame(ws, att.codec, {
          t: "auth_required",
          code: WS_CLOSE.AUTH_REQUIRED,
          reason: "expiring",
          graceMs: CHANNEL_LIMITS.authGraceMs,
        });
      } catch {
        // ignore
      }
    }
    return true;
  }

  #refreshWatermarkInTx(channelName: string, scopeHash: string): void {
    const agg = this.#opts.storage.get(
      `SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq, COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS total_bytes
         FROM _premier_channel_log WHERE channel_name = ? AND scope_hash = ?`,
      [channelName, scopeHash],
    );
    const cnt = Number(agg?.cnt ?? 0);
    if (cnt === 0) {
      this.#opts.storage.run(
        `DELETE FROM _premier_channel_watermarks WHERE channel_name = ? AND scope_hash = ?`,
        [channelName, scopeHash],
      );
      return;
    }
    this.#opts.storage.run(
      `INSERT INTO _premier_channel_watermarks (channel_name, scope_hash, min_seq, max_seq, event_count, total_bytes)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (channel_name, scope_hash) DO UPDATE SET
         min_seq = excluded.min_seq,
         max_seq = excluded.max_seq,
         event_count = excluded.event_count,
         total_bytes = excluded.total_bytes`,
      [channelName, scopeHash, Number(agg!.min_seq), Number(agg!.max_seq), cnt, Number(agg!.total_bytes)],
    );
  }

  #allSockets(): ChannelWebSocketLike[] {
    return this.#opts.state.getWebSockets?.("__premier_ch_v2") ?? [];
  }

  #readAttachment(ws: ChannelWebSocketLike): WsChannelAttachment | null {
    const raw = ws.deserializeAttachment?.();
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Partial<WsChannelAttachment>;
    if (obj.v !== 2 || typeof obj.connId !== "string" || typeof obj.sid !== "string") return null;
    return obj as WsChannelAttachment;
  }

  #assertAttachmentFits(att: WsChannelAttachment): void {
    const len = byteLen(JSON.stringify(att));
    if (len > CHANNEL_LIMITS.maxAttachmentBytes) {
      throw Object.assign(
        new Error(
          `PREMIER_E_WS_ATTACHMENT_LIMIT: WebSocket attachment ${len} B exceeds the ${CHANNEL_LIMITS.maxAttachmentBytes} B limit`,
        ),
        { code: "PREMIER_E_WS_ATTACHMENT_LIMIT" },
      );
    }
  }

  #saveAttachment(ws: ChannelWebSocketLike, att: WsChannelAttachment): void {
    this.#assertAttachmentFits(att);
    ws.serializeAttachment(att);
  }

  #measureFrameBytes(codec: "json" | "cde", frame: unknown): number {
    if (codec === "cde") return cdeEncode(frame, "WIRE_EXTERNAL").byteLength;
    return byteLen(safeJsonStringify(frame));
  }

  #sendFrame(ws: ChannelWebSocketLike, codec: "json" | "cde", frame: unknown): void {
    if (codec === "cde") {
      ws.send(cdeEncode(frame, "WIRE_EXTERNAL"));
    } else {
      ws.send(safeJsonStringify(frame));
    }
  }
}
