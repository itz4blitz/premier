// SPDX-License-Identifier: MIT OR Apache-2.0
// Cloudflare (`exports.durableObject({ storage: "sqlite" })`): Durable Object cell class, signed HTTP batch RPC, Worker router.

import util from "node:util";
import { decode as cdeDecode, encode, type DecodeProfileName } from "@premierdev/cde";
import { sha256Hex, verifyRpcRequest, type KeyRing } from "./crypto.ts";
import { PremierCellRuntime, type CompiledWorkflow, type IsolateMemoryLeaseTable, type OutboxDispatcher, type PremierLifecycleEvent } from "./index.ts";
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
import { createWorkerdStorageAdapter, type WorkerdDoStorageLike } from "./workerd-storage.ts";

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

const rpcError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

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
  auth: { keyRing: KeyRing | undefined; cellId: string | undefined; nowMs: number; checkAndRecordNonce: (nonce: string, expiresAtMs: number) => boolean } | null,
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
      checkAndRecordNonce: auth.checkAndRecordNonce,
    });
  } catch {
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

/** Built-in methods refuse with these before they change anything, so such a failure is not remembered under an idempotency key. */
const REFUSED_BEFORE_ANY_EFFECT = new Set(["PREMIER_E_RPC_ARGS", "PREMIER_E_RPC_METHOD", "PREMIER_E_UNKNOWN_WORKFLOW", "PREMIER_E_EXECUTION_EXISTS", "PREMIER_E_EXECUTION_NOT_FOUND"]);

type RpcOutcome = Omit<RpcBatchResult, "id">;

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
    if (!internal) return { ok: false, error: { code, message } };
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
  blockConcurrencyWhile<T>(fn: () => Promise<T> | T): Promise<T>;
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
  error?: { code?: string; message: string };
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
         ON CONFLICT(timer_id) DO UPDATE SET due_at_ms = excluded.due_at_ms, fired = 0, payload_cde = excluded.payload_cde`,
        [timerId, executionId, kind, dueAtMs, blob],
      );
    });
    this.#syncAlarm();
  }

  drainDue(nowMs: number, onFire: (timer: MultiplexedTimer) => void): number {
    const due = this.storage.all(
      `SELECT timer_id, execution_id, kind, due_at_ms, payload_cde FROM _premier_timers
       WHERE fired = 0 AND due_at_ms <= ? ORDER BY due_at_ms ASC, timer_id ASC`,
      [nowMs],
    );
    let firedCount = 0;
    for (const row of due) {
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

  /** Matches the due time it was read with, so a handler that rescheduled its own timer keeps the new one. */
  #markFired(row: Record<string, unknown>): void {
    this.storage.transactionSync(() => {
      this.storage.run(`UPDATE _premier_timers SET fired = 1 WHERE timer_id = ? AND due_at_ms = ?`, [row.timer_id, row.due_at_ms]);
    });
  }

  /** Like `drainDue`, but a timer that throws is logged and marked fired: it never holds back the others. */
  async drainDueAsync(nowMs: number, onFire: (timer: MultiplexedTimer) => Promise<void> | void): Promise<number> {
    const due = this.storage.all(
      `SELECT timer_id, execution_id, kind, due_at_ms, payload_cde FROM _premier_timers
       WHERE fired = 0 AND due_at_ms <= ? ORDER BY due_at_ms ASC, timer_id ASC`,
      [nowMs],
    );
    let firedCount = 0;
    for (const row of due) {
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
  /** Optional factory building an `outboxDispatcher` from the Cloudflare DO `env` bindings. */
  createOutboxDispatcher?: (env: Record<string, unknown>) => OutboxDispatcher | undefined;
  /** Pure forward frame upgrade lenses (`premier.upgrade`, ADR-0008 §2.2). */
  upgradeLenses?: readonly import("@premierdev/core").UpgradeLensDefinition<any, any>[];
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
    #alarms: SingleAlarmMultiplexer | undefined;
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
        // The schema and the alarm are set synchronously above; only the platform's alarm write is still pending.
        void state
          .blockConcurrencyWhile?.(async () => this.runtime.flushAlarms?.())
          .catch((err) => console.error("Premier cell constructor alarm flush failed", err));
      }

      // Configure Hibernatable WebSocket auto-response so ping/pong keepalives NEVER wake the DO ($0 CPU)!
      if (typeof state.setWebSocketAutoResponse === "function") {
        const PairCtor = (globalThis as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown }).WebSocketRequestResponsePair;
        state.setWebSocketAutoResponse(PairCtor ? new PairCtor("ping", "pong") : { request: "ping", response: "pong" });
      }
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
        this.#runtime = new PremierCellRuntime({
          storage: this.#storage,
          clock: this.#clock,
          secrets: { ...this.#secrets },
          maxBudgetNanos: opts.maxBudgetNanos,
          blobStore,
          spilloverThresholdBytes: opts.spilloverThresholdBytes,
          maxSpilloverBytes: opts.maxSpilloverBytes,
          spilloverEncryption,
          compressCheckpoints: opts.compressCheckpoints,
          pitrSafeMode: opts.pitrSafeMode,
          doId: cellId,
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
          upgradeLenses: opts.upgradeLenses,
        });
        for (const wf of opts.workflows) this.#runtime.registerVersion(wf);
        // A cold start: the alarm is whatever storage says is pending, including a turn the eviction cut off.
        this.#runtime.syncAlarm();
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
          `SELECT seq, payload_cde FROM _premier_channel_log WHERE channel_name = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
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
      this.storage.transactionSync(() => {
        this.storage.run(`DELETE FROM _premier_timers WHERE fired = 1 AND due_at_ms < ?`, [now - 86_400_000]);
        this.storage.run(`DELETE FROM _premier_idempotency WHERE expires_at_ms <= ?`, [now]);
        this.storage.run(`DELETE FROM _premier_rpc_nonces WHERE expires_at_ms <= ?`, [now]);
      });
      const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
      // flushAlarms below also waits for the pruned executions' spilled blobs to be deleted.
      if (retentionMs > 0) this.runtime.pruneTerminalExecutions?.(now - retentionMs);
      await this.runtime.flushAlarms?.();
    }

    async fetch(request: Request): Promise<Response> {
      const isRpcPath = new URL(request.url).pathname.endsWith(withLeadingSlash(opts.rpcPath ?? RPC_PATH));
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
      const read = await readRpcBody(
        request,
        opts.dangerouslyAllowUnauthenticatedRpc
          ? null
          : {
              keyRing: this.#rpcKeyRing,
              // The signature must name this Durable Object itself, never a header the caller chose.
              cellId,
              nowMs: this.#clock.now(),
              // Reached only with a valid signature, so this is where an authenticated request first touches storage.
              checkAndRecordNonce: (nonce, expiresAtMs) => {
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
      if (read instanceof Response) return read;
      const { body: rawBody, kid: keyId } = read;

      const isCde = RPC_CONTENT_TYPE.exec(request.headers.get("content-type") ?? "")?.[1]?.toLowerCase() === "premier-cde";
      let batch: RpcBatchItem[];
      try {
        const parsed: unknown = isCde ? cdeDecode(rawBody, "WIRE_EXTERNAL") : JSON.parse(new TextDecoder().decode(rawBody));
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
        return refuse(400, "PREMIER_E_RPC_BODY", `Malformed RPC batch: ${(err as Error).message}`);
      }
      if (batch.length > MAX_RPC_BATCH_CALLS) {
        return refuse(400, "PREMIER_E_RPC_BATCH_TOO_LARGE", `An RPC request carries at most ${MAX_RPC_BATCH_CALLS} calls, this one has ${batch.length}; none of them ran`);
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
      if (opts.authorize) {
        for (const item of batch) {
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
        if (batch.length && forbidden.size === batch.length) return refuse(403, "PREMIER_E_FORBIDDEN", "None of these calls is allowed for this caller");
      }

      const results: RpcBatchResult[] = [];
      for (const item of batch) {
        let outcome: RpcOutcome;
        try {
          if (forbidden.has(item)) throw rpcError("PREMIER_E_FORBIDDEN", `This caller may not call "${item.method}"`);
          outcome = await this.#callOnce(item, prepareResult);
        } catch (err) {
          outcome = failureOf(err, this.#scrub);
        }
        results.push({ id: item.id, ...outcome });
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
        argBytes = cdeEncode([item.method, item.args ?? null], "WIRE_SANDBOX");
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
        value = await this.#dispatchRpcMethod(item.method, item.args, claim, resume, TRACE.get(item));
      } catch (err) {
        const outcome = failureOf(err, this.#scrub);
        const builtIn = !this.#custom(item.method);
        // A method that threw may have had its effect first: the failure is the outcome, and a repeat does not run it again.
        return { outcome, record: !(builtIn && REFUSED_BEFORE_ANY_EFFECT.has(String(outcome.error?.code))) };
      }
      // The method ran. Its outcome is recorded even when the result cannot be sent or stored, so a repeat never runs it again.
      try {
        const normalized = prepareResult(item.id, value, keyed);
        const outcome: RpcOutcome = { ok: true, result: normalized };
        if (keyed) cdeEncode(outcome, "STORAGE_LOCAL");
        return { outcome, record: true };
      } catch (err) {
        const message = `"${item.method}" ran, but its result cannot be sent back: ${(err as Error).message}`;
        return { outcome: { ok: false, error: { code: "PREMIER_E_RPC_RESULT", message } }, record: true };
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
        if (resume) return;
        this.runtime.storage.transactionSync(() => {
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
        apply(() => void this.runtime.deliverEvent(execId, eventName, a.payload));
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
  return {
    async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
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
