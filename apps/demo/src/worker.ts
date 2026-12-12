// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare Worker + SQLite Durable Object (`DemoCell`) entrypoint for demo.premier.dev.

import { DurableObject, type DurableObjectNamespace, type DurableObjectState } from "cloudflare:workers";
import { decode as cdeDecode } from "@premierdev/cde";
import { SecretRef } from "@premierdev/core";
import {
  PremierCellRuntime,
  createWorkerdStorageAdapter,
  type CompiledWorkflow,
  type ExecutionSnapshot,
} from "@premierdev/runtime";
import * as previousWorkflows from "./generated/demo.20466bb.compiled.ts";
import * as releasedWorkflows from "./generated/demo.20ccad5.compiled.ts";
import { approvalDemo, batchDemo, fanoutDemo, retryDemo, sleepDemo } from "./generated/demo.compiled.ts";
import { renderDemoHtml } from "./ui.ts";

export interface DemoEnv {
  DEMO_CELL: DurableObjectNamespace;
  DEMO_PAYMENT_KEY?: string;
}

const WORKFLOWS = new Map<string, CompiledWorkflow>(
  [approvalDemo, sleepDemo, retryDemo, fanoutDemo, batchDemo].map((wf) => [wf.name, wf]),
);

/** `/api/start` kind → execution-id prefix, workflow, and input built from the (untrusted) request body. */
const KINDS: Record<string, { prefix: string; wf: CompiledWorkflow; input: (b: Record<string, unknown>, suffix: string) => unknown }> = {
  approval: {
    prefix: "appr",
    wf: approvalDemo,
    input: (b, suffix) => {
      const raw = Number(b.amountCents ?? 49000);
      return {
        orderId: str(b.orderId) || `ord_${suffix}`,
        amountCents: Number.isFinite(raw) && raw > 0 ? Math.min(Math.round(raw), 100_000_000) : 49000,
        merchant: str(b.merchant) || "Premier Cloud",
      };
    },
  },
  sleep: { prefix: "sleep", wf: sleepDemo, input: (b) => ({ label: str(b.label) || "3s Cloudflare DO Alarm" }) },
  retry: { prefix: "retry", wf: retryDemo, input: (b) => ({ failTimes: clampInt(b.failTimes, 0, 3, 2) }) },
  fanout: { prefix: "fan", wf: fanoutDemo, input: (b) => ({ weightKg: clampInt(b.weightKg, 1, 500, 12) }) },
  batch: { prefix: "batch", wf: batchDemo, input: (b) => ({ count: clampInt(b.count, 1, 8, 5) }) },
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim().slice(0, 64) : "";
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

const SESSION_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function roundMs(ms: number): number {
  return Math.round(Math.max(0, ms) * 100) / 100;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function toBytes(value: unknown): Uint8Array | null {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return new Uint8Array(value);
  return null;
}

function toHexPreview(bytes: Uint8Array, maxBytes = 64): string {
  const slice = bytes.subarray(0, maxBytes);
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, "0")).join(" ");
  return bytes.byteLength > maxBytes ? `${hex} … (+${bytes.byteLength - maxBytes} B)` : hex;
}

function sanitizeJson(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof SecretRef) return { $secretRef: value.keyName };
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return { $bytes: value.byteLength, hex: toHexPreview(value, 16) };
  if (value instanceof ArrayBuffer) {
    const b = new Uint8Array(value);
    return { $bytes: b.byteLength, hex: toHexPreview(b, 16) };
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJson(v);
    }
    return out;
  }
  return value;
}

function decodeCdeBlob(blob: unknown): { bytes: number; decoded: unknown } {
  const bytes = toBytes(blob);
  if (!bytes) return { bytes: 0, decoded: null };
  try {
    return { bytes: bytes.byteLength, decoded: sanitizeJson(cdeDecode(bytes, "STORAGE_LOCAL")) };
  } catch {
    return { bytes: bytes.byteLength, decoded: { $rawHex: toHexPreview(bytes, 32) } };
  }
}

function serializeSqliteRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.endsWith("_cde")) {
      const { bytes, decoded } = decodeCdeBlob(value);
      out[`${key}_bytes`] = bytes;
      if (decoded !== null) {
        out[key.replace(/_cde$/, "")] = decoded;
      }
      continue;
    }
    out[key] = sanitizeJson(value);
  }
  return out;
}

function sanitizeSessionId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SESSION_RE.test(trimmed) ? trimmed : null;
}

export class DemoCell extends DurableObject<DemoEnv> {
  readonly #runtime: PremierCellRuntime;
  readonly #createdAtMs: number;
  /** Changes every time the isolate is rebuilt, so the UI can prove a resume came from SQLite, not memory. */
  readonly #isolateId = crypto.randomUUID().slice(0, 6);
  #requests = 0;
  #lastAlarmResumeMs: number | null = null;
  #lastAlarmAtMs: number | null = null;
  #lastAlarmDriven = 0;

  constructor(ctx: DurableObjectState, env: DemoEnv) {
    super(ctx, env);
    this.#createdAtMs = Date.now();
    const storage = createWorkerdStorageAdapter(ctx.storage);
    this.#runtime = new PremierCellRuntime({
      storage,
      clock: { now: () => Date.now() },
      secrets: {
        DEMO_PAYMENT_KEY: env.DEMO_PAYMENT_KEY || "sk_demo_premier_live_edge_01",
      },
    });
    // Keep the exact pre-upgrade plans for parked runs. Register current plans last for new starts.
    for (const wf of Object.values(previousWorkflows)) this.#runtime.registerVersion(wf);
    for (const wf of Object.values(releasedWorkflows)) this.#runtime.registerVersion(wf);
    for (const wf of WORKFLOWS.values()) this.#runtime.registerVersion(wf);
    this.#runtime.syncAlarm();
    // syncAlarm only queues the platform's setAlarm; a dropped write would leave a sleeping execution with no alarm.
    void ctx.blockConcurrencyWhile(() => this.#runtime.flushAlarms()).catch((err) => console.error("DemoCell alarm flush failed", err));
  }

  override async alarm(): Promise<void> {
    const t0 = performance.now();
    const driven = await this.#runtime.alarm();
    this.#lastAlarmResumeMs = roundMs(performance.now() - t0);
    this.#lastAlarmAtMs = Date.now();
    this.#lastAlarmDriven = driven;
  }

  #inspect(executionId: string, warm: boolean, requestNumber: number): {
    snapshot: ExecutionSnapshot | null;
    inspect: Record<string, unknown>;
  } {
    const t0 = performance.now();
    const sql = this.ctx.storage.sql;

    const execRows = sql
      .exec(`SELECT * FROM _premier_executions WHERE execution_id = ?`, executionId)
      .toArray();
    const fiberRows = sql
      .exec(`SELECT * FROM _premier_fibers WHERE execution_id = ? ORDER BY fiber_id ASC`, executionId)
      .toArray();
    const stepRows = sql
      .exec(`SELECT * FROM _premier_steps WHERE execution_id = ? ORDER BY rowid ASC`, executionId)
      .toArray();
    const compRows = sql
      .exec(`SELECT * FROM _premier_compensations WHERE execution_id = ? ORDER BY comp_seq DESC`, executionId)
      .toArray();
    const timerRows = sql
      .exec(`SELECT * FROM _premier_timers WHERE execution_id = ? ORDER BY due_at_ms ASC`, executionId)
      .toArray();

    const rootFiber = fiberRows.find((r) => String(r.fiber_id) === "root") ?? fiberRows[0];
    const rawFrameBytes = toBytes(rootFiber?.slots_cde);
    let decodedSlots: Record<string, unknown> = {};
    if (rawFrameBytes && rawFrameBytes.byteLength > 0) {
      const decoded = sanitizeJson(cdeDecode(rawFrameBytes, "STORAGE_LOCAL"));
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
        decodedSlots = decoded as Record<string, unknown>;
      }
    }

    const inspectMs = roundMs(performance.now() - t0);
    const snapshot = this.#runtime.getExecutionState(executionId);
    const wf = snapshot ? WORKFLOWS.get(snapshot.durableName) : undefined;

    return {
      snapshot,
      inspect: {
        inspectMs,
        isolate: {
          id: this.#isolateId,
          coldStart: !warm,
          warm,
          requests: requestNumber,
          ageMs: Math.max(0, Date.now() - this.#createdAtMs),
        },
        alarmMetrics: {
          lastAlarmResumeMs: this.#lastAlarmResumeMs,
          lastAlarmAtMs: this.#lastAlarmAtMs,
          lastAlarmDriven: this.#lastAlarmDriven,
        },
        workflowMeta: wf?.meta ?? null,
        frame: {
          $pc: Number(rootFiber?.pc ?? 0),
          $loop: Number(rootFiber?.loop_iter ?? 0),
          $rng: Number(rootFiber?.rng_seq ?? 0),
          $resSlot: rootFiber?.res_slot != null ? String(rootFiber.res_slot) : null,
          status: rootFiber?.status != null ? String(rootFiber.status) : null,
          waitKind: rootFiber?.wait_kind != null ? String(rootFiber.wait_kind) : null,
          waitLabel: rootFiber?.wait_label != null ? String(rootFiber.wait_label) : null,
          waitEvent: rootFiber?.wait_event != null ? String(rootFiber.wait_event) : null,
          wakeAtMs: rootFiber?.wake_at_ms != null ? Number(rootFiber.wake_at_ms) : null,
          liveSlotKeys: Object.keys(decodedSlots),
          slots: decodedSlots,
          frameCdeBytes: rawFrameBytes?.byteLength ?? 0,
          frameCdeHex: rawFrameBytes ? toHexPreview(rawFrameBytes, 64) : "",
        },
        tables: {
          executions: execRows.map(serializeSqliteRow),
          fibers: fiberRows.map(serializeSqliteRow),
          steps: stepRows.map(serializeSqliteRow),
          compensations: compRows.map(serializeSqliteRow),
          timers: timerRows.map(serializeSqliteRow),
        },
      },
    };
  }

  #latestExecutionId(): string | null {
    const rows = this.ctx.storage.sql
      .exec(`SELECT execution_id FROM _premier_executions ORDER BY created_at_ms DESC LIMIT 1`)
      .toArray();
    return rows.length > 0 ? String(rows[0].execution_id) : null;
  }

  override async fetch(request: Request): Promise<Response> {
    this.#requests++;
    const warm = this.#requests > 1;
    const reqNum = this.#requests;
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/start" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        const kind = typeof body.kind === "string" && Object.hasOwn(KINDS, body.kind) ? KINDS[body.kind] : undefined;
        if (!kind) {
          return jsonResponse({ error: `kind must be one of ${Object.keys(KINDS).join(", ")}` }, 400);
        }
        const sessionId = sanitizeSessionId(body.sessionId) ?? "default";
        const suffix = crypto.randomUUID().slice(0, 8);
        const executionId = `${kind.prefix}_${suffix}`;

        const t0 = performance.now();
        this.#runtime.startExecution(executionId, kind.wf, kind.input(body, suffix));
        await this.#runtime.driveTurn(executionId);
        await this.#runtime.flushAlarms();
        const turnMs = roundMs(performance.now() - t0);

        const { snapshot, inspect } = this.#inspect(executionId, warm, reqNum);
        return jsonResponse({ sessionId, executionId, turnMs, snapshot, inspect });
      }

      if (url.pathname === "/api/event" && request.method === "POST") {
        const body = (await request.json()) as {
          sessionId?: string;
          executionId?: string;
          approved?: boolean;
          approver?: string;
          note?: string;
        };
        const executionId = typeof body.executionId === "string" ? body.executionId.trim() : "";
        if (!executionId) return jsonResponse({ error: "executionId is required" }, 400);
        if (!this.#runtime.getExecutionState(executionId)) {
          return jsonResponse({ error: `Execution "${executionId}" not found` }, 404);
        }

        const t0 = performance.now();
        this.#runtime.deliverEvent(executionId, "manager-approval", {
          approved: Boolean(body.approved),
          approver: body.approver?.trim() || "demo-reviewer",
          note: body.note?.trim() || undefined,
        });
        await this.#runtime.driveTurn(executionId);
        await this.#runtime.flushAlarms();
        const resumeMs = roundMs(performance.now() - t0);

        const { snapshot, inspect } = this.#inspect(executionId, warm, reqNum);
        return jsonResponse({
          sessionId: sanitizeSessionId(body.sessionId) ?? "default",
          executionId,
          resumeMs,
          snapshot,
          inspect,
        });
      }

      if (url.pathname === "/api/cancel" && request.method === "POST") {
        const body = (await request.json()) as {
          sessionId?: string;
          executionId?: string;
        };
        const executionId = typeof body.executionId === "string" ? body.executionId.trim() : "";
        if (!executionId) return jsonResponse({ error: "executionId is required" }, 400);
        if (!this.#runtime.getExecutionState(executionId)) {
          return jsonResponse({ error: `Execution "${executionId}" not found` }, 404);
        }

        const t0 = performance.now();
        this.#runtime.requestCancel(executionId);
        await this.#runtime.driveTurn(executionId);
        await this.#runtime.flushAlarms();
        const resumeMs = roundMs(performance.now() - t0);

        const { snapshot, inspect } = this.#inspect(executionId, warm, reqNum);
        return jsonResponse({
          sessionId: sanitizeSessionId(body.sessionId) ?? "default",
          executionId,
          resumeMs,
          snapshot,
          inspect,
        });
      }

      if (url.pathname === "/api/executions" && request.method === "GET") {
        const rows = this.ctx.storage.sql
          .exec(
            `SELECT execution_id, durable_name, status, wake_count, created_at_ms, updated_at_ms
             FROM _premier_executions ORDER BY created_at_ms DESC LIMIT 25`,
          )
          .toArray();
        return jsonResponse({
          sessionId: sanitizeSessionId(url.searchParams.get("sessionId")) ?? "default",
          isolateId: this.#isolateId,
          executions: rows.map((r) => {
            const snap = this.#runtime.getExecutionState(String(r.execution_id));
            return {
              executionId: String(r.execution_id),
              workflow: String(r.durable_name),
              status: String(r.status),
              waitKind: snap?.waitKind ?? null,
              wakeCount: Number(r.wake_count),
              createdAtMs: Number(r.created_at_ms),
              updatedAtMs: Number(r.updated_at_ms),
            };
          }),
        });
      }

      if (url.pathname === "/api/crash" && request.method === "POST") {
        // Throws: workerd discards this isolate's memory; the next request rebuilds DemoCell from SQLite alone.
        this.ctx.abort(`demo crash of isolate ${this.#isolateId}`);
      }

      if (url.pathname === "/api/inspect" && request.method === "GET") {
        const sessionId = sanitizeSessionId(url.searchParams.get("sessionId")) ?? "default";
        const requestedId = url.searchParams.get("executionId")?.trim() || "";
        const executionId = requestedId || this.#latestExecutionId();
        if (!executionId) {
          return jsonResponse({ error: "No executions in this session yet" }, 404);
        }
        const { snapshot, inspect } = this.#inspect(executionId, warm, reqNum);
        if (!snapshot) {
          return jsonResponse({ error: `Execution "${executionId}" not found` }, 404);
        }
        return jsonResponse({ sessionId, executionId, snapshot, inspect });
      }

      return jsonResponse({ error: "Not Found" }, 404);
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }
}

export default {
  async fetch(request: Request, env: DemoEnv): Promise<Response> {
    const url = new URL(request.url);

    if ((url.pathname === "/" || url.pathname === "/index.html") && request.method === "GET") {
      return new Response(renderDemoHtml(), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "premier-demo" });
    }

    if ((url.pathname === "/api/inspect" || url.pathname === "/api/executions") && request.method === "GET") {
      const sessionId = sanitizeSessionId(url.searchParams.get("sessionId"));
      if (!sessionId) {
        return jsonResponse({ error: "Missing or invalid sessionId query parameter" }, 400);
      }
      const stub = env.DEMO_CELL.get(env.DEMO_CELL.idFromName(`demo:${sessionId}`));
      return stub.fetch(request);
    }

    if (url.pathname === "/api/crash" && request.method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }
      const sessionId = sanitizeSessionId(body.sessionId);
      if (!sessionId) return jsonResponse({ error: "Missing or invalid sessionId" }, 400);
      const stub = env.DEMO_CELL.get(env.DEMO_CELL.idFromName(`demo:${sessionId}`));
      const t0 = performance.now();
      try {
        await stub.fetch(new Request(request.url, { method: "POST", body: "{}" }));
      } catch {
        // Expected: ctx.abort() rejects the in-flight call.
      }
      return jsonResponse({ sessionId, crashed: true, abortMs: roundMs(performance.now() - t0) });
    }

    if (
      (url.pathname === "/api/start" || url.pathname === "/api/event" || url.pathname === "/api/cancel") &&
      request.method === "POST"
    ) {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }

      const existingSession = sanitizeSessionId(body.sessionId);
      const sessionId =
        existingSession ?? (url.pathname === "/api/start" ? `s_${crypto.randomUUID().slice(0, 8)}` : null);
      if (!sessionId) {
        return jsonResponse({ error: "Missing or invalid sessionId" }, 400);
      }

      const stub = env.DEMO_CELL.get(env.DEMO_CELL.idFromName(`demo:${sessionId}`));
      return stub.fetch(
        new Request(request.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, sessionId }),
        }),
      );
    }

    return jsonResponse({ error: "Not Found" }, 404);
  },
};
