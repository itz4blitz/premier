// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0026: Real-Time Per-Tenant Metered Cost Attribution (`premier.metering`), exact BigInt nanodollar
// unit-economics formula (zero float drift), eviction-safe two-tier telemetry vs durable billing split
// (inline workflow counters, one metadata write per positive AI settlement), fail-closed jurisdictional
// export, and pluggable MeteringSink adapters (Stripe Billing Meters, Lago/Orb, OTLP Metrics, Cell Budget).
// Pure Web APIs only (runs identically on Cloudflare Workers / workerd and Node 24+).

import type { DoStorageAdapter } from "./schema.ts";
import { normalizeJurisdiction, type Jurisdiction } from "./spillover.ts";
import { sanitizeMetricAttributes, type OtelMeterLike } from "./otel.ts";

export const PRICING_TABLE_VERSION = "2026-12-01.v1";
export const DEFAULT_RETENTION_DAYS = 31n; // 31d PITR floor (ADR-0025 / ADR-0026)
export const DEFAULT_DO_MEMORY_MB = 128n;

export interface TenantUsageCounters {
  readonly rowsWritten: bigint;
  readonly rowsRead: bigint;
  readonly activeDurationMs: bigint;
  readonly doMemoryMb?: bigint;
  readonly spilledPuts: bigint;
  readonly spilledBytes: bigint;
  readonly retentionDays?: bigint;
  readonly containerVcpuMs: bigint;
  readonly dwUniqueBundles: bigint;
  readonly aiSettledUsdNanos: bigint;
}

export interface TenantCogsBreakdown {
  readonly rowsWrittenNanos: bigint;
  readonly rowsReadNanos: bigint;
  readonly activeDurationNanos: bigint;
  readonly spilloverNanos: bigint;
  readonly containerNanos: bigint;
  readonly dwBundleNanos: bigint;
  readonly aiSettledUsdNanos: bigint;
  readonly totalCogsUsdNanos: bigint;
}

export interface TenantUsageDelta {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly cellId: string;
  readonly jurisdiction: Jurisdiction;
  readonly pricingTableVer: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly turns: number;
  readonly steps: number;
  readonly bytes: number;
  readonly counters: TenantUsageCounters;
  readonly cogs: TenantCogsBreakdown;
}

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
}

export interface MeteringSink {
  readonly name: string;
  emit(delta: TenantUsageDelta): Promise<void> | void;
}

function assertNonNegBigInt(v: bigint, label: string): bigint {
  if (typeof v !== "bigint" || v < 0n) {
    throw Object.assign(new Error(`PREMIER_E_METERING_INVALID: ${label} must be a non-negative bigint`), {
      code: "PREMIER_E_METERING_INVALID",
    });
  }
  return v;
}

/** Exact integer ceiling division for non-negative bigints (`ceil(a / b)`). Zero float drift! */
export function ceilDiv(a: bigint, b: bigint): bigint {
  assertNonNegBigInt(a, "numerator");
  if (typeof b !== "bigint" || b <= 0n) {
    throw Object.assign(new Error("PREMIER_E_METERING_INVALID: denominator must be a positive bigint"), {
      code: "PREMIER_E_METERING_INVALID",
    });
  }
  return a === 0n ? 0n : (a + b - 1n) / b;
}

/**
 * Exact integer nanodollar unit-economics formula (`1 USD = 10^9 usd_nanos`, ADR-0026 §2.2):
 * - `rowsWritten * 1_000n` ($1.00 / 1M)
 * - `rowsRead * 1n` ($0.001 / 1M)
 * - `ceilDiv(activeDurationMs * doMemoryMb * 12_500n, 1_024_000n)` ($12.50 / 1M GB-s)
 * - `spilledPuts * 4_500n + ceilDiv(spilledBytes * 15_000_000n * retentionDays, 1_073_741_824n * 30n)` (R2 PUT + storage)
 * - `containerVcpuMs * 20n` ($0.000020 / vCPU-s)
 * - `dwUniqueBundles * 660n`
 * - `+ aiSettledUsdNanos`
 */
export function computeTenantCogsNanos(input: TenantUsageCounters): TenantCogsBreakdown {
  const rowsWritten = assertNonNegBigInt(input.rowsWritten, "rowsWritten");
  const rowsRead = assertNonNegBigInt(input.rowsRead, "rowsRead");
  const activeDurationMs = assertNonNegBigInt(input.activeDurationMs, "activeDurationMs");
  const doMemoryMb = assertNonNegBigInt(input.doMemoryMb ?? DEFAULT_DO_MEMORY_MB, "doMemoryMb");
  const spilledPuts = assertNonNegBigInt(input.spilledPuts, "spilledPuts");
  const spilledBytes = assertNonNegBigInt(input.spilledBytes, "spilledBytes");
  const retentionDays = assertNonNegBigInt(input.retentionDays ?? DEFAULT_RETENTION_DAYS, "retentionDays");
  const containerVcpuMs = assertNonNegBigInt(input.containerVcpuMs, "containerVcpuMs");
  const dwUniqueBundles = assertNonNegBigInt(input.dwUniqueBundles, "dwUniqueBundles");
  const aiSettledUsdNanos = assertNonNegBigInt(input.aiSettledUsdNanos, "aiSettledUsdNanos");

  const rowsWrittenNanos = rowsWritten * 1_000n;
  const rowsReadNanos = rowsRead * 1n;
  const activeDurationNanos = ceilDiv(activeDurationMs * doMemoryMb * 12_500n, 1_024_000n);
  const spilloverNanos =
    spilledPuts * 4_500n +
    ceilDiv(spilledBytes * 15_000_000n * retentionDays, 1_073_741_824n * 30n);
  const containerNanos = containerVcpuMs * 20n;
  const dwBundleNanos = dwUniqueBundles * 660n;
  const totalCogsUsdNanos =
    rowsWrittenNanos +
    rowsReadNanos +
    activeDurationNanos +
    spilloverNanos +
    containerNanos +
    dwBundleNanos +
    aiSettledUsdNanos;

  return {
    rowsWrittenNanos,
    rowsReadNanos,
    activeDurationNanos,
    spilloverNanos,
    containerNanos,
    dwBundleNanos,
    aiSettledUsdNanos,
    totalCogsUsdNanos,
  };
}

/** Exact integer gross margin in basis points (`10_000 bps = 100.00%`). Returns `0` when `revenueUsdNanos <= 0n`. */
export function computeGrossMarginBps(revenueUsdNanos: bigint, totalCogsUsdNanos: bigint): number {
  if (totalCogsUsdNanos < 0n) {
    throw Object.assign(new Error("PREMIER_E_METERING_INVALID: totalCogsUsdNanos must be non-negative"), {
      code: "PREMIER_E_METERING_INVALID",
    });
  }
  if (revenueUsdNanos <= 0n) return 0;
  const margin = ((revenueUsdNanos - totalCogsUsdNanos) * 10_000n) / revenueUsdNanos;
  return Number(margin);
}

/** Resolve jurisdiction-pinned metering export endpoint (fail-closed for `eu` and `fedramp`, ADR-0026 §3). */
export function resolveJurisdictionalMeteringEndpoint(
  jurisdiction: Jurisdiction,
  endpoints: Partial<Record<Jurisdiction, string>>,
): string {
  const jur = normalizeJurisdiction(jurisdiction);
  const url = Object.hasOwn(endpoints, jur) ? endpoints[jur] : undefined;
  if (!url || typeof url !== "string" || url.trim().length === 0) {
    throw Object.assign(
      new Error(`PREMIER_E_METERING_JURISDICTION: No metering export endpoint configured for jurisdiction "${jur}"`),
      { code: "PREMIER_E_METERING_JURISDICTION" },
    );
  }
  return url.trim();
}

// --- Two-Tier Telemetry & Durable Billing Engine (`_premier_meta('billing_acc')` + `_premier_outbox`) ---

interface PersistedBillingAcc {
  binding?: { tenantId: string; cellId: string; jurisdiction: Jurisdiction };
  seq: number;
  windowStartMs: number;
  turns: number;
  steps: number;
  bytes: number;
  rowsWritten: string;
  rowsRead: string;
  activeDurationMs: string;
  spilledPuts: string;
  spilledBytes: string;
  containerVcpuMs: string;
  dwUniqueBundles: string;
  aiSettledUsdNanos: string;
}

function emptyAcc(nowMs: number, seq = 0): PersistedBillingAcc {
  return {
    seq,
    windowStartMs: nowMs,
    turns: 0,
    steps: 0,
    bytes: 0,
    rowsWritten: "0",
    rowsRead: "0",
    activeDurationMs: "0",
    spilledPuts: "0",
    spilledBytes: "0",
    containerVcpuMs: "0",
    dwUniqueBundles: "0",
    aiSettledUsdNanos: "0",
  };
}

export interface TenantMeteringEngineOptions {
  readonly storage: DoStorageAdapter;
  readonly tenantId: string;
  readonly cellId: string;
  readonly jurisdiction?: Jurisdiction;
  readonly doMemoryMb?: bigint;
  readonly retentionDays?: bigint;
  readonly pricingTableVer?: string;
  /** Flush non-execution RAM accumulator to `_premier_meta('billing_acc')` every K turns (default 50 = <=0.02 rowsWritten/turn). */
  readonly flushEveryTurns?: number;
  /** Optional Cloudflare Workers Analytics Engine dataset for +0 rowsWritten real-time telemetry. */
  readonly analyticsEngine?: AnalyticsEngineDatasetLike;
  /** Optional jurisdictional endpoint map (fail-closed if configured and cell jurisdiction missing). */
  readonly jurisdictionEndpoints?: Partial<Record<Jurisdiction, string>>;
  readonly now?: () => number;
}

function meteringKey(tenantId: string, cellId: string, seq: number): string {
  if (!/[:%]/.test(tenantId) && !/[:%]/.test(cellId)) return `meter:${tenantId}:${cellId}:${seq}`;
  // A legacy outbox row can already contain a literal "%3A" or "%25" in either ID.
  const escapeId = (id: string) => id.replaceAll("%", "%25").replaceAll(":", "%3A");
  return `meter-v2:${escapeId(tenantId)}:${escapeId(cellId)}:${seq}`;
}

export class TenantMeteringEngine {
  readonly #storage: DoStorageAdapter;
  readonly #tenantId: string;
  readonly #cellId: string;
  readonly #jurisdiction: Jurisdiction;
  readonly #doMemoryMb: bigint;
  readonly #retentionDays: bigint;
  readonly #pricingTableVer: string;
  readonly #flushEveryTurns: number;
  readonly #analyticsEngine?: AnalyticsEngineDatasetLike;
  readonly #jurisdictionEndpoints?: Partial<Record<Jurisdiction, string>>;
  readonly #now: () => number;

  // Non-execution CRUD in-RAM buffer (flushed every K=50 turns, 60s alarm, or pre-hibernation).
  #memTurns = 0;
  #memRowsWritten = 0n;
  #memRowsRead = 0n;
  #memActiveMs = 0n;
  #memBytes = 0;
  #memSpilledPuts = 0n;
  #memSpilledBytes = 0n;
  #memContainerVcpuMs = 0n;
  #memDwUniqueBundles = 0n;
  #firstMemWriteMs: number | null = null;

  constructor(opts: TenantMeteringEngineOptions) {
    this.#storage = opts.storage;
    this.#tenantId = opts.tenantId;
    this.#cellId = opts.cellId;
    this.#jurisdiction = normalizeJurisdiction(opts.jurisdiction);
    this.#doMemoryMb = opts.doMemoryMb ?? DEFAULT_DO_MEMORY_MB;
    this.#retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.#pricingTableVer = opts.pricingTableVer ?? PRICING_TABLE_VERSION;
    this.#flushEveryTurns = Math.max(1, Math.floor(opts.flushEveryTurns ?? 50));
    this.#analyticsEngine = opts.analyticsEngine;
    this.#jurisdictionEndpoints = opts.jurisdictionEndpoints;
    this.#now = opts.now ?? (() => Date.now());
  }

  /** Every settlement must use the same transaction, tenant and export boundary as the owning cell. */
  assertBinding(storage: DoStorageAdapter, tenantId: string, cellId: string, jurisdiction: Jurisdiction): void {
    if (storage !== this.#storage || tenantId !== this.#tenantId || cellId !== this.#cellId || jurisdiction !== this.#jurisdiction) {
      throw Object.assign(new Error("Metering engine does not belong to this storage, tenant, cell or jurisdiction"), {
        code: "PREMIER_E_METERING_BINDING",
      });
    }
    if (jurisdiction !== "global") resolveJurisdictionalMeteringEndpoint(jurisdiction, this.#jurisdictionEndpoints ?? {});
  }

  /**
   * Called only inside the transaction that transitions one ledger entry from RESERVED to SETTLED.
   * The accumulator survives terminal commits, retention pruning and continueAsNew ledger compaction.
   * Older ledger entries cannot be backfilled safely because their previous exports have no per-entry marker.
   */
  recordAiSettlementInTx(amount: bigint): void {
    if (assertNonNegBigInt(amount, "aiSettledUsdNanos") === 0n) return;
    const acc = this.#readAcc(this.#now());
    acc.aiSettledUsdNanos = (BigInt(acc.aiSettledUsdNanos) + amount).toString();
    this.#writeAcc(acc);
  }

  /**
   * Tier-1 Real-Time Telemetry (`+0 rowsWritten`, eviction-safe): writes immediately to Workers Analytics Engine
   * without touching `_premier_outbox` or SQLite!
   */
  emitRealtimeTelemetry(sample: {
    op: string;
    outcome: "ok" | "error";
    activeDurationMs: number;
    rowsWritten: number;
    rowsRead: number;
    spilledBytes?: number;
  }): void {
    if (!this.#analyticsEngine) return;
    this.#analyticsEngine.writeDataPoint({
      blobs: [this.#jurisdiction, sample.op, sample.outcome],
      doubles: [sample.activeDurationMs, sample.rowsWritten, sample.rowsRead, sample.spilledBytes ?? 0],
      indexes: [this.#tenantId],
    });
  }

  /**
   * Record a non-execution turn (stateless RPC / WS / user-table CRUD) in volatile RAM,
   * checkpointing to `_premier_meta('billing_acc')` every `K = 50` turns (`<= 0.02 rowsWritten/turn`).
   */
  recordNonExecTurn(sample: {
    rowsWritten?: bigint;
    rowsRead?: bigint;
    activeDurationMs?: bigint;
    bytes?: number;
    spilledPuts?: bigint;
    spilledBytes?: bigint;
    containerVcpuMs?: bigint;
    dwUniqueBundles?: bigint;
    durableImmediately?: boolean;
  }): boolean {
    const checkBig = (v: bigint | undefined, name: string): bigint => {
      if (v === undefined) return 0n;
      if (typeof v !== "bigint" || v < 0n) {
        throw Object.assign(new Error(`PREMIER_E_METERING_INVALID: ${name} must be a non-negative bigint`), {
          code: "PREMIER_E_METERING_INVALID",
        });
      }
      return v;
    };
    const rw = checkBig(sample.rowsWritten, "rowsWritten");
    const rr = checkBig(sample.rowsRead, "rowsRead");
    const am = checkBig(sample.activeDurationMs, "activeDurationMs");
    const sp = checkBig(sample.spilledPuts, "spilledPuts");
    const sb = checkBig(sample.spilledBytes, "spilledBytes");
    const cv = checkBig(sample.containerVcpuMs, "containerVcpuMs");
    const dw = checkBig(sample.dwUniqueBundles, "dwUniqueBundles");
    if (sample.bytes !== undefined && (typeof sample.bytes !== "number" || !Number.isFinite(sample.bytes) || sample.bytes < 0)) {
      throw Object.assign(new Error("PREMIER_E_METERING_INVALID: bytes must be a non-negative finite number"), {
        code: "PREMIER_E_METERING_INVALID",
      });
    }

    if (this.#firstMemWriteMs === null) this.#firstMemWriteMs = this.#now();
    this.#memTurns++;
    this.#memRowsWritten += rw;
    this.#memRowsRead += rr;
    this.#memActiveMs += am;
    this.#memBytes += Math.floor(sample.bytes ?? 0);
    this.#memSpilledPuts += sp;
    this.#memSpilledBytes += sb;
    this.#memContainerVcpuMs += cv;
    this.#memDwUniqueBundles += dw;

    if (sample.durableImmediately === true || this.#memTurns >= this.#flushEveryTurns) {
      this.checkpointNonExecToMeta();
      return true;
    }
    return false;
  }

  #readAcc(nowMs: number): PersistedBillingAcc {
    const row = this.#storage.get(`SELECT value FROM _premier_meta WHERE key = 'billing_acc'`);
    if (!row) return emptyAcc(nowMs, 0);
    // Resetting a damaged sequence would reuse the idempotency key of an earlier invoice.
    const parsed = JSON.parse(String(row.value)) as PersistedBillingAcc;
    if (!Number.isSafeInteger(parsed?.seq) || parsed.seq < 0 || parsed.seq >= Number.MAX_SAFE_INTEGER) {
      throw Object.assign(new Error("Invalid metering sequence"), { code: "PREMIER_E_METERING_INVALID" });
    }
    if (parsed.binding) this.assertBinding(this.#storage, parsed.binding.tenantId, parsed.binding.cellId, parsed.binding.jurisdiction);
    return { ...emptyAcc(nowMs, parsed.seq), ...parsed };
  }

  #writeAcc(acc: PersistedBillingAcc): void {
    acc.binding = { tenantId: this.#tenantId, cellId: this.#cellId, jurisdiction: this.#jurisdiction };
    this.#storage.run(
      `INSERT INTO _premier_meta (key, value) VALUES ('billing_acc', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [JSON.stringify(acc)],
    );
  }

  /** Checkpoint buffered non-execution counters into the single `_premier_meta('billing_acc')` row. */
  checkpointNonExecToMeta(): void {
    if (
      this.#memTurns === 0 &&
      this.#memRowsWritten === 0n &&
      this.#memRowsRead === 0n &&
      this.#memActiveMs === 0n &&
      this.#memBytes === 0 &&
      this.#memSpilledPuts === 0n &&
      this.#memSpilledBytes === 0n &&
      this.#memContainerVcpuMs === 0n &&
      this.#memDwUniqueBundles === 0n
    ) {
      return;
    }
    const nowMs = this.#now();
    this.#storage.transactionSync(() => {
      const acc = this.#readAcc(nowMs);
      acc.turns += this.#memTurns;
      acc.bytes += this.#memBytes;
      acc.rowsWritten = (BigInt(acc.rowsWritten) + this.#memRowsWritten).toString();
      acc.rowsRead = (BigInt(acc.rowsRead) + this.#memRowsRead).toString();
      acc.activeDurationMs = (BigInt(acc.activeDurationMs) + this.#memActiveMs).toString();
      acc.spilledPuts = (BigInt(acc.spilledPuts) + this.#memSpilledPuts).toString();
      acc.spilledBytes = (BigInt(acc.spilledBytes) + this.#memSpilledBytes).toString();
      acc.containerVcpuMs = (BigInt(acc.containerVcpuMs) + this.#memContainerVcpuMs).toString();
      acc.dwUniqueBundles = (BigInt(acc.dwUniqueBundles) + this.#memDwUniqueBundles).toString();
      this.#writeAcc(acc);
    });
    this.#memTurns = 0;
    this.#memRowsWritten = 0n;
    this.#memRowsRead = 0n;
    this.#memActiveMs = 0n;
    this.#memBytes = 0;
    this.#memSpilledPuts = 0n;
    this.#memSpilledBytes = 0n;
    this.#memContainerVcpuMs = 0n;
    this.#memDwUniqueBundles = 0n;
    this.#firstMemWriteMs = null;
  }

  /** Return true if volatile RAM, persisted `_premier_meta('billing_acc')`, or `_premier_executions` has un-flushed usage counters. */
  hasPendingUsage(): boolean {
    if (
      this.#memTurns > 0 ||
      this.#memRowsWritten > 0n ||
      this.#memRowsRead > 0n ||
      this.#memActiveMs > 0n ||
      this.#memBytes > 0 ||
      this.#memSpilledPuts > 0n ||
      this.#memSpilledBytes > 0n ||
      this.#memContainerVcpuMs > 0n ||
      this.#memDwUniqueBundles > 0n
    ) {
      return true;
    }
    const metaRow = this.#storage.get(`SELECT value FROM _premier_meta WHERE key = 'billing_acc'`);
    if (metaRow) {
      const acc = this.#readAcc(this.#now());
      if (
        acc.turns > 0 ||
        acc.steps > 0 ||
        acc.bytes > 0 ||
        BigInt(acc.rowsWritten) > 0n ||
        BigInt(acc.rowsRead) > 0n ||
        BigInt(acc.activeDurationMs) > 0n ||
        BigInt(acc.spilledPuts) > 0n ||
        BigInt(acc.spilledBytes) > 0n ||
        BigInt(acc.containerVcpuMs) > 0n ||
        BigInt(acc.dwUniqueBundles) > 0n ||
        BigInt(acc.aiSettledUsdNanos) > 0n
      ) {
        return true;
      }
    }
    const execPending = this.#storage.get(
      `SELECT 1 AS found FROM _premier_executions WHERE bill_turns_delta > 0 OR bill_steps_delta > 0 OR bill_bytes_delta > 0 LIMIT 1`,
    );
    return Boolean(execPending);
  }

  /** Return the timestamp (ms) when the 60s periodic Tier-2 billing rollup is due, or `null` if idle. */
  nextFlushDueMs(intervalMs = 60_000): number | null {
    if (!this.hasPendingUsage()) return null;
    const step = Math.max(1_000, Math.floor(intervalMs));
    let earliest: number | null = this.#firstMemWriteMs;
    const metaRow = this.#storage.get(`SELECT value FROM _premier_meta WHERE key = 'billing_acc'`);
    if (metaRow) {
      const acc = this.#readAcc(this.#now());
      if (
        acc.turns > 0 ||
        acc.steps > 0 ||
        acc.bytes > 0 ||
        BigInt(acc.rowsWritten) > 0n ||
        BigInt(acc.rowsRead) > 0n ||
        BigInt(acc.activeDurationMs) > 0n ||
        BigInt(acc.spilledPuts) > 0n ||
        BigInt(acc.spilledBytes) > 0n ||
        BigInt(acc.containerVcpuMs) > 0n ||
        BigInt(acc.dwUniqueBundles) > 0n ||
        BigInt(acc.aiSettledUsdNanos) > 0n
      ) {
        earliest = earliest === null ? acc.windowStartMs : Math.min(earliest, acc.windowStartMs);
      }
    }
    const execRow = this.#storage.get(
      `SELECT MIN(updated_at_ms) AS t FROM _premier_executions WHERE bill_turns_delta > 0 OR bill_steps_delta > 0 OR bill_bytes_delta > 0`,
    );
    if (execRow?.t != null) {
      const ts = Number(execRow.t);
      earliest = earliest === null ? ts : Math.min(earliest, ts);
    }
    return (earliest ?? this.#now()) + step;
  }

  /**
   * Roll up unindexed `_premier_executions.(bill_turns_delta, bill_steps_delta, bill_bytes_delta)` +
   * `_premier_meta('billing_acc')` + settled `_premier_ai_ledger` delta into a durable `TenantUsageDelta`
   * and atomically enqueue it onto `_premier_outbox` (`topic = "premier.metering.usage"`).
   */
  flushToOutbox(opts: { executionId?: string; enqueueOutbox?: (topic: string, payload: unknown, idempotencyKey: string) => void } = {}): TenantUsageDelta | null {
    if (this.#jurisdiction !== "global") {
      // Fail closed unconditionally for EU / FedRAMP unless a regional metering endpoint is explicitly pinned!
      resolveJurisdictionalMeteringEndpoint(this.#jurisdiction, this.#jurisdictionEndpoints ?? {});
    }

    this.checkpointNonExecToMeta();
    const nowMs = this.#now();
    let delta: TenantUsageDelta | null = null;

    this.#storage.transactionSync(() => {
      const execRows = opts.executionId
        ? this.#storage.all(
            `SELECT execution_id, bill_turns_delta, bill_steps_delta, bill_bytes_delta
             FROM _premier_executions
             WHERE execution_id = ? AND (bill_turns_delta > 0 OR bill_steps_delta > 0 OR bill_bytes_delta > 0)`,
            [opts.executionId],
          )
        : this.#storage.all(
            `SELECT execution_id, bill_turns_delta, bill_steps_delta, bill_bytes_delta
             FROM _premier_executions
             WHERE bill_turns_delta > 0 OR bill_steps_delta > 0 OR bill_bytes_delta > 0`,
          );

      let execTurns = 0;
      let execSteps = 0;
      let execBytes = 0;
      for (const r of execRows) {
        execTurns += Number(r.bill_turns_delta ?? 0);
        execSteps += Number(r.bill_steps_delta ?? 0);
        execBytes += Number(r.bill_bytes_delta ?? 0);
        this.#storage.run(
          `UPDATE _premier_executions SET bill_turns_delta = 0, bill_steps_delta = 0, bill_bytes_delta = 0 WHERE execution_id = ?`,
          [String(r.execution_id)],
        );
      }

      const acc = this.#readAcc(nowMs);
      const totalTurns = acc.turns + execTurns;
      const totalSteps = acc.steps + execSteps;
      const totalBytes = acc.bytes + execBytes;
      // Step counts cannot determine SQL reads/writes. Only include explicitly measured counters.
      const rowsWritten = BigInt(acc.rowsWritten);
      const rowsRead = BigInt(acc.rowsRead);
      const activeDurationMs = BigInt(acc.activeDurationMs);
      const spilledPuts = BigInt(acc.spilledPuts);
      const spilledBytes = BigInt(acc.spilledBytes) + BigInt(execBytes);
      const containerVcpuMs = BigInt(acc.containerVcpuMs);
      const dwUniqueBundles = BigInt(acc.dwUniqueBundles);
      const aiSettledUsdNanos = BigInt(acc.aiSettledUsdNanos);

      if (
        totalTurns === 0 &&
        totalSteps === 0 &&
        totalBytes === 0 &&
        rowsWritten === 0n &&
        rowsRead === 0n &&
        activeDurationMs === 0n &&
        spilledPuts === 0n &&
        spilledBytes === 0n &&
        containerVcpuMs === 0n &&
        dwUniqueBundles === 0n &&
        aiSettledUsdNanos === 0n
      ) {
        return;
      }

      const nextSeq = acc.seq + 1;
      const counters: TenantUsageCounters = {
        rowsWritten,
        rowsRead,
        activeDurationMs,
        doMemoryMb: this.#doMemoryMb,
        spilledPuts,
        spilledBytes,
        retentionDays: this.#retentionDays,
        containerVcpuMs,
        dwUniqueBundles,
        aiSettledUsdNanos,
      };
      const cogs = computeTenantCogsNanos(counters);
      const idempotencyKey = meteringKey(this.#tenantId, this.#cellId, nextSeq);

      delta = {
        idempotencyKey,
        tenantId: this.#tenantId,
        cellId: this.#cellId,
        jurisdiction: this.#jurisdiction,
        pricingTableVer: this.#pricingTableVer,
        windowStartMs: acc.windowStartMs,
        windowEndMs: nowMs,
        turns: totalTurns,
        steps: totalSteps,
        bytes: totalBytes,
        counters,
        cogs,
      };

      // Reset accumulator while monotonically advancing seq!
      this.#writeAcc(emptyAcc(nowMs, nextSeq));

      if (opts.enqueueOutbox) {
        opts.enqueueOutbox("premier.metering.usage", serializeUsageDelta(delta), idempotencyKey);
      }
    });

    return delta;
  }
}

export function serializeUsageDelta(delta: TenantUsageDelta): Record<string, unknown> {
  return {
    idempotencyKey: delta.idempotencyKey,
    tenantId: delta.tenantId,
    cellId: delta.cellId,
    jurisdiction: delta.jurisdiction,
    pricingTableVer: delta.pricingTableVer,
    windowStartMs: delta.windowStartMs,
    windowEndMs: delta.windowEndMs,
    turns: delta.turns,
    steps: delta.steps,
    bytes: delta.bytes,
    counters: {
      rowsWritten: delta.counters.rowsWritten.toString(),
      rowsRead: delta.counters.rowsRead.toString(),
      activeDurationMs: delta.counters.activeDurationMs.toString(),
      spilledPuts: delta.counters.spilledPuts.toString(),
      spilledBytes: delta.counters.spilledBytes.toString(),
      containerVcpuMs: delta.counters.containerVcpuMs.toString(),
      dwUniqueBundles: delta.counters.dwUniqueBundles.toString(),
      aiSettledUsdNanos: delta.counters.aiSettledUsdNanos.toString(),
    },
    cogsUsdNanos: delta.cogs.totalCogsUsdNanos.toString(),
  };
}

// --- Pluggable MeteringSink Adapters (ADR-0026 §2.2) ---

/** First-party Stripe Billing Meters sink (`identifier = delta.idempotencyKey`, jurisdictional fail-closed for `eu`/`fedramp`). */
export function createStripeMetersSink(opts: {
  apiKey: string;
  eventName: string;
  stripeCustomerId: (tenantId: string) => string;
  baseUrl?: string;
  jurisdictionEndpoints?: Partial<Record<Jurisdiction, string>>;
  fetchImpl?: typeof fetch;
}): MeteringSink {
  const defaultBaseUrl = (opts.baseUrl ?? "https://api.stripe.com").replace(/\/+$/, "");
  const fetchFn = opts.fetchImpl ?? fetch;
  return {
    name: "stripe-meters",
    async emit(delta: TenantUsageDelta): Promise<void> {
      const jur = normalizeJurisdiction(delta.jurisdiction);
      const baseUrl =
        jur === "global"
          ? (opts.jurisdictionEndpoints?.global ?? defaultBaseUrl).replace(/\/+$/, "")
          : resolveJurisdictionalMeteringEndpoint(jur, opts.jurisdictionEndpoints ?? {}).replace(/\/+$/, "");
      const form = new URLSearchParams();
      form.set("event_name", opts.eventName);
      form.set("identifier", delta.idempotencyKey);
      form.set("timestamp", String(Math.floor(delta.windowEndMs / 1000)));
      form.set("payload[stripe_customer_id]", opts.stripeCustomerId(delta.tenantId));
      form.set("payload[value]", delta.cogs.totalCogsUsdNanos.toString());
      const res = await fetchFn(`${baseUrl}/v1/billing/meter_events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.apiKey}`,
          "content-type": "application/x-www-form-urlencoded",
          "idempotency-key": delta.idempotencyKey,
        },
        body: form.toString(),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`PREMIER_E_METERING_SINK: Stripe meters returned HTTP ${res.status}`), {
          code: "PREMIER_E_METERING_SINK",
        });
      }
    },
  };
}

/** Lago / Orb `/v1/ingest` compatible sink (`transaction_id = delta.idempotencyKey`, jurisdictional fail-closed for `eu`/`fedramp`). */
export function createLagoSink(opts: {
  apiKey: string;
  baseUrl?: string;
  jurisdictionEndpoints?: Partial<Record<Jurisdiction, string>>;
  code: string;
  fetchImpl?: typeof fetch;
}): MeteringSink {
  const defaultBaseUrl = opts.baseUrl?.replace(/\/+$/, "");
  const fetchFn = opts.fetchImpl ?? fetch;
  return {
    name: "lago",
    async emit(delta: TenantUsageDelta): Promise<void> {
      const jur = normalizeJurisdiction(delta.jurisdiction);
      const baseUrl =
        jur === "global"
          ? (opts.jurisdictionEndpoints?.global ?? defaultBaseUrl ?? "").replace(/\/+$/, "")
          : resolveJurisdictionalMeteringEndpoint(jur, opts.jurisdictionEndpoints ?? {}).replace(/\/+$/, "");
      if (!baseUrl) {
        throw Object.assign(new Error("PREMIER_E_METERING_JURISDICTION: No Lago endpoint configured"), {
          code: "PREMIER_E_METERING_JURISDICTION",
        });
      }
      const res = await fetchFn(`${baseUrl}/api/v1/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          event: {
            transaction_id: delta.idempotencyKey,
            external_customer_id: delta.tenantId,
            code: opts.code,
            timestamp: Math.floor(delta.windowEndMs / 1000),
            properties: {
              pricing_table_ver: delta.pricingTableVer,
              jurisdiction: delta.jurisdiction,
              total_cogs_usd_nanos: delta.cogs.totalCogsUsdNanos.toString(),
              turns: delta.turns,
              steps: delta.steps,
            },
          },
        }),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`PREMIER_E_METERING_SINK: Lago sink returned HTTP ${res.status}`), {
          code: "PREMIER_E_METERING_SINK",
        });
      }
    },
  };
}

/** OTLP Metrics sink — STRICTLY enforces closed low-cardinality label allowlist (NEVER emits `tenantId`!). */
export function createOtlpMetricsSink(opts: { meter: OtelMeterLike; runtime?: string; cellType?: string }): MeteringSink {
  const cogsCounter = opts.meter.createCounter("premier.metering.cogs_usd_nanos", {
    description: "Aggregated nanodollar COGS across tenants (strictly low-cardinality labels)",
    unit: "usd_nanos",
  });
  const turnsCounter = opts.meter.createCounter("premier.metering.turns", {
    description: "Aggregated metered turns",
    unit: "1",
  });
  return {
    name: "otlp-metrics",
    emit(delta: TenantUsageDelta): void {
      // Closed allowlist strips tenantId / cellId / high-cardinality attributes unconditionally!
      const safeAttrs = sanitizeMetricAttributes({
        "premier.runtime": opts.runtime ?? "cloudflare",
        "premier.cell.type": opts.cellType ?? "cell",
        "premier.jurisdiction": delta.jurisdiction,
        "premier.op.outcome": "ok",
        "premier.tenant.id": delta.tenantId, // MUST be stripped by sanitizeMetricAttributes!
        "premier.cell.id": delta.cellId, // MUST be stripped by sanitizeMetricAttributes!
      });
      cogsCounter.add(Number(delta.cogs.totalCogsUsdNanos), safeAttrs);
      turnsCounter.add(delta.turns, safeAttrs);
    },
  };
}

/** In-app real-time gross margin & tenant budget circuit-breaker sink (`CellSink`, ADR-0026 §2.2). */
export function createCellBudgetSink(opts: {
  maxTenantCogsNanos?: bigint;
  tenantRevenueUsdNanos?: (tenantId: string) => bigint;
  onBudgetExceeded?: (info: { tenantId: string; totalCogsUsdNanos: bigint; limitNanos: bigint; grossMarginBps: number }) => void;
}): MeteringSink & {
  getTenantTotals(tenantId: string): { totalCogsUsdNanos: bigint; grossMarginBps: number; tripped: boolean };
} {
  const totals = new Map<string, bigint>();
  const seenKeys = new Set<string>();
  const trippedTenants = new Set<string>();

  return {
    name: "cell-budget",
    emit(delta: TenantUsageDelta): void {
      if (seenKeys.has(delta.idempotencyKey)) return; // Idempotent!
      seenKeys.add(delta.idempotencyKey);
      const next = (totals.get(delta.tenantId) ?? 0n) + delta.cogs.totalCogsUsdNanos;
      totals.set(delta.tenantId, next);
      const rev = opts.tenantRevenueUsdNanos ? opts.tenantRevenueUsdNanos(delta.tenantId) : 0n;
      const grossMarginBps = computeGrossMarginBps(rev, next);
      if (opts.maxTenantCogsNanos !== undefined && next > opts.maxTenantCogsNanos) {
        trippedTenants.add(delta.tenantId);
        opts.onBudgetExceeded?.({
          tenantId: delta.tenantId,
          totalCogsUsdNanos: next,
          limitNanos: opts.maxTenantCogsNanos,
          grossMarginBps,
        });
      }
    },
    getTenantTotals(tenantId: string) {
      const totalCogsUsdNanos = totals.get(tenantId) ?? 0n;
      const rev = opts.tenantRevenueUsdNanos ? opts.tenantRevenueUsdNanos(tenantId) : 0n;
      return {
        totalCogsUsdNanos,
        grossMarginBps: computeGrossMarginBps(rev, totalCogsUsdNanos),
        tripped: trippedTenants.has(tenantId),
      };
    },
  };
}
