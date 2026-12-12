// SPDX-License-Identifier: MIT OR Apache-2.0
// OpenTelemetry for Premier with no SDK dependency: W3C Trace Context, and an observer that turns runtime lifecycle
// events into spans, metrics and JSON log entries. The interfaces are the structural subset of `@opentelemetry/api`'s
// Tracer and Meter the observer calls, so a real tracer and meter fit them as they are.

import type { PremierLifecycleEvent } from "./index.ts";

export type OtelAttributes = Record<string, string | number | boolean>;

export interface OtelSpanLike {
  setAttribute(key: string, value: string | number | boolean): unknown;
  /** `code`: 0 unset, 1 ok, 2 error (as `SpanStatusCode`). */
  setStatus(status: { code: number; message?: string }): unknown;
  recordException(exception: { name?: string; message: string; code?: string | number }): unknown;
  end(endTime?: number): unknown;
}
export interface OtelTracerLike {
  startSpan(
    name: string,
    options?: { attributes?: OtelAttributes; startTime?: number; parentContext?: TraceContext },
    context?: unknown,
  ): OtelSpanLike;
}
export interface OtelMeterLike {
  createCounter(name: string, options?: { description?: string; unit?: string }): { add(value: number, attributes?: OtelAttributes): void };
  createHistogram(name: string, options?: { description?: string; unit?: string }): { record(value: number, attributes?: OtelAttributes): void };
}

export interface TraceContext {
  version: string;
  traceId: string;
  spanId: string;
  flags: string;
  tracestate?: string;
}

// A future version may append fields, each after a "-" and made of visible ASCII; a bare trailing "-" is not one.
const TP = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-[\x21-\x7e]+)?$/;
const hex = (n: number): string => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

/** A W3C `traceparent` header, or null when it is malformed (all-zero ids and version ff are invalid by the spec). */
export function parseTraceparent(header: string | null | undefined, tracestate?: string | null): TraceContext | null {
  const m = typeof header === "string" ? TP.exec(header.trim()) : null;
  if (!m || m[1] === "ff" || /^0+$/.test(m[2]) || /^0+$/.test(m[3]) || (m[1] === "00" && m[5])) return null;
  return { version: m[1], traceId: m[2], spanId: m[3], flags: m[4], ...(tracestate ? { tracestate } : {}) };
}

export function formatTraceparent(ctx: Pick<TraceContext, "traceId" | "spanId"> & { flags?: string }): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.flags ?? "01"}`;
}

/** Formats W3C `traceparent` and optional `tracestate` headers for outbound propagation. */
export function formatTraceHeaders(ctx: Pick<TraceContext, "traceId" | "spanId" | "tracestate"> & { flags?: string }): {
  traceparent: string;
  tracestate?: string;
} {
  return { traceparent: formatTraceparent(ctx), ...(ctx.tracestate ? { tracestate: ctx.tracestate } : {}) };
}

/** A child of `parent` (same trace, new span id), or a new sampled trace. */
export function createTraceContext(parent?: TraceContext | null): TraceContext {
  return { version: "00", traceId: parent?.traceId ?? hex(16), spanId: hex(8), flags: parent?.flags ?? "01", ...(parent?.tracestate ? { tracestate: parent.tracestate } : {}) };
}

const STARTS: Record<string, string> = { turn_start: "turn", step_start: "step", compensate_start: "compensate" };
// A retry ends the failed attempt's span; the next attempt opens its own.
const ENDS: Record<string, string> = { turn_end: "turn", step_end: "step", step_retry: "step", compensate_end: "compensate" };
const ERROR_EVENTS = new Set(["dead_letter", "execution_failed", "blocked"]);
const COUNTERS: Record<string, string> = {
  turn_start: "premier.turns.total",
  step_start: "premier.steps.total",
  step_retry: "premier.retries.total",
  compensate_start: "premier.compensations.total",
  dead_letter: "premier.dead_letters.total",
};

const TERMINAL_OR_TURN_END = new Set(["turn_end", "execution_completed", "execution_failed", "execution_cancelled"]);

export type OtelLifecycleObserver = ((event: PremierLifecycleEvent) => void) & {
  /** End and remove open spans (all of them, or only those belonging to `executionId`). */
  closeOpenSpans(executionId?: string, endTime?: number): void;
  /** End and remove every open span currently tracked by this observer. */
  flush(endTime?: number): void;
};

/**
 * An `onLifecycleEvent` (run the runtime with `lifecycleEvents: "all"`) that reports each event as an OpenTelemetry
 * span (start/end pairs become one span; the others a zero-length one), low-cardinality counters, a step-duration histogram, and a log entry.
 */
export function createOtelLifecycleObserver(opts: {
  tracer?: OtelTracerLike;
  meter?: OtelMeterLike;
  logger?: (entry: Record<string, unknown>) => void;
  /** Converts W3C `traceparent`/`tracestate` into a tracer-specific parent Context passed as the 3rd arg to `startSpan`. */
  extractContext?: (traceparent: string, tracestate?: string) => unknown;
}): OtelLifecycleObserver {
  const { tracer, meter, logger, extractContext } = opts;
  const counters = new Map<string, { add(v: number, a?: OtelAttributes): void }>();
  const stepMs = meter?.createHistogram("premier.step.duration_ms", { description: "Run time of one ctx.step attempt", unit: "ms" });
  const open = new Map<string, OtelSpanLike>();

  const closeOpenSpans = (executionId?: string, endTime?: number): void => {
    const prefix = executionId !== undefined ? `${executionId}\0` : null;
    for (const [k, span] of open) {
      if (prefix !== null && !k.startsWith(prefix)) continue;
      open.delete(k);
      try {
        span.setStatus({ code: 2, message: "orphaned_span" });
      } finally {
        span.end(endTime);
      }
    }
  };

  const startSpanWithParent = (name: string, attrs: OtelAttributes, e: PremierLifecycleEvent): OtelSpanLike => {
    const parentContext = e.traceparent ? parseTraceparent(e.traceparent, e.tracestate) : null;
    const spanOpts = { attributes: attrs, startTime: e.timestampMs, ...(parentContext ? { parentContext } : {}) };
    if (extractContext && e.traceparent) return tracer!.startSpan(name, spanOpts, extractContext(e.traceparent, e.tracestate));
    return tracer!.startSpan(name, spanOpts);
  };

  const observe = ((e: PremierLifecycleEvent) => {
    const attrs: OtelAttributes = { "premier.execution_id": e.executionId, "premier.event": e.type };
    const put = (k: string, v: unknown): void => void (v !== undefined && v !== null && (attrs[k] = v as string | number));
    put("premier.workflow", e.workflow);
    put("premier.step.label", e.label);
    put("premier.fiber_id", e.fiberId);
    put("premier.generation", e.generation);
    put("premier.attempt", e.attempt);
    put("premier.traceparent", e.traceparent);
    put("premier.tracestate", e.tracestate);
    put("premier.status", e.status);
    put("premier.error.code", e.code ?? e.error?.code);
    put("premier.reason", e.reason);
    const name = COUNTERS[e.type];
    if (meter && (name || (e.type === "step_end" && e.durationMs !== undefined))) {
      // Strictly enforce closed low-cardinality ALLOWED_METRIC_LABELS allowlist (ADR-0026 §2.1)!
      const outcome =
        e.status === "error" || e.status === "FAILED" || ERROR_EVENTS.has(e.type) || !!e.error ? "error" : "ok";
      const metricAttrs = sanitizeMetricAttributes({
        ...attrs,
        "premier.op.outcome": outcome,
        ...(e.code ?? e.error?.code ? { "premier.error_code": e.code ?? e.error?.code } : {}),
      });
      if (name) {
        let c = counters.get(name);
        if (!c) counters.set(name, (c = meter.createCounter(name)));
        c.add(1, metricAttrs);
      }
      if (e.type === "step_end" && e.durationMs !== undefined) stepMs?.record(e.durationMs, metricAttrs);
    }
    if (tracer) {
      const kind = STARTS[e.type] ?? ENDS[e.type];
      // Branches of one ctx.all/map can run steps with the same label at once: the fiber tells their spans apart.
      const key = `${e.executionId}\0${e.fiberId ?? "root"}\0${kind}\0${e.label ?? ""}`;
      if (STARTS[e.type]) {
        const prev = open.get(key);
        if (prev) {
          open.delete(key);
          prev.setStatus({ code: 2, message: "orphaned_span" });
          prev.end(e.timestampMs);
        }
        open.set(key, startSpanWithParent(`premier.${kind}`, attrs, e));
      } else {
        const span = (kind && open.get(key)) || startSpanWithParent(`premier.${kind ?? e.type}`, attrs, e);
        if (kind) open.delete(key);
        try {
          for (const [k, v] of Object.entries(attrs)) span.setAttribute(k, v);
          if (e.durationMs !== undefined) span.setAttribute("premier.duration_ms", e.durationMs);
          const failed = e.status === "error" || e.status === "FAILED" || !!e.error;
          if (e.error) span.recordException(e.error);
          span.setStatus(failed ? { code: 2, message: e.error?.message ?? e.code } : { code: 1 });
        } finally {
          span.end(e.timestampMs);
        }
        if (TERMINAL_OR_TURN_END.has(e.type)) closeOpenSpans(e.executionId, e.timestampMs);
      }
    }
    logger?.({ ts: e.timestampMs, level: ERROR_EVENTS.has(e.type) || e.status === "error" ? "error" : "info", msg: `premier.${e.type}`, ...attrs, ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}), ...(e.error ? { error: e.error } : {}) });
  }) as OtelLifecycleObserver;

  observe.closeOpenSpans = closeOpenSpans;
  observe.flush = (endTime?: number) => closeOpenSpans(undefined, endTime);
  return observe;
}

// --- ADR-0026 §2.1 Normative OpenTelemetry Semantic Conventions (`premier.*`) ---

export const CANONICAL_SPAN_NAMES = /* @__PURE__ */ Object.freeze({
  RPC_INVOKE: "premier.rpc.invoke",
  TURN_EXEC: "premier.turn.exec",
  STEP_RUN: "premier.step.run",
  SAGA_COMPENSATE: "premier.saga.compensate",
  AI_GENERATE: "premier.ai.generate",
  CONTAINER_EXEC: "premier.container.exec",
  ALARM_PUMP: "premier.alarm.pump",
} as const);

export type CanonicalSpanName = (typeof CANONICAL_SPAN_NAMES)[keyof typeof CANONICAL_SPAN_NAMES];

/** Closed low-cardinality metric label allowlist (ADR-0026 §2.1). High-cardinality attributes are NEVER emitted on metrics! */
export const ALLOWED_METRIC_LABELS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "premier.runtime",
  "premier.cell.type",
  "premier.jurisdiction",
  "premier.op.outcome",
  "premier.error_code",
  "premier.plan_tier",
  "premier.sampling.reason",
  "premier.ai.provider",
  "premier.ai.model",
]);

export type AllowedMetricLabelKey =
  | "premier.runtime"
  | "premier.cell.type"
  | "premier.jurisdiction"
  | "premier.op.outcome"
  | "premier.error_code"
  | "premier.plan_tier"
  | "premier.sampling.reason"
  | "premier.ai.provider"
  | "premier.ai.model";

export type MetricAttributes = Partial<Record<AllowedMetricLabelKey, string | number | boolean>>;

const TELEMETRY_SECRET_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|Basic\s+[A-Za-z0-9+/=]{6,}|-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\b(?:sk_live_|sk_test_|pk_live_|ghp_|gho_|xoxb-|xoxp-|AKIA|evt_cap_|pmr1_|whsec_)[A-Za-z0-9._~+/=-]{6,}\b|(?:https?:\/\/)[^@\s/]+@|(?:[?&](?:token|api_?key|secret|sig|signature|X-Amz-Signature|access_token)=)[^&#\s]+)/gi;

function redactTelemetryText(raw: string): string {
  return raw.replace(TELEMETRY_SECRET_RE, (m) => {
    const eq = m.indexOf("=");
    if ((m.startsWith("?") || m.startsWith("&")) && eq > 0) return `${m.slice(0, eq + 1)}[REDACTED:SECRET]`;
    if (/^https?:\/\//i.test(m)) return `${m.slice(0, m.indexOf("://") + 3)}[REDACTED:SECRET]@`;
    return "[REDACTED:SECRET]";
  });
}

/** Filter attributes strictly to the closed low-cardinality `ALLOWED_METRIC_LABELS` allowlist and redact secret patterns. */
export function sanitizeMetricAttributes(attrs: Record<string, unknown>): OtelAttributes {
  const out: OtelAttributes = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (!ALLOWED_METRIC_LABELS.has(k)) continue;
    if (typeof v === "string") {
      out[k] = redactTelemetryText(v);
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === "boolean") {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Sanitize URLs for telemetry strictly to `origin + pathname` (strips userinfo, query strings, and fragments so
 * `?token=` and `X-Amz-Signature=` NEVER leak into spans or logs, ADR-0026 §2.1).
 * Opaque origins (`mailto:`, `data:`, etc.) are redacted so PII never leaks; secret-looking path segments are redacted.
 */
export function sanitizeUrlForTelemetry(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.origin === "null" || (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ws:" && u.protocol !== "wss:")) {
      return "[REDACTED_OPAQUE_URL]";
    }
    const cleanPath = redactTelemetryText(u.pathname);
    return `${u.origin}${cleanPath}`;
  } catch {
    return "[INVALID_URL]";
  }
}

export interface DualSpanLink {
  readonly relationship: "follows_from" | "workflow_root";
  readonly context: TraceContext;
}

/** Build the two mandatory hibernation span links (`follows_from` -> `last`, `workflow_root` -> `root`, ADR-0026 §2.1). */
export function buildDualSpanLinks(root: TraceContext | null | undefined, last: TraceContext | null | undefined): DualSpanLink[] {
  const links: DualSpanLink[] = [];
  if (last) links.push({ relationship: "follows_from", context: last });
  if (root) links.push({ relationship: "workflow_root", context: root });
  return links;
}

/** Deterministic 32-bit FNV-1a hash used for head-sampling (`fnv1a32(trace_ctx.root.traceId)`, ADR-0026 §2.1). */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export interface TurnSamplingDecision {
  readonly export: boolean;
  readonly reason: "head_sampled" | "error" | "dlq" | "circuit_breaker" | "alarm_lag" | "rows_written" | "dropped";
}

/**
 * Evaluate deterministic `head_sampling_rate` (default `0.05`) PLUS 100% tail-aware promotion
 * on `ERROR`, `DLQ`, circuit-breaker trip, `alarmLagMs > 5_000`, or `turnRowsWritten > 50` (ADR-0026 §2.1).
 */
export function shouldExportTurnTrace(opts: {
  rootTraceId: string;
  headSamplingRate?: number;
  hadError?: boolean;
  hadDlq?: boolean;
  circuitBreakerTripped?: boolean;
  alarmLagMs?: number;
  turnRowsWritten?: number;
}): TurnSamplingDecision {
  if (opts.hadError) return { export: true, reason: "error" };
  if (opts.hadDlq) return { export: true, reason: "dlq" };
  if (opts.circuitBreakerTripped) return { export: true, reason: "circuit_breaker" };
  if (typeof opts.alarmLagMs === "number" && Number.isFinite(opts.alarmLagMs) && opts.alarmLagMs > 5_000) {
    return { export: true, reason: "alarm_lag" };
  }
  if (typeof opts.turnRowsWritten === "number" && Number.isFinite(opts.turnRowsWritten) && opts.turnRowsWritten > 50) {
    return { export: true, reason: "rows_written" };
  }
  const rate =
    typeof opts.headSamplingRate === "number" && Number.isFinite(opts.headSamplingRate)
      ? Math.max(0, Math.min(1, opts.headSamplingRate))
      : 0.05;
  if (rate <= 0) return { export: false, reason: "dropped" };
  if (rate >= 1) return { export: true, reason: "head_sampled" };
  const threshold = Math.floor(rate * 0x1_0000_0000);
  const bucket = fnv1a32(opts.rootTraceId);
  return bucket < threshold ? { export: true, reason: "head_sampled" } : { export: false, reason: "dropped" };
}

/** Resolve jurisdiction-pinned OTLP endpoint (fail-closed for `eu` and `fedramp`, ADR-0026 §3). */
export function resolveJurisdictionalOtelEndpoint(
  jurisdiction: string,
  endpoints: Partial<Record<"global" | "eu" | "fedramp", string>>,
): string {
  const raw = typeof jurisdiction === "string" ? jurisdiction.trim().toLowerCase() : "";
  const jur = raw === "eu" || raw === "fedramp" || raw === "global" ? raw : null;
  if (!jur) {
    throw Object.assign(
      new Error(`PREMIER_E_OTEL_JURISDICTION: Unsupported jurisdiction "${String(jurisdiction)}"`),
      { code: "PREMIER_E_OTEL_JURISDICTION" },
    );
  }
  const url = Object.hasOwn(endpoints, jur) ? endpoints[jur] : undefined;
  if (!url || typeof url !== "string" || url.trim().length === 0) {
    throw Object.assign(
      new Error(`PREMIER_E_OTEL_JURISDICTION: No OTLP export endpoint configured for jurisdiction "${jur}"`),
      { code: "PREMIER_E_OTEL_JURISDICTION" },
    );
  }
  return url.trim();
}

export interface BufferedTurnSpan {
  readonly name: CanonicalSpanName;
  readonly attributes: OtelAttributes;
  readonly links: readonly DualSpanLink[];
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly statusCode: 0 | 1 | 2;
  readonly errorMessage?: string;
}

/**
 * In-RAM per-turn tail-sampling OTel exporter (`+0 rowsWritten`, `tracePayloads: false` default, ADR-0026 §2.1).
 * Buffers spans in volatile RAM (bounded by `maxSpans`, default 256) for the turn and exports them ONLY when
 * `shouldExportTurnTrace` promotes or head-samples.
 */
export class TailSamplingTurnBuffer {
  readonly #headSamplingRate: number;
  readonly #tracePayloads: boolean;
  readonly #maxSpans: number;
  readonly #onExport: (spans: readonly BufferedTurnSpan[], decision: TurnSamplingDecision) => void;
  readonly #spans: BufferedTurnSpan[] = [];
  #droppedSpans = 0;

  constructor(opts: {
    headSamplingRate?: number;
    tracePayloads?: boolean;
    maxSpans?: number;
    onExport: (spans: readonly BufferedTurnSpan[], decision: TurnSamplingDecision) => void;
  }) {
    this.#headSamplingRate = opts.headSamplingRate ?? 0.05;
    this.#tracePayloads = opts.tracePayloads === true;
    const rawMax = opts.maxSpans;
    this.#maxSpans =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(1, Math.min(4_096, Math.floor(rawMax)))
        : 256;
    this.#onExport = opts.onExport;
  }

  get tracePayloads(): boolean {
    return this.#tracePayloads;
  }

  get droppedSpans(): number {
    return this.#droppedSpans;
  }

  addSpan(span: BufferedTurnSpan): void {
    if (this.#spans.length >= this.#maxSpans) {
      this.#droppedSpans++;
      return;
    }
    const cleanAttrs: OtelAttributes = {};
    for (const [k, v] of Object.entries(span.attributes)) {
      const kl = k.toLowerCase();
      if (!this.#tracePayloads && (kl.includes("payload") || kl.includes("sql.params") || kl.includes("body"))) continue;
      if (typeof v === "string") {
        cleanAttrs[k] = kl.includes("url") || kl.includes("uri") ? sanitizeUrlForTelemetry(v) : redactTelemetryText(v);
      } else {
        cleanAttrs[k] = v;
      }
    }
    this.#spans.push({
      ...span,
      attributes: cleanAttrs,
      ...(span.errorMessage !== undefined ? { errorMessage: redactTelemetryText(span.errorMessage) } : {}),
    });
  }

  finishTurn(opts: {
    rootTraceId: string;
    hadError?: boolean;
    hadDlq?: boolean;
    circuitBreakerTripped?: boolean;
    alarmLagMs?: number;
    turnRowsWritten?: number;
  }): TurnSamplingDecision {
    const decision = shouldExportTurnTrace({
      ...opts,
      headSamplingRate: this.#headSamplingRate,
    });
    const batch = this.#spans.splice(0, this.#spans.length);
    if (decision.export && batch.length > 0) {
      this.#onExport(batch, decision);
    }
    return decision;
  }
}
