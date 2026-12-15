// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare (`exports.durableObject({ storage: "sqlite" })`): Durable Object cell class, signed HTTP batch RPC, Worker router.

import util from "node:util";
import { CdeError, decode as cdeDecode, encode, type DecodeProfileName } from "@premierdev/cde";
import type { CompiledAppMigration, DrizzleLikeDb, McpServerDefinition, PremierRepository } from "@premierdev/core";
import { isRegisteredError } from "@premierdev/core";
import { sha256Hex, verifyRpcRequest, type KeyRing } from "./crypto.ts";
import { PremierCellRuntime, type CompiledWorkflow, type ExecutionSnapshot, type IsolateMemoryLeaseTable, type OutboxDispatcher, type PremierLifecycleEvent } from "./index.ts";
import {
  createPremierMcpHandler,
  type CreatePremierMcpHandlerOptions,
} from "./mcp.ts";
import type { CapabilityInterceptor, ReplayRecorder } from "./replay.ts";
import type { TenantKeyRegistryClient } from "./dr.ts";
import { TenantMeteringEngine, type TenantMeteringEngineOptions } from "./metering.ts";
import { createPremierStreamHandler, type PremierStreamHandlerOptions } from "./stream.ts";
import {
  createR2BlobStore,
  normalizeJurisdiction,
  resolveJurisdictionalBucket,
  type CheckpointBlobStore,
  type Jurisdiction,
  type R2BucketLike,
  type SpilloverEncryptionContext,
} from "./spillover.ts";
import { createTraceContext, formatTraceparent, parseTraceparent } from "./otel.ts";

/** The W3C traceparent of the request each RPC call arrived in. */
const TRACE = new WeakMap<object, string>();
import { SCHEMA_WATERMARK_KEY, type DoStorageAdapter } from "./schema.ts";
import {
  PremierChannelHub,
  type ChannelAuthContext,
  type ChannelHubOptions,
  type ChannelWebSocketLike,
} from "./channel.ts";
import { createWorkerdStorageAdapter, type WorkerdDoStorageLike } from "./workerd-storage.ts";
import { createGuardedDrizzleStorage } from "./repo.ts";

/** Conservative UTF-8 byte ceiling leaving headroom for V8 structured-clone binary framing inside Cloudflare's 2,048 B cap. */
export const MAX_WS_ATTACHMENT_BYTES = 1536;

/** Most calls one `/_premier/rpc` request may carry; a longer batch is refused before any of it runs. */
export const MAX_RPC_BATCH_CALLS = 100;

/** Largest `/_premier/rpc` body that is read, unless `maxRpcBodyBytes` / `maxBodyBytes` says otherwise. */
export const DEFAULT_MAX_RPC_BODY_BYTES = 1024 * 1024;

const RPC_PATH = "/_premier/rpc";
// A bare "rpc" must not match "/myrpc".
const withLeadingSlash = (path: string): string => (path.startsWith("/") ? path : `/${path}`);
const DEFAULT_RETENTION_MS = 30 * 86_400_000;
const CORS_HEADERS = ["content-type", "traceparent", "x-premier-kid", "x-premier-cell", "x-premier-ts", "x-premier-nonce", "x-premier-sig"];
const FORBIDDEN_ARG_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_ARG_DEPTH = 64;
/** Built-ins whose effect commits together with the idempotency claim, so a cut-off call is finished by driving the execution. */
const RESUMABLE = new Set(["premier.start", "premier.deliverEvent", "premier.cancel"]);
/** Longest `idempotencyKey` a call may carry. */
const MAX_IDEMPOTENCY_KEY_CHARS = 256;
/** The RPC body types read. Anything else (a `text/plain` form a browser sends cross-site without a preflight) is refused 415. */
const RPC_CONTENT_TYPE = /^application\/(json|premier-cde)\s*(;|$)/i;
/** An executionId names R2 keys (`<prefix><executionId>/...`) and log lines, so path and NUL characters are refused. */
const BAD_EXECUTION_ID = /\.\.|[/\\\0]/;

const cdeEncode = (v: unknown, profile: DecodeProfileName): Uint8Array => encode(v, profile, { isProxy: util.types.isProxy });
const toJson = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? String(x) : x));

export interface PremierCorsOptions {
  /** Allowed origin(s); "*" allows any. */
  origin: string | string[];
  /** Request headers allowed besides `content-type` and the `x-premier-*` signature headers. */
  headers?: string[];
  maxAge?: number;
}

/** Every `/_premier/rpc` response is uncacheable and unsniffable, and carries the CORS headers when configured. */
function rpcResponse(res: Response, request: Request, cors: PremierCorsOptions | undefined): Response {
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "no-store");
  out.headers.set("x-content-type-options", "nosniff");
  if (!cors) return out;
  const allowed = ([] as string[]).concat(cors.origin);
  const origin = request.headers.get("origin") ?? "";
  const allow = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : null;
  out.headers.set("vary", "origin");
  if (allow === null) return out;
  out.headers.set("access-control-allow-origin", allow);
  // A browser client reads the trace the call ran under only if it is exposed.
  out.headers.set("access-control-expose-headers", "traceparent");
  if (request.method === "OPTIONS") {
    out.headers.set("access-control-allow-methods", "POST");
    out.headers.set("access-control-allow-headers", [...CORS_HEADERS, ...(cors.headers ?? [])].join(", "));
    if (cors.maxAge !== undefined) out.headers.set("access-control-max-age", String(cors.maxAge));
  }
  return out;
}

type KeyRingOption = KeyRing | ((env: Record<string, unknown>) => KeyRing | undefined);

const refuse = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json" } });

function operationalRefusal(err: unknown): Response {
  const code = (err as { code?: string })?.code;
  switch (code) {
    case "PREMIER_E_TENANT_SHREDDED": return refuse(410, code, "Cell is no longer available");
    case "PREMIER_E_RESTORED_PAUSED": return refuse(503, code, "Cell is paused pending restore reconciliation");
    case "PREMIER_E_KEY_REGISTRY_UNAVAILABLE": return refuse(503, code, "Tenant registry verification unavailable");
    case "PREMIER_E_TENANT_MISMATCH": return refuse(403, code, "Cell tenant mismatch");
    default: return refuse(503, "PREMIER_E_UNAVAILABLE", "Cell is not operational");
  }
}

const TRUSTED_RPC_ERR = Symbol("premier.trustedRpcError");
const rpcError = (code: string, message: string): Error => Object.assign(new Error(message), { code, [TRUSTED_RPC_ERR]: true });
const isTrustedPremierError = (err: unknown): boolean =>
  Boolean(err && typeof err === "object" && TRUSTED_RPC_ERR in err) ||
  err instanceof CdeError ||
  isRegisteredError(err);

/** The request body, or null once it turns out longer than `max`: the rest is not read. */
async function readCapped(request: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(size));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Take in a `/_premier/rpc` request, cheapest check first and storage last: the auth headers, then the content type
 * (JSON or Premier-CDE, else 415), then the body (never more than `maxBytes` of it), then the signature for
 * `auth.cellId` and the request's own path, then `checkAndRecordNonce`.
 * `auth` null skips the signature. Returns the body and the signing kid, or the response that refuses the request.
 */
async function readRpcBody(
  request: Request,
  auth: { keyRing: KeyRing | undefined; cellId: string | undefined; nowMs: number; checkAndRecordNonce: (nonce: string, expiresAtMs: number) => boolean | Promise<boolean> } | null,
  maxBytes: number,
): Promise<{ body: Uint8Array<ArrayBuffer>; kid?: string } | Response> {
  const tooLarge = (): Response => refuse(413, "PREMIER_E_RPC_BODY_TOO_LARGE", `The RPC request body is larger than ${maxBytes} bytes`);
  const badType = (): Response | null =>
    RPC_CONTENT_TYPE.test(request.headers.get("content-type") ?? "")
      ? null
      : refuse(415, "PREMIER_E_RPC_CONTENT_TYPE", "An RPC request body must be application/json or application/premier-cde");
  if (!auth) {
    // Without a signature this is what stops a cross-site form or no-preflight fetch (text/plain, no type) from calling.
    const refused = badType();
    if (refused) return refused;
    const body = await readCapped(request, maxBytes);
    return body ? { body } : tooLarge();
  }
  if (!auth.keyRing || !auth.cellId) {
    return refuse(401, "PREMIER_E_RPC_AUTH_REQUIRED", "This cell has no RPC key ring, so it accepts no RPC calls (see rpcKeyRing)");
  }
  let body: Uint8Array<ArrayBuffer> | null | undefined;
  let typeRefused: Response | null = null;
  let verdict: Awaited<ReturnType<typeof verifyRpcRequest>>;
  let authenticated = false;
  try {
    verdict = await verifyRpcRequest({
      headers: request.headers,
      method: request.method,
      pathname: new URL(request.url).pathname,
      // Read only once the headers passed. Throwing ends the verification before the signature and the nonce.
      body: async () => {
        if ((typeRefused = badType())) throw new Error("unsupported content type");
        body = await readCapped(request, maxBytes);
        if (!body) throw new Error("body too large");
        return body;
      },
      keyRing: auth.keyRing,
      cellId: auth.cellId,
      nowMs: auth.nowMs,
      checkAndRecordNonce: (nonce, expiry) => {
        authenticated = true;
        return auth.checkAndRecordNonce(nonce, expiry);
      },
    });
  } catch (err) {
    // Storage and registry refusals after signature verification are not authentication errors.
    if (authenticated) return operationalRefusal(err);
    verdict = { ok: false, code: "PREMIER_E_RPC_AUTH", message: "The RPC request could not be verified" };
  }
  if (typeRefused) return typeRefused;
  if (body === null) return tooLarge();
  if (!verdict.ok) return refuse(401, verdict.code, verdict.message);
  return { body: body ?? new Uint8Array(), kid: verdict.kid };
}

/** Refuse arguments a custom method could be tricked by: prototype keys, or nesting deeper than `MAX_ARG_DEPTH`. */
function assertSafeArgs(method: string, args: unknown): void {
  const stack: [unknown, number][] = [[args, 0]];
  while (stack.length) {
    const [value, depth] = stack.pop()!;
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) continue;
    if (depth > MAX_ARG_DEPTH) throw rpcError("PREMIER_E_RPC_ARGS", `The arguments of "${method}" are nested deeper than ${MAX_ARG_DEPTH}`);
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_ARG_KEYS.has(k)) throw rpcError("PREMIER_E_RPC_ARGS", `The arguments of "${method}" use the forbidden key "${k}"`);
      stack.push([v, depth + 1]);
    }
  }
}

/** Refusals thrown before any side effect occurs, so such a failure is NEVER remembered under an idempotency key. */
const REFUSED_BEFORE_ANY_EFFECT = new Set([
  "PREMIER_E_RPC_ARGS",
  "PREMIER_E_RPC_METHOD",
  "PREMIER_E_UNKNOWN_WORKFLOW",
  "PREMIER_E_WORKFLOW_MISMATCH",
  "PREMIER_E_EXECUTION_EXISTS",
  "PREMIER_E_EXECUTION_NOT_FOUND",
  "PREMIER_E_RESTORED_PAUSED",
  "PREMIER_E_TENANT_SHREDDED",
  "PREMIER_E_KEY_REGISTRY_UNAVAILABLE",
  "PREMIER_E_EVENT_CAP_REQUIRED",
  "PREMIER_E_EVENT_CAP_INVALID",
  "FENCING_TOKEN_STALE",
]);

type RpcOutcome = Omit<RpcBatchResult, "id"> & { trusted?: boolean };

/**
 * What a method threw, as the caller is told it. A thrown value can be anything, so reading it must not throw.
 * A platform failure (SQLite, a bug such as a TypeError) is logged here and reaches the caller only as PREMIER_E_INTERNAL.
 */
function failureOf(err: unknown, secrets: readonly string[] = []): RpcOutcome {
  try {
    const e = err as { code?: unknown; message?: unknown } | null | undefined;
    const code = e?.code == null ? undefined : String(e.code);
    // A secret the cell holds (an RPC key, a workflow secret) never reaches the caller inside an error message.
    const message = secrets.reduce((m, secret) => m.split(secret).join("[redacted]"), String(e?.message ?? err));
    const bug = err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError;
    const internal =
      !code?.startsWith("PREMIER_E_") &&
      !message.startsWith("PREMIER_E_") &&
      ((bug && code === undefined) || /^(ERR_|SQLITE)/.test(code ?? "") || /_premier_|SQLITE_|no such (table|column)|constraint failed/i.test(message));
    if (!internal) {
      return isTrustedPremierError(err) ? { ok: false, error: { code, message }, trusted: true } : { ok: false, error: { code, message } };
    }
    console.error("Premier RPC: internal error", err);
    return { ok: false, error: { code: "PREMIER_E_INTERNAL", message: "Internal error" } };
  } catch {
    return { ok: false, error: { message: "The method threw a value that cannot be reported" } };
  }
}

export interface CloudflareWebSocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(attachment: unknown): void;
  deserializeAttachment(): unknown;
}

export interface CloudflareDoStateLike {
  /** The Durable Object's own `ctx.storage`. A ready-made `DoStorageAdapter` is taken as is (tests, other hosts). */
  storage: WorkerdDoStorageLike | DoStorageAdapter;
  /** The Durable Object's id. Its name (or, for an unnamed id, its string form) is what an RPC signature is bound to. */
  id?: { name?: string; jurisdiction?: string; toString(): string };
  /** Hosts without a startup barrier must await cell.ready() before admission. */
  blockConcurrencyWhile?<T>(fn: () => Promise<T> | T): Promise<T>;
  acceptWebSocket?(ws: CloudflareWebSocketLike, tags?: string[]): void;
  getWebSockets?(tag?: string): CloudflareWebSocketLike[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

export interface RpcBatchItem {
  id: string | number;
  method: string;
  args?: unknown;
  idempotencyKey?: string;
}

export interface RpcBatchResult {
  id: string | number;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message: string; correlationId?: string };
}

export interface MultiplexedTimer {
  timerId: string;
  executionId: string;
  kind: string;
  dueAtMs: number;
  payload: unknown;
}

/**
 * Named timers in `_premier_timers` for code around the workflows (the runtime itself parks sleeps on the fiber row).
 * They share the cell's one alarm with every sleeping execution: `syncAlarm` is `PremierCellRuntime.syncAlarm`.
 */
export class SingleAlarmMultiplexer {
  readonly storage: DoStorageAdapter;
  readonly #syncAlarm: () => void;
  constructor(storage: DoStorageAdapter, syncAlarm: () => void) {
    this.storage = storage;
    this.#syncAlarm = syncAlarm;
  }

  schedule(timerId: string, executionId: string, kind: string, dueAtMs: number, payload: unknown = null): void {
    const blob = payload !== null ? cdeEncode(payload, "STORAGE_LOCAL") : null;
    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT INTO _premier_timers (timer_id, execution_id, kind, due_at_ms, payload_cde, fired)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(timer_id) DO UPDATE SET execution_id = excluded.execution_id, kind = excluded.kind,
           due_at_ms = excluded.due_at_ms, fired = 0, payload_cde = excluded.payload_cde, generation = generation + 1`,
        [timerId, executionId, kind, dueAtMs, blob],
      );
    });
    this.#syncAlarm();
  }

  *#due(nowMs: number): Generator<Record<string, unknown>> {
    const due = this.storage.all(
      `SELECT timer_id, generation FROM _premier_timers
       WHERE fired = 0 AND due_at_ms <= ? ORDER BY due_at_ms ASC, timer_id ASC`,
      [nowMs],
    );
    // Earlier handlers may have replaced another timer in the same batch, even at the same deadline.
    for (const { timer_id, generation } of due) {
      const row = this.storage.get(
        "SELECT * FROM _premier_timers WHERE timer_id = ? AND generation = ? AND fired = 0", [timer_id, generation],
      );
      if (row) yield row;
    }
  }

  drainDue(nowMs: number, onFire: (timer: MultiplexedTimer) => void): number {
    let firedCount = 0;
    for (const row of this.#due(nowMs)) {
      const payload = row.payload_cde ? cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL") : null;
      onFire({
        timerId: String(row.timer_id),
        executionId: String(row.execution_id),
        kind: String(row.kind),
        dueAtMs: Number(row.due_at_ms),
        payload,
      });
      this.#markFired(row);
      firedCount++;
    }
    this.#syncAlarm();
    return firedCount;
  }

  /** A handler can replace its own timer before acknowledging the original. */
  #markFired(row: Record<string, unknown>): void {
    this.storage.transactionSync(() => {
      this.storage.run(`UPDATE _premier_timers SET fired = 1 WHERE timer_id = ? AND generation = ?`, [row.timer_id, row.generation]);
    });
  }

  /** Like `drainDue`, but a timer that throws is logged and marked fired: it never holds back the others. */
  async drainDueAsync(nowMs: number, onFire: (timer: MultiplexedTimer) => Promise<void> | void): Promise<number> {
    let firedCount = 0;
    for (const row of this.#due(nowMs)) {
      try {
        const payload = row.payload_cde ? cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL") : null;
        await onFire({
          timerId: String(row.timer_id),
          executionId: String(row.execution_id),
          kind: String(row.kind),
          dueAtMs: Number(row.due_at_ms),
          payload,
        });
      } catch (err) {
        console.error(`Premier timer "${String(row.timer_id)}" failed and will not be retried`, err);
      }
      this.#markFired(row);
      firedCount++;
    }
    this.#syncAlarm();
    return firedCount;
  }
}

export interface PremierCellClassOptions {
  /** Recreate durable service pumps before the first RPC or alarm in each isolate. */
  alarmServices?: (runtime: PremierCellRuntime, env: Record<string, unknown>) => readonly import("./index.ts").AlarmService[];
  workflows: readonly CompiledWorkflow[];
  clock?: { now(): number };
  secrets?: Record<string, string>;
  /**
   * Optional allowlist of `env` binding names copied into `runtime.secrets`.
   * Regardless of whether this is set, bindings named `PREMIER_RPC_KEY*` (any case), any value that is a key of
   * `rpcKeyRing` (as text, base64, base64url or hex), and any value that contains such a key of 8 or more characters
   * (a JSON-encoded key ring, say) are never exposed to workflows via `ctx.secret(...)`.
   */
  secretNames?: readonly string[];
  /**
   * Keys that callers of `POST /_premier/rpc` must sign with (`signRpcRequest`), or a function that reads them from the
   * Durable Object's `env`. Without a key ring every RPC call is answered 401.
   */
  rpcKeyRing?: KeyRingOption;
  /** Largest RPC request body the cell reads, in bytes (default 1 MiB). A larger one is answered 413 PREMIER_E_RPC_BODY_TOO_LARGE. */
  maxRpcBodyBytes?: number;
  /**
   * Unsafe: serve `/_premier/rpc` to anyone who can reach the Worker, with no signature check. Only for local
   * development, or when your own Worker authenticates every request before it forwards it to the cell.
   */
  dangerouslyAllowUnauthenticatedRpc?: boolean;
  /** Alias for `maxRpcBodyBytes` (default: 1_048_576). */
  maxBodyBytes?: number;
  maxBudgetNanos?: bigint;
  /**
   * Optional handler invoked by `alarm()` for due named timers scheduled on `SingleAlarmMultiplexer`. Without it,
   * `alarm()` marks due timers fired and warns, so they cannot keep re-arming an alarm in the past.
   */
  onTimer?: (timer: MultiplexedTimer, runtime: PremierCellRuntime) => Promise<void> | void;
  methods?: Record<string, (args: unknown, runtime: PremierCellRuntime) => Promise<unknown> | unknown>;
  /** The RPC route (default "/_premier/rpc"). A path that ends with it is served too; the signature covers the whole path. */
  rpcPath?: string;
  /**
   * Asked once per call after authentication, before it runs or replays. Anything but `true` (or a throw) refuses the
   * call with PREMIER_E_FORBIDDEN; HTTP 403 when every call in the request is refused. The request body is consumed.
   */
  authorize?: (ctx: {
    cellId: string;
    method: string;
    keyId?: string;
    request: Request;
    /** The call's arguments as sent: untrusted input, for per-tenant or per-execution checks. */
    args: unknown;
    /** `args.executionId` / `args.workflow` of a built-in `premier.*` call, when they are strings. */
    executionId?: string;
    workflow?: string;
  }) => boolean | Promise<boolean>;
  /** Answer CORS preflights and mark RPC responses. With a key ring on the Worker handler, set it there too. */
  cors?: PremierCorsOptions;
  /** Serve `premier.list`, `premier.inspect` and `premier.prune` (default false). They expose every execution's data. */
  enableAdminMethods?: boolean;
  /** `alarm()` deletes executions that ended longer ago than this (default 30 days; 0 keeps them forever). */
  retentionMs?: number;
  /** Where checkpoints over `spilloverThresholdBytes` go. `r2Bucket` builds one from an R2 binding instead. */
  blobStore?: CheckpointBlobStore;
  /** An R2 bucket binding (or a function that reads it from `env`) to spill large checkpoints to. */
  r2Bucket?: R2BucketLike | ((env: Record<string, unknown>) => R2BucketLike | undefined);
  /** Key prefix inside `r2Bucket` (default "premier/<cell id>/"). */
  r2Prefix?: string;
  spilloverThresholdBytes?: number;
  maxSpilloverBytes?: number;
  /** Declarative cell jurisdiction (`"global" | "eu" | "fedramp"`). Also read from `state.id.jurisdiction` when present. */
  jurisdiction?: Jurisdiction;
  /** Spillover AES-256-GCM encryption context (or factory receiving `env` + resolved jurisdiction/bucket). */
  spilloverEncryption?:
    | SpilloverEncryptionContext
    | ((env: Record<string, unknown>, info: { cellId: string; jurisdiction: Jurisdiction; bucketName: string }) => SpilloverEncryptionContext | undefined);
  compressCheckpoints?: boolean;
  pitrSafeMode?: boolean;
  memoryLeaseTable?: IsolateMemoryLeaseTable;
  maxExecutionSteps?: number;
  maxConsecutiveSameLabel?: number;
  maxSpilledBytesPerExecution?: number;
  maxExecutionDurationMs?: number;
  alarmSpinLimit?: number;
  /** As on `PremierCellRuntime`, e.g. `createOtelLifecycleObserver(...)` with `lifecycleEvents: "all"`. */
  onLifecycleEvent?: (event: PremierLifecycleEvent) => void;
  lifecycleEvents?: "failures" | "all";
  /** Dispatcher for co-transactional `_premier_outbox` rows pumped on `alarm()` (ADR-0010 §2.3). */
  outboxDispatcher?: OutboxDispatcher;
  /** Enable durable usage events in the cell outbox. Storage and billing identity always come from this cell. */
  metering?: Omit<TenantMeteringEngineOptions, "storage" | "tenantId" | "cellId" | "jurisdiction" | "now">;
  /** Optional factory building an `outboxDispatcher` from the Cloudflare DO `env` bindings. */
  createOutboxDispatcher?: (env: Record<string, unknown>) => OutboxDispatcher | undefined;
  /** Pure forward frame upgrade lenses (`premier.upgrade`, ADR-0008 §2.2). */
  upgradeLenses?: readonly import("@premierdev/core").UpgradeLensDefinition<any, any>[];
  /** Hibernatable WebSocket `channel` v2 configuration (ADR-0006 §2.2 & ADR-0019 §1). */
  channels?: {
    /** Authenticate `POST /__premier/ch-ticket` and direct browser `GET /__premier/ch/...` upgrades. */
    authenticate?: (request: Request, env: Record<string, unknown>) => ChannelAuthContext | null | Promise<ChannelAuthContext | null>;
    /** CSWSH Origin allowlist for browser WebSocket upgrades (`Origin ∈ allowedOrigins`). */
    allowedOrigins?: readonly string[];
    requiredAuthFields?: ChannelHubOptions["requiredAuthFields"];
    authorizeSubscribe?: ChannelHubOptions["authorizeSubscribe"];
    onAuthRefresh?: ChannelHubOptions["onAuthRefresh"];
    matchAuthzTag?: ChannelHubOptions["matchAuthzTag"];
    /** Optional admin/delegated revocation policy; without it callers may only revoke their own `auth.sessionId`. */
    canRevokeSession?: (auth: ChannelAuthContext, targetSessionId: string) => boolean | Promise<boolean>;
    maxActorRingBytes?: number;
    defaultMaxEvents?: number;
    defaultTtlMs?: number;
  };
  /** Anti-exhaustion RPC limits & safe error redaction (ADR-0006 §2.2(4)). */
  rpcLimits?: {
    maxBatchCalls?: number;
    maxJsonDepth?: number;
    /** Strip raw messages from non-Premier/unregistered internal errors and emit a structured `correlationId`. */
    redactErrors?: boolean;
  };
  /** Optional Tier-2 stateless streaming handler (`/__premier/stream`, `/__premier/stream/*`, ADR-0019 §1.2). */
  streams?: PremierStreamHandlerOptions;
  /** Optional MCP Server v2 endpoint(s) (`premier.mcp(...)`, ADR-0020 §1). */
  mcp?:
    | { readonly server: McpServerDefinition; readonly options: CreatePremierMcpHandlerOptions }
    | readonly { readonly server: McpServerDefinition; readonly options: CreatePremierMcpHandlerOptions }[];
  /** Optional per-generation AI budget cap in usd_nanos (ADR-0020 §3.1). */
  maxGenBudgetNanos?: bigint;
  /** Optional KeyRing used to encrypt `PRMR...RMRP` replay containers & archived transcripts (ADR-0020 §4.1). */
  replayKeyRing?: KeyRing;
  /** Optional deterministic replay recorder (ADR-0020 §4.1). */
  replayRecorder?: ReplayRecorder;
  /** Optional capability interceptor for `--live-fork` / deterministic replay (ADR-0020 §4.2). */
  capabilityInterceptor?: CapabilityInterceptor;
  /** Declarative SQLite app migrations run via Premier's 3-tier `ctx.storage.kv` watermark engine (ADR-0017 §2.3). */
  migrations?: readonly CompiledAppMigration[];
  /** Typed `premier.repo(...)` definitions attached to this cell (ADR-0017 §2.1). */
  repositories?: readonly PremierRepository<any, any>[];
  workflowSearch?: import("./search.ts").WorkflowSearch;
  /** Optional Drizzle Durable SQLite factory receiving this cell's `DoStorageAdapter` (wrapped read/write). */
  createDrizzleDb?: (storage: DoStorageAdapter) => DrizzleLikeDb;
  /** Immutable host tenant ID injected into repository contexts (defaults to cell DO id). */
  tenantId?: string | ((cellId: string) => string);
  /** Regional registry outside the cell's own restore domain. Required on every cold start when configured. */
  tenantKeyRegistry?: TenantKeyRegistryClient | ((env: Record<string, unknown>, cell: {
    tenantId: string; cellId: string; jurisdiction: Jurisdiction;
  }) => TenantKeyRegistryClient);
  /** Deadline per registry read or restore acknowledgement during cold boot. Defaults to 5000 ms. */
  registryTimeoutMs?: number;
}

const FORBIDDEN_PIPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertJsonDepth(value: unknown, maxDepth: number, depth = 0, code = "PREMIER_E_RPC_DEPTH"): void {
  if (depth > maxDepth) {
    throw rpcError(code, `RPC payload nesting exceeds maximum depth of ${maxDepth}`);
  }
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertJsonDepth(value[i], maxDepth, depth + 1, code);
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    for (const v of Object.values(value as Record<string, unknown>)) assertJsonDepth(v, maxDepth, depth + 1, code);
  }
}

function hasPipeRef(value: unknown, depth = 0): boolean {
  if (depth > 64 || value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (hasPipeRef(value[i], depth + 1)) return true;
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const rec = value as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(rec, "$premierPipeRef") &&
    (typeof rec.$premierPipeRef === "string" || typeof rec.$premierPipeRef === "number")
  ) {
    return true;
  }
  for (const v of Object.values(rec)) if (hasPipeRef(v, depth + 1)) return true;
  return false;
}

function resolvePipeRefs(
  value: unknown,
  resolvedById: ReadonlyMap<string | number, RpcOutcome>,
  depth = 0,
): unknown {
  if (depth > 64) throw rpcError("PREMIER_E_RPC_ARGS", "RPC argument nesting exceeded maximum depth");
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const next = resolvePipeRefs(value[i], resolvedById, depth + 1);
      if (next !== value[i]) changed = true;
      out[i] = next;
    }
    return changed ? out : value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const rec = value as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(rec, "$premierPipeRef") &&
    (typeof rec.$premierPipeRef === "string" || typeof rec.$premierPipeRef === "number")
  ) {
    const refId = rec.$premierPipeRef;
    const upstream = resolvedById.get(refId);
    if (!upstream) {
      throw rpcError(
        "PREMIER_E_PIPELINE_REF",
        `Pipelined call references unknown or non-preceding call id "${String(refId)}"`,
      );
    }
    if (!upstream.ok) {
      throw rpcError(
        "PREMIER_E_PIPELINE_UPSTREAM",
        `Pipelined upstream call "${String(refId)}" failed: ${upstream.error?.message ?? "unknown error"}`,
      );
    }
    let cur: unknown = upstream.result;
    const path = Array.isArray(rec.path) ? rec.path : [];
    for (const seg of path) {
      if (typeof seg !== "string" && typeof seg !== "number") {
        throw rpcError("PREMIER_E_PIPELINE_REF", "Pipeline path segments must be strings or numbers");
      }
      if (typeof seg === "string" && FORBIDDEN_PIPE_KEYS.has(seg)) {
        throw rpcError("PREMIER_E_PIPELINE_REF", `Forbidden pipeline path segment "${seg}"`);
      }
      if (cur === null || typeof cur !== "object") {
        cur = undefined;
        break;
      }
      if (Array.isArray(cur)) {
        cur = typeof seg === "number" ? cur[seg] : undefined;
      } else {
        const obj = cur as Record<string, unknown>;
        cur = Object.prototype.hasOwnProperty.call(obj, String(seg)) ? obj[String(seg)] : undefined;
      }
    }
    // Deep-clone on extraction so a downstream handler mutating the ref'd value cannot mutate call 0's response!
    return cur !== null && typeof cur === "object" ? structuredClone(cur) : cur;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (FORBIDDEN_PIPE_KEYS.has(k)) {
      throw rpcError("PREMIER_E_RPC_ARGS", `The RPC arguments use the forbidden key "${k}"`);
    }
    const next = resolvePipeRefs(v, resolvedById, depth + 1);
    if (next !== v) changed = true;
    // Use Object.defineProperty (never `out[k] = next`) so prototype setters can never trigger!
    Object.defineProperty(out, k, { value: next, enumerable: true, writable: true, configurable: true });
  }
  return changed ? out : value;
}

/**
 * Create a Durable Object class (`exports.durableObject({ storage: "sqlite" })`) that runs the given workflows:
 * - wraps the Durable Object's own `ctx.storage`; the schema is created by the first request that passed authentication
 *   or the first alarm, and brought up to date synchronously in the constructor from then on
 * - `alarm()`: one alarm for every sleeping or waiting execution in the cell
 * - `POST /_premier/rpc`: batch RPC (`premier.start`, `premier.deliverEvent`, `premier.cancel`, `premier.status`, plus
 *   `methods`), signed for this cell unless `dangerouslyAllowUnauthenticatedRpc` is set. A call with an `idempotencyKey`
 *   runs once: a repeat, also one that arrives while the first is still running, gets the first call's outcome. If the
 *   cell stopped mid-call, a repeat finishes a built-in call, and answers PREMIER_E_RPC_OUTCOME_UNKNOWN for `methods`
 * - `acceptChannelSocket` / `publishChannel` for a subclass that adds its own WebSocket route (none is served here)
 */
export function createPremierCellClass(opts: PremierCellClassOptions) {
  return class PremierDurableCell {
    readonly state: CloudflareDoStateLike;
    readonly env: Record<string, unknown>;
    readonly #storage: DoStorageAdapter;
    readonly #rpcKeyRing: KeyRing | undefined;
    readonly #clock: { now(): number };
    readonly #secrets: Record<string, string> = {};
    /** Values scrubbed from error messages sent to callers: the RPC keys and the workflow secrets. */
    readonly #scrub: string[];
    #runtime: PremierCellRuntime | undefined;
    #boot?: Promise<void>;
    #alarms: SingleAlarmMultiplexer | undefined;
    #channels: PremierChannelHub | undefined;
    #streamHandler: ReturnType<typeof createPremierStreamHandler> | undefined;
    #mcpHandlers: Array<{ mountPath: string; handler: ReturnType<typeof createPremierMcpHandler> }> | undefined;
    /** Keyed calls that are still running, so a repeat that overlaps the first call waits for it instead of running too. */
    readonly #inFlight = new Map<string, { fingerprint: string; outcome: Promise<RpcOutcome> }>();

    constructor(state: CloudflareDoStateLike, env: Record<string, unknown> = {}) {
      this.state = state;
      this.env = env;
      this.#storage = "sql" in state.storage ? createWorkerdStorageAdapter(state.storage) : state.storage;
      this.#rpcKeyRing = typeof opts.rpcKeyRing === "function" ? opts.rpcKeyRing(env) : opts.rpcKeyRing;
      this.#clock = opts.clock ?? { now: () => Date.now() };
      const rpcSecretValues = new Set<string>();
      for (const val of Object.values(this.#rpcKeyRing?.keys ?? {})) {
        const bytes = typeof val === "string" ? new TextEncoder().encode(val) : val;
        if (bytes.length === 0) continue;
        const b64 = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
        const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_");
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
        for (const form of [new TextDecoder().decode(bytes), b64, b64url, hex, hex.toUpperCase()]) {
          for (const v of [form, form.trim()]) rpcSecretValues.add(v).add(v.replace(/=+$/, ""));
        }
      }
      // Shorter values would match ordinary text by chance; a key that short is no protection anyway.
      const longKeys = [...rpcSecretValues].filter((v) => v.length >= 8);
      const isForbiddenSecret = (k: string, v: string): boolean =>
        /^premier_rpc_key/i.test(k) || rpcSecretValues.has(v) || rpcSecretValues.has(v.trim()) || longKeys.some((key) => v.includes(key));
      for (const [k, v] of Object.entries(opts.secrets ?? {})) {
        if (typeof v === "string" && !isForbiddenSecret(k, v)) this.#secrets[k] = v;
      }
      const allowedEnvKeys = opts.secretNames ? new Set(opts.secretNames) : null;
      for (const [k, v] of Object.entries(env)) {
        if (typeof v !== "string" || k in this.#secrets) continue;
        if (allowedEnvKeys && !allowedEnvKeys.has(k)) continue;
        if (isForbiddenSecret(k, v)) continue;
        this.#secrets[k] = v;
      }
      // Longest first, so a secret that contains another is redacted whole.
      this.#scrub = [...new Set([...longKeys, ...Object.values(this.#secrets).filter((v) => v.length >= 8)])].sort((a, b) => b.length - a.length);
      // A Durable Object that has stored nothing gets no schema for merely being addressed: an unauthenticated caller
      // must not be able to make one. One that has a schema is a cold start, and its alarm is synced from storage now.
      if (this.#storage.kv.get(SCHEMA_WATERMARK_KEY) !== undefined) {
        void this.runtime;
        // Hold incoming work during verification. A transient registry error leaves the next arrival free to retry.
        void state
          .blockConcurrencyWhile?.(async () => {
            try {
              await this.#verifyBoot();
            } catch {
              return; // #verifyBoot cleared the failed attempt. The runtime still refuses all work.
            }
            await this.runtime.flushAlarms?.();
          })
          .catch(() => console.error("Premier cell constructor alarm flush failed"));
      }

      // Configure Hibernatable WebSocket auto-response so ping/pong keepalives NEVER wake the DO ($0 CPU, ADR-0019 §1.1)!
      // Channel v2 uses JSON {"t":"ping"}/{"t":"pong"} (also set when `this.channels` initializes); legacy sockets use "ping"/"pong".
      if (typeof state.setWebSocketAutoResponse === "function") {
        const PairCtor = (globalThis as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown }).WebSocketRequestResponsePair;
        const [reqMsg, resMsg] = opts.channels ? ['{"t":"ping"}', '{"t":"pong"}'] : ["ping", "pong"];
        state.setWebSocketAutoResponse(PairCtor ? new PairCtor(reqMsg, resMsg) : { request: reqMsg, response: resMsg });
      }
    }

    // Keep only a successful verification for this instance. Do not retain the registry's key material.
    async #verifyBoot(): Promise<void> {
      if (!opts.tenantKeyRegistry) return;
      if (!this.#boot) {
        const runtime = this.runtime;
        this.#boot = runtime.coldBootSync().then(() => {
          if (runtime.isOperational()) runtime.syncAlarm();
        }).catch((err: unknown) => {
          this.#boot = undefined;
          throw err;
        });
      }
      await this.#boot;
    }

    /** Hosts that control admission themselves await this before serving traffic. */
    async ready(): Promise<void> {
      await this.#verifyBoot();
      this.runtime.assertOperational();
      await this.runtime.flushAlarms();
    }

    async #checkOperational(): Promise<Response | null> {
      try {
        await this.#verifyBoot();
        this.runtime.assertOperational();
        return null;
      } catch (err) {
        return operationalRefusal(err);
      }
    }

    /** Hibernatable WebSocket `channel` v2 hub (bounded SQLite ring buffer, Dual-Gate auth revocation, single-use tickets). */
    get channels(): PremierChannelHub {
      if (!this.#channels) {
        const cellId = this.state.id?.name ?? this.state.id?.toString() ?? "default";
        this.#channels = new PremierChannelHub({
          actorName: cellId,
          storage: this.runtime.storage,
          state: this.state,
          clock: this.#clock,
          authorizeSubscribe: opts.channels?.authorizeSubscribe,
          requiredAuthFields: opts.channels?.requiredAuthFields,
          onAuthRefresh: opts.channels?.onAuthRefresh,
          matchAuthzTag: opts.channels?.matchAuthzTag,
          maxActorRingBytes: opts.channels?.maxActorRingBytes,
          defaultMaxEvents: opts.channels?.defaultMaxEvents,
          defaultTtlMs: opts.channels?.defaultTtlMs,
        });
        this.runtime.attachChannelHub(this.#channels);
      }
      return this.#channels;
    }

    /** Cloudflare Hibernatable WebSockets `webSocketMessage` wake handler. */
    async webSocketMessage(ws: ChannelWebSocketLike, message: string | ArrayBuffer | Uint8Array): Promise<void> {
      await this.#verifyBoot();
      this.runtime.assertOperational();
      await this.channels.handleMessage(ws, message);
    }

    /** Cloudflare Hibernatable WebSockets `webSocketClose` handler. */
    webSocketClose(_ws: ChannelWebSocketLike, _code: number, _reason: string): void {
      // Attachments are automatically discarded by the platform on close.
    }

    /** The cell's storage, with Premier's tables ready. The first use initializes the runtime and schema. */
    get storage(): DoStorageAdapter {
      return this.runtime.storage;
    }

    /** The cell's runtime. The first use creates it: the schema is brought up to date and the alarm set from what storage says is pending. */
    get runtime(): PremierCellRuntime {
      if (!this.#runtime) {
        const cellId = this.state.id?.name ?? this.state.id?.toString() ?? "default";
        const jurisdiction = normalizeJurisdiction(this.state.id?.jurisdiction ?? opts.jurisdiction);
        const expectedBucketName =
          jurisdiction === "eu" ? "PREMIER_BLOBS_EU" : jurisdiction === "fedramp" ? "PREMIER_BLOBS_FEDRAMP" : "PREMIER_BLOBS";
        const explicitBucket = typeof opts.r2Bucket === "function" ? opts.r2Bucket(this.env) : opts.r2Bucket;
        const spilloverEncryption =
          typeof opts.spilloverEncryption === "function"
            ? opts.spilloverEncryption(this.env, { cellId, jurisdiction, bucketName: expectedBucketName })
            : opts.spilloverEncryption;
        if (spilloverEncryption && spilloverEncryption.bucketName !== expectedBucketName) {
          throw Object.assign(
            new Error(
              `PREMIER_E_JURISDICTION_BUCKET_MISMATCH: spilloverEncryption bucketName "${spilloverEncryption.bucketName}" does not match jurisdiction "${jurisdiction}" (expected "${expectedBucketName}")`,
            ),
            { code: "PREMIER_E_JURISDICTION_BUCKET_MISMATCH" },
          );
        }

        let blobStore: CheckpointBlobStore | undefined = opts.blobStore;
        if (!blobStore) {
          if (explicitBucket) {
            // ADR-0021 §2.2: never allow an explicit global PREMIER_BLOBS binding to be passed into an eu/fedramp cell.
            if (jurisdiction !== "global" && explicitBucket === this.env.PREMIER_BLOBS && this.env.PREMIER_BLOBS !== this.env[expectedBucketName]) {
              throw Object.assign(
                new Error(
                  `PREMIER_E_JURISDICTION_BUCKET_MISMATCH: jurisdiction "${jurisdiction}" refuses global PREMIER_BLOBS bucket (use "${expectedBucketName}")`,
                ),
                { code: "PREMIER_E_JURISDICTION_BUCKET_MISMATCH" },
              );
            }
            blobStore = createR2BlobStore(explicitBucket, {
              prefix: spilloverEncryption ? "" : (opts.r2Prefix ?? `premier/${cellId}/`),
              writeOnce: Boolean(spilloverEncryption),
            });
          } else if (jurisdiction !== "global") {
            // ADR-0007/0021 fail-closed jurisdictional bucket resolution: NEVER fall back to global PREMIER_BLOBS!
            try {
              const resolved = resolveJurisdictionalBucket(this.env, jurisdiction);
              blobStore = createR2BlobStore(resolved.bucket, {
                prefix: spilloverEncryption ? "" : (opts.r2Prefix ?? ""),
                writeOnce: Boolean(spilloverEncryption),
              });
            } catch (missingErr) {
              // Allow inline checkpoints to run, but fail-closed with PREMIER_E_JURISDICTION_BUCKET_MISSING on any spillover attempt.
              blobStore = {
                put: async () => { throw missingErr; },
                get: async () => { throw missingErr; },
                delete: async () => { throw missingErr; },
              };
            }
          } else if (this.env.PREMIER_BLOBS && typeof (this.env.PREMIER_BLOBS as R2BucketLike).put === "function") {
            blobStore = createR2BlobStore(this.env.PREMIER_BLOBS as R2BucketLike, {
              prefix: spilloverEncryption ? "" : (opts.r2Prefix ?? `premier/${cellId}/`),
              writeOnce: Boolean(spilloverEncryption),
            });
          }
        }

        const outboxDispatcher = opts.outboxDispatcher ?? opts.createOutboxDispatcher?.(this.env);
        const tenantId = typeof opts.tenantId === "function" ? opts.tenantId(cellId) : opts.tenantId ?? cellId;
        const tenantKeyRegistry = typeof opts.tenantKeyRegistry === "function"
          ? opts.tenantKeyRegistry(this.env, { tenantId, cellId, jurisdiction })
          : opts.tenantKeyRegistry;
        if (opts.tenantKeyRegistry && !tenantKeyRegistry) {
          throw Object.assign(new Error("Missing tenant registry binding"), { code: "PREMIER_E_KEY_REGISTRY_UNAVAILABLE" });
        }
        // Defense-in-depth (ADR-0017): separate read-only and read-write SQL-sandboxed storage adapters for Drizzle!
        const drizzleDb = opts.createDrizzleDb ? opts.createDrizzleDb(createGuardedDrizzleStorage(this.#storage, "write")) : undefined;
        const drizzleReadDb = opts.createDrizzleDb ? opts.createDrizzleDb(createGuardedDrizzleStorage(this.#storage, "read")) : undefined;
        this.#runtime = new PremierCellRuntime({
          storage: this.#storage,
          clock: this.#clock,
          secrets: { ...this.#secrets },
          maxBudgetNanos: opts.maxBudgetNanos,
          maxGenBudgetNanos: opts.maxGenBudgetNanos,
          replayKeyRing: opts.replayKeyRing,
          replayRecorder: opts.replayRecorder,
          capabilityInterceptor: opts.capabilityInterceptor,
          channelHub: this.#channels,
          blobStore,
          spilloverThresholdBytes: opts.spilloverThresholdBytes,
          maxSpilloverBytes: opts.maxSpilloverBytes,
          spilloverEncryption,
          compressCheckpoints: opts.compressCheckpoints,
          pitrSafeMode: opts.pitrSafeMode,
          doId: cellId,
          tenantId,
          tenantKeyRegistry,
          registryTimeoutMs: opts.registryTimeoutMs,
          jurisdiction,
          memoryLeaseTable: opts.memoryLeaseTable,
          maxExecutionSteps: opts.maxExecutionSteps,
          maxConsecutiveSameLabel: opts.maxConsecutiveSameLabel,
          maxSpilledBytesPerExecution: opts.maxSpilledBytesPerExecution,
          maxExecutionDurationMs: opts.maxExecutionDurationMs,
          alarmSpinLimit: opts.alarmSpinLimit,
          onLifecycleEvent: opts.onLifecycleEvent,
          lifecycleEvents: opts.lifecycleEvents,
          retentionMs: opts.retentionMs ?? DEFAULT_RETENTION_MS,
          outboxDispatcher,
          metering: opts.metering ? new TenantMeteringEngine({
            ...opts.metering,
            storage: this.#storage,
            tenantId,
            cellId,
            jurisdiction,
            now: () => this.#clock.now(),
          }) : undefined,
          upgradeLenses: opts.upgradeLenses,
          migrations: opts.migrations,
          repositories: opts.repositories,
          workflowSearch: opts.workflowSearch,
          drizzleDb,
          drizzleReadDb,
        });
        for (const wf of opts.workflows) this.#runtime.registerVersion(wf);
        try {
          for (const service of opts.alarmServices?.(this.#runtime, this.env) ?? []) this.#runtime.registerAlarmService(service);
        } catch (error) {
          this.#runtime = undefined;
          throw error;
        }
        // P1-7: Eagerly attach PremierChannelHub whenever `opts.channels` is configured so cold-waking DO alarms
        // always write `_premier_channel_log`, fan out `premier.compacted` to hibernated WebSockets, and sweep expiry.
        if (opts.channels && !this.#channels) {
          void this.channels;
        }
        // A cold start: sync the alarm ONLY when operational (quarantined RESTORED_PAUSED / SHREDDED cells must construct cleanly without arming alarms).
        if (this.#runtime.isOperational()) this.#runtime.syncAlarm();
      }
      return this.#runtime;
    }

    get alarms(): SingleAlarmMultiplexer {
      return (this.#alarms ??= new SingleAlarmMultiplexer(this.runtime.storage, () => this.runtime.syncAlarm()));
    }

    /** Attach a hibernatable WebSocket, checking the attachment against `MAX_WS_ATTACHMENT_BYTES` first, with `?afterSeq=N` replay. */
    acceptChannelSocket(
      ws: CloudflareWebSocketLike,
      channelName: string,
      attachment: Record<string, unknown> = {},
      afterSeq?: number,
      limit = 1000,
    ): void {
      this.runtime.assertOperational();
      const meta = { ...attachment, channelName };
      const encodedLen = new TextEncoder().encode(JSON.stringify(meta)).byteLength;
      if (encodedLen > MAX_WS_ATTACHMENT_BYTES) {
        throw Object.assign(
          new Error(`PREMIER_E_WS_ATTACHMENT_LIMIT: WebSocket attachment ${encodedLen} B exceeds the ${MAX_WS_ATTACHMENT_BYTES} B limit`),
          { code: "PREMIER_E_WS_ATTACHMENT_LIMIT" },
        );
      }
      this.state.acceptWebSocket?.(ws, [channelName]);
      ws.serializeAttachment(meta);

      if (typeof afterSeq === "number" && Number.isFinite(afterSeq)) {
        const missed = this.runtime.storage.all(
          // shortcut: the oldest `limit` missed messages only; a client further behind reconnects with the last seq it got.
          // P0 #13: never replay v2 scoped (`scope_hash != ''`) or tagged (`authz_tag IS NOT NULL`) events on legacy sockets!
          `SELECT seq, payload_cde FROM _premier_channel_log WHERE channel_name = ? AND scope_hash = '' AND authz_tag IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?`,
          [channelName, afterSeq, Math.max(0, Math.trunc(limit))],
        );
        for (const row of missed) {
          const payload = cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL");
          ws.send(toJson({ seq: Number(row.seq), channel: channelName, payload }));
        }
      }
    }

    /** Publish a durable sequenced message to a channel (persisted in SQLite + fanned out to hibernated sockets). */
    publishChannel(channelName: string, payload: unknown): number {
      this.runtime.assertOperational();
      const now = this.runtime.clock.now();
      const blob = cdeEncode(payload, "STORAGE_LOCAL");
      toJson(payload); // a payload that cannot be fanned out must not be committed: it would break every later replay
      let seq = 0;
      const storage = this.runtime.storage;
      storage.transactionSync(() => {
        storage.run(
          `INSERT INTO _premier_channel_log (channel_name, payload_cde, created_at_ms) VALUES (?, ?, ?)`,
          [channelName, blob, now],
        );
        const row = storage.get(`SELECT MAX(seq) AS seq FROM _premier_channel_log WHERE channel_name = ?`, [channelName]);
        seq = Number(row?.seq ?? 0);
      });
      const frame = toJson({ seq, channel: channelName, payload });
      for (const ws of this.state.getWebSockets?.(channelName) ?? []) {
        try {
          ws.send(frame);
        } catch {
          // A broken or closed WebSocket must not prevent delivery to remaining sockets.
        }
      }
      return seq;
    }

    async alarm(): Promise<void> {
      await this.#verifyBoot();
      this.runtime.assertOperational();
      const now = this.runtime.clock.now();
      if (opts.onTimer) {
        await this.alarms.drainDueAsync(now, (timer) => opts.onTimer!(timer, this.runtime));
      } else {
        const due = this.storage.all(`SELECT timer_id FROM _premier_timers WHERE fired = 0 AND due_at_ms <= ?`, [now]);
        if (due.length) {
          console.warn(`Premier: ${due.length} due timer(s) dropped, no onTimer handler: ${due.map((r) => String(r.timer_id)).join(", ")}`);
          this.storage.transactionSync(() => {
            this.storage.run(`UPDATE _premier_timers SET fired = 1 WHERE fired = 0 AND due_at_ms <= ?`, [now]);
          });
        }
      }
      await this.runtime.alarm();
      this.#channels?.sweepExpired();
      this.storage.transactionSync(() => {
        this.storage.run(`DELETE FROM _premier_timers WHERE fired = 1 AND due_at_ms < ?`, [now - 86_400_000]);
        this.storage.run(`DELETE FROM _premier_idempotency WHERE expires_at_ms <= ?`, [now]);
        this.storage.run(`DELETE FROM _premier_rpc_nonces WHERE expires_at_ms <= ?`, [now]);
        this.storage.run(`DELETE FROM _premier_channel_tickets WHERE expires_at_ms <= ?`, [now]);
        this.storage.run(`DELETE FROM _premier_revoked_sessions WHERE expires_at_ms <= ?`, [now]);
      });
      // The runtime alarm applies retention once, when due. Also flush its spill deletions.
      await this.runtime.flushAlarms?.();
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      // Stateless Tier-2 streaming route: `/__premier/stream` & `/__premier/stream/*` (ADR-0019 §1.2)
      if (opts.streams && (url.pathname === "/__premier/stream" || url.pathname.startsWith("/__premier/stream/"))) {
        const refused = await this.#checkOperational();
        if (refused) return refused;
        if (!this.#streamHandler) this.#streamHandler = createPremierStreamHandler(opts.streams);
        return this.#streamHandler.fetch(request);
      }
      // MCP Server v2 routes + RFC 9728 Protected Resource metadata (ADR-0020 §1)
      if (opts.mcp) {
        if (!this.#mcpHandlers) {
          const list = Array.isArray(opts.mcp) ? opts.mcp : [opts.mcp];
          this.#mcpHandlers = list.map((m) => {
            const h = createPremierMcpHandler(m.server, m.options);
            return { mountPath: h.catalog.mountPath, handler: h };
          });
        }
        const normPath = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
        for (let i = 0; i < this.#mcpHandlers.length; i++) {
          const entry = this.#mcpHandlers[i];
          const wellKnownScoped = `/.well-known/oauth-protected-resource${entry.mountPath}`;
          if (
            normPath === entry.mountPath ||
            normPath === wellKnownScoped ||
            (normPath === "/.well-known/oauth-protected-resource" && i === 0)
          ) {
            const refused = await this.#checkOperational();
            if (refused) return refused;
            return entry.handler.fetch(request);
          }
        }
      }
      // Hibernatable WS channel ticket endpoint: `POST /__premier/ch-ticket` (Zero-JWT-in-URL, ADR-0019 §1.1)
      if (url.pathname.endsWith("/__premier/ch-ticket") && request.method === "POST") {
        const opErr = await this.#checkOperational();
        if (opErr) return opErr;
        if (!opts.channels?.authenticate) {
          return refuse(403, "PREMIER_E_CHANNEL_AUTH_REQUIRED", "Channel authentication is not configured");
        }
        const auth = await opts.channels.authenticate(request, this.env);
        if (!auth) return refuse(401, "PREMIER_E_UNAUTHORIZED", "Channel ticket authentication failed");
        const boundActorId = this.state.id?.name ?? this.state.id?.toString() ?? "default";
        let actorKind = "cell";
        try {
          const text = await request.text();
          if (text) {
            const body = JSON.parse(text) as { actorKind?: unknown; actorId?: unknown };
            if (typeof body.actorKind === "string" && body.actorKind) actorKind = body.actorKind;
            // Ticket actorId MUST match this DO's own identity; refuse attempts to mint a ticket for another actorId!
            if (typeof body.actorId === "string" && body.actorId && body.actorId !== boundActorId) {
              return refuse(403, "PREMIER_E_CHANNEL_ACTOR_MISMATCH", `Ticket actorId "${body.actorId}" does not match this cell "${boundActorId}"`);
            }
          }
        } catch {
          return refuse(400, "PREMIER_E_CHANNEL_BODY", "Malformed JSON body for channel ticket request");
        }
        try {
          const minted = await this.channels.mintTicket(actorKind, boundActorId, auth);
          return new Response(JSON.stringify(minted), { status: 200, headers: { "content-type": "application/json" } });
        } catch (err) {
          return refuse(401, (err as { code?: string }).code === "PREMIER_E_UNAUTHORIZED"
            ? "PREMIER_E_UNAUTHORIZED" : "PREMIER_E_AUTH_EXPIRED", (err as Error).message);
        }
      }
      // Dual-Gate immediate session revocation endpoint: `POST /__premier/ch-revoke` (ADR-0019 §1.1)
      if (url.pathname.endsWith("/__premier/ch-revoke") && request.method === "POST") {
        const opErr = await this.#checkOperational();
        if (opErr) return opErr;
        if (!opts.channels?.authenticate) {
          return refuse(403, "PREMIER_E_CHANNEL_AUTH_REQUIRED", "Channel authentication is not configured");
        }
        const auth = await opts.channels.authenticate(request, this.env);
        if (!auth) return refuse(401, "PREMIER_E_UNAUTHORIZED", "Channel revoke authentication failed");
        let targetSid = auth.sessionId;
        let ttlMs: number | undefined;
        try {
          const text = await request.text();
          if (text) {
            const body = JSON.parse(text) as { sessionId?: unknown; ttlMs?: unknown };
            if (typeof body.sessionId === "string" && body.sessionId) targetSid = body.sessionId;
            if (typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs)) {
              ttlMs = Math.max(1_000, Math.min(86_400_000, Math.trunc(body.ttlMs)));
            }
          }
        } catch {
          return refuse(400, "PREMIER_E_CHANNEL_BODY", "Malformed JSON body for channel revoke request");
        }
        // N2: callers may ONLY revoke their own session unless `canRevokeSession` explicitly authorizes revoking another!
        if (targetSid !== auth.sessionId) {
          let allowed = false;
          if (opts.channels.canRevokeSession) {
            try {
              allowed = (await opts.channels.canRevokeSession(auth, targetSid)) === true;
            } catch {
              allowed = false;
            }
          }
          if (!allowed) {
            return refuse(403, "PREMIER_E_FORBIDDEN", "Caller is not authorized to revoke another session");
          }
        }
        const closed = this.channels.revokeSession(targetSid, ttlMs);
        return new Response(JSON.stringify({ revoked: targetSid, closed }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // Hibernatable WS channel upgrade: `GET /__premier/ch/<actorKind>/<actorId>?v=2&codec=json|cde`
      const chMatch = /\/__premier\/ch\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (chMatch && request.method === "GET") {
        const opErr = await this.#checkOperational();
        if (opErr) return opErr;
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return new Response("Expected WebSocket upgrade", { status: 426 });
        }
        // CSWSH protection: fail closed when Origin is missing or not explicitly allowed (defaults to same-origin when allowedOrigins is omitted/empty).
        const origin = request.headers.get("origin");
        const allowedOrigins = opts.channels?.allowedOrigins;
        const effectiveOrigins = allowedOrigins && allowedOrigins.length > 0 ? allowedOrigins : [url.origin];
        if (!origin || !effectiveOrigins.includes(origin)) {
          return refuse(403, "PREMIER_E_ORIGIN_FORBIDDEN", `Origin "${origin ?? "<missing>"}" is not allowed for channel upgrades`);
        }
        let actorKind: string;
        let actorId: string;
        try {
          actorKind = decodeURIComponent(chMatch[1]);
          actorId = decodeURIComponent(chMatch[2]);
        } catch {
          return refuse(400, "PREMIER_E_CHANNEL_PATH", "Malformed percent-encoding in channel path");
        }
        const boundActorId = this.state.id?.name ?? this.state.id?.toString() ?? "default";
        if (actorId !== boundActorId) {
          return refuse(403, "PREMIER_E_CHANNEL_ACTOR_MISMATCH", `Channel path actorId "${actorId}" does not match this cell "${boundActorId}"`);
        }
        const ticket = url.searchParams.get("ticket");
        let auth: ChannelAuthContext | null = null;
        if (ticket) {
          auth = await this.channels.redeemTicket(ticket, actorKind, actorId);
        } else if (opts.channels?.authenticate) {
          auth = await opts.channels.authenticate(request, this.env);
        }
        if (!auth) return refuse(401, "PREMIER_E_UNAUTHORIZED", "Channel upgrade authentication failed");
        const WsPairCtor = (globalThis as unknown as { WebSocketPair?: new () => { 0: WebSocket; 1: ChannelWebSocketLike } }).WebSocketPair;
        if (!WsPairCtor) {
          return refuse(501, "PREMIER_E_WS_UNAVAILABLE", "WebSocketPair unavailable in this runtime");
        }
        const pair = new WsPairCtor();
        const codec = url.searchParams.get("codec") === "cde" ? "cde" : "json";
        try {
          this.channels.acceptConnection(pair[1], auth, { codec });
        } catch (err) {
          return refuse(401, "PREMIER_E_CHANNEL_REJECTED", (err as Error).message);
        }
        const proto = codec === "cde" ? "premier.v2.cde" : "premier.v2.json";
        const headers: Record<string, string> = {};
        if (request.headers.get("sec-websocket-protocol")?.includes(proto)) headers["sec-websocket-protocol"] = proto;
        return new Response(null, { status: 101, webSocket: pair[0], headers } as ResponseInit & { webSocket: WebSocket });
      }

      const isRpcPath = url.pathname.endsWith(withLeadingSlash(opts.rpcPath ?? RPC_PATH));
      if (isRpcPath && request.method === "OPTIONS" && opts.cors) return rpcResponse(new Response(null, { status: 204 }), request, opts.cors);
      if (!isRpcPath || request.method !== "POST") return new Response("Not Found", { status: 404 });
      // The caller's trace, continued (a new span in it), or a new trace: executions this request starts report into it.
      const traceparent = formatTraceparent(createTraceContext(parseTraceparent(request.headers.get("traceparent"))));
      const res = await this.#serveRpc(request, traceparent);
      // Not `this.runtime`: a refused request must not create the schema.
      await this.#runtime?.flushAlarms?.();
      const out = rpcResponse(res, request, opts.cors);
      out.headers.set("traceparent", traceparent);
      return out;
    }

    async #serveRpc(request: Request, traceparent: string): Promise<Response> {
      const cellId = this.state.id?.name ?? this.state.id?.toString();
      let read: Awaited<ReturnType<typeof readRpcBody>>;
      try {
        read = await readRpcBody(
          request,
          opts.dangerouslyAllowUnauthenticatedRpc
            ? null
            : {
                keyRing: this.#rpcKeyRing,
                // The signature must name this Durable Object itself, never a header the caller chose.
                cellId,
                nowMs: this.#clock.now(),
                // Reached only with a valid signature, so this is where an authenticated request first touches storage.
                checkAndRecordNonce: async (nonce, expiresAtMs) => {
                  await this.#verifyBoot();
                  this.runtime.assertOperational();
                  const storage = this.runtime.storage;
                  return storage.transactionSync(() => {
                    storage.run(`DELETE FROM _premier_rpc_nonces WHERE expires_at_ms < ?`, [this.#clock.now()]);
                    if (storage.get(`SELECT 1 AS ok FROM _premier_rpc_nonces WHERE nonce = ?`, [nonce])) return false;
                    storage.run(`INSERT INTO _premier_rpc_nonces (nonce, expires_at_ms) VALUES (?, ?)`, [nonce, expiresAtMs]);
                    return true;
                  });
                },
              },
          opts.maxRpcBodyBytes ?? opts.maxBodyBytes ?? DEFAULT_MAX_RPC_BODY_BYTES,
        );
      } catch (err) {
        return operationalRefusal(err);
      }
      if (read instanceof Response) return read;
      if (opts.dangerouslyAllowUnauthenticatedRpc && opts.tenantKeyRegistry) {
        const refused = await this.#checkOperational();
        if (refused) return refused;
      }
      const { body: rawBody, kid: keyId } = read;

      const isCde = RPC_CONTENT_TYPE.exec(request.headers.get("content-type") ?? "")?.[1]?.toLowerCase() === "premier-cde";
      const maxBatchCalls = opts.rpcLimits?.maxBatchCalls ?? MAX_RPC_BATCH_CALLS;
      const explicitMaxJsonDepth = opts.rpcLimits?.maxJsonDepth;
      const redactErrors = opts.rpcLimits?.redactErrors === true;
      let batch: RpcBatchItem[];
      try {
        const parsed: unknown = isCde ? cdeDecode(rawBody, "WIRE_EXTERNAL") : JSON.parse(new TextDecoder().decode(rawBody));
        // Enforce `maxJsonDepth` on BOTH JSON and CDE payloads!
        if (explicitMaxJsonDepth !== undefined) assertJsonDepth(parsed, explicitMaxJsonDepth);
        if (!Array.isArray(parsed) || !parsed.every((c) => c !== null && typeof c === "object" && typeof (c as RpcBatchItem).method === "string")) {
          throw new Error("expected an array of { id, method, args }");
        }
        batch = parsed as RpcBatchItem[];
        for (const item of batch) TRACE.set(item, traceparent);
        const ids = new Set(batch.map((c) => c.id));
        if (ids.size !== batch.length || !batch.every((c) => typeof c.id === "string" || Number.isFinite(c.id))) {
          throw new Error("every call needs its own string or number id");
        }
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
          ? String((err as { code: string }).code)
          : "PREMIER_E_RPC_BODY";
        return refuse(400, code, `Malformed RPC batch: ${(err as Error).message}`);
      }
      if (batch.length > maxBatchCalls) {
        return refuse(400, "PREMIER_E_RPC_BATCH_TOO_LARGE", `An RPC request carries at most ${maxBatchCalls} calls, this one has ${batch.length}; none of them ran`);
      }

      const encodeResponse = (v: unknown): Uint8Array<ArrayBuffer> => {
        const bytes = isCde ? cdeEncode(v, "WIRE_EXTERNAL") : new TextEncoder().encode(JSON.stringify(v));
        const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        out.set(bytes);
        return out;
      };
      // Check that the wrapped response item can be encoded for this transport; for keyed JSON calls, also normalize
      // to the JSON value so the first caller and a stored replay always see identical bytes.
      const prepareResult = (id: string | number, value: unknown, keyed: boolean): unknown => {
        if (isCde) {
          cdeEncode([{ id, ok: true, result: value }], "WIRE_EXTERNAL");
          return value;
        }
        const encoded = JSON.stringify({ id, ok: true, result: value });
        return keyed ? (JSON.parse(encoded) as { result?: unknown }).result : value;
      };
      const forbidden = new Set<RpcBatchItem>();
      const deferredAuth = new Set<RpcBatchItem>();
      if (opts.authorize) {
        for (const item of batch) {
          // Pipelined items carrying `$premierPipeRef` are authorized ONCE after refs resolve so auth rules see real arguments!
          if (hasPipeRef(item.args)) {
            deferredAuth.add(item);
            continue;
          }
          let allowed = false;
          try {
            const a = item.method.startsWith("premier.") && item.args !== null && typeof item.args === "object" ? (item.args as Record<string, unknown>) : {};
            const executionId = typeof a.executionId === "string" ? a.executionId : undefined;
            const workflow = typeof a.workflow === "string" ? a.workflow : undefined;
            allowed = (await opts.authorize({ cellId: cellId ?? "", method: item.method, keyId, request, args: item.args, executionId, workflow })) === true;
          } catch (err) {
            console.error(`Premier RPC: authorize threw for "${item.method}"`, err);
          }
          if (!allowed) forbidden.add(item);
        }
        if (batch.length && deferredAuth.size === 0 && forbidden.size === batch.length) {
          return refuse(403, "PREMIER_E_FORBIDDEN", "None of these calls is allowed for this caller");
        }
      }

      const results: RpcBatchResult[] = [];
      const resolvedById = new Map<string | number, RpcOutcome>();
      for (const item of batch) {
        let outcome: RpcOutcome;
        let thrownErr: unknown = undefined;
        let hadThrow = false;
        try {
          if (forbidden.has(item)) throw rpcError("PREMIER_E_FORBIDDEN", `This caller may not call "${item.method}"`);
          // Resolve any 1-RTT HTTP batch promise-pipelined `$premierPipeRef` arguments against earlier calls in this batch!
          const resolvedArgs = resolvePipeRefs(item.args, resolvedById);
          // Re-check depth AFTER pipe ref substitution so splicing deep upstream results cannot bypass depth caps!
          if (resolvedArgs !== item.args) {
            if (explicitMaxJsonDepth !== undefined) assertJsonDepth(resolvedArgs, explicitMaxJsonDepth);
            else assertJsonDepth(resolvedArgs, MAX_ARG_DEPTH, 0, "PREMIER_E_RPC_ARGS");
          }
          const resolvedItem = resolvedArgs === item.args ? item : { ...item, args: resolvedArgs };
          if (resolvedItem !== item) TRACE.set(resolvedItem, traceparent);
          if (deferredAuth.has(item) && opts.authorize) {
            let allowed = false;
            try {
              const a =
                resolvedItem.method.startsWith("premier.") && resolvedArgs !== null && typeof resolvedArgs === "object"
                  ? (resolvedArgs as Record<string, unknown>)
                  : {};
              const executionId = typeof a.executionId === "string" ? a.executionId : undefined;
              const workflow = typeof a.workflow === "string" ? a.workflow : undefined;
              allowed =
                (await opts.authorize({ cellId: cellId ?? "", method: resolvedItem.method, keyId, request, args: resolvedArgs, executionId, workflow })) === true;
            } catch (err) {
              console.error(`Premier RPC: authorize threw for "${resolvedItem.method}"`, err);
            }
            if (!allowed) throw rpcError("PREMIER_E_FORBIDDEN", `This caller may not call "${resolvedItem.method}"`);
          }
          outcome = await this.#callOnce(resolvedItem, prepareResult);
        } catch (err) {
          hadThrow = true;
          thrownErr = err;
          outcome = failureOf(err, this.#scrub);
        }
        if (redactErrors && !outcome.ok) {
          const trusted = hadThrow ? isTrustedPremierError(thrownErr) : outcome.trusted === true;
          if (!trusted) {
            const correlationId = crypto.randomUUID();
            console.error(`Premier RPC: redacted error (${correlationId})`, hadThrow ? thrownErr : outcome.error);
            outcome = {
              ok: false,
              error: { code: "PREMIER_E_INTERNAL", message: "Internal error", correlationId },
            };
          }
        }
        // Wire-normalize successful results before storing in `resolvedById` so `toJSON()` hides private fields
        // AND downstream ref extraction sees an isolated wire copy (P0 #7 & P0 #8)!
        if (outcome.ok) {
          let wireResult: unknown = outcome.result;
          try {
            if (isCde) {
              wireResult = cdeDecode(cdeEncode(outcome.result, "WIRE_EXTERNAL"), "WIRE_EXTERNAL");
            } else if (outcome.result !== undefined) {
              const json = JSON.stringify(outcome.result);
              wireResult = json === undefined ? undefined : JSON.parse(json);
            }
          } catch {
            wireResult = outcome.result;
          }
          resolvedById.set(item.id, { ok: true, result: wireResult });
        } else {
          resolvedById.set(item.id, outcome);
        }
        const cleanOutcome: RpcOutcome = outcome.ok ? { ok: true, result: outcome.result } : { ok: false, error: outcome.error };
        results.push({ id: item.id, ...cleanOutcome });
      }

      try {
        return new Response(encodeResponse(results), {
          status: 200,
          headers: { "content-type": isCde ? "application/premier-cde" : "application/json" },
        });
      } catch (err) {
        // Each result fits on its own but the batch does not (the wire profile caps its size); every keyed call is already recorded.
        return refuse(500, "PREMIER_E_RPC_RESPONSE", `Every call in the batch ran, but the response could not be encoded: ${(err as Error).message}`);
      }
    }

    /** Run one call. With an `idempotencyKey` it runs once: a repeat gets the first call's outcome, also while that call is still running. */
    async #callOnce(item: RpcBatchItem, prepareResult: (id: string | number, value: unknown, keyed: boolean) => unknown): Promise<RpcOutcome> {
      this.runtime.assertOperational();
      const key: unknown = item.idempotencyKey;
      const custom = this.#custom(item.method);
      if (custom) assertSafeArgs(item.method, item.args);
      if (key == null) return (await this.#run(item, prepareResult, false)).outcome;
      if (typeof key !== "string" || !key || key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
        throw rpcError("PREMIER_E_RPC_ARGS", `The idempotencyKey of "${item.method}" must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_CHARS} characters`);
      }
      // What the key stands for: the method and its arguments, in the codec's canonical sorted-key bytes.
      let argBytes: Uint8Array;
      try {
        // Older hashes conflated omitted and null. Neither can safely replay that
        // ambiguous result. Keep the original tuple for all other argument values.
        argBytes = cdeEncode(item.args == null ? [item.method, null, item.args === null] : [item.method, item.args], "WIRE_SANDBOX");
      } catch (err) {
        throw rpcError("PREMIER_E_RPC_ARGS", `The arguments of "${item.method}" cannot be fingerprinted for idempotencyKey "${key}": ${(err as Error).message}`);
      }
      const fingerprint = await sha256Hex(argBytes);
      const reused = (): Error =>
        rpcError("PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED", `idempotencyKey "${key}" was already used for a different method or different arguments; "${item.method}" did not run`);

      // Nothing awaits between these look-ups and the Map entry below, so two requests cannot both find the key unused.
      const running = this.#inFlight.get(key);
      if (running) {
        if (running.fingerprint !== fingerprint) throw reused();
        return running.outcome;
      }
      const storage = this.runtime.storage;
      const done = storage.get(`SELECT method, args_hash, result_cde FROM _premier_idempotency WHERE idempotency_key = ? AND expires_at_ms > ?`, [key, this.#clock.now()]);
      let resume = false;
      if (done) {
        // A row written before the arguments were recorded has only its method to compare.
        if (done.method !== item.method || (done.args_hash != null && done.args_hash !== fingerprint)) throw reused();
        const stored = cdeDecode(new Uint8Array(done.result_cde as ArrayLike<number>), "STORAGE_LOCAL") as RpcOutcome & { pending?: boolean };
        if (!stored.pending) return stored;
        // The cell stopped between claiming the key and recording the outcome. A method of your own may have had its effect.
        if (custom || !RESUMABLE.has(item.method)) {
          throw rpcError("PREMIER_E_RPC_OUTCOME_UNKNOWN", `"${item.method}" was cut off under idempotencyKey "${key}"; it may or may not have taken effect and is not run again`);
        }
        resume = true;
      }
      const remember = (value: unknown): void => {
        const now = this.#clock.now();
        const blob = cdeEncode(value, "STORAGE_LOCAL");
        storage.transactionSync(() => {
          storage.run(`DELETE FROM _premier_idempotency WHERE expires_at_ms <= ?`, [now]);
          storage.run(
            `INSERT OR REPLACE INTO _premier_idempotency (idempotency_key, method, args_hash, result_cde, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
            [key, item.method, fingerprint, blob, now, now + 86_400_000],
          );
        });
      };
      const outcome = this.#run(item, prepareResult, true, () => remember({ pending: true }), resume)
        .then(({ outcome, record }) => {
          if (record) remember(outcome);
          return outcome;
        })
        .finally(() => this.#inFlight.delete(key));
      this.#inFlight.set(key, { fingerprint, outcome });
      return outcome;
    }

    #custom(method: string) {
      return opts.methods && Object.hasOwn(opts.methods, method) ? opts.methods[method] : undefined;
    }

    /** Dispatch one call. `record` is false only when it was refused before it could have had any effect. */
    async #run(
      item: RpcBatchItem,
      prepareResult: (id: string | number, value: unknown, keyed: boolean) => unknown,
      keyed: boolean,
      claim?: () => void,
      resume = false,
    ): Promise<{ outcome: RpcOutcome; record: boolean }> {
      let value: unknown;
      try {
        this.runtime.assertOperational();
        value = await this.#dispatchRpcMethod(item.method, item.args, claim, resume, TRACE.get(item));
      } catch (err) {
        const outcome = failureOf(err, this.#scrub);
        const code = String(outcome.error?.code);
        const builtIn = !this.#custom(item.method);
        const isOpRefusal =
          code === "PREMIER_E_RESTORED_PAUSED" ||
          code === "PREMIER_E_TENANT_SHREDDED" ||
          code === "PREMIER_E_KEY_REGISTRY_UNAVAILABLE";
        // A method that threw may have had its effect first: the failure is the outcome, and a repeat does not run it again.
        // Refusals before any effect (including operational quarantine/shred) are NEVER cached in `_premier_idempotency`.
        return { outcome, record: !(isOpRefusal || (builtIn && REFUSED_BEFORE_ANY_EFFECT.has(code))) };
      }
      // The method ran. Its outcome is recorded even when the result cannot be sent or stored, so a repeat never runs it again.
      try {
        const normalized = prepareResult(item.id, value, keyed);
        const outcome: RpcOutcome = { ok: true, result: normalized };
        if (keyed) cdeEncode(outcome, "STORAGE_LOCAL");
        return { outcome, record: true };
      } catch (err) {
        const message = `"${item.method}" ran, but its result cannot be sent back: ${(err as Error).message}`;
        return { outcome: { ok: false, error: { code: "PREMIER_E_RPC_RESULT", message }, trusted: true }, record: true };
      }
    }

    /** `claim` marks the call as started; `resume` means its effect already committed with that claim. */
    async #dispatchRpcMethod(method: string, args: unknown, claim?: () => void, resume = false, traceparent?: string): Promise<unknown> {
      const custom = this.#custom(method);
      if (custom) {
        claim?.();
        return await custom(args, this.runtime);
      }
      const a = (args ?? {}) as Record<string, unknown>;
      const str = (key: string): string => {
        const v = a[key];
        if (typeof v !== "string" || !v) throw rpcError("PREMIER_E_RPC_ARGS", `${method} needs a string "${key}"`);
        if (key === "executionId" && BAD_EXECUTION_ID.test(v)) {
          throw rpcError("PREMIER_E_RPC_ARGS", `${method}: "executionId" may not contain "..", "/", "\\" or NUL`);
        }
        return v;
      };
      // The effect and the claim commit together, so a crash leaves both or neither.
      const apply = (effect: () => void): void => {
        this.runtime.storage.transactionSync(() => {
          // Untyped callers may omit workflow. Typed handles bind the expected name to the mutation.
          if ((method === "premier.deliverEvent" || method === "premier.cancel") && Object.hasOwn(a, "workflow")) {
            const name = str("workflow");
            const row = this.runtime.storage.get("SELECT durable_name FROM _premier_executions WHERE execution_id = ?", [str("executionId")]);
            if (!row) throw rpcError("PREMIER_E_EXECUTION_NOT_FOUND", "Execution not found");
            if (row.durable_name !== name) throw rpcError("PREMIER_E_WORKFLOW_MISMATCH", "Execution belongs to another workflow");
          }
          if (resume) return;
          effect();
          claim?.();
        });
      };
      if (method === "premier.start") {
        const execId = str("executionId");
        const name = str("workflow");
        apply(() => {
          const wf = this.runtime.workflows.get(name);
          if (!wf) throw rpcError("PREMIER_E_UNKNOWN_WORKFLOW", `Unknown workflow: ${name}`);
          this.runtime.startExecution(execId, wf, a.input, { traceparent });
        });
        return await this.runtime.driveTurn(execId);
      }
      if (method === "premier.deliverEvent") {
        const execId = str("executionId");
        const eventName = str("eventName");
        // A crash can leave the claim pending after the event and terminal
        // receipt committed together. A second turn would charge another wake.
        if (resume) {
          const saved = await this.runtime.getExecutionStateAsync(execId);
          // A different execution path may have finished with detached work to recover.
          if (saved?.status === "COMPLETED" && !this.runtime.storage.get(
            "SELECT 1 FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER' LIMIT 1", [execId],
          )) return saved;
        }
        let completed: ExecutionSnapshot | undefined;
        apply(() => { completed = this.runtime.dispatchEvent(execId, eventName, a.payload).completed; });
        if (completed) return completed;
        return await this.runtime.driveTurn(execId);
      }
      if (method === "premier.cancel") {
        const execId = str("executionId");
        const force = a.force === true;
        apply(() => this.runtime.requestCancel(execId, { force }));
        return await this.runtime.driveTurn(execId);
      }
      if (method === "premier.status") {
        return await this.runtime.getExecutionStateAsync(str("executionId"));
      }
      if (opts.enableAdminMethods) {
        if (method === "premier.list") return this.runtime.listExecutions(a as { status?: string; limit?: number; cursor?: string });
        if (method === "premier.inspect") return this.runtime.inspectExecution(str("executionId"));
        if (method === "premier.prune") {
          if (!Number.isFinite(a.olderThanMs)) throw rpcError("PREMIER_E_RPC_ARGS", `${method} needs a number "olderThanMs" (epoch ms)`);
          return { pruned: await this.runtime.pruneTerminalExecutionsAsync(a.olderThanMs as number) };
        }
        if (method === "premier.retryCompensations") {
          const execId = str("executionId");
          apply(() => this.runtime.retryFailedCompensations(execId));
          return await this.runtime.driveTurn(execId);
        }
      }
      throw rpcError("PREMIER_E_RPC_METHOD", `Unknown Premier RPC method: ${method}`);
    }
  };
}

export interface PremierWorkerHandlerOptions {
  cellBindingName: string;
  resolveCellKey?: (req: Request) => string;
  /** Resolve jurisdictional routing (`"global" | "eu" | "fedramp"`) so the Worker routes via `ns.jurisdiction(j)` (ADR-0021). */
  resolveJurisdiction?: (req: Request) => Jurisdiction | undefined;
  rpcKeyRing?: KeyRingOption;
  /** As on the cell class: the largest RPC body read, in bytes (default 1 MiB). */
  maxRpcBodyBytes?: number;
  /** Alias for `maxRpcBodyBytes`. */
  maxBodyBytes?: number;
  clock?: { now(): number };
  /** As on the cell class (default "/_premier/rpc"). */
  rpcPath?: string;
  cors?: PremierCorsOptions;
  /**
   * Forward every request to the cell named by `x-premier-cell` without checking it here (the cell still checks its own
   * signature unless it, too, sets this). Without it and without `rpcKeyRing`, RPC requests are answered 401.
   */
  dangerouslyAllowUnauthenticatedRpc?: boolean;
  /** Paths other than the RPC path are answered 404 unless this forwards them to the "default" cell, unsigned. */
  allowUnauthenticatedPaths?: boolean;
  /** Answers every request that is not for the RPC path; the handler reaches no Durable Object for it. */
  onRequest?: (request: Request, env: Record<string, unknown>) => Response | Promise<Response>;
  /** Optional Tier-2 stateless streaming handler (`/__premier/stream`, `/__premier/stream/*`, ADR-0019 §1.2). */
  streams?: PremierStreamHandlerOptions;
  /** Optional stateless MCP Server v2 handler(s) (`premier.mcp(...)`, ADR-0020 §1). */
  mcp?:
    | { readonly server: McpServerDefinition; readonly options: CreatePremierMcpHandlerOptions }
    | readonly { readonly server: McpServerDefinition; readonly options: CreatePremierMcpHandlerOptions }[];
}

/**
 * Create a Worker `fetch` handler that forwards the request to the cell (Durable Object) named by `resolveCellKey`,
 * or by the `x-premier-cell` header, or "default".
 *
 * Pass the cell class's `rpcKeyRing`. An RPC request is then checked here, before any Durable Object is reached: its
 * auth headers, its size, and its signature for the cell it names. A request that fails is answered here and creates
 * nothing. (The cell checks again, and it alone can refuse a replayed nonce.) Without `rpcKeyRing` the handler fails
 * closed: RPC requests are answered 401 PREMIER_E_RPC_AUTH_REQUIRED and reach no Durable Object, unless
 * `dangerouslyAllowUnauthenticatedRpc` says to forward them unchecked.
 */
export function createPremierWorkerHandler(opts: PremierWorkerHandlerOptions) {
  const streamHandler = opts.streams ? createPremierStreamHandler(opts.streams) : undefined;
  const mcpHandlers = opts.mcp
    ? (Array.isArray(opts.mcp) ? opts.mcp : [opts.mcp]).map((m) => {
        const h = createPremierMcpHandler(m.server, m.options);
        return { mountPath: h.catalog.mountPath, handler: h };
      })
    : undefined;
  return {
    async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
      const reqUrl = new URL(request.url);
      if (streamHandler && (reqUrl.pathname === "/__premier/stream" || reqUrl.pathname.startsWith("/__premier/stream/"))) {
        return streamHandler.fetch(request);
      }
      if (mcpHandlers) {
        const normPath =
          reqUrl.pathname.length > 1 && reqUrl.pathname.endsWith("/")
            ? reqUrl.pathname.slice(0, -1)
            : reqUrl.pathname;
        for (let i = 0; i < mcpHandlers.length; i++) {
          const entry = mcpHandlers[i];
          const wellKnownScoped = `/.well-known/oauth-protected-resource${entry.mountPath}`;
          if (
            normPath === entry.mountPath ||
            normPath === wellKnownScoped ||
            (normPath === "/.well-known/oauth-protected-resource" && i === 0)
          ) {
            return entry.handler.fetch(request);
          }
        }
      }
      const ns = env[opts.cellBindingName] as {
        idFromName(name: string): unknown;
        get(id: unknown): { fetch(req: Request): Promise<Response> };
        jurisdiction?(j: string): { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } };
      } | undefined;
      if (!ns) {
        return new Response(`Missing DO binding "${opts.cellBindingName}"`, { status: 500 });
      }
      const checked = !opts.dangerouslyAllowUnauthenticatedRpc;
      const isRpcPath = new URL(request.url).pathname.endsWith(withLeadingSlash(opts.rpcPath ?? RPC_PATH));
      if (!isRpcPath) {
        if (opts.onRequest) return opts.onRequest(request, env);
        if (checked && !opts.allowUnauthenticatedPaths) return new Response("Not Found", { status: 404 });
      }
      if (isRpcPath && request.method === "OPTIONS" && opts.cors) return rpcResponse(new Response(null, { status: 204 }), request, opts.cors);
      const isRpc = isRpcPath && request.method === "POST";
      // Non-POST requests to the RPC path always 404 on the cell; refuse them here so an unsigned caller cannot instantiate a cell.
      if (checked && isRpcPath && !isRpc) return new Response("Not Found", { status: 404 });
      // With a key ring, only a request that goes on to prove it holds the key picks its cell by header.
      const key = opts.resolveCellKey ? opts.resolveCellKey(request) : (((isRpc || !checked) && request.headers.get("x-premier-cell")) || "default");
      const rawJurisdiction = opts.resolveJurisdiction?.(request);
      let jurisdiction: Jurisdiction;
      try {
        jurisdiction = normalizeJurisdiction(rawJurisdiction);
      } catch (err) {
        return rpcResponse(refuse(400, "PREMIER_E_CDE_UNKNOWN_JURISDICTION", (err as Error).message), request, opts.cors);
      }
      const forward = async (req: Request): Promise<Response> => {
        let targetNs = ns;
        if (jurisdiction !== "global") {
          if (typeof ns.jurisdiction !== "function") {
            return rpcResponse(
              refuse(500, "PREMIER_E_JURISDICTION_UNSUPPORTED", `DO binding "${opts.cellBindingName}" does not support jurisdiction("${jurisdiction}")`),
              request,
              opts.cors,
            );
          }
          targetNs = ns.jurisdiction(jurisdiction);
        }
        const res = await targetNs.get(targetNs.idFromName(key)).fetch(req);
        return isRpc ? rpcResponse(res, request, opts.cors) : res;
      };
      if (!checked || !isRpc) return forward(request);

      const read = await readRpcBody(
        request,
        {
          keyRing: typeof opts.rpcKeyRing === "function" ? opts.rpcKeyRing(env) : opts.rpcKeyRing,
          cellId: key,
          nowMs: (opts.clock ?? Date).now(),
          // Replays are the cell's to refuse: it has the storage that remembers nonces.
          checkAndRecordNonce: () => true,
        },
        opts.maxRpcBodyBytes ?? opts.maxBodyBytes ?? DEFAULT_MAX_RPC_BODY_BYTES,
      );
      if (read instanceof Response) return rpcResponse(read, request, opts.cors);
      return forward(new Request(request.url, { method: "POST", headers: request.headers, body: read.body }));
    },
  };
}
