// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0027. One service per tenant in the jurisdiction-pinned Cell. Pure Web APIs.
import { decode, encode } from "@premierdev/cde";
import { SecretRef, type StandardSchemaV1 } from "@premierdev/core";
import { MANAGED_WEBHOOK_PREFIX, OutboxInboxEngine } from "./flow-control.ts";
import type { OtelTracerLike } from "./otel.ts";
import type { DoStorageAdapter } from "./schema.ts";
import { normalizeJurisdiction, type Jurisdiction } from "./spillover.ts";
import { inbound, type VerifiedWebhook } from "./webhooks-inbound.ts";
import { guard, messageId, outbound, send, sign, type DeliveryResult, type Events, type WebhookDefinition,
         type WebhookEgress } from "./webhooks-outbound.ts";
import {
  bounded, bytes, fail, identifier, MAX_BODY, MAX_GRACE, resolveKey, trace, unwrapKey, utf8, wrapKey,
  type Bytes, type ResolveSecret, type TenantWebhookSecret, type WebhookKeys,
} from "./webhooks-shared.ts";

export type { WebhookBindings, WebhookInboundOptions, VerifiedWebhook } from "./webhooks-inbound.ts";
export type { WebhookDefinition, WebhookEgress } from "./webhooks-outbound.ts";
export type { TenantWebhookSecret, WebhookKeys } from "./webhooks-shared.ts";
export const webhook = Object.freeze({ inbound, outbound });

const DDL = `
CREATE TABLE IF NOT EXISTS _premier_webhooks (
  tenant_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL,
  secret_ciphertext BLOB NOT NULL,
  secret_kid INTEGER NOT NULL CHECK (secret_kid > 0),
  prev_secret_ciphertext BLOB,
  prev_secret_kid INTEGER CHECK (prev_secret_kid > 0),
  prev_secret_expires_at INTEGER,
  key_revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','open','half_open','disabled')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  open_cycles INTEGER NOT NULL DEFAULT 0,
  circuit_open_until INTEGER,
  probe_in_flight_until INTEGER,
  lease_id TEXT,
  disabled_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,endpoint_id)
) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS idx_webhooks_active ON _premier_webhooks(tenant_id,endpoint_id)
  WHERE state IN ('active','half_open');
CREATE INDEX IF NOT EXISTS idx_webhooks_circuit_probe ON _premier_webhooks(circuit_open_until)
  WHERE state='open' AND circuit_open_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_webhooks_outbox ON _premier_outbox(target_ref,status,available_at_ms)
  WHERE target_kind='webhook';`;

const LEASE = 15_000;
const TTL = 72 * 3600_000;
const BACKOFF = [30, 120, 600, 1800, 7200, 21600, 54000];
type State = "active" | "open" | "half_open" | "disabled";
type Row = Record<string, unknown>;
type EventInput<S> = S extends StandardSchemaV1<infer Input, unknown> ? Input : never;
interface Claim {
  endpointId: string;
  lease: string;
  deliveryId: string;
  attempt: number;
  payload: unknown;
}
export interface WebhookServiceOptions<E extends Events = Events> {
  storage: DoStorageAdapter;
  tenantId: string;
  jurisdiction?: Jurisdiction;
  keys: WebhookKeys;
  definition: WebhookDefinition<E>;
  egress: WebhookEgress;
  resolveSecret?: ResolveSecret;
  clock?: { now(): number };
  tracer?: OtelTracerLike;
  maxEndpoints?: number;
  maxFanout?: number;
  maxQueuedPerEndpoint?: number;
  assertOperational?(): void;
  dispatchEpoch?(): number | string | null;
  syncAlarm?(dueMs: number | null): void;
  /** Synchronous hook for durable domain writes in the disable transaction. */
  onEvent?(event: { type: "premier.webhook.endpoint_disabled"; endpointId: string; tenantId: string; reason: string }): void;
}
export interface WebhookSubscription {
  endpointId: string;
  url: string;
  events: readonly string[];
  secret: SecretRef;
}
export interface WebhookEndpoint {
  endpointId: string;
  url: string;
  events: string[];
  state: State;
  consecutiveFailures: number;
  disabledReason: string | null;
}
function match(filter: string, event: string): boolean {
  return filter.endsWith("*") ? event.startsWith(filter.slice(0, -1)) : filter === event;
}
function synchronous(result: unknown) {
  if (typeof (result as PromiseLike<unknown>)?.then === "function") fail("ASYNC_HANDLER");
}

export class WebhookService<E extends Events = Events> {
  readonly #opts: WebhookServiceOptions<E>;
  readonly #db: DoStorageAdapter;
  readonly #clock: { now(): number };
  readonly #tenant: string;
  readonly #keys: WebhookKeys;
  readonly #inbox: OutboxInboxEngine;

  constructor(options: WebhookServiceOptions<E>) {
    this.#opts = { ...options, definition: outbound(options.definition), jurisdiction: normalizeJurisdiction(options.jurisdiction) };
    this.#db = options.storage;
    this.#clock = options.clock ?? Date;
    this.#tenant = identifier(options.tenantId);
    this.#keys = options.keys;
    bounded(options.maxEndpoints ?? 25, 25);
    bounded(options.maxFanout ?? 25, 25);
    bounded(options.maxQueuedPerEndpoint ?? 1000, 1000);
    if (!(options.egress?.runtime === "cloudflare" ||
        options.egress?.runtime === "self-hosted" && typeof options.egress.proxy?.fetch === "function")) fail("EGRESS");
    this.#db.exec(DDL);
    this.#inbox = new OutboxInboxEngine({ storage: this.#db, clock: this.#clock, syncAlarm: () => this.#notify() });
  }

  #ref(id: string) { return MANAGED_WEBHOOK_PREFIX + this.#tenant + ":" + identifier(id); }
  #notify() { this.#opts.syncAlarm?.(this.nextDueMs()); }
  #epoch() {
    this.#opts.assertOperational?.();
    const epoch = this.#opts.dispatchEpoch?.();
    if (epoch === null) fail("FENCED");
    return epoch;
  }
  #check(epoch: number | string | undefined) {
    if (epoch !== this.#epoch()) fail("FENCED");
  }
  #row(id: string) {
    return this.#db.get("SELECT * FROM _premier_webhooks WHERE tenant_id=? AND endpoint_id=?", [this.#tenant, identifier(id)])
      ?? fail("ENDPOINT");
  }
  #slot(row: Row, slot: "current" | "prev"): TenantWebhookSecret {
    const prefix = slot === "current" ? "" : "prev_";
    return {
      tenantId: this.#tenant, endpointId: String(row.endpoint_id), slot,
      ciphertext: bytes(row[prefix + "secret_ciphertext"] as Uint8Array),
      kid: Number(row[prefix + "secret_kid"]),
      ...(slot === "prev" && { expiresAtMs: Number(row.prev_secret_expires_at) }),
    };
  }
  /** Provision ciphertext into a trusted Edge binding without resolving a Cell on ingress. */
  wrappedSecrets(endpointId: string): TenantWebhookSecret[] {
    this.#epoch();
    const row = this.#row(endpointId);
    if (row.state === "disabled") fail("DISABLED");
    const result = [this.#slot(row, "current")];
    if (Number(row.prev_secret_expires_at) > this.#clock.now()) result.push(this.#slot(row, "prev"));
    return result;
  }

  /** Only expose this over trusted, authenticated Cell RPC. All handler writes commit with the inbox. */
  receive<T>(message: VerifiedWebhook<T>, handle: (payload: T, meta: VerifiedWebhook<T>) => void) {
    this.#epoch();
    if (message.tenantId !== this.#tenant || message.jurisdiction !== this.#opts.jurisdiction) fail("ROUTING");
    const prefix = "premier:webhook:in:" + this.#tenant + ":" + identifier(message.provider) + ":";
    let identity = "id:" + identifier(message.deliveryId);
    if (message.provider === "github" || message.provider === "linear") {
      // An unsigned header can be changed across retries or reused for a different signed body.
      if (!message.bodyDigest || !/^[a-f0-9]{64}$/.test(message.bodyDigest)) fail("IDENTITY");
      identity = "digest:" + message.bodyDigest;
    }
    const { duplicate } = this.#inbox.receiveInbox({
      idempotencyKey: prefix + identity, ttlMs: TTL,
      handler: () => {
        synchronous(handle(message.payload, message));
        return true;
      },
    });
    return { duplicate };
  }

  list(): WebhookEndpoint[] {
    this.#epoch();
    return this.#db.all(`SELECT endpoint_id,url,events_json,state,consecutive_failures,disabled_reason
      FROM _premier_webhooks WHERE tenant_id=? ORDER BY endpoint_id`, [this.#tenant]).map(r => ({
      endpointId: String(r.endpoint_id), url: String(r.url), events: JSON.parse(String(r.events_json)),
      state: r.state as State, consecutiveFailures: Number(r.consecutive_failures), disabledReason: r.disabled_reason as string | null,
    }));
  }

  async #seal(id: string, secret: SecretRef, kid: number) {
    const raw = await resolveKey(secret, this.#opts.resolveSecret, true);
    try { return await wrapKey(this.#keys, this.#tenant, id, "current", kid, raw); }
    finally { raw.fill(0); }
  }
  async subscribe({ endpointId, url, events, secret }: WebhookSubscription) {
    const epoch = this.#epoch();
    const id = identifier(endpointId);
    const target = guard(url);
    if (!Array.isArray(events) || !events.length || events.length > 100 ||
        events.some(e => typeof e !== "string" || !e.length || !/^[a-zA-Z0-9_.@-]{0,160}\*?$/.test(e))) fail("FILTER");
    const filters = JSON.stringify(events);
    const kid = this.#keys.currentKid();
    const ciphertext = await this.#seal(id, secret, kid);
    this.#check(epoch);
    this.#db.transactionSync(() => {
      if (this.#keys.currentKid() !== kid) fail("KEY_CHANGED");
      const count = this.#db.get("SELECT COUNT(*) AS n FROM _premier_webhooks WHERE tenant_id=?", [this.#tenant]);
      if (Number(count?.n) >= (this.#opts.maxEndpoints ?? 25)) fail("QUOTA");
      const now = this.#clock.now();
      this.#db.run(`INSERT INTO _premier_webhooks
        (tenant_id,endpoint_id,url,events_json,secret_ciphertext,secret_kid,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?)`, [this.#tenant, id, target, filters, ciphertext, kid, now, now]);
    });
    this.#notify();
  }

  async rotateSecret(id: string, secret: SecretRef, graceMs: number) {
    bounded(graceMs, MAX_GRACE, 0);
    const epoch = this.#epoch();
    const row = this.#row(id);
    const kid = this.#keys.currentKid();
    const fresh = await this.#seal(id, secret, kid);
    let prev: Bytes | null = null;
    if (graceMs) {
      const raw = await unwrapKey(this.#keys, this.#slot(row, "current"));
      try { prev = await wrapKey(this.#keys, this.#tenant, id, "prev", kid, raw); }
      finally { raw.fill(0); }
    }
    this.#check(epoch);
    const now = this.#clock.now();
    if (this.#keys.currentKid() !== kid || !this.#db.get(`UPDATE _premier_webhooks
        SET secret_ciphertext=?,secret_kid=?,prev_secret_ciphertext=?,prev_secret_kid=?,prev_secret_expires_at=?,
            key_revision=key_revision+1,updated_at=?
        WHERE tenant_id=? AND endpoint_id=? AND key_revision=? RETURNING endpoint_id`,
      [fresh, kid, prev, prev ? kid : null, prev ? now + graceMs : null, now, this.#tenant, id, row.key_revision])) fail("KEY_CHANGED");
    this.#notify();
  }

  /** Complete WebCrypto before the restore transaction. The returned sync hook checks every revision. */
  async prepareRekey(kid: number) {
    const changes: Array<{ id: string; revision: unknown; current: Bytes; prev: Bytes | null }> = [];
    for (const row of this.#db.all("SELECT * FROM _premier_webhooks WHERE tenant_id=?", [this.#tenant])) {
      if (row.secret_kid === kid && (row.prev_secret_kid === null || row.prev_secret_kid === kid)) continue;
      const id = String(row.endpoint_id);
      const seal = async (slot: "current" | "prev") => {
        const raw = await unwrapKey(this.#keys, this.#slot(row, slot));
        try { return await wrapKey(this.#keys, this.#tenant, id, slot, kid, raw); }
        finally { raw.fill(0); }
      };
      changes.push({ id, revision: row.key_revision, current: await seal("current"),
        prev: row.prev_secret_kid === null ? null : await seal("prev") });
    }
    return (currentKid: number): number => {
      if (currentKid !== kid || this.#keys.currentKid() !== kid) fail("KEY_CHANGED");
      for (const change of changes) {
        if (!this.#db.get(`UPDATE _premier_webhooks SET secret_ciphertext=?,secret_kid=?,prev_secret_ciphertext=?,
          prev_secret_kid=?,key_revision=key_revision+1 WHERE tenant_id=? AND endpoint_id=? AND key_revision=?
          RETURNING endpoint_id`, [change.current, kid, change.prev, change.prev ? kid : null,
          this.#tenant, change.id, change.revision])) fail("KEY_CHANGED");
      }
      return changes.length;
    };
  }
  async rekeyLocalAeadTables(kid = this.#keys.currentKid()) {
    const epoch = this.#epoch();
    const apply = await this.prepareRekey(kid);
    this.#check(epoch);
    return this.#db.transactionSync(() => apply(kid));
  }

  #schema(event: string): StandardSchemaV1 {
    const { events } = this.#opts.definition;
    if (!Object.hasOwn(events, identifier(event))) fail("EVENT");
    return events[event];
  }
  #capacity(ref: string) {
    const count = this.#db.get(`SELECT COUNT(*) AS n FROM _premier_outbox WHERE target_kind='webhook'
      AND target_ref=? AND status='PENDING'`, [ref]);
    if (Number(count?.n) >= (this.#opts.maxQueuedPerEndpoint ?? 1000)) fail("QUOTA");
  }
  #enqueue(event: string, value: unknown, executionId: string) {
    // Reject unencodable values (especially Secret) before JSON serialization can erase their type.
    encode(value, "STORAGE_LOCAL");
    const body = JSON.stringify({ type: event, data: value });
    if (utf8.encode(body).length > MAX_BODY) fail("TOO_LARGE");
    const now = this.#clock.now();
    const payload = encode({ body, createdAt: now }, "STORAGE_LOCAL");
    const rows = this.#db.all(`SELECT endpoint_id,events_json,circuit_open_until FROM _premier_webhooks
      WHERE tenant_id=? AND state!='disabled' ORDER BY endpoint_id`, [this.#tenant])
      .filter(row => (JSON.parse(String(row.events_json)) as string[]).some(filter => match(filter, event)));
    if (rows.length > (this.#opts.maxFanout ?? 25)) fail("QUOTA");
    const refs = rows.map(row => this.#ref(String(row.endpoint_id)));
    for (const ref of refs) this.#capacity(ref);
    return refs.map((ref, index) => {
      const id = messageId(now);
      this.#db.run(`INSERT INTO _premier_outbox
        (idempotency_key,execution_id,target_kind,target_ref,payload_cde,available_at_ms,max_attempts)
        VALUES (?,?,'webhook',?,?,?,8)`,
        [id, executionId, ref, payload, Math.max(now, Number(rows[index].circuit_open_until))]);
      return id;
    });
  }

  /** Use inside transactionSync with a synchronous schema and call syncAlarm after the outer commit. */
  emitInTx<K extends keyof E & string>(event: K, payload: EventInput<E[K]>, executionId = this.#tenant): string[] {
    this.#epoch();
    const result = this.#schema(event)["~standard"].validate(payload);
    if ("then" in result || result.issues) fail("SCHEMA");
    return this.#enqueue(event, result.value, executionId);
  }

  async emit<K extends keyof E & string>(event: K, payload: EventInput<E[K]>, executionId = this.#tenant) {
    const epoch = this.#epoch();
    const result = await this.#schema(event)["~standard"].validate(payload);
    if (result.issues) fail("SCHEMA");
    this.#check(epoch);
    const ids = this.#db.transactionSync(() => this.#enqueue(event, result.value, executionId));
    this.#notify();
    return ids;
  }

  replay(id: string): boolean {
    this.#epoch();
    const changed = this.#db.transactionSync(() => {
      const row = this.#db.get(`SELECT target_ref,payload_cde FROM _premier_outbox
        WHERE idempotency_key=? AND target_kind='webhook' AND status='DLQ'`, [id]);
      if (!row) return false;
      const ref = String(row.target_ref);
      const endpoint = ref.slice(ref.lastIndexOf(":") + 1);
      if (this.#ref(endpoint) !== ref || this.#row(endpoint).state === "disabled") return false;
      this.#capacity(ref);
      const { body } = this.#payload(row.payload_cde);
      const now = this.#clock.now();
      this.#db.run(`UPDATE _premier_outbox SET status='PENDING',attempts=0,last_error=NULL,
        available_at_ms=?,payload_cde=? WHERE idempotency_key=?`,
        [now, encode({ body, createdAt: now }, "STORAGE_LOCAL"), id]);
      return true;
    });
    if (changed) this.#notify();
    return changed;
  }

  #disable(id: string, reason: string) {
    const row = this.#db.get(`UPDATE _premier_webhooks SET state='disabled',disabled_reason=?,
      circuit_open_until=NULL,probe_in_flight_until=NULL,lease_id=NULL,updated_at=?
      WHERE tenant_id=? AND endpoint_id=? AND state!='disabled' RETURNING endpoint_id`,
      [reason, this.#clock.now(), this.#tenant, id]);
    if (!row) return;
    this.#db.run(`DELETE FROM _premier_outbox WHERE target_kind='webhook' AND target_ref=? AND status='PENDING'`, [this.#ref(id)]);
    synchronous(this.#opts.onEvent?.({ type: "premier.webhook.endpoint_disabled", endpointId: id, tenantId: this.#tenant, reason }));
  }
  disable(id: string) {
    this.#epoch();
    this.#db.transactionSync(() => this.#disable(identifier(id), "manual"));
    this.#notify();
  }

  nextDueMs(): number | null {
    const result = this.#db.get(`SELECT MIN(due) AS t FROM (
      SELECT MAX(COALESCE(w.circuit_open_until,0),COALESCE(w.probe_in_flight_until,0),
        (SELECT MIN(o.available_at_ms) FROM _premier_outbox o WHERE o.target_kind='webhook'
         AND o.target_ref=? || w.endpoint_id AND o.status='PENDING')) AS due
      FROM _premier_webhooks w WHERE w.tenant_id=? AND w.state!='disabled'
      UNION ALL SELECT prev_secret_expires_at FROM _premier_webhooks WHERE tenant_id=?
    )`, [MANAGED_WEBHOOK_PREFIX + this.#tenant + ":", this.#tenant, this.#tenant]);
    return result?.t == null ? null : Number(result.t);
  }

  #claim(now: number): Claim[] {
    return this.#db.transactionSync(() => {
      this.#db.run(`UPDATE _premier_webhooks SET prev_secret_ciphertext=NULL,prev_secret_kid=NULL,
        prev_secret_expires_at=NULL,key_revision=key_revision+1 WHERE tenant_id=? AND prev_secret_expires_at<=?`,
        [this.#tenant, now]);
      const claims: Claim[] = [];
      // One slot per endpoint. Competing alarms and cold starts see the same persisted lease.
      const endpoints = this.#db.all(`SELECT endpoint_id FROM _premier_webhooks WHERE tenant_id=?
        AND state!='disabled' AND COALESCE(circuit_open_until,0)<=? AND COALESCE(probe_in_flight_until,0)<=?`,
        [this.#tenant, now, now]);
      for (const row of endpoints) {
        const endpointId = String(row.endpoint_id);
        const work = this.#db.get(`SELECT idempotency_key,attempts,payload_cde FROM _premier_outbox
          WHERE target_kind='webhook' AND target_ref=? AND status='PENDING' AND available_at_ms<=?
          ORDER BY available_at_ms,idempotency_key LIMIT 1`, [this.#ref(endpointId), now]);
        if (!work) continue;
        const lease = crypto.randomUUID();
        this.#db.run(`UPDATE _premier_webhooks SET state=CASE WHEN state='open' THEN 'half_open' ELSE state END,
          probe_in_flight_until=?,lease_id=? WHERE tenant_id=? AND endpoint_id=?`, [now + LEASE, lease, this.#tenant, endpointId]);
        claims.push({ endpointId, lease, deliveryId: String(work.idempotency_key), attempt: Number(work.attempts) + 1,
          payload: work.payload_cde });
      }
      return claims;
    });
  }

  #payload(blob: unknown) {
    const value = decode(bytes(blob as Uint8Array), "STORAGE_LOCAL") as { body: string; createdAt: number };
    if (typeof value?.body !== "string" || !Number.isSafeInteger(value.createdAt)) fail("PAYLOAD");
    return value;
  }

  #settle(claim: Claim, result: DeliveryResult, createdAt: number) {
    const { endpointId: id, deliveryId, lease, attempt } = claim;
    const row = this.#row(id);
    if (row.lease_id !== lease) return;
    const now = this.#clock.now();
    const ref = this.#ref(id);
    if (result.status === 410) return this.#disable(id, "410");
    if (!result.error) {
      this.#db.run("DELETE FROM _premier_outbox WHERE idempotency_key=? AND status='PENDING'", [deliveryId]);
      this.#db.run(`UPDATE _premier_webhooks SET state='active',consecutive_failures=0,circuit_open_until=NULL,
        open_cycles=0,probe_in_flight_until=NULL,lease_id=NULL,updated_at=? WHERE tenant_id=? AND endpoint_id=?`,
        [now, this.#tenant, id]);
      if (row.state === "half_open") {
        this.#db.run(`UPDATE _premier_outbox SET available_at_ms=MAX(available_at_ms,?)
          WHERE target_kind='webhook' AND target_ref=? AND status='PENDING'`, [now + 1 + Math.floor(Math.random() * 1000), ref]);
      }
      return;
    }
    const cfg = this.#opts.definition.circuitBreaker;
    const failures = Number(row.consecutive_failures) + 1;
    const open = row.state === "half_open" || failures >= (cfg?.failureThreshold ?? 10);
    const cycles = Number(row.open_cycles) + (open ? 1 : 0);
    if (open && cycles >= (cfg?.disableAfterOpenCycles ?? 3)) return this.#disable(id, "open_cycles");
    const until = open ? now + (cfg?.cooldownSeconds ?? 900) * 1000 : null;
    this.#db.run(`UPDATE _premier_webhooks SET state=?,consecutive_failures=?,open_cycles=?,circuit_open_until=?,
      probe_in_flight_until=NULL,lease_id=NULL,updated_at=? WHERE tenant_id=? AND endpoint_id=?`,
      [open ? "open" : "active", failures, cycles, until, now, this.#tenant, id]);
    const delay = Math.round((BACKOFF[attempt - 1] ?? 0) * 1000 * (0.8 + Math.random() * 0.4));
    const next = now + Math.max(result.retryAfterMs ?? 0, delay);
    const retry = result.retry && attempt <= BACKOFF.length && next < createdAt + TTL;
    this.#db.run(`UPDATE _premier_outbox SET status=?,attempts=?,available_at_ms=?,last_error=?
      WHERE idempotency_key=? AND status='PENDING'`, [retry ? "PENDING" : "DLQ", attempt, next, result.error, deliveryId]);
    if (until) {
      this.#db.run(`UPDATE _premier_outbox SET available_at_ms=MAX(available_at_ms,?)
        WHERE target_kind='webhook' AND target_ref=? AND status='PENDING'`, [until, ref]);
    }
  }

  async #deliver(claim: Claim, epoch: number | string | undefined) {
    const { endpointId, deliveryId, attempt } = claim;
    const row = this.#row(endpointId);
    const end = trace(this.#opts.tracer, "outbound", {
      "premier.webhook.provider": "standard", "premier.webhook.delivery_id": deliveryId,
      "premier.webhook.endpoint_id": endpointId, "premier.webhook.attempt": attempt,
      "premier.webhook.circuit_state": String(row.state),
    });
    let result: DeliveryResult = { status: 0, error: "WEBHOOK_PAYLOAD" };
    let createdAt = this.#clock.now();
    const keys: Bytes[] = [];
    try {
      const payload = this.#payload(claim.payload);
      createdAt = payload.createdAt;
      if (this.#clock.now() >= createdAt + TTL) {
        result.error = "WEBHOOK_EXPIRED";
      } else {
        result = { status: 0, error: "WEBHOOK_KEY", retry: true };
        keys.push(await unwrapKey(this.#keys, this.#slot(row, "current")));
        if (Number(row.prev_secret_expires_at) > this.#clock.now())
          keys.push(await unwrapKey(this.#keys, this.#slot(row, "prev")));
        const timestamp = String(Math.floor(this.#clock.now() / 1000));
        const signature = await sign(keys, deliveryId, timestamp, payload.body);
        this.#check(epoch);
        const current = this.#row(endpointId);
        if (current.lease_id !== claim.lease || Number(current.probe_in_flight_until) <= this.#clock.now()) return;
        if (current.key_revision !== row.key_revision || keys.length > 1 && Number(row.prev_secret_expires_at) <= this.#clock.now())
          fail("KEY_CHANGED");
        result = await send(this.#opts.egress, this.#opts.definition.timeoutMs ?? 10000, String(row.url), payload.body, {
          "content-type": "application/json", "webhook-id": deliveryId, "webhook-timestamp": timestamp,
          "webhook-signature": signature,
        }, () => this.#clock.now());
      }
    } catch {
      // Never persist a provider, key store or transport exception (it may contain a credential).
    } finally {
      for (const key of keys) key.fill(0);
      end(result.status);
    }
    this.#check(epoch);
    this.#db.transactionSync(() => this.#settle(claim, result, createdAt));
  }

  async pump(): Promise<number> {
    const epoch = this.#epoch();
    const stale = this.#db.get(`SELECT 1 FROM _premier_webhooks WHERE tenant_id=?
      AND (secret_kid!=? OR prev_secret_kid!=?) LIMIT 1`, [this.#tenant, this.#keys.currentKid(), this.#keys.currentKid()]);
    if (stale) await this.rekeyLocalAeadTables();
    this.#check(epoch);
    const claims = this.#claim(this.#clock.now());
    this.#notify();
    try {
      await Promise.all(claims.map(claim => this.#deliver(claim, epoch)));
      return claims.length;
    } finally {
      if (epoch === this.#opts.dispatchEpoch?.()) this.#notify();
    }
  }
}
