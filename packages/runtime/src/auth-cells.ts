// SPDX-License-Identifier: MIT OR Apache-2.0
import type { PremierCellRuntime } from "./index.ts";
import type { OutboxRecord } from "./flow-control.ts";
import { evaluateGcra } from "./schedulers.ts";
import { assertValidExecutionId, constantTimeEqual } from "./spillover.ts";
import {
  AuthError, checkScope, forbidden, freezeAuth, grants, unauthorized, utf8, validId,
  type AuthContext, type AuthScope, type Grants,
} from "./auth-tokens.ts";

type MaybePromise<T> = T | Promise<T>;
export interface RevocationTargets {
  /** Routes are trusted, already tenant-bound control-plane operations. Each must tolerate retries. */
  kick(channelId: string, subjectId: string, sessionId: string, minEpoch?: number): MaybePromise<void>;
  /** Deliver to revokeExecution on the owning workflow cell, including when the start is still in flight. */
  cancel(workflowCell: string, executionId: string): MaybePromise<void>;
  suspend(scheduleId: string): MaybePromise<void>;
  revokeKey(prefix: string, hash: string): MaybePromise<void>;
}

/**
 * Trusted workflow-cell receiver for a user revocation. Delivery and start can arrive in either
 * order. Fence the ID at the actual admission write so all start paths, including after eviction,
 * see the same decision. Execution IDs must be unique and must not be reused.
 */
export function revokeExecution(runtime: PremierCellRuntime, scope: AuthScope, executionId: string): void {
  runtime.assertOperational();
  checkScope(scope, runtime);
  runtime.assertCallerTenant(scope.tenantId);
  assertValidExecutionId(executionId);
  const db = runtime.storage;
  db.transactionSync(() => {
    db.run("INSERT INTO _premier_meta(key,value) VALUES(?,'1') ON CONFLICT(key) DO NOTHING", ["auth.denied:" + executionId]);
    runtime.requestCancel(executionId);
  });
}

export interface RateLimit { emissionMs: number; burst: number }
export interface KeyGrant extends AuthScope {
  subjectId: string;
  authEpoch: number;
  scopes: readonly string[];
  issuedAtMs: number;
  expiresAtMs: number;
  rateLimit?: RateLimit;
}

function checkId(id: string) {
  if (!validId(id)) forbidden();
  return id;
}
function checkHash(hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash)) forbidden();
  return hash;
}

function bind(rt: PremierCellRuntime, kind: string, id: string, ddl: string) {
  rt.assertOperational();
  rt.assertCallerTenant(rt.tenantId);
  const tag = JSON.stringify([kind, rt.tenantId, rt.jurisdiction, checkId(id)]);
  rt.storage.transactionSync(() => {
    rt.storage.run("INSERT INTO _premier_meta(key,value) VALUES('auth.binding',?) ON CONFLICT(key) DO NOTHING", [tag]);
    if (rt.storage.get("SELECT value FROM _premier_meta WHERE key='auth.binding'")?.value !== tag) forbidden();
    rt.storage.exec(ddl);
  });
  return Object.freeze({ tenantId: rt.tenantId, jurisdiction: rt.jurisdiction });
}

const USERS = `
CREATE TABLE IF NOT EXISTS _session_user (
  id INTEGER PRIMARY KEY CHECK(id=1), roles TEXT NOT NULL, scopes TEXT NOT NULL,
  epoch INTEGER NOT NULL, revoked_before INTEGER NOT NULL, disabled INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS _session_records (
  sid TEXT PRIMARY KEY, epoch INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER
);
CREATE TABLE IF NOT EXISTS _session_ws_leases (
  sid TEXT NOT NULL, channel TEXT NOT NULL, lease_until INTEGER NOT NULL, PRIMARY KEY(sid,channel)
);
CREATE TABLE IF NOT EXISTS _user_api_key_refs (
  hash TEXT PRIMARY KEY, prefix TEXT NOT NULL, epoch INTEGER NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS _user_active_executions (
  id TEXT PRIMARY KEY, cell TEXT NOT NULL, epoch INTEGER NOT NULL, started INTEGER NOT NULL, lease_until INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS _user_schedules (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, scopes TEXT NOT NULL, epoch INTEGER NOT NULL, created INTEGER NOT NULL
)`;

/** One dedicated control cell per (jurisdiction, tenant, subject). Never share its storage with application code. */
export class UserSessionCell {
  readonly scope: AuthScope;
  readonly subjectId: string;
  readonly #rt: PremierCellRuntime;
  readonly #targets: RevocationTargets;

  constructor(runtime: PremierCellRuntime, subjectId: string, targets: RevocationTargets) {
    this.#rt = runtime;
    this.#targets = targets;
    this.subjectId = subjectId;
    this.scope = bind(runtime, "user", subjectId, USERS);
    runtime.registerAlarmService(this);
  }
  get #db() {
    this.#rt.assertOperational();
    this.#rt.assertCallerTenant(this.scope.tenantId);
    return this.#rt.storage;
  }
  get #now() { return this.#rt.clock.now(); }
  #active() {
    const row = this.#db.get("SELECT * FROM _session_user WHERE id=1 AND disabled=0");
    if (!row) unauthorized();
    return {
      epoch: Number(row.epoch), revokedBefore: Number(row.revoked_before),
      roles: JSON.parse(String(row.roles)) as string[], scopes: JSON.parse(String(row.scopes)) as string[],
    };
  }

  provision(input: Grants) {
    const roles = JSON.stringify(grants(input.roles)), scopes = JSON.stringify(grants(input.scopes));
    this.#db.transactionSync(() => {
      const old = this.#db.get("SELECT * FROM _session_user WHERE id=1");
      if (old && !old.disabled && (old.roles !== roles || old.scopes !== scopes)) this.#invalidate(false);
      this.#db.run(`INSERT INTO _session_user VALUES(1,?,?,1,-1,0) ON CONFLICT(id)
        DO UPDATE SET roles=excluded.roles,scopes=excluded.scopes,disabled=0`, [roles, scopes]);
    });
    this.#rt.syncAlarm();
  }

  createSession(expiresAtMs: number): AuthContext {
    return this.#db.transactionSync(() => {
      const now = this.#now, user = this.#active(), sid = crypto.randomUUID();
      if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now) forbidden();
      this.#db.run("DELETE FROM _session_records WHERE expires<=? OR epoch<>? OR revoked IS NOT NULL", [now, user.epoch]);
      this.#db.run("INSERT INTO _session_records VALUES(?,?,?,?,NULL)", [sid, user.epoch, now, expiresAtMs]);
      return this.session(sid);
    });
  }

  session(sid: string): AuthContext {
    const user = this.#active();
    const row = this.#db.get("SELECT * FROM _session_records WHERE sid=? AND epoch=? AND revoked IS NULL AND expires>?",
      [sid, user.epoch, this.#now]);
    if (!row) unauthorized();
    return freezeAuth({
      ...this.scope, subjectId: this.subjectId, sessionId: sid, method: "session",
      authEpoch: user.epoch, issuedAtMs: Number(row.created), expiresAtMs: Number(row.expires),
      roles: user.roles, scopes: user.scopes,
    });
  }

  /** Compare against the revocation watermark even if the IdP issues no epoch claim. */
  checkIdentity(issuedAtMs: number) {
    const user = this.#active();
    if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= user.revokedBefore || issuedAtMs > this.#now) unauthorized();
    return user.epoch;
  }

  #check(auth: AuthContext) {
    checkScope(this.scope, auth);
    const current = this.#active();
    if (auth.subjectId !== this.subjectId || auth.authEpoch !== current.epoch ||
        !Number.isSafeInteger(auth.expiresAtMs) || auth.expiresAtMs <= this.#now) unauthorized();
    if (auth.method === "session") return this.session(auth.sessionId ?? unauthorized());
    if (auth.method === "apiKey") {
      if (!this.#db.get("SELECT 1 FROM _user_api_key_refs WHERE hash=? AND expires>? AND epoch=?",
        [auth.sessionId, this.#now, current.epoch])) unauthorized();
    } else if (auth.method === "jwt" || auth.method === "cfAccess") {
      this.checkIdentity(auth.issuedAtMs);
    } else forbidden();
    return auth;
  }

  linkKey(auth: AuthContext, prefix: string, hash: string, scopes: readonly string[], expires: number) {
    return this.#db.transactionSync(() => {
      const principal = this.#check(auth);
      if (principal.method === "apiKey" || !/^[A-Za-z0-9_-]{8}$/.test(prefix) || !Number.isSafeInteger(expires) ||
          expires <= this.#now || !scopes.length || !scopes.every(s => principal.scopes.includes(s))) forbidden();
      this.#db.run("DELETE FROM _user_api_key_refs WHERE expires<=?", [this.#now]);
      this.#db.run("INSERT INTO _user_api_key_refs VALUES(?,?,?,?)", [checkHash(hash), prefix, principal.authEpoch, expires]);
      return { ...this.scope, subjectId: this.subjectId, issuedAtMs: this.#now, authEpoch: principal.authEpoch,
        scopes: grants(scopes), expiresAtMs: expires };
    });
  }

  checkKey(auth: AuthContext) { this.#check(auth); }

  unlinkKey(hash: string) {
    this.#db.transactionSync(() => {
      const key = this.#db.get("SELECT prefix FROM _user_api_key_refs WHERE hash=?", [checkHash(hash)]);
      if (!key) return;
      this.#queue("revokeKey", [String(key.prefix), hash]);
      this.#kick(hash);
      this.#db.run("DELETE FROM _user_api_key_refs WHERE hash=?", [hash]);
    });
    this.#rt.syncAlarm();
  }

  registerLease(auth: AuthContext, channel: string) {
    return this.#db.transactionSync(() => {
      const principal = this.#check(auth);
      const sid = principal.sessionId ?? unauthorized();
      const db = this.#db, now = this.#now;
      db.run("DELETE FROM _session_ws_leases WHERE lease_until<=?", [now]);
      if (Number(db.get("SELECT count(*) n FROM _session_ws_leases WHERE sid=? AND channel<>?", [sid, checkId(channel)])?.n) >= 64) {
        throw new AuthError(429, "ERR_SESSION_CHANNEL_LIMIT");
      }
      const until = Math.min(principal.expiresAtMs, now + 360_000);
      db.run(`INSERT INTO _session_ws_leases VALUES(?,?,?) ON CONFLICT(sid,channel)
        DO UPDATE SET lease_until=excluded.lease_until`, [sid, channel, until]);
      return until;
    });
  }
  unregisterLease(sid: string, channel: string) {
    this.#db.run("DELETE FROM _session_ws_leases WHERE sid=? AND channel=?", [sid, channel]);
  }

  registerExecution(auth: AuthContext, id: string, cell: string, leaseUntil = Number.MAX_SAFE_INTEGER) {
    this.#db.transactionSync(() => {
      this.#check(auth);
      const db = this.#db, now = this.#now;
      if (!Number.isSafeInteger(leaseUntil) || leaseUntil <= now) forbidden();
      db.run("DELETE FROM _user_active_executions WHERE lease_until<=?", [now]);
      const existing = db.get("SELECT * FROM _user_active_executions WHERE id=?", [checkId(id)]);
      if (existing && (existing.cell !== cell || existing.epoch !== auth.authEpoch)) forbidden();
      if (!existing && Number(db.get("SELECT count(*) n FROM _user_active_executions")?.n) >= 256) {
        throw new AuthError(429, "ERR_USER_ACTIVE_EXECUTION_LIMIT");
      }
      db.run(`INSERT INTO _user_active_executions VALUES(?,?,?,?,?) ON CONFLICT(id)
        DO UPDATE SET lease_until=excluded.lease_until`, [id, checkId(cell), auth.authEpoch, now, leaseUntil]);
    });
  }
  unregisterExecution(id: string, cell: string) {
    this.#db.run("DELETE FROM _user_active_executions WHERE id=? AND cell=?", [id, cell]);
  }

  registerSchedule(auth: AuthContext, id: string, scopes: readonly string[], owner: "tenant" | "user") {
    this.#db.transactionSync(() => {
      const principal = this.#check(auth);
      if (!["tenant", "user"].includes(owner) || !scopes.every(s => principal.scopes.includes(s))) forbidden();
      this.#db.run("INSERT INTO _user_schedules VALUES(?,?,?,?,?)",
        [checkId(id), owner, JSON.stringify(grants(scopes)), principal.authEpoch, this.#now]);
    });
  }
  schedule(id: string) {
    const row = this.#db.get("SELECT * FROM _user_schedules WHERE id=?", [id]);
    if (!row || row.owner === "user" && this.#active().epoch !== row.epoch) unauthorized();
    return freezeAuth({ ...this.scope, method: "schedule", sessionId: null, subjectId: id, roles: [],
      scopes: JSON.parse(String(row.scopes)), authEpoch: Number(row.epoch), issuedAtMs: Number(row.created),
      expiresAtMs: Number.MAX_SAFE_INTEGER });
  }

  logout(sid: string) {
    this.#db.transactionSync(() => {
      this.#db.run("UPDATE _session_records SET revoked=? WHERE sid=? AND revoked IS NULL", [this.#now, sid]);
      this.#kick(sid);
    });
    this.#rt.syncAlarm();
  }
  revokeAll(deprovision = false) {
    this.#db.transactionSync(() => this.#invalidate(deprovision));
    this.#rt.syncAlarm();
  }
  #invalidate(deprovision: boolean) {
    const row = this.#db.get("SELECT epoch,disabled FROM _session_user WHERE id=1");
    if (!row || row.disabled) return;
    const next = Number(row.epoch) + 1;
    this.#db.run("UPDATE _session_user SET epoch=?,revoked_before=?,disabled=? WHERE id=1",
      [next, this.#now, deprovision ? 1 : 0]);
    this.#kick(undefined, next);
    for (const r of this.#db.all("SELECT prefix,hash FROM _user_api_key_refs")) this.#queue("revokeKey", [r.prefix, r.hash]);
    for (const r of this.#db.all("SELECT cell,id FROM _user_active_executions")) this.#queue("cancel", [r.cell, r.id]);
    for (const r of this.#db.all("SELECT id FROM _user_schedules WHERE owner='user' AND epoch=?", [row.epoch])) {
      this.#queue("suspend", [r.id]);
    }
    this.#db.run("DELETE FROM _user_api_key_refs");
    this.#db.run("DELETE FROM _user_active_executions");
  }

  #kick(sid?: string, epoch?: number) {
    const filter = sid ? " WHERE sid=?" : "";
    for (const lease of this.#db.all("SELECT * FROM _session_ws_leases" + filter, sid ? [sid] : [])) {
      if (Number(lease.lease_until) > this.#now) this.#queue("kick", [lease.channel, this.subjectId, lease.sid, epoch ?? null]);
    }
    this.#db.run("DELETE FROM _session_ws_leases" + filter, sid ? [sid] : []);
  }

  #queue(action: keyof RevocationTargets, payload: unknown[]) {
    this.#rt.outbox.enqueueInTx(this.#rt.doId, {
      targetKind: "event", targetRef: "premier.auth:" + action, payload,
      idempotencyKey: "auth:" + crypto.randomUUID(), maxAttempts: 16,
    });
  }
  async #dispatch(item: OutboxRecord) {
    if (item.executionId !== this.#rt.doId || item.targetKind !== "event" || !Array.isArray(item.payload)) forbidden();
    const [a, b, c, d] = item.payload;
    switch (item.targetRef) {
      case "premier.auth:kick": return this.#targets.kick(a, b, c, d ?? undefined);
      case "premier.auth:cancel": return this.#targets.cancel(a, b);
      case "premier.auth:suspend": return this.#targets.suspend(a);
      case "premier.auth:revokeKey": return this.#targets.revokeKey(a, b);
      default: forbidden();
    }
  }
  nextDueMs() { return this.#rt.outbox.nextDueMs(); }
  async pump() {
    const result = await this.#rt.outbox.pumpOutbox(item => this.#dispatch(item), { maxConcurrent: 6, limit: 64 });
    return result.delivered;
  }
}

const KEYS = `CREATE TABLE IF NOT EXISTS _api_keys (
  hash TEXT PRIMARY KEY, tenant TEXT NOT NULL, subject TEXT NOT NULL, epoch INTEGER NOT NULL,
  scopes TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER,
  emission INTEGER, burst INTEGER, tat INTEGER NOT NULL
)`;

export class ApiKeyCell {
  readonly #rt: PremierCellRuntime;
  readonly scope: AuthScope;
  readonly prefix: string;

  constructor(runtime: PremierCellRuntime, prefix: string) {
    if (!/^[A-Za-z0-9_-]{8}$/.test(prefix)) forbidden();
    this.#rt = runtime;
    this.scope = bind(runtime, "key", prefix, KEYS);
    this.prefix = prefix;
  }
  get #db() {
    this.#rt.assertOperational();
    this.#rt.assertCallerTenant(this.scope.tenantId);
    return this.#rt.storage;
  }
  store(hash: string, grant: KeyGrant) {
    checkScope(this.scope, grant);
    const rate = grant.rateLimit;
    if (rate && ![rate.emissionMs, rate.burst].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 86_400_000)) forbidden();
    this.#db.run("INSERT INTO _api_keys VALUES(?,?,?,?,?,?,?,NULL,?,?,0)", [
      checkHash(hash), this.scope.tenantId, checkId(grant.subjectId), grant.authEpoch, JSON.stringify(grants(grant.scopes)),
      grant.issuedAtMs, grant.expiresAtMs, rate?.emissionMs ?? null, rate?.burst ?? null,
    ]);
  }

  verify(hash: string, scope: AuthScope) {
    checkScope(this.scope, scope);
    return this.#db.transactionSync(() => {
      const now = this.#rt.clock.now();
      const row = this.#db.get("SELECT * FROM _api_keys WHERE hash=? AND tenant=? AND revoked IS NULL AND expires>?",
        [checkHash(hash), scope.tenantId, now]);
      if (!row || !constantTimeEqual(utf8.encode(String(row.hash)), utf8.encode(hash))) unauthorized();
      const limited = row.emission !== null;
      if (limited) {
        const decision = evaluateGcra({
          tatMs: Number(row.tat), nowMs: now, emissionMs: Number(row.emission), burst: Number(row.burst),
        });
        if (!decision.allowed) throw new AuthError(429, "PREMIER_E_KEY_RATE_LIMIT");
        this.#db.run("UPDATE _api_keys SET tat=? WHERE hash=?", [decision.newTatMs, hash]);
      }
      return {
        limited,
        auth: freezeAuth({ ...this.scope, subjectId: String(row.subject), sessionId: hash, method: "apiKey",
          authEpoch: Number(row.epoch), roles: [], scopes: JSON.parse(String(row.scopes)),
          issuedAtMs: Number(row.created), expiresAtMs: Number(row.expires) }),
      };
    });
  }

  revoke(hash: string) {
    this.#db.run("UPDATE _api_keys SET revoked=? WHERE hash=? AND revoked IS NULL AND tenant=?",
      [this.#rt.clock.now(), checkHash(hash), this.scope.tenantId]);
  }
}
