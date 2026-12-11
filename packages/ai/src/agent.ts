// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/ai/agent - Durable HITL tool approval bridge & consecutive tool-error circuit breaker (ADR-0020 §3).
// Pure Web APIs, zero eval/new Function, CDE-storable loop state for compiled premier.durable agents.

import type { StandardSchemaV1 } from "@premierdev/core";

export const DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS = 5;

export class ConsecutiveToolErrorsError extends Error {
  readonly code = "PREMIER_E_MAX_CONSECUTIVE_TOOL_ERRORS" as const;
  readonly consecutiveErrors: number;
  readonly maxErrors: number;
  constructor(consecutiveErrors: number, maxErrors: number, lastError?: string) {
    super(
      `PREMIER_E_MAX_CONSECUTIVE_TOOL_ERRORS: Agent halted after ${consecutiveErrors} consecutive tool errors (limit ${maxErrors})${lastError ? `: ${lastError}` : ""}`,
    );
    this.name = "ConsecutiveToolErrorsError";
    this.consecutiveErrors = consecutiveErrors;
    this.maxErrors = maxErrors;
  }
}

export class ToolApprovalDeniedError extends Error {
  readonly code = "PREMIER_E_TOOL_APPROVAL_DENIED" as const;
  readonly toolCallId: string;
  readonly reason: string;
  constructor(toolCallId: string, reason: string) {
    super(`PREMIER_E_TOOL_APPROVAL_DENIED: Tool call "${toolCallId}" denied: ${reason}`);
    this.name = "ToolApprovalDeniedError";
    this.toolCallId = toolCallId;
    this.reason = reason;
  }
}

export interface ToolApprovalKeyRing {
  readonly activeKid: string;
  readonly keys: Readonly<Record<string, string | Uint8Array>>;
}

export interface ToolApprovalResponse {
  readonly toolCallId: string;
  readonly approved: boolean;
  readonly approverId: string;
  readonly roles: readonly string[];
  readonly reason?: string;
  /** Optional tenant/execution-bound HMAC-SHA256 attestation (ADR-0020 §3). */
  readonly tenantId?: string;
  readonly executionId?: string;
  readonly expMs?: number;
  readonly kid?: string;
  readonly sig?: string;
}

const TE = /* @__PURE__ */ new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function ctEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacApproval(secret: string | Uint8Array, canonical: string): Promise<Uint8Array> {
  const raw = typeof secret === "string" ? (TE.encode(secret) as Uint8Array<ArrayBuffer>) : new Uint8Array(secret);
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, TE.encode(canonical) as Uint8Array<ArrayBuffer>));
}

function canonicalApprovalString(fields: {
  tenantId: string;
  executionId: string;
  toolCallId: string;
  approved: boolean;
  approverId: string;
  roles: readonly string[];
  expMs: number;
  kid: string;
}): string {
  return JSON.stringify([
    "premier:tool-approval:v1",
    fields.tenantId,
    fields.executionId,
    fields.toolCallId,
    fields.approved,
    fields.approverId,
    [...fields.roles].sort(),
    fields.expMs,
    fields.kid,
  ]);
}

export interface DurableToolDefinition<I = unknown, O = unknown> {
  readonly $kind: "premier.ai.tool";
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: StandardSchemaV1<I, I>;
  /** When true (or when `requiredRoles` is non-empty), bridges HITL approval to `ctx.waitEvent("approval:" + toolCallId)`. */
  readonly needsApproval: boolean;
  readonly approvalTimeout?: string | number;
  readonly requiredRoles: readonly string[];
  readonly execute: (args: I, ctx: { toolCallId: string; approverId?: string }) => Promise<O> | O;
}

/** Define a typed durable agent tool with optional HITL approval & RBAC role requirements (ADR-0020 §3). */
export function durableTool<I = unknown, O = unknown>(spec: {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: StandardSchemaV1<I, I>;
  readonly needsApproval?: boolean;
  readonly approvalTimeout?: string | number;
  readonly requiredRoles?: readonly string[];
  readonly execute: (args: I, ctx: { toolCallId: string; approverId?: string }) => Promise<O> | O;
}): DurableToolDefinition<I, O> {
  const requiredRoles = Object.freeze([...(spec.requiredRoles ?? [])]);
  // Fail-closed: declaring `requiredRoles` ALWAYS enforces HITL approval + RBAC verification even if `needsApproval` was omitted!
  const needsApproval = spec.needsApproval === true || requiredRoles.length > 0;
  return Object.freeze({
    $kind: "premier.ai.tool" as const,
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    needsApproval,
    approvalTimeout: spec.approvalTimeout,
    requiredRoles,
    execute: spec.execute,
  });
}

/** Canonical `ctx.waitEvent` event name for HITL tool approvals (ADR-0020 §3). */
export function approvalEventName(toolCallId: string): string {
  if (typeof toolCallId !== "string" || toolCallId.trim().length === 0) {
    throw new TypeError("approvalEventName requires a non-empty toolCallId");
  }
  return `approval:${toolCallId}`;
}

/** Build a structured `addToolApprovalResponse` event payload for `rt.deliverEvent(h, approvalEventName(id), payload)`. */
export function addToolApprovalResponse(resp: ToolApprovalResponse): ToolApprovalResponse {
  return Object.freeze({
    toolCallId: resp.toolCallId,
    approved: resp.approved === true,
    approverId: resp.approverId,
    roles: Object.freeze([...(resp.roles ?? [])]),
    ...(resp.reason !== undefined ? { reason: resp.reason } : {}),
    ...(resp.tenantId !== undefined ? { tenantId: resp.tenantId } : {}),
    ...(resp.executionId !== undefined ? { executionId: resp.executionId } : {}),
    ...(resp.expMs !== undefined ? { expMs: resp.expMs } : {}),
    ...(resp.kid !== undefined ? { kid: resp.kid } : {}),
    ...(resp.sig !== undefined ? { sig: resp.sig } : {}),
  });
}

/** Mint a cryptographically attested HMAC-SHA256 HITL tool approval bound to `(tenantId, executionId, toolCallId, approverId, roles, expMs)`. */
export async function signToolApprovalResponse(
  resp: Omit<ToolApprovalResponse, "kid" | "sig"> & { readonly tenantId: string; readonly executionId: string; readonly expMs: number },
  keyRing: ToolApprovalKeyRing,
): Promise<ToolApprovalResponse> {
  const kid = keyRing.activeKid;
  const secret = Object.hasOwn(keyRing.keys, kid) ? keyRing.keys[kid] : undefined;
  if (!secret || (typeof secret === "string" ? secret.length : secret.byteLength) === 0) {
    throw new Error(`PREMIER_E_APPROVAL_KEY: Missing active approval signing key "${kid}"`);
  }
  const roles = [...(resp.roles ?? [])];
  const approved = resp.approved === true;
  const canonical = canonicalApprovalString({
    tenantId: resp.tenantId,
    executionId: resp.executionId,
    toolCallId: resp.toolCallId,
    approved,
    approverId: resp.approverId,
    roles,
    expMs: resp.expMs,
    kid,
  });
  const sig = toBase64Url(await hmacApproval(secret, canonical));
  return addToolApprovalResponse({
    ...resp,
    approved,
    roles,
    kid,
    sig,
  });
}

function ownProp<T = unknown>(obj: object, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? ((obj as Record<string, unknown>)[key] as T) : undefined;
}

/** Fail-closed RBAC & identity verification for a received HITL tool approval event (strict own-property checks). */
export function verifyToolApprovalResponse(
  raw: unknown,
  expected: { readonly toolCallId: string; readonly requiredRoles?: readonly string[] },
): { readonly approved: true; readonly approverId: string; readonly roles: readonly string[] } | { readonly approved: false; readonly reason: string } {
  if (typeof expected.toolCallId !== "string" || expected.toolCallId.trim().length === 0) {
    return { approved: false, reason: "Expected toolCallId must be a non-empty string" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { approved: false, reason: "Approval payload missing or malformed" };
  }
  const toolCallId = ownProp<unknown>(raw, "toolCallId");
  const approved = ownProp<unknown>(raw, "approved");
  const approverId = ownProp<unknown>(raw, "approverId");
  const rawRoles = ownProp<unknown>(raw, "roles");
  const reason = ownProp<unknown>(raw, "reason");

  if (toolCallId !== expected.toolCallId) {
    return { approved: false, reason: `toolCallId mismatch (expected "${expected.toolCallId}", got "${String(toolCallId)}")` };
  }
  if (approved !== true) {
    return { approved: false, reason: typeof reason === "string" && reason.length > 0 ? reason : "Approver rejected tool execution" };
  }
  if (typeof approverId !== "string" || approverId.trim().length === 0) {
    return { approved: false, reason: "Missing authenticated approverId" };
  }
  const roles = Array.isArray(rawRoles) ? rawRoles.filter((x): x is string => typeof x === "string") : [];
  const required = expected.requiredRoles ?? [];
  if (required.length > 0) {
    const roleSet = new Set(roles);
    for (let i = 0; i < required.length; i++) {
      if (!roleSet.has(required[i])) {
        return { approved: false, reason: `Approver "${approverId}" lacks required RBAC role "${required[i]}"` };
      }
    }
  }
  return { approved: true, approverId, roles };
}

/** Cryptographic HMAC-SHA256 verification for a signed HITL tool approval bound to `(tenantId, executionId, toolCallId)`. */
export async function verifySignedToolApprovalResponse(
  raw: unknown,
  expected: {
    readonly toolCallId: string;
    readonly tenantId: string;
    readonly executionId: string;
    readonly keyRing: ToolApprovalKeyRing;
    readonly requiredRoles?: readonly string[];
    readonly nowMs?: number;
  },
): Promise<{ readonly approved: true; readonly approverId: string; readonly roles: readonly string[] } | { readonly approved: false; readonly reason: string }> {
  const base = verifyToolApprovalResponse(raw, expected);
  if (!base.approved) return base;
  const obj = raw as object;
  const tenantId = ownProp<unknown>(obj, "tenantId");
  const executionId = ownProp<unknown>(obj, "executionId");
  const expMs = ownProp<unknown>(obj, "expMs");
  const kid = ownProp<unknown>(obj, "kid");
  const sig = ownProp<unknown>(obj, "sig");
  if (tenantId !== expected.tenantId || executionId !== expected.executionId) {
    return { approved: false, reason: "Approval tenantId/executionId mismatch" };
  }
  const now = expected.nowMs ?? Date.now();
  if (!Number.isFinite(now) || typeof expMs !== "number" || !Number.isFinite(expMs) || now >= expMs) {
    return { approved: false, reason: "Approval signature expired" };
  }
  if (typeof kid !== "string" || typeof sig !== "string") {
    return { approved: false, reason: "Missing approval cryptographic signature" };
  }
  const secret = Object.hasOwn(expected.keyRing.keys, kid) ? expected.keyRing.keys[kid] : undefined;
  const secretLen = typeof secret === "string" ? secret.length : secret ? secret.byteLength : 0;
  if (!secret || secretLen === 0) {
    return { approved: false, reason: `Unknown or empty approval signing kid "${kid}"` };
  }
  const actualSig = fromBase64Url(sig);
  if (!actualSig) {
    return { approved: false, reason: "Malformed approval signature encoding" };
  }
  const canonical = canonicalApprovalString({
    tenantId: expected.tenantId,
    executionId: expected.executionId,
    toolCallId: expected.toolCallId,
    approved: true,
    approverId: base.approverId,
    roles: base.roles,
    expMs,
    kid,
  });
  const expectedSig = await hmacApproval(secret, canonical);
  if (!ctEq(actualSig, expectedSig)) {
    return { approved: false, reason: "Invalid approval HMAC signature" };
  }
  return base;
}

export interface ToolErrorBreakerState {
  readonly consecutiveErrors: number;
  readonly maxErrors: number;
}

/** Create CDE-storable circuit-breaker state for `maxConsecutiveToolErrors = 5` (ADR-0020 §3). */
export function createToolErrorBreaker(maxErrors: number = DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS): ToolErrorBreakerState {
  const cap = Number.isFinite(maxErrors) && maxErrors >= 1 ? Math.floor(maxErrors) : DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS;
  return { consecutiveErrors: 0, maxErrors: cap };
}

/** Advance circuit-breaker state after a tool execution; fails closed on invalid/NaN state and throws `ConsecutiveToolErrorsError` on reaching `maxErrors`. */
export function recordToolErrorOutcome(
  state: ToolErrorBreakerState,
  ok: boolean,
  lastError?: unknown,
): ToolErrorBreakerState {
  const maxErrors =
    state && Number.isInteger(state.maxErrors) && state.maxErrors >= 1
      ? state.maxErrors
      : DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS;
  if (!state || !Number.isInteger(state.consecutiveErrors) || state.consecutiveErrors < 0) {
    throw new ConsecutiveToolErrorsError(maxErrors, maxErrors, "Corrupt/non-integer tool error breaker state");
  }
  if (ok) return { consecutiveErrors: 0, maxErrors };
  const next = state.consecutiveErrors + 1;
  if (next >= maxErrors) {
    const msg = lastError instanceof Error ? lastError.message : lastError !== undefined ? String(lastError) : undefined;
    throw new ConsecutiveToolErrorsError(next, maxErrors, msg);
  }
  return { consecutiveErrors: next, maxErrors };
}

/** Validate arguments via `StandardSchemaV1`, verify HITL approval (with optional HMAC attestation) when `needsApproval === true`, and execute the tool. */
export async function executeDurableTool<I, O>(
  tool: DurableToolDefinition<I, O>,
  toolCallId: string,
  args: unknown,
  approvalPayload?: unknown,
  attestation?: {
    readonly tenantId: string;
    readonly executionId: string;
    readonly keyRing: ToolApprovalKeyRing;
    readonly nowMs?: number;
  },
): Promise<O> {
  let approverId: string | undefined;
  const requiresApproval = tool.needsApproval || (tool.requiredRoles?.length ?? 0) > 0;
  if (requiresApproval) {
    const verdict = attestation
      ? await verifySignedToolApprovalResponse(approvalPayload, {
          toolCallId,
          tenantId: attestation.tenantId,
          executionId: attestation.executionId,
          keyRing: attestation.keyRing,
          requiredRoles: tool.requiredRoles,
          nowMs: attestation.nowMs,
        })
      : verifyToolApprovalResponse(approvalPayload, {
          toolCallId,
          requiredRoles: tool.requiredRoles,
        });
    if (!verdict.approved) {
      throw new ToolApprovalDeniedError(toolCallId, verdict.reason);
    }
    approverId = verdict.approverId;
  }
  let validated = args as I;
  if (tool.inputSchema) {
    const res = await tool.inputSchema["~standard"].validate(args);
    if (res.issues && res.issues.length > 0) {
      throw Object.assign(
        new Error(`PREMIER_E_VALIDATION: ${res.issues.map((i) => i.message).join("; ")}`),
        { code: "PREMIER_E_VALIDATION", issues: res.issues },
      );
    }
    validated = (res as { value: I }).value;
  }
  return await tool.execute(validated, { toolCallId, approverId });
}
