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
import { approvalDemo, sleepDemo } from "./generated/demo.compiled.ts";
import { renderDemoHtml } from "./ui.ts";

export interface DemoEnv {
  DEMO_CELL: DurableObjectNamespace;
  DEMO_PAYMENT_KEY?: string;
}

const WORKFLOWS = new Map<string, CompiledWorkflow>([
  [approvalDemo.name, approvalDemo],
  [sleepDemo.name, sleepDemo],
]);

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
    this.#runtime.register(approvalDemo);
    this.#runtime.register(sleepDemo);
    this.#runtime.syncAlarm();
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
        const body = (await request.json()) as {
          kind?: string;
          amountCents?: number;
          sessionId?: string;
          orderId?: string;
          merchant?: string;
          label?: string;
        };
        const kind = body.kind;
        if (kind !== "approval" && kind !== "sleep") {
          return jsonResponse({ error: 'kind must be "approval" or "sleep"' }, 400);
        }
        const sessionId = sanitizeSessionId(body.sessionId) ?? "default";
        const suffix = crypto.randomUUID().slice(0, 8);
        const executionId = kind === "approval" ? `appr_${suffix}` : `sleep_${suffix}`;

        const t0 = performance.now();
        if (kind === "approval") {
          const rawAmount = Number(body.amountCents ?? 49000);
          const amountCents = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount) : 49000;
          const orderId = body.orderId?.trim() || `ord_${suffix}`;
          this.#runtime.startExecution(executionId, approvalDemo, {
            orderId,
            amountCents,
            merchant: body.merchant?.trim() || "Premier Cloud",
          });
        } else {
          this.#runtime.startExecution(executionId, sleepDemo, {
            label: body.label?.trim() || "3s Cloudflare DO Alarm",
          });
        }
        await this.#runtime.driveTurn(executionId);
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

    if (url.pathname === "/api/inspect" && request.method === "GET") {
      const sessionId = sanitizeSessionId(url.searchParams.get("sessionId"));
      if (!sessionId) {
        return jsonResponse({ error: "Missing or invalid sessionId query parameter" }, 400);
      }
      const stub = env.DEMO_CELL.get(env.DEMO_CELL.idFromName(`demo:${sessionId}`));
      return stub.fetch(request);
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
