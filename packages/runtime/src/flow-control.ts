// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0023 (Schedules, Debounce, Throttle, Concurrency Semaphores, Weighted Fair Queues, GCRA Rate Limiting)
// and ADR-0010 (Co-Transactional Outbox & Receiver Inbox). Pure Web APIs — zero node:* imports.

import { decode, encode } from "@premierdev/cde";
import type {
  LimiterDefinition,
  OutboxEnqueueInput,
  ScheduleDefinition,
  ScheduleDstGapPolicy,
  ScheduleOverlapPolicy,
} from "@premierdev/core";
import type { DoStorageAdapter } from "./schema.ts";
import { evaluateGcra, getZonedParts, nextCronFireUtcMs, parseCron, type DstPolicy } from "./schedulers.ts";

const SCHEDULE_KIND = { CRON: 0, EVERY: 1, DEBOUNCE: 2, THROTTLE: 3 } as const;
const OVERLAP_TO_INT: Record<ScheduleOverlapPolicy, number> = { skip: 0, bufferOne: 1, cancelOther: 2, allowAll: 3 };
const INT_TO_OVERLAP: readonly ScheduleOverlapPolicy[] = ["skip", "bufferOne", "cancelOther", "allowAll"];
const DST_TO_INT: Record<ScheduleDstGapPolicy, number> = { shiftForward: 0, skip: 1 };
const INT_TO_DST: readonly ScheduleDstGapPolicy[] = ["shiftForward", "skip"];

// A terminal commit can outlive the isolate that was about to start a coalesced run.
// The partial active_run_id index keeps ordinary schedules out of this recovery scan.
const BUFFERED_DUE = `SELECT s.active_run_id FROM _premier_schedules s
  LEFT JOIN _premier_executions e ON e.execution_id = s.active_run_id
  WHERE s.state = 1 AND s.buffered_fire_ms IS NOT NULL AND s.active_run_id IS NOT NULL
    AND (e.execution_id IS NULL OR e.status IN ('COMPLETED', 'FAILED', 'CANCELLED'))`;

const LEASE_KIND = { ACTIVE: 0, WAITER: 1, GCRA: 2 } as const;
const SCHEDULE_DEADLINE = "SELECT MIN(next_fire_ms) FROM _premier_schedules WHERE state = 1 AND next_fire_ms IS NOT NULL";
const LEASE_DEADLINE = "SELECT MIN(expires_at_ms) FROM _premier_leases WHERE kind IN (0, 1)";
/** Shared alarm snapshot. The caller binds the current clock for buffered fires. */
export const FLOW_DEADLINES_SQL = `
  CASE WHEN EXISTS (${BUFFERED_DUE}) THEN ? ELSE (${SCHEDULE_DEADLINE}) END AS scheduled,
  (${LEASE_DEADLINE}) AS lease`;
const GCRA_LEASE_ID = "__gcra__";
const FQ_POOL_LEASE_ID = "__fq_pool__";
const DEFAULT_INBOX_TTL_MS = 24 * 60 * 60 * 1000;
const SOFT_FLUSH_INTERVAL_MS = 5_000;
const MAX_SOFT_RATE_KEYS = 4_096;
const IDLE_GCRA_SWEEP_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CATCHUP_TICKS_PER_PUMP = 64;
const DEFAULT_OUTBOX_CONCURRENCY = 8;
const DEFAULT_OUTBOX_TIMEOUT_MS = 15_000;

function coded(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** Deterministic 32-bit FNV-1a hash (used for drift-free schedule jitter, safe execution IDs & sharded limiter routing). */
export function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Parse a duration string ("5s", "1m", "24h", "7d", "500ms") or finite non-negative number of ms. */
export function parseFlowDurationMs(d: string | number): number {
  if (typeof d === "number") {
    if (!Number.isFinite(d) || d < 0) throw coded("PREMIER_E_INVALID_DURATION", `Invalid duration: ${String(d)}`);
    return Math.trunc(d);
  }
  if (typeof d !== "string") throw coded("PREMIER_E_INVALID_DURATION", `Invalid duration: ${String(d)}`);
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(d.trim());
  if (!m) throw coded("PREMIER_E_INVALID_DURATION", `Invalid duration string: "${d}"`);
  const n = Number(m[1]);
  const unit = m[2];
  const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return Math.trunc(n * mult);
}

/** Format UTC timestamp in `tz` as `YYYY-MM-DDTHH:mm` for DST fall-back double-fire deduplication. */
function wallKeyAt(utcMs: number, tz: string): string {
  const p = getZonedParts(utcMs, tz);
  const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

function applyScheduleJitter(scheduleId: string, nominalMs: number, intervalHintMs: number, jitterBps: number): number {
  if (jitterBps <= 0 || intervalHintMs <= 0) return nominalMs;
  const maxJitterMs = Math.floor((intervalHintMs * jitterBps) / 10_000);
  if (maxJitterMs <= 0) return nominalMs;
  const frac = fnv1a32(`${scheduleId}:${nominalMs}`) / 0x1_0000_0000;
  return nominalMs + Math.floor(frac * maxJitterMs);
}

function encodeLocal(value: unknown): Uint8Array {
  return encode(value, "STORAGE_LOCAL");
}

function decodeLocal(blob: unknown): unknown {
  if (blob == null) return undefined;
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob as ArrayLike<number>);
  return decode(u8, "STORAGE_LOCAL");
}

/**
 * Generates an execution/lease ID containing ONLY `[a-z0-9_]` (never raw user strings that could violate
 * `assertValidExecutionId`), with zero-padded timestamp & sequence so lexicographical order is strict arrival FIFO.
 */
function makeSafeId(tag: string, label: string, nowMs: number, seq: number): string {
  const hash = fnv1a32(label).toString(36).padStart(7, "0");
  const ts = Math.max(0, Math.trunc(nowMs)).toString(36).padStart(9, "0");
  const s = (seq >>> 0).toString(36).padStart(8, "0");
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 8)
    : Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `${tag}_${ts}_${s}_${hash}_${rand}`;
}

/** Partition a sharded rate/concurrency budget across `shards` deterministically (ADR-0023 §2.2). */
export function partitionShardedLimit(totalLimit: number, totalBurst: number, shards: number): { perShardLimit: number; perShardBurst: number } {
  if (!Number.isInteger(shards) || shards < 1) throw coded("PREMIER_E_LIMITER_INVALID", `shards must be an integer >= 1 (got ${String(shards)})`);
  return {
    perShardLimit: Math.max(1, Math.floor(totalLimit / shards)),
    perShardBurst: Math.max(1, Math.floor(totalBurst / shards)),
  };
}

/** Route an entity/request key to a deterministic shard index in `0..shards-1`. */
export function routeShardKey(baseKey: string, routingKey: string, shards: number): { shardIndex: number; shardKey: string } {
  if (!Number.isInteger(shards) || shards < 1) throw coded("PREMIER_E_LIMITER_INVALID", `shards must be an integer >= 1 (got ${String(shards)})`);
  const shardIndex = fnv1a32(routingKey) % shards;
  return { shardIndex, shardKey: `${baseKey}#s${shardIndex}` };
}

export interface ScheduleHost {
  readonly storage: DoStorageAdapter;
  readonly clock: { now(): number };
  isExecutionRunning(executionId: string): boolean;
  /** Synchronously creates the execution's `READY` root fiber inside the caller's transaction (no await, never blocks alarm). */
  startScheduledWorkflowInTx(targetName: string, input: unknown, executionId: string): { ok: true } | { ok: false; code: string; message: string };
  /** Optional direct turn kick used by caller-facing APIs (`triggerNow`, leading `throttle`). */
  driveScheduledWorkflow?(executionId: string): Promise<void>;
  cancelScheduledWorkflow(executionId: string): void;
  onScheduleError?(scheduleId: string, targetName: string, code: string, message: string): void;
  syncAlarm(): void;
  getScheduledAlarmMs?(): number | null;
  assertOperational?(): void;
}

export interface UpsertScheduleOptions {
  scheduleId: string;
  tenantId: string;
  name: string;
  targetName: string;
  cron?: string;
  every?: string | number;
  tz?: string;
  overlapPolicy?: ScheduleOverlapPolicy;
  catchupWindow?: string | number;
  jitterPct?: number;
  dstGapPolicy?: ScheduleDstGapPolicy;
  payload?: unknown;
}

export interface ScheduleInspection {
  scheduleId: string;
  tenantId: string;
  name: string;
  kind: "cron" | "every" | "debounce" | "throttle";
  spec: string;
  tz: string;
  overlapPolicy: ScheduleOverlapPolicy;
  catchupMs: number;
  jitterPct: number;
  dstGapPolicy: ScheduleDstGapPolicy;
  paused: boolean;
  nextFireMs: number | null;
  nominalFireMs: number | null;
  lastWallKey: string | null;
  activeRunId: string | null;
  bufferedFireMs: number | null;
  targetName: string;
  payload: unknown;
  version: number;
  updatedMs: number;
}

export interface DebounceOptions<T = unknown> {
  key: string;
  tenantId: string;
  targetName: string;
  period: string | number;
  maxWait?: string | number;
  payload: T;
  merge?: (prev: T, next: T) => T;
}

export interface ThrottleOptions<T = unknown> {
  key: string;
  tenantId: string;
  targetName: string;
  period: string | number;
  leading?: boolean;
  trailing?: boolean;
  payload: T;
  merge?: (prev: T, next: T) => T;
}

export class ScheduleEngine {
  #host: ScheduleHost;
  #seq = 0;

  constructor(host: ScheduleHost) {
    this.#host = host;
  }

  /** Bind a declarative `premier.schedule(...)` definition to a tenant for typed upsert/pause/resume/trigger/delete/inspect. */
  forTenant(def: ScheduleDefinition, tenantId: string) {
    if (!def || def.$kind !== "premier.schedule") {
      throw coded("PREMIER_E_SCHEDULE_INVALID", "forTenant requires a premier.schedule(...) definition");
    }
    const cfg = def.config;
    const makeId = (id: string) => `sch:${JSON.stringify([tenantId, cfg.name, id])}`;
    return {
      upsert: (
        id: string,
        overrides: Partial<Omit<UpsertScheduleOptions, "scheduleId" | "tenantId" | "name" | "targetName">> = {},
      ): ScheduleInspection =>
        this.upsert({
          scheduleId: makeId(id),
          tenantId,
          name: cfg.name,
          targetName: cfg.target,
          cron: overrides.cron ?? (overrides.every === undefined ? cfg.cron : undefined),
          every: overrides.every ?? (overrides.cron === undefined ? cfg.every : undefined),
          tz: overrides.tz ?? cfg.tz,
          overlapPolicy: overrides.overlapPolicy ?? cfg.defaults?.overlapPolicy,
          catchupWindow: overrides.catchupWindow ?? cfg.defaults?.catchupWindow,
          jitterPct: overrides.jitterPct ?? cfg.defaults?.jitterPct,
          dstGapPolicy: overrides.dstGapPolicy ?? cfg.defaults?.dstGapPolicy,
          payload: overrides.payload,
        }),
      pause: (id: string) => this.pause(makeId(id)),
      resume: (id: string) => this.resume(makeId(id)),
      delete: (id: string) => this.delete(makeId(id)),
      inspect: (id: string) => this.inspect(makeId(id)),
      triggerNow: (id: string, payloadOverride?: unknown) => this.triggerNow(makeId(id), payloadOverride),
    };
  }

  upsert(opts: UpsertScheduleOptions): ScheduleInspection {
    this.#host.assertOperational?.();
    if (!opts.scheduleId || opts.scheduleId.startsWith("deb:") || opts.scheduleId.startsWith("thr:")) {
      throw coded("PREMIER_E_SCHEDULE_INVALID", `Schedule ID "${opts.scheduleId}" cannot be empty or use reserved "deb:"/"thr:" prefixes`);
    }
    const hasCron = typeof opts.cron === "string" && opts.cron.trim().length > 0;
    const hasEvery = opts.every !== undefined;
    if (hasCron === hasEvery) {
      throw coded("PREMIER_E_SCHEDULE_INVALID", `Schedule "${opts.scheduleId}" must specify exactly one of "cron" or "every"`);
    }
    const tz = opts.tz ?? "UTC";
    const overlap = opts.overlapPolicy ?? "skip";
    if (!(overlap in OVERLAP_TO_INT)) throw coded("PREMIER_E_SCHEDULE_INVALID", `Unknown overlapPolicy: "${String(overlap)}"`);
    const dstGap = opts.dstGapPolicy ?? "shiftForward";
    if (!(dstGap in DST_TO_INT)) throw coded("PREMIER_E_SCHEDULE_INVALID", `Unknown dstGapPolicy: "${String(dstGap)}"`);
    const jitterPct = opts.jitterPct ?? 0;
    if (typeof jitterPct !== "number" || !Number.isFinite(jitterPct) || jitterPct < 0 || jitterPct > 0.5) {
      throw coded("PREMIER_E_SCHEDULE_INVALID", `jitterPct must be in [0, 0.5] (got ${String(jitterPct)})`);
    }
    const jitterBps = Math.round(jitterPct * 10_000);
    const catchupMs = opts.catchupWindow !== undefined ? parseFlowDurationMs(opts.catchupWindow) : 0;

    let kind: number;
    let spec: string;
    let nominalMs: number;
    let intervalHintMs: number;
    const now = this.#host.clock.now();
    const dstPolicy: DstPolicy = dstGap === "skip" ? "skip" : "advance";

    if (hasCron) {
      const expr = opts.cron!.trim();
      const parsed = parseCron(expr);
      getZonedParts(now, tz);
      kind = SCHEDULE_KIND.CRON;
      spec = expr;
      nominalMs = nextCronFireUtcMs(parsed, now, tz, dstPolicy);
      const afterNext = nextCronFireUtcMs(parsed, nominalMs, tz, dstPolicy);
      intervalHintMs = Math.max(60_000, afterNext - nominalMs);
    } else {
      const everyMs = parseFlowDurationMs(opts.every!);
      if (everyMs < 1_000) throw coded("PREMIER_E_SCHEDULE_INVALID", `every interval must be >= 1000ms (got ${everyMs}ms)`);
      kind = SCHEDULE_KIND.EVERY;
      spec = String(everyMs);
      nominalMs = now + everyMs;
      intervalHintMs = everyMs;
    }

    const nextFireMs = applyScheduleJitter(opts.scheduleId, nominalMs, intervalHintMs, jitterBps);
    const payloadBlob = opts.payload !== undefined ? encodeLocal(opts.payload) : null;

    this.#host.storage.transactionSync(() => {
      const existing = this.#host.storage.get(`SELECT spec, tz FROM _premier_schedules WHERE schedule_id = ?`, [opts.scheduleId]);
      if (existing) {
        // Reset last_wall_key whenever cron spec or timezone changes so a same-day tz change never skips a valid fire.
        const resetWall = String(existing.spec) !== spec || String(existing.tz) !== tz;
        this.#host.storage.run(
          `UPDATE _premier_schedules
              SET tenant_id = ?, name = ?, kind = ?, spec = ?, tz = ?, overlap_policy = ?, catchup_ms = ?,
                  jitter_bps = ?, dst_gap_policy = ?, next_fire_ms = ?, nominal_fire_ms = ?,
                  last_wall_key = CASE WHEN ? THEN NULL ELSE last_wall_key END,
                  target_name = ?, payload = ?, version = version + 1, updated_ms = ?
            WHERE schedule_id = ?`,
          [
            opts.tenantId,
            opts.name,
            kind,
            spec,
            tz,
            OVERLAP_TO_INT[overlap],
            catchupMs,
            jitterBps,
            DST_TO_INT[dstGap],
            nextFireMs,
            nominalMs,
            resetWall ? 1 : 0,
            opts.targetName,
            payloadBlob,
            now,
            opts.scheduleId,
          ],
        );
      } else {
        this.#host.storage.run(
          `INSERT INTO _premier_schedules
            (schedule_id, tenant_id, name, kind, spec, tz, overlap_policy, catchup_ms, jitter_bps, dst_gap_policy,
             state, next_fire_ms, nominal_fire_ms, last_wall_key, active_run_id, buffered_fire_ms, target_name, payload, version, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL, NULL, ?, ?, 1, ?)`,
          [
            opts.scheduleId,
            opts.tenantId,
            opts.name,
            kind,
            spec,
            tz,
            OVERLAP_TO_INT[overlap],
            catchupMs,
            jitterBps,
            DST_TO_INT[dstGap],
            nextFireMs,
            nominalMs,
            opts.targetName,
            payloadBlob,
            now,
          ],
        );
      }
    });
    this.#host.syncAlarm();
    return this.inspect(opts.scheduleId)!;
  }

  pause(scheduleId: string): boolean {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let found = false;
    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(`SELECT schedule_id FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
      if (!row) return;
      found = true;
      this.#host.storage.run(`UPDATE _premier_schedules SET state = 0, updated_ms = ? WHERE schedule_id = ?`, [now, scheduleId]);
    });
    if (found) this.#host.syncAlarm();
    return found;
  }

  resume(scheduleId: string): boolean {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let found = false;
    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(`SELECT * FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
      if (!row) return;
      found = true;
      const kind = Number(row.kind);
      let nominal = row.nominal_fire_ms != null ? Number(row.nominal_fire_ms) : now;
      let nextFire = row.next_fire_ms != null ? Number(row.next_fire_ms) : now;
      if (kind === SCHEDULE_KIND.CRON) {
        const dstPolicy: DstPolicy = Number(row.dst_gap_policy) === 1 ? "skip" : "advance";
        const parsed = parseCron(String(row.spec));
        nominal = nextCronFireUtcMs(parsed, now, String(row.tz), dstPolicy);
        const afterNext = nextCronFireUtcMs(parsed, nominal, String(row.tz), dstPolicy);
        nextFire = applyScheduleJitter(scheduleId, nominal, Math.max(60_000, afterNext - nominal), Number(row.jitter_bps));
      } else if (kind === SCHEDULE_KIND.EVERY) {
        const everyMs = Number(row.spec);
        nominal = now + everyMs;
        nextFire = applyScheduleJitter(scheduleId, nominal, everyMs, Number(row.jitter_bps));
      }
      this.#host.storage.run(
        `UPDATE _premier_schedules SET state = 1, nominal_fire_ms = ?, next_fire_ms = ?, updated_ms = ? WHERE schedule_id = ?`,
        [nominal, nextFire, now, scheduleId],
      );
    });
    if (found) this.#host.syncAlarm();
    return found;
  }

  delete(scheduleId: string): boolean {
    this.#host.assertOperational?.();
    let existed = false;
    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(`SELECT schedule_id FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
      if (!row) return;
      existed = true;
      this.#host.storage.run(`DELETE FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
    });
    if (existed) this.#host.syncAlarm();
    return existed;
  }

  inspect(scheduleId: string): ScheduleInspection | null {
    const row = this.#host.storage.get(`SELECT * FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
    if (!row) return null;
    const k = Number(row.kind);
    return {
      scheduleId: String(row.schedule_id),
      tenantId: String(row.tenant_id),
      name: String(row.name),
      kind: k === 0 ? "cron" : k === 1 ? "every" : k === 2 ? "debounce" : "throttle",
      spec: String(row.spec),
      tz: String(row.tz),
      overlapPolicy: INT_TO_OVERLAP[Number(row.overlap_policy)] ?? "skip",
      catchupMs: Number(row.catchup_ms),
      jitterPct: Number(row.jitter_bps) / 10_000,
      dstGapPolicy: INT_TO_DST[Number(row.dst_gap_policy)] ?? "shiftForward",
      paused: Number(row.state) === 0,
      nextFireMs: row.next_fire_ms != null ? Number(row.next_fire_ms) : null,
      nominalFireMs: row.nominal_fire_ms != null ? Number(row.nominal_fire_ms) : null,
      lastWallKey: row.last_wall_key != null ? String(row.last_wall_key) : null,
      activeRunId: row.active_run_id != null ? String(row.active_run_id) : null,
      bufferedFireMs: row.buffered_fire_ms != null ? Number(row.buffered_fire_ms) : null,
      targetName: String(row.target_name),
      payload: decodeLocal(row.payload),
      version: Number(row.version),
      updatedMs: Number(row.updated_ms),
    };
  }

  async triggerNow(scheduleId: string, payloadOverride?: unknown): Promise<{ executionId: string | null; action: "started" | "skipped" | "buffered" }> {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let execId: string | null = null;
    let action: "started" | "skipped" | "buffered" = "started";
    let cancelOld: string | null = null;
    let startError: { code: string; message: string } | null = null;

    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(`SELECT * FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
      if (!row) throw coded("PREMIER_E_SCHEDULE_NOT_FOUND", `Schedule "${scheduleId}" does not exist`);
      const overlap = INT_TO_OVERLAP[Number(row.overlap_policy)] ?? "skip";
      const activeRunId = row.active_run_id != null ? String(row.active_run_id) : null;
      const isRunning = activeRunId !== null && this.#host.isExecutionRunning(activeRunId);

      if (isRunning) {
        if (overlap === "skip") {
          action = "skipped";
          return;
        }
        if (overlap === "bufferOne") {
          action = "buffered";
          if (payloadOverride !== undefined) {
            this.#host.storage.run(
              `UPDATE _premier_schedules SET buffered_fire_ms = ?, payload = ?, updated_ms = ? WHERE schedule_id = ?`,
              [now, encodeLocal(payloadOverride), now, scheduleId],
            );
          } else {
            this.#host.storage.run(
              `UPDATE _premier_schedules SET buffered_fire_ms = ?, updated_ms = ? WHERE schedule_id = ?`,
              [now, now, scheduleId],
            );
          }
          return;
        }
        if (overlap === "cancelOther" && activeRunId) {
          cancelOld = activeRunId;
        }
      }

      const id = makeSafeId("sched", String(row.name), now, ++this.#seq);
      const input = payloadOverride !== undefined ? payloadOverride : decodeLocal(row.payload);
      const started = this.#host.startScheduledWorkflowInTx(String(row.target_name), input, id);
      if (!started.ok) {
        startError = started;
        return;
      }
      execId = id;
      this.#host.storage.run(
        `UPDATE _premier_schedules SET active_run_id = ?, buffered_fire_ms = NULL, updated_ms = ? WHERE schedule_id = ?`,
        [id, now, scheduleId],
      );
    });

    if (startError) {
      const err = startError as { code: string; message: string };
      throw coded(err.code, err.message);
    }
    if (cancelOld) this.#host.cancelScheduledWorkflow(cancelOld);
    if (execId) {
      await this.#host.driveScheduledWorkflow?.(execId);
    }
    return { executionId: execId, action };
  }

  /** Trailing-edge key-based debounce with optional `maxWait` and custom `merge(prev, next)` (ADR-0023 §2.3). */
  debounce<T>(opts: DebounceOptions<T>): { scheduleId: string; nextFireMs: number; coalescedCount: number } {
    this.#host.assertOperational?.();
    const periodMs = parseFlowDurationMs(opts.period);
    if (periodMs < 1) throw coded("PREMIER_E_SCHEDULE_INVALID", `debounce period must be >= 1ms (got ${periodMs}ms)`);
    const maxWaitMs = opts.maxWait !== undefined ? parseFlowDurationMs(opts.maxWait) : 0;
    if (maxWaitMs > 0 && maxWaitMs < periodMs) {
      throw coded("PREMIER_E_SCHEDULE_INVALID", `debounce maxWait (${maxWaitMs}ms) must be >= period (${periodMs}ms)`);
    }
    const now = this.#host.clock.now();
    // Length-prefixed JSON prevents delimiter collision between tenantId, targetName and key.
    const scheduleId = `deb:${JSON.stringify([opts.tenantId, opts.targetName, opts.key])}`;
    const spec = JSON.stringify({ periodMs, maxWaitMs, key: opts.key });
    let nextFireMs = now + periodMs;
    let coalescedCount = 1;
    let shouldSyncAlarm = true;

    this.#host.storage.transactionSync(() => {
      const existing = this.#host.storage.get(
        `SELECT nominal_fire_ms, next_fire_ms, payload, version FROM _premier_schedules WHERE schedule_id = ?`,
        [scheduleId],
      );
      if (existing) {
        const windowStart = Number(existing.nominal_fire_ms ?? now);
        const prevNext = Number(existing.next_fire_ms ?? 0);
        const rawNext = now + periodMs;
        nextFireMs = maxWaitMs > 0 ? Math.min(rawNext, windowStart + maxWaitMs) : rawNext;
        const merged = opts.merge ? opts.merge(decodeLocal(existing.payload) as T, opts.payload) : opts.payload;
        coalescedCount = Number(existing.version) + 1;
        this.#host.storage.run(
          `UPDATE _premier_schedules SET next_fire_ms = ?, payload = ?, version = ?, updated_ms = ? WHERE schedule_id = ?`,
          [nextFireMs, encodeLocal(merged), coalescedCount, now, scheduleId],
        );
        const armed = this.#host.getScheduledAlarmMs?.() ?? null;
        if (armed !== null && prevNext > 0 && armed <= prevNext && nextFireMs >= armed) {
          shouldSyncAlarm = false;
        }
      } else {
        this.#host.storage.run(
          `INSERT INTO _premier_schedules
            (schedule_id, tenant_id, name, kind, spec, tz, overlap_policy, catchup_ms, jitter_bps, dst_gap_policy,
             state, next_fire_ms, nominal_fire_ms, last_wall_key, active_run_id, buffered_fire_ms, target_name, payload, version, updated_ms)
           VALUES (?, ?, ?, ?, ?, 'UTC', 3, 0, 0, 0, 1, ?, ?, NULL, NULL, NULL, ?, ?, 1, ?)`,
          [scheduleId, opts.tenantId, opts.key, SCHEDULE_KIND.DEBOUNCE, spec, nextFireMs, now, opts.targetName, encodeLocal(opts.payload), now],
        );
      }
    });

    if (shouldSyncAlarm) this.#host.syncAlarm();
    return { scheduleId, nextFireMs, coalescedCount };
  }

  /** Leading + trailing key-based throttle with O(1) zero-index-op burst updates and late-alarm trailing flush (ADR-0023 §2.3). */
  async throttle<T>(opts: ThrottleOptions<T>): Promise<{ scheduleId: string; firedLeading: boolean; coalescedCount: number; windowEndsAtMs: number }> {
    this.#host.assertOperational?.();
    const periodMs = parseFlowDurationMs(opts.period);
    if (periodMs < 1) throw coded("PREMIER_E_SCHEDULE_INVALID", `throttle period must be >= 1ms (got ${periodMs}ms)`);
    const leading = opts.leading ?? true;
    const trailing = opts.trailing ?? true;
    if (!leading && !trailing) {
      throw coded("PREMIER_E_SCHEDULE_INVALID", "throttle requires at least one of leading or trailing to be true");
    }
    const now = this.#host.clock.now();
    const scheduleId = `thr:${JSON.stringify([opts.tenantId, opts.targetName, opts.key])}`;
    const spec = JSON.stringify({ periodMs, leading, trailing, key: opts.key });

    let firedLeading = false;
    let coalescedCount = 0;
    let windowEndsAtMs = now + periodMs;
    let needsAlarm = false;
    const toDrive: string[] = [];
    let startError: { code: string; message: string } | null = null;

    this.#host.storage.transactionSync(() => {
      const existing = this.#host.storage.get(
        `SELECT next_fire_ms, payload, version, target_name FROM _premier_schedules WHERE schedule_id = ?`,
        [scheduleId],
      );
      const activeWindow = existing && existing.next_fire_ms != null && now < Number(existing.next_fire_ms);
      if (activeWindow) {
        windowEndsAtMs = Number(existing.next_fire_ms);
        if (!trailing) {
          coalescedCount = Number(existing.version);
          return;
        }
        const prevCount = Number(existing.version);
        const merged = prevCount > 0 && opts.merge ? opts.merge(decodeLocal(existing.payload) as T, opts.payload) : opts.payload;
        coalescedCount = prevCount + 1;
        this.#host.storage.run(
          `UPDATE _premier_schedules SET payload = ?, version = ?, updated_ms = ? WHERE schedule_id = ?`,
          [encodeLocal(merged), coalescedCount, now, scheduleId],
        );
        return;
      }

      // P1-1: if a prior window ended before alarm() ran AND still has a pending trailing burst, flush it first so it is NEVER lost!
      if (existing && existing.next_fire_ms != null && now >= Number(existing.next_fire_ms) && Number(existing.version) > 0) {
        const trailingExecId = makeSafeId("thr", opts.key, now, ++this.#seq);
        const trailingInput = { key: opts.key, payload: decodeLocal(existing.payload), coalescedCount: Number(existing.version) };
        const flushed = this.#host.startScheduledWorkflowInTx(String(existing.target_name), trailingInput, trailingExecId);
        if (!flushed.ok) {
          startError = flushed;
          return;
        }
        toDrive.push(trailingExecId);
      }

      // New window
      windowEndsAtMs = now + periodMs;
      needsAlarm = true;
      if (leading) {
        const leadingExecId = makeSafeId("thr", opts.key, now, ++this.#seq);
        const started = this.#host.startScheduledWorkflowInTx(
          opts.targetName,
          { key: opts.key, payload: opts.payload, coalescedCount: 1 },
          leadingExecId,
        );
        if (!started.ok) {
          startError = started;
          return;
        }
        firedLeading = true;
        coalescedCount = 1;
        toDrive.push(leadingExecId);
        if (existing) {
          this.#host.storage.run(
            `UPDATE _premier_schedules SET spec = ?, next_fire_ms = ?, nominal_fire_ms = ?, payload = NULL, version = 0, updated_ms = ? WHERE schedule_id = ?`,
            [spec, windowEndsAtMs, now, now, scheduleId],
          );
        } else {
          this.#host.storage.run(
            `INSERT INTO _premier_schedules
              (schedule_id, tenant_id, name, kind, spec, tz, overlap_policy, catchup_ms, jitter_bps, dst_gap_policy,
               state, next_fire_ms, nominal_fire_ms, last_wall_key, active_run_id, buffered_fire_ms, target_name, payload, version, updated_ms)
             VALUES (?, ?, ?, ?, ?, 'UTC', 3, 0, 0, 0, 1, ?, ?, NULL, NULL, NULL, ?, NULL, 0, ?)`,
            [scheduleId, opts.tenantId, opts.key, SCHEDULE_KIND.THROTTLE, spec, windowEndsAtMs, now, opts.targetName, now],
          );
        }
      } else {
        coalescedCount = 1;
        const payloadBlob = encodeLocal(opts.payload);
        if (existing) {
          this.#host.storage.run(
            `UPDATE _premier_schedules SET spec = ?, next_fire_ms = ?, nominal_fire_ms = ?, payload = ?, version = 1, updated_ms = ? WHERE schedule_id = ?`,
            [spec, windowEndsAtMs, now, payloadBlob, now, scheduleId],
          );
        } else {
          this.#host.storage.run(
            `INSERT INTO _premier_schedules
              (schedule_id, tenant_id, name, kind, spec, tz, overlap_policy, catchup_ms, jitter_bps, dst_gap_policy,
               state, next_fire_ms, nominal_fire_ms, last_wall_key, active_run_id, buffered_fire_ms, target_name, payload, version, updated_ms)
             VALUES (?, ?, ?, ?, ?, 'UTC', 3, 0, 0, 0, 1, ?, ?, NULL, NULL, NULL, ?, ?, 1, ?)`,
            [scheduleId, opts.tenantId, opts.key, SCHEDULE_KIND.THROTTLE, spec, windowEndsAtMs, now, opts.targetName, payloadBlob, now],
          );
        }
      }
    });

    if (startError) {
      const err = startError as { code: string; message: string };
      throw coded(err.code, err.message);
    }
    if (needsAlarm) this.#host.syncAlarm();
    for (const id of toDrive) {
      await this.#host.driveScheduledWorkflow?.(id);
    }
    return { scheduleId, firedLeading, coalescedCount, windowEndsAtMs };
  }

  /**
   * Synchronously enqueues any coalesced `bufferOne` fire when `active_run_id` reaches a terminal state (P1-5:
   * never awaits the new run's turn or throws into the finished run's `driveTurn`). Returns newly created execution IDs.
   */
  onExecutionTerminal(executionId: string): string[] {
    this.#host.assertOperational?.();
    const rows = this.#host.storage.all(
      `SELECT schedule_id, name, target_name, payload FROM _premier_schedules WHERE state = 1 AND active_run_id = ? AND buffered_fire_ms IS NOT NULL`,
      [executionId],
    );
    const launched: string[] = [];
    const now = this.#host.clock.now();
    for (const row of rows) {
      const scheduleId = String(row.schedule_id);
      const targetName = String(row.target_name);
      const nextExecId = makeSafeId("sched", String(row.name), now, ++this.#seq);
      let failed: { code: string; message: string } | null = null;
      this.#host.storage.transactionSync(() => {
        const cur = this.#host.storage.get(
          `SELECT active_run_id, buffered_fire_ms FROM _premier_schedules WHERE schedule_id = ? AND state = 1`,
          [scheduleId],
        );
        if (!cur || String(cur.active_run_id) !== executionId || cur.buffered_fire_ms == null) return;
        const started = this.#host.startScheduledWorkflowInTx(targetName, decodeLocal(row.payload), nextExecId);
        if (!started.ok) {
          failed = started;
          this.#host.storage.run(
            `UPDATE _premier_schedules SET buffered_fire_ms = NULL, updated_ms = ? WHERE schedule_id = ?`,
            [now, scheduleId],
          );
          return;
        }
        this.#host.storage.run(
          `UPDATE _premier_schedules SET active_run_id = ?, buffered_fire_ms = NULL, updated_ms = ? WHERE schedule_id = ?`,
          [nextExecId, now, scheduleId],
        );
        launched.push(nextExecId);
      });
      if (failed) {
        const f = failed as { code: string; message: string };
        this.#host.onScheduleError?.(scheduleId, targetName, f.code, f.message);
      }
    }
    return launched;
  }

  nextDueMs(): number | null {
    const row = this.#host.storage.get(
      `SELECT CASE WHEN EXISTS (${BUFFERED_DUE}) THEN ? ELSE (${SCHEDULE_DEADLINE}) END AS t`,
      [this.#host.clock.now()],
    );
    return row?.t != null ? Number(row.t) : null;
  }

  /**
   * Synchronously pumps up to `limit` due schedules, debounce slots, and throttle trailing windows inside `alarm()`.
   * Creates `READY` root fibers atomically so the alarm's concurrent `driveDue()` loop drives them side-by-side (P1-3, P1-4).
   */
  pumpSchedules(limit = 128): number {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    const buffered = this.#host.storage.all(`${BUFFERED_DUE} ORDER BY s.buffered_fire_ms, s.schedule_id LIMIT ?`, [limit]);
    let firedTotal = 0;
    for (const row of buffered) {
      firedTotal += this.onExecutionTerminal(String(row.active_run_id)).length;
    }
    if (buffered.length >= limit) return firedTotal;
    const due = this.#host.storage.all(
      `SELECT * FROM _premier_schedules
        WHERE state = 1 AND next_fire_ms IS NOT NULL AND next_fire_ms <= ?
        ORDER BY next_fire_ms ASC, schedule_id ASC
        LIMIT ?`,
      [now, limit - buffered.length],
    );

    for (const row of due) {
      const scheduleId = String(row.schedule_id);
      const kind = Number(row.kind);

      if (kind === SCHEDULE_KIND.DEBOUNCE) {
        let errInfo: { target: string; code: string; message: string } | null = null;
        this.#host.storage.transactionSync(() => {
          const cur = this.#host.storage.get(
            `SELECT next_fire_ms, spec, target_name, payload, version FROM _premier_schedules WHERE schedule_id = ?`,
            [scheduleId],
          );
          if (!cur || cur.next_fire_ms == null || Number(cur.next_fire_ms) > now) return;
          const cfg = JSON.parse(String(cur.spec)) as { key: string };
          const execId = makeSafeId("deb", cfg.key, now, ++this.#seq);
          const targetName = String(cur.target_name);
          const started = this.#host.startScheduledWorkflowInTx(
            targetName,
            { key: cfg.key, payload: decodeLocal(cur.payload), coalescedCount: Number(cur.version) },
            execId,
          );
          // Delete row in either case (on error emit dead_letter instead of spinning alarm forever).
          this.#host.storage.run(`DELETE FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
          if (started.ok) firedTotal++;
          else errInfo = { target: targetName, code: started.code, message: started.message };
        });
        if (errInfo) {
          const e = errInfo as { target: string; code: string; message: string };
          this.#host.onScheduleError?.(scheduleId, e.target, e.code, e.message);
        }
        continue;
      }

      if (kind === SCHEDULE_KIND.THROTTLE) {
        let errInfo: { target: string; code: string; message: string } | null = null;
        this.#host.storage.transactionSync(() => {
          const cur = this.#host.storage.get(
            `SELECT next_fire_ms, spec, target_name, payload, version FROM _premier_schedules WHERE schedule_id = ?`,
            [scheduleId],
          );
          if (!cur || cur.next_fire_ms == null || Number(cur.next_fire_ms) > now) return;
          const cfg = JSON.parse(String(cur.spec)) as { periodMs: number; key: string };
          const count = Number(cur.version);
          if (count > 0) {
            const execId = makeSafeId("thr", cfg.key, now, ++this.#seq);
            const targetName = String(cur.target_name);
            const started = this.#host.startScheduledWorkflowInTx(
              targetName,
              { key: cfg.key, payload: decodeLocal(cur.payload), coalescedCount: count },
              execId,
            );
            this.#host.storage.run(
              `UPDATE _premier_schedules SET next_fire_ms = ?, nominal_fire_ms = ?, payload = NULL, version = 0, updated_ms = ? WHERE schedule_id = ?`,
              [now + cfg.periodMs, now, now, scheduleId],
            );
            if (started.ok) firedTotal++;
            else errInfo = { target: targetName, code: started.code, message: started.message };
          } else {
            this.#host.storage.run(`DELETE FROM _premier_schedules WHERE schedule_id = ?`, [scheduleId]);
          }
        });
        if (errInfo) {
          const e = errInfo as { target: string; code: string; message: string };
          this.#host.onScheduleError?.(scheduleId, e.target, e.code, e.message);
        }
        continue;
      }

      firedTotal += this.#pumpRecurringSchedule(scheduleId, now);
    }

    return firedTotal;
  }

  #pumpRecurringSchedule(scheduleId: string, now: number): number {
    let launched = 0;
    for (let tick = 0; tick < MAX_CATCHUP_TICKS_PER_PUMP; tick++) {
      let cancelOld: string | null = null;
      let errInfo: { target: string; code: string; message: string } | null = null;
      let moreDue = false;

      this.#host.storage.transactionSync(() => {
        const cur = this.#host.storage.get(`SELECT * FROM _premier_schedules WHERE schedule_id = ? AND state = 1`, [scheduleId]);
        if (!cur || cur.next_fire_ms == null || Number(cur.next_fire_ms) > now) return;

        const kind = Number(cur.kind);
        const tz = String(cur.tz);
        const dstPolicy: DstPolicy = Number(cur.dst_gap_policy) === 1 ? "skip" : "advance";
        const jitterBps = Number(cur.jitter_bps);
        const catchupMs = Number(cur.catchup_ms);
        const overlap = INT_TO_OVERLAP[Number(cur.overlap_policy)] ?? "skip";
        const prevWallKey = cur.last_wall_key != null ? String(cur.last_wall_key) : null;
        const targetName = String(cur.target_name);

        let curNominal = Number(cur.nominal_fire_ms ?? cur.next_fire_ms);
        const computeNext = (fromMs: number): { nextNominal: number; intervalHintMs: number } => {
          if (kind === SCHEDULE_KIND.CRON) {
            const parsed = parseCron(String(cur.spec));
            const nextNominal = nextCronFireUtcMs(parsed, fromMs, tz, dstPolicy);
            const after = nextCronFireUtcMs(parsed, nextNominal, tz, dstPolicy);
            return { nextNominal, intervalHintMs: Math.max(60_000, after - nextNominal) };
          }
          const everyMs = Number(cur.spec);
          return { nextNominal: fromMs + everyMs, intervalHintMs: everyMs };
        };

        const cutoffMs = catchupMs > 0 ? now - catchupMs : null;
        if (cutoffMs !== null && curNominal < cutoffMs) {
          if (kind === SCHEDULE_KIND.CRON) {
            const parsed = parseCron(String(cur.spec));
            curNominal = nextCronFireUtcMs(parsed, cutoffMs - 1, tz, dstPolicy);
          } else {
            const everyMs = Number(cur.spec);
            const skips = Math.ceil((cutoffMs - curNominal) / everyMs);
            curNominal += skips * everyMs;
          }
          if (curNominal > now) {
            const { intervalHintMs } = computeNext(curNominal);
            const nextFire = applyScheduleJitter(scheduleId, curNominal, intervalHintMs, jitterBps);
            this.#host.storage.run(
              `UPDATE _premier_schedules SET nominal_fire_ms = ?, next_fire_ms = ?, updated_ms = ? WHERE schedule_id = ?`,
              [curNominal, nextFire, now, scheduleId],
            );
            return;
          }
        }

        let { nextNominal, intervalHintMs } = computeNext(curNominal);
        if (catchupMs === 0 && nextNominal <= now) {
          if (kind === SCHEDULE_KIND.CRON) {
            const parsed = parseCron(String(cur.spec));
            nextNominal = nextCronFireUtcMs(parsed, now, tz, dstPolicy);
            const after = nextCronFireUtcMs(parsed, nextNominal, tz, dstPolicy);
            intervalHintMs = Math.max(60_000, after - nextNominal);
          } else {
            const everyMs = Number(cur.spec);
            const skips = Math.floor((now - curNominal) / everyMs) + 1;
            nextNominal = curNominal + skips * everyMs;
          }
        }
        const nextFire = applyScheduleJitter(scheduleId, nextNominal, intervalHintMs, jitterBps);

        const wallKey = kind === SCHEDULE_KIND.CRON ? wallKeyAt(curNominal, tz) : null;
        const duplicateWall = wallKey !== null && prevWallKey === wallKey;

        const activeRunId = cur.active_run_id != null ? String(cur.active_run_id) : null;
        const isRunning = activeRunId !== null && this.#host.isExecutionRunning(activeRunId);

        let newActiveRunId = activeRunId;
        let newBuffered = cur.buffered_fire_ms != null ? Number(cur.buffered_fire_ms) : null;

        if (!duplicateWall) {
          if (isRunning && overlap === "skip") {
            // Skip while active run is in flight.
          } else if (isRunning && overlap === "bufferOne") {
            newBuffered = curNominal;
          } else {
            const execId = makeSafeId("sched", String(cur.name), curNominal, ++this.#seq);
            const started = this.#host.startScheduledWorkflowInTx(targetName, decodeLocal(cur.payload), execId);
            if (started.ok) {
              newActiveRunId = execId;
              newBuffered = null;
              launched++;
              if (isRunning && overlap === "cancelOther" && activeRunId) cancelOld = activeRunId;
            } else {
              errInfo = { target: targetName, code: started.code, message: started.message };
            }
          }
        }

        this.#host.storage.run(
          `UPDATE _premier_schedules
              SET nominal_fire_ms = ?, next_fire_ms = ?, last_wall_key = ?, active_run_id = ?, buffered_fire_ms = ?, updated_ms = ?
            WHERE schedule_id = ?`,
          [nextNominal, nextFire, wallKey ?? prevWallKey, newActiveRunId, newBuffered, now, scheduleId],
        );
        moreDue = catchupMs > 0 && nextFire <= now && !errInfo;
      });

      if (cancelOld) this.#host.cancelScheduledWorkflow(cancelOld);
      if (errInfo) {
        const e = errInfo as { target: string; code: string; message: string };
        this.#host.onScheduleError?.(scheduleId, e.target, e.code, e.message);
        break;
      }
      if (!moreDue) break;
    }
    return launched;
  }
}

export interface LimiterHost {
  readonly storage: DoStorageAdapter;
  readonly clock: { now(): number };
  /** Runs inside the lease transaction. A failed local event write must roll back the lease transition. */
  deliverLimiterEvent(executionId: string, eventName: string, payload: unknown): void;
  syncAlarm(): void;
  assertOperational?(): void;
}

export interface RateLimitCheckOptions {
  key: string;
  tenantId: string;
  /** Either pass `emissionMs` directly, or `limit` + `window` (ms or duration string). */
  emissionMs?: number;
  limit?: number;
  window?: string | number;
  burst?: number;
  cost?: number;
  durability?: "exact" | "soft";
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
  /** Theoretical Arrival Time in milliseconds (rounded up from internal microsecond precision). */
  tatMs: number;
}

export interface AcquirePermitOptions {
  key: string;
  tenantId: string;
  maxConcurrent: number;
  leaseTtl: string | number;
  weight?: number;
  cost?: number;
  queue?: {
    maxDepth: number;
    waitTimeout: string | number;
    callbackExecutionId?: string;
    callbackEventName?: string;
  };
}

export interface AcquirePermitResult {
  granted: boolean;
  queued: boolean;
  leaseId?: string;
  expiresAtMs?: number;
  vtime?: number;
  reason?: "at_capacity" | "queue_full";
}

export interface WithPermitOptions extends AcquirePermitOptions {
  heartbeatEvery?: string | number;
}

export interface PromotedWaiter {
  limiterKey: string;
  leaseId: string;
  tenantId: string;
  expiresAtMs: number;
  callback?: { executionId: string; eventName: string };
}

interface TimedOutWaiterCb {
  executionId: string;
  eventName: string;
  leaseId: string;
}

interface SoftRateEntry {
  tenantId: string;
  tatUs: number;
  dirty: boolean;
  lastFlushedMs: number;
}

export class LimiterEngine {
  #host: LimiterHost;
  #softRates = new Map<string, SoftRateEntry>();
  #seq = 0;

  constructor(host: LimiterHost) {
    this.#host = host;
  }

  /** Bind a declarative `premier.limiter(...)` definition to a tenant (and optional entity key, auto-sharding when `scope === "sharded"`). */
  bind(def: LimiterDefinition, tenantId: string, entityKey = "default") {
    if (!def || def.$kind !== "premier.limiter") {
      throw coded("PREMIER_E_LIMITER_INVALID", "bind requires a premier.limiter(...) definition");
    }
    const cfg = def.config;
    const isSharded = cfg.scope === "sharded" && cfg.shards && cfg.shards > 1;
    const baseKey = `${cfg.name}:${tenantId}`;
    const resolvedKey = isSharded ? routeShardKey(baseKey, entityKey, cfg.shards!).shardKey : `${baseKey}:${entityKey}`;
    const shardBudget = isSharded
      ? partitionShardedLimit(cfg.limit ?? cfg.maxConcurrent ?? 1, cfg.burst ?? cfg.limit ?? 1, cfg.shards!)
      : null;

    const effectiveLimit = shardBudget ? shardBudget.perShardLimit : (cfg.limit ?? 1);
    const effectiveBurst = shardBudget ? shardBudget.perShardBurst : (cfg.burst ?? cfg.limit ?? 1);
    const effectiveMaxConc = isSharded && cfg.maxConcurrent ? Math.max(1, Math.floor(cfg.maxConcurrent / cfg.shards!)) : (cfg.maxConcurrent ?? 1);
    const effectiveLeaseTtl = cfg.leaseTtl ?? "30s";

    return {
      key: resolvedKey,
      check: (cost = 1): RateLimitDecision => {
        if (cfg.strategy !== "rateLimit") {
          throw coded("PREMIER_E_LIMITER_INVALID", `Limiter "${cfg.name}" has strategy "${cfg.strategy}", not "rateLimit"`);
        }
        return this.checkRateLimit({
          key: resolvedKey,
          tenantId,
          limit: effectiveLimit,
          window: cfg.window ?? "1m",
          burst: effectiveBurst,
          cost,
          durability: cfg.durability ?? "exact",
        });
      },
      acquire: (overrides: Partial<Omit<AcquirePermitOptions, "key" | "tenantId">> = {}): AcquirePermitResult =>
        this.acquirePermit({
          key: resolvedKey,
          tenantId,
          maxConcurrent: overrides.maxConcurrent ?? effectiveMaxConc,
          leaseTtl: overrides.leaseTtl ?? effectiveLeaseTtl,
          weight: overrides.weight,
          cost: overrides.cost,
          queue: overrides.queue,
        }),
      heartbeat: (leaseId: string, leaseTtl?: string | number) => this.heartbeatPermit(resolvedKey, leaseId, leaseTtl ?? effectiveLeaseTtl),
      release: (leaseId: string) => this.releasePermit(resolvedKey, leaseId),
      withPermit: <T>(fn: (lease: { leaseId: string; signal: AbortSignal }) => Promise<T> | T) =>
        this.withPermit(
          {
            key: resolvedKey,
            tenantId,
            maxConcurrent: effectiveMaxConc,
            leaseTtl: effectiveLeaseTtl,
            heartbeatEvery: cfg.heartbeatEvery,
          },
          fn,
        ),
    };
  }

  /**
   * GCRA rate limiter backed by `_premier_leases` (`kind=2`, 0 secondary index writes; 0 writes on reject).
   * Uses integer microsecond precision internally (P1-6) so rates like 600/s or 2000/s are exact without sub-ms truncation.
   */
  checkRateLimit(opts: RateLimitCheckOptions): RateLimitDecision {
    this.#host.assertOperational?.();
    let emissionUs: number;
    if (opts.emissionMs !== undefined) {
      if (!Number.isFinite(opts.emissionMs) || opts.emissionMs <= 0) {
        throw coded("PREMIER_E_LIMITER_INVALID", `emissionMs must be finite and > 0 (got ${String(opts.emissionMs)})`);
      }
      emissionUs = Math.max(1, Math.ceil(opts.emissionMs * 1000));
    } else if (opts.limit !== undefined && opts.window !== undefined) {
      const winMs = parseFlowDurationMs(opts.window);
      if (!Number.isFinite(opts.limit) || opts.limit < 1 || winMs < 1) {
        throw coded("PREMIER_E_LIMITER_INVALID", `Invalid rateLimit config: limit=${opts.limit}, window=${String(opts.window)}`);
      }
      emissionUs = Math.max(1, Math.ceil((winMs * 1000) / opts.limit));
    } else {
      throw coded("PREMIER_E_LIMITER_INVALID", "checkRateLimit requires either emissionMs or (limit + window)");
    }
    const burst = Math.max(1, Math.trunc(opts.burst ?? opts.limit ?? 1));
    const cost = Math.max(1, Math.trunc(opts.cost ?? 1));
    const now = this.#host.clock.now();
    const nowUs = Math.trunc(now * 1000);
    const durability = opts.durability ?? "exact";

    if (durability === "soft") {
      let entry = this.#softRates.get(opts.key);
      if (!entry) {
        // Bounded LRU cache (P2): evict oldest entry (flushing if dirty) when full.
        if (this.#softRates.size >= MAX_SOFT_RATE_KEYS) {
          const oldestKey = this.#softRates.keys().next().value;
          if (oldestKey !== undefined) {
            const evicted = this.#softRates.get(oldestKey)!;
            if (evicted.dirty) this.#flushSingleSoft(oldestKey, evicted);
            this.#softRates.delete(oldestKey);
          }
        }
        const row = this.#host.storage.get(
          `SELECT expires_at_ms FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`,
          [opts.key, GCRA_LEASE_ID],
        );
        entry = {
          tenantId: opts.tenantId,
          tatUs: row ? Number(row.expires_at_ms) : 0,
          dirty: false,
          lastFlushedMs: now,
        };
        this.#softRates.set(opts.key, entry);
      } else {
        // Refresh LRU position
        this.#softRates.delete(opts.key);
        this.#softRates.set(opts.key, entry);
      }
      const dec = evaluateGcra({ tatMs: entry.tatUs, nowMs: nowUs, emissionMs: emissionUs, burst, cost });
      if (dec.allowed) {
        entry.tatUs = dec.newTatMs;
        entry.dirty = true;
        if (now - entry.lastFlushedMs >= SOFT_FLUSH_INTERVAL_MS) {
          this.flushSoftRateLimits(false);
        }
      }
      return {
        allowed: dec.allowed,
        retryAfterMs: dec.allowed ? 0 : Math.ceil(dec.retryAfterMs / 1000),
        tatMs: Math.ceil(dec.newTatMs / 1000),
      };
    }

    // durability === "exact": pure read on reject (0 writes); single PK upsert on allow (0 secondary index writes).
    let decision!: RateLimitDecision;
    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(
        `SELECT expires_at_ms FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`,
        [opts.key, GCRA_LEASE_ID],
      );
      const curTatUs = row ? Number(row.expires_at_ms) : 0;
      const dec = evaluateGcra({ tatMs: curTatUs, nowMs: nowUs, emissionMs: emissionUs, burst, cost });
      decision = {
        allowed: dec.allowed,
        retryAfterMs: dec.allowed ? 0 : Math.ceil(dec.retryAfterMs / 1000),
        tatMs: Math.ceil(dec.newTatMs / 1000),
      };
      if (!dec.allowed) return; // 0 rowsWritten on reject!
      this.#host.storage.run(
        `INSERT INTO _premier_leases (limiter_key, lease_id, tenant_id, kind, weight, expires_at_ms, vtime, callback_ref)
         VALUES (?, ?, ?, ?, 1, ?, NULL, NULL)
         ON CONFLICT (limiter_key, lease_id) DO UPDATE SET expires_at_ms = excluded.expires_at_ms`,
        [opts.key, GCRA_LEASE_ID, opts.tenantId, LEASE_KIND.GCRA, dec.newTatMs],
      );
    });
    return decision;
  }

  #flushSingleSoft(key: string, entry: SoftRateEntry): void {
    this.#host.storage.transactionSync(() => {
      this.#host.storage.run(
        `INSERT INTO _premier_leases (limiter_key, lease_id, tenant_id, kind, weight, expires_at_ms, vtime, callback_ref)
         VALUES (?, ?, ?, ?, 1, ?, NULL, NULL)
         ON CONFLICT (limiter_key, lease_id) DO UPDATE SET expires_at_ms = MAX(_premier_leases.expires_at_ms, excluded.expires_at_ms)`,
        [key, GCRA_LEASE_ID, entry.tenantId, LEASE_KIND.GCRA, entry.tatUs],
      );
    });
    entry.dirty = false;
    entry.lastFlushedMs = this.#host.clock.now();
  }

  /** Flush dirty `durability: "soft"` GCRA buckets from RAM to SQLite. */
  flushSoftRateLimits(force = true): number {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    const toFlush: Array<[string, SoftRateEntry]> = [];
    for (const [k, entry] of this.#softRates) {
      if (entry.dirty && (force || now - entry.lastFlushedMs >= SOFT_FLUSH_INTERVAL_MS)) {
        toFlush.push([k, entry]);
      }
    }
    if (toFlush.length === 0) return 0;
    this.#host.storage.transactionSync(() => {
      for (const [k, entry] of toFlush) {
        this.#host.storage.run(
          `INSERT INTO _premier_leases (limiter_key, lease_id, tenant_id, kind, weight, expires_at_ms, vtime, callback_ref)
           VALUES (?, ?, ?, ?, 1, ?, NULL, NULL)
           ON CONFLICT (limiter_key, lease_id) DO UPDATE SET expires_at_ms = MAX(_premier_leases.expires_at_ms, excluded.expires_at_ms)`,
          [k, GCRA_LEASE_ID, entry.tenantId, LEASE_KIND.GCRA, entry.tatUs],
        );
        entry.dirty = false;
        entry.lastFlushedMs = now;
      }
    });
    return toFlush.length;
  }

  /** Acquire a concurrency semaphore permit, or enqueue with Weighted Virtual Finish Time (ADR-0023 §2.2). */
  acquirePermit(opts: AcquirePermitOptions): AcquirePermitResult {
    this.#host.assertOperational?.();
    if (!Number.isInteger(opts.maxConcurrent) || opts.maxConcurrent < 1) {
      throw coded("PREMIER_E_LIMITER_INVALID", `maxConcurrent must be an integer >= 1 (got ${String(opts.maxConcurrent)})`);
    }
    const leaseTtlMs = parseFlowDurationMs(opts.leaseTtl);
    if (leaseTtlMs < 1) throw coded("PREMIER_E_LIMITER_INVALID", `leaseTtl must be >= 1ms (got ${leaseTtlMs}ms)`);
    const weight = Math.max(1, Math.trunc(opts.weight ?? 1));
    const cost = Math.max(1, Math.trunc(opts.cost ?? 1));
    const now = this.#host.clock.now();

    let result!: AcquirePermitResult;
    const promoted: PromotedWaiter[] = [];
    const timedOut: TimedOutWaiterCb[] = [];

    this.#host.storage.transactionSync(() => {
      this.#reapForKeyInTx(opts.key, now, promoted, timedOut);
      this.#notifyPromotions(promoted);
      this.#notifyTimeouts(timedOut);

      const activeCount = Number(
        this.#host.storage.get(
          `SELECT COUNT(*) AS n FROM _premier_leases WHERE limiter_key = ? AND kind = ?`,
          [opts.key, LEASE_KIND.ACTIVE],
        )?.n ?? 0,
      );
      const queuedCount = Number(
        this.#host.storage.get(
          `SELECT COUNT(*) AS n FROM _premier_leases WHERE limiter_key = ? AND kind = ?`,
          [opts.key, LEASE_KIND.WAITER],
        )?.n ?? 0,
      );

      if (activeCount < opts.maxConcurrent && queuedCount === 0) {
        const leaseId = makeSafeId("lease", opts.key, now, ++this.#seq);
        const expiresAtMs = now + leaseTtlMs;
        this.#host.storage.run(
          `INSERT INTO _premier_leases (limiter_key, lease_id, tenant_id, kind, weight, expires_at_ms, vtime, callback_ref)
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
          [opts.key, leaseId, opts.tenantId, LEASE_KIND.ACTIVE, weight, expiresAtMs],
        );
        result = { granted: true, queued: false, leaseId, expiresAtMs };
        return;
      }

      if (!opts.queue) {
        result = { granted: false, queued: false, reason: "at_capacity" };
        return;
      }

      if (queuedCount >= opts.queue.maxDepth) {
        result = { granted: false, queued: false, reason: "queue_full" };
        return;
      }

      const waitTimeoutMs = parseFlowDurationMs(opts.queue.waitTimeout);
      if (waitTimeoutMs < 1) throw coded("PREMIER_E_LIMITER_INVALID", `queue.waitTimeout must be >= 1ms`);

      const poolRow = this.#host.storage.get(
        `SELECT vtime FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`,
        [opts.key, FQ_POOL_LEASE_ID],
      );
      const vPool = poolRow?.vtime != null ? Number(poolRow.vtime) : 0;
      const tenantLastRow = this.#host.storage.get(
        `SELECT MAX(vtime) AS v FROM _premier_leases WHERE limiter_key = ? AND tenant_id = ? AND kind IN (0, 1) AND vtime IS NOT NULL`,
        [opts.key, opts.tenantId],
      );
      const vLast = tenantLastRow?.v != null ? Number(tenantLastRow.v) : 0;
      const vFinish = Math.max(vPool, vLast) + cost / weight;

      const leaseId = makeSafeId("wait", opts.key, now, ++this.#seq);
      const expiresAtMs = now + waitTimeoutMs;
      const cbRef = JSON.stringify({
        leaseTtlMs,
        ...(opts.queue.callbackExecutionId && opts.queue.callbackEventName
          ? { executionId: opts.queue.callbackExecutionId, eventName: opts.queue.callbackEventName }
          : {}),
      });
      this.#host.storage.run(
        `INSERT INTO _premier_leases (limiter_key, lease_id, tenant_id, kind, weight, expires_at_ms, vtime, callback_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [opts.key, leaseId, opts.tenantId, LEASE_KIND.WAITER, weight, expiresAtMs, vFinish, cbRef],
      );
      result = { granted: false, queued: true, leaseId, expiresAtMs, vtime: vFinish };
    });

    if (result.granted || result.queued || promoted.length > 0 || timedOut.length > 0) this.#host.syncAlarm();
    return result;
  }

  /** Renew an active permit's TTL. Returns `false` if the lease was already released or reaped. */
  heartbeatPermit(key: string, leaseId: string, leaseTtl: string | number): boolean {
    this.#host.assertOperational?.();
    const ttlMs = parseFlowDurationMs(leaseTtl);
    const now = this.#host.clock.now();
    let renewed = false;
    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(
        `SELECT expires_at_ms FROM _premier_leases WHERE limiter_key = ? AND lease_id = ? AND kind = ?`,
        [key, leaseId, LEASE_KIND.ACTIVE],
      );
      if (!row || Number(row.expires_at_ms) <= now) return;
      renewed = true;
      this.#host.storage.run(
        `UPDATE _premier_leases SET expires_at_ms = ? WHERE limiter_key = ? AND lease_id = ? AND kind = ?`,
        [now + ttlMs, key, leaseId, LEASE_KIND.ACTIVE],
      );
    });
    if (renewed) this.#host.syncAlarm();
    return renewed;
  }

  /** Release an active permit (or cancel a queued waiter) and atomically promote the lowest-vtime fair-queue waiter. */
  releasePermit(key: string, leaseId: string): { released: boolean; promoted: PromotedWaiter | null } {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let released = false;
    let promoted: PromotedWaiter | null = null;
    const timedOut: TimedOutWaiterCb[] = [];
    this.#host.storage.transactionSync(() => {
      const row = this.#host.storage.get(
        `SELECT kind FROM _premier_leases WHERE limiter_key = ? AND lease_id = ? AND kind IN (0, 1)`,
        [key, leaseId],
      );
      if (!row) return;
      released = true;
      const wasActive = Number(row.kind) === LEASE_KIND.ACTIVE;
      this.#host.storage.run(`DELETE FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`, [key, leaseId]);
      if (wasActive) {
        promoted = this.#promoteNextWaiterInTx(key, now, timedOut);
      }
      if (promoted) this.#notifyPromotions([promoted]);
      this.#notifyTimeouts(timedOut);
    });
    if (released || timedOut.length > 0) this.#host.syncAlarm();
    return { released, promoted };
  }

  /** Ergonomic semaphore wrapper with safe heartbeat + AbortSignal on lease loss + guaranteed release. */
  async withPermit<T>(opts: WithPermitOptions, fn: (lease: { leaseId: string; signal: AbortSignal }) => Promise<T> | T): Promise<T> {
    const acquired = this.acquirePermit({ ...opts, queue: undefined });
    if (!acquired.granted || !acquired.leaseId) {
      throw coded("PREMIER_E_LIMITER_AT_CAPACITY", `Limiter "${opts.key}" is at capacity (maxConcurrent=${opts.maxConcurrent})`);
    }
    const leaseId = acquired.leaseId;
    const ac = new AbortController();
    let timer: ReturnType<typeof setInterval> | undefined;
    if (opts.heartbeatEvery !== undefined) {
      const everyMs = Math.max(10, parseFlowDurationMs(opts.heartbeatEvery));
      timer = setInterval(() => {
        try {
          if (!this.heartbeatPermit(opts.key, leaseId, opts.leaseTtl)) {
            ac.abort(coded("PREMIER_E_LEASE_LOST", `Lease "${leaseId}" on "${opts.key}" expired or was reaped`));
            if (timer !== undefined) clearInterval(timer);
          }
        } catch (err) {
          ac.abort(err);
          if (timer !== undefined) clearInterval(timer);
        }
      }, everyMs);
      (timer as { unref?: () => void }).unref?.();
    }
    try {
      return await fn({ leaseId, signal: ac.signal });
    } finally {
      if (timer !== undefined) clearInterval(timer);
      this.releasePermit(opts.key, leaseId);
    }
  }

  nextDueMs(): number | null {
    const row = this.#host.storage.get(`SELECT (${LEASE_DEADLINE}) AS t`);
    const soft = this.nextSoftFlushMs();
    return row?.t == null ? soft : soft === null ? Number(row.t) : Math.min(Number(row.t), soft);
  }

  nextSoftFlushMs(): number | null {
    let min: number | null = null;
    for (const entry of this.#softRates.values()) {
      if (entry.dirty) {
        const flushAt = entry.lastFlushedMs + SOFT_FLUSH_INTERVAL_MS;
        min = min === null ? flushAt : Math.min(min, flushAt);
      }
    }
    return min;
  }

  /** Alarm Pump P2: reap expired active permits (promoting fair-queue waiters) and expire timed-out waiters. */
  reapExpiredLeases(limit = 256): { reapedPermits: number; expiredWaiters: number; promoted: PromotedWaiter[] } {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let reapedPermits = 0;
    let expiredWaiters = 0;
    const promoted: PromotedWaiter[] = [];
    const timedOut: TimedOutWaiterCb[] = [];

    this.#host.storage.transactionSync(() => {
      const expired = this.#host.storage.all(
        `SELECT limiter_key, lease_id, kind, callback_ref FROM _premier_leases
          WHERE kind IN (0, 1) AND expires_at_ms <= ?
          ORDER BY expires_at_ms ASC, limiter_key ASC, lease_id ASC
          LIMIT ?`,
        [now, limit],
      );
      const keysToPromote: string[] = [];
      for (const row of expired) {
        const key = String(row.limiter_key);
        const leaseId = String(row.lease_id);
        const kind = Number(row.kind);
        this.#host.storage.run(`DELETE FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`, [key, leaseId]);
        if (kind === LEASE_KIND.ACTIVE) {
          reapedPermits++;
          keysToPromote.push(key);
        } else {
          expiredWaiters++;
          this.#collectTimeoutCallback(row.callback_ref, leaseId, timedOut);
        }
      }
      for (const key of keysToPromote) {
        const p = this.#promoteNextWaiterInTx(key, now, timedOut);
        if (p) promoted.push(p);
      }
      this.#notifyPromotions(promoted);
      this.#notifyTimeouts(timedOut);
    });

    return { reapedPermits, expiredWaiters, promoted };
  }

  /** Sweep idle GCRA buckets (`__gcra__`, microsecond TAT) and orphaned fair-queue pool clocks (`__fq_pool__`, ms). */
  sweepIdleRateLimits(idleAgeMs = IDLE_GCRA_SWEEP_AGE_MS): number {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    const cutoffMs = now - idleAgeMs;
    const cutoffUs = cutoffMs * 1000;
    let removed = 0;
    this.#host.storage.transactionSync(() => {
      const gcraRows = this.#host.storage.all(
        `SELECT limiter_key, lease_id FROM _premier_leases WHERE kind = ? AND lease_id = ? AND expires_at_ms < ? LIMIT 1000`,
        [LEASE_KIND.GCRA, GCRA_LEASE_ID, cutoffUs],
      );
      for (const r of gcraRows) {
        const key = String(r.limiter_key);
        // Never wipe an entry that has unflushed dirty state in RAM.
        const cached = this.#softRates.get(key);
        if (cached?.dirty) continue;
        this.#host.storage.run(`DELETE FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`, [key, GCRA_LEASE_ID]);
        this.#softRates.delete(key);
        removed++;
      }
      const poolRows = this.#host.storage.all(
        `SELECT p.limiter_key FROM _premier_leases p
          WHERE p.kind = ? AND p.lease_id = ? AND p.expires_at_ms < ?
            AND NOT EXISTS (SELECT 1 FROM _premier_leases a WHERE a.limiter_key = p.limiter_key AND a.kind IN (0, 1))
          LIMIT 500`,
        [LEASE_KIND.GCRA, FQ_POOL_LEASE_ID, cutoffMs],
      );
      for (const r of poolRows) {
        this.#host.storage.run(`DELETE FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`, [r.limiter_key, FQ_POOL_LEASE_ID]);
        removed++;
      }
    });
    return removed;
  }

  #collectTimeoutCallback(callbackRef: unknown, leaseId: string, out: TimedOutWaiterCb[]): void {
    if (!callbackRef) return;
    try {
      const cb = JSON.parse(String(callbackRef)) as { executionId?: string; eventName?: string };
      if (cb.executionId && cb.eventName) out.push({ executionId: cb.executionId, eventName: cb.eventName, leaseId });
    } catch {
      // ignore malformed callback_ref
    }
  }

  #reapForKeyInTx(key: string, now: number, promoted: PromotedWaiter[], timedOut: TimedOutWaiterCb[]): void {
    const expired = this.#host.storage.all(
      `SELECT lease_id, kind, callback_ref FROM _premier_leases WHERE limiter_key = ? AND kind IN (0, 1) AND expires_at_ms <= ?`,
      [key, now],
    );
    let freed = 0;
    for (const r of expired) {
      const leaseId = String(r.lease_id);
      this.#host.storage.run(`DELETE FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`, [key, leaseId]);
      if (Number(r.kind) === LEASE_KIND.ACTIVE) freed++;
      else this.#collectTimeoutCallback(r.callback_ref, leaseId, timedOut);
    }
    for (let i = 0; i < freed; i++) {
      const p = this.#promoteNextWaiterInTx(key, now, timedOut);
      if (!p) break;
      promoted.push(p);
    }
  }

  #promoteNextWaiterInTx(key: string, now: number, timedOut: TimedOutWaiterCb[]): PromotedWaiter | null {
    while (true) {
      const waiter = this.#host.storage.get(
        `SELECT lease_id, tenant_id, expires_at_ms, vtime, callback_ref FROM _premier_leases
          WHERE limiter_key = ? AND kind = ?
          ORDER BY vtime ASC, lease_id ASC
          LIMIT 1`,
        [key, LEASE_KIND.WAITER],
      );
      if (!waiter) return null;
      const leaseId = String(waiter.lease_id);
      if (Number(waiter.expires_at_ms) <= now) {
        this.#host.storage.run(`DELETE FROM _premier_leases WHERE limiter_key = ? AND lease_id = ?`, [key, leaseId]);
        this.#collectTimeoutCallback(waiter.callback_ref, leaseId, timedOut);
        continue;
      }
      let leaseTtlMs = 30_000;
      let callback: { executionId: string; eventName: string } | undefined;
      if (waiter.callback_ref) {
        try {
          const parsed = JSON.parse(String(waiter.callback_ref)) as { leaseTtlMs?: number; executionId?: string; eventName?: string };
          if (typeof parsed.leaseTtlMs === "number" && parsed.leaseTtlMs > 0) leaseTtlMs = parsed.leaseTtlMs;
          if (parsed.executionId && parsed.eventName) callback = { executionId: parsed.executionId, eventName: parsed.eventName };
        } catch {
          // ignore
        }
      }
      const newExpires = now + leaseTtlMs;
      this.#host.storage.run(
        `UPDATE _premier_leases SET kind = ?, expires_at_ms = ? WHERE limiter_key = ? AND lease_id = ?`,
        [LEASE_KIND.ACTIVE, newExpires, key, leaseId],
      );
      if (waiter.vtime != null) {
        const v = Number(waiter.vtime);
        this.#host.storage.run(
          `INSERT INTO _premier_leases (limiter_key, lease_id, tenant_id, kind, weight, expires_at_ms, vtime, callback_ref)
           VALUES (?, ?, '', ?, 1, ?, ?, NULL)
           ON CONFLICT (limiter_key, lease_id) DO UPDATE SET vtime = MAX(COALESCE(_premier_leases.vtime, 0), excluded.vtime), expires_at_ms = excluded.expires_at_ms`,
          [key, FQ_POOL_LEASE_ID, LEASE_KIND.GCRA, now, v],
        );
      }
      return {
        limiterKey: key,
        leaseId,
        tenantId: String(waiter.tenant_id),
        expiresAtMs: newExpires,
        ...(callback ? { callback } : {}),
      };
    }
  }

  #notifyPromotions(promoted: readonly PromotedWaiter[]): void {
    for (const p of promoted) {
      if (p.callback) {
        this.#host.deliverLimiterEvent(p.callback.executionId, p.callback.eventName, {
          leaseId: p.leaseId,
          granted: true,
          expiresAtMs: p.expiresAtMs,
        });
      }
    }
  }

  #notifyTimeouts(timedOut: readonly TimedOutWaiterCb[]): void {
    for (const cb of timedOut) {
      this.#host.deliverLimiterEvent(cb.executionId, cb.eventName, {
        leaseId: cb.leaseId,
        granted: false,
        timedOut: true,
      });
    }
  }
}

export interface OutboxRecord {
  idempotencyKey: string;
  executionId: string;
  targetKind: string;
  targetRef: string;
  payload: unknown;
  status: "PENDING" | "DLQ";
  availableAtMs: number;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
}

export type OutboxDispatcher = (item: OutboxRecord, signal?: AbortSignal) => Promise<void> | void;

export interface OutboxHost {
  /** Fence queued sends and late provider replies when the cell is restored. */
  dispatchEpoch?(): number | null;
  readonly storage: DoStorageAdapter;
  readonly clock: { now(): number };
  /** Secret-checked and size-capped encoder (wired to `#encFor` on `PremierCellRuntime` so resolved secrets cannot leak via outbox). */
  encodePayload?(executionId: string, payload: unknown, label: string): Uint8Array;
  syncAlarm(): void;
  onOutboxDeadLetter?(item: OutboxRecord, error: string): void;
  assertOperational?(): void;
}

// The webhook service owns leases, signing, circuit state and retries for this namespace.
// User-defined "webhook" targets outside it continue to use the application dispatcher.
export const MANAGED_WEBHOOK_PREFIX = "premier:webhook:v1:";
const GENERIC_OUTBOX_ROW = `NOT (target_kind = 'webhook' AND target_ref GLOB '${MANAGED_WEBHOOK_PREFIX}*')`;

export class OutboxInboxEngine {
  #host: OutboxHost;
  #inFlight = new Set<string>();

  constructor(host: OutboxHost) {
    this.#host = host;
  }

  /** Insert an outbox row inside an existing SQLite transaction (e.g. inside `ctx.mutate`), enforcing secret & size guards. */
  enqueueInTx(executionId: string, item: OutboxEnqueueInput): void {
    this.#host.assertOperational?.();
    if (item.targetKind === "webhook" && item.targetRef.startsWith(MANAGED_WEBHOOK_PREFIX)) {
      throw coded("PREMIER_E_OUTBOX_INVALID", "Target reserved for managed webhooks");
    }
    if (!item.idempotencyKey || typeof item.idempotencyKey !== "string") {
      throw coded("PREMIER_E_OUTBOX_INVALID", "Outbox item requires a non-empty string idempotencyKey");
    }
    const maxAttempts = Math.max(1, Math.trunc(item.maxAttempts ?? 8));
    const availableAtMs = item.availableAtMs !== undefined ? Math.trunc(item.availableAtMs) : this.#host.clock.now();
    const encoded = this.#host.encodePayload
      ? this.#host.encodePayload(executionId, item.payload, `outbox("${item.targetKind}:${item.targetRef}")`)
      : encodeLocal(item.payload);
    this.#host.storage.run(
      `INSERT OR IGNORE INTO _premier_outbox
        (idempotency_key, execution_id, target_kind, target_ref, payload_cde, status, available_at_ms, attempts, max_attempts, last_error)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, 0, ?, NULL)`,
      [item.idempotencyKey, executionId, item.targetKind, item.targetRef, encoded, availableAtMs, maxAttempts],
    );
  }

  /** Insert an outbox row in its own transaction and arm the DO alarm. */
  enqueue(executionId: string, item: OutboxEnqueueInput): void {
    this.#host.assertOperational?.();
    this.#host.storage.transactionSync(() => this.enqueueInTx(executionId, item));
    this.#host.syncAlarm();
  }

  /** Redrive one or all DLQ outbox rows back to `PENDING` (P2). */
  redriveDlq(idempotencyKey?: string): number {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let count = 0;
    this.#host.storage.transactionSync(() => {
      if (idempotencyKey !== undefined) {
        const row = this.#host.storage.get(
          `SELECT idempotency_key FROM _premier_outbox WHERE idempotency_key = ? AND status = 'DLQ' AND ${GENERIC_OUTBOX_ROW}`,
          [idempotencyKey],
        );
        if (!row) return;
        count = 1;
        this.#host.storage.run(
          `UPDATE _premier_outbox SET status = 'PENDING', attempts = 0, available_at_ms = ?, last_error = NULL WHERE idempotency_key = ?`,
          [now, idempotencyKey],
        );
      } else {
        const rows = this.#host.storage.all(`SELECT idempotency_key FROM _premier_outbox WHERE status = 'DLQ' AND ${GENERIC_OUTBOX_ROW} LIMIT 256`);
        count = rows.length;
        for (const r of rows) {
          this.#host.storage.run(
            `UPDATE _premier_outbox SET status = 'PENDING', attempts = 0, available_at_ms = ?, last_error = NULL WHERE idempotency_key = ?`,
            [now, r.idempotency_key],
          );
        }
      }
    });
    if (count > 0) this.#host.syncAlarm();
    return count;
  }

  nextDueMs(): number | null {
    const row = this.#host.storage.get(
      `SELECT MIN(available_at_ms) AS t FROM _premier_outbox WHERE status = 'PENDING' AND ${GENERIC_OUTBOX_ROW}`,
    );
    return row?.t != null ? Number(row.t) : null;
  }

  /**
   * Dispatch up to `limit` due outbox items concurrently (bounded by `maxConcurrent` and per-item `timeoutMs`, P1-4);
   * DELETE on confirmed ack, exponential backoff on failure, DLQ at `maxAttempts`.
   */
  async pumpOutbox(
    dispatcher: OutboxDispatcher,
    limitOrOpts: number | { limit?: number; maxConcurrent?: number; timeoutMs?: number } = 64,
  ): Promise<{ delivered: number; retried: number; deadLettered: number }> {
    this.#host.assertOperational?.();
    const epoch = this.#host.dispatchEpoch?.();
    const current = () => epoch !== null && epoch === this.#host.dispatchEpoch?.();
    const opts = typeof limitOrOpts === "number" ? { limit: limitOrOpts } : limitOrOpts;
    const limit = opts.limit ?? 64;
    const maxConcurrent = Math.max(1, Math.trunc(opts.maxConcurrent ?? DEFAULT_OUTBOX_CONCURRENCY));
    const timeoutMs = Math.max(10, Math.trunc(opts.timeoutMs ?? DEFAULT_OUTBOX_TIMEOUT_MS));

    const now = this.#host.clock.now();
    const rows = this.#host.storage.all(
      `SELECT * FROM _premier_outbox WHERE status = 'PENDING' AND available_at_ms <= ? AND ${GENERIC_OUTBOX_ROW} ORDER BY available_at_ms ASC LIMIT ?`,
      [now, limit],
    );
    interface RawOutboxWork {
      idempotencyKey: string;
      executionId: string;
      targetKind: string;
      targetRef: string;
      rawPayload: unknown;
      availableAtMs: number;
      attempts: number;
      maxAttempts: number;
      lastError: string | null;
    }
    const items: RawOutboxWork[] = [];
    for (const row of rows) {
      const key = String(row.idempotency_key);
      if (this.#inFlight.has(key)) continue;
      this.#inFlight.add(key);
      items.push({
        idempotencyKey: key,
        executionId: String(row.execution_id),
        targetKind: String(row.target_kind),
        targetRef: String(row.target_ref),
        rawPayload: row.payload_cde,
        availableAtMs: Number(row.available_at_ms),
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        lastError: row.last_error != null ? String(row.last_error) : null,
      });
    }
    if (items.length === 0) return { delivered: 0, retried: 0, deadLettered: 0 };

    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;
    let cursor = 0;

    const runOne = async (raw: RawOutboxWork): Promise<void> => {
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let decodedPayload: unknown = undefined;
      try {
        if (!current()) return;
        // N1: decode inside runOne's try/catch so a corrupt/oversized row retries -> DLQ instead of throwing out of pumpOutbox or leaking #inFlight.
        decodedPayload = decodeLocal(raw.rawPayload);
        const item: OutboxRecord = {
          idempotencyKey: raw.idempotencyKey,
          executionId: raw.executionId,
          targetKind: raw.targetKind,
          targetRef: raw.targetRef,
          payload: decodedPayload,
          status: "PENDING",
          availableAtMs: raw.availableAtMs,
          attempts: raw.attempts,
          maxAttempts: raw.maxAttempts,
          lastError: raw.lastError,
        };
        const timeoutPromise = new Promise<never>((_, rej) => {
          timer = setTimeout(() => {
            const err = coded("PREMIER_E_OUTBOX_TIMEOUT", `Outbox dispatch timed out after ${timeoutMs}ms`);
            ac.abort(err);
            rej(err);
          }, timeoutMs);
          (timer as { unref?: () => void }).unref?.();
        });
        await Promise.race([Promise.resolve(dispatcher(item, ac.signal)), timeoutPromise]);
        if (!current()) return;
        this.#host.storage.transactionSync(() => {
          this.#host.storage.run(`DELETE FROM _premier_outbox WHERE idempotency_key = ?`, [raw.idempotencyKey]);
        });
        delivered++;
      } catch (err) {
        if (!current()) return;
        const msg = err instanceof Error ? err.message : String(err);
        const nextAttempts = raw.attempts + 1;
        const isDlq = nextAttempts >= raw.maxAttempts;
        const backoffMs = Math.min(1_000 * 2 ** (nextAttempts - 1), 300_000);
        const nextAvail = this.#host.clock.now() + backoffMs;
        this.#host.storage.transactionSync(() => {
          if (isDlq) {
            this.#host.storage.run(
              `UPDATE _premier_outbox SET status = 'DLQ', attempts = ?, last_error = ? WHERE idempotency_key = ?`,
              [nextAttempts, msg.slice(0, 4096), raw.idempotencyKey],
            );
          } else {
            this.#host.storage.run(
              `UPDATE _premier_outbox SET attempts = ?, available_at_ms = ?, last_error = ? WHERE idempotency_key = ?`,
              [nextAttempts, nextAvail, msg.slice(0, 4096), raw.idempotencyKey],
            );
          }
        });
        if (isDlq) {
          deadLettered++;
          this.#host.onOutboxDeadLetter?.(
            {
              idempotencyKey: raw.idempotencyKey,
              executionId: raw.executionId,
              targetKind: raw.targetKind,
              targetRef: raw.targetRef,
              payload: decodedPayload,
              status: "DLQ",
              availableAtMs: raw.availableAtMs,
              attempts: nextAttempts,
              maxAttempts: raw.maxAttempts,
              lastError: msg,
            },
            msg,
          );
        } else {
          retried++;
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        this.#inFlight.delete(raw.idempotencyKey);
      }
    };

    const workers = Array.from({ length: Math.min(maxConcurrent, items.length) }, async () => {
      while (cursor < items.length) {
        const next = items[cursor++];
        if (!next) break;
        await runOne(next);
      }
    });
    await Promise.all(workers);

    if (current() && (delivered > 0 || retried > 0 || deadLettered > 0)) this.#host.syncAlarm();
    return { delivered, retried, deadLettered };
  }

  /**
   * Receiver-cell exactly-once inbox gate (ADR-0010 §2.3): runs synchronous `handler()` inside the same `transactionSync`
   * as the `_premier_inbox` insert so domain mutations and deduplication commit or roll back atomically.
   */
  receiveInbox<T>(opts: { idempotencyKey: string; ttlMs?: number; handler: () => T }): { duplicate: boolean; response: T } {
    this.#host.assertOperational?.();
    if (!opts.idempotencyKey || typeof opts.idempotencyKey !== "string") {
      throw coded("PREMIER_E_INBOX_INVALID", "receiveInbox requires a non-empty string idempotencyKey");
    }
    const ttlMs = Math.max(1_000, Math.trunc(opts.ttlMs ?? DEFAULT_INBOX_TTL_MS));
    const now = this.#host.clock.now();
    let result!: { duplicate: boolean; response: T };

    this.#host.storage.transactionSync(() => {
      const existing = this.#host.storage.get(
        `SELECT expires_at_ms, response_cde FROM _premier_inbox WHERE idempotency_key = ?`,
        [opts.idempotencyKey],
      );
      if (existing && Number(existing.expires_at_ms) > now) {
        result = { duplicate: true, response: decodeLocal(existing.response_cde) as T };
        return;
      }
      const response = opts.handler();
      if (response != null && (typeof response === "object" || typeof response === "function") && typeof (response as unknown as PromiseLike<unknown>).then === "function") {
        throw coded("PREMIER_E_INBOX_ASYNC_FORBIDDEN", "receiveInbox handler must be synchronous so domain writes and inbox dedup commit atomically");
      }
      const encoded = encodeLocal(response);
      if (existing) {
        this.#host.storage.run(
          `UPDATE _premier_inbox SET received_at_ms = ?, expires_at_ms = ?, response_cde = ? WHERE idempotency_key = ?`,
          [now, now + ttlMs, encoded, opts.idempotencyKey],
        );
      } else {
        this.#host.storage.run(
          `INSERT INTO _premier_inbox (idempotency_key, received_at_ms, expires_at_ms, response_cde)
           VALUES (?, ?, ?, ?)`,
          [opts.idempotencyKey, now, now + ttlMs, encoded],
        );
      }
      result = { duplicate: false, response };
    });

    return result;
  }

  /** Indexed batch prune of expired `_premier_inbox` entries (uses `idx_inbox_expires`, 0 full-table scan). */
  pruneExpiredInbox(limit = 1000): number {
    this.#host.assertOperational?.();
    const now = this.#host.clock.now();
    let pruned = 0;
    this.#host.storage.transactionSync(() => {
      const rows = this.#host.storage.all(
        `SELECT idempotency_key FROM _premier_inbox WHERE expires_at_ms <= ? ORDER BY expires_at_ms ASC LIMIT ?`,
        [now, limit],
      );
      for (const r of rows) {
        this.#host.storage.run(`DELETE FROM _premier_inbox WHERE idempotency_key = ?`, [r.idempotency_key]);
        pruned++;
      }
    });
    return pruned;
  }
}
