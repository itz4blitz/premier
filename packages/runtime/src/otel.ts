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
  startSpan(name: string, options?: { attributes?: OtelAttributes; startTime?: number }): OtelSpanLike;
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

/**
 * An `onLifecycleEvent` (run the runtime with `lifecycleEvents: "all"`) that reports each event as an OpenTelemetry
 * span (start/end pairs become one span; the others a zero-length one), counters, a step-duration histogram, and a log entry.
 */
export function createOtelLifecycleObserver(opts: {
  tracer?: OtelTracerLike;
  meter?: OtelMeterLike;
  logger?: (entry: Record<string, unknown>) => void;
}): (event: PremierLifecycleEvent) => void {
  const { tracer, meter, logger } = opts;
  const counters = new Map<string, { add(v: number, a?: OtelAttributes): void }>();
  const stepMs = meter?.createHistogram("premier.step.duration_ms", { description: "Run time of one ctx.step attempt", unit: "ms" });
  const open = new Map<string, OtelSpanLike>();
  return (e) => {
    const attrs: OtelAttributes = { "premier.execution_id": e.executionId, "premier.event": e.type };
    const put = (k: string, v: unknown): void => void (v !== undefined && v !== null && (attrs[k] = v as string | number));
    put("premier.workflow", e.workflow);
    put("premier.step.label", e.label);
    put("premier.fiber_id", e.fiberId);
    put("premier.generation", e.generation);
    put("premier.attempt", e.attempt);
    put("premier.traceparent", e.traceparent);
    put("premier.status", e.status);
    put("premier.error.code", e.code ?? e.error?.code);
    put("premier.reason", e.reason);
    const name = COUNTERS[e.type];
    if (meter && name) {
      let c = counters.get(name);
      if (!c) counters.set(name, (c = meter.createCounter(name)));
      c.add(1, attrs);
    }
    if (e.type === "step_end" && e.durationMs !== undefined) stepMs?.record(e.durationMs, attrs);
    if (tracer) {
      const kind = STARTS[e.type] ?? ENDS[e.type];
      // Branches of one ctx.all/map can run steps with the same label at once: the fiber tells their spans apart.
      const key = `${e.executionId}\0${e.fiberId ?? "root"}\0${kind}\0${e.label ?? ""}`;
      if (STARTS[e.type]) open.set(key, tracer.startSpan(`premier.${kind}`, { attributes: attrs, startTime: e.timestampMs }));
      else {
        const span = (kind && open.get(key)) || tracer.startSpan(`premier.${kind ?? e.type}`, { attributes: attrs, startTime: e.timestampMs });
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
      }
    }
    logger?.({ ts: e.timestampMs, level: ERROR_EVENTS.has(e.type) || e.status === "error" ? "error" : "info", msg: `premier.${e.type}`, ...attrs, ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}), ...(e.error ? { error: e.error } : {}) });
  };
}
