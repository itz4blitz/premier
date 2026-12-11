// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/runtime - Replay-Free 3-Phase DO SQLite Actor Runtime
// (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { AsyncLocalStorage } from "node:async_hooks";
import util from "node:util";
import {
  DurableOp,
  type DurablePromise,
  type MutateDb,
  PREMIER_TRACK_OP,
  PremierUncompiledFrameError,
  Secret,
  SecretRef,
  coerceErrorCause,
  getRegisteredError,
} from "@premierdev/core";
import { CdeError, decode as cdeDecode, encode as cdeEncode, PROFILES, tagOf } from "@premierdev/cde";
import { ensureRuntimeSchema, type DoStorageAdapter } from "./schema.ts";
import {
  DEFAULT_MAX_SPILLOVER_BYTES,
  DEFAULT_SPILLOVER_THRESHOLD_BYTES,
  SPILLOVER_TAG,
  assertValidExecutionId,
  extractSpilloverKey,
  hydrateIfSpilled,
  isSpilloverPointer,
  spillIfNeeded,
  type CheckpointBlobStore,
} from "./spillover.ts";
import { createTraceContext, formatTraceparent, parseTraceparent } from "./otel.ts";

export { ensureRuntimeSchema, MIGRATIONS, PREMIER_SCHEMA_VERSION, RUNTIME_CORE_DDL, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY, type DoStorageAdapter, type Migration } from "./schema.ts";
export {
  createWorkerdStorageAdapter,
  type WorkerdDoStorageLike,
  type WorkerdKvLike,
  type WorkerdSqlCursorLike,
  type WorkerdSqlStorageLike,
} from "./workerd-storage.ts";
export {
  sealRef,
  verifySealedRef,
  signRpcRequest,
  verifyRpcRequest,
  generateSigningKeyPair,
  importSigningPublicKey,
  importSigningPrivateKey,
  signManifest,
  verifyManifest,
  type KeyRing,
  type PqSignatureAlgorithm,
  type SealedRefAad,
  type SignedManifest,
  type SigningKeyPair,
} from "./crypto.ts";
export * from "./spillover.ts";
export * from "./otel.ts";
export { parseCron, getZonedParts, nextCronFireUtcMs, evaluateGcra, type DstPolicy, type GcraDecision, type ParsedCron } from "./schedulers.ts";
export {
  DEFAULT_MAX_RPC_BODY_BYTES,
  MAX_RPC_BATCH_CALLS,
  MAX_WS_ATTACHMENT_BYTES,
  SingleAlarmMultiplexer,
  createPremierCellClass,
  createPremierWorkerHandler,
  type CloudflareDoStateLike,
  type CloudflareWebSocketLike,
  type MultiplexedTimer,
  type PremierCellClassOptions,
  type PremierWorkerHandlerOptions,
  type RpcBatchItem,
  type RpcBatchResult,
} from "./cloudflare.ts";

export interface CompiledExRegion {
  try_start_pc: number;
  try_end_pc: number;
  catch_pc: number | null;
  catch_end_pc?: number | null;
  catch_slot: string | null;
  finally_pc: number | null;
  after_finally_pc: number;
  depth?: number;
  /** Frame slots still read once an exception enters the block; every other slot is dropped on the way in. */
  catch_live?: readonly string[];
  finally_live?: readonly string[];
}

export interface PendingComp {
  t: number; // 1 = return, 2 = break/continue jump
  v?: unknown;
  target?: number | null;
}

export interface CompiledFrame {
  $pc: number;
  $loop: number;
  $rng: number;
  $resSlot: string | null;
  $comp?: PendingComp | null;
  s: Record<string, unknown>;
}

export interface CompiledWorkflow {
  readonly $kind: "premier.compiled";
  readonly name: string;
  readonly bundleHash: string;
  /** Equal for two builds exactly when one can resume what the other stored; an execution only runs on a build with the hash it started on. */
  readonly replayPlanHash?: string;
  readonly inputSlot: string | null;
  readonly exTable: readonly CompiledExRegion[];
  readonly meta: unknown;
  /** Compensation code the compiler lifted out of the handler, by handler id; it reads handler variables from the stored captures. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly compensations?: Readonly<Record<string, (captures: Record<string, any>, arg: any, ctx: any) => unknown>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  step(frame: CompiledFrame, ctx: any, resumeVal: unknown, hasResume: boolean): {
    kind: "RETURN" | "SUSPEND" | "CONTINUE_AS_NEW" | "END_FINALLY";
    value?: unknown;
    input?: unknown;
    /** What a `ctx` operation returned: at run time always a DurableOp, which is how compiled code sees it typed. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    op?: DurablePromise<any>;
    nextPc?: number;
  };
}

export interface ExecutionSnapshot {
  executionId: string;
  durableName: string;
  /**
   * RUNNING, COMPLETED, FAILED, CANCELLED, or BLOCKED: the loaded build cannot read what this execution stored
   * (`error.code` is PREMIER_E_VERSION_MISMATCH) or no longer has its workflow (PREMIER_E_WORKFLOW_NOT_REGISTERED).
   */
  status: string;
  activeGeneration: number;
  wakeCount: number;
  result: unknown;
  error: { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
  pc: number;
  waitKind: string | null;
  wakeAtMs: number | null;
}

interface TurnToken {
  readonly turnId: symbol;
  closed: boolean;
}

interface StepBarrierState {
  inAtomicStep: boolean;
  stepLabel: string;
  activeSecrets: Set<string>;
}

const turnTokenALS = new AsyncLocalStorage<TurnToken>();
const stepBarrierALS = new AsyncLocalStorage<StepBarrierState>();
const COMPILED_REGISTRY = new WeakSet<CompiledWorkflow>();

/** `maxBytes` above the storage default only where the result is spilled (`#enc`). */
const encodeSafe = (v: unknown, maxBytes?: number): Uint8Array => {
  const b = cdeEncode(v, "STORAGE_LOCAL", { isProxy: util.types.isProxy, maxBytes });
  // Only `spillIfNeeded` writes a Tag 40966 root: one built from workflow data would name (and free) a blob it does not own.
  if (isSpilloverPointer(b)) throw new CdeError("INTERNAL_TAG_FORBIDDEN", "a value cannot be a Tag 40966 spillover pointer");
  return b;
};

// The codec writes an Error's name where it has no code, so a code equal to the name means there was none.
function reviveError(code: string | undefined, name: string, msg: string, cause?: unknown): Error {
  const Ctor = code ? getRegisteredError(code) : undefined;
  if (Ctor) return new Ctor(msg, cause ? { cause } : undefined);
  const err = new Error(msg, cause ? { cause } : undefined) as Error & { code?: string };
  err.name = name;
  if (code && code !== name) err.code = code;
  return err;
}

// Builds with the same replay hash read each other's frames. A hand-built workflow has none, so any change to it counts.
const replayHashOf = (wf: CompiledWorkflow): string => wf.replayPlanHash ?? wf.bundleHash;

const decodeSafe = (blob: ArrayLike<number>, maxBytes?: number): unknown => cdeDecode(new Uint8Array(blob), "STORAGE_LOCAL", { resolveError: reviveError, maxBytes });

interface RecordedError {
  name: string;
  message: string;
  code?: string;
  cause?: unknown;
}

/**
 * What is stored for a failed step: plain data with secrets scrubbed. `reviveError` turns it back into what workflow
 * code catches. It never throws: the value is whatever a step threw, and its getters, toString or prototype can be anything.
 */
function recordableError(err: unknown, scrub: (s: string) => string): RecordedError {
  const read = (key: string): unknown => {
    try {
      return (err as Record<string, unknown> | null | undefined)?.[key];
    } catch {
      return undefined;
    }
  };
  const text = (v: unknown, max = 65_536): string => {
    try {
      const s = scrub(typeof v === "string" ? v : String(v));
      return s.length > max ? `${s.slice(0, max)}[truncated]` : s;
    } catch {
      return "[unprintable]";
    }
  };
  const name = read("name");
  const message = read("message");
  const code = read("code");
  let cause: unknown;
  try {
    cause = coerceErrorCause(read("cause"), 0, { scrub: (s) => text(s) });
  } catch {
    // recorded without its cause
  }
  const rec: RecordedError = {
    name: typeof name === "string" ? text(name, 256) : "Error",
    message: text(message ?? err),
    // As text: a numeric code (an HTTP status, a DOMException's) reaches a catch as a string, which is what a checkpoint keeps anyway.
    code: code ? text(code, 256) : undefined,
    cause,
  };
  try {
    encodeSafe(rec);
  } catch {
    // A very wide AggregateError cause tree can still exceed the 4 MiB storage cap; drop the cause so the error itself stays catchable.
    rec.cause = undefined;
  }
  return rec;
}

const thrown = (e: RecordedError): Error => reviveError(e.code, e.name, e.message, e.cause);

const coded = (code: string, message: string): Error & { code: string } => Object.assign(new Error(`${code}: ${message}`), { code });

/**
 * How a compensation is stored: the name of a handler registered with the runtime, or the id of code the compiler
 * lifted (`wf.compensations[handler]`) plus the values it captured. A closure exists only in the isolate that made
 * it, so there would be nothing to run after an eviction: it is refused.
 */
function compensationRef(v: unknown, where: string): { handler: string; captures?: unknown } | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return { handler: v };
  const d = v as { $handler?: unknown; $captures?: unknown };
  if (typeof v === "object" && typeof d.$handler === "string") return { handler: d.$handler, captures: d.$captures ?? {} };
  throw coded(
    "PREMIER_E_UNCOMPILED_COMPENSATION",
    `${where} got a compensation function the Premier compiler did not lift; compile the workflow, or pass the name of a handler registered with the runtime`,
  );
}

type OpResult = {
  parked: boolean;
  threw?: boolean;
  error?: unknown;
  value?: unknown;
  continuedAsNew?: boolean;
  /** Produces the value inside the transaction that checkpoints the frame, so the effect and the frame commit together. */
  inTx?: () => unknown;
  /** With `inTx` (ctx.mutate): where the effect's result is recorded when the frame must spill after the transaction. */
  stepWhere?: unknown[];
  /** With `inTx` (an event already buffered): the value `inTx` will return, so the frame can be stored before the transaction. */
  preview?: { value: unknown };
};

/** Shorter secret values are not tracked: they would match ordinary text. */
const MIN_SECRET_LENGTH = 4;
const TEXT_ENCODER = new TextEncoder();
const base64Of = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** The secret values themselves, per tracking set: the derived forms (Base64 slices) are too short to accuse a result with. */
const RAW_SECRETS = new WeakMap<Set<string>, Set<string>>();

function recordActiveSecret(set: Set<string> | undefined, val: string): void {
  if (!set || typeof val !== "string" || val.length < MIN_SECRET_LENGTH) return;
  let raw = RAW_SECRETS.get(set);
  if (!raw) RAW_SECRETS.set(set, (raw = new Set()));
  raw.add(val);
  set.add(val);
  const enc = encodeURIComponent(val);
  if (enc !== val) set.add(enc);
  const jsonEsc = JSON.stringify(val).slice(1, -1);
  if (jsonEsc !== val) set.add(jsonEsc);
  const bytes = TEXT_ENCODER.encode(val);
  const b64 = base64Of(bytes);
  set.add(b64);
  const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (b64Url !== b64) set.add(b64Url);
  const b64NoPad = b64.replace(/=+$/, "");
  if (b64NoPad !== b64) set.add(b64NoPad);
  const hex = hexOf(bytes);
  set.add(hex);
  set.add(hex.toUpperCase());
  // Inside a longer Base64/Base64url string (`base64("user:" + secret)`) the secret starts 0, 1 or 2 bytes into a 3-byte group.
  // For each, the characters made of the secret's bits alone: at most one mixed character is left at either edge.
  for (let lead = 0; lead < 3; lead++) {
    const padded = new Uint8Array(lead + bytes.length);
    padded.set(bytes, lead);
    const slice = base64Of(padded).slice(Math.ceil((8 * lead) / 6), Math.floor((8 * (lead + bytes.length)) / 6));
    if (slice.length >= MIN_SECRET_LENGTH) {
      set.add(slice);
      const urlSlice = slice.replace(/\+/g, "-").replace(/\//g, "_");
      if (urlSlice !== slice) set.add(urlSlice);
    }
  }
}

function makeScrubber(secrets: Set<string> | undefined): (s: string) => string {
  if (!secrets || secrets.size === 0) return (s) => s;
  const needles = [...secrets].filter((n) => n.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  return (input: string) => {
    let out = typeof input === "string" ? input : String(input);
    for (const needle of needles) {
      if (out.includes(needle)) out = out.replaceAll(needle, "[REDACTED:Secret]");
    }
    return out;
  };
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array): number {
  const n = needle.length;
  outer: for (let i = hay.indexOf(needle[0]); i >= 0 && i + n <= hay.length; i = hay.indexOf(needle[0], i + 1)) {
    for (let j = 1; j < n; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * Whether a checkpoint blob holds a secret resolved while its value was produced. It scans the encoded bytes, exactly
 * what is stored: every string, byte string, URL, RegExp, Error field and Tagged payload is in there as raw UTF-8.
 * shortcut: a needle could match across two adjacent items' bytes; that only refuses a result, it never leaks one.
 */
function holdsSecret(blob: Uint8Array, secrets: Set<string>): boolean {
  const raw = RAW_SECRETS.get(secrets);
  // Full encodings, or the value itself however short: a short Base64 slice could match innocent text.
  for (const n of secrets) if ((n.length >= 8 || raw?.has(n)) && indexOfBytes(blob, TEXT_ENCODER.encode(n)) >= 0) return true;
  return false;
}

/** An abort controller that also aborts when `parent` does: a cancellation reaches every nested branch. */
function linkedAbort(parent?: AbortSignal): AbortController & { unlink(): void } {
  const ac = new AbortController();
  const on = (): void => ac.abort(parent!.reason);
  if (parent) {
    if (parent.aborted) ac.abort(parent.reason);
    else parent.addEventListener("abort", on, { once: true });
  }
  // Called once the branch settles, so a long-lived parent signal does not collect a listener per step or map item.
  return Object.assign(ac, { unlink: () => parent?.removeEventListener("abort", on) });
}

/**
 * Check a model's output against a Standard Schema (`~standard.validate`) and return the parsed value. Anything else
 * passed as `schema` is for the provider (a JSON Schema in the prompt, say) and is left alone.
 */
async function validateWithSchema(schema: unknown, value: unknown, where: string): Promise<unknown> {
  const std = (schema as { "~standard"?: { validate?: unknown } } | null | undefined)?.["~standard"];
  if (typeof std?.validate !== "function") return value;
  const r = (await (std.validate as (v: unknown) => unknown)(value)) as { value?: unknown; issues?: ReadonlyArray<{ message?: unknown }> } | null | undefined;
  if (!r || r.issues) {
    const detail = (r?.issues ?? []).map((i) => String(i?.message ?? "invalid")).join("; ");
    throw coded("PREMIER_E_AI_SCHEMA_MISMATCH", `${where} returned output that does not match its schema${detail ? `: ${detail}` : ""}`);
  }
  return r.value;
}

const secretExposed = (what: string): Error & { code: string } =>
  coded("PREMIER_E301", `${what} returned a value containing a secret it resolved`);

// Comments become a space (so `_pre/**/mier_` cannot glue into a name); string literals become '' (their text is data);
// SQLite quoted identifiers ("...", [...], `...`) stay intact so `--`/`/*`/`'` inside an identifier cannot desync the scan.
const SQL_NOISE = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'?|"(?:[^"]|"")*"?|\[[^\]]*\]?|`(?:[^`]|``)*`?/g;
const SQL_INTERNAL = /_premier_|\bsqlite_|\bpragma_/i;
// Statement-leading only: `CASE ... END` and a column named `release` are ordinary SQL.
const SQL_CONTROL = /(?:^|;)\s*(?:EXPLAIN\s+(?:QUERY\s+PLAN\s+)?)?(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|ATTACH|DETACH|VACUUM)\b/i;

/**
 * Fails SQL that names Premier's own tables or SQLite's catalog, or that controls the transaction or the database:
 * user code reaches only the cell's tables, inside the runtime's transaction.
 */
function sandboxedDb(storage: DoStorageAdapter): MutateDb {
  const guard = (sql: unknown): string => {
    const text = String(sql);
    const code = text.replace(SQL_NOISE, (m) => (m[0] === "'" ? "''" : m[0] === '"' || m[0] === "[" || m[0] === "`" ? m : " "));
    if (SQL_INTERNAL.test(code) || SQL_CONTROL.test(code)) {
      throw coded("PREMIER_E_INTERNAL_TABLE_ACCESS", "Premier's _premier_* tables, SQLite's catalog and transaction or database control are off limits");
    }
    return text;
  };
  // Keys under `_premier` hold the runtime's own state (the schema watermark); other KV names like "commit" are allowed.
  const key = (k: unknown): string => {
    const s = String(k);
    if (s.toLowerCase().startsWith("_premier")) {
      throw coded("PREMIER_E_INTERNAL_TABLE_ACCESS", "Premier's _premier* KV keys are off limits");
    }
    return s;
  };
  return Object.freeze({
    kv: Object.freeze({
      get: (k: string) => storage.kv.get(key(k)),
      put: (k: string, v: unknown) => storage.kv.put(key(k), v),
      delete: (k: string) => storage.kv.delete(key(k)),
    }),
    exec: (sql: string) => storage.exec(guard(sql)),
    run: (sql: string, params?: unknown[]) => storage.run(guard(sql), params),
    get: (sql: string, params?: unknown[]) => storage.get(guard(sql), params),
    all: (sql: string, params?: unknown[]) => storage.all(guard(sql), params),
  });
}

export type PremierLifecycleEventType =
  | "turn_start"
  | "turn_end"
  | "step_start"
  | "step_end"
  | "step_retry"
  | "compensate_start"
  | "compensate_end"
  | "blocked"
  | "dead_letter"
  | "execution_completed"
  | "execution_failed"
  | "execution_cancelled";

/**
 * What the runtime reports to `onLifecycleEvent`. `dead_letter` is a failure the runtime gives up on (a compensation
 * that kept failing, or an execution whose turns kept throwing); the others come only with `lifecycleEvents: "all"`.
 */
export interface PremierLifecycleEvent {
  type: PremierLifecycleEventType;
  executionId: string;
  workflow?: string;
  /** The W3C traceparent the execution was started under. */
  traceparent?: string;
  /** Optional W3C tracestate propagated with the trace context. */
  tracestate?: string;
  generation?: number;
  timestampMs: number;
  /** The step's or compensation's label. */
  label?: string;
  /** The fiber a step, retry or compensation ran on ("root", or a ctx.all/race/map branch). */
  fiberId?: string;
  durationMs?: number;
  attempt?: number;
  /** "ok" or "error" for an end; the execution's status for `turn_end` and the terminal events. */
  status?: string;
  code?: string;
  reason?: "compensation_failed" | "turn_attempts_exhausted";
  error?: { name: string; message: string; code?: string };
}

export interface PremierCellRuntimeOptions {
  storage: DoStorageAdapter;
  clock: { now(): number };
  secrets?: Record<string, string>;
  handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  mockAi?: Record<string, unknown>;
  maxBudgetNanos?: bigint;
  strictPurity?: boolean;
  /** How many executions one `alarm()` drives at the same time (default 16). */
  maxConcurrentAlarmTurns?: number;
  /** Workflow steps one turn runs before it yields to the next alarm (default 1000). */
  maxStepsPerTurn?: number;
  /** Runs of a compensation that throws before it is failed for good (default 3). */
  maxCompensationAttempts?: number;
  /** Base exponential backoff in ms between failed compensation retries (`base * 2^(attempt-1)`, capped at 60s; default 0 = immediate). */
  compensationBackoffMs?: number;
  /** Maximum unconsumed events buffered per execution (default 1000). */
  maxPendingEvents?: number;
  /** When > 0, `alarm()` prunes terminal executions older than this and `syncAlarm()` schedules GC even when idle (default 0 = disabled). */
  retentionMs?: number;
  /** Told about failures the runtime gives up on (and, with `lifecycleEvents: "all"`, every turn, step and compensation). It must not throw; whatever it throws is ignored. */
  onLifecycleEvent?: (event: PremierLifecycleEvent) => void;
  /** "failures" (default): only `dead_letter`. "all": turns, steps, retries, compensations, blocks and terminal states too. */
  lifecycleEvents?: "failures" | "all";
  /** Where a checkpoint over `spilloverThresholdBytes` goes (an R2 bucket); the SQLite row keeps a Tag 40966 pointer. Without it nothing spills. */
  blobStore?: CheckpointBlobStore;
  /** Default 1_000_000 bytes. */
  spilloverThresholdBytes?: number;
  /** The largest checkpoint written or read through the blob store (default 16 MiB). */
  maxSpilloverBytes?: number;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function verifyDeepOuterPurity(stepLabel: string, beforeBytes: Uint8Array, afterSlots: Record<string, unknown>, maxBytes?: number): void {
  const afterBytes = encodeSafe(afterSlots, maxBytes);
  if (!bytesEqual(beforeBytes, afterBytes)) {
    throw Object.assign(
      new Error(`PREMIER_E221: step "${stepLabel}" mutated outer durable state in place; return updated values from ctx.step`),
      { code: "PREMIER_E221" },
    );
  }
}

export function registerCompiledWorkflow(wf: CompiledWorkflow): CompiledWorkflow {
  if (wf && wf.$kind === "premier.compiled") COMPILED_REGISTRY.add(wf);
  return wf;
}

export class IsolateMemoryLeaseTable {
  readonly maxPerDoBytes: number;
  readonly maxIsolateBytes: number;
  readonly ttlMs: number;
  readonly leases = new Map<string, { epoch: number; bytes: number; expiresAt: number }>();

  constructor({ maxPerDoBytes = 8 * 1024 * 1024, maxIsolateBytes = 32 * 1024 * 1024, ttlMs = 30_000 } = {}) {
    this.maxPerDoBytes = maxPerDoBytes;
    this.maxIsolateBytes = maxIsolateBytes;
    this.ttlMs = ttlMs;
  }
  evictExpired(nowMs: number): void {
    for (const [id, l] of this.leases) if (l.expiresAt <= nowMs) this.leases.delete(id);
  }
  totalBytes(): number {
    let sum = 0;
    for (const l of this.leases.values()) sum += l.bytes;
    return sum;
  }
  acquire(doId: string, epoch: number, bytes: number, nowMs: number): boolean {
    this.evictExpired(nowMs);
    const prev = this.leases.get(doId);
    const curDo = prev && prev.epoch === epoch ? prev.bytes : 0;
    if (curDo + bytes > this.maxPerDoBytes) return false;
    const baseTotal = this.totalBytes() - (prev ? prev.bytes : 0);
    if (baseTotal + curDo + bytes > this.maxIsolateBytes) return false;
    this.leases.set(doId, { epoch, bytes: curDo + bytes, expiresAt: nowMs + this.ttlMs });
    return true;
  }
  release(doId: string, epoch: number): void {
    const prev = this.leases.get(doId);
    if (prev && prev.epoch === epoch) this.leases.delete(doId);
  }
}

export function parseDurationMs(d: string | number): number {
  let ms = Number.NaN;
  if (typeof d === "number") ms = d;
  else if (typeof d === "string") {
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(d).trim());
    if (m) ms = Math.round(Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[m[2]]);
  }
  if (!Number.isFinite(ms) || ms < 0) throw coded("PREMIER_E_INVALID_DURATION", `Invalid Premier duration: ${String(d)}`);
  return ms;
}

function deterministicUuid(execId: string, seq: number): string {
  let h1 = 0x811c9dc5 ^ seq;
  let h2 = 0x9e3779b9 ^ (seq * 2654435761);
  for (let i = 0; i < execId.length; i++) {
    const c = execId.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const bytes = new Uint8Array(16);
  let s0 = (BigInt(h1) << 32n) | BigInt(h2 || 1);
  let s1 = (BigInt(seq + 1) << 32n) | 0x243f6a88n;
  for (let i = 0; i < 16; i++) {
    s0 ^= (s0 << 13n) & 0xffffffffffffffffn;
    s0 ^= s0 >> 7n;
    s0 ^= (s0 << 17n) & 0xffffffffffffffffn;
    s1 = (s1 + s0) & 0xffffffffffffffffn;
    bytes[i] = Number(s1 & 0xffn);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function deterministicStepKey(
  execId: string,
  gen: number,
  fiberId: string,
  pc: number,
  loopIter: number,
  label: string,
): string {
  return `${execId}:g${gen}:${fiberId}:${pc}:${loopIter}:${label}`;
}

/** A throw (2) or cancellation (4) on its way out; `region` is the exTable entry whose `finally` it is waiting for. */
interface Unwind {
  t: 2 | 4;
  error: unknown;
  region?: number;
  /** What the execution fails with, taken from the value as thrown: the stored `error` keeps less of an Error's cause. */
  recorded?: RecordedError;
  /** The unwind this one interrupted: it started inside that one's `finally` block, and that one is due again when the block ends. */
  outer?: Unwind | null;
}

/** The stored form of a failure the runtime itself ends the execution with. */
const failedWith = (recorded: RecordedError): Uint8Array => encodeSafe({ t: 2, error: thrown(recorded), recorded } satisfies Unwind);

/** How many turns in a row may throw before the execution is ended (see `#turnFailed`). */
const MAX_TURN_ATTEMPTS = 8;

/** `err.code` of a value that was thrown, which may be anything: the read itself can throw. */
const codeOf = (err: unknown): unknown => {
  try {
    return (err as { code?: unknown } | null | undefined)?.code;
  } catch {
    return undefined;
  }
};

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** `code` and `error` of a lifecycle event for a thrown value (nothing for none). */
const errInfo = (err: unknown): Partial<PremierLifecycleEvent> => {
  if (err === undefined) return {};
  const c = codeOf(err);
  const code = c == null ? undefined : String(c);
  const e = err as { name?: unknown; message?: unknown } | null;
  return { code, error: { name: String(e?.name ?? "Error"), message: String(e?.message ?? err), ...(code ? { code } : {}) } };
};

const isCrash = (err: unknown): boolean => codeOf(err) === "INJECTED_CRASH";

const isCodecError = (err: unknown): err is Error & { code: string } => {
  const code = codeOf(err);
  return typeof code === "string" && code.startsWith("PREMIER_E_CDE_");
};

const isUnstorableError = (err: unknown): err is Error & { code: string } => isCodecError(err) || codeOf(err) === "PREMIER_E301";

/**
 * Timed executions with a wake or retry time at or before the two bound times, as (t, id). A retry time outranks the fiber's
 * wake time. Each half reads only the rows that are waiting (idx_exec_retry, idx_fibers_status), never the cell's history.
 */
const DUE_TIMED_SQL = `SELECT retry_at_ms AS t, execution_id AS id FROM _premier_executions WHERE retry_at_ms IS NOT NULL AND retry_at_ms <= ? AND status = 'RUNNING'
  UNION ALL
  SELECT f.wake_at_ms, f.execution_id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
   WHERE f.status = 'WAITING' AND f.wake_at_ms <= ? AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;

/** All due executions: timed wakes/retries plus READY/CANCELLING/COMPENSATING fibers awaiting immediate work. */
const DUE_SQL = `${DUE_TIMED_SQL}
  UNION ALL
  SELECT 0 AS t, f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
   WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;

const MAX_CONCURRENT_BLOB_DELETES = 16;
const MAX_EVENT_NAME_LENGTH = 256;

export class PremierCellRuntime {
  readonly storage: DoStorageAdapter;
  readonly clock: { now(): number };
  readonly secrets: Record<string, string>;
  readonly handlers: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  readonly mockAi: Record<string, unknown>;
  readonly strictPurity: boolean;
  maxBudgetNanos: bigint;
  readonly maxConcurrentAlarmTurns: number;
  readonly maxStepsPerTurn: number;
  readonly maxCompensationAttempts: number;
  readonly compensationBackoffMs: number;
  readonly maxPendingEvents: number;
  readonly retentionMs: number;
  readonly onLifecycleEvent?: (event: PremierLifecycleEvent) => void;
  readonly lifecycleEvents: "failures" | "all";
  readonly blobStore?: CheckpointBlobStore;
  readonly spilloverThresholdBytes: number;
  readonly maxSpilloverBytes: number;
  /** Spilled keys written, per execution, that the next garbage collection decides on. */
  readonly #spilled = new Map<string, Set<string>>();
  /** Refcount of spilled keys held by in-flight operations (e.g. detached ctx.race losers) that `#collect` must not delete yet. */
  readonly #pinnedBlobs = new Map<string, number>();
  /** `ctx.onRollback` registrations whose checkpoints must spill (an async write) before they commit, per execution, in call order. */
  readonly #deferredRollbacks = new Map<string, { key: string; name: string; handler: string; captures: Uint8Array | null; args: Uint8Array }[]>();
  readonly #pendingDeletes = new Set<Promise<void>>();
  readonly #deleteQueue: string[] = [];
  readonly #deletingKeys = new Set<string>();
  /** The latest registered build of each workflow, by name: what a new execution starts on. */
  readonly workflows = new Map<string, CompiledWorkflow>();
  /** Every registered build by `name\0replayHash`, so executions started on an older build drain on it beside the newer one. */
  readonly #byReplayHash = new Map<string, CompiledWorkflow>();
  readonly crashHooks = new Map<string, () => void>();
  readonly #activeTurnIds = new Map<string, symbol>();
  readonly #turnQueues = new Map<string, Promise<unknown>>();
  /** The running turn's abort controller per execution: a cancellation aborts the step or model call in flight. */
  readonly #turnAborts = new Map<string, AbortController>();
  /** Cached per-turn metadata (workflow name, traceparent, active generation) so `#emit` and `ctx.step` avoid per-event SQL queries. */
  readonly #turnMeta = new Map<string, { workflow: string; traceparent?: string; generation: number }>();
  /** All secret values resolved during an execution's active turn, checked against checkpointed frames, rollbacks, and returns. */
  readonly #turnSecrets = new Map<string, Set<string>>();
  /** Executions whose last turn stopped at `maxStepsPerTurn` with work left, for `alarm()` to leave to the next alarm. */
  readonly #yielded = new Set<string>();
  /** Compensations running now, by execution and key: a nested race's settle and its outer race's never run one twice. */
  readonly #activeComps = new Map<string, Promise<void>>();
  #registeredScrubber: ((s: string) => string) | null = null;
  #registeredSecretSet: Set<string> | null = null;
  #scrubberKey = "";
  /** DurableOps created during the current synchronous step or map callback, to catch operations that were never awaited. */
  #opTracker: DurableOp[] | null = null;
  /** False from construction (a cold start) until its first alarm has picked up the turns the eviction cut off. */
  #recovered = false;

  constructor({
    storage,
    clock,
    secrets = {},
    handlers = {},
    mockAi = {},
    maxBudgetNanos = 5_000_000_000n,
    strictPurity = true,
    maxConcurrentAlarmTurns = 16,
    maxStepsPerTurn = 1000,
    maxCompensationAttempts = 3,
    compensationBackoffMs = 0,
    maxPendingEvents = 1000,
    retentionMs = 0,
    onLifecycleEvent,
    lifecycleEvents = "failures",
    blobStore,
    spilloverThresholdBytes = DEFAULT_SPILLOVER_THRESHOLD_BYTES,
    maxSpilloverBytes = DEFAULT_MAX_SPILLOVER_BYTES,
  }: PremierCellRuntimeOptions) {
    const atLeastOne = (name: string, n: number): number => {
      if (!Number.isFinite(n) || n < 1) throw new RangeError(`PremierCellRuntime: ${name} must be a finite number of at least 1, got ${n}`);
      return Math.floor(n);
    };
    const nonNegative = (name: string, n: number): number => {
      if (!Number.isFinite(n) || n < 0) throw new RangeError(`PremierCellRuntime: ${name} must be a finite non-negative number, got ${n}`);
      return Math.floor(n);
    };
    this.storage = storage;
    this.clock = clock;
    this.secrets = secrets;
    this.handlers = handlers;
    this.mockAi = mockAi;
    this.maxBudgetNanos = maxBudgetNanos;
    this.strictPurity = strictPurity;
    this.maxConcurrentAlarmTurns = atLeastOne("maxConcurrentAlarmTurns", maxConcurrentAlarmTurns);
    this.maxStepsPerTurn = atLeastOne("maxStepsPerTurn", maxStepsPerTurn);
    this.maxCompensationAttempts = atLeastOne("maxCompensationAttempts", maxCompensationAttempts);
    this.compensationBackoffMs = nonNegative("compensationBackoffMs", compensationBackoffMs);
    this.maxPendingEvents = atLeastOne("maxPendingEvents", maxPendingEvents);
    this.retentionMs = nonNegative("retentionMs", retentionMs);
    this.onLifecycleEvent = onLifecycleEvent;
    this.lifecycleEvents = lifecycleEvents;
    this.blobStore = blobStore;
    this.spilloverThresholdBytes = atLeastOne("spilloverThresholdBytes", spilloverThresholdBytes);
    // A blob under the threshold stays in its row, so the threshold cannot exceed what a row holds.
    if (this.spilloverThresholdBytes > PROFILES.STORAGE_LOCAL.maxBytes) {
      throw new RangeError(`PremierCellRuntime: spilloverThresholdBytes must be at most ${PROFILES.STORAGE_LOCAL.maxBytes}, got ${spilloverThresholdBytes}`);
    }
    if (!Number.isSafeInteger(maxSpilloverBytes) || maxSpilloverBytes < 4) throw new RangeError(`PremierCellRuntime: maxSpilloverBytes must be a safe integer of at least 4, got ${maxSpilloverBytes}`);
    this.maxSpilloverBytes = maxSpilloverBytes;
    ensureRuntimeSchema(this.storage);
  }

  /** Encodes a checkpoint that `#spill` will store: up to maxSpilloverBytes with a blob store, else the row's own cap. */
  #enc(v: unknown): Uint8Array {
    return encodeSafe(v, this.blobStore ? this.maxSpilloverBytes : undefined);
  }

  /** Rejects blobs carrying any secret resolved during this execution's active turn. */
  #checkSecrets(executionId: string, blob: Uint8Array, what: string): void {
    const turnSecrets = this.#turnSecrets.get(executionId);
    if (turnSecrets && turnSecrets.size > 0 && holdsSecret(blob, turnSecrets)) throw secretExposed(what);
  }

  /** True if `blob` contains any secret resolved in the active turn or registered on this runtime. */
  #holdsKnownSecret(executionId: string, blob: Uint8Array): boolean {
    const turnSecrets = this.#turnSecrets.get(executionId);
    if (turnSecrets && turnSecrets.size > 0 && holdsSecret(blob, turnSecrets)) return true;
    const reg = this.#getRegisteredSecretSet();
    return reg.size > 0 && holdsSecret(blob, reg);
  }

  #encFor(executionId: string, v: unknown, what: string): Uint8Array {
    const blob = this.#enc(v);
    this.#checkSecrets(executionId, blob, what);
    return blob;
  }

  #dec(blob: ArrayLike<number>): unknown {
    return decodeSafe(blob, this.blobStore ? this.maxSpilloverBytes : undefined);
  }

  /** `blob` as the row stores it: itself, or a pointer to it in the blob store, written before this returns. */
  async #spill(executionId: string, blob: Uint8Array): Promise<Uint8Array> {
    if (!this.blobStore) return blob;
    const out = await spillIfNeeded(blob, this.blobStore, {
      executionId,
      thresholdBytes: this.spilloverThresholdBytes,
      onBeforePut: (key) => {
        this.storage.run(
          `INSERT OR IGNORE INTO _premier_blobs (blob_key, execution_id, created_at_ms) VALUES (?, ?, ?)`,
          [key, executionId, this.clock.now()],
        );
      },
    });
    const key = out === blob ? null : extractSpilloverKey(out);
    if (key) {
      // Decided on by the `#collect` that ends this turn: turns of one execution run one at a time, so by then every
      // transaction of the turn has committed (or failed) and the rows say whether the key is live.
      let set = this.#spilled.get(executionId);
      if (!set) this.#spilled.set(executionId, (set = new Set()));
      set.add(key);
    }
    return out;
  }

  #store(executionId: string, v: unknown, what = "checkpoint"): Promise<Uint8Array> {
    return this.#spill(executionId, this.#encFor(executionId, v, what));
  }

  async #encodePendingComp(executionId: string, comp: PendingComp | null | undefined): Promise<string | null> {
    if (!comp) return null;
    const stored = await this.#store(executionId, comp, "pending completion");
    return `cde:${base64Of(stored)}`;
  }

  async #decodePendingComp(executionId: string, raw: unknown): Promise<PendingComp | null> {
    if (typeof raw !== "string" || raw === "CANCEL") return null;
    if (raw.startsWith("cde:")) return (await this.#load(executionId, fromBase64(raw.slice(4)))) as PendingComp;
    if (raw.startsWith("{")) return JSON.parse(raw) as PendingComp;
    return null;
  }

  async #load(executionId: string, blob: ArrayLike<number>): Promise<unknown> {
    return this.#dec(await this.#hydrate(executionId, blob));
  }

  /** A row's pointer may only name a blob of its own execution. */
  #hydrate(executionId: string, blob: ArrayLike<number>): Promise<Uint8Array> {
    return hydrateIfSpilled(new Uint8Array(blob), this.blobStore, this.maxSpilloverBytes, `${executionId}/`);
  }

  /** Blob-store keys the execution's rows point to now. Only pointer rows (short, spillover flag set) are read. */
  #spillRefs(executionId: string): Set<string> {
    const keys = new Set<string>();
    if (!this.blobStore) return keys;
    // Not bounded by length: a pointer's size grows with its execution id.
    const ptr = (col: string) => `hex(substr(${col}, 1, 4)) = '50430102'`;
    const rows = this.storage.all(
      `SELECT slots_cde AS b FROM _premier_fibers WHERE execution_id = ? AND ${ptr("slots_cde")}
       UNION ALL SELECT result_cde FROM _premier_steps WHERE execution_id = ? AND ${ptr("result_cde")}
       UNION ALL SELECT result_cde FROM _premier_executions WHERE execution_id = ? AND ${ptr("result_cde")}
       UNION ALL SELECT args_cde FROM _premier_compensations WHERE execution_id = ? AND ${ptr("args_cde")}
       UNION ALL SELECT captures_cde FROM _premier_compensations WHERE execution_id = ? AND ${ptr("captures_cde")}`,
      [executionId, executionId, executionId, executionId, executionId],
    );
    for (const r of rows) {
      const k = extractSpilloverKey(r.b as ArrayLike<number>, `${executionId}/`);
      if (k) keys.add(k);
    }
    const compRows = this.storage.all(
      `SELECT pending_comp FROM _premier_fibers WHERE execution_id = ? AND pending_comp LIKE 'cde:UEMBA%'`,
      [executionId],
    );
    for (const r of compRows) {
      try {
        const k = extractSpilloverKey(fromBase64(String(r.pending_comp).slice(4)), `${executionId}/`);
        if (k) keys.add(k);
      } catch {
        // ignore malformed pending_comp
      }
    }
    return keys;
  }

  #pinBlob(key: string): void {
    this.#pinnedBlobs.set(key, (this.#pinnedBlobs.get(key) ?? 0) + 1);
  }

  #unpinBlob(key: string): void {
    const next = (this.#pinnedBlobs.get(key) ?? 1) - 1;
    if (next <= 0) this.#pinnedBlobs.delete(key);
    else this.#pinnedBlobs.set(key, next);
  }

  /** Deletes the blobs among `candidates` (and the keys recorded in `_premier_blobs` / written since the last collection) that no committed row names. */
  async #collect(executionId: string, candidates: Set<string>): Promise<void> {
    if (!this.blobStore) return;
    const written = this.#spilled.get(executionId);
    const ledgerKeys = this.storage
      .all(`SELECT blob_key FROM _premier_blobs WHERE execution_id = ?`, [executionId])
      .map((r) => String(r.blob_key));
    const live = this.#spillRefs(executionId);
    for (const k of new Set([...candidates, ...(written ?? []), ...ledgerKeys])) {
      // A detached ctx.race loser may still be running with this key before committing its compensation row.
      if ((this.#pinnedBlobs.get(k) ?? 0) > 0) continue;
      written?.delete(k);
      if (!live.has(k)) this.#deleteBlob(k);
    }
    if (written && !written.size) this.#spilled.delete(executionId);
    await this.flushPendingDeletions();
  }

  #deleteBlob(key: string): void {
    if (!this.blobStore || this.#deletingKeys.has(key)) return;
    this.#deletingKeys.add(key);
    this.#deleteQueue.push(key);
    this.#pumpDeletes();
  }

  #pumpDeletes(): void {
    if (!this.blobStore) return;
    while (this.#pendingDeletes.size < MAX_CONCURRENT_BLOB_DELETES && this.#deleteQueue.length > 0) {
      const key = this.#deleteQueue.shift()!;
      const p: Promise<void> = this.blobStore
        .delete(key)
        .then(
          () => {
            try {
              this.storage.run(`DELETE FROM _premier_blobs WHERE blob_key = ?`, [key]);
            } catch {
              // storage closed or unavailable; next reap will retry idempotently
            }
          },
          (err) => {
            // Keep the key in `_premier_blobs` so a future alarm/prune retries the R2 delete.
            console.error(`Premier: spilled checkpoint "${key}" could not be deleted`, err);
          },
        )
        .finally(() => {
          this.#deletingKeys.delete(key);
          this.#pendingDeletes.delete(p);
          this.#pumpDeletes();
        });
      this.#pendingDeletes.add(p);
    }
  }

  /** Reaps orphaned blobs in `_premier_blobs` whose execution was pruned or whose row was never committed (crash between put and commit). */
  async #reapOrphanBlobs(limit = 64): Promise<void> {
    if (!this.blobStore) return;
    const rows = this.storage.all(
      `SELECT blob_key, execution_id FROM _premier_blobs ORDER BY created_at_ms, blob_key LIMIT ?`,
      [limit],
    );
    if (!rows.length) return;
    const liveByExec = new Map<string, Set<string>>();
    for (const r of rows) {
      const key = String(r.blob_key);
      const execId = String(r.execution_id);
      if ((this.#pinnedBlobs.get(key) ?? 0) > 0 || this.#turnQueues.has(execId)) continue;
      let live = liveByExec.get(execId);
      if (!live) {
        live = this.#spillRefs(execId);
        liveByExec.set(execId, live);
      }
      if (!live.has(key)) this.#deleteBlob(key);
    }
    await this.flushPendingDeletions();
  }

  /** Resolves once every blob deletion started so far (garbage collection, pruning) has finished. */
  async flushPendingDeletions(): Promise<void> {
    while (this.#pendingDeletes.size || this.#deleteQueue.length) {
      this.#pumpDeletes();
      if (this.#pendingDeletes.size) await Promise.all([...this.#pendingDeletes]);
    }
  }

  register(compiledWorkflow: CompiledWorkflow, opts?: { keepPreviousVersions?: boolean }): CompiledWorkflow {
    if (!compiledWorkflow || compiledWorkflow.$kind !== "premier.compiled") {
      throw new PremierUncompiledFrameError("Expected a premier_lower compiled workflow");
    }
    registerCompiledWorkflow(compiledWorkflow);
    if (!opts?.keepPreviousVersions) {
      const prefix = `${compiledWorkflow.name}\0`;
      for (const key of this.#byReplayHash.keys()) {
        if (key.startsWith(prefix)) this.#byReplayHash.delete(key);
      }
    }
    this.workflows.set(compiledWorkflow.name, compiledWorkflow);
    this.#byReplayHash.set(`${compiledWorkflow.name}\0${replayHashOf(compiledWorkflow)}`, compiledWorkflow);
    return compiledWorkflow;
  }

  /** Register a workflow version alongside previously registered builds of the same name so in-flight runs drain safely. */
  registerVersion(compiledWorkflow: CompiledWorkflow): CompiledWorkflow {
    return this.register(compiledWorkflow, { keepPreviousVersions: true });
  }

  /** The build an execution runs on: the one with the replay hash it stored, else the latest of its name (which may then block it). */
  #workflowFor(exec: Record<string, unknown>): CompiledWorkflow | undefined {
    const name = String(exec.durable_name);
    return (exec.replay_plan_hash != null && this.#byReplayHash.get(`${name}\0${String(exec.replay_plan_hash)}`)) || this.workflows.get(name);
  }

  #emit(type: PremierLifecycleEventType, executionId: string, extra: Partial<PremierLifecycleEvent> = {}): void {
    if (!this.onLifecycleEvent || (type !== "dead_letter" && this.lifecycleEvents !== "all")) return;
    try {
      let meta = this.#turnMeta.get(executionId);
      if (!meta) {
        const row = this.storage.get(`SELECT durable_name, traceparent, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        if (row) {
          meta = {
            workflow: String(row.durable_name),
            generation: Number(row.active_generation),
            ...(row.traceparent ? { traceparent: String(row.traceparent) } : {}),
          };
        }
      }
      this.onLifecycleEvent({
        type,
        executionId,
        ...(meta ? { workflow: meta.workflow, generation: meta.generation } : {}),
        ...(meta?.traceparent ? { traceparent: meta.traceparent } : {}),
        timestampMs: this.clock.now(),
        ...extra,
      });
    } catch {
      // an observer cannot break the runtime
    }
  }

  #getRegisteredSecretSet(): Set<string> {
    const vals = Object.values(this.secrets).filter((v) => typeof v === "string");
    const key = JSON.stringify(vals);
    if (!this.#registeredSecretSet || key !== this.#scrubberKey) {
      const all = new Set<string>();
      for (const v of vals) recordActiveSecret(all, v);
      this.#registeredSecretSet = all;
      this.#registeredScrubber = makeScrubber(all);
      this.#scrubberKey = key;
    }
    return this.#registeredSecretSet;
  }

  /** Scrubs every secret value the runtime holds: for errors recorded where no step's own resolved secrets are known. */
  #scrub(s: string): string {
    // Rebuilt when the secrets map changed, so a rotated or added secret is never left unscrubbed.
    this.#getRegisteredSecretSet();
    return this.#registeredScrubber!(s);
  }

  /**
   * Tests only: run `fn` once when the turn reaches `point`, right after the named commit. Points: `before-step:<label>`,
   * `after-run:<label>` (the step body returned, nothing is committed yet: the at-least-once window),
   * `after-step:<label>` (completed or failed for good), `after-wake:<label>` (a sleep, retry wait or waitEvent resumed),
   * `after-mutate:<label>`, `after-generate:<label>`, and after a compensation ran `after-comp:compensate:<step label>`
   * (one given to `ctx.step`) or `after-comp:onRollback:<label>` (one given to `ctx.onRollback`).
   */
  setCrashHook(point: string, fn: () => void): void {
    this.crashHooks.set(point, fn);
  }

  maybeCrash(point: string): void {
    const fn = this.crashHooks.get(point);
    if (fn) {
      this.crashHooks.delete(point);
      fn();
    }
  }

  #runInTurnToken<T>(executionId: string, fn: () => T): T {
    const token: TurnToken = { turnId: Symbol("premier-turn"), closed: false };
    const prev = this.#activeTurnIds.get(executionId);
    this.#activeTurnIds.set(executionId, token.turnId);
    try {
      return turnTokenALS.run(token, fn);
    } finally {
      token.closed = true;
      if (prev) this.#activeTurnIds.set(executionId, prev);
      else this.#activeTurnIds.delete(executionId);
    }
  }

  /** `traceparent`: the W3C trace context the execution reports under; a malformed or missing one starts a new trace. */
  startExecution(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown, opts: { traceparent?: string | null } = {}): void {
    assertValidExecutionId(executionId);
    // Stored in its canonical version-00 form whatever version or extra fields the caller's header had.
    const traceparent = formatTraceparent(parseTraceparent(opts.traceparent) ?? createTraceContext());
    // Kept beside earlier builds: a run still draining on v1 must not lose its build because v2 started.
    if (!this.#byReplayHash.has(`${compiledWorkflow.name}\0${replayHashOf(compiledWorkflow)}`)) this.registerVersion(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots: Record<string, unknown> = Object.create(null);
    if (compiledWorkflow.inputSlot) initialSlots[compiledWorkflow.inputSlot] = input;
    const slotsBlob = encodeSafe(initialSlots);

    this.storage.transactionSync(() => {
      if (this.storage.get(`SELECT 1 AS found FROM _premier_executions WHERE execution_id = ?`, [executionId])) {
        throw coded("PREMIER_E_EXECUTION_EXISTS", `an execution with id "${executionId}" already exists in this cell`);
      }
      this.storage.run(
        `INSERT INTO _premier_executions (execution_id, durable_name, bundle_hash, replay_plan_hash, status, active_generation, wake_count, created_at_ms, updated_at_ms, traceparent)
         VALUES (?, ?, ?, ?, 'RUNNING', 1, 0, ?, ?, ?)`,
        [executionId, compiledWorkflow.name, compiledWorkflow.bundleHash, replayHashOf(compiledWorkflow), now, now, traceparent],
      );
      this.storage.run(
        `INSERT INTO _premier_fibers (fiber_id, execution_id, status, pc, loop_iter, rng_seq, fencing_token, slots_cde)
         VALUES ('root', ?, 'READY', 0, 0, 0, 1, ?)`,
        [executionId, slotsBlob],
      );
    });
  }

  deliverEvent(executionId: string, eventName: string, payload: unknown): boolean {
    assertValidExecutionId(executionId);
    if (typeof eventName !== "string" || eventName.length === 0 || eventName.length > MAX_EVENT_NAME_LENGTH) {
      throw coded("PREMIER_E_INVALID_EVENT", `eventName must be a non-empty string of at most ${MAX_EVENT_NAME_LENGTH} characters`);
    }
    const blob = encodeSafe(payload);
    let woke = false;
    this.storage.transactionSync(() => {
      const exec = this.storage.get(`SELECT status, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
      if (exec.status === "COMPLETED" || exec.status === "FAILED" || exec.status === "CANCELLED") {
        return;
      }
      const pending = Number(
        this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_events WHERE execution_id = ? AND consumed = 0`, [executionId])?.cnt ?? 0,
      );
      if (pending >= this.maxPendingEvents) {
        throw coded(
          "PREMIER_E_EVENT_QUEUE_FULL",
          `execution "${executionId}" already has ${pending} unconsumed events (limit ${this.maxPendingEvents})`,
        );
      }
      this.storage.run(
        `INSERT INTO _premier_events (execution_id, event_key, visible_gen, consumed, payload_cde) VALUES (?, ?, ?, 0, ?)`,
        [executionId, eventName, exec.active_generation, blob],
      );
      const fib = this.storage.get(
        `SELECT fiber_id, status, wait_kind, wait_event FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
      if (fib && fib.status === "WAITING" && fib.wait_kind === "WaitEvent" && fib.wait_event === eventName) {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
          [executionId],
        );
        woke = true;
      }
    });
    if (woke && !this.#turnQueues.has(executionId)) this.syncAlarm();
    return woke;
  }

  requestCancel(executionId: string, opts?: { force?: boolean }): void {
    assertValidExecutionId(executionId);
    const force = opts?.force === true;
    let abort = false;
    this.storage.transactionSync(() => {
      // A cancellation already on its way out through a finally block is left alone: unwinding again from inside the block would drop the rest of it.
      const at = this.storage.get(
        `SELECT f.pc, f.unwind_cde, f.status AS fiber, e.durable_name, e.replay_plan_hash, e.status FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.execution_id = ? AND f.fiber_id = 'root'`,
        [executionId],
      );
      if (!at) return;
      const wf = this.#workflowFor(at);
      const compatible = Boolean(wf && replayHashOf(wf) === (at.replay_plan_hash ?? replayHashOf(wf)));
      if (at.status === "BLOCKED") {
        // A build that can run it is loaded: unblock it and let the turn unwind it like any cancellation.
        if (compatible && at.fiber !== "COMPENSATING") {
          this.storage.run(`UPDATE _premier_executions SET status = 'RUNNING', error_cde = NULL WHERE execution_id = ?`, [executionId]);
        } else if (compatible) {
          // A rollback blocked mid-way whose build is back: it finishes its remaining compensations, force or not.
          this.storage.run(`UPDATE _premier_executions SET status = 'RUNNING', error_cde = NULL WHERE execution_id = ?`, [executionId]);
          return;
        } else if (force) {
          // Operator explicitly forced cancellation of a blocked execution whose build is not loaded.
          this.#cancelBlocked(executionId);
          return;
        } else {
          // Preserve BLOCKED + queue CANCELLING so finally/compensate still run once the compatible build is loaded.
          // A cancellation already inside its finally block is left alone (same check as below, on the stored chain).
          if (this.#cancelInFinally(at, wf, compatible)) return;
          if (at.fiber === "READY" || at.fiber === "WAITING") {
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status IN ('READY', 'WAITING')`,
              [executionId],
            );
          }
          return;
        }
      } else if (at.status !== "RUNNING") {
        return;
      } else if (force && !compatible) {
        this.#cancelBlocked(executionId);
        return;
      }
      if (this.#cancelInFinally(at, wf, compatible)) return;
      // A rollback that is already running, or an execution that ended, is left alone.
      if (at.fiber !== "READY" && at.fiber !== "WAITING") return;
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status IN ('READY', 'WAITING')`,
        [executionId],
      );
      abort = true;
    });
    // The step or model call in flight sees its signal abort; what it does with that is up to it.
    if (abort) {
      this.#turnAborts.get(executionId)?.abort(new Error("Cancelled"));
      if (!this.#turnQueues.has(executionId)) this.syncAlarm();
    }
  }

  /**
   * Resets `FAILED` compensations of `executionId` back to `PENDING` (with `attempts = 0`) and returns the execution
   * to `COMPENSATING` so operators can redrive dead-lettered rollbacks. Returns how many compensations were reset.
   */
  retryFailedCompensations(executionId: string): number {
    assertValidExecutionId(executionId);
    let reset = 0;
    this.storage.transactionSync(() => {
      const exec = this.storage.get(`SELECT status, error_cde FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
      const cnt = Number(
        this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'FAILED'`, [executionId])?.cnt ?? 0,
      );
      if (cnt === 0) return;
      reset = cnt;
      this.storage.run(
        `UPDATE _premier_compensations SET status = 'PENDING', attempts = 0, error_cde = NULL WHERE execution_id = ? AND status = 'FAILED'`,
        [executionId],
      );
      const fib = this.storage.get(`SELECT unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      let unwindBlob = fib?.unwind_cde as Uint8Array | null | undefined;
      if (unwindBlob == null) {
        const storedErr = exec.error_cde ? (decodeSafe(exec.error_cde as ArrayLike<number>) as RecordedError) : undefined;
        const innerCause =
          storedErr?.code === "PREMIER_E_COMPENSATION_FAILED" && storedErr.cause && typeof storedErr.cause === "object"
            ? (storedErr.cause as RecordedError)
            : storedErr ?? { name: "Error", message: "Compensation redrive" };
        const isCancelCause = storedErr?.code === "PREMIER_E_COMPENSATION_FAILED" && innerCause.name === "Error" && innerCause.message === "Cancelled" && !innerCause.code;
        unwindBlob = isCancelCause ? encodeSafe({ t: 4, error: new Error("Cancelled"), recorded: innerCause } satisfies Unwind) : failedWith(innerCause);
      }
      this.storage.run(
        `UPDATE _premier_executions SET status = 'RUNNING', error_cde = NULL, retry_at_ms = NULL, drive_failures = 0, updated_at_ms = ? WHERE execution_id = ?`,
        [this.clock.now(), executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'COMPENSATING', unwind_cde = ?, wake_at_ms = NULL, pending_comp = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [unwindBlob, executionId],
      );
    });
    if (reset > 0 && !this.#turnQueues.has(executionId)) this.syncAlarm();
    return reset;
  }

  /** Whether the stored unwind chain holds a cancellation (`t === 4`) whose finally block is still running. */
  #cancelInFinally(at: Record<string, unknown>, wf: CompiledWorkflow | undefined, compatible: boolean): boolean {
    if (at.unwind_cde == null) return false;
    try {
      if (wf && compatible) {
        for (let p = this.#pendingUnwind(wf, at.unwind_cde, Number(at.pc)); p; p = this.#pendingUnwind(wf, p.outer, Number(at.pc))) if (p.t === 4) return true;
        return false;
      }
      // No matching build to say where its finally blocks end: any stored cancellation counts as one still running.
      for (let p = decodeSafe(at.unwind_cde as ArrayLike<number>) as Unwind | null | undefined; p; p = p.outer) if (p.t === 4) return true;
      return false;
    } catch {
      // A chain that cannot be read is left alone rather than clobbered.
      return true;
    }
  }

  /** End an execution no loaded build can run as CANCELLED. Its compensations stay as they are: their code is not loaded. */
  #cancelBlocked(executionId: string): void {
    const recorded: RecordedError = {
      name: "CancelledError",
      code: "PREMIER_E_CANCELLED_BLOCKED",
      message: `PREMIER_E_CANCELLED_BLOCKED: "${executionId}" was cancelled while blocked; no compensation or finally ran`,
    };
    const now = this.clock.now();
    this.storage.run(`UPDATE _premier_executions SET status = 'CANCELLED', error_cde = ?, retry_at_ms = NULL, drive_failures = 0, updated_at_ms = ? WHERE execution_id = ?`, [
      encodeSafe(recorded),
      now,
      executionId,
    ]);
    this.storage.run(`UPDATE _premier_fibers SET status = 'CANCELLED', pending_comp = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
  }

  /** Executions in this cell, oldest id first; `cursor` is the last `executionId` of the previous page. */
  listExecutions(opts: { status?: string; limit?: number; cursor?: string } = {}): Array<{
    executionId: string;
    durableName: string;
    status: string;
    activeGeneration: number;
    createdAtMs: number;
    updatedAtMs: number;
  }> {
    const limit = Math.min(Math.max(1, Math.floor(Number(opts.limit ?? 100)) || 100), 1000);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status !== undefined) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.cursor !== undefined) {
      where.push("execution_id > ?");
      params.push(opts.cursor);
    }
    return this.storage
      .all(
        `SELECT execution_id, durable_name, status, active_generation, created_at_ms, updated_at_ms FROM _premier_executions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY execution_id LIMIT ?`,
        [...params, limit],
      )
      .map((r) => ({
        executionId: String(r.execution_id),
        durableName: String(r.durable_name),
        status: String(r.status),
        activeGeneration: Number(r.active_generation),
        createdAtMs: Number(r.created_at_ms),
        updatedAtMs: Number(r.updated_at_ms),
      }));
  }

  /** Every stored row of one execution, as stored (CDE columns stay encoded), for debugging and support tooling. */
  inspectExecution(executionId: string): {
    execution: Record<string, unknown>;
    fiber: Record<string, unknown> | null;
    steps: Record<string, unknown>[];
    compensations: Record<string, unknown>[];
    events: Record<string, unknown>[];
    aiLedger: Record<string, unknown>[];
  } | null {
    const execution = this.storage.get(`SELECT * FROM _premier_executions WHERE execution_id = ?`, [executionId]);
    if (!execution) return null;
    const rows = (sql: string) => this.storage.all(sql, [executionId]);
    return {
      execution,
      fiber: this.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]) ?? null,
      steps: rows(`SELECT * FROM _premier_steps WHERE execution_id = ? ORDER BY step_key`),
      compensations: rows(`SELECT * FROM _premier_compensations WHERE execution_id = ? ORDER BY comp_seq`),
      events: rows(`SELECT * FROM _premier_events WHERE execution_id = ? ORDER BY event_seq`),
      aiLedger: rows(`SELECT * FROM _premier_ai_ledger WHERE execution_id = ? ORDER BY created_at_ms, entry_id`),
    };
  }

  /** Delete channel log entries created before `olderThanMs` (batched). Returns how many rows were deleted. */
  pruneChannelLog(olderThanMs: number, limit = 1000): number {
    const seqs = this.storage
      .all(`SELECT seq FROM _premier_channel_log WHERE created_at_ms < ? ORDER BY created_at_ms, seq LIMIT ?`, [olderThanMs, limit])
      .map((r) => r.seq);
    if (!seqs.length) return 0;
    this.storage.transactionSync(() => {
      for (const seq of seqs) this.storage.run(`DELETE FROM _premier_channel_log WHERE seq = ?`, [seq]);
    });
    return seqs.length;
  }

  /** Delete up to `limit` executions that ended (COMPLETED, FAILED, CANCELLED) before `olderThanMs`, with all their rows. Returns how many. */
  pruneTerminalExecutions(olderThanMs: number, limit = 100): number {
    const ids = this.storage
      .all(
        `SELECT execution_id FROM _premier_executions WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED') AND updated_at_ms < ? ORDER BY updated_at_ms, execution_id LIMIT ?`,
        [olderThanMs, limit],
      )
      .map((r) => String(r.execution_id));
    const tables = ["_premier_fibers", "_premier_steps", "_premier_compensations", "_premier_events", "_premier_ai_ledger", "_premier_generations", "_premier_timers", "_premier_executions"];
    const blobs = ids.flatMap((id) => [
      ...this.#spillRefs(id),
      ...(this.#spilled.get(id) ?? []),
      ...(this.blobStore ? this.storage.all(`SELECT blob_key FROM _premier_blobs WHERE execution_id = ?`, [id]).map((r) => String(r.blob_key)) : []),
    ]);
    if (ids.length) {
      this.storage.transactionSync(() => {
        for (const id of ids) for (const t of tables) this.storage.run(`DELETE FROM ${t} WHERE execution_id = ?`, [id]);
      });
    }
    this.pruneChannelLog(olderThanMs);
    // After the rows are gone; `flushPendingDeletions` (and `flushAlarms`) wait for the blob store.
    // `_premier_blobs` rows are removed only after each blobStore.delete resolves, so transient failures are reaped later.
    for (const id of ids) {
      this.#spilled.delete(id);
      this.#deferredRollbacks.delete(id);
    }
    for (const k of new Set(blobs)) if ((this.#pinnedBlobs.get(k) ?? 0) === 0) this.#deleteBlob(k);
    return ids.length;
  }

  /** `pruneTerminalExecutions`, resolving once their spilled checkpoints and any orphaned ledger blobs are deleted from the blob store too. */
  async pruneTerminalExecutionsAsync(olderThanMs: number, limit = 100): Promise<number> {
    const n = this.pruneTerminalExecutions(olderThanMs, limit);
    await this.#reapOrphanBlobs();
    await this.flushPendingDeletions();
    return n;
  }

  /** `getExecutionState`, with a spilled result read back from the blob store. */
  async getExecutionStateAsync(executionId: string): Promise<ExecutionSnapshot | null> {
    return this.#hydrateState(this.getExecutionState(executionId));
  }

  async #hydrateState(state: ExecutionSnapshot | null): Promise<ExecutionSnapshot | null> {
    if (!state || tagOf(state.result)?.[0] !== SPILLOVER_TAG) return state;
    const row = this.storage.get(`SELECT result_cde FROM _premier_executions WHERE execution_id = ?`, [state.executionId]);
    if (!row?.result_cde) return null;
    return { ...state, result: await this.#load(state.executionId, row.result_cde as ArrayLike<number>) };
  }

  getExecutionState(executionId: string): ExecutionSnapshot | null {
    const row = this.storage.get(`SELECT * FROM _premier_executions WHERE execution_id = ?`, [executionId]);
    if (!row) return null;
    const fib = this.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
    return {
      executionId: String(row.execution_id),
      durableName: String(row.durable_name),
      status: String(row.status),
      activeGeneration: Number(row.active_generation),
      wakeCount: Number(row.wake_count),
      result: row.result_cde ? decodeSafe(row.result_cde as ArrayLike<number>) : undefined,
      error: row.error_cde
        ? (decodeSafe(row.error_cde as ArrayLike<number>) as ExecutionSnapshot["error"])
        : undefined,
      pc: Number(fib?.pc ?? 0),
      waitKind: (fib?.wait_kind as string | null) ?? null,
      wakeAtMs: fib?.wake_at_ms != null ? Number(fib.wake_at_ms) : null,
    };
  }

  /**
   * Run the execution until it parks or ends, or until `maxStepsPerTurn` steps ran (then it is due again at once).
   * Turns for one execution run one at a time, whoever calls.
   */
  driveTurn(executionId: string): Promise<ExecutionSnapshot | null> {
    assertValidExecutionId(executionId);
    const run = () => {
      const info = { yielded: false, keepRetryAt: false };
      const ac = new AbortController();
      this.#turnAborts.set(executionId, ac);
      this.#yielded.delete(executionId);
      // What the execution's rows point to now: a turn that supersedes one of them (a newer frame, a continueAsNew) frees its blob.
      const refs = this.#spillRefs(executionId);
      const execRow = this.storage.get(`SELECT status, durable_name, traceparent, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      const before = execRow?.status;
      if (execRow) {
        this.#turnMeta.set(executionId, {
          workflow: String(execRow.durable_name),
          generation: Number(execRow.active_generation),
          ...(execRow.traceparent ? { traceparent: String(execRow.traceparent) } : {}),
        });
      }
      const started = performance.now();
      this.#emit("turn_start", executionId);
      return this.#driveTurn(executionId, info, ac.signal)
        .finally(() => {
          if (this.#turnAborts.get(executionId) === ac) this.#turnAborts.delete(executionId);
        })
        .then(
          async (state) => {
            const durationMs = performance.now() - started;
            this.#emit("turn_end", executionId, { durationMs, status: state?.status });
            if (state && state.status !== before && TERMINAL.has(state.status)) {
              this.#emit(`execution_${state.status.toLowerCase()}` as PremierLifecycleEventType, executionId, { durationMs, status: state.status, ...(state.error ? { error: { name: String(state.error.name ?? "Error"), message: String(state.error.message ?? ""), code: state.error.code }, code: state.error.code } : {}) });
            }
            this.#turnMeta.delete(executionId);
            await this.#collect(executionId, refs);
            return state;
          },
          async (err) => {
            // An injected crash is the process dying: nothing runs after it. Any other failed turn still frees what it spilled.
            if (!isCrash(err)) {
              const errCode = codeOf(err);
              this.#emit("turn_end", executionId, { durationMs: performance.now() - started, status: "error", code: errCode == null ? undefined : this.#scrub(String(errCode)) });
              this.#turnMeta.delete(executionId);
              await this.#collect(executionId, refs).catch((e) => console.error("Premier: spilled checkpoint collection failed", e));
            } else {
              this.#turnMeta.delete(executionId);
            }
            throw err;
          },
        )
        .then(
          (state) => {
            // A turn that yielded or parked a compensation backoff keeps the retry time it set.
            if (info.yielded) {
              this.#yielded.add(executionId);
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0 WHERE execution_id = ?`, [executionId]);
            } else if (info.keepRetryAt) {
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0 WHERE execution_id = ?`, [executionId]);
            } else {
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0, retry_at_ms = NULL WHERE execution_id = ? AND retry_at_ms IS NOT NULL`, [executionId]);
            }
            this.syncAlarm();
            return state;
          },
          (err) => {
            if (!isCrash(err)) {
              this.#turnFailed(executionId, err);
              this.syncAlarm();
            }
            throw err;
          },
        )
        // After the retry bookkeeping: a blob-store read that fails here is the caller's error, not a failed turn.
        .then((state) => this.#hydrateState(state));
    };
    return this.#enqueue(executionId, run);
  }

  /** Run `work` after everything already queued for the execution, and before anything queued later. */
  #enqueue<T>(executionId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#turnQueues.get(executionId) ?? Promise.resolve()).then(work);
    const tail = next.catch(() => {}).finally(() => {
      if (this.#turnQueues.get(executionId) === tail) this.#turnQueues.delete(executionId);
    });
    this.#turnQueues.set(executionId, tail);
    return next;
  }

  /**
   * What a cold start has to look at once, with nothing calling in: executions whose turn or rollback the eviction cut
   * off (not parked, not ended, no turn of this isolate running them), and blocked ones, because a cold start is the
   * one moment the loaded build can have changed. One whose turn threw is not here: it waits for its retry time.
   */
  #interrupted(limit = -1): string[] {
    // Each half is an index search (idx_exec_blocked, idx_fibers_status): the cost does not grow with finished executions.
    return this.storage
      .all(
        `SELECT execution_id AS id FROM _premier_executions WHERE status = 'BLOCKED' AND retry_at_ms IS NULL
         UNION
         SELECT f.execution_id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
          WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL
         UNION
         SELECT c.execution_id FROM _premier_compensations c JOIN _premier_executions e ON e.execution_id = c.execution_id
          WHERE c.status = 'LOSER' AND e.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
         ORDER BY id LIMIT ?`,
        [limit < 0 ? -1 : limit + this.#turnQueues.size],
      )
      .map((r) => String(r.id))
      .filter((id) => !this.#turnQueues.has(id));
  }

  /**
   * Set the cell's one alarm to the earliest pending wake of any execution, or clear it when there is none. A Durable
   * Object has a single alarm and the last `setAlarm` wins, so this is the only place that sets it: it runs after every
   * turn, at the end of `alarm()` and at a cold start. Until the first alarm of a cold start, a cut-off turn is due now.
   * A blocked execution has no wake time: only a cold start looks at it again.
   */
  syncAlarm(): void {
    const next = this.storage.get(`SELECT MIN(t) AS t FROM (${DUE_TIMED_SQL} UNION ALL SELECT MIN(due_at_ms), NULL FROM _premier_timers WHERE fired = 0)`, [
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ])?.t;
    const hasReady = this.storage
      .all(
        `SELECT f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
          WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL
          LIMIT ?`,
        [this.#turnQueues.size + 1],
      )
      .some((r) => !this.#turnQueues.has(String(r.id)));
    const now = this.clock.now();
    let at: number | null = hasReady || (!this.#recovered && this.#interrupted(1).length > 0) ? now : next == null ? null : Number(next);
    if (next != null && at !== null) at = Math.min(at, Number(next));
    if (this.retentionMs > 0) {
      const oldest = this.storage.get(
        `SELECT MIN(updated_at_ms) AS t FROM _premier_executions WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED')`,
      )?.t;
      if (oldest != null) {
        const gcAt = Number(oldest) + this.retentionMs + 1;
        at = at === null ? gcAt : Math.min(at, gcAt);
      }
    }
    if (this.blobStore) {
      const orphan = this.storage.get(
        `SELECT 1 AS found FROM _premier_blobs b WHERE NOT EXISTS (SELECT 1 FROM _premier_executions e WHERE e.execution_id = b.execution_id) LIMIT 1`,
      );
      if (orphan) {
        const reapAt = now + 60_000;
        at = at === null ? reapAt : Math.min(at, reapAt);
      }
    }
    if (at === null) this.storage.deleteAlarm?.();
    else this.storage.setAlarm(at);
  }

  /** Resolves once every alarm write issued so far has reached the platform (a no-op on a synchronous storage). */
  async flushAlarms(): Promise<void> {
    await this.storage.flushAlarms?.();
    await this.flushPendingDeletions();
  }

  /**
   * What the Durable Object's `alarm()` does: drive every execution whose wake or retry time has come, then re-arm.
   * Returns how many turns it drove. They run side by side, at most `maxConcurrentAlarmTurns` at once (each execution
   * still one turn at a time), so a slow step holds back only its own execution. One that throws does not stop the
   * others; `#turnFailed` says when it is tried again. One that yields at `maxStepsPerTurn` waits for the next alarm.
   */
  async alarm(): Promise<number> {
    const running = new Set<Promise<void>>();
    /** Yielded during this alarm: due again at once, but left to the next alarm so this one ends. */
    const deferred = new Set<string>();
    const backlog: string[] = [];
    /** Turns this alarm launched (already in `running`) or already waits on: one waiter per busy execution. */
    const mine = new Set<string>();
    let active = 0;
    let driven = 0;
    let crashed: unknown;
    const max = this.maxConcurrentAlarmTurns;
    const candidate = (id: string): boolean => !this.#turnQueues.has(id) && !deferred.has(id);
    // Only as many rows as could be driven, plus the ones that will be skipped: never the whole due set.
    const dueRows = (bound: number, limit: number) =>
      this.storage.all(`SELECT t, id FROM (${DUE_SQL}) ORDER BY t, id LIMIT ?`, [bound, bound, limit + this.#turnQueues.size + deferred.size]);
    const launch = (id: string): void => {
      driven++;
      active++;
      mine.add(id);
      const turn: Promise<void> = this.driveTurn(id)
        .then(
          () => {
            if (this.#yielded.delete(id)) deferred.add(id);
          },
          (err) => {
            if (isCrash(err)) crashed ??= err;
            else console.error(`Premier alarm: execution "${id}" could not be driven`, err);
          },
        )
        .finally(() => {
          active--;
          mine.delete(id);
          running.delete(turn);
        });
      running.add(turn);
    };
    const driveDue = (): void => {
      const now = this.clock.now();
      const rows = dueRows(now, Math.max(0, max - active));
      // Due, but a caller's turn has it: stay open until that turn ends, then look again. Returning now would re-arm to a time already past.
      for (const r of rows) {
        const id = String(r.id);
        const busy = this.#turnQueues.get(id);
        if (busy && !deferred.has(id) && !mine.has(id)) {
          mine.add(id);
          const wait: Promise<void> = busy.then(() => {
            mine.delete(id);
            running.delete(wait);
          });
          running.add(wait);
        }
      }
      for (const r of rows) if (active < max && candidate(String(r.id))) launch(String(r.id));
      // A cold start's cut-off turns, as many as there is room for; the rest wait for a turn to end.
      if (!this.#recovered) backlog.push(...this.#interrupted());
      this.#recovered = true;
      const waiting = backlog.splice(0).filter(candidate);
      while (waiting.length && active < max) launch(waiting.shift()!);
      backlog.push(...waiting);
    };
    driveDue();
    // The platform delivers no second alarm while this one is open. So while a slow step keeps it open, whatever
    // comes due meanwhile is driven from here, at its time, instead of waiting for that step.
    while (running.size && !crashed) {
      const next = dueRows(Number.MAX_SAFE_INTEGER, 1).find((r) => candidate(String(r.id)))?.t;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const racers: Promise<void>[] = [...running];
      // At the cap only a turn ending makes room, so there is no time to wait for.
      if (next != null && active < max) racers.push(new Promise((wake) => (timer = setTimeout(wake, Math.min(Math.max(0, Number(next) - this.clock.now()), 0x7fffffff)))));
      await Promise.race(racers);
      clearTimeout(timer);
      if (!crashed) driveDue();
    }
    if (crashed) throw crashed;
    if (this.retentionMs > 0) this.pruneTerminalExecutions(this.clock.now() - this.retentionMs);
    if (this.blobStore) await this.#reapOrphanBlobs();
    this.syncAlarm();
    await this.flushAlarms();
    return driven;
  }

  /**
   * A turn threw something the runtime has no better answer to (storage refused a write, say). The alarm tries again
   * after a minute, then two, doubling up to an hour. The eighth failure in a row is the last: the execution rolls back
   * and ends FAILED with the error, and one whose rollback is what keeps failing ends FAILED as it stands.
   */
  #turnFailed(executionId: string, err: unknown): void {
    const now = this.clock.now();
    let deadLetter: RecordedError | undefined;
    this.storage.transactionSync(() => {
      const row = this.storage.get(
        `SELECT e.status, e.drive_failures AS n, e.retry_at_ms AS retry, f.status AS fiber FROM _premier_executions e JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root' WHERE e.execution_id = ?`,
        [executionId],
      );
      if (row?.status !== "RUNNING") return;
      // A caller that drives again before the retry time gets its error, but only the scheduled attempts count.
      if (row.retry != null && Number(row.retry) > now) return;
      const n = Number(row.n) + 1;
      if (n < MAX_TURN_ATTEMPTS) {
        this.storage.run(`UPDATE _premier_executions SET drive_failures = ?, retry_at_ms = ? WHERE execution_id = ?`, [
          n,
          now + Math.min(60_000 * 2 ** (n - 1), 3_600_000),
          executionId,
        ]);
        return;
      }
      const cause = recordableError(err, (s) => this.#scrub(s));
      const recorded: RecordedError = {
        name: "TurnError",
        code: "PREMIER_E_TURN_FAILED",
        message: `PREMIER_E_TURN_FAILED: execution "${executionId}" could not be driven after ${n} attempts: ${cause.message}`,
        cause,
      };
      deadLetter = recorded;
      if (row.fiber === "COMPENSATING") {
        this.storage.run(`UPDATE _premier_executions SET status = 'FAILED', error_cde = ?, drive_failures = 0, retry_at_ms = NULL, updated_at_ms = ? WHERE execution_id = ?`, [
          encodeSafe(recorded),
          now,
          executionId,
        ]);
        this.storage.run(`UPDATE _premier_fibers SET status = 'FAILED', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
        return;
      }
      this.#startRollback(executionId, failedWith(recorded));
      // The rollback gets its own count, and its first turn is due now.
      this.storage.run(`UPDATE _premier_executions SET drive_failures = 0, retry_at_ms = ? WHERE execution_id = ?`, [now, executionId]);
    });
    if (deadLetter) {
      this.#emit("dead_letter", executionId, { reason: "turn_attempts_exhausted", code: deadLetter.code, error: { name: deadLetter.name, message: deadLetter.message, code: deadLetter.code } });
    }
  }

  /** From here on the execution only rolls back and then ends: nothing in the workflow gets to handle what `unwindBlob` holds. */
  #startRollback(executionId: string, unwindBlob: Uint8Array): void {
    this.storage.run(
      `UPDATE _premier_fibers SET status = 'COMPENSATING', res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, unwind_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
      [unwindBlob, executionId],
    );
  }

  #block(executionId: string, name: string, code: string, message: string): void {
    this.storage.run(`UPDATE _premier_executions SET status = 'BLOCKED', error_cde = ? WHERE execution_id = ?`, [
      encodeSafe({ name, message: `${code}: ${message}`, code } satisfies RecordedError),
      executionId,
    ]);
    this.#emit("blocked", executionId, { status: "BLOCKED", code, error: { name, message, code } });
  }

  /**
   * Deploy safety. What an execution stored (its frame, step rows and compensation rows) can only be read by a build
   * with the replay hash of the build that wrote it. On any other build nothing of the workflow runs and none of
   * that changes: the execution is BLOCKED with PREMIER_E_VERSION_MISMATCH until a turn finds a matching build loaded.
   */
  #frameLayoutMatches(executionId: string, exec: Record<string, unknown>, wf: CompiledWorkflow): boolean {
    const loaded = replayHashOf(wf);
    // A row written before the hash was recorded has nothing to compare with: it is allowed, and this build becomes its build.
    const stored = exec.replay_plan_hash ?? loaded;
    if (stored === loaded) {
      if (exec.replay_plan_hash == null || exec.status === "BLOCKED") {
        this.storage.transactionSync(() => {
          this.storage.run(`UPDATE _premier_executions SET replay_plan_hash = ?, status = 'RUNNING', error_cde = NULL WHERE execution_id = ?`, [loaded, executionId]);
        });
      }
      return true;
    }
    this.#block(
      executionId,
      "VersionMismatchError",
      "PREMIER_E_VERSION_MISMATCH",
      `execution "${executionId}" of workflow "${wf.name}" was stored by a build with replay hash ${String(stored)}, and the build now loaded has ${loaded}. Nothing was run or changed; it continues when a build with the stored hash is loaded again.`,
    );
    return false;
  }

  #isCancelling(executionId: string): boolean {
    const cur = this.storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
    return cur?.status === "CANCELLING" || cur?.pending_comp === "CANCEL";
  }

  /** Write a wait's resume value into the frame and make the fiber READY. Call inside the transaction that consumed the value's source. */
  #resume(executionId: string, frame: CompiledFrame, value: unknown, slotsBlob?: Uint8Array): void {
    if (frame.$resSlot) {
      frame.s[frame.$resSlot] = value;
      frame.$resSlot = null;
    }
    this.storage.run(
      `UPDATE _premier_fibers SET status = 'READY', res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
      [slotsBlob ?? this.#encFor(executionId, frame.s, "checkpoint"), executionId],
    );
  }

  /** Puts a wait's resume value into the frame and stores (spills) the frame `#resume` then commits. */
  #resumeBlob(executionId: string, frame: CompiledFrame, value: unknown): Promise<Uint8Array> {
    if (frame.$resSlot) {
      frame.s[frame.$resSlot] = value;
      frame.$resSlot = null;
    }
    return this.#store(executionId, frame.s, "checkpoint");
  }

  /**
   * A turn. State or a return value that no checkpoint can hold would fail every later turn the same way, so it ends
   * the execution instead: whatever the failed write was part of is rolled back with it, and the rollback runs.
   */
  async #driveTurn(executionId: string, info: { yielded: boolean; keepRetryAt: boolean }, signal: AbortSignal): Promise<ExecutionSnapshot | null> {
    while (true) {
      try {
        return await this.#turn(executionId, info, signal);
      } catch (err) {
        if (!isUnstorableError(err)) throw err;
        const fib = this.storage.get(
          `SELECT f.status FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.execution_id = ? AND f.fiber_id = 'root' AND e.status = 'RUNNING'`,
          [executionId],
        );
        // A rollback that cannot read what it stored is not started over: `#turnFailed` bounds it.
        if (!fib || fib.status === "COMPENSATING") throw err;
        const message =
          err.code === "PREMIER_E301"
            ? this.#scrub(err.message)
            : `${err.code}: execution "${executionId}" holds state or returns a value that cannot be checkpointed: ${err.message}`;
        this.#startRollback(executionId, failedWith({ name: err.name || "CdeError", code: err.code, message }));
      }
    }
  }

  async #turn(executionId: string, info: { yielded: boolean; keepRetryAt: boolean }, signal: AbortSignal): Promise<ExecutionSnapshot | null> {
    // A turn cut off between a block and its flush leaves nothing behind: that block runs again from its checkpoint.
    this.#deferredRollbacks.delete(executionId);
    const turnSecrets = new Set<string>();
    this.#turnSecrets.set(executionId, turnSecrets);
    try {
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_executions SET wake_count = wake_count + 1, updated_at_ms = ? WHERE execution_id = ?`,
        [this.clock.now(), executionId],
      );
    });

    let stepsInTurn = 0;
    while (true) {
      // Every pass of this loop starts from what is stored, so the turn can stop at any pass: past the cap it yields
      // and the execution is due again at once, leaving the isolate to other executions and other alarms.
      let exec: Record<string, unknown> | undefined;
      let fib: Record<string, unknown> | undefined;
      this.storage.transactionSync(() => {
        exec = this.storage.get(`SELECT * FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        fib = this.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      });
      if (!exec || !fib || exec.status === "COMPLETED" || exec.status === "FAILED" || exec.status === "CANCELLED") {
        // A race loser that committed after its run ended, and that a crash kept from being undone: undo it now if its build matches.
        const done = exec ? this.#workflowFor(exec) : undefined;
        if (done && exec && replayHashOf(done) === (exec.replay_plan_hash ?? replayHashOf(done))) {
          await this.#runCompensations(executionId, done, `status = 'LOSER'`, [], new Set());
        }
        return this.getExecutionState(executionId);
      }
      this.#turnMeta.set(executionId, {
        workflow: String(exec.durable_name),
        generation: Number(exec.active_generation),
        ...(exec.traceparent ? { traceparent: String(exec.traceparent) } : {}),
      });
      // Checked after the terminal statuses, so an execution that just ended is never marked as yielded.
      if (++stepsInTurn > this.maxStepsPerTurn) {
        this.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`, [this.clock.now(), executionId]);
        info.yielded = true;
        return this.getExecutionState(executionId);
      }
      const wf = this.#workflowFor(exec);
      if (!wf) {
        // Like a build that cannot read the frame: nothing runs, and a build that has the workflow again carries on.
        this.#block(
          executionId,
          "WorkflowNotRegisteredError",
          "PREMIER_E_WORKFLOW_NOT_REGISTERED",
          `execution "${executionId}" belongs to workflow "${String(exec.durable_name)}", which the build now loaded does not have. Nothing was run or changed; it continues when a build with that workflow is loaded again.`,
        );
        return this.getExecutionState(executionId);
      }
      if (!this.#frameLayoutMatches(executionId, exec, wf)) return this.getExecutionState(executionId);

      // Before the frame is read: a rollback needs only the compensation rows, and it is what a frame that cannot be read ends in.
      if (fib.status === "COMPENSATING") {
        if (exec.retry_at_ms != null && Number(exec.retry_at_ms) > this.clock.now()) {
          info.keepRetryAt = true;
          return this.getExecutionState(executionId);
        }
        const backedOff = await this.#rollback(executionId, wf, decodeSafe(fib.unwind_cde as ArrayLike<number>) as Unwind);
        if (backedOff) {
          info.keepRetryAt = true;
          return this.getExecutionState(executionId);
        }
        continue;
      }

      const slotsRaw = await this.#hydrate(executionId, fib.slots_cde as ArrayLike<number>);
      const slots = this.#dec(slotsRaw) as Record<string, unknown>;
      const pendingCompRaw = await this.#decodePendingComp(executionId, fib.pending_comp);
      const frame: CompiledFrame = {
        $pc: Number(fib.pc),
        $loop: Number(fib.loop_iter),
        $rng: Number(fib.rng_seq),
        $resSlot: (fib.res_slot as string | null) ?? null,
        $comp: pendingCompRaw,
        s: slots,
      };

      const activeGen = Number(exec.active_generation);

      // Every unwind move is written to storage and the loop carries on from there, so an eviction resumes it.
      if (fib.status === "CANCELLING" || fib.pending_comp === "CANCEL") {
        // Only a sleep or an event wait stores the frame where the workflow stands. Otherwise the frame is the last
        // checkpoint and a step after it may have run (it is in backoff, or its turn was cut): try advancing a copy
        // to that operation, adopting it only if it stays inside every try/catch the stored frame is in.
        if (fib.wait_kind !== "Sleep" && fib.wait_kind !== "WaitEvent") {
          const ahead: CompiledFrame = { ...frame, s: this.#dec(slotsRaw) as Record<string, unknown> };
          try {
            this.#runInTurnToken(executionId, () => wf.step(ahead, this.#makeDurableCtx(executionId, ahead, activeGen), undefined, false));
          } catch {
            // the cancellation outranks what the workflow threw on the way
          }
          await this.#flushDeferredRollbacks(executionId);
          const guards = (pc: number) =>
            (wf.exTable ?? []).filter(
              (r) =>
                (r.try_start_pc <= pc && pc <= r.try_end_pc) ||
                (r.catch_pc != null && r.catch_end_pc != null && r.catch_pc <= pc && pc <= r.catch_end_pc),
            );
          const after = guards(ahead.$pc);
          if (guards(frame.$pc).every((r) => after.includes(r))) Object.assign(frame, ahead);
        }
        await this.#unwind(executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
        continue;
      }

      // A wait ends in one transaction that also stores what the workflow resumes with, so the frame in
      // storage is always enough to continue from. A WaitEvent fiber is READY once deliverEvent woke it.
      if (fib.wait_kind === "WaitEvent") {
        const eventName = String(fib.wait_event);
        // Only this turn consumes the execution's events, so the one peeked at is the one taken below.
        const peek = this.#nextEvent(executionId, eventName, activeGen);
        const resumed = peek && (await this.#resumeBlob(executionId, frame, decodeSafe(peek.payload_cde as ArrayLike<number>)));
        let racedCancel = false;
        const consumed = this.storage.transactionSync(() => {
          if (this.#isCancelling(executionId)) {
            racedCancel = true;
            return false;
          }
          const ev = this.#takeEvent(executionId, eventName, activeGen);
          if (ev) this.#resume(executionId, frame, ev.payload, resumed || undefined);
          return !!ev;
        });
        if (racedCancel) continue;
        if (!consumed) {
          if (fib.wake_at_ms == null || this.clock.now() < Number(fib.wake_at_ms)) return this.getExecutionState(executionId);
          const err = Object.assign(new Error(`Timeout waiting for event "${eventName}"`), { code: "PREMIER_E_WAIT_TIMEOUT" });
          await this.#unwind(executionId, wf, frame, { t: 2, error: err });
          continue;
        }
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      } else if (fib.status === "WAITING") {
        // Sleep, or the backoff before a step's next attempt.
        if (fib.wake_at_ms != null && this.clock.now() < Number(fib.wake_at_ms)) return this.getExecutionState(executionId);
        const resumed = await this.#resumeBlob(executionId, frame, undefined);
        let racedCancel = false;
        this.storage.transactionSync(() => {
          if (this.#isCancelling(executionId)) {
            racedCancel = true;
            return;
          }
          this.#resume(executionId, frame, undefined, resumed);
        });
        if (racedCancel) continue;
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      }

      const ctx = this.#makeDurableCtx(executionId, frame, activeGen);
      let outcome: ReturnType<CompiledWorkflow["step"]>;
      const createdOps: DurableOp[] = [];
      const prevTracker = this.#opTracker;
      this.#opTracker = createdOps;
      try {
        outcome = this.#runInTurnToken(executionId, () => wf.step(frame, ctx, undefined, false));
      } catch (err) {
        this.#opTracker = prevTracker;
        await this.#flushDeferredRollbacks(executionId);
        await this.#unwind(executionId, wf, frame, { t: 2, error: err });
        continue;
      } finally {
        this.#opTracker = prevTracker;
      }
      await this.#flushDeferredRollbacks(executionId);
      if (createdOps.length > 0) {
        const dropped = this.#findDroppedOp(createdOps, outcome.kind === "SUSPEND" ? outcome.op : undefined);
        if (dropped) {
          await this.#unwind(executionId, wf, frame, { t: 2, error: dropped });
          continue;
        }
      }

      // The finally block an unwind was waiting for has ended (a cancellation is not stopped by a `return` in it either).
      const pending = this.#pendingUnwind(wf, fib.unwind_cde, frame.$pc);
      if (pending && (outcome.kind === "END_FINALLY" || (outcome.kind === "RETURN" && pending.t === 4))) {
        await this.#unwind(executionId, wf, frame, pending);
        continue;
      }

      if (outcome.kind === "END_FINALLY") {
        const comp = frame.$comp;
        frame.$comp = null;
        const table = wf.exTable ?? [];
        const currentRegion = table.find((r) => r.finally_pc !== null && frame.$pc >= r.finally_pc && frame.$pc < r.after_finally_pc);

        if (comp && (comp.t === 1 || (comp.t === 2 && typeof comp.target === "number"))) {
          const pc = frame.$pc;
          const within = (lo: number | null | undefined, hi: number | null | undefined): boolean => lo != null && hi != null && pc >= lo && pc <= hi;
          const targetIn = (r: CompiledExRegion, target: number): boolean =>
            (target >= r.try_start_pc && target <= r.try_end_pc) ||
            (r.catch_pc != null && r.catch_end_pc != null && target >= r.catch_pc && target <= r.catch_end_pc);
          let outerRegion: CompiledExRegion | undefined;
          for (const r of table) {
            if (r === currentRegion || r.finally_pc == null) continue;
            if (pc >= r.finally_pc && pc < r.after_finally_pc) continue;
            if (!within(r.try_start_pc, r.try_end_pc) && !within(r.catch_pc, r.catch_end_pc)) continue;
            if (comp.t === 2 && typeof comp.target === "number" && targetIn(r, comp.target)) continue;
            if (!outerRegion || r.after_finally_pc - r.try_start_pc < outerRegion.after_finally_pc - outerRegion.try_start_pc) {
              outerRegion = r;
            }
          }
          if (outerRegion && outerRegion.finally_pc != null) {
            if (outerRegion.finally_live) {
              for (const slot of Object.keys(frame.s)) if (!outerRegion.finally_live.includes(slot)) delete frame.s[slot];
            }
            frame.$comp = comp;
            frame.$pc = outerRegion.finally_pc;
            const compEncoded = await this.#encodePendingComp(executionId, comp);
            const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
            this.storage.transactionSync(() => {
              if (this.#isCancelling(executionId)) return;
              this.storage.run(
                `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
                [frame.$pc, frame.$loop, frame.$rng, compEncoded, slotsBlob, executionId],
              );
            });
            continue;
          }
        }

        if (comp && comp.t === 1) {
          // Pending `return v` from inside try/catch completes now after all enclosing finally blocks!
          const resultBlob = await this.#store(executionId, comp.v, "workflow return");
          const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
          let racedCancel = false;
          this.storage.transactionSync(() => {
            if (this.#isCancelling(executionId)) {
              racedCancel = true;
              return;
            }
            this.storage.run(
              `UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
              [resultBlob, this.clock.now(), executionId],
            );
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
              [frame.$pc, frame.$rng, slotsBlob, executionId],
            );
          });
          if (racedCancel) continue;
          return this.getExecutionState(executionId);
        }
        if (comp && comp.t === 2 && typeof comp.target === "number") {
          frame.$pc = comp.target;
        } else if (currentRegion) {
          frame.$pc = currentRegion.after_finally_pc;
        }
        const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
        this.storage.transactionSync(() => {
          if (this.#isCancelling(executionId)) return;
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, slotsBlob, executionId],
          );
        });
        continue;
      }

      if (outcome.kind === "RETURN") {
        const resultBlob = await this.#store(executionId, outcome.value, "workflow return");
        const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
        let racedCancel = false;
        this.storage.transactionSync(() => {
          if (this.#isCancelling(executionId)) {
            racedCancel = true;
            return;
          }
          this.storage.run(
            `UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
            [resultBlob, this.clock.now(), executionId],
          );
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$rng, slotsBlob, executionId],
          );
        });
        if (racedCancel) continue;
        return this.getExecutionState(executionId);
      }

      if (outcome.kind === "CONTINUE_AS_NEW") {
        const canRes = await this.#continueAsNew(executionId, wf, frame, activeGen, outcome.input);
        if (!canRes.ok) {
          await this.#unwind(executionId, wf, frame, { t: 2, error: canRes.error });
        }
        continue;
      }

      if (outcome.kind === "SUSPEND") {
        const op = outcome.op;
        if (!(op instanceof DurableOp)) {
          throw new PremierUncompiledFrameError(`Expected cold DurableOp at PC ${frame.$pc}`);
        }
        const suspendResult = await this.#handleSuspendOp(executionId, wf, frame, op, activeGen, "root", signal);
        if (suspendResult.parked) return this.getExecutionState(executionId);
        if (suspendResult.continuedAsNew) continue;
        if (suspendResult.threw) {
          await this.#unwind(executionId, wf, frame, { t: 2, error: suspendResult.error });
          continue;
        }
        const compEncoded = await this.#encodePendingComp(executionId, frame.$comp);
        let value = suspendResult.value;
        let inTxFailed: { error: unknown } | undefined;
        // An effect committed with the frame (ctx.mutate) produces its value inside the transaction; a buffered event's is known before it.
        const known = !suspendResult.inTx || suspendResult.preview;
        const slotsBlob = known ? await this.#resumeBlob(executionId, frame, suspendResult.preview ? suspendResult.preview.value : value) : undefined;
        const writeFrame = (blob: Uint8Array): void =>
          void this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, pending_comp = CASE WHEN status = 'CANCELLING' THEN pending_comp ELSE ? END, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, compEncoded, blob, executionId],
          );
        let spillAfter: Uint8Array | undefined;
        let spillStepVal: Uint8Array | undefined;
        try {
          this.storage.transactionSync(() => {
            if (suspendResult.inTx) {
              try {
                value = suspendResult.inTx();
              } catch (error) {
                inTxFailed = { error };
                throw error; // rolls the transaction back
              }
            }
            if (slotsBlob) return writeFrame(slotsBlob);
            if (frame.$resSlot) {
              frame.s[frame.$resSlot] = value;
              frame.$resSlot = null;
            }
            const blob = this.#encFor(executionId, frame.s, "checkpoint");
            if (!this.blobStore || blob.byteLength <= this.spilloverThresholdBytes || !suspendResult.stepWhere) return writeFrame(blob);
            // Too large for the row, and nothing awaits inside a transaction: the effect commits with a row recording its
            // result, and the frame (and large result, if over threshold) are spilled and written after.
            const valBlob = this.#encFor(executionId, value, "ctx.mutate");
            const inlineVal = valBlob.byteLength <= this.spilloverThresholdBytes ? valBlob : null;
            if (!inlineVal) spillStepVal = valBlob;
            this.storage.run(
              `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde) VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?)`,
              [...suspendResult.stepWhere, `idem:${String(suspendResult.stepWhere[2])}`, inlineVal],
            );
            spillAfter = blob;
          });
        } catch (err) {
          if (!inTxFailed) throw err;
          await this.#unwind(executionId, wf, frame, { t: 2, error: inTxFailed.error });
          continue;
        }
        if (spillAfter) {
          const spilled = await this.#spill(executionId, spillAfter);
          const spilledVal = spillStepVal ? await this.#spill(executionId, spillStepVal) : undefined;
          this.storage.transactionSync(() => {
            if (spilledVal && suspendResult.stepWhere) {
              this.storage.run(
                `UPDATE _premier_steps SET result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
                [spilledVal, ...suspendResult.stepWhere],
              );
            }
            writeFrame(spilled);
          });
        }
        if (suspendResult.inTx) this.maybeCrash(`after-${op.kind === "mutate" ? "mutate" : "wake"}:${String((op.payload as { label?: unknown }).label)}`);
      }
    }
    } finally {
      turnSecrets.clear();
      this.#turnSecrets.delete(executionId);
    }
  }

  async #continueAsNew(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    activeGen: number,
    nextInput: unknown,
  ): Promise<{ ok: true } | { ok: false; error: Error }> {
    const pending = this.storage.get(
      `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status IN ('PENDING', 'LOSER')`,
      [executionId],
    );
    if (pending && Number(pending.cnt) > 0) {
      return {
        ok: false,
        error: Object.assign(new Error("PendingCompensationsError: cannot continueAsNew with active compensations"), {
          code: "PREMIER_E_PENDING_COMPENSATIONS",
        }),
      };
    }
    const nextGen = activeGen + 1;
    const nextSlots: Record<string, unknown> = Object.create(null);
    if (wf.inputSlot) nextSlots[wf.inputSlot] = nextInput;
    const encodedSlots = await this.#store(executionId, nextSlots);
    const now = this.clock.now();
    let racedPending = false;
    let racedCancel = false;
    this.storage.transactionSync(() => {
      // Re-check inside the transaction: a late ctx.race loser or a requestCancel may have arrived during the async spill.
      const again = this.storage.get(
        `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status IN ('PENDING', 'LOSER')`,
        [executionId],
      );
      if (again && Number(again.cnt) > 0) {
        racedPending = true;
        return;
      }
      const fib = this.storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      if (fib?.status === "CANCELLING" || fib?.pending_comp === "CANCEL") {
        racedCancel = true;
        return;
      }
      this.storage.run(
        `INSERT INTO _premier_generations (execution_id, generation, archived_at) VALUES (?, ?, ?)`,
        [executionId, activeGen, now],
      );
      // Keep only the latest archived generation row so long-running continueAsNew loops stay O(1) in SQLite storage.
      this.storage.run(`DELETE FROM _premier_generations WHERE execution_id = ? AND generation < ?`, [executionId, activeGen]);
      // Reclaim prior-generation rows so long-running continueAsNew loops stay O(1) in SQLite storage. Events not yet
      // consumed are kept for the next generation, and AI spend is rolled up into one row: the budget is per execution.
      this.storage.run(`DELETE FROM _premier_steps WHERE execution_id = ?`, [executionId]);
      this.storage.run(`DELETE FROM _premier_events WHERE execution_id = ? AND consumed = 1`, [executionId]);
      this.storage.run(`DELETE FROM _premier_compensations WHERE execution_id = ?`, [executionId]);
      const spent = this.#committedAiNanos(executionId);
      this.storage.run(`DELETE FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId]);
      if (spent > 0n) {
        this.storage.run(
          `INSERT INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms) VALUES (?, ?, '__prior_generations__', 'SETTLED', ?, ?, ?)`,
          [`${executionId}:spent-before-g${nextGen}`, executionId, spent.toString(), spent.toString(), now],
        );
      }
      this.storage.run(`DELETE FROM _premier_timers WHERE execution_id = ?`, [executionId]);
      this.storage.run(
        `UPDATE _premier_executions SET active_generation = ?, updated_at_ms = ? WHERE execution_id = ?`,
        [nextGen, now, executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', pc = 0, loop_iter = 0, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
        [frame.$rng, encodedSlots, executionId],
      );
    });
    if (racedPending) {
      return {
        ok: false,
        error: Object.assign(new Error("PendingCompensationsError: cannot continueAsNew with active compensations"), {
          code: "PREMIER_E_PENDING_COMPENSATIONS",
        }),
      };
    }
    if (racedCancel) return { ok: true };
    return { ok: true };
  }

  /** AI spend the execution is committed to: settled costs, and the worst case of calls whose cost is not known. */
  #committedAiNanos(executionId: string): bigint {
    let committed = 0n;
    for (const r of this.storage.all(`SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId])) {
      if (r.status === "REFUNDED") continue;
      committed += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
    }
    return committed;
  }

  #nextEvent(executionId: string, eventName: string, activeGen: number): Record<string, unknown> | undefined {
    return this.storage.get(
      `SELECT event_seq, payload_cde FROM _premier_events
       WHERE execution_id = ? AND event_key = ? AND consumed = 0 AND visible_gen <= ?
       ORDER BY event_seq ASC LIMIT 1`,
      [executionId, eventName, activeGen],
    );
  }

  /** Consume the oldest buffered event of that name, if any. The caller's transaction must also store the payload. */
  #takeEvent(executionId: string, eventName: string, activeGen: number): { payload: unknown } | null {
    const row = this.#nextEvent(executionId, eventName, activeGen);
    if (!row) return null;
    this.storage.run(`UPDATE _premier_events SET consumed = 1 WHERE event_seq = ?`, [row.event_seq]);
    return { payload: decodeSafe(row.payload_cde as ArrayLike<number>) };
  }

  #makeSecretResolver(executionId: string, activeSecrets?: Set<string>): (ref: unknown) => Secret<string> {
    return (ref: unknown): Secret<string> => {
      // A live SecretRef or one restored from a checkpoint: both carry the codec brand, which data cannot forge.
      const t = tagOf(ref);
      const p = t?.[0] === 40965 ? t[1] : null;
      // a bare key name is the payload earlier builds checkpointed
      const keyName = typeof p === "string" ? p : (p as { keyName?: unknown } | null)?.keyName;
      if (typeof keyName !== "string" || !keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
      const val = Object.hasOwn(this.secrets, keyName) ? this.secrets[keyName] : undefined;
      if (typeof val !== "string") throw new Error(`Missing secret: ${keyName}`);
      recordActiveSecret(activeSecrets, val);
      recordActiveSecret(this.#turnSecrets.get(executionId), val);
      return new Secret(val);
    };
  }

  async #handleSuspendOp(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    op: DurableOp,
    activeGen: number,
    fiberId: string,
    branchAbortSignal?: AbortSignal,
    /** In a branch: collects the keys of the compensations it registered, for `#orderBranchCompensations`. */
    branchComps?: string[],
  ): Promise<OpResult> {
    const kind = op.kind;
    const payload = op.payload as Record<string, unknown>;
    if (kind === "now") return { parked: false, value: this.clock.now() };

    // Parking writes the root fiber; a branch has no fiber of its own to park.
    if ((kind === "sleep" || kind === "waitEvent") && fiberId !== "root") {
      const err = coded("PREMIER_E_WAIT_IN_BRANCH", `ctx.${kind}("${String(payload.label)}") cannot wait inside ctx.all/race/map; await it before or after the group`);
      return { parked: false, threw: true, error: err };
    }

    if (kind === "sleep") {
      let wakeAt: number;
      try {
        wakeAt = this.clock.now() + parseDurationMs(payload.duration as string | number);
      } catch (error) {
        return { parked: false, threw: true, error };
      }
      const compEncoded = await this.#encodePendingComp(executionId, frame.$comp);
      const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
      let racedCancel = false;
      this.storage.transactionSync(() => {
        if (this.#isCancelling(executionId)) {
          racedCancel = true;
          return;
        }
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'Sleep', wait_label = ?, wake_at_ms = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, wakeAt, compEncoded, slotsBlob, executionId],
        );
      });
      if (racedCancel) return { parked: false, threw: true, error: new Error("Cancelled") };
      return { parked: true };
    }

    if (kind === "waitEvent") {
      const eventName = String(payload.eventName);
      if (this.#nextEvent(executionId, eventName, activeGen)) {
        // Only this turn consumes the execution's events, so the one peeked at is the one taken.
        const peek = this.#nextEvent(executionId, eventName, activeGen)!;
        return { parked: false, inTx: () => this.#takeEvent(executionId, eventName, activeGen)?.payload, preview: { value: decodeSafe(peek.payload_cde as ArrayLike<number>) } };
      }
      let wakeAt: number | null = null;
      try {
        // `timeout: 0` is a timeout too: it fires on the next turn unless the event is already there.
        if (payload.timeout !== undefined && payload.timeout !== null) wakeAt = this.clock.now() + parseDurationMs(payload.timeout as string | number);
      } catch (error) {
        return { parked: false, threw: true, error };
      }
      const compEncoded = await this.#encodePendingComp(executionId, frame.$comp);
      const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
      let racedCancel = false;
      this.storage.transactionSync(() => {
        if (this.#isCancelling(executionId)) {
          racedCancel = true;
          return;
        }
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'WaitEvent', wait_label = ?, wait_event = ?, wake_at_ms = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, payload.eventName, wakeAt, compEncoded, slotsBlob, executionId],
        );
      });
      if (racedCancel) return { parked: false, threw: true, error: new Error("Cancelled") };
      return { parked: true };
    }

    if (kind === "mutate") {
      const apply = (): unknown => (payload.fn as (s: MutateDb, a: unknown) => unknown)(sandboxedDb(this.storage), payload.args);
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, String(payload.label));
      const where = [executionId, fiberId, stepKey];
      // The root fiber commits the effect together with its frame checkpoint. A frame too large for its row commits
      // the effect with a step row instead (see `#turn`), which this finds if the turn was cut off before the frame.
      if (fiberId === "root") {
        const done = this.storage.get(`SELECT result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
        return done && done.result_cde != null
          ? { parked: false, value: await this.#load(executionId, done.result_cde as ArrayLike<number>) }
          : { parked: false, inTx: apply, stepWhere: where };
      }
      // A branch has no checkpoint until the whole group settles, so its effect commits with a row that says it
      // happened and what it returned: entering the group again after a crash reads the row and applies nothing.
      try {
        const existingMut = this.storage.get(`SELECT result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
        if (existingMut && existingMut.result_cde != null) {
          return { parked: false, value: await this.#load(executionId, existingMut.result_cde as ArrayLike<number>) };
        }
        let resBlob: Uint8Array | undefined;
        let needsSpill = false;
        this.storage.transactionSync(() => {
          const done = this.storage.get(`SELECT result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
          if (done && done.result_cde != null) {
            resBlob = new Uint8Array(done.result_cde as ArrayLike<number>);
            return;
          }
          const res = apply();
          resBlob = this.#encFor(executionId, res, `ctx.mutate("${String(payload.label)}")`);
          const inlineVal = !this.blobStore || resBlob.byteLength <= this.spilloverThresholdBytes ? resBlob : null;
          if (!inlineVal) needsSpill = true;
          this.storage.run(
            `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde) VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?)`,
            [...where, `idem:${stepKey}`, inlineVal],
          );
        });
        if (needsSpill && resBlob) {
          if (!this.#genLive(executionId, activeGen)) {
            return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.mutate("${String(payload.label)}") finished after its generation ended`) };
          }
          const spilled = await this.#spill(executionId, resBlob);
          if (this.#genLive(executionId, activeGen)) {
            this.storage.run(
              `UPDATE _premier_steps SET result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [spilled, ...where],
            );
          }
          return { parked: false, value: this.#dec(resBlob) };
        }
        return { parked: false, value: await this.#load(executionId, resBlob!) };
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }
    }

    if (kind === "continueAsNew") {
      if (fiberId !== "root") {
        const err = coded("PREMIER_E_CONTINUE_AS_NEW_IN_BRANCH", "ctx.continueAsNew cannot be called inside ctx.all/race/map");
        return { parked: false, threw: true, error: err };
      }
      const res = await this.#continueAsNew(executionId, wf, frame, activeGen, payload.nextInput);
      if (!res.ok) return { parked: false, threw: true, error: res.error };
      return { parked: false, continuedAsNew: true };
    }

    if (kind === "durableGenerate") {
      const label = String(payload.label);
      let worstCaseNanos: bigint;
      try {
        worstCaseNanos = BigInt((payload.maxCostNanos as bigint | number | undefined) ?? 500_000_000n);
      } catch {
        return {
          parked: false,
          threw: true,
          error: coded("PREMIER_E_AI_BUDGET_INVALID", `maxCostNanos must be a non-negative integer for durableGenerate("${label}")`),
        };
      }
      if (worstCaseNanos <= 0n) {
        return {
          parked: false,
          threw: true,
          error: coded("PREMIER_E_AI_BUDGET_INVALID", `maxCostNanos must be positive (${worstCaseNanos}) for durableGenerate("${label}")`),
        };
      }
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, label);
      const where = [executionId, fiberId, stepKey];
      let entryId = stepKey;
      let done: Record<string, unknown> | undefined;
      let poisonedErr: RecordedError | undefined;

      try {
        this.storage.transactionSync(() => {
          const row = this.storage.get(
            `SELECT status, attempts, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
            where,
          );
          if (row && row.status !== "RUNNING") {
            done = row;
            return;
          }
          // Poison-pill cap: one crash mid-call recovers cleanly; repeated crashes fail instead of burning budget forever.
          if (row?.status === "RUNNING" && Number(row.attempts ?? 0) >= 2) {
            poisonedErr = {
              name: "StepPoisonedError",
              code: "PREMIER_E_STEP_POISONED",
              message: `PREMIER_E_STEP_POISONED: durableGenerate("${label}") never finished in ${Number(row.attempts)} runs`,
            };
            this.storage.run(
              `UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [encodeSafe(poisonedErr), ...where],
            );
            return;
          }
          // One ledger row per provider call: a row a dead call left RESERVED keeps counting at its worst case.
          const call = Number(row?.attempts ?? 0) + 1;
          if (call > 1) entryId = `${stepKey}#${call}`;
          const committed = this.#committedAiNanos(executionId);
          if (committed + worstCaseNanos > this.maxBudgetNanos) {
            throw Object.assign(new Error(`AI budget cap exceeded: ${committed + worstCaseNanos} > ${this.maxBudgetNanos} usd_nanos`), {
              code: "PREMIER_E_AI_BUDGET_EXCEEDED",
            });
          }
          this.storage.run(
            `INSERT INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms)
             VALUES (?, ?, ?, 'RESERVED', ?, '0', ?)`,
            [entryId, executionId, label, worstCaseNanos.toString(), this.clock.now()],
          );
          this.storage.run(
            `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts)
             VALUES (?, ?, ?, ?, 'RUNNING', ?)
             ON CONFLICT (execution_id, fiber_id, step_key) DO UPDATE SET attempts = excluded.attempts`,
            [...where, `idem:${stepKey}`, call],
          );
        });
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }
      if (poisonedErr) return { parked: false, threw: true, error: thrown(poisonedErr) };
      // The output (or the failure) of a call that came back is stored, so that call is never made twice.
      if (done) {
        return done.status === "COMPLETED"
          ? { parked: false, value: await this.#load(executionId, done.result_cde as ArrayLike<number>) }
          : { parked: false, threw: true, error: thrown(decodeSafe(done.error_cde as ArrayLike<number>) as RecordedError) };
      }

      const activeSecrets = new Set<string>();
      const secretResolver = this.#makeSecretResolver(executionId, activeSecrets);
      const ac = linkedAbort(branchAbortSignal);
      const traceparent = this.#turnMeta.get(executionId)?.traceparent;

      let out: unknown;
      let costNanos: bigint | undefined;
      let outBlob: Uint8Array | undefined;
      let failure: RecordedError | undefined;
      let preFlightError = false;
      let dispatched = false;
      try {
        const opts = payload.opts as { provider?: (o: unknown) => Promise<{ output?: unknown; costNanos?: bigint }>; schema?: unknown } | undefined;
        const callOpts = { ...(opts ?? {}), secret: secretResolver, signal: ac.signal, ...(traceparent ? { traceparent } : {}) };
        if (ac.signal.aborted) {
          throw ac.signal.reason ?? new Error("Cancelled");
        }
        if (Object.hasOwn(this.mockAi, label)) {
          dispatched = true;
          const mock = this.mockAi[label];
          out =
            typeof mock === "function"
              ? await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => (mock as (o: unknown) => unknown)(callOpts))
              : mock;
        } else if (typeof opts?.provider === "function") {
          dispatched = true;
          const r = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => opts.provider!(callOpts));
          // `{ output: null }` is an answer of null, not a missing output.
          out = r !== null && typeof r === "object" && "output" in r ? r.output : r;
          if (r?.costNanos !== undefined) {
            let parsedCost: bigint;
            try {
              parsedCost = BigInt(r.costNanos);
            } catch {
              throw coded("PREMIER_E_AI_BUDGET_INVALID", `costNanos must be a non-negative integer for durableGenerate("${label}")`);
            }
            if (parsedCost < 0n) {
              throw coded("PREMIER_E_AI_BUDGET_INVALID", `costNanos cannot be negative (${parsedCost}) for durableGenerate("${label}")`);
            }
            costNanos = parsedCost;
          }
        } else {
          preFlightError = true;
          throw new Error(`No mockAi or provider configured for durableGenerate("${label}")`);
        }
        if (out instanceof Secret) throw new Error("PREMIER_E301: durableGenerate cannot return a raw Secret<T>");
        out = await validateWithSchema(opts?.schema, out, `durableGenerate("${label}")`);
        outBlob = this.#enc(out);
        if (holdsSecret(outBlob, activeSecrets)) throw secretExposed(`durableGenerate("${label}")`);
      } catch (err) {
        if (isCrash(err)) {
          activeSecrets.clear();
          throw err;
        }
        failure = recordableError(err, makeScrubber(activeSecrets));
      } finally {
        ac.unlink();
        activeSecrets.clear();
      }

      // A cost the provider did not report is not guessed: the worst-case reservation stays.
      // Only a local pre-flight error or an abort BEFORE calling the provider is refunded to 0n; a post-dispatch abort may have been billed.
      const [ledgerStatus, settledNanos] =
        costNanos !== undefined
          ? ["SETTLED", costNanos]
          : preFlightError || (!dispatched && ac.signal.aborted)
            ? ["REFUNDED", 0n]
            : ["AMBIGUOUS_ESTIMATE", worstCaseNanos];
      if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `durableGenerate("${label}") finished after its generation ended; nothing was recorded`) };
      }
      const storedOut = failure ? null : await this.#spill(executionId, outBlob!);
      if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `durableGenerate("${label}") finished after its generation ended; nothing was recorded`) };
      }
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_ai_ledger SET status = ?, settled_nanos = ? WHERE entry_id = ?`, [ledgerStatus, settledNanos.toString(), entryId]);
        this.storage.run(
          `UPDATE _premier_steps SET status = ?, result_cde = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
          [failure ? "FAILED" : "COMPLETED", storedOut, failure ? encodeSafe(failure) : null, ...where],
        );
      });
      this.maybeCrash(`after-generate:${label}`);
      return failure ? { parked: false, threw: true, error: thrown(failure) } : { parked: false, value: this.#dec(outBlob!) };
    }

    if (kind === "step") {
      const label = String(payload.label);
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, label);
      const idempotencyKey = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : `idem:${stepKey}`;
      const retry = payload.retry as { maxAttempts?: number; backoffMs?: number } | undefined;
      const maxAttempts = retry?.maxAttempts ?? 1;
      const backoffMs = retry?.backoffMs ?? 0;
      if (typeof maxAttempts !== "number" || !Number.isFinite(maxAttempts) || maxAttempts < 1 || typeof backoffMs !== "number" || !Number.isFinite(backoffMs) || backoffMs < 0) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STEP_RETRY_INVALID", `ctx.step("${label}") needs retry.maxAttempts >= 1 and retry.backoffMs >= 0, both finite`) };
      }
      const where = [executionId, fiberId, stepKey];
      let comp: ReturnType<typeof compensationRef>;
      let capturesBlob: Uint8Array | null = null;
      try {
        comp = compensationRef(payload.compensate, `ctx.step("${label}")`);
        // Encoded before the body runs: captures that cannot be stored fail the step while nothing has happened yet.
        if (comp?.captures !== undefined) capturesBlob = this.#encFor(executionId, comp.captures, `ctx.step("${label}") compensation`);
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }

      const existing = this.storage.get(
        `SELECT status, attempts, runs, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        where,
      );
      if (existing?.status === "COMPLETED") {
        if (comp) branchComps?.push(stepKey); // its row was committed with the result
        return { parked: false, value: await this.#load(executionId, existing.result_cde as ArrayLike<number>) };
      }
      // A step that failed for good stays failed: the workflow gets the same error and the body does not run again.
      if (existing?.status === "FAILED") {
        if (comp) branchComps?.push(stepKey); // a step whose result could not be stored still registered its compensation
        return { parked: false, threw: true, error: thrown(decodeSafe(existing.error_cde as ArrayLike<number>) as RecordedError) };
      }
      if (backoffMs > 0 && fiberId !== "root") {
        const msg = `PREMIER_E_RETRY_BACKOFF_IN_BRANCH: step "${label}" uses retry.backoffMs inside ctx.all/race/map, where a step cannot wait durably; drop backoffMs or move the step out`;
        return { parked: false, threw: true, error: Object.assign(new Error(msg), { code: "PREMIER_E_RETRY_BACKOFF_IN_BRANCH" }) };
      }
      // Stored before any row that registers the compensation names it; pin until this step's commit/exit so a turn-end `#collect` cannot delete a detached race loser's capture blob.
      let capPinKey: string | null = null;
      if (capturesBlob && this.blobStore && capturesBlob.byteLength > this.spilloverThresholdBytes) {
        if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
          return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") ran after its generation ended; nothing was recorded`) };
        }
        capturesBlob = await this.#spill(executionId, capturesBlob);
        capPinKey = extractSpilloverKey(capturesBlob);
        if (capPinKey) this.#pinBlob(capPinKey);
      }
      try {
      // Poison pill: every start of the body is counted before it runs. One crash in flight is recovered from (the
      // body runs again); a body that keeps taking the process down (out of memory, say) is failed instead of re-run forever.
      if (existing?.status === "RUNNING" && Number(existing.runs ?? 0) >= maxAttempts + 1) {
        const recorded: RecordedError = {
          name: "StepPoisonedError",
          code: "PREMIER_E_STEP_POISONED",
          message: `PREMIER_E_STEP_POISONED: step "${label}" never finished in ${Number(existing.runs)} runs`,
        };
        this.storage.transactionSync(() => {
          this.storage.run(`UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [encodeSafe(recorded), ...where]);
          // The body ran, maybe in part: its undo is owed, with no result to hand it.
          if (comp) this.#registerCompensation(executionId, fiberId, stepKey, `compensate:${label}`, comp.handler, capturesBlob, encodeSafe(undefined), true);
        });
        if (comp) branchComps?.push(stepKey);
        return { parked: false, threw: true, error: thrown(recorded) };
      }

      // Record RUNNING without advancing rng_seq/pc: a crash before the step commits re-enters the same PC with the same ctx.uuid() values.
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts)
           VALUES (?, ?, ?, ?, 'RUNNING', 0)`,
          [...where, idempotencyKey],
        );
      });

      this.maybeCrash(`before-step:${label}`);

      const activeSecrets = new Set<string>();
      const secretResolver = this.#makeSecretResolver(executionId, activeSecrets);
      const traceparent = this.#turnMeta.get(executionId)?.traceparent;

      // Attempts that ended in an error are counted in storage, so an eviction does not start the count over.
      let attempt = Number(existing?.attempts ?? 0);
      let failure: unknown;
      let res: unknown;
      let encodedRes: Uint8Array | undefined;
      let ran = false;
      while (true) {
        attempt++;
        const beforeBytes = this.strictPurity && fiberId === "root" ? this.#enc(frame.s) : null;
        this.storage.transactionSync(() => {
          this.storage.run(`UPDATE _premier_steps SET runs = runs + 1 WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
        });
        const ac = linkedAbort(branchAbortSignal);
        const t0 = performance.now();
        this.#emit("step_start", executionId, { label, attempt, fiberId });
        try {
          res = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () =>
            (payload.run as (s: unknown) => unknown)({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver, ...(traceparent ? { traceparent } : {}) }),
          );
        } catch (err) {
          ac.unlink();
          if (isCrash(err)) {
            activeSecrets.clear();
            throw err;
          }
          failure = err;
          // Scrubbed: an observer's logs must not get a secret the step resolved.
          const ev = { label, fiberId, attempt, durationMs: performance.now() - t0, status: "error", ...errInfo(recordableError(err, makeScrubber(activeSecrets))) };
          if (attempt >= maxAttempts || branchAbortSignal?.aborted) {
            this.#emit("step_end", executionId, ev);
            break;
          }
          this.#emit("step_retry", executionId, ev);
          const wakeAt = backoffMs > 0 ? this.clock.now() + backoffMs : null;
          this.storage.transactionSync(() => {
            this.storage.run(`UPDATE _premier_steps SET attempts = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [attempt, ...where]);
            // The frame stays at this step's PC, so waking re-enters the step with the stored attempt count.
            if (wakeAt !== null) {
              this.storage.run(
                `UPDATE _premier_fibers SET status = 'WAITING', wait_kind = 'Retry', wait_label = ?, wake_at_ms = ? WHERE execution_id = ? AND fiber_id = 'root'`,
                [label, wakeAt, executionId],
              );
            }
          });
          if (wakeAt === null) continue;
          activeSecrets.clear();
          return { parked: true };
        }
        ac.unlink();
        ran = true;
        this.maybeCrash(`after-run:${label}`);
        // The body ran, so nothing from here on may run it again: a result that cannot be kept fails the step for good.
        try {
          if (beforeBytes) verifyDeepOuterPurity(label, beforeBytes, frame.s, this.blobStore ? this.maxSpilloverBytes : undefined);
          if (res instanceof Secret) throw new Error("PREMIER_E301: ctx.step cannot return a raw Secret<T>");
          // A sibling may have aborted the group meanwhile; this step still happened, so it is stored like any other.
          const blob = this.#enc(res);
          if (holdsSecret(blob, activeSecrets)) throw secretExposed(`ctx.step("${label}")`);
          encodedRes = blob;
        } catch (err) {
          failure = isCodecError(err)
            ? Object.assign(new Error(`step "${label}" returned a value that cannot be checkpointed: ${err.message}`), { name: "CdeError", code: err.code })
            : err;
        }
        this.#emit("step_end", executionId, { label, fiberId, attempt, durationMs: performance.now() - t0, status: encodedRes ? "ok" : "error", ...(encodedRes ? {} : errInfo(recordableError(failure, makeScrubber(activeSecrets)))) });
        break;
      }

      // Check generation BEFORE spilling so a detached race loser from a dead/superseded generation never writes to R2.
      if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
        activeSecrets.clear();
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") finished after its generation ended; nothing was recorded`) };
      }
      // Written before the final generation check, so nothing awaits between that check and the commit.
      const storedRes = encodedRes && (await this.#spill(executionId, encodedRes));
      // A branch that outlived its run (a race loser after continueAsNew or a prune) writes nothing into a newer generation.
      if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
        activeSecrets.clear();
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") finished after its generation ended; nothing was recorded`) };
      }
      if (!encodedRes) {
        const recorded = recordableError(failure, makeScrubber(activeSecrets));
        activeSecrets.clear();
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_steps SET status = 'FAILED', attempts = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
            [attempt, encodeSafe(recorded), ...where],
          );
          // The body ran, so its effect happened and its undo is owed, though there is no result to hand it.
          if (ran && comp) this.#registerCompensation(executionId, fiberId, stepKey, `compensate:${label}`, comp.handler, capturesBlob, encodeSafe(undefined), true);
        });
        if (ran && comp) branchComps?.push(stepKey);
        this.maybeCrash(`after-step:${label}`);
        return { parked: false, threw: true, error: thrown(recorded) };
      }

      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_steps SET status = 'COMPLETED', attempts = ?, result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
          [attempt, storedRes, ...where],
        );
        // In the transaction that commits the result, in a branch too: a completed step is never without its compensation.
        if (comp) this.#registerCompensation(executionId, fiberId, stepKey, `compensate:${label}`, comp.handler, capturesBlob, storedRes!);
      });
      if (comp) branchComps?.push(stepKey);
      activeSecrets.clear();
      this.maybeCrash(`after-step:${label}`);
      return { parked: false, value: this.#dec(encodedRes!) };
      } finally {
        if (capPinKey) this.#unpinBlob(capPinKey);
      }
    }

    if (kind === "all") {
      // Concurrent fan-out; the first failure aborts the siblings, and every branch is awaited so nothing runs on unobserved.
      if (!Array.isArray(payload.ops) || !payload.ops.every((o) => o instanceof DurableOp)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_OP_NOT_AWAITED", "ctx.all expects an array of durable operations") };
      }
      const ops = payload.ops as DurableOp[];
      const ac = linkedAbort(branchAbortSignal);
      const perBranchComps: string[][] = ops.map(() => []);
      let settled: OpResult[];
      try {
        settled = await Promise.all(
          ops.map((childOp, idx) =>
            this.#handleSuspendOp(
              executionId,
              wf,
              frame,
              childOp,
              activeGen,
              `${fiberId}.all.${idx}`,
              ac.signal,
              perBranchComps[idx],
            ).then((res) => {
              if (res.threw && !ac.signal.aborted) ac.abort(res.error);
              return res;
            }),
          ),
        );
      } finally {
        ac.unlink();
      }
      this.#orderBranchCompensations(executionId, perBranchComps, branchComps);

      const firstFailure = settled.find((r) => r.threw);
      if (firstFailure) return firstFailure;
      return { parked: false, value: settled.map((r) => r.value) };
    }

    if (kind === "race") {
      if (!Array.isArray(payload.ops) || !payload.ops.every((o) => o instanceof DurableOp)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_OP_NOT_AWAITED", "ctx.race expects an array of durable operations") };
      }
      const ops = payload.ops as DurableOp[];
      const raceKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, "__race__");
      const raceWhere = [executionId, fiberId, raceKey];
      // The branches' fiber ids name this race site, so two races of one fiber never see each other's rows. No `_`
      // in it: that is a LIKE wildcard.
      const racePrefix = `${fiberId}.race.g${activeGen}-p${frame.$pc}-l${frame.$loop}`;
      // A loser that completed anyway did work nobody wants: its compensations run now, not at some later rollback.
      // One that fails is noted on the race's own row, so the race throws for it after a crash as well.
      const settleLosers = async (value: unknown): Promise<OpResult> => {
        await this.#runCompensations(executionId, wf, `status = 'LOSER' AND fiber_id LIKE ?`, [`${racePrefix}.%`], new Set(), (failure) =>
          this.storage.run(`UPDATE _premier_steps SET error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [encodeSafe(failure), ...raceWhere]),
        );
        const failed = this.storage.get(`SELECT error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, raceWhere)?.error_cde;
        if (failed) return { parked: false, threw: true, error: thrown(decodeSafe(failed as ArrayLike<number>) as RecordedError) };
        return { parked: false, value };
      };
      const existingWinner = this.storage.get(
        `SELECT status, idempotency_key, result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        raceWhere,
      );
      if (existingWinner && existingWinner.status === "COMPLETED") {
        // Restore winner compensation keys on crash replay (critical when ctx.race is nested inside ctx.all)
        // and mark any late-settling loser compensations as LOSER.
        const pendingRaceComps = this.storage.all(
          `SELECT fiber_id, comp_key FROM _premier_compensations
           WHERE execution_id = ? AND fiber_id LIKE ? AND status = 'PENDING' AND comp_key IS NOT NULL
           ORDER BY comp_seq ASC`,
          [executionId, `${racePrefix}.%`],
        );
        const lateLoserKeys: string[] = [];
        for (const row of pendingRaceComps) {
          const fid = String(row.fiber_id);
          const key = String(row.comp_key);
          if (this.#onWinningPath(executionId, fid, fiberId.length)) branchComps?.push(key);
          else lateLoserKeys.push(key);
        }
        if (lateLoserKeys.length > 0) {
          this.storage.transactionSync(() => {
            for (const key of lateLoserKeys) {
              this.storage.run(
                `UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND status = 'PENDING'`,
                [executionId, key],
              );
            }
          });
        }
        return settleLosers(await this.#load(executionId, existingWinner.result_cde as ArrayLike<number>));
      }
      if (ops.length === 0) return { parked: false, threw: true, error: new Error("Empty ctx.race") };

      const ac = linkedAbort(branchAbortSignal);
      const perBranchComps: string[][] = ops.map(() => []);
      const settled: Array<OpResult | undefined> = new Array(ops.length);
      let winnerIdx = -1;
      let remaining = ops.length;
      let winnerCommitted = false;

      let resolveRace!: () => void;
      let rejectRace!: (err: unknown) => void;
      const raceDecision = new Promise<void>((res, rej) => {
        resolveRace = res;
        rejectRace = rej;
      });

      const branchPromises = ops.map((childOp, idx) =>
        this.#handleSuspendOp(
          executionId,
          wf,
          frame,
          childOp,
          activeGen,
          `${racePrefix}.${idx}`,
          ac.signal,
          perBranchComps[idx],
        ).then(
          (res) => {
            settled[idx] = res;
            remaining--;
            if (winnerIdx === -1 && !res.threw) {
              winnerIdx = idx;
              ac.abort(new Error(`Lost race to branch ${idx}`));
              resolveRace();
            } else if (winnerIdx === -1 && remaining === 0) {
              resolveRace();
            } else if (winnerCommitted && idx !== winnerIdx && perBranchComps[idx].length > 0) {
              this.#settleLateLoser(executionId, wf, activeGen, perBranchComps[idx], `${racePrefix}.${idx}`);
            }
            return res;
          },
          (err) => {
            remaining--;
            if (!winnerCommitted) rejectRace(err);
            throw err;
          },
        ),
      );

      try {
        await raceDecision;
      } catch (err) {
        for (const p of branchPromises) void p.catch(() => {});
        throw err;
      } finally {
        // Losers were aborted with the winner (or all settled): a later cancel has nothing left to reach through it.
        ac.unlink();
      }
      if (winnerIdx === -1) return settled[0] ?? { parked: false, threw: true, error: new Error("Empty ctx.race") };

      // Wait briefly for cooperative / fast-settling losers without blocking indefinitely on hung promises.
      if (remaining > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const grace = new Promise<"timeout">((res) => {
          timer = setTimeout(() => res("timeout"), 50);
          (timer as { unref?: () => void }).unref?.();
        });
        try {
          await Promise.race([Promise.all(branchPromises), grace]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        for (const p of branchPromises) void p.catch(() => {});
      }
      winnerCommitted = true;

      const winVal = settled[winnerIdx]!.value;
      if (!this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `race "${raceKey}" finished after generation ${activeGen} ended`) };
      }
      const winBlob = await this.#store(executionId, winVal, "ctx.race");
      if (!this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `race "${raceKey}" finished after generation ${activeGen} ended`) };
      }
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde)
           VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?)`,
          [...raceWhere, `idem:${raceKey}:win:${winnerIdx}`, winBlob],
        );
        for (const key of perBranchComps.flatMap((keys, idx) => (idx === winnerIdx ? [] : keys))) {
          this.storage.run(`UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND status = 'PENDING'`, [executionId, key]);
        }
      });
      branchComps?.push(...perBranchComps[winnerIdx]);
      return settleLosers(winVal);
    }

    if (kind === "map") {
      if (!Array.isArray(payload.items)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_MAP_INVALID", "ctx.map items must be an array") };
      }
      const rawConcurrency = (payload.opts as { concurrency?: unknown } | undefined)?.concurrency ?? 4;
      if (typeof payload.fn !== "function" || typeof rawConcurrency !== "number" || !Number.isFinite(rawConcurrency) || rawConcurrency < 1) {
        return { parked: false, threw: true, error: coded("PREMIER_E_MAP_INVALID", `ctx.map needs a callback and a concurrency >= 1 (got ${String(rawConcurrency)})`) };
      }
      const items = payload.items as unknown[];
      const fn = payload.fn as (item: unknown, idx: number) => DurableOp;
      const concurrency = Math.floor(rawConcurrency);
      const results: unknown[] = new Array(items.length);
      const perItemComps: string[][] = items.map(() => []);
      const ac = linkedAbort(branchAbortSignal);
      let cursor = 0;
      let firstErr: { parked: boolean; threw?: boolean; error?: unknown } | null = null;

      const worker = async (): Promise<void> => {
        while (true) {
          if (ac.signal.aborted) return;
          const idx = cursor++;
          if (idx >= items.length) return;
          const mapOps: DurableOp[] = [];
          const prevTracker = this.#opTracker;
          this.#opTracker = mapOps;
          let childOp: DurableOp;
          try {
            childOp = this.#runInTurnToken(executionId, () => fn(items[idx], idx));
          } catch (error) {
            this.#opTracker = prevTracker;
            if ((error as { code?: string } | null)?.code === "INJECTED_CRASH") throw error;
            await this.#flushDeferredRollbacks(executionId);
            if (!firstErr) firstErr = { parked: false, threw: true, error };
            ac.abort(error);
            return;
          } finally {
            this.#opTracker = prevTracker;
          }
          await this.#flushDeferredRollbacks(executionId);
          const badOp =
            !(childOp instanceof DurableOp)
              ? coded("PREMIER_E_OP_NOT_AWAITED", `ctx.map callback at index ${idx} must return a durable operation`)
              : this.#findDroppedOp(mapOps, childOp);
          if (badOp) {
            if (!firstErr) firstErr = { parked: false, threw: true, error: badOp };
            ac.abort(badOp);
            return;
          }
          const res = await this.#handleSuspendOp(
            executionId,
            wf,
            frame,
            childOp,
            activeGen,
            `${fiberId}.map.${idx}`,
            ac.signal,
            perItemComps[idx],
          );
          if (res.threw) {
            if (!firstErr) firstErr = res;
            ac.abort(res.error);
            return;
          }
          results[idx] = res.value;
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
      await Promise.all(workers).finally(() => ac.unlink());
      this.#orderBranchCompensations(executionId, perItemComps, branchComps);

      if (firstErr) return firstErr;
      return { parked: false, value: results };
    }

    throw new Error(`Unsupported DurableOp kind: ${kind}`);
  }

  /**
   * A race loser that completed after the race returned: its compensations are marked LOSER in storage at once (a
   * rollback or a cold start finds them), then run after the turn in flight, in this execution's turn queue.
   */
  #settleLateLoser(executionId: string, wf: CompiledWorkflow, activeGen: number, keys: readonly string[], branchFiber: string): void {
    try {
      this.storage.transactionSync(() => {
        // Pruned or continued as new: its rows went with its generation, and nothing is written into the next one.
        if (!this.#genLive(executionId, activeGen)) return;
        for (const key of keys) {
          this.storage.run(`UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND status = 'PENDING'`, [executionId, key]);
        }
      });
    } catch (err) {
      // The isolate is gone (a crash): the compensations stay PENDING and the rollback or the race's replay settles them.
      if (!isCrash(err)) console.error(`Premier: could not mark the late race loser of execution "${executionId}"`, err);
      return;
    }
    this.#enqueue(executionId, () =>
      this.#runCompensations(executionId, wf, `status = 'LOSER' AND (fiber_id = ? OR fiber_id LIKE ?)`, [branchFiber, `${branchFiber}.%`], new Set()),
    ).catch((err) => {
      // A failure is already stored on the compensation row (and reported as a dead letter); this is the crash case.
      if (!isCrash(err)) console.error(`Premier: compensations of a late race loser of execution "${executionId}" did not settle`, err);
    });
  }

  /** Whether the execution still exists and is still in generation `gen`. */
  #genLive(executionId: string, gen: number): boolean {
    return Number(this.storage.get(`SELECT active_generation AS g FROM _premier_executions WHERE execution_id = ?`, [executionId])?.g) === gen;
  }

  /**
   * Whether every race a branch fiber id passes through, from `from` on, picked that branch. Each `.race.gG-pP-lL.B`
   * segment names the race (its fiber id before the segment, generation, pc, loop) and the branch B taken in it.
   */
  #onWinningPath(executionId: string, fid: string, from: number): boolean {
    const seg = /\.race\.g(\d+)-p(\d+)-l(\d+)\.(\d+)/g;
    seg.lastIndex = from;
    for (let m = seg.exec(fid); m; m = seg.exec(fid)) {
      const raceFiber = fid.slice(0, m.index);
      const key = deterministicStepKey(executionId, Number(m[1]), raceFiber, Number(m[2]), Number(m[3]), "__race__");
      const row = this.storage.get(`SELECT status, idempotency_key FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [executionId, raceFiber, key]);
      const win = row?.status === "COMPLETED" ? /:win:(\d+)$/.exec(String(row.idempotency_key ?? ""))?.[1] : undefined;
      // An undecided inner race has no loser yet; a decided one that picked another branch makes this one a loser.
      if (win !== undefined && win !== m[4]) return false;
    }
    return true;
  }

  /** Spills and commits the `ctx.onRollback` registrations the block just run queued, in the order it made them. */
  async #flushDeferredRollbacks(executionId: string): Promise<void> {
    const queued = this.#deferredRollbacks.get(executionId);
    if (!queued) return;
    this.#deferredRollbacks.delete(executionId);
    const rows: typeof queued = [];
    for (const r of queued) rows.push({ ...r, captures: r.captures && (await this.#spill(executionId, r.captures)), args: await this.#spill(executionId, r.args) });
    this.storage.transactionSync(() => {
      for (const r of rows) this.#registerCompensation(executionId, "root", r.key, r.name, r.handler, r.captures, r.args);
    });
  }

  /** Store a compensation. `key` is where in the run it was registered, so doing it again after a crash changes nothing. */
  #registerCompensation(
    executionId: string,
    fiberId: string,
    key: string,
    label: string,
    handler: string,
    capturesBlob: Uint8Array | null,
    argsBlob: Uint8Array,
    /** The step ran but its result could not be stored: the handler gets `undefined` and `resultUnavailable: true`. */
    noResult = false,
  ): void {
    this.storage.run(
      `INSERT OR IGNORE INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status, comp_key, captures_cde, no_result)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
      [executionId, fiberId, label, handler, argsBlob, key, capturesBlob, noResult ? 1 : 0],
    );
  }

  /**
   * Branch compensations are stored as each step commits, in whatever order the branches finish. Once the group has
   * settled they are renumbered in branch order, so the LIFO rollback does not depend on which branch was faster.
   */
  #orderBranchCompensations(executionId: string, perBranch: string[][], parent?: string[]): void {
    const keys = perBranch.flat();
    this.storage.transactionSync(() => {
      for (const key of keys) {
        this.storage.run(
          `UPDATE _premier_compensations SET comp_seq = (SELECT MAX(comp_seq) + 1 FROM _premier_compensations) WHERE execution_id = ? AND comp_key = ?`,
          [executionId, key],
        );
      }
    });
    parent?.push(...keys);
  }

  /**
   * Run the compensations `where` selects, newest first. Each ends EXECUTED, or FAILED with its error when its handler
   * cannot be found or throws; none is marked EXECUTED without having run. One that a crash interrupted is still
   * selected afterwards and runs again with the same `idempotencyKey`.
   */
  async #runCompensations(
    executionId: string,
    wf: CompiledWorkflow,
    where: string,
    params: unknown[],
    activeSecrets: Set<string>,
    onFailedInTx?: (failure: RecordedError) => void,
    allowBackoff = false,
  ): Promise<boolean> {
    const secret = this.#makeSecretResolver(executionId, activeSecrets);
    while (true) {
      const row = this.storage.get(
        `SELECT * FROM _premier_compensations WHERE execution_id = ? AND ${where} ORDER BY comp_seq DESC LIMIT 1`,
        [executionId, ...params],
      );
      if (!row) return false;
      const ck = `${executionId}\0${String(row.comp_key ?? `#${String(row.comp_seq)}`)}`;
      const busy = this.#activeComps.get(ck);
      if (busy) {
        // Another settle is running this one: wait for it, then look again at what it left.
        await busy;
        continue;
      }
      let release!: () => void;
      this.#activeComps.set(ck, new Promise<void>((r) => (release = r)));
      let retryAttempt = 0;
      try {
        // A transient failure returns the attempt count (> 0) so we either retry immediately or schedule exponential backoff.
        retryAttempt = await this.#runCompensation(executionId, wf, row, activeSecrets, secret, onFailedInTx);
      } finally {
        this.#activeComps.delete(ck);
        release();
      }
      if (retryAttempt > 0 && allowBackoff && this.compensationBackoffMs > 0) {
        const delayMs = Math.min(this.compensationBackoffMs * 2 ** (retryAttempt - 1), 60_000);
        this.storage.run(
          `UPDATE _premier_executions SET retry_at_ms = ?, updated_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`,
          [this.clock.now() + delayMs, this.clock.now(), executionId],
        );
        return true;
      }
    }
  }

  /** One run of one compensation row. Returns attempt count (> 0) when it failed transiently and is to run again, else 0. */
  async #runCompensation(
    executionId: string,
    wf: CompiledWorkflow,
    row: Record<string, unknown>,
    activeSecrets: Set<string>,
    secret: (ref: unknown) => Secret<string>,
    onFailedInTx?: (failure: RecordedError) => void,
  ): Promise<number> {
    const name = String(row.handler_name);
    const label = String(row.label);
    const prior = Number(row.attempts ?? 0);
    // Checked before counting, so a poisoned row ends with attempts = maxCompensationAttempts.
    const poisoned = prior >= this.maxCompensationAttempts;
    const attempts = poisoned ? prior : prior + 1;
    let failure: RecordedError | undefined;
    let permanent = false;
    // Counted before it runs, so one that keeps killing the process still reaches its limit.
    if (!poisoned) this.storage.transactionSync(() => this.storage.run(`UPDATE _premier_compensations SET attempts = ? WHERE comp_seq = ?`, [attempts, row.comp_seq]));
    const t0 = performance.now();
    this.#emit("compensate_start", executionId, { label, fiberId: String(row.fiber_id ?? "root"), attempt: attempts });
    try {
      if (poisoned) {
        permanent = true;
        throw coded("PREMIER_E_COMPENSATION_POISONED", `${label} was started ${prior} times without finishing`);
      }
      const cctx = { secret, storage: sandboxedDb(this.storage), idempotencyKey: `comp:${String(row.comp_key ?? row.comp_seq)}`, ...(row.no_result ? { resultUnavailable: true } : {}) };
      const arg = await this.#load(executionId, row.args_cde as ArrayLike<number>);
      if (row.captures_cde != null) {
        const fn = wf.compensations && Object.hasOwn(wf.compensations, name) ? wf.compensations[name] : undefined;
        if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `workflow "${wf.name}" has no compiled compensation "${name}"`);
        await fn((await this.#load(executionId, row.captures_cde as ArrayLike<number>)) as Record<string, unknown>, arg, cctx);
      } else {
        const fn = Object.hasOwn(this.handlers, name) ? this.handlers[name] : undefined;
        if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `no handler "${name}" is registered with the runtime`);
        await fn(arg, cctx);
      }
    } catch (err) {
      if (isCrash(err)) throw err;
      failure = recordableError(err, (s) => makeScrubber(activeSecrets)(this.#scrub(s)));
      // A missing handler or a poisoned one will not get better by running again.
      const code = codeOf(err);
      permanent ||= code === "PREMIER_E_COMPENSATION_HANDLER_MISSING" || code === "PREMIER_E_UNCOMPILED_COMPENSATION";
    }
    // A transient failure leaves the row selected (its status unchanged) and it runs again at once, up to the limit.
    const retry = failure && !permanent && attempts < this.maxCompensationAttempts;
    this.#emit("compensate_end", executionId, { label, fiberId: String(row.fiber_id ?? "root"), attempt: attempts, durationMs: performance.now() - t0, status: failure ? "error" : "ok", ...errInfo(failure) });
    this.storage.transactionSync(() => {
      if (retry) {
        this.storage.run(`UPDATE _premier_compensations SET error_cde = ? WHERE comp_seq = ?`, [encodeSafe(failure), row.comp_seq]);
        return;
      }
      this.storage.run(`UPDATE _premier_compensations SET status = ?, error_cde = ? WHERE comp_seq = ?`, [
        failure ? "FAILED" : "EXECUTED",
        failure ? encodeSafe(failure) : null,
        row.comp_seq,
      ]);
      if (failure) {
        onFailedInTx?.({ name: "CompensationError", code: "PREMIER_E_COMPENSATION_FAILED", message: `PREMIER_E_COMPENSATION_FAILED: ${label} did not run: ${failure.message}` });
      }
    });
    if (retry) return attempts;
    if (failure) {
      this.#emit("dead_letter", executionId, { reason: "compensation_failed", label, fiberId: String(row.fiber_id ?? "root"), code: failure.code, error: { name: failure.name, message: failure.message, code: failure.code } });
    }
    this.maybeCrash(`after-comp:${label}`);
    return 0;
  }

  /**
   * The unwind a `finally` block interrupted, while `pc` is still inside that block: jumping out of the block drops it,
   * as in JavaScript. `chain` is innermost first; the first one whose block holds `pc` is the one still due.
   */
  #pendingUnwind(wf: CompiledWorkflow, chain: unknown, pc: number): Unwind | null {
    // The fiber's column holds the encoded chain.
    let p = (chain instanceof Uint8Array || chain instanceof ArrayBuffer ? decodeSafe(new Uint8Array(chain)) : chain) as Unwind | null | undefined;
    for (; p; p = p.outer) {
      const r = p.region == null ? undefined : wf.exTable?.[p.region];
      if (r && r.finally_pc != null && pc >= r.finally_pc && pc < r.after_finally_pc) return p;
    }
    return null;
  }

  /**
   * One move of an unwind, written to storage: into the nearest `catch`, else into the nearest `finally` (the throw
   * stays on the fiber until that block ends), else into the rollback. Nothing is run here; the turn loop carries on
   * from what was stored, so an eviction at any point resumes the unwind and never the code that threw.
   */
  async #unwind(executionId: string, wf: CompiledWorkflow, frame: CompiledFrame, comp: Unwind): Promise<void> {
    // A cancel requested while the operation that threw was in flight outranks the throw, so no catch takes it.
    if (comp.t === 2) {
      const f = this.storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      if (f?.status === "CANCELLING" || f?.pending_comp === "CANCEL") comp = { t: 4, error: new Error("Cancelled") };
    }
    const pc = frame.$pc;
    const within = (lo: number | null | undefined, hi: number | null | undefined): boolean => lo != null && hi != null && pc >= lo && pc <= hi;
    const enter = async (targetPc: number, unwindBlob: unknown, live?: readonly string[]): Promise<void> => {
      // The block that threw never reached its own clean-up of dead slots; one of them may not be storable.
      if (live) for (const slot of Object.keys(frame.s)) if (!live.includes(slot)) delete frame.s[slot];
      // Spilled before the transaction: a frame too large for its row still reaches its catch or finally block.
      const slotsBlob = await this.#store(executionId, frame.s);
      let racedCancel = false;
      this.storage.transactionSync(() => {
        if (comp.t !== 4) {
          const cur = this.storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
          if (cur?.status === "CANCELLING" || cur?.pending_comp === "CANCEL") {
            racedCancel = true;
            return;
          }
        }
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, slots_cde = ?, unwind_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [targetPc, frame.$loop, frame.$rng, slotsBlob, unwindBlob, executionId],
        );
      });
      if (racedCancel) {
        await this.#unwind(executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
      }
    };
    // A thrown value no checkpoint can hold (or one containing a secret) is replaced with its scrubbed RecordedError form.
    const recorded = comp.recorded ?? recordableError(comp.error, (s) => this.#scrub(s));
    const safeErrorValue = (): unknown => {
      try {
        const b = encodeSafe(comp.error);
        return this.#holdsKnownSecret(executionId, b) ? thrown(recorded) : comp.error;
      } catch {
        return thrown(recorded);
      }
    };
    const sanitizedErr = safeErrorValue();
    const encodeUnwind = (region?: number, outer?: Unwind | null): Uint8Array => {
      try {
        return encodeSafe({ t: comp.t, error: sanitizedErr, region, recorded, outer });
      } catch {
        return encodeSafe({ t: comp.t, error: thrown(recorded), region, recorded, outer });
      }
    };
    // What was already on its way out and is still due once the code at `targetPc` is done. An unwind taken off the
    // fiber (it has a region) carries the ones it interrupted; a new throw or cancellation finds them on the fiber.
    const stillDue = (targetPc: number): Unwind | null =>
      this.#pendingUnwind(
        wf,
        comp.region != null ? comp.outer : this.storage.get(`SELECT unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId])?.unwind_cde,
        targetPc,
      );

    const table = wf.exTable ?? [];
    const holds = (u: Unwind, at: number): boolean => {
      const r = u.region == null ? undefined : table[u.region];
      return !!r && r.finally_pc != null && at >= r.finally_pc && at < r.after_finally_pc;
    };
    // A throw raised inside a cancellation's finally block may be caught inside that block, but once it would leave
    // the block the cancellation resumes instead so an outer catch cannot swallow it.
    let cancel: Unwind | null = null;
    if (comp.t === 2) {
      for (let p = stillDue(pc); p; p = this.#pendingUnwind(wf, p.outer, pc)) {
        if (p.t === 4) {
          cancel = p;
          break;
        }
      }
    }
    for (let i = 0; i < table.length; i++) {
      const region = table[i];
      const insideTry = within(region.try_start_pc, region.try_end_pc);
      if (!insideTry && !within(region.catch_pc, region.catch_end_pc)) continue;
      if (cancel) {
        const target = insideTry && region.catch_pc != null ? region.catch_pc : region.finally_pc;
        if (target == null) continue;
        if (!holds(cancel, target)) break;
      }

      if (insideTry && comp.t === 2 && region.catch_pc != null) {
        if (region.catch_slot) {
          frame.s[region.catch_slot] = sanitizedErr;
        }
        // This throw is caught. One that an enclosing finally block interrupted is still due when that block ends.
        const outer = stillDue(region.catch_pc);
        await enter(region.catch_pc, outer && encodeSafe(outer), region.catch_live);
        return;
      }
      if (region.finally_pc != null) {
        await enter(region.finally_pc, encodeUnwind(i, stillDue(region.finally_pc)), region.finally_live);
        return;
      }
    }

    if (cancel) {
      await this.#unwind(executionId, wf, frame, cancel);
      return;
    }

    // Nothing in the workflow handles it.
    this.#startRollback(executionId, encodeUnwind());
  }

  /** The durable rollback: run what is left of the execution's compensations, then end it. Returns true if parked for retry backoff. */
  async #rollback(executionId: string, wf: CompiledWorkflow, comp: Unwind): Promise<boolean> {
    const activeSecrets = new Set<string>();
    const backedOff = await this.#runCompensations(executionId, wf, `status IN ('PENDING', 'LOSER')`, [], activeSecrets, undefined, true);
    activeSecrets.clear();
    if (backedOff) return true;

    const cause = comp.recorded ?? recordableError(comp.error, (s) => this.#scrub(s));
    const failed = this.storage.all(
      `SELECT label, error_cde FROM _premier_compensations WHERE execution_id = ? AND status = 'FAILED' ORDER BY comp_seq DESC`,
      [executionId],
    );
    const notRun = failed.map((r) => `${String(r.label)} (${(decodeSafe(r.error_cde as ArrayLike<number>) as RecordedError).message})`);
    const safeErr: RecordedError = failed.length
      ? {
          name: "CompensationError",
          message: `PREMIER_E_COMPENSATION_FAILED: ${failed.length} compensation(s) did not run: ${notRun.join("; ")}`,
          code: "PREMIER_E_COMPENSATION_FAILED",
          cause,
        }
      : cause;
    const finalStatus = comp.t === 4 && !failed.length ? "CANCELLED" : "FAILED";
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_executions SET status = ?, error_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
        [finalStatus, encodeSafe(safeErr), this.clock.now(), executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = ?, pending_comp = NULL, wake_at_ms = NULL, unwind_cde = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [finalStatus, executionId],
      );
    });
    return false;
  }

  #trackOp(op: DurableOp): DurableOp {
    this.#opTracker?.push(op);
    return op;
  }

  #findDroppedOp(created: readonly DurableOp[], root: unknown): (Error & { code: string }) | null {
    const used = new Set<DurableOp>();
    const visit = (v: unknown): void => {
      if (!(v instanceof DurableOp) || used.has(v)) return;
      used.add(v);
      const p = v.payload as Record<string, unknown> | null | undefined;
      if ((v.kind === "all" || v.kind === "race") && Array.isArray(p?.ops)) {
        for (const child of p.ops) visit(child);
      }
    };
    visit(root);
    const dropped = created.find((o) => !used.has(o));
    if (!dropped) return null;
    const dp = dropped.payload as Record<string, unknown> | null | undefined;
    const label = typeof dp?.label === "string" ? ` "${dp.label}"` : "";
    return coded(
      "PREMIER_E_OP_NOT_AWAITED",
      `Durable operation ctx.${dropped.kind}${label} was created but never awaited (or returned from ctx.all/race/map)`,
    );
  }

  #makeDurableCtx(executionId: string, frame: CompiledFrame, activeGen: number) {
    let rollbacks = 0;
    const assertTick = (): void => {
      const token = turnTokenALS.getStore();
      if (!token || token.closed || token.turnId !== this.#activeTurnIds.get(executionId) || stepBarrierALS.getStore()?.inAtomicStep) {
        throw new PremierUncompiledFrameError(
          "Durable ctx.* called outside active compiled state-machine turn token (detached microtask or inside ctx.step)",
        );
      }
    };
    return {
      // How `durableGenerate` (or another helper outside ctx) reports the op it built, so one never awaited is caught.
      [PREMIER_TRACK_OP]: (op: DurableOp) => {
        assertTick();
        return this.#trackOp(op);
      },
      uuid: () => {
        assertTick();
        const id = deterministicUuid(executionId, frame.$rng);
        frame.$rng += 1;
        return id;
      },
      random: () => {
        assertTick();
        const hex = deterministicUuid(executionId, frame.$rng).slice(0, 8);
        frame.$rng += 1;
        return parseInt(hex, 16) / 0x100000000;
      },
      secret: (keyName: string) => {
        assertTick();
        return new SecretRef(keyName);
      },
      now: () => {
        assertTick();
        return this.#trackOp(new DurableOp("now", {}));
      },
      sleep: (label: string, duration: string | number) => {
        assertTick();
        return this.#trackOp(new DurableOp("sleep", { label, duration }));
      },
      waitEvent: (label: string, eventName: string, opts: { timeout?: string | number } = {}) => {
        assertTick();
        return this.#trackOp(new DurableOp("waitEvent", { label, eventName, timeout: opts.timeout }));
      },
      step: (label: string, fnOrOpts: unknown) => {
        assertTick();
        const opts = typeof fnOrOpts === "function" ? { run: fnOrOpts } : (fnOrOpts as Record<string, unknown>);
        compensationRef(opts.compensate, `ctx.step("${label}")`); // refuses a closure before the step can run
        return this.#trackOp(new DurableOp("step", { label, ...opts }));
      },
      mutate: (label: string, fn: unknown, args?: unknown) => {
        assertTick();
        return this.#trackOp(new DurableOp("mutate", { label, fn, args }));
      },
      onRollback: (label: string, handler?: unknown, args: unknown = null) => {
        assertTick();
        const name = `onRollback:${label}`;
        const ref = compensationRef(handler ?? name, `ctx.onRollback("${label}")`)!;
        // Re-running this block after a crash makes the same calls in the same order, so position plus ordinal names the call.
        const key = `${deterministicStepKey(executionId, activeGen, "root", frame.$pc, frame.$loop, name)}#${rollbacks++}`;
        const captures = ref.captures === undefined ? null : this.#encFor(executionId, ref.captures, `ctx.onRollback("${label}")`);
        const argsBlob = this.#encFor(executionId, args, `ctx.onRollback("${label}")`);
        const tooBig = (b: Uint8Array | null): boolean => !!b && !!this.blobStore && b.byteLength > this.spilloverThresholdBytes;
        const queued = this.#deferredRollbacks.get(executionId);
        // Spilling is async and this call is not: the turn stores it once the block returns, and later ones queue behind it to keep their order.
        if (queued || tooBig(captures) || tooBig(argsBlob)) {
          const entry = { key, name, handler: ref.handler, captures, args: argsBlob };
          if (queued) queued.push(entry);
          else this.#deferredRollbacks.set(executionId, [entry]);
          return;
        }
        this.storage.transactionSync(() => this.#registerCompensation(executionId, "root", key, name, ref.handler, captures, argsBlob));
      },
      all: (ops: readonly DurableOp[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("all", { ops }));
      },
      race: (ops: readonly DurableOp[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("race", { ops }));
      },
      map: (items: readonly unknown[], fn: (item: unknown, idx: number) => DurableOp, opts?: { concurrency?: number }) => {
        assertTick();
        return this.#trackOp(new DurableOp("map", { items, fn, opts }));
      },
      continueAsNew: (nextInput: unknown) => {
        assertTick();
        return this.#trackOp(new DurableOp("continueAsNew", { nextInput }));
      },
    };
  }
}
