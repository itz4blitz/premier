// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/runtime - Replay-Free 3-Phase DO SQLite Actor Runtime
// (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { parseDurationMs } from "./duration.ts";
import { changed } from "./sql-changes.ts";
export { parseDurationMs };
import { AsyncLocalStorage } from "node:async_hooks";
import nodeCrypto, { createHash } from "node:crypto";
import { compareCaptures, pack } from "./transition-record.ts";
import { inflateRawSync } from "node:zlib";
export { SqliteStatements } from "./sqlite-statements.ts";
export { startCellAlarms } from "./alarm-driver.ts";

// Module-load primordials immune to prototype/iterator tampering in strict ADR-0017 execution paths.
const oneShotHash = nodeCrypto.hash;
const rtIdxFnCall = Function.prototype.call;
const rtIdxHasOwn = /* @__PURE__ */ rtIdxFnCall.bind(Object.prototype.hasOwnProperty) as (o: object, k: PropertyKey) => boolean;
const rtIdxBigIntToString = /* @__PURE__ */ rtIdxFnCall.bind(BigInt.prototype.toString) as (b: bigint) => string;
const rtIdxDefineProp = Object.defineProperty;
const rtIdxIsArray = Array.isArray;
const rtIdxFreeze = Object.freeze;
function rtIdxPush<T>(a: T[], v: T): number {
  const len = a.length;
  rtIdxDefineProp(a, len, { value: v, writable: true, enumerable: true, configurable: true });
  return len + 1;
}
function rtIdxCopyArray<T>(src: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < src.length; i++) rtIdxPush(out, src[i]);
  return out;
}
function rtIdxConcat<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < a.length; i++) rtIdxPush(out, a[i]);
  for (let i = 0; i < b.length; i++) rtIdxPush(out, b[i]);
  return out;
}
import {
  ContinuationLoopError,
  DurableOp,
  IllegalStateError,
  PendingCompensationsError,
  sha256HexSync,
  type BoundRepoMutation,
  type BoundRepoQuery,
  type CompiledAppMigration,
  type ContinueAsNewOptions,
  type DrizzleLikeDb,
  type DurablePromise,
  type MutateDb,
  type OutboxEnqueueInput,
  type PremierDrizzleReadDb,
  type PremierDrizzleWriteDb,
  type PremierRepository,
  PREMIER_TRACK_OP,
  PremierUncompiledFrameError,
  Secret,
  SecretRef,
  type UpgradeLensDefinition,
  coerceErrorCause,
  getRegisteredError,
} from "@premierdev/core";
import { CdeError, decode as cdeDecode, deflateRawStream, PROFILES, tagOf } from "@premierdev/cde";
import {
  APP_SCHEMA_WATERMARK_KEY,
  SCHEMA_WATERMARK_KEY,
  SCHEMA_VERSION,
  REAP_CHUNK_LIMIT,
  ensureAppSchema,
  ensureRuntimeSchema,
  type AppSchemaWatermark,
  type DoStorageAdapter,
} from "./schema.ts";
import {
  encodeReplayContainer,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  ReplayDivergenceError,
  ReplayFormatError,
  ReplayInterceptor,
  replayObjectKey,
  ReplayRecorder,
  scrubReplayValue,
  transcriptObjectKey,
  type CapabilityInterceptor,
  type ReplayRecord,
} from "./replay.ts";
import { versionReferencesSql } from "./version-references.ts";
import type { PremierChannelHub } from "./channel.ts";
import type { KeyRing } from "./crypto.ts";
import type { CellOpMode, ColdBootCheckResult, TenantKeyRegistryClient } from "./dr.ts";
import type { TenantMeteringEngine } from "./metering.ts";
import { mintEventCapabilityToken, verifyEventCapabilityToken } from "./security.ts";
import {
  createPremierDrizzleAdapter,
  DomainRollbackError,
  executeRepoQuery,
  executeResolvedRepoMutation,
  getRepoMethodMeta,
  isIntentionalDomainRollback,
  isTransientStorageError,
  RepoNotFoundError,
  RepositoryRegistry,
  resolveAndValidateRepoCall,
  type ResolvedRepoCall,
} from "./repo.ts";
import {
  DEFAULT_MAX_SPILLOVER_BYTES,
  DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES,
  DEFAULT_SPILLOVER_THRESHOLD_BYTES,
  assertValidExecutionId,
  constantTimeEqual,
  extractSpilloverKey,
  hydrateIfSpilled,
  isDeflatedEnvelope,
  isSpilloverPointer,
  normalizeJurisdiction,
  spillIfNeeded,
  type CheckpointBlobStore,
  type ClaimedBlobMeta,
  type Jurisdiction,
  type SpilloverDedupHooks,
  type SpilloverEncryptionContext,
} from "./spillover.ts";
import { createTraceContext, formatTraceparent, parseTraceparent } from "./otel.ts";
import { sha256Hex } from "./crypto.ts";
import {
  FLOW_DEADLINES_SQL,
  LimiterEngine,
  OutboxInboxEngine,
  ScheduleEngine,
  fnv1a32,
  parseFlowDurationMs,
  partitionShardedLimit,
  routeShardKey,
  type AcquirePermitOptions,
  type AcquirePermitResult,
  type DebounceOptions,
  type LimiterHost,
  type OutboxDispatcher,
  type OutboxHost,
  type OutboxRecord,
  type PromotedWaiter,
  type RateLimitCheckOptions,
  type RateLimitDecision,
  type ScheduleHost,
  type ScheduleInspection,
  type ThrottleOptions,
  type UpsertScheduleOptions,
  type WithPermitOptions,
} from "./flow-control.ts";

export {
  LimiterEngine,
  OutboxInboxEngine,
  ScheduleEngine,
  fnv1a32,
  parseFlowDurationMs,
  partitionShardedLimit,
  routeShardKey,
  type AcquirePermitOptions,
  type AcquirePermitResult,
  type DebounceOptions,
  type LimiterHost,
  type OutboxDispatcher,
  type OutboxHost,
  type OutboxRecord,
  type PromotedWaiter,
  type RateLimitCheckOptions,
  type RateLimitDecision,
  type ScheduleHost,
  type ScheduleInspection,
  type ThrottleOptions,
  type UpsertScheduleOptions,
  type WithPermitOptions,
};

export {
  APP_SCHEMA_WATERMARK_KEY,
  ensureAppSchema,
  ensureRuntimeSchema,
  MIGRATIONS,
  PREMIER_SCHEMA_VERSION,
  RUNTIME_CORE_DDL,
  SCHEMA_VERSION,
  SCHEMA_WATERMARK_KEY,
  type AppSchemaWatermark,
  type CellStorageAdapter,
  type DoStorageAdapter,
  type Migration,
} from "./schema.ts";
export {
  DomainRollbackError,
  getRepoMethodMeta,
  isIntentionalDomainRollback,
  isTransientStorageError,
  preValidateRepoCall,
  RepoNotFoundError,
  RepositoryRegistry,
} from "./repo.ts";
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
  /** Transient metadata for a nested unwind. Only the slot graph is serialized. */
  $root?: CompiledWorkflow;
  $unwind?: Unwind | null;
  $pc: number;
  $loop: number;
  $rng: number;
  $resSlot: string | null;
  $comp?: PendingComp | null;
  s: Record<string, unknown>;
}

export interface CompiledWorkflow {
  /** Entry at PC 0 immediately constructs this plain step, without executing its body. */
  readonly firstStep?: Readonly<{ label: string; pc: number }>;
  /** Verify that static entry and dispatch hints still describe the invoked switch. */
  readonly isOriginalStep?: (step: unknown) => boolean;
  /** The original switch at this wait PC only builds a direct step, without editing the admitted captures. */
  readonly ordinaryTailV1?: (step: unknown, pc: number) => boolean;
  /** Bitmask for ordinary tails: bit 1 = zero-arg arrow, bit 2 = pure frame reads without calls or mutations. */
  readonly pureTailCapturesV1?: (step: unknown, pc: number) => number;
  /** A static step directly following a wait or step. Never runs the callback during admission. */
  readonly dispatchSteps?: Readonly<Record<number, {
    readonly label: string;
    readonly pc: number;
    /** Null when the workflow awaits this step for its effect only. */
    readonly resultSlot: string | null;
    /** Null when the workflow explicitly discards the prior wait or step result. */
    readonly eventSlot: string | null;
  }>>;
  /** A single accumulator update before a step. Only numeric operands permit admission with the intent. */
  readonly guardedDispatchSteps?: Readonly<Record<number, {
    readonly label: string;
    readonly pc: number;
    readonly resultSlot: string;
    readonly eventSlot: string;
    /** Older emitters cannot certify the switch for speculative admission. */
    readonly isOriginalStep?: (step: unknown) => boolean;
    readonly check: (slots: Record<string, unknown>, get: typeof Object.getOwnPropertyDescriptor,
      finite: typeof Number.isFinite) => boolean;
  }>>;
  /** Compiler-proven pure step followed immediately by a return, keyed by the parked PC. */
  readonly terminalSteps?: Readonly<Record<number, {
    readonly label: string;
    readonly pc: number;
    readonly resultSlot: string;
    readonly eventSlot: string;
    readonly cleared: readonly string[];
    readonly run: (slots: Record<string, unknown>) => unknown;
  }>>;
  readonly functions?: readonly (CompiledWorkflow & { readonly argumentSlots: readonly string[] })[];
  readonly $kind: "premier.compiled";
  readonly name: string;
  readonly bundleHash: string;
  /** Declarative workflow config carried from `premier.durable(config, ...)` (e.g. `jurisdiction`). */
  readonly config?: { readonly name?: string; readonly jurisdiction?: Jurisdiction; readonly [k: string]: unknown };
  /** Equal for two builds exactly when one can resume what the other stored; an execution only runs on a build with the hash it started on. */
  readonly replayPlanHash?: string;
  /** Canonical `types.lock` v1 `fn1:<64-hex>` contract hash matching `premier lock-gen` and `premier lock-diff`. */
  readonly functionHash?: string;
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
    opts?: { commitCompensations?: boolean };
    /** What a `ctx` operation returned: at run time always a DurableOp, which is how compiled code sees it typed. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    op?: DurablePromise<any>;
    nextPc?: number;
    /** Slots discarded by an otherwise empty return block after an ordinary step. */
    returnClears?: readonly string[];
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

/** Keep the result encoded until the caller chooses synchronous or budgeted hydration. */
interface StoredSnapshot extends ExecutionSnapshot {
  result: ArrayLike<number> | undefined;
}

interface FrameReads {
  owner: symbol;
  parent?: FrameReads;
  executionId: string;
  closed: boolean;
  releases: Array<() => void>;
  pending: Set<Promise<unknown>>;
}

// Node copies the current async context on scope changes. A separate ALS key
// per cell can keep growing that context across evictions. Retain the parent
// chain so a nested call into another cell cannot shadow this cell's leases.
const frameReadsALS = new AsyncLocalStorage<FrameReads>();
function frameReads(executionId: string, owner: symbol): FrameReads {
  const parent = frameReadsALS.getStore();
  // Detached continuations may start fresh turns after every ancestor closed.
  // Keep an intervening closed scope if it still shadows a live ancestor.
  let active = parent;
  while (active?.closed) active = active.parent;
  return { executionId, owner, parent: active && parent, closed: false, releases: [], pending: new Set() };
}

function currentReads(owner: symbol) {
  let scope = frameReadsALS.getStore();
  while (scope && scope.owner !== owner) scope = scope.parent;
  return scope;
}

function releaseReads(reads: FrameReads) {
  // A detached race loser completing later observes the closed scope and releases its own read.
  reads.closed = true;
  for (let i = 0; i < reads.releases.length; i++) reads.releases[i]();
  reads.releases.length = 0;
}

/** An all, race, any or map whose branches run in this turn. */
interface Join {
  readonly executionId: string;
  readonly frame: CompiledFrame;
  readonly signal: AbortSignal;
  /** Branches (map: workers) that are not parked. */
  running: number;
  /** The parked branches: each call runs its branch again in this turn (true) or leaves it to the next one (false). */
  readonly parked: Set<(again: boolean) => void>;
}

function endWaits(join: Join, again: boolean): void {
  for (const end of join.parked) end(again);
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

function stepMutation(label: string) {
  return Object.assign(
    new TypeError(`PREMIER_E221: step "${label}" mutated outer durable state in place; return updated values from ctx.step`),
    { code: "PREMIER_E221" },
  );
}

/** `maxBytes` above the storage default only where the result is spilled (`#enc`). */
const encodeSafe = (v: unknown, maxBytes?: number): Uint8Array => {
  const b = pack(v, maxBytes);
  // Only `spillIfNeeded` writes a Tag 40966 root: one built from workflow data would name (and free) a blob it does not own.
  if (isSpilloverPointer(b)) throw new CdeError("INTERNAL_TAG_FORBIDDEN", "a value cannot be a Tag 40966 spillover pointer");
  return b;
};

// The codec writes an Error's name where it has no code, so a code equal to the name means there was none.
function reviveError(code: string | undefined, name: string, msg: string, cause?: unknown): Error {
  const Ctor = code ? getRegisteredError(code) : undefined;
  if (Ctor) return new Ctor(msg, cause ? { cause } : undefined);
  if (code === "PREMIER_E_DOMAIN_ROLLBACK" || name === "DomainRollbackError") {
    const err = new DomainRollbackError(msg);
    err.message = msg;
    if (cause !== undefined) (err as Error & { cause?: unknown }).cause = cause;
    return err;
  }
  if (code === "PREMIER_E_REPO_NOT_FOUND" || name === "RepoNotFoundError") {
    const err = new RepoNotFoundError(msg);
    err.message = msg;
    if (cause !== undefined) (err as Error & { cause?: unknown }).cause = cause;
    return err;
  }
  const err = new Error(msg, cause ? { cause } : undefined) as Error & { code?: string };
  err.name = name;
  if (code && code !== name) err.code = code;
  return err;
}

// Builds with the same replay hash read each other's frames. A hand-built workflow has none, so any change to it counts.
const replayHashOf = (wf: CompiledWorkflow): string => wf.replayPlanHash ?? wf.bundleHash;
const UTF8_ENC = new TextEncoder();
const fnHashOf = async (replayHash: string): Promise<string> => `fn1:${await sha256Hex(UTF8_ENC.encode(`fn1:${replayHash}`))}`;

const syncInflateBounded = (buf: Uint8Array, maxBytes: number): Uint8Array => {
  try {
    return new Uint8Array(inflateRawSync(buf, { maxOutputLength: maxBytes }));
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new CdeError("DECOMPRESS_LIMIT_EXCEEDED", maxBytes);
    }
    throw err;
  }
};

const decodeSafe = (blob: ArrayLike<number> | ArrayBuffer, maxBytes?: number): unknown =>
  cdeDecode(blob instanceof Uint8Array ? blob : new Uint8Array(blob), "STORAGE_LOCAL", {
    resolveError: reviveError,
    inflateRaw: syncInflateBounded,
    maxBytes,
    maxDecompressedBytes: maxBytes === undefined ? DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES : Math.max(maxBytes, DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES),
  });

const AMBIGUOUS_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "PREMIER_E_STEP_TIMEOUT",
]);

function isAmbiguousStepError(err: unknown, aborted?: boolean): boolean {
  if (aborted) return true;
  // fetch wraps a transport failure in a TypeError. Dropping the provisional undo on
  // that wrapper alone can strand a write that committed before the socket closed.
  const seen = new Set<object>();
  while (err && typeof err === "object" && seen.size < 16 && !seen.has(err)) {
    seen.add(err);
    const e = err as { name?: unknown; code?: unknown; ambiguous?: unknown; cause?: unknown };
    try {
      if (e.ambiguous === true || e.name === "TimeoutError" || e.name === "AbortError") return true;
      if (typeof e.code === "string" && AMBIGUOUS_ERROR_CODES.has(e.code)) return true;
      err = e.cause;
    } catch {
      // An unreadable provider error cannot establish rejection. Reconcile by key.
      return true;
    }
  }
  return false;
}

/** Recommended ADR-0015 §2.4 production circuit-breaker limits (pass via spread to `PremierCellRuntime` or `createPremierCellClass`). */
export const PRODUCTION_CIRCUIT_BREAKERS = Object.freeze({
  maxExecutionSteps: 1_000,
  maxConsecutiveSameLabel: 25,
  maxSpilledBytesPerExecution: 50 * 1024 * 1024,
  maxExecutionDurationMs: 30 * 86_400_000,
  alarmSpinLimit: 120,
});

let defaultDoCounter = 0;
const EMPTY_RECORD = Object.freeze({}) as Record<string, never>;

function checkLimit(name: string, n: number, min = 1, unbounded = false): number {
  if (unbounded && n === Infinity) return n;
  if (!Number.isFinite(n) || n < min) {
    throw new RangeError(`PremierCellRuntime: ${name} must be finite and >= ${min}${unbounded ? " or Infinity" : ""}, got ${n}`);
  }
  return Math.floor(n);
}

interface RecordedError {
  name: string;
  message: string;
  code?: string;
  cause?: unknown;
  errors?: RecordedError[];
}

/**
 * What is stored for a failed step: plain data with secrets scrubbed. `reviveError` turns it back into what workflow
 * code catches. It never throws: the value is whatever a step threw, and its getters, toString or prototype can be anything.
 */
function recordableError(err: unknown, scrub: (s: string) => string, depth = 0): RecordedError {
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
  let errors: RecordedError[] | undefined;
  if (depth < 2) {
    const rawErrors = read("errors");
    if (Array.isArray(rawErrors)) {
      errors = rawErrors.slice(0, 64).map((sub) => recordableError(sub, scrub, depth + 1));
    }
  }
  const rec: RecordedError = {
    name: typeof name === "string" ? text(name, 256) : "Error",
    message: text(message ?? err),
    // As text: a numeric code (an HTTP status, a DOMException's) reaches a catch as a string, which is what a checkpoint keeps anyway.
    code: code ? text(code, 256) : undefined,
    cause,
    ...(errors ? { errors } : {}),
  };
  try {
    encodeSafe(rec);
  } catch {
    // A very wide AggregateError cause tree can still exceed the 4 MiB storage cap; drop the cause so the error itself stays catchable.
    rec.cause = undefined;
  }
  return rec;
}

const thrown = (e: RecordedError): Error => {
  if (e.name === "AggregateError" && Array.isArray(e.errors)) {
    const agg = new AggregateError(e.errors.map(thrown), e.message, e.cause !== undefined ? { cause: e.cause } : undefined);
    if (e.code) (agg as Error & { code?: string }).code = e.code;
    return agg;
  }
  return reviveError(e.code, e.name, e.message, e.cause);
};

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
  inlineStep?: { receipt: () => void; encoded: Uint8Array };
  /** Earliest wake timestamp when a child branch parked on a timer/timeout/retry (null = untimed WaitEvent). */
  wakeAtMs?: number | null;
  /** Work became ready while the checkpoint was being prepared. Reload the committed frame immediately. */
  reenter?: boolean;
  /** True when a failing root combinator's child WaitEvent rows should release their consumed events atomically on #unwind. */
  releaseChildEventsOnUnwind?: boolean;
  threw?: boolean;
  error?: unknown;
  value?: unknown;
  continuedAsNew?: boolean;
  /** Produces the value inside the transaction that checkpoints the frame, so the effect and the frame commit together. */
  inTx?: () => unknown;
  /** With `inTx` (ctx.mutate): where the effect's result is recorded when the frame must spill after the transaction. */
  stepWhere?: unknown[];
  /** The buffered event supplying value, to consume only when the frame commits. */
  eventSeq?: number;
};

/** Shorter secret values are not tracked: they would match ordinary text. */
const MIN_SECRET_LENGTH = 4;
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
  const bytes = UTF8_ENC.encode(val);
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
  for (const n of secrets) if ((n.length >= 8 || raw?.has(n)) && indexOfBytes(blob, UTF8_ENC.encode(n)) >= 0) return true;
  return false;
}

/** How long a group that is over leaves a call that a crash cut off, and that was made again, to give its answer. */
const CUT_OFF_GRACE_MS = 30_000;

/** An abort controller that also aborts when `parent` does: a cancellation reaches every nested branch. `late` gets there after `CUT_OFF_GRACE_MS`. */
function linkedAbort(parent?: AbortSignal, late?: AbortSignal): AbortController & { unlink(): void } {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const on = (): void => ac.abort(parent!.reason);
  const onLate = (): void => void (timer = setTimeout(() => ac.abort(late!.reason), CUT_OFF_GRACE_MS));
  if (parent?.aborted) on();
  else parent?.addEventListener("abort", on, { once: true });
  if (late?.aborted) onLate();
  else late?.addEventListener("abort", onLate, { once: true });
  // Called once the branch settles, so a long-lived parent signal does not collect a listener per step or map item.
  return Object.assign(ac, {
    unlink: () => {
      parent?.removeEventListener("abort", on);
      late?.removeEventListener("abort", onLate);
      clearTimeout(timer);
    },
  });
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
function sandboxedDb(storage: DoStorageAdapter, enqueueOutbox?: (item: OutboxEnqueueInput) => void): MutateDb {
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
    ...(enqueueOutbox ? { enqueueOutbox } : {}),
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
  | "frame_upgraded"
  | "blocked"
  | "dead_letter"
  | "execution_completed"
  | "execution_failed"
  | "execution_cancelled"
  | "premier.compacted";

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
  archiveKey?: string | null;
  replayKey?: string | null;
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
  reason?:
    | "compensation_failed"
    | "turn_attempts_exhausted"
    | "circuit_breaker_max_steps"
    | "circuit_breaker_spin_loop"
    | "circuit_breaker_duration"
    | "circuit_breaker_spill"
    | "memory_limit_exceeded"
    | "alarm_spin_loop"
    | "outbox_dead_letter"
    | "schedule_target_error";
  error?: { name: string; message: string; code?: string };
}

export interface PremierCellRuntimeOptions {
  storage: DoStorageAdapter;
  clock: {
    now(): number;
    /** Call `wake` once `now()` reaches `atMs`, never before this returns, and return a function that cancels it. For a
     * clock that does not run in real time, such as a test's. Default: `setTimeout`. */
    schedule?(atMs: number, wake: () => void): () => void;
  };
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
  /** Default 524_288 bytes (512 KiB post-compression, ADR-0007). */
  spilloverThresholdBytes?: number;
  /** The largest checkpoint written or read through the blob store (default 4 MiB). */
  maxSpilloverBytes?: number;
  /** Enable AES-256-GCM per-blob HKDF encryption + immutable AAD + monotonic `_premier_blob_refs` dedup/GC (ADR-0007 v4). */
  spilloverEncryption?: SpilloverEncryptionContext;
  /** Inline `deflate-raw` compression for checkpoints > 4 KiB (default true when `spilloverEncryption` is set, else false). */
  compressCheckpoints?: boolean;
  /** Hold deleted `_premier_blob_refs` for 31 days before physical R2 deletion to preserve DO SQLite PITR (default false = 60s). */
  pitrSafeMode?: boolean;
  /** Cell identifier used to scope isolate memory leases across co-located Durable Objects (ADR-0015/0021). */
  doId?: string;
  /** Cell data-residency jurisdiction (`"global" | "eu" | "fedramp"`). Enforced fail-closed against workflow configs (ADR-0021). */
  jurisdiction?: Jurisdiction;
  /** Shared isolate memory lease table (defaults to the module-scoped singleton enforcing 8 MiB/DO and 32 MiB/isolate). */
  memoryLeaseTable?: IsolateMemoryLeaseTable;
  /** Per-execution total step limit. Defaults to Infinity. PRODUCTION_CIRCUIT_BREAKERS sets 1,000. */
  maxExecutionSteps?: number;
  /** Consecutive steps with an identical label. Defaults to Infinity. PRODUCTION_CIRCUIT_BREAKERS sets 25. */
  maxConsecutiveSameLabel?: number;
  /** Per-execution cumulative spilled-bytes circuit breaker (ADR-0015 §2.4, default 50 MiB). */
  maxSpilledBytesPerExecution?: number;
  /** Per-generation wall-clock limit. Defaults to Infinity. PRODUCTION_CIRCUIT_BREAKERS sets 30 days. */
  maxExecutionDurationMs?: number;
  /** Max zero-progress alarms within 60 seconds before applying exponential cooldown (ADR-0015 §2.4, default 120). */
  alarmSpinLimit?: number;
  /** Optional dispatcher invoked by `alarm()` for due co-transactional `_premier_outbox` rows (ADR-0010 §2.3). */
  outboxDispatcher?: OutboxDispatcher;
  /** Pure forward frame upgrade lenses (`premier.upgrade`, ADR-0008 §2.2) applied atomically on version mismatch. */
  upgradeLenses?: readonly UpgradeLensDefinition<any, any>[];
  /** Immutable host tenant ID injected into every `premier.repo` Read/Write context (ADR-0013, ADR-0017 §2.1). */
  tenantId?: string;
  /** Declarative SQLite app migrations applied via the 3-tier `ctx.storage.kv` watermark engine (ADR-0017 §2.3). */
  migrations?: readonly CompiledAppMigration[];
  /** Typed `premier.repo(...)` instances registered on this cell for `PREMIER_E517` signature verification (ADR-0017 §2.4). */
  repositories?: readonly PremierRepository<any, any>[];
  workflowSearch?: import("./search.ts").WorkflowSearch;
  /** Optional Drizzle Durable SQLite database wrapped into split read/write surfaces (forbidding `.transaction()` & `.$client`). */
  drizzleDb?: DrizzleLikeDb;
  /** Optional separate read-sandboxed Drizzle instance for read-only storage defense-in-depth. */
  drizzleReadDb?: DrizzleLikeDb;
  /** Optional KeyRing for encrypting `PRMR...RMRP` replay segments and archived transcripts on `continueAsNew` (ADR-0020). */
  replayKeyRing?: KeyRing;
  /** Optional `ReplayRecorder` capturing scrubbed canonical NDJSON records per generation (ADR-0020 §4). */
  replayRecorder?: ReplayRecorder;
  /** Optional `CapabilityInterceptor` (e.g. `ReplayInterceptor` for `--live-fork`) intercepting steps & LLM calls (ADR-0020 §4.2). */
  capabilityInterceptor?: CapabilityInterceptor;
  /** Optional `PremierChannelHub` receiving `{ type: "premier.compacted", generation, archiveKey }` events on P2 reap completion. */
  channelHub?: PremierChannelHub;
  /** Max `continueAsNew` rollovers within a 60-second sliding window before tripping `ContinuationLoopError` (ADR-0020 §2.1, default 20). */
  maxContinuationsPerMinute?: number;
  /** Max consecutive zero-step `continueAsNew` rollovers before tripping `ContinuationLoopError` (ADR-0020 §2.1, default 3). */
  maxConsecutiveZeroStepContinuations?: number;
  /** Optional per-generation AI `usd_nanos` cap in addition to lifetime `maxBudgetNanos` (ADR-0020 §3). */
  maxGenBudgetNanos?: bigint;
  /** Optional regional per-tenant `TenantKeyRegistry` for fail-closed cold boot, PITR quarantine, key rotation, and GDPR shredding (ADR-0025). */
  tenantKeyRegistry?: TenantKeyRegistryClient;
  /** Deadline per registry read or restore acknowledgement during cold boot. Defaults to 5000 ms. */
  registryTimeoutMs?: number;
  /** Enforce write-once `_premier_meta('tenant_id')` binding when `tenantId` is explicitly supplied (default `true`, ADR-0013 §2.2). */
  enforceWriteOnceTenantBinding?: boolean;
  /** Optional `TenantMeteringEngine` for eviction-safe real-time telemetry & durable billing attribution (ADR-0026 §2.2). */
  metering?: TenantMeteringEngine;
}

export function registerCompiledWorkflow(wf: CompiledWorkflow): CompiledWorkflow {
  if (wf && wf.$kind === "premier.compiled") COMPILED_REGISTRY.add(wf);
  return wf;
}

export interface MemoryLeaseEntry {
  readonly doId: string;
  readonly instanceEpoch: symbol | number;
  readonly bytes: number;
  readonly expiresAt: number;
}

/**
 * Crash- and concurrency-safe isolate-wide decoded JS heap lease table (ADR-0015 v5, ADR-0021 §2.1).
 *
 * - Concurrent operations within the SAME DO `instanceEpoch` stack (sum) their leases instead of evicting each other.
 * - Leases from a PRIOR `instanceEpoch` of the same `doId` (genuine DO reconstruction after crash/`ctx.abort()`) or
 *   past `ttlMs` (30s) are evicted automatically.
 * - Every `acquireLease` returns an idempotent one-shot release function, backed by a `FinalizationRegistry` safety net.
 */
export class IsolateMemoryLeaseTable {
  readonly maxPerDoBytes: number;
  readonly maxIsolateBytes: number;
  readonly ttlMs: number;
  readonly leases = new Map<symbol, MemoryLeaseEntry>();
  readonly #gc =
    typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry<symbol>((token) => {
          this.leases.delete(token);
        })
      : null;

  constructor({ maxPerDoBytes = 8 * 1024 * 1024, maxIsolateBytes = 32 * 1024 * 1024, ttlMs = 30_000 } = {}) {
    this.maxPerDoBytes = maxPerDoBytes;
    this.maxIsolateBytes = maxIsolateBytes;
    this.ttlMs = ttlMs;
  }

  evictExpired(nowMs: number): void {
    for (const [token, l] of this.leases) if (l.expiresAt <= nowMs) this.leases.delete(token);
  }

  /** Evict leases belonging to a previous instance of `doId` (reconstructed after crash/abort). */
  evictStaleEpoch(doId: string, instanceEpoch: symbol | number): void {
    if (!this.leases.size) return;
    for (const [token, l] of this.leases) {
      if (l.doId === doId && l.instanceEpoch !== instanceEpoch) this.leases.delete(token);
    }
  }

  totalBytes(): number {
    let sum = 0;
    for (const l of this.leases.values()) sum += l.bytes;
    return sum;
  }

  doBytes(doId: string): number {
    let sum = 0;
    for (const l of this.leases.values()) if (l.doId === doId) sum += l.bytes;
    return sum;
  }

  // Evict and sum in one pass. Even a rejected request must retire every
  // expired lease and any stale epoch for this cell. Other cells can hold
  // live leases while waiting on providers.
  #reserve(doId: string, epoch: number | symbol, bytes: number, nowMs: number) {
    let cell = 0, total = 0;
    for (const [token, l] of this.leases) {
      const local = l.doId === doId;
      if (l.expiresAt <= nowMs || (local && l.instanceEpoch !== epoch)) {
        this.leases.delete(token);
      } else {
        if (local) cell += l.bytes;
        total += l.bytes;
      }
    }
    if (cell + bytes > this.maxPerDoBytes || total + bytes > this.maxIsolateBytes) return;
    const token = Symbol(`lease:${doId}`);
    this.leases.set(token, { doId, instanceEpoch: epoch, bytes, expiresAt: nowMs + this.ttlMs });
    return token;
  }

  /**
   * Acquire a lease for `bytes` decoded heap memory (pass `decompressedBytes * 2` per ADR-0015/0021).
   * Returns a one-shot idempotent `release()` callback on success, or `null` when DO or isolate budget is full.
   */
  acquireLease(doId: string, instanceEpoch: symbol | number, bytes: number, nowMs: number): (() => void) | null {
    const need = Math.max(0, Math.ceil(bytes));
    const token = this.#reserve(doId, instanceEpoch, need, nowMs);
    if (!token) return null;
    let released = false;
    const handle = () => {
      if (released) return;
      released = true;
      this.leases.delete(token);
      this.#gc?.unregister(handle);
    };
    this.#gc?.register(handle, token, handle);
    return handle;
  }

  /** Legacy boolean acquire API (kept for compatibility; stacks concurrent leases for the same epoch). */
  acquire(doId: string, epoch: number | symbol, bytes: number, nowMs: number): boolean {
    return !!this.#reserve(doId, epoch, bytes, nowMs);
  }

  /** Legacy release API: releases all leases for `(doId, epoch)`. */
  release(doId: string, epoch: number | symbol): void {
    for (const [token, l] of this.leases) {
      if (l.doId === doId && l.instanceEpoch === epoch) this.leases.delete(token);
    }
  }
}

/** Shared module-level memory lease table governing all co-located DOs in the same V8 isolate (8 MiB/DO, 32 MiB/isolate). */
export const DEFAULT_ISOLATE_MEMORY_LEASE_TABLE = new IsolateMemoryLeaseTable();

function deterministicUuid(execId: string, seq: number, effectScope?: string): string {
  // Replay the original sequence for existing executions. New runs also separate two
  // cells that reuse a business ID, even when a step uses ctx.uuid() as its own key.
  if (effectScope != null) {
    const hex = sha256HexSync(JSON.stringify(["uuid", effectScope, seq]));
    const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }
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
  const hex = hexOf(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Not a JS identifier. Keeping the caller stack in the same graph as the top
// frame makes push/pop one existing checkpoint write (also for spilled frames)
// and preserves object identity across arguments and live caller locals.
const CALLERS = "\u0000premier.callers";
interface Caller {
  callee: string;
  pc: number;
  result: string | null;
  slots: Record<string, unknown>;
  completion: PendingComp | null;
  unwind: Unwind | null;
}

function callers(frame: CompiledFrame): Caller[] | undefined {
  return frame.s[CALLERS] as Caller[] | undefined;
}

function activeFunction(frame: CompiledFrame): CompiledWorkflow {
  const root = frame.$root!;
  const top = callers(frame)?.at(-1);
  if (!top) return root;
  const fn = root.functions?.find(f => f.name === top.callee);
  if (!fn) throw coded("PREMIER_E_FRAME_LAYOUT", "Missing durable function in pinned build");
  // Configuration, plan affinity, and rollback ownership belong to the root.
  return { ...root, step: fn.step, exTable: fn.exTable };
}

function restoreCaller(frame: CompiledFrame): void {
  const stack = callers(frame)!;
  const parent = stack.pop()!;
  frame.s = parent.slots;
  if (stack.length) frame.s[CALLERS] = stack;
  frame.$pc = parent.pc;
  frame.$resSlot = parent.result;
  frame.$comp = parent.completion;
  frame.$unwind = parent.unwind;
  // This is a monotone visit counter, shared across calls just like $rng.
  // A reused callee PC must never reuse an earlier step or join journal key.
  frame.$loop++;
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
/** A deploy that cuts a run off is not a failure. This many in a row mean that the body kills its process. */
const MAX_INTERRUPTED_RUNS = 10;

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
const isReplayFatal = (err: unknown): boolean => {
  try {
    return (
      err instanceof ReplayDivergenceError ||
      (err instanceof ReplayFormatError && err.code === "PREMIER_E_REPLAY_INCOMPLETE_TAPE")
    );
  } catch {
    return false;
  }
};
const isFatalTurnAbort = (err: unknown): boolean => isCrash(err) || isReplayFatal(err);

const isCodecError = (err: unknown): err is Error & { code: string } => {
  const code = codeOf(err);
  return typeof code === "string" && code.startsWith("PREMIER_E_CDE_");
};

const isUnstorableError = (err: unknown): err is Error & { code: string } => isCodecError(err) || codeOf(err) === "PREMIER_E301";

// A post-restore workflow or child fiber may reuse an ID that did not yet
// exist in the restored image. Never accept its pre-restore callback token.
const NEW_FIBER_FENCE = "COALESCE((SELECT CAST(value AS INTEGER) + 1 FROM _premier_meta WHERE key = 'boot_epoch'), 1)";

/**
 * Timed executions with a wake or retry time at or before the two bound times, as (t, id). A retry time outranks the fiber's
 * wake time. Each half reads only the rows that are waiting (idx_exec_retry, idx_fibers_status), never the cell's history.
 */
const DUE_RETRY = `SELECT retry_at_ms AS t, execution_id AS id FROM _premier_executions INDEXED BY idx_exec_retry WHERE retry_at_ms IS NOT NULL AND retry_at_ms <= ? AND status = 'RUNNING'`;
const DUE_WAKE = `SELECT f.wake_at_ms AS t, f.execution_id AS id FROM _premier_fibers f INDEXED BY idx_fibers_status CROSS JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.status = 'WAITING' AND f.wake_at_ms <= ? AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;

/** All due executions: timed wakes/retries plus READY/CANCELLING/COMPENSATING fibers awaiting immediate work. */
const DUE_SQL = `${DUE_RETRY} UNION ALL ${DUE_WAKE}
  UNION ALL
  SELECT 0 AS t, f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
   WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;

// A terminal root can still owe a detached refund or an operator redrive.
// Keep alarm scheduling and deletion on exactly the same eligibility predicate.
const RETENTION_TERMINAL_SQL = `e.status IN ('COMPLETED', 'FAILED', 'CANCELLED')`;
const PRUNABLE_EXECUTION_SQL = `${RETENTION_TERMINAL_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM _premier_compensations c WHERE c.execution_id = e.execution_id
      AND (c.status = 'LOSER' OR (c.generation = e.active_generation
        AND (c.status = 'FAILED' OR (c.status = 'PENDING' AND e.status = 'FAILED'))))
  )`;

const MAX_CONCURRENT_BLOB_DELETES = 16;
const RECOVERY_BATCH_SIZE = 32;
const RECOVERY_CURSOR_KEY = "_premier:alarm_recovery_cursor";
const MAX_EVENT_NAME_LENGTH = 256;
// A storage or clock callback can synchronously request cancellation, even
// through another runtime or storage wrapper in this module. A changed
// marker requires rechecking the committed intent. An unrelated cancellation
// costs one extra read. The marker retains no execution IDs or cell data.
let lastCancel = {};
interface PreparedStep {
  cancel: object;
  key: string;
  providerKey: string;
  row: Record<string, unknown>;
  slots?: Record<string, unknown>;
  stepFn?: CompiledWorkflow["step"];
  unchanged?: boolean;
}
interface Admission {
  prepared?: PreparedStep;
  failed?: { error: unknown };
}
interface TurnInfo {
  prepared?: PreparedStep;
  wakeCharged?: boolean;
  alarmReconciled?: boolean;
  yielded: boolean;
  keepRetryAt: boolean;
  begin?: (status: unknown) => void;
}

const SELECT_META = "SELECT value FROM _premier_meta WHERE key = ?";
const SELECT_EXECUTION = "SELECT * FROM _premier_executions WHERE execution_id = ?";
const SELECT_ROOT = "SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'";
const IN_CLEANUP = "fiber_id IN (SELECT w.fiber_id FROM _premier_fibers c JOIN _premier_fibers w" +
  " ON w.execution_id = c.execution_id AND w.fiber_id LIKE c.fiber_id || '.%'" +
  " WHERE c.execution_id = ? AND c.fiber_id LIKE ? AND c.wait_kind = 'Cleaning')";
// Below a group that is over or a run that is cancelled, a `finally` block that runs keeps its fiber and what it started.
const NOT_CLEANING = ` AND wait_kind IS NOT 'Cleaning' AND NOT ${IN_CLEANUP}`;
const HAS_LOSER = "SELECT 1 FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER' LIMIT 1";
// Only an isolated root wait may complete in the admission transaction.
// Leave queued events, detached work and buffered schedules to the ordinary driver.
// Let SQLite plan just the two unique lookups. CASE defers the four exclusion
// probes until both rows qualify. A failed or NULL condition admits nothing.
const isolatedRoot = (columns: string, guard: string) => `SELECT durable_name, replay_plan_hash, active_generation, effect_scope, wake_count,` +
    ` ${columns}, generation_started_at_ms, created_at_ms, traceparent, total_steps` +
  ` FROM _premier_executions e CROSS JOIN _premier_fibers f` +
  ` WHERE e.execution_id=? AND f.execution_id=? AND fiber_id='root'` +
  ` AND CASE WHEN e.status='RUNNING' AND retry_at_ms IS NULL AND error_cde IS NULL` +
    ` AND jurisdiction=? AND ${guard}` +
    ` AND wait_event_token_hash IS NULL AND pending_comp IS NULL AND unwind_cde IS NULL` +
    ` THEN NOT EXISTS (` +
      ` SELECT 1 FROM _premier_events WHERE execution_id=e.execution_id AND consumed=0` +
      ` UNION ALL SELECT 1 FROM _premier_fibers WHERE execution_id=e.execution_id AND fiber_id!='root'` +
      ` UNION ALL SELECT 1 FROM _premier_compensations WHERE execution_id=e.execution_id AND status='LOSER'` +
      ` UNION ALL SELECT 1 FROM _premier_schedules WHERE state=1 AND active_run_id=e.execution_id AND buffered_fire_ms IS NOT NULL) END`;
const TERMINAL_WAIT = isolatedRoot("pc, res_slot, loop_iter, rng_seq, slots_cde, wake_at_ms, last_step_label", "f.status='WAITING' AND wait_kind='WaitEvent' AND wait_event=?");
const FIRST_STEP = isolatedRoot("e.status, last_step_label", `total_steps=1 AND last_step_label=? AND active_generation=1 AND replay_plan_hash=?
    AND f.status='READY' AND pc=0 AND wait_kind IS NULL`);
const CLAIM_STEP = "INSERT INTO _premier_steps VALUES(?,?,?,?,'RUNNING',0,NULL,NULL,1,?) ON CONFLICT(execution_id,fiber_id,step_key) DO NOTHING";
const COMPLETE_STEP = "UPDATE _premier_steps SET status='COMPLETED',attempts=1,result_cde=? WHERE execution_id=? AND fiber_id='root' AND step_key=?";
const RESUME_ROOT = "UPDATE _premier_fibers SET status='READY',res_slot=NULL,wait_kind=?,wait_label=?,wait_event=NULL,wake_at_ms=NULL,slots_cde=? WHERE execution_id=? AND fiber_id='root' AND status!='CANCELLING' AND pending_comp IS NOT 'CANCEL'";
const CHARGE_WAKE = "UPDATE _premier_executions SET updated_at_ms=?,wake_count=wake_count+1,bill_turns_delta=bill_turns_delta+1,total_steps=total_steps+1,last_step_label=?,consecutive_same_label=1,bill_steps_delta=bill_steps_delta+1 WHERE execution_id=?";
const FINISH_ROOT = "UPDATE _premier_fibers SET status='COMPLETED',pc=?,loop_iter=?,rng_seq=?,pending_comp=NULL,unwind_cde=NULL,wait_kind=NULL,wait_label=NULL,wake_at_ms=NULL,slots_cde=? WHERE execution_id=? AND fiber_id='root' AND status!='CANCELLING' AND pending_comp IS NOT 'CANCEL'";
// These positional writes use the physical schema order, verified on both
// fresh and migrated databases. NULL allocates the next event sequence.
const CONSUMED_EVENT = `INSERT INTO _premier_events VALUES(NULL,?,?,?,1,?,NULL)`;
const TERMINAL_RECEIPT = `INSERT INTO _premier_steps VALUES(?,'root',?,?,'COMPLETED',1,?,NULL,1,?) ON CONFLICT(execution_id,fiber_id,step_key) DO NOTHING`;
const COMPLETE_EXECUTION = `UPDATE _premier_executions SET status='COMPLETED', result_cde=?, updated_at_ms=?, wake_count=wake_count+1, bill_turns_delta=bill_turns_delta+1, total_steps=total_steps+1, last_step_label=?, consecutive_same_label=1, bill_steps_delta=bill_steps_delta+1 WHERE execution_id=?`;
const COMPLETE_ROOT = `UPDATE _premier_fibers SET status='COMPLETED', pc=?, res_slot=NULL, wait_kind=NULL, wait_label=NULL, wait_event=NULL, wake_at_ms=NULL, slots_cde=? WHERE execution_id=? AND fiber_id='root'`;
// Stop at the first matching index entry. Workerd limits each compound SELECT to five terms.
const CELL_BUSY = `
      UNION ALL SELECT 1 FROM _premier_schedules WHERE state=1 AND next_fire_ms IS NOT NULL
      UNION ALL SELECT 1 FROM _premier_schedules WHERE buffered_fire_ms IS NOT NULL AND active_run_id IS NOT NULL
      UNION ALL SELECT 1 WHERE EXISTS (
        SELECT 1 FROM _premier_timers WHERE fired=0 AND due_at_ms<=9223372036854775807
        UNION ALL SELECT 1 FROM _premier_leases WHERE kind IN (0,1) AND expires_at_ms<=9223372036854775807
        UNION ALL SELECT 1 FROM _premier_generations WHERE state='REAPING'
        UNION ALL SELECT 1 FROM _premier_compensations WHERE status='LOSER' AND execution_id>'')
      LIMIT 1`;
// Separate index seeks avoid building a transient IN table on each finish.
const AFTER_TERMINAL = `SELECT 1 AS busy FROM _premier_executions WHERE status='RUNNING'` +
      ` UNION ALL SELECT 1 FROM _premier_executions WHERE status='BLOCKED'` + CELL_BUSY;
const RUNNABLE = `SELECT 1 FROM _premier_fibers WHERE status='READY'` +
      ` UNION ALL SELECT 1 FROM _premier_fibers WHERE status='COMPENSATING'` +
      ` UNION ALL SELECT 1 FROM _premier_fibers WHERE status='CANCELLING' LIMIT 1`;
// When all other alarm sources are absent, the first eligible waiting fiber
// determines the complete cell deadline. A missing row requests a full scan.
const FIRST_WAKE = `SELECT t FROM (${DUE_WAKE} ORDER BY t LIMIT 1)`;
const SIMPLE_WAKE = `SELECT (${FIRST_WAKE}) AS t WHERE NOT EXISTS (` +
      `SELECT 1 WHERE EXISTS (` +
      ` SELECT 1 FROM _premier_executions WHERE retry_at_ms IS NOT NULL` +
      ` UNION ALL SELECT 1 FROM _premier_executions WHERE status='BLOCKED'` +
      ` UNION ALL SELECT 1 WHERE EXISTS (${RUNNABLE})` +
      ` UNION ALL SELECT 1 FROM _premier_executions WHERE ? AND status IN ('COMPLETED','FAILED','CANCELLED'))` + CELL_BUSY + `)`;
const FINISH_EXECUTION = `UPDATE _premier_executions SET status = 'COMPLETED', retry_at_ms = NULL, drive_failures = 0, result_cde = ?, updated_at_ms = ? WHERE execution_id = ? RETURNING durable_name, status, active_generation, wake_count, error_cde`;
const EMPTY_SLOTS = encodeSafe({});
// Used only by a compiler-verified block which calls step once and cannot
// capture the workflow context. The provider still receives its full context.
const DIRECT_STEP = Object.freeze({
  step: (label: string, run: unknown) => new DurableOp("step", { label, run }),
});
const CHARGE_STEP = `UPDATE _premier_executions SET total_steps = ?, last_step_label = ?, consecutive_same_label = ?, bill_steps_delta = bill_steps_delta + 1 WHERE execution_id = ?`;

// Only small data records can be joined without re-encoding an intermediate
// checkpoint. Disallow tags, shared graphs and deeply nested values.
function smallRecord(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return !Object.is(value, -0);
  if (depth >= 8 || Object.getPrototypeOf(value) !== Object.prototype) return false;
  for (const key of Object.keys(value)) {
    if (!smallRecord((value as Record<string, unknown>)[key], depth + 1)) return false;
  }
  return true;
}

export interface AlarmService {
  /** Earliest persisted work in epoch milliseconds. The service owns its retry ledger. */
  nextDueMs(): number | null;
  /** Process one bounded page and return the number of records advanced. */
  pump(): Promise<number>;
}

interface StepShadow {
  orig: Record<string, unknown>;
  snap: Record<string, unknown>;
  beforeBytes: Uint8Array;
  depth: number;
  detached: boolean;
}

// Only a full drive needs the per-turn journals, compensation and spill tracking.
interface TurnState {
  /** Spilled keys written, per execution, that the next garbage collection decides on. */
  spilled?: Map<string, Set<string>>;
  /** Refcount of spilled keys held by in-flight operations (e.g. detached ctx.race losers or active turns) that `#collect` must not delete yet. */
  pinnedBlobs?: Map<string, number>;
  /** Per-execution blob keys pinned during the active turn (released right before `#collect` so concurrent turns cannot reclaim claimed dedup blobs). */
  turnPinnedBlobs?: Map<string, string[]>;
  /** `ctx.onRollback` registrations whose checkpoints must spill (an async write) before they commit, per execution, in call order. */
  deferredRollbacks?: Map<string, { fiber: string; key: string; name: string; handler: string; captures: Uint8Array | null; args: Uint8Array; generation: number }[]>;
  pendingDeletes?: Set<Promise<void>>;
  deleteQueue?: string[];
  deletingKeys?: Set<string>;
  activeTurnIds?: Map<string, symbol>;
  stepShadows?: WeakMap<CompiledFrame, StepShadow>;
  /** The running turn's abort controller per execution: a cancellation aborts the step or model call in flight. */
  turnAborts?: Map<string, AbortController>;
  /** Cached per-turn metadata (workflow name, traceparent, active generation) so `#emit` and `ctx.step` avoid per-event SQL queries. */
  turnMeta?: Map<string, { workflow: string; traceparent?: string; generation: number; effectScope?: string }>;
  /** All secret values resolved during an execution's active turn, checked against checkpointed frames, rollbacks, and returns. */
  turnSecrets?: Map<string, Set<string>>;
  /** Executions whose last turn stopped at `maxStepsPerTurn` with work left, for `alarm()` to leave to the next alarm. */
  yielded?: Set<string>;
  /** Compensations running now, by execution and key: a nested race's settle and its outer race's never run one twice. */
  activeComps?: Map<string, Promise<void>>;
  dispatchingCompensable?: Map<string, number>;
  /** Branch steps running now, by step key: a started one that is not here was cut off by a crash. */
  inFlight?: Set<string>;
  /** Per-execution replay buffers so concurrent executions in the same DO never contaminate each other's tapes (ADR-0020 §4.1). */
  execReplayRecorders?: Map<string, ReplayRecorder>;
  /** Executions currently inside a `continueAsNew` (`t: 5`) `finally` unwind — forbids new compensation registrations (ADR-0020 §2.1). */
  continueAsNewUnwind?: Set<string>;
  turnRecoveryAt?: Map<string, number>;
  /** Joins with a branch parked while a sibling holds the turn open. */
  joins?: Set<Join>;
}

export class PremierCellRuntime {
  #driver?: TurnState;
  get #activeComps() { return this.#turnState.activeComps ??= new Map<string, Promise<void>>(); }
  get #activeTurnIds() { return this.#turnState.activeTurnIds ??= new Map<string, symbol>(); }
  get #continueAsNewUnwind() { return this.#turnState.continueAsNewUnwind ??= new Set<string>(); }
  get #deferredRollbacks() { return this.#turnState.deferredRollbacks ??= new Map<string, { fiber: string; key: string; name: string; handler: string; captures: Uint8Array | null; args: Uint8Array; generation: number }[]>(); }
  get #deleteQueue() { return this.#turnState.deleteQueue ??= []; }
  get #deletingKeys() { return this.#turnState.deletingKeys ??= new Set<string>(); }
  get #dispatchingCompensable() { return this.#turnState.dispatchingCompensable ??= new Map<string, number>(); }
  get #execReplayRecorders() { return this.#turnState.execReplayRecorders ??= new Map<string, ReplayRecorder>(); }
  get #inFlight() { return this.#turnState.inFlight ??= new Set<string>(); }
  get #joins() { return this.#turnState.joins ??= new Set<Join>(); }
  get #pendingDeletes() { return this.#turnState.pendingDeletes ??= new Set<Promise<void>>(); }
  get #pinnedBlobs() { return this.#turnState.pinnedBlobs ??= new Map<string, number>(); }
  get #spilled() { return this.#turnState.spilled ??= new Map<string, Set<string>>(); }
  get #stepShadows() { return this.#turnState.stepShadows ??= new WeakMap<CompiledFrame, StepShadow>(); }
  get #turnAborts() { return this.#turnState.turnAborts ??= new Map<string, AbortController>(); }
  get #turnMeta() { return this.#turnState.turnMeta ??= new Map<string, { workflow: string; traceparent?: string; generation: number; effectScope?: string }>(); }
  get #turnPinnedBlobs() { return this.#turnState.turnPinnedBlobs ??= new Map<string, string[]>(); }
  get #turnRecoveryAt() { return this.#turnState.turnRecoveryAt ??= new Map<string, number>(); }
  get #turnSecrets() { return this.#turnState.turnSecrets ??= new Map<string, Set<string>>(); }
  get #yielded() { return this.#turnState.yielded ??= new Set<string>(); }
  get #turnState(): TurnState { return this.#driver ??= Object.create(null); }
  readonly storage: DoStorageAdapter;
  readonly clock: PremierCellRuntimeOptions["clock"];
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
  readonly spilloverEncryption?: SpilloverEncryptionContext;
  readonly compressCheckpoints: boolean;
  readonly pitrSafeMode: boolean;
  readonly doId: string;
  readonly jurisdiction: Jurisdiction;
  readonly memoryLeaseTable: IsolateMemoryLeaseTable;
  readonly instanceEpoch: symbol;
  readonly maxExecutionSteps: number;
  readonly maxConsecutiveSameLabel: number;
  readonly maxSpilledBytesPerExecution: number;
  readonly maxExecutionDurationMs: number;
  readonly alarmSpinLimit: number;
  /** Timestamps of recent zero-progress alarm ticks within the last 60s (ADR-0015 spin-loop breaker). */
  #zeroProgressAlarmTimes: number[] = [];
  #alarmCooldownUntilMs = 0;
  #alarmSpinStreak = 0;
  /** Decoded-heap bytes currently leased by each execution's active turn (distinguishes self-overflow from multi-DO contention). */
  readonly #execLeaseBytes = new Map<string, number>();
  /** The latest registered build of each workflow, by name: what a new execution starts on. */
  readonly workflows = new Map<string, CompiledWorkflow>();
  /** Every registered build by `name\0replayHash`, so executions started on an older build drain on it beside the newer one. */
  readonly #byReplayHash = new Map<string, CompiledWorkflow>();
  /** Registered forward frame upgrade lenses keyed by `workflow\0fromHash` -> list of outgoing lens edges (ADR-0008 §2.2). */
  readonly #upgradeLenses = new Map<string, UpgradeLensDefinition<any, any>[]>();
  /** Registered upgrade lenses in insertion order (for eviction/restart preservation in test harnesses). */
  readonly upgradeLenses: UpgradeLensDefinition<any, any>[] = [];
  readonly crashHooks = new Map<string, () => void>();
  /** Tests only. Fail a live attempt inside the step barrier so replay, retries and journaling follow their normal paths. */
  stepFailureHook?: (label: string, executionId: string) => Error | undefined;
  #inDurableTick = 0;
  readonly #pendingWakeups = new Set<string>();
  readonly #turnQueues = new Map<string, Promise<unknown>>();
  readonly #providerNamespace: string;
  #registeredScrubber: ((s: string) => string) | null = null;
  #registeredSecretSet: Set<string> | null = null;
  #scrubberKey = "";
  /** DurableOps created during the current synchronous step or map callback, to catch operations that were never awaited. */
  #opTracker: DurableOp[] | null = null;
  /** Undefined before the first cold scan, a keyset cursor while paging, null once drained. */
  #recoveryAfter: string | null | undefined;
  // Unlike blocked plans, new loser rows can appear behind a saved cursor
  // between evictions. Scan those independently from the start on every boot.
  #loserAfter = "";
  #schedules?: ScheduleEngine;
  #limiters?: LimiterEngine;
  #outbox?: OutboxInboxEngine;
  #repositories?: RepositoryRegistry;
  get repositories(): RepositoryRegistry {
    return this.#repositories ??= new RepositoryRegistry();
  }
  readonly #workflowSearch?: import("./search.ts").WorkflowSearch;
  readonly tenantId: string;
  readonly appSchemaReady: boolean;
  readonly lastAppSchemaTier: 0 | 1 | 2;
  readonly #drizzleRead: PremierDrizzleReadDb | undefined;
  readonly #drizzleWrite: PremierDrizzleWriteDb | undefined;
  readonly #outboxDispatcher?: OutboxDispatcher;
  readonly #alarmServices = new Map<AlarmService, { retry: number; wake: number; failures: number }>();
  readonly #alarmWaiters = new Set<() => void>();
  readonly #replayKeyRing?: KeyRing;
  readonly #replayRecorder?: ReplayRecorder;
  readonly #capabilityInterceptor?: CapabilityInterceptor;
  #channelHub?: PremierChannelHub;
  readonly #tenantKeyRegistry?: TenantKeyRegistryClient;
  readonly #registryTimeoutMs: number;
  readonly #metering?: TenantMeteringEngine;
  #coldBootVerified = false;
  #coldBootFailed = false;
  readonly maxContinuationsPerMinute: number;
  readonly maxConsecutiveZeroStepContinuations: number;
  readonly maxGenBudgetNanos?: bigint;
  #lastFlowSweepMs = 0;
  #lastAlarmAtMs: number | null = null;
  // A query selection hint only. Always read the live database.
  #probedDeadlines = false;
  #alarmWriteFailed = false;
  /** Events stored or given back so far: tells a branch that one came in while it was parking. */
  #deliveries = 0;
  #undoable = 0;
  /** Set once the storage no longer owns these executions. Nothing this runtime holds may be acted on after that. */
  #lost?: { error: unknown };

  constructor({
    storage,
    clock,
    secrets = EMPTY_RECORD,
    handlers = EMPTY_RECORD,
    mockAi = EMPTY_RECORD,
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
    spilloverEncryption,
    compressCheckpoints,
    pitrSafeMode = false,
    doId,
    jurisdiction = "global",
    memoryLeaseTable = DEFAULT_ISOLATE_MEMORY_LEASE_TABLE,
    maxExecutionSteps = Number.POSITIVE_INFINITY,
    maxConsecutiveSameLabel = Number.POSITIVE_INFINITY,
    maxSpilledBytesPerExecution = 50 * 1024 * 1024,
    maxExecutionDurationMs = Number.POSITIVE_INFINITY,
    alarmSpinLimit = 120,
    outboxDispatcher,
    upgradeLenses,
    tenantId,
    migrations,
    repositories,
    workflowSearch,
    drizzleDb,
    drizzleReadDb,
    replayKeyRing,
    replayRecorder,
    capabilityInterceptor,
    channelHub,
    maxContinuationsPerMinute = 20,
    maxConsecutiveZeroStepContinuations = 3,
    maxGenBudgetNanos,
    tenantKeyRegistry,
    registryTimeoutMs = 5000,
    enforceWriteOnceTenantBinding = true,
    metering,
  }: PremierCellRuntimeOptions) {
    this.storage = storage;
    this.clock = clock;
    this.secrets = secrets;
    this.handlers = handlers;
    this.mockAi = mockAi;
    this.maxBudgetNanos = maxBudgetNanos;
    this.strictPurity = strictPurity;
    this.maxConcurrentAlarmTurns = checkLimit("maxConcurrentAlarmTurns", maxConcurrentAlarmTurns);
    this.maxStepsPerTurn = checkLimit("maxStepsPerTurn", maxStepsPerTurn);
    this.maxCompensationAttempts = checkLimit("maxCompensationAttempts", maxCompensationAttempts);
    this.compensationBackoffMs = checkLimit("compensationBackoffMs", compensationBackoffMs, 0);
    this.maxPendingEvents = checkLimit("maxPendingEvents", maxPendingEvents);
    this.retentionMs = checkLimit("retentionMs", retentionMs, 0);
    this.onLifecycleEvent = onLifecycleEvent;
    this.lifecycleEvents = lifecycleEvents;
    this.blobStore = blobStore;
    this.spilloverThresholdBytes = checkLimit("spilloverThresholdBytes", spilloverThresholdBytes);
    // A blob under the threshold stays in its row, so the threshold cannot exceed what a row holds.
    if (this.spilloverThresholdBytes > PROFILES.STORAGE_LOCAL.maxBytes) {
      throw new RangeError(`PremierCellRuntime: spilloverThresholdBytes must be at most ${PROFILES.STORAGE_LOCAL.maxBytes}, got ${spilloverThresholdBytes}`);
    }
    if (!Number.isSafeInteger(maxSpilloverBytes) || maxSpilloverBytes < 4) throw new RangeError(`PremierCellRuntime: maxSpilloverBytes must be a safe integer of at least 4, got ${maxSpilloverBytes}`);
    this.maxSpilloverBytes = maxSpilloverBytes;
    this.jurisdiction = normalizeJurisdiction(jurisdiction);
    this.spilloverEncryption = spilloverEncryption;
    if (spilloverEncryption && normalizeJurisdiction(spilloverEncryption.jurisdiction) !== this.jurisdiction) {
      throw coded(
        "PREMIER_E_JURISDICTION_MISMATCH",
        `spilloverEncryption jurisdiction "${normalizeJurisdiction(spilloverEncryption.jurisdiction)}" does not match cell jurisdiction "${this.jurisdiction}"`,
      );
    }
    this.compressCheckpoints = compressCheckpoints ?? Boolean(spilloverEncryption);
    this.pitrSafeMode = pitrSafeMode;
    this.doId = doId ?? `default:${++defaultDoCounter}`;
    // Auto-assigned isolate IDs are transient. Use only identities supplied by the host.
    this.#providerNamespace = this.jurisdiction === "global" && tenantId == null && doId == null
      ? '["global",null,null]'
      : JSON.stringify([this.jurisdiction, tenantId ?? null, doId ?? null]);
    this.memoryLeaseTable = memoryLeaseTable;
    this.instanceEpoch = Symbol();
    // Clear any stale leases left behind by a prior crashed/evicted instance of this same DO.
    this.memoryLeaseTable.evictStaleEpoch(this.doId, this.instanceEpoch);
    this.maxExecutionSteps = checkLimit("maxExecutionSteps", maxExecutionSteps, 1, true);
    this.maxConsecutiveSameLabel = checkLimit("maxConsecutiveSameLabel", maxConsecutiveSameLabel, 1, true);
    this.maxSpilledBytesPerExecution = checkLimit("maxSpilledBytesPerExecution", maxSpilledBytesPerExecution, 1, true);
    this.maxExecutionDurationMs = checkLimit("maxExecutionDurationMs", maxExecutionDurationMs, 1, true);
    this.alarmSpinLimit = checkLimit("alarmSpinLimit", alarmSpinLimit);
    this.#outboxDispatcher = outboxDispatcher;
    this.#replayKeyRing = replayKeyRing;
    this.#replayRecorder = replayRecorder;
    this.#capabilityInterceptor = capabilityInterceptor;
    this.#channelHub = channelHub;
    this.#tenantKeyRegistry = tenantKeyRegistry;
    if (!Number.isInteger(registryTimeoutMs) || registryTimeoutMs <= 0 || registryTimeoutMs > 0x7fffffff) {
      throw new RangeError("registryTimeoutMs must be a positive 32-bit integer");
    }
    this.#registryTimeoutMs = registryTimeoutMs;
    this.#metering = metering;
    this.#coldBootVerified = !tenantKeyRegistry;
    this.maxContinuationsPerMinute = checkLimit("maxContinuationsPerMinute", maxContinuationsPerMinute);
    this.maxConsecutiveZeroStepContinuations = checkLimit("maxConsecutiveZeroStepContinuations", maxConsecutiveZeroStepContinuations);
    this.maxGenBudgetNanos = maxGenBudgetNanos;
    this.#lastFlowSweepMs = this.clock.now();
    this.tenantId = tenantId ?? this.doId;
    this.#metering?.assertBinding(this.storage, this.tenantId, this.doId, this.jurisdiction);
    if (drizzleDb) {
      const wrappedWrite = createPremierDrizzleAdapter(drizzleDb);
      this.#drizzleRead = drizzleReadDb ? createPremierDrizzleAdapter(drizzleReadDb).read : wrappedWrite.read;
      this.#drizzleWrite = wrappedWrite.write;
    }
    this.#workflowSearch = workflowSearch;
    if (repositories?.length) {
      for (let ri = 0; ri < repositories.length; ri++) this.repositories.register(repositories[ri]);
      this.repositories.setStrict(true);
    }
    ensureRuntimeSchema(this.storage);
    // ADR-0013 §2.2: Write-once `_premier_meta('tenant_id')` DO binding prevents cross-tenant DO reuse (even if tenantId is omitted).
    if (enforceWriteOnceTenantBinding) {
      const bound = this.storage.get(SELECT_META, ["tenant_id"]);
      if (!bound) {
        if (tenantId !== undefined) {
          this.storage.run(`INSERT INTO _premier_meta (key, value) VALUES ('tenant_id', ?)`, [this.tenantId]);
        }
      } else if (tenantId === undefined || String(bound.value) !== this.tenantId) {
        throw Object.assign(
          coded(
            "PREMIER_E_TENANT_MISMATCH",
            `Cell is permanently bound to tenant "${String(bound.value)}", refusing activation for "${tenantId ?? "<unspecified>"}"`,
          ),
          { httpStatus: 403 },
        );
      }
    }
    // Always enforce app schema downgrade refusal (PREMIER_E513) even when `migrations` is omitted or empty!
    const appMigList = migrations ?? [];
    if (appMigList.length > 0) {
      const res = ensureAppSchema(this.storage, appMigList, this.clock.now());
      this.appSchemaReady = true;
      this.lastAppSchemaTier = res.tier;
      this.repositories.setStrict(true);
    } else {
      const existingAppWm = this.storage.kv.get(APP_SCHEMA_WATERMARK_KEY) as AppSchemaWatermark | undefined;
      if (existingAppWm && typeof existingAppWm.app === "number" && existingAppWm.app > 0) {
        throw coded("PREMIER_E513", `DO app schema is at version ${existingAppWm.app}, but this host build declared 0 migrations`);
      }
      this.appSchemaReady = true;
      this.lastAppSchemaTier = 0;
    }
    if (upgradeLenses) {
      for (const lens of upgradeLenses) this.registerUpgradeLens(lens);
    }
  }

  // Failed attempts discard the snapshot but must still validate closure captures.
  #verifyStepState(label: string, secrets: Set<string>, shadow: StepShadow, includeSnapshot: boolean): void {
    const { detached, beforeBytes } = shadow;
    let snap: Uint8Array | undefined;
    let orig: Uint8Array | undefined;
    try {
      if (includeSnapshot) snap = this.#enc(shadow.snap);
      if (!detached) orig = this.#enc(shadow.orig);
    } catch (err) {
      if (secrets.size && isCodecError(err) && err.code === "SECRET_FORBIDDEN") {
        throw secretExposed(`ctx.step("${label}")`);
      }
      throw stepMutation(label);
    }
    if (secrets.size && ((snap && holdsSecret(snap, secrets)) || (orig && holdsSecret(orig, secrets)))) {
      throw secretExposed(`ctx.step("${label}")`);
    }
    if ((snap && compareCaptures(beforeBytes, snap)) || (orig && compareCaptures(beforeBytes, orig))) {
      throw stepMutation(label);
    }
  }

  // A restarted cell can service a single event without constructing all three engines.
  get schedules(): ScheduleEngine {
    return this.#schedules ??= new ScheduleEngine({
      storage: this.storage,
      clock: this.clock,
      isExecutionRunning: (id) => {
        const run = this.storage.get(`SELECT status FROM _premier_executions WHERE execution_id = ?`, [id]);
        return !!run && !TERMINAL.has(String(run.status));
      },
      startScheduledWorkflowInTx: (targetName, input, executionId) => {
        const wf = this.workflows.get(targetName);
        if (!wf) {
          return { ok: false, code: "PREMIER_E_WORKFLOW_NOT_FOUND", message: `Scheduled target workflow "${targetName}" is not registered on this cell` };
        }
        try {
          this.startExecution(executionId, wf, input);
          return { ok: true };
        } catch (err) {
          const code = typeof codeOf(err) === "string" ? String(codeOf(err)) : "PREMIER_E_SCHEDULE_START_FAILED";
          return { ok: false, code, message: err instanceof Error ? err.message : String(err) };
        }
      },
      driveScheduledWorkflow: async (executionId) => {
        await this.driveTurn(executionId);
      },
      cancelScheduledWorkflow: (id) => {
        try {
          this.requestCancel(id);
        } catch {
          // ignore if already terminal/missing
        }
      },
      onScheduleError: (scheduleId, targetName, code, message) => {
        this.#emit("dead_letter", scheduleId, {
          reason: "schedule_target_error",
          code,
          label: targetName,
          error: { name: "ScheduleError", message, code },
        });
      },
      syncAlarm: () => this.syncAlarm(),
      getScheduledAlarmMs: () => this.#lastAlarmAtMs,
      assertOperational: () => this.assertOperational(),
    });
  }

  get limiters(): LimiterEngine {
    return this.#limiters ??= new LimiterEngine({
      storage: this.storage,
      clock: this.clock,
      deliverLimiterEvent: (executionId, eventName, payload) => {
        // Commit the notification and lease together. The limiter syncs the alarm after commit.
        try {
          this.#deliverEventInTx(executionId, eventName, encodeSafe(payload));
        } catch (err) {
          // A pruned target has no wait to wake. Preserve all other failures for retry.
          if (codeOf(err) !== "PREMIER_E_EXECUTION_NOT_FOUND") throw err;
        }
      },
      syncAlarm: () => this.syncAlarm(),
      assertOperational: () => this.assertOperational(),
    });
  }

  get outbox(): OutboxInboxEngine {
    return this.#outbox ??= new OutboxInboxEngine({
      storage: this.storage,
      clock: this.clock,
      ...(this.#tenantKeyRegistry && { dispatchEpoch: () => this.isOperational() ? this.bootEpoch : null }),
      // P1-10 + N1: enforce secret-leakage guard AND standard inline STORAGE_LOCAL cap (never spillover cap) so every enqueued outbox row decodes cleanly.
      encodePayload: (execId, payload, label) => {
        const blob = encodeSafe(payload);
        this.#checkSecrets(execId, blob, label);
        return blob;
      },
      syncAlarm: () => this.syncAlarm(),
      assertOperational: () => this.assertOperational(),
      onOutboxDeadLetter: (item, errMsg) => {
        this.#emit("dead_letter", item.executionId, {
          reason: "outbox_dead_letter",
          code: "PREMIER_E_OUTBOX_DLQ",
          label: `${item.targetKind}:${item.targetRef}`,
          error: { name: "OutboxError", message: errMsg, code: "PREMIER_E_OUTBOX_DLQ" },
        });
      },
    });
  }

  /** Attach (or replace) the Hibernatable WebSocket channel hub used for `premier.compacted` fan-out (ADR-0020 §2.4). */
  attachChannelHub(hub: PremierChannelHub): void {
    this.#channelHub = hub;
  }

  /** Max single-blob raw byte size that can be both written and leased back under the DO/isolate memory cap (ADR-0007/0015). */
  #effectiveMaxSpillBytes(): number {
    const leaseRawCap = Math.max(4, Math.floor(Math.min(this.memoryLeaseTable.maxPerDoBytes, this.memoryLeaseTable.maxIsolateBytes) / 2));
    return Math.min(this.maxSpilloverBytes, leaseRawCap);
  }

  /** Encodes a checkpoint that `#spill` will store: capped so any written checkpoint can be leased and hydrated back. */
  #enc(v: unknown): Uint8Array {
    return encodeSafe(v, this.blobStore ? this.#effectiveMaxSpillBytes() : undefined);
  }

  /** Rejects blobs carrying any secret resolved during this execution's active turn. */
  #checkSecrets(executionId: string, blob: Uint8Array, what: string): void {
    const turnSecrets = this.#driver?.turnSecrets?.get(executionId);
    if (turnSecrets && turnSecrets.size > 0 && holdsSecret(blob, turnSecrets)) throw secretExposed(what);
  }

  /** Returns (creating if needed) the per-execution replay recorder when replay recording is enabled. */
  #execRecorderFor(executionId: string): ReplayRecorder | undefined {
    if (!this.#replayRecorder) return undefined;
    let rec = this.#execReplayRecorders.get(executionId);
    if (!rec) {
      rec = new ReplayRecorder();
      this.#execReplayRecorders.set(executionId, rec);
    }
    return rec;
  }

  // Keep the await in the caller so recording does not add a promise turn.
  #recordCall(id: string, step: number, kind: "step" | "llm", label: string, args: unknown, secrets: Set<string>) {
    const execution = this.#execRecorderFor(id)!;
    const cell = this.#replayRecorder!;
    const seq = execution.recordCapCall(step, kind, label, args, undefined, secrets);
    const cellSeq = cell.recordCapCall(step, kind, label, args, undefined, secrets);
    return (ok: boolean, value: unknown) => {
      let outcome: Parameters<ReplayRecorder["recordCapResult"]>[4];
      if (ok) outcome = { ok, result: value };
      else {
        const error = value instanceof Error ? value : new Error(String(value));
        outcome = { ok, error: { name: error.name, message: error.message, code: (error as { code?: string }).code } };
      }
      execution.recordCapResult(step, seq, kind, label, outcome, secrets);
      cell.recordCapResult(step, cellSeq, kind, label, outcome, secrets);
    };
  }

  /** Record a non-capability replay metadata event (`llm_meta`, `step_commit`, etc.) onto both per-execution & fork recorders. */
  #recordReplayMeta(executionId: string, record: ReplayRecord): void {
    const execRec = this.#execRecorderFor(executionId);
    if (execRec) execRec.record(record);
    if (this.#replayRecorder) this.#replayRecorder.record(record);
    if (this.#capabilityInterceptor instanceof ReplayInterceptor) {
      this.#capabilityInterceptor.forkRecorder.record(record);
    }
  }

  /** Returns all secret values currently known for this execution (active turn + runtime-registered). */
  #knownSecrets(executionId: string): Set<string> {
    const combined = new Set<string>();
    const turnSecrets = this.#driver?.turnSecrets?.get(executionId);
    if (turnSecrets) {
      for (const s of turnSecrets) combined.add(s);
    }
    const reg = this.#getRegisteredSecretSet();
    for (const s of reg) combined.add(s);
    return combined;
  }

  /** True if `blob` contains any secret resolved in the active turn or registered on this runtime. */
  #holdsKnownSecret(executionId: string, blob: Uint8Array): boolean {
    const turnSecrets = this.#driver?.turnSecrets?.get(executionId);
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

  #makeBlobDedupHooks(executionId: string): SpilloverDedupHooks {
    const asU8 = (v: unknown): Uint8Array =>
      v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer);
    const pinForTurn = (r2Key: string): void => {
      this.#pinBlob(r2Key);
      let list = this.#turnPinnedBlobs.get(executionId);
      if (!list) this.#turnPinnedBlobs.set(executionId, (list = []));
      list.push(r2Key);
    };
    const claimExistingInTx = (
      contentHmac: Uint8Array,
      contentSha256: Uint8Array,
      kid: number,
      expectedKeyPrefix: string,
    ): ClaimedBlobMeta | null => {
      const row = this.storage.get(
        `SELECT blob_id, r2_key, content_sha256, compressed_bytes, iv_blob FROM _premier_blob_refs WHERE content_hmac = ? AND kid = ? AND state = 'ACTIVE' LIMIT 1`,
        [contentHmac, kid],
      );
      if (!row) return null;
      const r2Key = String(row.r2_key);
      if (!r2Key.startsWith(expectedKeyPrefix)) return null;
      if (!constantTimeEqual(asU8(row.content_sha256), contentSha256)) return null;
      const blobId = String(row.blob_id);
      const updated = this.storage.run(
        `UPDATE _premier_blob_refs SET workflow_ref_count = workflow_ref_count + 1 WHERE blob_id = ? AND state = 'ACTIVE'`,
        [blobId],
      ) as { changes?: number } | undefined;
      const changes = updated?.changes ?? Number(this.storage.get(`SELECT changes() AS c`)?.c ?? 0);
      if (changes !== 1) return null;
      const iv = asU8(row.iv_blob);
      if (iv.byteLength !== 12) return null;
      pinForTurn(r2Key);
      return { blobId, r2Key, compressedBytes: Number(row.compressed_bytes ?? 0), iv, deduplicated: true };
    };
    return {
      claimActiveByHmac: (contentHmac, contentSha256, kid, expectedKeyPrefix) => {
        let hit: ClaimedBlobMeta | null = null;
        this.storage.transactionSync(() => {
          hit = claimExistingInTx(contentHmac, contentSha256, kid, expectedKeyPrefix);
        });
        return hit;
      },
      recordPending: (entry) => {
        const leaseUntil = this.clock.now() + 300_000;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT INTO _premier_blob_refs ( blob_id, r2_key, content_hmac, content_sha256, iv_blob, byte_length, compressed_bytes, workflow_ref_count, state, kid, gc_after ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'PENDING', ?, ?)`,
            [entry.blobId, entry.r2Key, entry.contentHmac, entry.contentSha256, entry.iv, entry.byteLength, entry.compressedBytes, entry.kid, leaseUntil],
          );
        });
      },
      promoteActive: (entry) => {
        let result: ClaimedBlobMeta | null = null;
        this.storage.transactionSync(() => {
          // Verify our PENDING row was not expired while upload was in flight.
          const selfRow = this.storage.get(`SELECT state FROM _premier_blob_refs WHERE blob_id = ?`, [entry.blobId]);
          if (selfRow?.state !== "PENDING") {
            throw coded("PREMIER_E_SPILLOVER_LEASE_EXPIRED", `PENDING spillover lease expired for blob "${entry.blobId}" before promotion`);
          }
          // Concurrent identical spill race: if another writer already promoted an ACTIVE blob for (content_hmac, kid),
          // adopt the winner atomically and mark our duplicate upload DELETING so P2 reaps it cleanly.
          const winner = claimExistingInTx(entry.contentHmac, entry.contentSha256, entry.kid, entry.expectedKeyPrefix);
          if (winner) {
            this.storage.run(
              `UPDATE _premier_blob_refs SET state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'PENDING'`,
              [this.clock.now(), entry.blobId],
            );
            result = winner;
            return;
          }
          const promoted = this.storage.run(
            `UPDATE _premier_blob_refs SET state = 'ACTIVE', workflow_ref_count = workflow_ref_count + 1, byte_length = ?, gc_after = NULL WHERE blob_id = ? AND state = 'PENDING'`,
            [entry.byteLength, entry.blobId],
          ) as { changes?: number } | undefined;
          const changes = promoted?.changes ?? Number(this.storage.get(`SELECT changes() AS c`)?.c ?? 0);
          if (changes !== 1) {
            throw coded("PREMIER_E_SPILLOVER_LEASE_EXPIRED", `PENDING spillover lease lost for blob "${entry.blobId}"`);
          }
          pinForTurn(entry.r2Key);
          result = {
            blobId: entry.blobId,
            r2Key: entry.r2Key,
            compressedBytes: entry.compressedBytes,
            iv: entry.iv,
            deduplicated: false,
          };
        });
        return result!;
      },
    };
  }

  #unpinTurnBlobs(executionId: string): void {
    const list = this.#turnPinnedBlobs.get(executionId);
    if (!list) return;
    this.#turnPinnedBlobs.delete(executionId);
    for (const k of list) this.#unpinBlob(k);
  }

  /** `blob` as the row stores it: inline (compressed if `compressCheckpoints`), or a Tag 40966 pointer to it in the blob store. */
  async #spill(
    executionId: string,
    blob: Uint8Array,
    bypassSpillBreaker = false,
    opts: { freshGenerationBudget?: boolean; onStoredBytes?: (n: number) => void } = {},
  ): Promise<Uint8Array> {
    if (!this.blobStore) {
      if (!this.compressCheckpoints) return blob;
      return spillIfNeeded(blob, { put: async () => {}, get: async () => null, delete: async () => {} }, {
        executionId,
        thresholdBytes: Number.MAX_SAFE_INTEGER,
        rawThresholdBytes: Number.MAX_SAFE_INTEGER,
        compress: true,
        nowMs: this.clock.now(),
      });
    }
    let spilledInfo: { key: string; blobId?: string; rawBytes: number; storedBytes: number; deduplicated: boolean } | undefined;
    const out = await spillIfNeeded(blob, this.blobStore, {
      executionId,
      thresholdBytes: this.spilloverThresholdBytes,
      rawThresholdBytes: this.compressCheckpoints ? DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES : Number.MAX_SAFE_INTEGER,
      compress: this.compressCheckpoints,
      encryption: this.spilloverEncryption,
      dedup: this.spilloverEncryption ? this.#makeBlobDedupHooks(executionId) : undefined,
      nowMs: this.clock.now(),
      // Checked BEFORE any PENDING insert or R2 PUT so tripping the breaker never leaks an ACTIVE blob!
      onBeforeUpload: bypassSpillBreaker
        ? undefined
        : (storedBytes) => {
            if (!Number.isFinite(this.maxSpilledBytesPerExecution)) return;
            const base = opts.freshGenerationBudget
              ? 0
              : Number(this.storage.get(`SELECT spilled_bytes FROM _premier_executions WHERE execution_id = ?`, [executionId])?.spilled_bytes ?? 0);
            const nextTotal = base + storedBytes;
            if (nextTotal > this.maxSpilledBytesPerExecution) {
              throw coded(
                "PREMIER_E_CIRCUIT_BREAKER_SPILL",
                `execution "${executionId}" exceeded maxSpilledBytesPerExecution (${nextTotal} > ${this.maxSpilledBytesPerExecution})`,
              );
            }
          },
      onBeforePut: (key) => {
        if (!this.spilloverEncryption) {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_blobs (blob_key, execution_id, created_at_ms) VALUES (?, ?, ?)`,
            [key, executionId, this.clock.now()],
          );
        }
      },
      onSpilled: (info) => {
        spilledInfo = info;
      },
    });
    const expectedPrefix = this.spilloverEncryption ? undefined : `${executionId}/`;
    const key = out === blob ? null : extractSpilloverKey(out, expectedPrefix);
    if (key) {
      if (spilledInfo && !spilledInfo.deduplicated && spilledInfo.storedBytes > 0) {
        opts.onStoredBytes?.(spilledInfo.storedBytes);
        const addSpill = !bypassSpillBreaker && !opts.freshGenerationBudget && Number.isFinite(this.maxSpilledBytesPerExecution) ? spilledInfo.storedBytes : 0;
        this.storage.run(
          `UPDATE _premier_executions SET spilled_bytes = spilled_bytes + ?, bill_bytes_delta = bill_bytes_delta + ? WHERE execution_id = ?`,
          [addSpill, spilledInfo.storedBytes, executionId],
        );
      }
      let set = this.#spilled.get(executionId);
      if (!set) this.#spilled.set(executionId, (set = new Set()));
      set.add(key);
    }
    return out;
  }

  #store(
    executionId: string,
    v: unknown,
    what = "checkpoint",
    bypassSpillBreaker = false,
    opts?: { freshGenerationBudget?: boolean; onStoredBytes?: (n: number) => void },
  ): Promise<Uint8Array> {
    return this.#spill(executionId, this.#encFor(executionId, v, what), bypassSpillBreaker, opts);
  }

  async #encodePendingComp(executionId: string, comp: PendingComp | null | undefined, bypassSpillBreaker = false): Promise<string | null> {
    if (!comp) return null;
    const stored = await this.#store(executionId, comp, "pending completion", bypassSpillBreaker);
    return `cde:${base64Of(stored)}`;
  }

  async #decodePendingComp(executionId: string, raw: unknown): Promise<PendingComp | null> {
    if (typeof raw !== "string" || raw === "CANCEL") return null;
    if (raw.startsWith("cde:")) return (await this.#load(executionId, fromBase64(raw.slice(4)))) as PendingComp;
    if (raw.startsWith("{")) return JSON.parse(raw) as PendingComp;
    return null;
  }

  /**
   * Acquire an isolate/DO memory lease for `decompressedBytes * 2` decoded JS heap.
   * Throws non-transient `PREMIER_E_MEMORY_LIMIT_EXCEEDED` if this execution's own stacked leases exceed the hard DO/isolate cap,
   * or transient `PREMIER_E_MEMORY_BUDGET_EXCEEDED` if currently contended by other executions or co-located DOs.
   */
  #acquireMemoryLease(executionId: string, decompressedBytes: number): () => void {
    const need = Math.max(0, Math.ceil(decompressedBytes * 2));
    const selfHeld = this.#execLeaseBytes.get(executionId) ?? 0;
    if (selfHeld + need > this.memoryLeaseTable.maxPerDoBytes || selfHeld + need > this.memoryLeaseTable.maxIsolateBytes) {
      throw coded(
        "PREMIER_E_MEMORY_LIMIT_EXCEEDED",
        `execution "${executionId}" needs ~${selfHeld + need} B (DO limit ${this.memoryLeaseTable.maxPerDoBytes} B, isolate limit ${this.memoryLeaseTable.maxIsolateBytes} B)`,
      );
    }
    const rawRelease = this.memoryLeaseTable.acquireLease(this.doId, this.instanceEpoch, need, this.clock.now());
    if (!rawRelease) {
      throw coded(
        "PREMIER_E_MEMORY_BUDGET_EXCEEDED",
        `isolate/DO memory lease exhausted (${this.memoryLeaseTable.doBytes(this.doId)}/${this.memoryLeaseTable.maxPerDoBytes} DO B, ${this.memoryLeaseTable.totalBytes()}/${this.memoryLeaseTable.maxIsolateBytes} isolate B)`,
      );
    }
    this.#execLeaseBytes.set(executionId, selfHeld + need);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      rawRelease();
      const cur = (this.#execLeaseBytes.get(executionId) ?? need) - need;
      if (cur <= 0) this.#execLeaseBytes.delete(executionId);
      else this.#execLeaseBytes.set(executionId, cur);
    };
  }

  async #load(executionId: string, blob: ArrayLike<number>): Promise<unknown> {
    const frame = currentReads(this.instanceEpoch);
    const hydration = this.#hydrate(executionId, blob);
    const pending = frame && !frame.closed && frame.executionId === executionId ? frame.pending : undefined;
    pending?.add(hydration);
    let retained = false;
    let release: (() => void) | undefined;
    try {
      const checkpoint = await hydration;
      release = checkpoint.release;
      const raw = checkpoint.raw;
      const value = this.#dec(raw);
      if (frame && !frame.closed && frame.executionId === executionId) {
        rtIdxPush(frame.releases, release);
        retained = true;
      }
      return value;
    } finally {
      pending?.delete(hydration);
      if (!retained) release?.();
    }
  }

  /** A row's pointer may only name a blob of its own execution (or own cell/jurisdiction when encrypted). */
  async #hydrate(executionId: string, blob: ArrayLike<number>): Promise<{ raw: Uint8Array; release: () => void }> {
    const expectedPrefix = this.spilloverEncryption ? undefined : `${executionId}/`;
    let reserved = 0;
    const leases: Array<() => void> = [];
    const reserve = (size: number) => {
      if (size <= reserved) return;
      rtIdxPush(leases, this.#acquireMemoryLease(executionId, size - reserved));
      reserved = size;
    };
    const release = () => {
      for (let i = 0; i < leases.length; i++) leases[i]();
      leases.length = 0;
    };
    try {
      const raw = await hydrateIfSpilled(blob, this.blobStore, this.maxSpilloverBytes, expectedPrefix, this.spilloverEncryption, reserve);
      return { raw, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  // The same pointers drive per-execution cleanup and cell-wide dedup counts.
  // Split the queries to stay under workerd's five-term compound SELECT limit.
  *#spillKeys(executionId?: string): Generator<string> {
    if (!this.blobStore) return;
    const scoped = executionId !== undefined;
    const prefix = scoped && !this.spilloverEncryption ? `${executionId}/` : undefined;
    const where = scoped ? "execution_id = ? AND " : "";
    const pointer = (table: string, column: string) =>
      `SELECT ${column} AS b FROM _premier_${table} WHERE ${where}hex(substr(${column}, 1, 4)) IN ('50430102', '50430106')`;
    for (const group of [
      [pointer("fibers", "slots_cde"), pointer("steps", "result_cde"), pointer("steps", "error_cde"), pointer("executions", "result_cde")],
      [pointer("compensations", "args_cde"), pointer("compensations", "captures_cde"), pointer("events", "payload_cde")],
    ]) {
      for (const row of this.storage.all(group.join(" UNION ALL "), scoped ? group.map(() => executionId) : [])) {
        const key = extractSpilloverKey(row.b as ArrayLike<number>, prefix);
        if (key) yield key;
      }
    }
    const pending = this.storage.all(
      `SELECT pending_comp FROM _premier_fibers WHERE ${where}(pending_comp LIKE 'cde:UEMBA%' OR pending_comp LIKE 'cde:UEMBB%')`,
      scoped ? [executionId] : [],
    );
    for (const row of pending) {
      try {
        const key = extractSpilloverKey(fromBase64(String(row.pending_comp).slice(4)), prefix);
        if (key) yield key;
      } catch {
        // Ignore malformed pending_comp.
      }
    }
  }

  #spillRefs(executionId: string): Set<string> {
    return new Set(this.#spillKeys(executionId));
  }

  #allCellSpillRefs(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const key of this.#spillKeys()) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  }

  /** Reconcile `_premier_blob_refs` workflow_ref_count for keys that may have been released; strictly monotonic ACTIVE -> DELETING. */
  #releaseEncryptedBlobRefs(keys: Iterable<string>): void {
    const list = [...new Set(keys)];
    if (!list.length) return;
    const cellCounts = this.#allCellSpillRefs();
    const now = this.clock.now();
    const gcFloorMs = this.pitrSafeMode ? 31 * 86_400_000 : 60_000;
    this.storage.transactionSync(() => {
      for (const r2Key of list) {
        if ((this.#pinnedBlobs.get(r2Key) ?? 0) > 0) continue;
        const row = this.storage.get(
          `SELECT blob_id, state FROM _premier_blob_refs WHERE r2_key = ? AND state = 'ACTIVE' LIMIT 1`,
          [r2Key],
        );
        if (!row) continue;
        const liveRefs = cellCounts.get(r2Key) ?? 0;
        if (liveRefs === 0) {
          // Strictly monotonic terminal transition: DELETING can NEVER transition back to ACTIVE (ADR-0007 v5).
          this.storage.run(
            `UPDATE _premier_blob_refs SET workflow_ref_count = 0, state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'ACTIVE'`,
            [now + gcFloorMs, String(row.blob_id)],
          );
        } else {
          this.storage.run(
            `UPDATE _premier_blob_refs SET workflow_ref_count = ? WHERE blob_id = ? AND state = 'ACTIVE'`,
            [liveRefs, String(row.blob_id)],
          );
        }
      }
    });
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
    const toReleaseEncrypted: string[] = [];
    for (const k of new Set([...candidates, ...(written ?? []), ...ledgerKeys])) {
      // A detached ctx.race loser may still be running with this key before committing its compensation row.
      if ((this.#pinnedBlobs.get(k) ?? 0) > 0) continue;
      written?.delete(k);
      if (!live.has(k)) {
        if (this.spilloverEncryption) toReleaseEncrypted.push(k);
        else this.#deleteBlob(k);
      }
    }
    if (toReleaseEncrypted.length) this.#releaseEncryptedBlobRefs(toReleaseEncrypted);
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
      const store = this.blobStore;
      const p: Promise<void> = (this.storage.flush ? this.#flushWrites().then(() => store.delete(key)) : store.delete(key))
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
            if (!this.#lost) console.error(`Premier: spilled checkpoint "${key}" could not be deleted`, err);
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

  /** Reaps orphaned blobs in `_premier_blobs` and due `PENDING`/`DELETING` rows in `_premier_blob_refs` (ADR-0007 P2 GC). */
  async #reapOrphanBlobs(limit = 64): Promise<void> {
    if (!this.blobStore) return;
    const rows = this.storage.all(
      `SELECT blob_key, execution_id FROM _premier_blobs ORDER BY created_at_ms, blob_key LIMIT ?`,
      [limit],
    );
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

    // ADR-0007 §2.2 P2 Housekeeping: expire stale PENDING crash orphans, self-heal crashed ACTIVE orphans,
    // and physically delete due DELETING blobs.
    const now = this.clock.now();
    const expiredPending = this.storage.all(
      `SELECT blob_id FROM _premier_blob_refs WHERE state = 'PENDING' AND gc_after IS NOT NULL AND gc_after <= ? LIMIT ?`,
      [now, limit],
    );
    if (expiredPending.length) {
      this.storage.transactionSync(() => {
        for (const r of expiredPending) {
          this.storage.run(`UPDATE _premier_blob_refs SET state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'PENDING'`, [now, String(r.blob_id)]);
        }
      });
    }
    // Self-heal crash between promoteActive and referencing row commit: when no turns are active, any unpinned ACTIVE
    // blob with zero committed references transitions monotonically to DELETING.
    if (this.spilloverEncryption && !this.#turnQueues.size) {
      const activeRows = this.storage.all(`SELECT blob_id, r2_key FROM _premier_blob_refs WHERE state = 'ACTIVE' LIMIT ?`, [limit]);
      if (activeRows.length) {
        const cellCounts = this.#allCellSpillRefs();
        const gcFloorMs = this.pitrSafeMode ? 31 * 86_400_000 : 60_000;
        this.storage.transactionSync(() => {
          for (const r of activeRows) {
            const r2Key = String(r.r2_key);
            if ((this.#pinnedBlobs.get(r2Key) ?? 0) > 0) continue;
            if ((cellCounts.get(r2Key) ?? 0) === 0) {
              this.storage.run(
                `UPDATE _premier_blob_refs SET workflow_ref_count = 0, state = 'DELETING', gc_after = ? WHERE blob_id = ? AND state = 'ACTIVE'`,
                [now + gcFloorMs, String(r.blob_id)],
              );
            }
          }
        });
      }
    }
    const dueDeleting = this.storage.all(
      `SELECT blob_id, r2_key FROM _premier_blob_refs WHERE state = 'DELETING' AND gc_after IS NOT NULL AND gc_after <= ? ORDER BY gc_after ASC LIMIT ?`,
      [now, limit],
    );
    for (const r of dueDeleting) {
      const blobId = String(r.blob_id);
      const r2Key = String(r.r2_key);
      if ((this.#pinnedBlobs.get(r2Key) ?? 0) > 0) continue;
      if (this.storage.flush) await this.#flushWrites();
      try {
        await this.blobStore.delete(r2Key);
        this.storage.run(`DELETE FROM _premier_blob_refs WHERE blob_id = ? AND state = 'DELETING'`, [blobId]);
      } catch (err) {
        console.error(`Premier: failed to delete expired _premier_blob_refs "${r2Key}"`, err);
      }
    }
    await this.flushPendingDeletions();
  }

  /** Resolves once every blob deletion started so far (garbage collection, pruning) has finished. */
  async flushPendingDeletions(): Promise<void> {
    if (!this.#driver) return;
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

  /** Snapshot retained builds in registration order for a new host, with each active build last. */
  registeredVersions(): CompiledWorkflow[] {
    const retained = Array.from(this.#byReplayHash.values()).filter(wf => this.workflows.get(wf.name) !== wf);
    return retained.concat(Array.from(this.workflows.values()));
  }

  /**
   * Register a pure synchronous forward frame upgrade lens (`premier.upgrade`, ADR-0008 §2.2).
   * Validates 1:1 injective `labelMap`, rejects self-loops, duplicates, and cycles in the upgrade graph.
   */
  registerUpgradeLens(lens: UpgradeLensDefinition<any, any>, workflowName?: string): void {
    if (!lens || lens.$kind !== "premier.upgrade" || typeof lens.lens !== "function") {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", "Expected a `premier.upgrade(...)` definition");
    }
    const wf = workflowName ?? lens.config?.workflow ?? "*";
    const from = lens.config?.from;
    const to = lens.config?.to;
    if (typeof from !== "string" || from.length === 0 || typeof to !== "string" || to.length === 0) {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", "Upgrade lens requires non-empty `from` and `to` replay hashes");
    }
    if (from === to) {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Upgrade lens cannot map a version to itself (${from})`);
    }
    if (lens.config.labelMap) {
      const seenTargets = new Set<string>();
      for (const [oldLbl, newLbl] of Object.entries(lens.config.labelMap)) {
        if (typeof newLbl !== "string" || newLbl.length === 0) {
          throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Upgrade lens labelMap target for "${oldLbl}" must be a non-empty string`);
        }
        if (seenTargets.has(newLbl)) {
          throw coded(
            "PREMIER_E_INVALID_UPGRADE_LENS",
            `Upgrade lens labelMap is not 1:1 injective: multiple old labels map to "${newLbl}"`,
          );
        }
        seenTargets.add(newLbl);
      }
    }
    // Cycle check: if `to` can already reach `from` for this workflow (or any workflow when registering a `*` wildcard),
    // adding `from -> to` would create a cycle.
    const wfsToCheck = new Set<string>([wf]);
    if (wf === "*") {
      for (const k of this.#upgradeLenses.keys()) {
        const sep = k.indexOf("\0");
        if (sep > 0) wfsToCheck.add(k.slice(0, sep));
      }
    }
    for (const candidateWf of wfsToCheck) {
      if (this.#findUpgradeLensChain(candidateWf, to, from)) {
        throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Registering upgrade lens ${from} -> ${to} would create a cycle`);
      }
    }
    const key = `${wf}\0${from}`;
    const list = this.#upgradeLenses.get(key) ?? [];
    if (list.some((existing) => existing.config.to === to)) {
      throw coded("PREMIER_E_INVALID_UPGRADE_LENS", `Duplicate upgrade lens for "${wf}": ${from} -> ${to}`);
    }
    const normalized: UpgradeLensDefinition<any, any> =
      wf === lens.config.workflow ? lens : Object.freeze({ ...lens, config: Object.freeze({ ...lens.config, workflow: wf }) });
    list.push(normalized);
    this.#upgradeLenses.set(key, list);
    this.upgradeLenses.push(normalized);
  }

  /** Shortest transitive lens path `fromHash -> ... -> toHash` for `workflowName` (bounded depth 32). */
  #findUpgradeLensChain(workflowName: string, fromHash: string, toHash: string): UpgradeLensDefinition<any, any>[] | null {
    if (fromHash === toHash) return [];
    const maxDepth = 32;
    const queue: Array<{ hash: string; path: UpgradeLensDefinition<any, any>[] }> = [{ hash: fromHash, path: [] }];
    const visited = new Set<string>([fromHash]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.path.length >= maxDepth) continue;
      const specific = this.#upgradeLenses.get(`${workflowName}\0${cur.hash}`) ?? [];
      const wildcard = workflowName === "*" ? [] : (this.#upgradeLenses.get(`*\0${cur.hash}`) ?? []);
      for (const edge of [...specific, ...wildcard]) {
        const nextHash = edge.config.to;
        if (nextHash === toHash) return [...cur.path, edge];
        if (!visited.has(nextHash)) {
          visited.add(nextHash);
          queue.push({ hash: nextHash, path: [...cur.path, edge] });
        }
      }
    }
    return null;
  }

  /**
   * ADR-0008 §2.2: Transactional pure forward frame upgrade (`V1 -> V2 -> ... -> Vk`).
   * Hydrates spilled blobs, validates Saga compensation & control-flow safety, runs pure lenses
   * sequentially, remaps semantic label -> `META.labelToPc`/`targetLabelToPc`, re-encodes/spills,
   * and commits atomically inside one `transactionSync`. Fail-closed: any error leaves V1 untouched.
   */
  async #tryUpgradeFrame(
    executionId: string,
    exec: Record<string, unknown>,
    fib: Record<string, unknown>,
    wf: CompiledWorkflow,
    manualGuard?: () => void,
  ): Promise<"matched" | "upgraded" | "no_lens" | "failed"> {
    const loaded = replayHashOf(wf);
    const stored = exec.replay_plan_hash == null ? loaded : String(exec.replay_plan_hash);
    if (stored === loaded) return "matched";

    // Match upgrade lenses by EITHER raw `replayPlanHash` (`rplan:...`) OR canonical `types.lock` `fn1:...` contract hash!
    let chain = this.#findUpgradeLensChain(wf.name, stored, loaded);
    if (!chain || chain.length === 0) {
      const storedFn = await fnHashOf(stored);
      const loadedFn = wf.functionHash ?? (await fnHashOf(loaded));
      chain = this.#findUpgradeLensChain(wf.name, storedFn, loadedFn);
    }
    if (!chain || chain.length === 0) return "no_lens";

    try {
      // 1. Refuse unsafe mid-unwind or cancelling fiber states cleanly.
      const fibStatus = String(fib.status ?? "");
      if (fibStatus === "COMPENSATING" || fibStatus === "CANCELLING" || fib.unwind_cde != null || fib.pending_comp != null) {
        throw coded(
          "PREMIER_E_UPGRADE_FAILED",
          `execution "${executionId}" cannot be upgraded while in ${fibStatus || "unwinding"} state with active unwind/pending completion`,
        );
      }

      // 2. A frame lens transforms slots only. A handler with the same name can expect
      // a different receipt or capture. Failed undos may still be retried by an operator.
      const requireNoStoredUndo = () => {
        const active = this.storage.get(
          `SELECT 1 FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (generation = ? AND status IN ('PENDING', 'FAILED'))) LIMIT 1`,
          [executionId, Number(exec.active_generation ?? 1)],
        );
        if (active) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `execution "${executionId}" has stored compensations outside the frame. Retain the original build of "${wf.name}" to finish the execution.`,
          );
        }
      };
      requireNoStoredUndo();

      // 3. Resolve target checkpoint PC / wait_label / res_slot from target workflow metadata.
      const meta = (wf.meta ?? {}) as {
        checkpoints?: ReadonlyArray<{
          pc: number;
          resume_pc: number;
          kind: string;
          label: string;
          result_slot?: string | null;
        }>;
        labelToPc?: Readonly<Record<string, number>>;
        targetLabelToPc?: Readonly<Record<string, number>>;
      };
      const oldPc = Number(fib.pc ?? 0);
      const waitKind = fib.wait_kind != null ? String(fib.wait_kind) : null;
      let curLabel = fib.wait_label != null ? String(fib.wait_label) : null;
      // P0-A: compose `pcMap` strictly across EVERY edge in the lens chain (`V1 -> V2 -> ... -> Vk`).
      // If any edge omits a mapping for the current PC, `mappedPc` becomes `undefined` so a later edge
      // can NEVER mistakenly apply its `pcMap` to a previous build's PC number!
      let mappedPc: number | undefined = oldPc;

      for (const edge of chain) {
        if (curLabel !== null && edge.config.labelMap && Object.prototype.hasOwnProperty.call(edge.config.labelMap, curLabel)) {
          curLabel = edge.config.labelMap[curLabel];
        }
        if (mappedPc !== undefined) {
          if (edge.config.pcMap && Object.prototype.hasOwnProperty.call(edge.config.pcMap, mappedPc)) {
            mappedPc = edge.config.pcMap[mappedPc];
          } else {
            mappedPc = undefined;
          }
        }
      }

      let nextPc = oldPc;
      let nextResSlot: string | null = fib.res_slot != null ? String(fib.res_slot) : null;
      let nextWaitLabel: string | null = curLabel;

      const findUniqueCheckpoint = (label: string, expectedKind: string | null) => {
        const cps = meta.checkpoints ?? [];
        const targetResumePc = meta.targetLabelToPc?.[label];
        const targetSuspendPc = meta.labelToPc?.[label];
        if (targetResumePc === undefined || targetSuspendPc === undefined) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `checkpoint label "${label}" is missing or ambiguous in target build of "${wf.name}"`,
          );
        }
        const cp = cps.find((c) => c.label === label && c.pc === targetSuspendPc);
        if (!cp) {
          throw coded("PREMIER_E_UPGRADE_FAILED", `checkpoint metadata for "${label}" not found in "${wf.name}"`);
        }
        if (expectedKind && cp.kind !== expectedKind) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `checkpoint "${label}" changed kind from ${expectedKind} to ${cp.kind} in "${wf.name}"`,
          );
        }
        return cp;
      };

      if (waitKind === "Sleep" || waitKind === "WaitEvent") {
        if (!curLabel) {
          throw coded("PREMIER_E_UPGRADE_FAILED", `parked ${waitKind} execution "${executionId}" has no wait_label`);
        }
        const cp = findUniqueCheckpoint(curLabel, waitKind);
        nextPc = cp.resume_pc;
        nextResSlot = cp.result_slot ?? null;
        nextWaitLabel = curLabel;
      } else if (waitKind === "Join" || waitKind === "Retry") {
        if (!curLabel) {
          throw coded("PREMIER_E_UPGRADE_FAILED", `parked ${waitKind} execution "${executionId}" has no wait_label`);
        }
        const cp = findUniqueCheckpoint(curLabel, null);
        // A prepared effect already owns a provider key derived from the
        // resume PC. An upgrade must find that precise intent again.
        if (waitKind === "Retry" && fib.status === "READY" &&
            (cp.kind !== "Step" || curLabel !== fib.wait_label ||
             !this.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=? AND fiber_id='root' AND step_key=?",
               [executionId, deterministicStepKey(executionId, Number(exec.active_generation), "root", cp.resume_pc, Number(fib.loop_iter), curLabel)]))) {
          throw coded("PREMIER_E_UPGRADE_FAILED", "Cannot change a prepared step key");
        }
        const hasChildFibers = this.storage.get(
          `SELECT 1 AS x FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' LIMIT 1`,
          [executionId],
        );
        // P1-8: any active child fibers hold V1 slots/PCs that a root-only lens does not migrate; fail closed!
        if (hasChildFibers) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `cannot upgrade active ${waitKind} checkpoint "${curLabel}" while child fibers exist; drain child fibers on V1 first`,
          );
        }
        if (cp.pc !== oldPc) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `cannot relocate active ${waitKind} checkpoint "${curLabel}" from pc ${oldPc} to pc ${cp.pc} while step rows are keyed on pc ${oldPc}`,
          );
        }
        nextPc = cp.pc;
        nextWaitLabel = curLabel;
      } else {
        // READY fiber with no active wait_kind:
        // P0-1: NEVER assume a V1 PC number > 0 means the same thing in V2! Require explicit validated `pcMap` when oldPc > 0.
        const validPcs = new Set<number>([0]);
        for (const c of meta.checkpoints ?? []) {
          validPcs.add(c.pc);
          validPcs.add(c.resume_pc);
        }
        if (oldPc === 0 && mappedPc === undefined) {
          nextPc = 0;
        } else if (mappedPc !== undefined) {
          if (!Number.isSafeInteger(mappedPc) || !validPcs.has(mappedPc)) {
            throw coded(
              "PREMIER_E_UPGRADE_FAILED",
              `upgrade lens pcMap target ${mappedPc} is not a valid checkpoint PC in "${wf.name}"`,
            );
          }
          nextPc = mappedPc;
        } else {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `READY execution "${executionId}" at pc ${oldPc} has no wait_label and no explicit pcMap entry; refusing to guess V2 PC`,
          );
        }
      }

      // 4. Hydrate old frame slots (including >512 KiB / encrypted R2 spillover blobs, ADR-0008 §2.2).
      const loadedSlots = await this.#load(executionId, fib.slots_cde as ArrayLike<number>);
      if (loadedSlots && typeof loadedSlots === "object" && Object.hasOwn(loadedSlots, CALLERS)) {
        throw coded("PREMIER_E_UPGRADE_FAILED", "A root slot lens cannot migrate an active durable call stack");
      }
      if (loadedSlots === null || typeof loadedSlots !== "object" || Array.isArray(loadedSlots)) {
        throw coded("PREMIER_E_UPGRADE_FAILED", `stored frame slots for "${executionId}" are not an object`);
      }

      // 5. Run transitive pure lens chain `V1 -> V2 -> ... -> Vk`.
      let state: Record<string, unknown> = { ...(loadedSlots as Record<string, unknown>) };
      let stepLabel = fib.wait_label != null ? String(fib.wait_label) : null;
      for (const edge of chain) {
        if (stepLabel !== null && edge.config.labelMap && Object.prototype.hasOwnProperty.call(edge.config.labelMap, stepLabel)) {
          stepLabel = edge.config.labelMap[stepLabel];
        }
        const transformed = edge.lens(state, {
          label: stepLabel,
          pc: oldPc,
          from: edge.config.from,
          to: edge.config.to,
        });
        if (
          transformed !== null &&
          (typeof transformed === "object" || typeof transformed === "function") &&
          typeof (transformed as { then?: unknown }).then === "function"
        ) {
          throw coded(
            "PREMIER_E_UPGRADE_LENS_ASYNC",
            `upgrade lens ${edge.config.from} -> ${edge.config.to} returned a Promise; upgrade lenses must be pure and synchronous`,
          );
        }
        if (transformed === null || typeof transformed !== "object" || Array.isArray(transformed)) {
          throw coded(
            "PREMIER_E_UPGRADE_FAILED",
            `upgrade lens ${edge.config.from} -> ${edge.config.to} must return a plain slots object`,
          );
        }
        state = transformed as Record<string, unknown>;
      }

      // 6. Re-encode (enforcing secret guard + spilling to R2 if >threshold).
      const newSlotsBlob = await this.#store(executionId, state, "checkpoint");

      // 7. Atomic single-transaction commit with CAS on `replay_plan_hash`.
      let committed = false;
      this.storage.transactionSync(() => {
        manualGuard?.();
        const curExec = this.storage.get(`SELECT replay_plan_hash, status FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        if (!curExec || String(curExec.replay_plan_hash ?? "") !== stored) return;
        requireNoStoredUndo(); // Undo state may have changed during frame hydration or spill.
        this.storage.run(
          `UPDATE _premier_executions SET replay_plan_hash = ?, bundle_hash = ?, status = 'RUNNING', error_cde = NULL, updated_at_ms = ? WHERE execution_id = ?`,
          [loaded, wf.bundleHash, this.clock.now(), executionId],
        );
        this.storage.run(
          `UPDATE _premier_fibers SET pc = ?, res_slot = ?, wait_label = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [nextPc, nextResSlot, nextWaitLabel, newSlotsBlob, executionId],
        );
        committed = true;
      });
      if (!committed) return "failed";

      this.#emit("frame_upgraded", executionId, {
        status: "RUNNING",
        label: nextWaitLabel ?? undefined,
      });
      return "upgraded";
    } catch (err) {
      if (isCrash(err) || manualGuard) throw err;
      const code = typeof codeOf(err) === "string" ? String(codeOf(err)) : "PREMIER_E_UPGRADE_FAILED";
      const name = err instanceof Error && err.name ? err.name : "UpgradeLensError";
      const message = this.#scrub(err instanceof Error ? err.message : String(err));
      this.#block(executionId, name, code, message);
      return "failed";
    }
  }

  /** Apply registered lenses without driving the workflow. Keep the original frame intact on refusal. */
  async upgradeExecution(executionId: string, target: CompiledWorkflow, expectedSource?: string) {
    return this.#enqueue(executionId, async () => {
      const guard = () => {
        this.assertOperational();
        if (this.#byReplayHash.get(target.name + "\0" + replayHashOf(target)) !== target)
          throw coded("PREMIER_E_UPGRADE_FAILED", "The exact target build must be registered");
        const exec = this.storage.get("SELECT * FROM _premier_executions WHERE execution_id=?", [executionId]);
        const fib = this.storage.get("SELECT * FROM _premier_fibers WHERE execution_id=? AND fiber_id='root'", [executionId]);
        if (!exec || !fib || exec.durable_name !== target.name || !["RUNNING", "BLOCKED"].includes(String(exec.status)) ||
            fib.status !== "WAITING" || !["Sleep", "WaitEvent"].includes(String(fib.wait_kind)) ||
            this.storage.get("SELECT 1 FROM _premier_fibers WHERE execution_id=? AND fiber_id!='root' AND status IN ('READY','WAITING','CANCELLING','COMPENSATING') LIMIT 1", [executionId]) ||
            [...this.#dispatchingCompensable.keys()].some(k => k.startsWith(executionId + "\0")))
          throw coded("PREMIER_E_UPGRADE_FAILED", "An upgrade requires a parked root with no active branches");
        if (expectedSource !== undefined && expectedSource !== exec.bundle_hash)
          throw coded("PREMIER_E_UPGRADE_FAILED", "The source bundle changed");
        return { exec, fib };
      };
      const { exec, fib } = guard();
      const outcome = await this.#tryUpgradeFrame(executionId, exec, fib, target, () => {
        const current = guard();
        if (current.exec.active_generation !== exec.active_generation || current.fib.pc !== fib.pc)
          throw coded("PREMIER_E_UPGRADE_FAILED", "Checkpoint changed while upgrading");
      });
      if (outcome === "upgraded") {
        this.syncAlarm();
        await this.flushAlarms();
      } else if (this.storage.flush) await this.#flushWrites();
      return outcome;
    });
  }

  /** The build an execution runs on: the one with the replay hash it stored, else the latest of its name (which may then block it). */
  #workflowFor(exec: Record<string, unknown>): CompiledWorkflow | undefined {
    const name = String(exec.durable_name);
    return (exec.replay_plan_hash != null && this.#byReplayHash.get(`${name}\0${String(exec.replay_plan_hash)}`)) || this.workflows.get(name);
  }

  // Told at once, durable or not: an event that comes again after a lost commit is better than one that a crash swallowed.
  // Only an ending waits for its flush, because others act on it.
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
    this.#inDurableTick += 1;
    try {
      return turnTokenALS.run(token, fn);
    } finally {
      this.#inDurableTick -= 1;
      token.closed = true;
      if (prev) this.#activeTurnIds.set(executionId, prev);
      else this.#activeTurnIds.delete(executionId);
    }
  }

  /** Current operational mode stored in `_premier_meta('op_mode')` (ADR-0025 §2.1/§2.2). */
  get opMode(): CellOpMode {
    const row = this.storage.get(SELECT_META, ["op_mode"]);
    const v = row ? String(row.value) : "ACTIVE";
    return v === "RESTORED_PAUSED" || v === "SHREDDING" || v === "SHREDDED" ? v : "ACTIVE";
  }

  /** Monotonic PITR boot epoch stored in `_premier_meta('boot_epoch')`. */
  get bootEpoch(): number {
    const row = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'boot_epoch'`);
    return row ? Math.max(0, Math.floor(Number(row.value) || 0)) : 0;
  }

  /** Monotonic search epoch incremented before exiting `RESTORED_PAUSED -> ACTIVE` (ADR-0025 §2.1 / ADR-0029). */
  get searchEpoch(): number {
    const row = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'search_epoch'`);
    return row ? Math.max(0, Math.floor(Number(row.value) || 0)) : 0;
  }

  /** Active `tenant_salt` key version recorded in `_premier_meta('active_key_version')`. */
  get activeKeyVersion(): number {
    const row = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'active_key_version'`);
    return row ? Math.max(1, Math.floor(Number(row.value) || 1)) : 1;
  }

  /** Verify caller tenant matches this Cell's write-once bound `tenant_id` (ADR-0013 §2.2). */
  assertCallerTenant(callerTenantId: string): void {
    const bound = this.storage.get(SELECT_META, ["tenant_id"]);
    const expected = bound ? String(bound.value) : this.tenantId;
    if (callerTenantId !== expected) {
      throw Object.assign(
        coded("PREMIER_E_TENANT_MISMATCH", `Caller tenant "${callerTenantId}" does not match bound cell tenant "${expected}"`),
        { httpStatus: 403 },
      );
    }
  }

  /**
   * Fail-closed operational guard enforced before EVERY workflow turn, alarm, event delivery, or outbox dispatch:
   * - Refuses execution (`503`, retryable) if `TenantKeyRegistry` cold-boot check failed or hasn't completed.
   * - Refuses execution (`503`) while in `RESTORED_PAUSED` PITR safe-mode quarantine.
   * - Refuses execution (`410`) when tenant is `SHREDDING` or `SHREDDED` (GDPR Art. 17).
   */
  /** Non-throwing operational status check (used by cold-boot constructors to avoid throwing on quarantined/shredded Cells). */
  isOperational(): boolean {
    if (this.#lost) return false;
    if (this.#tenantKeyRegistry && (this.#coldBootFailed || !this.#coldBootVerified)) return false;
    return this.opMode === "ACTIVE";
  }

  // Before 0.1.1 an ID was only a SQLite key. Let those rows drain without
  // admitting new path IDs or ever using one as an external blob prefix.
  #assertResumeId(executionId: string): void {
    try {
      assertValidExecutionId(executionId);
    } catch (err) {
      if (this.blobStore || typeof executionId !== "string" || !executionId || executionId.includes("\0")) throw err;
      this.assertOperational();
      if (!this.storage.get("SELECT 1 FROM _premier_executions WHERE execution_id = ?", [executionId])) throw err;
    }
  }

  #verifiedMode(): CellOpMode {
    if (this.#lost) throw this.#lost.error;
    if (this.#tenantKeyRegistry && (this.#coldBootFailed || !this.#coldBootVerified)) {
      throw Object.assign(
        coded("PREMIER_E_KEY_REGISTRY_UNAVAILABLE", "Cold-boot registry check failed"),
        { httpStatus: 503, retryable: true },
      );
    }
    const mode = this.opMode;
    if (mode === "SHREDDING" || mode === "SHREDDED") {
      throw Object.assign(
        coded("PREMIER_E_TENANT_SHREDDED", `Tenant "${this.tenantId}" is ${mode}`),
        { httpStatus: 410 },
      );
    }
    return mode;
  }

  /**
   * Nothing may leave the process before the writes it depends on are durable (ADR-0031): no provider call, no
   * compensation, no outgoing message and no result. Callers test `storage.flush` first, so a storage whose commits
   * are already durable never waits.
   */
  async #flushWrites(): Promise<void> {
    if (!this.#lost) {
      try {
        await this.storage.flush!();
      } catch (error) {
        this.abandon(error);
      }
    }
    if (this.#lost) throw this.#lost.error;
  }

  /**
   * Another owner has these executions, or may have them by now (a rejected flush, a lease that could not be renewed).
   * The calls in flight see their signal abort, every turn rejects with `error` and the runtime refuses further work.
   */
  abandon(error: unknown): void {
    if (this.#lost) return;
    this.#lost = { error };
    for (const ac of this.#turnAborts.values()) ac.abort(error);
  }

  /** The turn ends here: nothing after this error is journaled, retried or compensated by this runtime. */
  #isFatal(err: unknown): boolean {
    return this.#lost !== undefined || isFatalTurnAbort(err);
  }

  assertOperational(): void {
    const mode = this.#verifiedMode();
    if (mode === "RESTORED_PAUSED") {
      throw Object.assign(
        coded("PREMIER_E_RESTORED_PAUSED", "RESTORED_PAUSED pending reconciliation"),
        { httpStatus: 503, retryable: true },
      );
    }
  }

  /**
   * Mandatory Fail-Closed Cold-Boot Check against regional `TenantKeyRegistry` (ADR-0025 §2.1):
   * - RPC error/timeout fails closed (`503`, retryable) with ZERO alarm/outbox/step execution.
   * - Detects `SHREDDING`/`SHREDDED` tombstone -> persists tombstone locally and fails closed (`410`).
   * - Detects pending PITR restore intent -> atomically bumps `boot_epoch`, enters `RESTORED_PAUSED`,
   *   increments `fencing_token` on all non-terminal fibers, and quarantines all `PENDING` outbox rows!
   */
  async coldBootSync(): Promise<ColdBootCheckResult | null> {
    if (!this.#tenantKeyRegistry) {
      this.#coldBootVerified = true;
      this.#coldBootFailed = false;
      return null;
    }
    this.#coldBootVerified = false;
    let res: ColdBootCheckResult;
    try {
      res = await this.#registryCall(registry => registry.coldBootCheck(this.tenantId, this.doId, this.clock.now()));
      const pending = res.pendingRestore ?? res.lastAppliedRestore ?? null;
      if (res.tenantId !== this.tenantId || res.jurisdiction !== this.jurisdiction ||
          !["ACTIVE", "SHREDDING", "SHREDDED"].includes(res.tenantState) ||
          (res.tenantState === "ACTIVE" && (!Number.isSafeInteger(res.activeKeyVersion) || res.activeKeyVersion < 1)) ||
          res.pendingRestore === undefined || (res.pendingRestore !== null && res.lastAppliedRestore !== undefined) ||
          (pending !== null && (pending.tenantId !== this.tenantId || pending.cellId !== this.doId ||
            typeof pending.restoreId !== "string" || !pending.restoreId.trim() ||
            (res.pendingRestore ? pending.appliedAtMs !== null : !Number.isSafeInteger(pending.appliedAtMs)) ||
            !Number.isSafeInteger(pending.preRestoreBootEpoch) || pending.preRestoreBootEpoch < 0 ||
            pending.preRestoreBootEpoch >= Number.MAX_SAFE_INTEGER - 1))) {
        throw new Error("Invalid registry response");
      }
    } catch {
      this.#coldBootFailed = true;
      this.#coldBootVerified = false;
      throw Object.assign(
        coded(
          "PREMIER_E_KEY_REGISTRY_UNAVAILABLE",
          "TenantKeyRegistry cold-boot verification failed",
        ),
        { httpStatus: 503, retryable: true },
      );
    }

    // A local fence installed during the RPC takes precedence over an older registry response.
    if (this.opMode === "SHREDDING" || this.opMode === "SHREDDED") {
      this.#coldBootVerified = true;
      this.#coldBootFailed = false;
      this.assertOperational();
    }
    if (res.tenantState !== "ACTIVE") {
      this.storage.run(
        `INSERT INTO _premier_meta (key, value) VALUES ('op_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [res.tenantState],
      );
      if (this.storage.flush) await this.#flushWrites();
      this.#coldBootVerified = true;
      this.#coldBootFailed = false;
      throw Object.assign(
        coded("PREMIER_E_TENANT_SHREDDED", `Tenant "${this.tenantId}" is ${res.tenantState}`),
        { httpStatus: 410 },
      );
    }

    const lastRestoreRow = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'last_restore_id'`);
    const lastRestoreId = lastRestoreRow ? String(lastRestoreRow.value) : null;
    const pendingAckRow = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'pending_restore_ack'`);
    const pendingAckId = pendingAckRow ? String(pendingAckRow.value) : null;
    const intent = res.pendingRestore ?? res.lastAppliedRestore;
    if (intent && intent.restoreId !== lastRestoreId) {
      const nextBootEpoch = Math.max(this.bootEpoch, intent.preRestoreBootEpoch) + 1;
      const restoreId = intent.restoreId;
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT INTO _premier_meta(key, value) VALUES` +
             ` ('boot_epoch', CAST(? AS TEXT)),` +
             ` ('op_mode', 'RESTORED_PAUSED'),` +
             ` ('last_restore_id', ?),` +
             ` ('pending_restore_ack', ?),` +
             ` ('active_key_version', CAST(? AS TEXT))` +
           ` ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [nextBootEpoch, restoreId, restoreId, res.activeKeyVersion],
        );
        this.storage.run(
          `UPDATE _premier_fibers SET fencing_token = MAX(fencing_token + 1, ?) WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED', 'FORCE_CANCELLED')`,
          [nextBootEpoch + 1],
        );
        this.storage.run(
          `UPDATE _premier_outbox SET status = 'QUARANTINED_POST_RESTORE' WHERE status = 'PENDING'`,
        );
        this.#recordRestore("paused", restoreId);
      });
      // A previously armed alarm may have fired and been refused in quarantine.
      this.#lastAlarmAtMs = null;
      await this.#ackRestore(restoreId);
    } else {
      if (pendingAckId) {
        await this.#ackRestore(pendingAckId);
      } else if (res.pendingRestore && res.pendingRestore.restoreId === lastRestoreId) {
        await this.#ackRestore(res.pendingRestore.restoreId);
      }
      this.storage.run(
        `INSERT INTO _premier_meta (key, value) VALUES ('active_key_version', CAST(? AS TEXT)) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [res.activeKeyVersion],
      );
    }

    if (this.storage.flush) await this.#flushWrites();
    this.#coldBootVerified = true;
    this.#coldBootFailed = false;
    return res;
  }

  // Race the external operation only. A late reply must never execute the local activation path.
  async #registryCall<T>(call: (registry: TenantKeyRegistryClient) => T | Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Registry deadline exceeded")), this.#registryTimeoutMs);
      });
      return await Promise.race([call(this.#tenantKeyRegistry!), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #ackRestore(restoreId: string): Promise<void> {
    if (this.storage.flush) await this.#flushWrites();
    try {
      await this.#registryCall(registry => registry.markRestoreApplied(this.tenantId, this.doId, restoreId, this.clock.now()));
    } catch {
      this.#coldBootFailed = true;
      throw Object.assign(coded("PREMIER_E_KEY_REGISTRY_UNAVAILABLE", "Restore acknowledgement failed"), {
        httpStatus: 503, retryable: true,
      });
    }
    this.storage.transactionSync(() => {
      if (this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value !== restoreId) {
        throw coded("FENCING_TOKEN_STALE", "Restore changed during acknowledgement");
      }
      this.storage.run("DELETE FROM _premier_meta WHERE key='pending_restore_ack' AND value=?", [restoreId]);
      this.#recordRestore("acknowledged", restoreId);
    });
  }

  #recordRestore(action: string, restoreId: string, itemKey?: string): void {
    const epoch = this.bootEpoch;
    const itemHash = itemKey === undefined ? undefined : sha256HexSync(itemKey);
    this.storage.run(
      `INSERT OR IGNORE INTO _premier_meta (key, value) VALUES (?, ?)`,
      [`restore_audit/${epoch}/${itemHash ?? action}`,
        JSON.stringify({ restoreId, bootEpoch: epoch, atMs: this.clock.now(), action, itemHash })],
    );
  }

  /** Cell-local receipts. Export these outside the restore domain before another rewind. */
  restoreAudit(epoch = this.bootEpoch): { restoreId: string; bootEpoch: number; atMs: number; action: string; itemHash?: string }[] {
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw coded("PREMIER_E_DR_INVALID_INPUT", "Invalid boot epoch");
    return this.storage.all("SELECT value FROM _premier_meta WHERE key GLOB ? ORDER BY rowid", [`restore_audit/${epoch}/*`])
      .map(row => JSON.parse(String(row.value)));
  }

  /** Resolve only a provider-verified outbox item on the specified paused restore. Unresolved rows stay quarantined. */
  reconcileRestoredOutbox(restoreId: string, idempotencyKey: string, action: "confirmed" | "retry" | "dead-letter"): void {
    if (this.#tenantKeyRegistry && (this.#coldBootFailed || !this.#coldBootVerified)) this.assertOperational();
    this.storage.transactionSync(() => {
      if (this.opMode !== "RESTORED_PAUSED" ||
          this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value !== restoreId) {
        throw coded("FENCING_TOKEN_STALE", "Reconciliation requires the matching paused restore");
      }
      if (!["confirmed", "retry", "dead-letter"].includes(action) || typeof idempotencyKey !== "string" || !idempotencyKey) {
        throw coded("PREMIER_E_DR_INVALID_INPUT", "Invalid outbox reconciliation");
      }
      const logged = this.storage.get("SELECT value FROM _premier_meta WHERE key=?", [`restore_audit/${this.bootEpoch}/${sha256HexSync(idempotencyKey)}`]);
      if (logged && JSON.parse(String(logged.value)).action === action) return;
      if (logged || !this.storage.get("SELECT 1 FROM _premier_outbox WHERE status='QUARANTINED_POST_RESTORE' AND idempotency_key=?", [idempotencyKey])) {
        throw coded("PREMIER_E_DR_INVALID_INPUT", "Outbox item is not awaiting reconciliation");
      }
      if (action === "confirmed") this.storage.run("DELETE FROM _premier_outbox WHERE idempotency_key=?", [idempotencyKey]);
      else this.storage.run("UPDATE _premier_outbox SET status=? WHERE idempotency_key=?", [action === "retry" ? "PENDING" : "DLQ", idempotencyKey]);
      this.#recordRestore(action, restoreId, idempotencyKey);
    });
  }

  /**
   * Deliver an external callback guarded by per-fiber `fencing_token` (ADR-0025 §2.1):
   * late pre-restore or forged future callbacks (`fencingToken !== currentToken`) return `409 FENCING_TOKEN_STALE`!
   */
  deliverFencedCallback(
    executionId: string,
    fiberId: string,
    fencingToken: number,
    eventName: string,
    payload: unknown,
  ): boolean {
    this.#assertResumeId(executionId);
    // Fail closed BEFORE inspecting fiber state on unverified 503 or SHREDDED 410!
    this.#verifiedMode();
    const fib = this.storage.get(
      `SELECT fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiberId],
    );
    if (!fib) throw coded("PREMIER_E_FIBER_NOT_FOUND", `Fiber "${fiberId}" not found for execution "${executionId}"`);
    const currentToken = Number(fib.fencing_token ?? 1);
    if (!Number.isSafeInteger(fencingToken) || fencingToken !== currentToken) {
      throw Object.assign(
        coded(
          "FENCING_TOKEN_STALE",
          `Callback fencing_token ${fencingToken} does not match current fencing_token (${currentToken})`,
        ),
        { httpStatus: 409 },
      );
    }
    this.assertOperational();
    return this.deliverEvent(executionId, eventName, payload);
  }

  #collectActiveBundleHashes(strictSchedules = false): string[] {
    // Use the same retention rules as pruning, including pins that outlive their execution.
    const installed = !!this.storage.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_premier_versions'");
    const hashes = new Set(this.storage.all(`SELECT DISTINCT bundle_hash FROM (${versionReferencesSql(installed)})`)
      .map(row => String(row.bundle_hash)));
    for (const r of this.storage.all(`SELECT DISTINCT target_name FROM _premier_schedules WHERE state = 1`)) {
      const targetName = String(r.target_name);
      const wf = this.workflows.get(targetName);
      if (wf?.bundleHash) {
        hashes.add(wf.bundleHash);
      } else if (strictSchedules) {
        throw coded(
          "ERR_MISSING_BUNDLE_ARTIFACT",
          `Register scheduled workflow "${targetName}" before resuming`,
        );
      }
    }
    return [...hashes].sort();
  }

  #minLocalAeadKid(): number | null {
    let minKid: number | null = null;
    const tables = this.storage.all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '__cf_%'`,
    );
    for (const t of tables) {
      const name = String(t.name);
      const qName = `"${name.replace(/"/g, '""')}"`;
      const cols = this.storage.all(`PRAGMA table_info(${qName})`);
      for (const c of cols) {
        const cn = String(c.name);
        if (cn === "secret_kid" || cn === "prev_secret_kid" || cn === "aead_kid") {
          const row = this.storage.get(`SELECT MIN("${cn}") AS mk FROM ${qName} WHERE "${cn}" IS NOT NULL`);
          if (row?.mk != null) {
            const k = Number(row.mk);
            if (Number.isFinite(k)) minKid = minKid === null ? k : Math.min(minKid, k);
          }
        }
      }
    }
    return minKid;
  }

  /**
   * Exit `RESTORED_PAUSED -> ACTIVE` enforcing all 3 ADR-0025 §2.1 gates:
   *  1. Collects EVERY active `bundle_hash` across executions, compensations, outbox, and schedules and fails closed
   *     with `ERR_MISSING_BUNDLE_ARTIFACT` if ANY resurrected bundle is missing.
   *  2. Executes synchronous `rekeyLocalAeadTables(activeKeyVersion)` inside `transactionSync()` + bumps monotonic `search_epoch`
   *     (refusing activation if local AEAD tables still have `kid < activeKeyVersion`!).
   *  3. Emits idempotent `VERSION_PRESENCE_FULL_SNAPSHOT` (`snapshotMode: "REPLACE"`) and attests `min_active_kid`.
   */
  async resumeFromRestoredPaused(opts: {
    verifyBundlePresent: (bundleHash: string) => Promise<boolean> | boolean;
    rekeyLocalAeadTables?: (currentKid: number) => number;
    emitVersionPresenceSnapshot?: (snapshot: {
      cellId: string;
      bootEpoch: number;
      snapshotMode: "REPLACE";
      activeBundleHashes: string[];
    }) => Promise<void> | void;
  }): Promise<{ bootEpoch: number; searchEpoch: number; activeBundleHashes: string[]; rekeyedRows: number }> {
    const assertPaused = () => {
      const mode = this.#verifiedMode();
      if (mode !== "RESTORED_PAUSED") {
        throw coded("PREMIER_E_INVALID_OP_MODE", `Cell is in op_mode "${mode}", expected RESTORED_PAUSED`);
      }
    };
    assertPaused();
    const epoch = this.bootEpoch;
    const restoreId = String(this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value ?? "");
    const currentKid = this.activeKeyVersion;
    const activeBundleHashes = this.#collectActiveBundleHashes(true);
    for (const h of activeBundleHashes) {
      const ok = await opts.verifyBundlePresent(h);
      if (!ok) {
        throw coded(
          "ERR_MISSING_BUNDLE_ARTIFACT",
          `Restore missing bundle "${h}" before resuming`,
        );
      }
    }

    const assertStillRestoredPaused = (): void => {
      assertPaused();
      if (this.bootEpoch !== epoch || this.activeKeyVersion !== currentKid ||
          String(this.storage.get("SELECT value FROM _premier_meta WHERE key='last_restore_id'")?.value ?? "") !== restoreId) {
        throw coded("FENCING_TOKEN_STALE", "Restore or active key changed during reconciliation");
      }
    };

    const preMinAeadKid = this.#minLocalAeadKid();
    if (preMinAeadKid !== null && preMinAeadKid < currentKid && !opts.rekeyLocalAeadTables) {
      throw coded(
        "PREMIER_E_REKEY_REQUIRED",
        `Local AEAD rows at kid=${preMinAeadKid} < activeKeyVersion=${currentKid} require rekeyLocalAeadTables before activation`,
      );
    }
    const nextSearchEpoch = Math.max(this.searchEpoch + 1, epoch);
    let rekeyedRows = 0;

    // Step 1: Perform & verify local AEAD rekey BEFORE emitting any VERSION_PRESENCE_FULL_SNAPSHOT!
    this.storage.transactionSync(() => {
      assertStillRestoredPaused();
      if (opts.rekeyLocalAeadTables) {
        rekeyedRows = Number(opts.rekeyLocalAeadTables(currentKid) || 0);
      }
      const postMinAeadKid = this.#minLocalAeadKid();
      if (postMinAeadKid !== null && postMinAeadKid < currentKid) {
        throw coded(
          "PREMIER_E_REKEY_REQUIRED",
          `Local AEAD tables still contain kid=${postMinAeadKid} < ${currentKid} after rekey`,
        );
      }
    });

    // Step 2: Emit idempotent VERSION_PRESENCE_FULL_SNAPSHOT only after rekey succeeded.
    if (this.storage.flush) await this.#flushWrites();
    if (opts.emitVersionPresenceSnapshot) {
      await opts.emitVersionPresenceSnapshot({
        cellId: this.doId,
        bootEpoch: this.bootEpoch,
        snapshotMode: "REPLACE",
        activeBundleHashes,
      });
    }

    // Attest while dispatch is still blocked. A lost response must leave the
    // cell paused so the same restore can safely be retried.
    if (this.#tenantKeyRegistry) {
      assertStillRestoredPaused();
      const minBlobKidRow = this.storage.get(
        `SELECT MIN(kid) AS mk FROM _premier_blob_refs WHERE state IN ('PENDING', 'ACTIVE')`,
      );
      const postMinAeadKid = this.#minLocalAeadKid();
      let minActiveKid = currentKid;
      if (minBlobKidRow?.mk != null) minActiveKid = Math.min(minActiveKid, Number(minBlobKidRow.mk));
      if (postMinAeadKid !== null) minActiveKid = Math.min(minActiveKid, postMinAeadKid);
      try {
        await this.#registryCall(registry => registry.attestCellMinActiveKid(
          this.tenantId, this.doId, minActiveKid, this.clock.now(), { restoreId, activeKeyVersion: currentKid },
        ));
      } catch {
        throw Object.assign(coded("PREMIER_E_KEY_REGISTRY_UNAVAILABLE", "Restore key attestation failed"), {
          httpStatus: 503, retryable: true,
        });
      }
    }

    // Re-arm the restored schedules and retries while delivery is still paused.
    // Never report a failed alarm write with an already active, stranded cell.
    assertStillRestoredPaused();
    this.#lastAlarmAtMs = null;
    this.#writeNextAlarm();
    await this.#flushAlarmWrites();
    // A new restore or key rotation can race either attestation or the alarm write.
    // Consult the independent registry after both, immediately before activation.
    if (this.#tenantKeyRegistry) await this.coldBootSync();
    this.storage.transactionSync(() => {
      assertStillRestoredPaused();
      this.storage.run(
        `INSERT INTO _premier_meta(key, value) VALUES ('search_epoch', CAST(? AS TEXT)), ('op_mode', 'ACTIVE'), ('last_reconciled_at_ms', CAST(? AS TEXT)) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [nextSearchEpoch, this.clock.now()],
      );
      this.#recordRestore("resumed", restoreId);
    });
    if (this.storage.flush) await this.#flushWrites();
    return { bootEpoch: epoch, searchEpoch: nextSearchEpoch, activeBundleHashes, rekeyedRows };
  }

  /** Step (b) of GDPR Art. 17 4-step shred fence: halt alarms, outbox, and turns atomically & emit 1->0 version drops (ADR-0025 §2.2). */
  enterShredFence(opts?: { emitVersionPresenceDrop?: (bundleHashes: string[]) => void }): string[] {
    const droppedBundles = this.#collectActiveBundleHashes();
    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT INTO _premier_meta (key, value) VALUES ('op_mode', 'SHREDDING') ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      );
    });
    for (const ac of this.#turnAborts.values()) ac.abort(new Error("TENANT_SHREDDING"));
    this.storage.deleteAlarm?.();
    opts?.emitVersionPresenceDrop?.(droppedBundles);
    return droppedBundles;
  }

  /** Physically wipe ALL runtime & user SQLite tables inside this Cell (dropping triggers & bypassing FK order, retaining only the immutable `SHREDDED` tombstone). */
  purgeAllData(): number {
    let purged = 0;
    const fkRow = this.storage.canToggleForeignKeys === false ? undefined : this.storage.get(`PRAGMA foreign_keys`);
    const fkWasOn = fkRow ? Number(Object.values(fkRow)[0] ?? 0) === 1 : false;
    if (fkWasOn) this.storage.exec(`PRAGMA foreign_keys = OFF`);
    try {
      this.storage.transactionSync(() => {
        // Drop ALL triggers first so BEFORE/AFTER DELETE triggers cannot abort or re-insert PII!
        const triggers = this.storage.all(`SELECT name FROM sqlite_master WHERE type = 'trigger'`);
        for (const tr of triggers) {
          this.storage.exec(`DROP TRIGGER IF EXISTS "${String(tr.name).replace(/"/g, '""')}"`);
        }
        // Drop ALL virtual tables (e.g., FTS5 standard/contentless/external-content) first so their defensive shadow tables are removed cleanly!
        const vtables = this.storage.all(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'`,
        );
        for (const vt of vtables) {
          const quoted = `"${String(vt.name).replace(/"/g, '""')}"`;
          try {
            const cnt = Number(this.storage.get(`SELECT COUNT(*) AS c FROM ${quoted}`)?.c ?? 0);
            purged += Math.max(1, cnt);
          } catch {
            purged += 1; // Contentless FTS5 does not support SELECT COUNT(*)
          }
          this.storage.exec(`DROP TABLE IF EXISTS ${quoted}`);
        }
        const tableRows = this.storage.all(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '__cf_%' AND name != '_premier_meta'`,
        );
        for (const row of tableRows) {
          const quoted = `"${String(row.name).replace(/"/g, '""')}"`;
          const cnt = Number(this.storage.get(`SELECT COUNT(*) AS c FROM ${quoted}`)?.c ?? 0);
          if (cnt > 0) {
            this.storage.run(`DELETE FROM ${quoted}`);
            purged += cnt;
          }
        }
        // Keep the active host's fence through the final tombstone write.
        this.storage.run(`DELETE FROM _premier_meta WHERE key NOT IN ('tenant_id', 'op_mode', 'cluster_owner') AND (key <> 'boot_epoch' OR NOT EXISTS (SELECT 1 FROM _premier_meta WHERE key = 'cluster_owner'))`);
        this.storage.run(
          `INSERT INTO _premier_meta (key, value) VALUES ('op_mode', 'SHREDDED') ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        );
        // SQL-backed KV was cleared along with user data. The schema itself
        // remains installed and a cold boot must reach the tombstone.
        if (this.storage.kv.get(SCHEMA_WATERMARK_KEY) == null) {
          this.storage.kv.put(SCHEMA_WATERMARK_KEY, SCHEMA_VERSION);
        }
      });
    } finally {
      if (fkWasOn) this.storage.exec(`PRAGMA foreign_keys = ON`);
    }
    this.#execReplayRecorders.clear();
    this.storage.deleteAlarm?.();
    return purged;
  }

  /**
   * Mint a single-use Event Capability Token (`evt_cap_...`) for a fiber parked on `WaitEvent`,
   * persisting ONLY `SHA-256(token)` in `_premier_fibers.wait_event_token_hash` (ADR-0013 §2.4).
   */
  async mintWaitEventCapability(
    executionId: string,
    fiberId: string,
    keyRing: KeyRing,
    ttlMs: number = 3_600_000,
  ): Promise<{ token: string; tokenHash: string; expiresAtMs: number }> {
    this.#assertResumeId(executionId);
    this.assertOperational();
    const fib = this.storage.get(
      `SELECT status, wait_kind, wait_event, pc, fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiberId],
    );
    if (!fib || fib.status !== "WAITING" || fib.wait_kind !== "WaitEvent" || !fib.wait_event) {
      throw coded("PREMIER_E_WAIT_EVENT_NOT_PARKED", `Fiber "${fiberId}" on "${executionId}" is not waiting on an event`);
    }
    const expiresAtMs = this.clock.now() + Math.max(1_000, Math.floor(ttlMs));
    const waitNonce = `${String(fib.pc)}:${String(fib.fencing_token)}:${fiberId}`;
    const expectedPc = Number(fib.pc);
    const expectedFence = Number(fib.fencing_token);
    const expectedEvent = String(fib.wait_event);
    const minted = await mintEventCapabilityToken({
      keyRing,
      doId: this.doId,
      executionId,
      waitNonce,
      eventType: expectedEvent,
      expiresAtMs,
    });
    // Re-check operational status + fiber park CAS inside transactionSync after async WebCrypto await (prevents TOCTOU)!
    this.storage.transactionSync(() => {
      this.assertOperational();
      const cur = this.storage.get(
        `SELECT status, wait_kind, wait_event, pc, fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (
        !cur ||
        cur.status !== "WAITING" ||
        cur.wait_kind !== "WaitEvent" ||
        String(cur.wait_event) !== expectedEvent ||
        Number(cur.pc) !== expectedPc ||
        Number(cur.fencing_token) !== expectedFence
      ) {
        throw coded("PREMIER_E_WAIT_EVENT_NOT_PARKED", `Fiber "${fiberId}" on "${executionId}" is no longer parked at the same waitEvent`);
      }
      this.storage.run(
        `UPDATE _premier_fibers SET wait_event_token_hash = ? WHERE execution_id = ? AND fiber_id = ?`,
        [minted.tokenHash, executionId, fiberId],
      );
    });
    if (this.storage.flush) await this.#flushWrites();
    return { ...minted, expiresAtMs };
  }

  /**
   * Verify and atomically consume a single-use `evt_cap_...` token before delivering the event (ADR-0013 §2.4).
   * Prevents cross-execution replay and enforces single-use consumption (`wait_event_token_hash = NULL`).
   */
  async deliverCapabilityEvent(
    executionId: string,
    fiberId: string,
    token: string,
    payload: unknown,
    keyRing: KeyRing,
  ): Promise<boolean> {
    this.#assertResumeId(executionId);
    this.assertOperational();
    const fib = this.storage.get(
      `SELECT status, wait_kind, wait_event, pc, fencing_token, wait_event_token_hash FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiberId],
    );
    if (!fib || fib.status !== "WAITING" || fib.wait_kind !== "WaitEvent" || !fib.wait_event || !fib.wait_event_token_hash) {
      throw Object.assign(coded("PREMIER_E_EVENT_CAP_INVALID", "No active event capability token for this fiber"), { httpStatus: 403 });
    }
    const waitNonce = `${String(fib.pc)}:${String(fib.fencing_token)}:${fiberId}`;
    const verified = await verifyEventCapabilityToken(token, {
      keyRing,
      expectedDoId: this.doId,
      expectedExecutionId: executionId,
      expectedWaitNonce: waitNonce,
      expectedEventType: String(fib.wait_event),
      expectedTokenHash: String(fib.wait_event_token_hash),
      nowMs: this.clock.now(),
    });
    if (!verified.valid) {
      throw Object.assign(
        coded("PREMIER_E_EVENT_CAP_INVALID", verified.reason ?? "Invalid event capability token"),
        { httpStatus: 403 },
      );
    }
    // Atomic operational re-check + single-use token consumption + fiber-bound event enqueue + wakeup in ONE transactionSync!
    const eventName = String(fib.wait_event);
    const blob = encodeSafe(payload);
    let woke = false;
    this.storage.transactionSync(() => {
      this.assertOperational();
      const cur = this.storage.get(
        `SELECT status, wait_kind, wait_event, wait_event_token_hash FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (
        !cur ||
        cur.status !== "WAITING" ||
        cur.wait_kind !== "WaitEvent" ||
        String(cur.wait_event) !== eventName ||
        String(cur.wait_event_token_hash ?? "") !== String(fib.wait_event_token_hash)
      ) {
        throw Object.assign(coded("PREMIER_E_EVENT_CAP_INVALID", "Event capability token was already consumed"), { httpStatus: 403 });
      }
      woke = this.#deliverEventInTx(executionId, eventName, blob, fiberId);
      this.storage.run(
        `UPDATE _premier_fibers SET wait_event_token_hash = NULL WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
    });
    if (woke) this.#scheduleWakeup(executionId);
    if (this.storage.flush) await this.#flushWrites();
    return woke;
  }

  /** `traceparent`: the W3C trace context the execution reports under; a malformed or missing one starts a new trace. */
  startExecution(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown, opts: { traceparent?: string | null } = {}): void {
    this.#createRoot(executionId, compiledWorkflow, input, opts);
  }

  /** Create and immediately drive a root. Admission can include the first
   * durable intent and the host's synchronous RPC claim. Call at top level. */
  async startAndDrive(id: string, wf: CompiledWorkflow, input: unknown, opts: { traceparent?: string | null } = {},
    claim?: () => void): Promise<ExecutionSnapshot | null> {
    if (this.storage.inTransaction) throw new Error("Cannot drive inside a storage transaction");
    const next: Admission = {};
    this.#createRoot(id, wf, input, opts, next, claim);
    if (next.failed) throw next.failed.error;
    const step = next.prepared;
    return this.#startTurn(id, step && this.#currentIntent(id, step) ? step : undefined, !!step);
  }

  #createRoot(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown,
    opts: { traceparent?: string | null }, next?: Admission, claim?: () => void): void {
    assertValidExecutionId(executionId);
    this.assertOperational();
    // ADR-0021 §2.2: fail-closed jurisdictional residency enforcement against workflow config.
    if (compiledWorkflow.config?.jurisdiction !== undefined) {
      const wfJurisdiction = normalizeJurisdiction(compiledWorkflow.config.jurisdiction);
      if (wfJurisdiction !== this.jurisdiction) {
        throw coded(
          "PREMIER_E_JURISDICTION_MISMATCH",
          `workflow "${compiledWorkflow.name}" requires jurisdiction "${wfJurisdiction}", but this cell is running in "${this.jurisdiction}"`,
        );
      }
    }
    // Stored in its canonical version-00 form whatever version or extra fields the caller's header had.
    const traceparent = formatTraceparent(parseTraceparent(opts.traceparent) ?? createTraceContext());
    // Kept beside earlier builds: a run still draining on v1 must not lose its build because v2 started.
    if (!this.#byReplayHash.has(`${compiledWorkflow.name}\0${replayHashOf(compiledWorkflow)}`)) this.registerVersion(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots: Record<string, unknown> = Object.create(null);
    if (compiledWorkflow.inputSlot) initialSlots[compiledWorkflow.inputSlot] = input;
    const slotsBlob = encodeSafe(initialSlots);

    this.storage.transactionSync(() => {
      // A user revocation can arrive before its corresponding start. Read both admission guards
      // inside the insert transaction, including on a cold host with no auth service loaded.
      const admission = this.storage.get(
        `SELECT 1 AS revoked FROM _premier_meta WHERE key=? UNION ALL SELECT 0 AS revoked FROM _premier_executions WHERE execution_id=? LIMIT 1`,
        ["auth.denied:" + executionId, executionId],
      );
      if (admission?.revoked === 1) throw coded("PREMIER_E_EXECUTION_REVOKED", "This workflow start was revoked");
      if (admission) {
        throw coded("PREMIER_E_EXECUTION_EXISTS", `an execution with id "${executionId}" already exists in this cell`);
      }
      const scope = sha256HexSync(JSON.stringify([this.#providerNamespace, executionId]));
      this.storage.run(
        `INSERT INTO _premier_executions (execution_id, durable_name, bundle_hash, replay_plan_hash, status, active_generation, wake_count, created_at_ms, updated_at_ms, traceparent, jurisdiction, generation_started_at_ms, effect_scope)` +
         ` VALUES (?, ?, ?, ?, 'RUNNING', 1, 0, ?, ?, ?, ?, ?, ?)`,
        [executionId, compiledWorkflow.name, compiledWorkflow.bundleHash, replayHashOf(compiledWorkflow), now, now, traceparent, this.jurisdiction, now, scope],
      );
      this.storage.run(
        `INSERT INTO _premier_fibers (fiber_id, execution_id, status, pc, loop_iter, rng_seq, fencing_token, slots_cde) VALUES ('root', ?, 'READY', 0, 0, 0, ${NEW_FIBER_FENCE}, ?)`,
        [executionId, slotsBlob],
      );
      const step = compiledWorkflow.firstStep;
      if (next && step?.label && this.#canAdmit(executionId) && this.#canPrepare(compiledWorkflow) &&
          slotsBlob.length <= 4096 && slotsBlob[3] === 0) {
        const row = {
          durable_name: compiledWorkflow.name, replay_plan_hash: replayHashOf(compiledWorkflow),
          active_generation: 1, total_steps: 0, effect_scope: scope, traceparent, generation_started_at_ms: now,
          pc: 0, loop_iter: 0, rng_seq: 0,
        };
        // An already registered build with this replay plan owns execution.
        if (this.#workflowFor(row) === compiledWorkflow) {
          this.#prepareWake(executionId, next, lastCancel, step, row, slotsBlob);
          if (next.prepared && !changed(this.storage, RESUME_ROOT, ["Retry", step.label, slotsBlob, executionId])) {
            throw new Error("Root changed during step admission");
          }
        }
      }
      if (this.storage.transactionalAlarms) this.#armTurnRecovery(true);
      claim?.();
    });
    if (!this.storage.transactionalAlarms) this.#armTurnRecovery();
  }

  // A start can be nested in an RPC or schedule transaction. The outer
  // rollback also reverts its alarm, so do not publish a speculative deadline.
  #armTurnRecovery(start = false): number {
    const deadline = this.clock.now() + 30_000;
    if (!start && !this.#alarmWriteFailed && this.#lastAlarmAtMs !== null && this.#lastAlarmAtMs <= deadline) return deadline;
    const armed = this.storage.readAlarmSync?.();
    const at = Math.min(deadline, armed ?? Infinity, this.#lastAlarmAtMs ?? Infinity);
    if (this.#alarmWriteFailed || armed !== at) this.storage.setAlarm(at);
    if (!start) this.#lastAlarmAtMs = at;
    return deadline;
  }

  #deliverEventInTx(executionId: string, eventName: string, blob: Uint8Array, capabilityFiberId?: string): boolean {
    // Snapshot the admission checks and target in the same event transaction.
    const exec = this.storage.get(
      `SELECT e.status, e.active_generation, f.status AS fiber_status, f.wait_kind, f.wait_event,` +
        ` EXISTS (SELECT 1 FROM _premier_fibers g WHERE g.execution_id = e.execution_id AND g.status = 'WAITING'` +
          ` AND g.wait_kind = 'WaitEvent' AND g.wait_event = ? AND g.wait_event_token_hash IS NOT NULL) AS gated,` +
        ` (SELECT COUNT(*) FROM _premier_events p WHERE p.execution_id = e.execution_id AND p.consumed = 0) AS pending` +
       ` FROM _premier_executions e LEFT JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root'` +
       ` WHERE e.execution_id = ?`, [eventName, executionId],
    );
    if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
    if (TERMINAL.has(String(exec.status))) {
      return false;
    }
    if (capabilityFiberId === undefined) {
      // ADR-0013 §2.4: plain deliverEvent() MUST NOT bypass a capability-gated waitEvent fiber!
      if (Number(exec.gated)) {
        throw Object.assign(
          coded("PREMIER_E_EVENT_CAP_REQUIRED", `Event "${eventName}" on "${executionId}" requires a valid evt_cap_ capability token`),
          { httpStatus: 403 },
        );
      }
    }
    const pending = Number(exec.pending);
    if (pending >= this.maxPendingEvents) {
      throw coded(
        "PREMIER_E_EVENT_QUEUE_FULL",
        `execution "${executionId}" already has ${pending} unconsumed events (limit ${this.maxPendingEvents})`,
      );
    }
    this.storage.run(
      `INSERT INTO _premier_events (execution_id, event_key, visible_gen, consumed, payload_cde, target_fiber_id) VALUES (?, ?, ?, 0, ?, ?)`,
      [executionId, eventName, exec.active_generation, blob, capabilityFiberId ?? null],
    );
    this.#wakeJoins(executionId);
    if (exec.fiber_status === "WAITING" && exec.wait_kind === "WaitEvent" && exec.wait_event === eventName) {
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
      return true;
    }
    if (exec.fiber_status === "WAITING" && exec.wait_kind === "Join") {
      const waitingChild = capabilityFiberId
        ? this.storage.get(
            `SELECT 1 AS found FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING' AND wait_kind = 'WaitEvent' AND wait_event = ? LIMIT 1`,
            [executionId, capabilityFiberId, eventName],
          )
        : this.storage.get(
            `SELECT 1 AS found FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING' AND wait_kind = 'WaitEvent' AND wait_event = ? LIMIT 1`,
            [executionId, eventName],
          );
      if (waitingChild) {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
          [executionId],
        );
        return true;
      }
    }
    return false;
  }

  deliverEvent(executionId: string, eventName: string, payload: unknown): boolean {
    return this.#admitEvent(executionId, eventName, payload, false).woke;
  }

  /** For hosts that drive immediately after admission. Skip driveTurn only when the receipt and result committed here. */
  dispatchEvent(executionId: string, eventName: string, payload: unknown): { woke: boolean; completed?: ExecutionSnapshot } {
    return this.#admitEvent(executionId, eventName, payload, true);
  }

  /** Admit and immediately drive a wake. The provider always runs after commit.
   * A signed host can wrap admission with its own synchronous RPC claim. */
  async dispatchAndDrive(executionId: string, eventName: string, payload: unknown,
    commit?: (admit: () => void) => void): Promise<{ woke: boolean; state?: ExecutionSnapshot | null }> {
    const next: Admission = {};
    let admission: ReturnType<PremierCellRuntime["dispatchEvent"]> | undefined;
    const admit = () => { admission = this.#admitEvent(executionId, eventName, payload, true, next); };
    if (commit) commit(admit);
    else admit();
    if (next.failed) throw next.failed.error;
    const { flush } = this.storage;
    if (admission?.completed) {
      if (flush) await this.#flushWrites();
      return { woke: true, state: admission.completed };
    }
    if (!admission?.woke && !commit) {
      if (flush) await this.#flushWrites();
      return { woke: false };
    }
    // A host may reenter the runtime between admission and returning its RPC
    // claim. Never dispatch a cached frame after a cancellation or takeover.
    const wakeCharged = !!next.prepared;
    if (next.prepared && (commit || next.prepared.cancel !== lastCancel) && !this.#currentIntent(executionId, next.prepared)) next.prepared = undefined;
    const fast = next.prepared && this.#tailDispatch(executionId, next.prepared);
    if (fast) return { woke: admission?.woke ?? false, state: await fast };
    return { woke: admission?.woke ?? false, state: await this.#startTurn(executionId, next.prepared, wakeCharged) };
  }

  /**
   * Admit independent, untimed event waits on a transactional cell. All
   * admissions commit together. Provider calls run afterwards, so a rejected
   * entry in the returned array has already consumed its event.
   */
  async dispatchWaitingBatch(
    events: readonly { executionId: string; eventName: string; payload: unknown }[],
  ): Promise<PromiseSettledResult<ExecutionSnapshot | null>[]> {
    const s = this.storage;
    const unavailable = (): never => {
      throw new Error("Batch requires independent untimed event waits on a transactional cell");
    };
    const count = rtIdxIsArray(events) ? events.length : 0;
    if (!Number.isInteger(count) || count < 1 || count > 128 || !s.nestedSavepoints ||
        !s.transactionalAlarms || s.flushAlarms) return unavailable();
    const ids = new Set<string>();
    const input: { id: string; name: string; bytes: Uint8Array }[] = [];
    for (let i = 0; i < count; i++) {
      const entry = events[i];
      if (!entry || typeof entry !== "object") return unavailable();
      const { executionId: id, eventName: name, payload } = entry;
      this.#assertResumeId(id);
      if (ids.has(id) || typeof name !== "string" || !name || name.length > MAX_EVENT_NAME_LENGTH) return unavailable();
      ids.add(id);
      const bytes = encodeSafe(payload);
      if (bytes.length > 4096 || bytes[3] !== 0) return unavailable();
      rtIdxPush(input, { id, name, bytes });
    }
    if (s.inTransaction !== false) return unavailable();
    let at: number | undefined;
    const staged = s.transactionSync(() => {
      this.assertOperational();
      if (this.#alarmWriteFailed || this.retentionMs || this.#alarmServices.size ||
          this.#alarmCooldownUntilMs > this.clock.now()) return unavailable();
      // Count all staged frames against the cell's memory limit together.
      const leases: Array<() => void> = [];
      try {
        const work = input.map(({ id, name, bytes }) => {
          if (!this.#canAdmit(id)) return unavailable();
          const next: Admission = {};
          const result = this.#admitIsolatedWait(id, name, bytes, unavailable, next, leases);
          if (next.failed) throw next.failed.error;
          if (!result || result === "ready" && !next.prepared) return unavailable();
          if (result === "ready") at ??= this.clock.now();
          return { id, result, step: next.prepared };
        });
        if (at !== undefined) s.setAlarm(at);
        return work;
      } finally {
        for (let i = 0; i < leases.length; i++) leases[i]();
      }
    });
    if (at !== undefined) this.#noteAlarm(at);
    // Earlier providers can synchronously cancel a later execution. Recheck
    // subsequent prepared intents as each takes ownership, keeping wake charge.
    let firstReady = true;
    const settled = Promise.allSettled(staged.map(async ({ id, result, step }) => {
      if (result !== "ready") return result;
      const isFirst = firstReady;
      firstReady = false;
      const valid = !!step && !this.#turnQueues.has(id) &&
        (isFirst && step.cancel === lastCancel ? true : !!this.#currentIntent(id, step));
      const prep = valid ? step : undefined;
      return (prep && this.#tailDispatch(id, prep)) ?? this.#startTurn(id, prep, true);
    }));
    // An entry that its admission completed had no turn to wait for the commit.
    return s.flush ? settled.then(async (all) => (await this.#flushWrites(), all)) : settled;
  }

  #currentIntent(executionId: string, step: PreparedStep) {
    const { row, key } = step;
    const cancel = lastCancel;
    const ok = this.storage.get(`SELECT 1 FROM _premier_fibers f JOIN _premier_executions e USING(execution_id)` +
          ` JOIN _premier_steps s USING(execution_id, fiber_id)` +
          ` WHERE execution_id=? AND f.fiber_id='root' AND f.status='READY' AND f.wait_kind='Retry'` +
          ` AND f.pc=? AND f.slots_cde=? AND e.status='RUNNING' AND e.active_generation=? AND e.replay_plan_hash=?` +
          ` AND s.step_key=? AND s.status='RUNNING' AND s.runs=1`,
          [executionId, row.pc, row.slots_cde, row.active_generation, row.replay_plan_hash, key]) && cancel === lastCancel;
    if (ok) step.cancel = cancel;
    return ok;
  }

  protected hasStepHooks(): boolean {
    return this.crashHooks.size > 0 || !!this.stepFailureHook;
  }

  #canAdmit(executionId: string) {
    return !this.#turnQueues.has(executionId) && !this.hasStepHooks()
      && !stepBarrierALS.getStore()?.inAtomicStep
      && !this.blobStore && !this.compressCheckpoints && !this.#metering && !this.#capabilityInterceptor && !this.#replayRecorder
      && !this.onLifecycleEvent && this.maxStepsPerTurn >= 2 && this.maxPendingEvents > 0;
  }

  #canPrepare(wf: CompiledWorkflow) {
    return !wf.functions?.length && !wf.exTable.length && !Number.isFinite(this.maxExecutionDurationMs) &&
      this.storage.nestedSavepoints && this.storage.transactionalAlarms && !this.storage.flushAlarms &&
      this.#alarmCooldownUntilMs <= this.clock.now();
  }

  #prepareWake(id: string, next: Admission, cancel: object, step: { label: string; pc: number },
    row: Record<string, unknown>, encoded: Uint8Array, slots?: Record<string, unknown>) {
    const generation = Number(row.active_generation);
    const key = deterministicStepKey(id, generation, "root", step.pc, Number(row.loop_iter), step.label);
    const providerKey = this.#scopedKey("idem", row.effect_scope, "root", key);
    // Preserve admission on an intent failure. The recovery alarm
    // can retry from READY without charging an attempt that never ran.
    const claim = () => {
      if (!changed(this.storage, CLAIM_STEP, [id, "root", key, providerKey, generation])) return false;
      this.storage.run(CHARGE_WAKE, [this.clock.now(), "step:" + step.label, id]);
      return true;
    };
    try {
      const claimed = this.storage.reportsChanges && !this.hasStepHooks()
        ? claim()
        : this.storage.transactionSync(claim);
      if (claimed) next.prepared = { cancel, key, providerKey, slots, row: {
        ...row, status: "RUNNING", slots_cde: encoded, total_steps: Number(row.total_steps) + 1, last_step_label: "step:" + step.label,
      } };
    } catch (error) {
      next.failed = { error };
    }
  }

  #admitEvent(executionId: string, eventName: string, payload: unknown, drive: boolean, next?: Admission): { woke: boolean; completed?: ExecutionSnapshot } {
    this.#assertResumeId(executionId);
    this.assertOperational();
    if (typeof eventName !== "string" || eventName.length === 0 || eventName.length > MAX_EVENT_NAME_LENGTH) {
      throw coded("PREMIER_E_INVALID_EVENT", `eventName must be a non-empty string of at most ${MAX_EVENT_NAME_LENGTH} characters`);
    }
    const blob = encodeSafe(payload);
    const eligible = drive && this.#canAdmit(executionId);
    let removeDeadline = false;
    let committedAlarm: number | undefined;
    const { woke, completed } = this.storage.transactionSync(() => {
      const outcome = eligible ? this.#admitIsolatedWait(executionId, eventName, blob, () => { removeDeadline = true; }, next) : undefined;
      const woke = !!outcome || this.#deliverEventInTx(executionId, eventName, blob);
      const completed = outcome === "ready" ? undefined : outcome;
      // A file-backed cell can make READY and its recovery alarm durable in
      // one commit. Only publish the deadline to live waiters after commit.
      if (woke && !completed && drive && this.storage.transactionalAlarms && !this.#turnQueues.has(executionId)) {
        const now = this.clock.now();
        if (this.#alarmCooldownUntilMs <= now) {
          this.storage.setAlarm(now);
          committedAlarm = now;
        }
      }
      return { completed, woke };
    });
    if (completed) {
      // An untimed wait had no deadline to remove. Preserve the cell's existing alarm unless this
      // completion creates a retention deadline or a service needs to recalculate its own work.
      if (removeDeadline || this.retentionMs || this.#alarmWriteFailed || this.#alarmServices.size) this.syncAlarm();
      return { woke, completed };
    }
    if (committedAlarm !== undefined) {
      this.#noteAlarm(committedAlarm);
    } else if (woke && drive && !this.#turnQueues.has(executionId) && this.#alarmCooldownUntilMs <= this.clock.now()) {
      // READY is due now. Persist that recovery wake without scanning every service
      // twice. The turn still computes the complete next deadline when it exits.
      const now = this.clock.now();
      this.storage.setAlarm(now);
      this.#noteAlarm(now);
    } else if (woke) this.#scheduleWakeup(executionId);
    return { woke };
  }

  #admitIsolatedWait(id: string, event: string, payload: Uint8Array, timed: () => void, next?: Admission,
    leases?: Array<() => void>): ExecutionSnapshot | "ready" | undefined {
    const cancel = lastCancel;
    const row = this.storage.get(TERMINAL_WAIT, [id, id, this.jurisdiction, event]);
    if (!row || Number(row.total_steps) >= this.maxExecutionSteps || typeof row.last_step_label !== "string" || !row.last_step_label.startsWith("waitEvent:")) return;
    if (row.wake_at_ms != null) {
      if (Number(row.wake_at_ms) <= this.clock.now()) return;
      timed();
    }
    const wf = this.#workflowFor(row);
    if (!wf || row.replay_plan_hash !== replayHashOf(wf)) return;
    const tail = wf.terminalSteps?.[Number(row.pc)];
    let step = wf.dispatchSteps?.[Number(row.pc)];
    const generation = Number(row.active_generation);
    const raw = row.slots_cde instanceof Uint8Array ? row.slots_cde : new Uint8Array(row.slots_cde as ArrayBuffer);
    const slot = row.res_slot;
    if (raw[3] !== 0 || payload[3] !== 0 || raw.length + payload.length > 4096) return;
    // A SQL NULL alone cannot prove that this build discards the event.
    if (slot === null) {
      if (!next || step?.eventSlot !== null || tail) return;
    } else if (typeof slot !== "string" || slot.length > 128 || !slot || slot in Object.prototype) return;
    if (tail && (!tail.label || tail.eventSlot !== slot || tail.resultSlot.length > 128 || tail.resultSlot in Object.prototype)) return;
    if (!tail && (wf.functions?.length || Number.isFinite(this.maxExecutionDurationMs))) return;
    let encoded: Uint8Array;
    let slots: Record<string, unknown>;
    let result: unknown;
    // The decoded records are disjoint. Combining <=4 KiB of inputs, <=4 KiB
    // of result and two <=128-character keys needs <10 KiB, at most 9
    // levels and <10k nodes. Reserve that upper bound for the entire operation.
    // If the host cannot grant it, the driver leases the exact sizes as usual.
    try {
      const release = this.#acquireMemoryLease(id, 10 * 1024);
      try {
        slots = cdeDecode(raw, "STORAGE_LOCAL") as Record<string, unknown>;
        if (slot !== null) slots[slot] = cdeDecode(payload, "STORAGE_LOCAL");
        if (!smallRecord(slots)) return;
        if (tail) {
          if (Object.keys(slots).some(k => k !== tail.resultSlot && !tail.cleared.includes(k))) return;
          result = tail.run(slots);
          if (!smallRecord(result)) return;
          encoded = encodeSafe(result);
        } else {
          // Prove the update cannot invoke coercion or throw. Persist the
          // original operands. The switch performs the assignment on both
          // the prepared turn and a cold retry of the same intent.
          const update = next && !step && wf.guardedDispatchSteps?.[Number(row.pc)];
          if (update && update.check(slots, Object.getOwnPropertyDescriptor, Number.isFinite)) step = update;
          // No workflow callback runs inside event admission.
          encoded = this.#encFor(id, slots, "checkpoint");
        }
        if (encoded.length > 4096 || encoded[3] !== 0) return;
      } finally {
        if (leases) rtIdxPush(leases, release);
        else release();
      }
    } catch (error) {
      if (this.#isFatal(error)) throw error;
      return;
    }
    if (!tail) {
      if (next && step?.eventSlot === slot && step.label && this.#canPrepare(wf)) {
        this.#prepareWake(id, next, cancel, step, row, encoded, slots);
      }
      // A cold recovery at this PC must reuse the existing charge, just like a retry.
      if (!changed(this.storage, RESUME_ROOT, [next?.prepared ? "Retry" : null, next?.prepared ? step!.label : null, encoded, id])) {
        if (next?.prepared) throw new Error("Root changed during step admission");
        return;
      }
      this.storage.run(CONSUMED_EVENT, [id, event, generation, payload]);
      return "ready";
    }
    const key = deterministicStepKey(id, generation, "root", tail.pc, Number(row.loop_iter), tail.label);
    // Keep the ordinary driver's generation duration limit, including time spent evaluating.
    if (this.clock.now() - Number(row.generation_started_at_ms ?? row.created_at_ms) > this.maxExecutionDurationMs) return;
    const providerKey = this.#scopedKey("idem", row.effect_scope, "root", key);
    // The guarded evaluator is pure. On a conflict the driver must use the
    // persisted receipt, so do not consume the event until the insert wins.
    if (!changed(this.storage, TERMINAL_RECEIPT, [id, key, providerKey, encoded, generation])) return;
    this.storage.run(CONSUMED_EVENT, [id, event, generation, payload]);
    this.storage.run(COMPLETE_EXECUTION, [encoded, this.clock.now(), "step:" + tail.label, id]);
    this.storage.run(COMPLETE_ROOT, [tail.pc, EMPTY_SLOTS, id]);
    return {
      executionId: id, durableName: wf.name, status: "COMPLETED", activeGeneration: generation,
      wakeCount: Number(row.wake_count) + 1, result, error: undefined, pc: tail.pc, waitKind: null, wakeAtMs: null,
    };
  }

  requestCancel(executionId: string, opts?: { force?: boolean }): void {
    this.#assertResumeId(executionId);
    this.assertOperational();
    lastCancel = {};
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
      // ADR-0014: cancel any waiting durable child fibers in the join tree atomically.
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLED', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id != 'root' AND status IN ('READY', 'WAITING')${NOT_CLEANING}`,
        [executionId, executionId, "root.%"],
      );
      abort = true;
    });
    // The step or model call in flight sees its signal abort; what it does with that is up to it.
    if (abort) {
      this.#turnAborts.get(executionId)?.abort(new Error("Cancelled"));
      this.#scheduleWakeup(executionId);
    }
  }

  /**
   * Return the execution to COMPENSATING so operators can redrive a dead-lettered rollback.
   * A storage failure can exhaust the turn budget before an undo even leaves PENDING.
   */
  retryFailedCompensations(executionId: string): number {
    this.#assertResumeId(executionId);
    this.assertOperational();
    let reset = 0;
    this.storage.transactionSync(() => {
      const exec = this.storage.get(`SELECT status, error_cde, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
      const activeGen = Number(exec.active_generation ?? 1);
      const count = this.storage.get(
        `SELECT SUM(status = 'FAILED') AS failed, SUM(status = 'PENDING' AND generation = ?) AS pending FROM _premier_compensations WHERE execution_id = ?`,
        [activeGen, executionId],
      );
      const pending = Number(count?.pending ?? 0);
      reset = Number(count?.failed ?? 0) + (exec.status === "FAILED" ? pending : 0);
      if (reset === 0) return;
      const fib = this.storage.get(`SELECT status, unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      // A blocked rollback that was cancelled stopped at the undo that failed, so the ones before it are still due.
      const rollback = exec.status === "FAILED" || fib?.status === "COMPENSATING" || (exec.status === "CANCELLED" && pending > 0);
      // Outside a rollback, and in an ended generation, only the undo of a losing branch can have failed. It says nothing
      // about the execution itself.
      this.storage.run(
        `UPDATE _premier_compensations SET status = CASE WHEN generation = ? THEN ? ELSE 'LOSER' END, attempts = 0, error_cde = NULL WHERE execution_id = ? AND status = 'FAILED'`,
        [activeGen, rollback ? "PENDING" : "LOSER", executionId],
      );
      if (!rollback) return;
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
    if (reset > 0) this.#scheduleWakeup(executionId);
    return reset;
  }

  /** Whether the stored unwind chain holds a cancellation (`t === 4`) whose finally block is still running. */
  #cancelInFinally(at: Record<string, unknown>, wf: CompiledWorkflow | undefined, compatible: boolean): boolean {
    if (at.unwind_cde == null) return false;
    try {
      if (wf && compatible && !wf.functions?.length) {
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
    this.#execReplayRecorders.delete(executionId);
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
        rtIdxConcat(params, [limit]),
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
    const execution = this.storage.get(SELECT_EXECUTION, [executionId]);
    if (!execution) return null;
    const rows = (sql: string) => this.storage.all(sql, [executionId]);
    return {
      execution,
      fiber: this.storage.get(SELECT_ROOT, [executionId]) ?? null,
      steps: rows(`SELECT * FROM _premier_steps WHERE execution_id = ? ORDER BY step_key`),
      compensations: rows(`SELECT * FROM _premier_compensations WHERE execution_id = ? ORDER BY comp_seq`),
      events: rows(`SELECT * FROM _premier_events WHERE execution_id = ? ORDER BY event_seq`),
      aiLedger: rows(`SELECT * FROM _premier_ai_ledger WHERE execution_id = ? ORDER BY created_at_ms, entry_id`),
    };
  }

  /** Delete channel log entries created before `olderThanMs` (batched). Returns how many rows were deleted. */
  pruneChannelLog(olderThanMs: number, limit = 1000): number {
    this.assertOperational();
    const seqs = this.storage
      .all(`SELECT seq FROM _premier_channel_log WHERE created_at_ms < ? ORDER BY created_at_ms, seq LIMIT ?`, [olderThanMs, limit])
      .map((r) => r.seq);
    if (!seqs.length) return 0;
    this.storage.transactionSync(() => {
      for (const seq of seqs) this.storage.run(`DELETE FROM _premier_channel_log WHERE seq = ?`, [seq]);
    });
    return seqs.length;
  }

  /** Delete up to `limit` terminal executions older than `olderThanMs`, preserving unresolved refunds and redrivable failures. */
  pruneTerminalExecutions(olderThanMs: number, limit = 100): number {
    this.assertOperational();
    const ids = this.storage
      .all(
        `SELECT execution_id FROM _premier_executions e WHERE ${PRUNABLE_EXECUTION_SQL} AND updated_at_ms < ? ORDER BY updated_at_ms, execution_id LIMIT ?`,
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
    if (this.spilloverEncryption) {
      this.#releaseEncryptedBlobRefs(blobs);
    } else {
      for (const k of new Set(blobs)) if ((this.#pinnedBlobs.get(k) ?? 0) === 0) this.#deleteBlob(k);
    }
    return ids.length;
  }

  /** `pruneTerminalExecutions`, resolving once their spilled checkpoints and any orphaned ledger blobs are deleted from the blob store too. */
  async pruneTerminalExecutionsAsync(olderThanMs: number, limit = 100): Promise<number> {
    const n = this.pruneTerminalExecutions(olderThanMs, limit);
    await this.#reapOrphanBlobs();
    await this.flushPendingDeletions();
    if (this.storage.flush) await this.#flushWrites();
    return n;
  }

  /** `getExecutionState`, with a spilled result read back from the blob store. */
  async getExecutionStateAsync(executionId: string): Promise<ExecutionSnapshot | null> {
    const snapshot = this.#readSnapshot(executionId);
    if (this.storage.flush) await this.#flushWrites();
    return this.#hydrateState(snapshot);
  }

  async #hydrateState(snapshot: StoredSnapshot | null): Promise<ExecutionSnapshot | null> {
    if (!snapshot?.result) return snapshot;
    const raw = snapshot.result;
    const result = isSpilloverPointer(raw) || isDeflatedEnvelope(raw)
      ? await this.#load(snapshot.executionId, raw)
      : decodeSafe(raw);
    return { ...snapshot, result };
  }

  getExecutionState(executionId: string): ExecutionSnapshot | null {
    const snapshot = this.#readSnapshot(executionId);
    return snapshot?.result ? { ...snapshot, result: decodeSafe(snapshot.result) } : snapshot;
  }

  #readSnapshot(executionId: string): StoredSnapshot | null {
    const row = this.storage.get(
      `SELECT e.durable_name, e.status, e.active_generation, e.wake_count, e.result_cde, e.error_cde,` +
              ` f.pc, f.wait_kind, f.wake_at_ms` +
       ` FROM _premier_executions e LEFT JOIN _premier_fibers f ON f.execution_id = e.execution_id AND f.fiber_id = 'root'` +
       ` WHERE e.execution_id = ?`,
      [executionId],
    );
    return row ? this.#snapshotFromRow(executionId, row) : null;
  }

  #snapshotFromRow(executionId: string, row: Record<string, unknown>): StoredSnapshot {
    return {
      executionId,
      durableName: String(row.durable_name),
      status: String(row.status),
      activeGeneration: Number(row.active_generation),
      wakeCount: Number(row.wake_count),
      result: (row.result_cde as ArrayLike<number> | null) ?? undefined,
      error: row.error_cde
        ? (decodeSafe(row.error_cde as ArrayLike<number>) as ExecutionSnapshot["error"])
        : undefined,
      pc: Number(row.pc ?? 0),
      waitKind: (row.wait_kind as string | null) ?? null,
      wakeAtMs: row.wake_at_ms != null ? Number(row.wake_at_ms) : null,
    };
  }

  /**
   * Run the execution until it parks or ends, or until `maxStepsPerTurn` steps ran (then it is due again at once).
   * Turns for one execution run one at a time, whoever calls.
   */
  driveTurn(executionId: string): Promise<ExecutionSnapshot | null> {
    return this.#startTurn(executionId);
  }

  /** Whether a turn, or the undo of a late race loser, is running or queued for the execution. */
  isDriving(executionId: string): boolean {
    return this.#turnQueues.has(executionId);
  }

  /**
   * Whether a branch step with a compensation is running in this process. It turns false only after an undo that the
   * call owes and no turn would run is queued (`isDriving`).
   */
  undoable(): boolean {
    return this.#undoable > 0;
  }

  #rememberTurn(executionId: string, exec: Record<string, unknown>): void {
    this.#turnMeta.set(executionId, {
      workflow: String(exec.durable_name),
      generation: Number(exec.active_generation),
      effectScope: exec.effect_scope == null ? undefined : String(exec.effect_scope),
      ...(exec.traceparent ? { traceparent: String(exec.traceparent) } : {}),
    });
  }

  #tailDispatch(executionId: string, prepared: PreparedStep): Promise<ExecutionSnapshot | null> | undefined {
    if (prepared.cancel !== lastCancel || this.#turnQueues.has(executionId) || !prepared.slots || this.hasStepHooks() ||
        this.blobStore || this.compressCheckpoints || this.onLifecycleEvent ||
        this.#metering || this.#capabilityInterceptor || this.#replayRecorder ||
        this.storage.flushAlarms || !this.storage.transactionalAlarms) return;
    const wf = this.#workflowFor(prepared.row);
    if (!wf) return;
    const stepFn = wf.step;
    prepared.stepFn = stepFn;
    const pc = Number(prepared.row.pc);
    if (!wf.ordinaryTailV1?.(stepFn, pc) || ((wf.pureTailCapturesV1?.(stepFn, pc) ?? 0) & 3) !== 3) return;
    const row = prepared.row;
    const frame: CompiledFrame = {
      $pc: pc,
      $loop: Number(row.loop_iter),
      $rng: Number(row.rng_seq),
      $resSlot: null,
      $comp: null,
      s: prepared.slots,
    };
    const outcome = Reflect.apply(stepFn, wf, [frame, DIRECT_STEP, undefined, false]);
    const op = outcome.kind === "SUSPEND" ? outcome.op : undefined;
    if (!(op instanceof DurableOp) || op.kind !== "step" || !outcome.returnClears || !frame.$resSlot ||
        Object.keys(frame.s).some((k) => k !== frame.$resSlot && !outcome.returnClears!.includes(k))) {
      prepared.slots = undefined;
      return;
    }
    let resultBlob: Uint8Array;
    try {
      const val = (op.payload as { run: () => unknown }).run();
      if (typeof (val as { then?: unknown } | null)?.then === "function") throw 0;
      resultBlob = this.#enc(val);
    } catch {
      prepared.slots = undefined;
      return;
    }
    try {
      const info: TurnInfo = { yielded: false, keepRetryAt: false };
      const done = this.#finishRoot(executionId, frame, resultBlob, EMPTY_SLOTS, info, () => {
        this.storage.run(COMPLETE_STEP, [resultBlob, executionId, prepared.key]);
      }, true);
      if (!done) return this.#startTurn(executionId, undefined, true);
      if (!info.alarmReconciled) {
        this.assertOperational();
        this.#writeNextAlarm(false);
      }
      const state = { ...done, result: decodeSafe(resultBlob) };
      return this.storage.flush ? this.#flushWrites().then(() => state) : Promise.resolve(state);
    } catch (err) {
      if (!this.#isFatal(err)) {
        this.#turnFailed(executionId, err);
        this.syncAlarm();
      }
      return Promise.reject(err);
    }
  }

  #startTurn(executionId: string, prepared?: PreparedStep, wakeCharged = false): Promise<ExecutionSnapshot | null> {
    this.#assertResumeId(executionId);
    try {
      this.assertOperational();
    } catch (err) {
      return Promise.reject(err);
    }
    if (prepared && this.#turnQueues.has(executionId)) prepared = undefined;
    return this.#enqueue(executionId, () => {
      const info: TurnInfo = { yielded: false, keepRetryAt: false, prepared, wakeCharged };
      const ac = new AbortController();
      this.#turnAborts.set(executionId, ac);
      this.#yielded.delete(executionId);
      // What the execution's rows point to now: a turn that supersedes one of them (a newer frame, a continueAsNew) frees its blob.
      const refs = this.blobStore ? this.#spillRefs(executionId) : undefined;
      const deferStart = !this.onLifecycleEvent && !this.storage.flushAlarms;
      const execRow = deferStart ? undefined : this.storage.get(`SELECT status, durable_name, traceparent, active_generation, effect_scope FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      let before = execRow?.status;
      if (execRow) this.#rememberTurn(executionId, execRow);
      const started = performance.now();
      this.#emit("turn_start", executionId);
      const begin = (status: unknown) => {
        before = status;
        // A completed root can still have a detached refund to replay after eviction.
        if (before === "RUNNING" || before === "BLOCKED" || (TERMINAL.has(String(before)) && this.storage.get(HAS_LOSER, [executionId]))) {
          this.#turnRecoveryAt.set(executionId, this.#armTurnRecovery());
        }
      };
      const drive = async () => {
        // Without lifecycle observers or buffered alarm writes, the first
        // transaction supplies the same status before any provider can run.
        if (deferStart) info.begin = begin;
        else {
          begin(before);
          if (this.storage.flushAlarms && this.#turnRecoveryAt.has(executionId)) await this.#flushAlarmWrites();
        }
        return this.#driveTurn(executionId, info, ac.signal);
      };
      return drive()
        .finally(() => void this.#turnAborts.delete(executionId))
        .then(
          async (state) => {
            const durationMs = performance.now() - started;
            // An observer acts on what it hears, so the outcome is durable first.
            if (this.storage.flush && this.onLifecycleEvent) await this.#flushWrites();
            this.#emit("turn_end", executionId, { durationMs, status: state?.status });
            if (state && state.status !== before && TERMINAL.has(state.status)) {
              this.#emit(`execution_${state.status.toLowerCase()}` as PremierLifecycleEventType, executionId, { durationMs, status: state.status, ...(state.error ? { error: { name: String(state.error.name ?? "Error"), message: String(state.error.message ?? ""), code: state.error.code }, code: state.error.code } : {}) });
            }
            this.#turnMeta.delete(executionId);
            this.#unpinTurnBlobs(executionId);
            if (refs) await this.#collect(executionId, refs);
            return state;
          },
          async (err) => {
            // An injected crash is the process dying: nothing runs after it. Any other failed turn still frees what it spilled.
            this.#unpinTurnBlobs(executionId);
            if (!isCrash(err) && !this.#lost) {
              const errCode = codeOf(err);
              this.#emit("turn_end", executionId, { durationMs: performance.now() - started, status: "error", code: errCode == null ? undefined : this.#scrub(String(errCode)) });
              this.#turnMeta.delete(executionId);
              if (refs) await this.#collect(executionId, refs).catch((e) => console.error("Premier: spilled checkpoint collection failed", e));
            } else {
              this.#turnMeta.delete(executionId);
            }
            throw err;
          },
        )
        .then(
          (state) => {
            this.#turnRecoveryAt.delete(executionId);
            if (this.#lost) throw this.#lost.error;
            // A turn that yielded or parked a compensation backoff keeps the retry time it set.
            if (info.yielded) this.#yielded.add(executionId);
            if (info.yielded || info.keepRetryAt) {
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0 WHERE execution_id = ?`, [executionId]);
            } else if (state?.status !== "COMPLETED" || before === "COMPLETED") {
              this.storage.run(`UPDATE _premier_executions SET drive_failures = 0, retry_at_ms = NULL WHERE execution_id = ? AND retry_at_ms IS NOT NULL`, [executionId]);
            }
            // ADR-0023 §2.1 + P1-5: synchronously enqueue any coalesced `bufferOne` fire (never blocking A's turn or skipping syncAlarm).
            let bufferedIds: string[] = [];
            if (state && state.status !== before && TERMINAL.has(state.status)) {
              if (info.alarmReconciled) return state;
              if (!this.storage.transactionalAlarms) {
                const at = this.#simpleWake(executionId);
                if (at !== undefined) {
                  this.#publishAlarm(at);
                  return state;
                }
              }
              if (this.#metering) {
                this.#metering.flushToOutbox({
                  executionId,
                  enqueueOutbox: (topic, payload, idemKey) => {
                    this.outbox.enqueueInTx(executionId, {
                      idempotencyKey: idemKey,
                      targetKind: "event",
                      targetRef: topic,
                      payload,
                    });
                  },
                });
              }
              try {
                bufferedIds = this.schedules.onExecutionTerminal(executionId);
              } catch (err) {
                console.error(`Premier: failed to launch buffered schedule after "${executionId}" ended`, err);
              }
            }
            this.assertOperational();
            this.#writeNextAlarm(!!state?.waitKind);
            for (const nextId of bufferedIds) {
              void this.driveTurn(nextId).catch((err) => {
                if (!isCrash(err) && !this.#lost) console.error(`Premier: buffered scheduled run "${nextId}" failed`, err);
              });
            }
            return state;
          },
          (err) => {
            this.#turnRecoveryAt.delete(executionId);
            if (!this.#isFatal(err)) {
              if (codeOf(err) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") {
                // Transient isolate/DO memory pressure (ADR-0015/0021): defer with 250-1000 ms jitter without counting as a turn failure.
                const jitter = 250 + Math.floor(Math.random() * 750);
                this.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`, [
                  this.clock.now() + jitter,
                  executionId,
                ]);
                this.#yielded.add(executionId);
              } else {
                this.#turnFailed(executionId, err);
              }
              this.syncAlarm();
              // The error is a result too: the caller must find the retry it scheduled.
              if (this.storage.flush) return this.#flushWrites().then(() => { throw err; });
            }
            throw this.#lost ? this.#lost.error : err;
          },
        )
        // After the retry bookkeeping: a blob-store read that fails here is the caller's error, not a failed turn.
        .then((state) => this.storage.flush ? this.#flushWrites().then(() => this.#hydrateState(state)) : this.#hydrateState(state));
    }, !!prepared);
  }

  // Alarm selection skips queued executions. Recheck a racing wake once the last turn leaves.
  #scheduleWakeup(executionId: string): void {
    if (this.#turnQueues.has(executionId)) this.#pendingWakeups.add(executionId);
    else this.syncAlarm();
  }

  /** Run `work` after everything already queued for the execution, and before anything queued later. */
  async #enqueue<T>(executionId: string, work: () => Promise<T>, immediate = false): Promise<T> {
    const previous = this.#turnQueues.get(executionId);
    // Publish ownership before entering a prepared turn. No microtask may
    // separate admission and dispatch. Other callers wait even on failure.
    const tail = Promise.withResolvers<void>();
    this.#turnQueues.set(executionId, tail.promise);
    try {
      if (previous || !immediate) await previous;
      return await work();
    } finally {
      tail.resolve();
      if (this.#turnQueues.get(executionId) === tail.promise) {
        this.#turnQueues.delete(executionId);
        // Until the queue drained this execution was excluded from deadline selection.
        for (const notify of this.#alarmWaiters) notify();
        if (this.#pendingWakeups.delete(executionId) && this.isOperational()) this.syncAlarm();
      }
    }
  }

  /**
   * What a cold start has to look at once, with nothing calling in: executions whose turn or rollback the eviction cut
   * off (not parked, not ended, no turn of this isolate running them), and blocked ones, because a cold start is the
   * one moment the loaded build can have changed. One whose turn threw is not here: it waits for its retry time.
   */
  #recoveryPlans(): string {
    return sha256HexSync(JSON.stringify([
      [...this.#byReplayHash].map(([key, workflow]) => [key, workflow.bundleHash]),
      [...this.#upgradeLenses.keys()],
    ]));
  }

  #interrupted(limit: number): { id: string; blocked: boolean }[] {
    if (this.#recoveryAfter === null) return [];
    if (this.#recoveryAfter === undefined) {
      // Cold eviction between pages must not starve IDs behind a blocked
      // prefix. Revisit that prefix when the available builds change.
      const saved = this.storage.kv.get(RECOVERY_CURSOR_KEY) as { plans: string; after: string } | undefined;
      this.#recoveryAfter = typeof saved?.after === "string" && saved.plans === this.#recoveryPlans() ? saved.after : "";
    }
    // READY and rolling-back roots are already in DUE_SQL. Only these cold-only
    // candidates need a cursor, since a missing plan can leave its ID blocked.
    return this.storage
      .all(
        `SELECT execution_id AS id, 1 AS blocked FROM _premier_executions` +
          ` WHERE status = 'BLOCKED' AND execution_id > ? AND retry_at_ms IS NULL` +
         ` UNION` +
         ` SELECT c.execution_id, 0 FROM _premier_compensations c INDEXED BY idx_comp_loser` +
          ` CROSS JOIN _premier_executions e ON e.execution_id = c.execution_id` +
          ` WHERE c.status = 'LOSER' AND c.execution_id > ? AND e.status IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED') AND e.retry_at_ms IS NULL` +
         ` ORDER BY id LIMIT ?`,
        [this.#recoveryAfter, this.#loserAfter, limit],
      )
      .map((r) => ({ id: String(r.id), blocked: r.blocked === 1 }));
  }

  /**
   * Set the cell's one alarm to the earliest pending wake of any execution, or clear it when there is none. A Durable
   * Object has a single alarm and the last `setAlarm` wins, so this is the only place that sets it: it runs after every
   * turn, at the end of `alarm()` and at a cold start. Until the first alarm of a cold start, a cut-off turn is due now.
   * A blocked execution has no wake time: only a cold start looks at it again.
   */
  syncAlarm(): void {
    this.assertOperational();
    this.#writeNextAlarm();
  }

  /** Register on every cold start. Call syncAlarm after changing the service's persisted deadlines. */
  registerAlarmService(service: AlarmService): () => void {
    if (this.#alarmServices.has(service)) throw new Error("Alarm service already registered");
    const state = { retry: 0, wake: 0, failures: 0 };
    this.#alarmServices.set(service, state);
    if (this.isOperational()) this.syncAlarm();
    return () => {
      if (this.#alarmServices.get(service) === state) {
        this.#alarmServices.delete(service);
        if (this.isOperational()) this.syncAlarm();
      }
    };
  }

  #serviceDue(service: AlarmService, state: { retry: number; wake: number; failures: number }, now: number): number | null {
    if (state.wake) {
      if (state.wake <= now) state.wake = now + 30_000;
      return state.wake;
    }
    if (state.retry > now) return state.retry;
    try {
      const due = service.nextDueMs();
      if (due === null || (Number.isSafeInteger(due) && due >= 0)) {
        state.failures = 0;
        return due;
      }
    } catch (e) {
      if (isCrash(e)) throw e;
    }
    const delay = Math.min(300_000, 5000 * 2 ** Math.min(state.failures++, 6));
    console.error("Premier alarm service deadline unavailable, retrying in %d ms", delay);
    return state.retry = now + delay;
  }

  // Keep ordinary recovery independent of the undo table while no terminal work is old enough.
  // Once the first deadline arrives, only eligible rows can reschedule GC.
  #firstRetentionDeadline(): number | null {
    const oldest = this.storage.get(
      `SELECT MIN(updated_at_ms) AS t FROM _premier_executions e WHERE ${RETENTION_TERMINAL_SQL}`,
    )?.t;
    return oldest == null ? null : Number(oldest) + this.retentionMs + 1;
  }

  /** Use the fiber status index before joining the execution table on idle cells. */
  hasRunnableFibers(): boolean {
    return !!this.storage.get(RUNNABLE);
  }

  // A number means the next timed wait, null means idle. Unknown or live
  // sources require the ordinary scheduler, including detached effects.
  #simpleWake(finishing?: string, skipOpCheck = false): number | null | undefined {
    const active = this.#driver?.turnRecoveryAt;
    if (this.blobStore || this.#metering || this.#outboxDispatcher || this.#alarmServices.size ||
        (active?.size && !(active.size === 1 && finishing && active.has(finishing))) || this.#driver?.dispatchingCompensable?.size ||
        this.#limiters?.nextSoftFlushMs() != null || this.#alarmCooldownUntilMs) return;
    if (finishing) {
      if (this.retentionMs) return;
      if (!skipOpCheck) this.assertOperational();
      // A first completion without a startup scan can use the smaller
      // empty-cell probe. A RUNNING sibling may just be waiting for input.
      if (!this.#probedDeadlines && !this.storage.get(AFTER_TERMINAL)) return null;
    }
    // Reuse the same indexed check on startup, park and completion. An
    // untimed sibling alone must not force an extra alarm deletion commit.
    this.#probedDeadlines = true;
    const t = this.storage.get(SIMPLE_WAKE, [Number.MAX_SAFE_INTEGER, this.retentionMs])?.t;
    return t == null ? t : Number(t);
  }

  #writeNextAlarm(parked = false): void {
    if (parked || !this.#driver) {
      const at = this.#simpleWake();
      if (at !== undefined) return this.#publishAlarm(at);
    }
    const now = this.clock.now();
    // Only the earliest eligible row from each deadline index can set the alarm.
    // Keep filtering inside LIMIT so a retry still overrides its fiber's wake.
    const snapshot = this.storage.get(`SELECT` +
      ` (SELECT MIN(t) FROM (` +
        ` SELECT t FROM (${DUE_RETRY} ORDER BY t LIMIT 1)` +
        ` UNION ALL ${FIRST_WAKE}` +
        ` UNION ALL SELECT MIN(due_at_ms) FROM _premier_timers WHERE fired = 0)) AS timed,` +
      ` EXISTS (SELECT 1 FROM _premier_generations WHERE state = 'REAPING') AS reaping,` +
      ` ${FLOW_DEADLINES_SQL}`, [
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
      now,
    ]);
    const next = snapshot?.timed;
    const queueSize = this.#turnQueues.size;
    const hasReady = this.hasRunnableFibers() && this.storage
      .all(
        `SELECT f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL LIMIT ?`,
        [queueSize + 1],
      )
      .some((r) => !this.#turnQueues.has(String(r.id)));
    // A live turn can already have written a LOSER intent for a provider that is
    // still replying. Its recovery deadline below is authoritative. Check past
    // busy IDs without materializing an unbounded list of cold work.
    const probe = Math.min(RECOVERY_BATCH_SIZE, queueSize + this.#dispatchingCompensable.size + 1);
    const hasInterrupted = !hasReady && this.#interrupted(probe).some(row => {
      if (this.#turnQueues.has(row.id)) return false;
      // A losing branch can outlive its root turn. The dispatch entry lasts
      // until the provider returns, or disappears on the next cold start.
      if (!row.blocked) {
        for (const key of this.#dispatchingCompensable.keys()) {
          if (key.startsWith(row.id + "\0")) return false;
        }
      }
      return true;
    });
    let at: number | null = hasReady || hasInterrupted ? now : next == null ? null : Number(next);
    if (next != null && at !== null) at = Math.min(at, Number(next));
    if (this.retentionMs > 0) {
      let gcAt = this.#firstRetentionDeadline();
      if (gcAt !== null && gcAt <= now) {
        const oldest = this.storage.get(
          `SELECT MIN(updated_at_ms) AS t FROM _premier_executions e WHERE ${PRUNABLE_EXECUTION_SQL}`,
        )?.t;
        gcAt = oldest == null ? null : Number(oldest) + this.retentionMs + 1;
      }
      if (gcAt !== null) at = at === null ? gcAt : Math.min(at, gcAt);
    }
    if (this.blobStore) {
      const orphan = this.storage.get(
        `SELECT 1 AS found FROM _premier_blobs b WHERE NOT EXISTS (SELECT 1 FROM _premier_executions e WHERE e.execution_id = b.execution_id) LIMIT 1`,
      );
      if (orphan) {
        const reapAt = now + 60_000;
        at = at === null ? reapAt : Math.min(at, reapAt);
      }
      const nextBlobGc = this.storage.get(
        `SELECT MIN(gc_after) AS t FROM _premier_blob_refs WHERE state IN ('PENDING', 'DELETING') AND gc_after IS NOT NULL`,
      )?.t;
      if (nextBlobGc != null) {
        const gcAt = Number(nextBlobGc);
        at = at === null ? gcAt : Math.min(at, gcAt);
      }
    }
    for (const due of [snapshot?.reaping ? now : null, snapshot?.scheduled, snapshot?.lease, this.limiters.nextSoftFlushMs()]) {
      if (due != null) at = at === null ? Number(due) : Math.min(at, Number(due));
    }
    if (this.#outboxDispatcher) {
      const outboxDue = this.outbox.nextDueMs();
      if (outboxDue !== null) at = at === null ? outboxDue : Math.min(at, outboxDue);
    }
    const meterDue = this.#metering?.nextFlushDueMs() ?? null;
    for (const [service, state] of this.#alarmServices) {
      const due = this.#serviceDue(service, state, now);
      if (due !== null) at = at === null ? due : Math.min(at, due);
    }
    if (meterDue !== null) at = at === null ? meterDue : Math.min(at, meterDue);
    // The READY query excludes live turns. A concurrent turn finishing must not clear their
    // only recovery wake or slide it forward on every recalculation.
    // A race may finish while a losing provider still has a request in flight.
    // Advance an expired deadline only, so an active provider cannot cause an alarm spin.
    for (const pending of [this.#turnRecoveryAt, this.#dispatchingCompensable]) {
      for (const [key, deadline] of pending) {
        const wake = deadline > now ? deadline : now + 30_000;
        if (wake !== deadline) pending.set(key, wake);
        at = at === null ? wake : Math.min(at, wake);
      }
    }
    if (this.#alarmCooldownUntilMs > now && at !== null && at < this.#alarmCooldownUntilMs) {
      at = this.#alarmCooldownUntilMs;
    }
    this.#publishAlarm(at);
  }

  #noteAlarm(at: number | null): void {
    this.#lastAlarmAtMs = at;
    // An in-flight alarm may be sleeping on a provider with no previous deadline.
    for (const notify of this.#alarmWaiters) notify();
  }

  #publishAlarm(at: number | null): void {
    this.#noteAlarm(at);
    this.#storeAlarm(at);
  }

  #storeAlarm(at: number | null): void {
    if (at === null) this.storage.deleteAlarm?.();
    else this.storage.setAlarm(at);
  }

  async #flushAlarmWrites(): Promise<void> {
    try {
      await this.storage.flushAlarms?.();
      this.#alarmWriteFailed = false;
    } catch (err) {
      this.#alarmWriteFailed = true;
      throw err;
    }
  }

  /**
   * Resolves once every alarm write issued so far has reached the platform (a no-op on a synchronous storage), and every
   * commit too if the storage makes them durable later (ADR-0031). On such a storage the host awaits this after a
   * synchronous call (`startExecution`, `deliverEvent`, `dispatchEvent`, `requestCancel`, `getExecutionState` and the
   * like) before it tells anyone what that call returned.
   */
  async flushAlarms(): Promise<void> {
    await this.#flushAlarmWrites();
    await this.flushPendingDeletions();
    if (this.storage.flush) await this.#flushWrites();
  }

  /**
   * What the Durable Object's `alarm()` does: drive every execution whose wake or retry time has come, then re-arm.
   * Returns how many turns it drove. They run side by side, at most `maxConcurrentAlarmTurns` at once (each execution
   * still one turn at a time), so a slow step holds back only its own execution. One that throws does not stop the
   * others; `#turnFailed` says when it is tried again. One that yields at `maxStepsPerTurn` waits for the next alarm.
   */
  async alarm(): Promise<number> {
    this.assertOperational();
    const alarmStartNow = this.clock.now();
    this.#lastAlarmAtMs = null;
    // ADR-0015 §2.4: Alarm spin-loop cooldown guard.
    if (this.#alarmCooldownUntilMs > alarmStartNow) {
      this.syncAlarm();
      await this.flushAlarms();
      return 0;
    }
    // ADR-0023 (P1-3, P1-4): synchronously pump due schedules/debounce/throttle and reap expired leases BEFORE driveDue(),
    // so every launched workflow and woken fair-queue waiter runs side-by-side concurrently in the alarm's drive loop.
    const schedFired = this.schedules.pumpSchedules();
    const reaped = this.limiters.reapExpiredLeases();
    const flushedSoft = this.limiters.flushSoftRateLimits(false);

    const running = new Set<Promise<void>>();
    /** Yielded during this alarm: due again at once, but left to the next alarm so this one ends. */
    const deferred = new Set<string>();
    const failed = new Set<string>();
    const page = this.#interrupted(RECOVERY_BATCH_SIZE);
    const backlog = page.map(row => row.id);
    const recoveryPlans = page.length === RECOVERY_BATCH_SIZE ? this.#recoveryPlans() : null;
    /** Turns this alarm launched (already in `running`) or already waits on: one waiter per busy execution. */
    const mine = new Set<string>();
    let active = 0;
    let driven = schedFired + reaped.reapedPermits + reaped.expiredWaiters + flushedSoft;
    let progressed = driven;
    let crashed: unknown;
    const max = this.maxConcurrentAlarmTurns;
    // A deadline notification can arrive between queue cleanup and the alarm's
    // completion handler. Keep ownership through yield/crash bookkeeping.
    const candidate = (id: string): boolean => !mine.has(id) && !this.#turnQueues.has(id) && !deferred.has(id);
    // Limit executions, not fibers. A busy or deferred fan-out can otherwise
    // fill every slot with its timers and hide unrelated due executions.
    const dueRows = (bound: number, limit: number) =>
      this.storage.all(`SELECT MIN(t) AS t, id FROM (${DUE_SQL}) GROUP BY id ORDER BY t, id LIMIT ?`, [bound, bound, limit + this.#turnQueues.size + deferred.size + mine.size]);
    const launch = (id: string): void => {
      driven++;
      active++;
      mine.add(id);
      const turn: Promise<void> = this.driveTurn(id)
        .then(
          () => {
            progressed++;
            if (this.#yielded.delete(id)) deferred.add(id);
          },
          (err) => {
            if (this.#isFatal(err)) crashed ??= err;
            else if (codeOf(err) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") {
              // Defer ONLY this contended execution so smaller due executions can still run in this alarm tick.
              deferred.add(id);
            } else {
              // Exhausting the retry budget schedules rollback immediately. Allow
              // that turn, but bound failures even if retry bookkeeping itself broke.
              if (failed.has(id)) deferred.add(id);
              failed.add(id);
              console.error(`Premier alarm: execution "${id}" could not be driven`, err);
            }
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
      const waiting = backlog.splice(0).filter(candidate);
      while (waiting.length && active < max) launch(waiting.shift()!);
      backlog.push(...waiting);
    };
    // Give each due service one turn. Persist a recovery wake before permitting external I/O.
    for (const [service, state] of this.#alarmServices) {
      const due = this.#serviceDue(service, state, alarmStartNow);
      if (state.wake || due === null || due > alarmStartNow) continue;
      state.wake = alarmStartNow + 30_000;
      const turn = Promise.resolve().then(async () => {
        this.syncAlarm();
        await this.flushAlarms();
        this.assertOperational();
        const count = await service.pump();
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid work count");
        driven += count;
        progressed += count;
        state.retry = 0;
      }).catch(err => {
        if (isCrash(err) || this.#lost) crashed ??= err;
        else {
          state.retry = this.clock.now() + 5_000;
          console.error("Premier alarm service failed, retrying in 5s");
        }
      }).finally(() => {
        state.wake = 0;
        running.delete(turn);
      });
      running.add(turn);
    }
    // Run outbox dispatch INSIDE `running` so while a slow webhook is open, `while (running.size)` keeps driving
    // any workflows, schedules, or lease reaps that become due in the meantime (N2 + P1-4, zero unhandled rejections).
    if (this.#outboxDispatcher) {
      const send = this.#outboxDispatcher;
      // Checked per message: the pump reads whatever is committed by then, not what was durable when it was started.
      const dispatcher: OutboxDispatcher = this.storage.flush
        ? (item, signal) => this.#flushWrites().then(() => send(item, signal))
        : send;
      const outboxTurn: Promise<void> = this.outbox
        .pumpOutbox(dispatcher)
        .then(
          (ob) => {
            const moved = ob.delivered + ob.retried + ob.deadLettered;
            driven += moved;
            progressed += moved;
          },
          (err) => {
            if (isCrash(err) || this.#lost) crashed ??= err;
            else console.error("Premier alarm: outbox pump failed", err);
          },
        )
        .finally(() => {
          running.delete(outboxTurn);
        });
      running.add(outboxTurn);
    }
    driveDue();
    // The platform delivers no second alarm while this one is open. So while a slow step or webhook keeps it open,
    // whatever comes due meanwhile (executions, schedules, leases) is driven from here instead of waiting.
    while (running.size && !crashed) {
      const nowLoop = this.clock.now();
      const nextExec = dueRows(Number.MAX_SAFE_INTEGER, 1).find((r) => candidate(String(r.id)))?.t;
      const nextSched = this.schedules.nextDueMs();
      const nextLease = this.limiters.nextDueMs();
      let nextDue: number | null = nextExec != null && active < max ? Number(nextExec) : null;
      if (nextSched !== null) nextDue = nextDue === null ? nextSched : Math.min(nextDue, nextSched);
      if (nextLease !== null) nextDue = nextDue === null ? nextLease : Math.min(nextDue, nextLease);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const racers: Promise<void>[] = [...running];
      if (nextDue !== null) {
        racers.push(new Promise((wake) => (timer = setTimeout(wake, Math.min(Math.max(0, nextDue - nowLoop), 0x7fffffff)))));
      }
      let notify!: () => void;
      racers.push(new Promise<void>(resolve => { notify = resolve; }));
      this.#alarmWaiters.add(notify);
      try {
        await Promise.race(racers);
      } finally {
        this.#alarmWaiters.delete(notify);
        clearTimeout(timer);
      }
      if (!crashed) {
        const moreSched = this.schedules.pumpSchedules();
        const moreReap = this.limiters.reapExpiredLeases();
        const moreWork = moreSched + moreReap.reapedPermits + moreReap.expiredWaiters;
        driven += moreWork;
        progressed += moreWork;
        driveDue();
      }
    }
    if (crashed) throw crashed;
    // A failed tick retries the same page. Only advance after all its turns
    // settle. The final syncAlarm will arm another tick if a page remains.
    if (this.#recoveryAfter !== null) {
      const savedAfter = this.#recoveryAfter;
      for (const row of page) {
        if (row.blocked) this.#recoveryAfter = row.id;
        else this.#loserAfter = row.id;
      }
      // A full final page has no following alarm to clear a leftover cursor.
      if (recoveryPlans && this.#interrupted(1).length) {
        if (this.#recoveryAfter) this.storage.kv.put(RECOVERY_CURSOR_KEY, { plans: recoveryPlans, after: this.#recoveryAfter });
      } else {
        if (savedAfter) this.storage.kv.delete(RECOVERY_CURSOR_KEY);
        this.#recoveryAfter = null;
      }
    }
    // Persist sweep watermark in _premier_meta so cold-starting DOs still sweep expired inbox & idle GCRA buckets every 5m (P1-8).
    const sweepNow = this.clock.now();
    const metaSweep = this.storage.get(`SELECT value FROM _premier_meta WHERE key = 'last_flow_sweep_ms'`);
    const lastSweep = metaSweep ? Number(metaSweep.value) : this.#lastFlowSweepMs;
    if (!metaSweep) {
      this.storage.run(`INSERT OR IGNORE INTO _premier_meta (key, value) VALUES ('last_flow_sweep_ms', ?)`, [String(sweepNow)]);
    } else if (sweepNow - lastSweep >= 300_000) {
      this.#lastFlowSweepMs = sweepNow;
      this.storage.run(`UPDATE _premier_meta SET value = ? WHERE key = 'last_flow_sweep_ms'`, [String(sweepNow)]);
      this.outbox.pruneExpiredInbox(1000);
      this.limiters.sweepIdleRateLimits();
    }
    if (this.#metering) {
      const meterDue = this.#metering.nextFlushDueMs();
      if (meterDue !== null && this.clock.now() >= meterDue) {
        const flushed = this.#metering.flushToOutbox({
          enqueueOutbox: (topic, payload, idemKey) => {
            this.outbox.enqueueInTx(this.doId, {
              idempotencyKey: idemKey,
              targetKind: "event",
              targetRef: topic,
              payload,
            });
          },
        });
        if (flushed) {
          driven++;
          progressed++;
        }
      }
    }
    if (this.retentionMs > 0) {
      const now = this.clock.now();
      const due = this.#firstRetentionDeadline();
      if (due !== null && due <= now) this.pruneTerminalExecutions(now - this.retentionMs);
      else this.pruneChannelLog(now - this.retentionMs);
    }
    const reapRes = await this.reapGenerationsChunk(REAP_CHUNK_LIMIT);
    driven += reapRes.compactedGenerations > 0 ? reapRes.compactedGenerations : reapRes.deletedRows > 0 ? 1 : 0;
    progressed += reapRes.deletedRows + reapRes.compactedGenerations;
    if (this.blobStore) await this.#reapOrphanBlobs();

    // ADR-0015 §2.4: Track zero-progress alarms inside a 60s sliding window; trip exponential cooldown (1s..5m) if exceeded.
    const finishNow = this.clock.now();
    if (progressed === 0) {
      const times = this.#zeroProgressAlarmTimes;
      times.push(finishNow);
      const cutoff = finishNow - 60_000;
      while (times.length && times[0] < cutoff) {
        times.shift();
      }
      if (times.length > this.alarmSpinLimit) {
        const cooldownMs = Math.min(1_000 * 2 ** this.#alarmSpinStreak, 300_000);
        this.#alarmSpinStreak++;
        this.#alarmCooldownUntilMs = finishNow + cooldownMs;
        this.#emit("dead_letter", this.doId, {
          reason: "alarm_spin_loop",
          code: "PREMIER_E_CIRCUIT_BREAKER_ALARM_SPIN",
          status: "COOLDOWN",
        });
      }
    } else {
      this.#alarmSpinStreak = 0;
      this.#alarmCooldownUntilMs = 0;
    }

    this.syncAlarm();
    await this.flushAlarms();
    return driven;
  }

  /**
   * Alarm Pump P2 (ADR-0020 §2.4): incrementally chunk-delete `REAPING` generation rows (`LIMIT 500`/tick)
   * from `_premier_steps`, non-LOSER `_premier_compensations`, and ONLY `consumed = 1` `_premier_events`,
   * atomically decrementing `_premier_blob_refs`, emitting `premier.compacted`, and running incremental vacuum.
   */
  async reapGenerationsChunk(limit: number = REAP_CHUNK_LIMIT): Promise<{ deletedRows: number; compactedGenerations: number }> {
    this.assertOperational();
    const chunkCap = Math.max(1, Math.floor(limit));
    const reaping = this.storage.all(
      `SELECT execution_id, generation, archive_key, replay_key FROM _premier_generations WHERE state = 'REAPING' ORDER BY execution_id ASC, generation ASC LIMIT 16`,
    );
    if (reaping.length === 0) return { deletedRows: 0, compactedGenerations: 0 };

    let totalDeleted = 0;
    let compactedGenerations = 0;
    let remainingBudget = chunkCap;
    const now = this.clock.now();

    for (let i = 0; i < reaping.length && remainingBudget > 0; i++) {
      const row = reaping[i];
      const execId = String(row.execution_id);
      const gen = Number(row.generation);
      const archiveKey = row.archive_key != null ? String(row.archive_key) : null;
      const replayKey = row.replay_key != null ? String(row.replay_key) : null;
      let budget = remainingBudget;
      let deletedHere = 0;
      let finishedGen = false;
      const reapedCandidates = new Set<string>();
      const recordMaybeSpill = (blob: unknown): void => {
        if (blob && typeof blob === "object" && "length" in blob) {
          const key = extractSpilloverKey(blob as ArrayLike<number>, undefined);
          if (key) reapedCandidates.add(key);
        }
      };

      this.storage.transactionSync(() => {
        if (budget > 0) {
          const stepKeys = this.storage.all(
            `SELECT fiber_id, step_key, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND generation = ? LIMIT ?`,
            [execId, gen, budget],
          );
          for (let si = 0; si < stepKeys.length; si++) {
            recordMaybeSpill(stepKeys[si].result_cde);
            recordMaybeSpill(stepKeys[si].error_cde);
            this.storage.run(
              `DELETE FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [execId, String(stepKeys[si].fiber_id), String(stepKeys[si].step_key)],
            );
          }
          deletedHere += stepKeys.length;
          budget -= stepKeys.length;
        }
        if (budget > 0) {
          const compSeqs = this.storage.all(
            `SELECT comp_seq, args_cde, captures_cde FROM _premier_compensations WHERE execution_id = ? AND generation = ? AND status != 'LOSER' LIMIT ?`,
            [execId, gen, budget],
          );
          for (let ci = 0; ci < compSeqs.length; ci++) {
            recordMaybeSpill(compSeqs[ci].args_cde);
            recordMaybeSpill(compSeqs[ci].captures_cde);
            this.storage.run(`DELETE FROM _premier_compensations WHERE comp_seq = ?`, [Number(compSeqs[ci].comp_seq)]);
          }
          deletedHere += compSeqs.length;
          budget -= compSeqs.length;
        }
        if (budget > 0) {
          const evSeqs = this.storage.all(
            `SELECT event_seq, payload_cde FROM _premier_events WHERE execution_id = ? AND visible_gen <= ? AND consumed = 1 LIMIT ?`,
            [execId, gen, budget],
          );
          for (let ei = 0; ei < evSeqs.length; ei++) {
            recordMaybeSpill(evSeqs[ei].payload_cde);
            this.storage.run(`DELETE FROM _premier_events WHERE event_seq = ?`, [Number(evSeqs[ei].event_seq)]);
          }
          deletedHere += evSeqs.length;
          budget -= evSeqs.length;
        }

        const remSteps = this.storage.get(`SELECT 1 AS f FROM _premier_steps WHERE execution_id = ? AND generation = ? LIMIT 1`, [execId, gen]);
        const remComps = this.storage.get(
          `SELECT 1 AS f FROM _premier_compensations WHERE execution_id = ? AND generation = ? AND status != 'LOSER' LIMIT 1`,
          [execId, gen],
        );
        const remEvs = this.storage.get(
          `SELECT 1 AS f FROM _premier_events WHERE execution_id = ? AND visible_gen <= ? AND consumed = 1 LIMIT 1`,
          [execId, gen],
        );
        if (!remSteps && !remComps && !remEvs) {
          this.storage.run(
            `UPDATE _premier_generations SET state = 'ARCHIVED', reaped_at_ms = ? WHERE execution_id = ? AND generation = ? AND state = 'REAPING'`,
            [now, execId, gen],
          );
          finishedGen = true;
        }
      });

      totalDeleted += deletedHere;
      remainingBudget = Math.max(0, remainingBudget - deletedHere);
      if (deletedHere > 0) {
        await this.#collect(execId, reapedCandidates);
      }
      if (this.storage.flush) await this.#flushWrites();
      if (finishedGen) {
        compactedGenerations++;
        this.#emit("premier.compacted", execId, { generation: gen + 1, archiveKey, replayKey });
        if (this.#channelHub) {
          try {
            this.#channelHub.publish(
              `execution:${execId}`,
              { type: "premier.compacted", generation: gen + 1, archiveKey, replayKey },
            );
          } catch {}
        }
      }
    }

    if (totalDeleted > 0) {
      try {
        const fl = this.storage.get(`PRAGMA freelist_count`);
        const freelistCount = Number(fl?.freelist_count ?? 0);
        if (freelistCount > 512) {
          this.storage.exec(`PRAGMA incremental_vacuum(128)`);
        }
      } catch {
        // Cloudflare DO SQLite disables PRAGMA; ignore cleanly on workerd.
      }
    }

    return { deletedRows: totalDeleted, compactedGenerations };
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
        this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
        this.#execReplayRecorders.delete(executionId);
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
  #startRollback(executionId: string, unwindBlob: Uint8Array, releaseChildEvents = false): void {
    this.#continueAsNewUnwind.delete(executionId);
    if (releaseChildEvents) {
      this.#releaseAndDeleteChildFibers(executionId, `fiber_id != 'root'`, []);
    } else {
      this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
    }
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
      `execution "${executionId}" of "${wf.name}" paused. Load replay hash ${String(stored)} to resume (loaded ${loaded}).`,
    );
    return false;
  }

  #isCancelling(executionId: string): boolean {
    const cur = this.storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
    return cur?.status === "CANCELLING" || cur?.pending_comp === "CANCEL";
  }

  /** Commit the prepared checkpoint unless cancellation won during storage. */
  #resume(executionId: string, slotsBlob: Uint8Array): boolean {
    return changed(this.storage, RESUME_ROOT, [null, null, slotsBlob, executionId]);
  }

  /** Puts a wait's resume value into the frame and stores (spills) the frame `#resume` then commits. */
  #resumeBlob(executionId: string, frame: CompiledFrame, value: unknown): Promise<Uint8Array> {
    if (frame.$resSlot) {
      frame.s[frame.$resSlot] = value;
      frame.$resSlot = null;
    }
    return this.#store(executionId, frame.s, "checkpoint");
  }

  async #saveCall(executionId: string, frame: CompiledFrame): Promise<void> {
    const slots = await this.#store(executionId, frame.s, "checkpoint");
    const pending = await this.#encodePendingComp(executionId, frame.$comp);
    const unwind = frame.$unwind ? encodeSafe(frame.$unwind) : null;
    this.storage.transactionSync(() => {
      if (this.#isCancelling(executionId)) return;
      this.storage.run(
        `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, pending_comp = ?, unwind_cde = ?, slots_cde = ?, wait_kind = NULL, wait_label = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [frame.$pc, frame.$loop, frame.$rng, pending, unwind, slots, executionId],
      );
    });
  }

  async #returnCall(executionId: string, frame: CompiledFrame, value: unknown): Promise<void> {
    restoreCaller(frame);
    if (frame.$resSlot) frame.s[frame.$resSlot] = value;
    await this.#saveCall(executionId, frame);
  }

  /**
   * A turn. State or a return value that no checkpoint can hold would fail every later turn the same way, so it ends
   * the execution instead: whatever the failed write was part of is rolled back with it, and the rollback runs.
   */
  async #driveTurn(executionId: string, info: TurnInfo, signal: AbortSignal): Promise<StoredSnapshot | null> {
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

  // The provider has already returned. Keep its receipt when a checkpoint
  // statement aborts, but never publish a checkpoint before the outer commit.
  #commitCheckpoint<T>(receipt: (() => void) | undefined, checkpoint: () => T): T {
    if (!receipt) return this.storage.transactionSync(checkpoint);
    const outcome = this.storage.transactionSync(() => {
      receipt();
      try {
        return { value: this.storage.transactionSync(checkpoint) };
      } catch (error) {
        return { error };
      }
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  }

  #writeRootFrame(executionId: string, frame: CompiledFrame, comp: string | null, blob: Uint8Array, retry?: string): void {
    // Child deletion and the parent checkpoint must survive or roll back together.
    this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
    this.storage.run(
      `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, wait_kind = ?, wait_label = ?, pending_comp = CASE WHEN status = 'CANCELLING' THEN pending_comp ELSE ? END, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
      [frame.$pc, frame.$loop, frame.$rng, retry ? "Retry" : null, retry ?? null, comp, blob, executionId],
    );
  }

  #finishRoot(executionId: string, frame: CompiledFrame, resultBlob: Uint8Array, slotsBlob: Uint8Array, info: TurnInfo, receipt?: () => void, skipOpCheck = false): StoredSnapshot | undefined {
    let alarm: number | null | undefined;
    const completed = this.#commitCheckpoint(receipt, () => {
      const root = changed(this.storage,
        FINISH_ROOT,
        [frame.$pc, frame.$loop, frame.$rng, slotsBlob, executionId],
      );
      if (!root) return;
      const saved = this.storage.get(
        FINISH_EXECUTION,
        [resultBlob, this.clock.now(), executionId],
      );
      if (!saved) throw new Error("Missing execution while committing root");
      // Replace the recovery wake with the live deadline in the same commit.
      // Publish it to this isolate only after the transaction succeeds.
      if (this.storage.transactionalAlarms && !this.onLifecycleEvent) {
        alarm = this.#simpleWake(executionId, skipOpCheck);
        if (alarm !== undefined) this.#storeAlarm(alarm);
      }
      return { ...saved, pc: frame.$pc, wait_kind: null, wake_at_ms: null, result_cde: resultBlob };
    });
    if (!completed) return;
    if (alarm !== undefined) {
      this.#turnRecoveryAt.delete(executionId);
      this.#noteAlarm(alarm);
      info.alarmReconciled = true;
    }
    this.#execReplayRecorders.delete(executionId);
    return this.#snapshotFromRow(executionId, completed);
  }

  async #turn(executionId: string, info: TurnInfo, signal: AbortSignal): Promise<StoredSnapshot | null> {
    // A turn cut off between a block and its flush leaves nothing behind: that block runs again from its checkpoint.
    this.#deferredRollbacks.delete(executionId);
    const turnSecrets = new Set<string>();
    this.#turnSecrets.set(executionId, turnSecrets);
    try {
    let firstPass = !info.wakeCharged;
    let stepsInTurn = 0;
    let asked = false;
    while (true) {
      // What runs after a cancellation is cleanup. It gets a signal of its own, which only `abandon` still aborts.
      if (signal.aborted && !this.#lost) {
        const cleanup = new AbortController();
        this.#turnAborts.set(executionId, cleanup);
        signal = cleanup.signal;
      }
      // Every pass of this loop starts from what is stored, so the turn can stop at any pass: past the cap it yields
      // and the execution is due again at once, leaving the isolate to other executions and other alarms.
      let exec: Record<string, unknown> | undefined;
      let fib: Record<string, unknown> | undefined;
      const prepared = info.prepared;
      info.prepared = undefined;
      if (prepared) {
        exec = prepared.row;
        fib = { pc: exec.pc, loop_iter: exec.loop_iter, rng_seq: exec.rng_seq, slots_cde: exec.slots_cde, status: "READY" };
        firstPass = false;
      } else this.storage.transactionSync(() => {
        // Count a wake exactly once, reading that same version of the row.
        exec = firstPass
          ? this.storage.get(
              `UPDATE _premier_executions SET wake_count = wake_count + 1, bill_turns_delta = bill_turns_delta + 1, updated_at_ms = ? WHERE execution_id = ? RETURNING *`,
              [this.clock.now(), executionId],
            )
          : this.storage.get(SELECT_EXECUTION, [executionId]);
        firstPass = false;
        fib = this.storage.get(SELECT_ROOT, [executionId]);
      });
      if (info.begin) {
        const begin = info.begin;
        info.begin = undefined;
        begin(exec?.status);
      }
      if (!exec || !fib || TERMINAL.has(String(exec.status))) {
        // A race loser that committed after its run ended, and that a crash kept from being undone: undo it now if its build matches.
        const done = exec ? this.#workflowFor(exec) : undefined;
        if (done && exec && replayHashOf(done) === (exec.replay_plan_hash ?? replayHashOf(done))) {
          await this.#runCompensations(executionId, done, `status = 'LOSER'`, [], new Set());
        }
        return this.#readSnapshot(executionId);
      }
      this.#rememberTurn(executionId, exec);
      // Checked after the terminal statuses, so an execution that just ended is never marked as yielded.
      if (++stepsInTurn > this.maxStepsPerTurn) {
        this.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`, [this.clock.now(), executionId]);
        info.yielded = true;
        return this.#readSnapshot(executionId);
      }
      const root = this.#workflowFor(exec);
      if (!root) {
        // Like a build that cannot read the frame: nothing runs, and a build that has the workflow again carries on.
        this.#block(
          executionId,
          "WorkflowNotRegisteredError",
          "PREMIER_E_WORKFLOW_NOT_REGISTERED",
          `execution "${executionId}" paused. Register workflow "${String(exec.durable_name)}" to resume.`,
        );
        return this.#readSnapshot(executionId);
      }
      let wf: CompiledWorkflow = root;
      const upgradeStatus = exec.replay_plan_hash === replayHashOf(wf) ? "matched"
        : await this.#tryUpgradeFrame(executionId, exec, fib, wf);
      if (upgradeStatus === "upgraded") {
        stepsInTurn--;
        continue;
      }
      if (upgradeStatus === "failed") return this.#readSnapshot(executionId);
      if (!this.#frameLayoutMatches(executionId, exec, wf)) return this.#readSnapshot(executionId);

      // Before the frame is read: a rollback needs only the compensation rows, and it is what a frame that cannot be read ends in.
      if (fib.status === "COMPENSATING") {
        if (exec.retry_at_ms != null && Number(exec.retry_at_ms) > this.clock.now()) {
          info.keepRetryAt = true;
          return this.#readSnapshot(executionId);
        }
        const backedOff = await this.#rollback(executionId, wf, decodeSafe(fib.unwind_cde as ArrayLike<number>) as Unwind);
        if (backedOff) {
          info.keepRetryAt = true;
          return this.#readSnapshot(executionId);
        }
        continue;
      }

      // ADR-0021 §2.2: fail-closed jurisdiction enforcement on resume too (prevents resuming an EU execution on a global cell).
      if (exec.jurisdiction != null && normalizeJurisdiction(String(exec.jurisdiction)) !== this.jurisdiction) {
        this.#block(
          executionId,
          "JurisdictionMismatchError",
          "PREMIER_E_JURISDICTION_MISMATCH",
          `execution "${executionId}" belongs to jurisdiction "${String(exec.jurisdiction)}", which does not match this cell's jurisdiction "${this.jurisdiction}"`,
        );
        return this.#readSnapshot(executionId);
      }

      // A detached loser can outlive its winner's turn. Its rollback must not depend
      // on an unrelated event ever arriving for the waiting root.
      if (!prepared && stepsInTurn === 1 && this.storage.get(HAS_LOSER, [executionId])) {
        await this.#runCompensations(executionId, wf, "status = 'LOSER'", [], new Set());
      }

      // ADR-0015 §2.4: Execution generation duration circuit breaker (reset by continueAsNew for eternal actors).
      const genStartedAt = Number(exec.generation_started_at_ms ?? exec.created_at_ms);
      if (
        Number.isFinite(this.maxExecutionDurationMs) &&
        fib.status !== "CANCELLING" &&
        fib.pending_comp !== "CANCEL" &&
        this.clock.now() - genStartedAt > this.maxExecutionDurationMs &&
        // What a crash cut off is settled first: only its answer tells what the rollback has to undo.
        !this.#cutOff(executionId, "root").length
      ) {
        const recorded: RecordedError = {
          name: "CircuitBreakerError",
          code: "PREMIER_E_CIRCUIT_BREAKER_DURATION",
          message: `PREMIER_E_CIRCUIT_BREAKER_DURATION: execution "${executionId}" exceeded maxExecutionDurationMs (${this.maxExecutionDurationMs}ms)`,
        };
        this.storage.transactionSync(() => this.#startRollback(executionId, failedWith(recorded)));
        this.#emit("dead_letter", executionId, { reason: "circuit_breaker_duration", code: recorded.code, error: recorded });
        continue;
      }

      const reads = frameReads(executionId, this.instanceEpoch);
      try {
      // Unflagged inline frames already contain the complete CDE envelope.
      // Reserve the same bytes as hydration and keep the lease until turn exit.
      const bytes = fib.slots_cde as ArrayLike<number>;
      const { raw: slotsRaw, release } = bytes instanceof Uint8Array && bytes[3] === 0
        ? { raw: bytes, release: this.#acquireMemoryLease(executionId, bytes.byteLength) }
        : await this.#hydrate(executionId, bytes);
      rtIdxPush(reads.releases, release);
      const slots = prepared?.slots ?? this.#dec(slotsRaw) as Record<string, unknown>;
      const pendingCompRaw = fib.pending_comp == null ? null
        : await frameReadsALS.run(reads, () => this.#decodePendingComp(executionId, fib!.pending_comp));
      const frame: CompiledFrame = {
        $pc: Number(fib.pc),
        $loop: Number(fib.loop_iter),
        $rng: Number(fib.rng_seq),
        $resSlot: (fib.res_slot as string | null) ?? null,
        $comp: pendingCompRaw,
        s: slots,
      };
      if (root.functions?.length) {
        frame.$root = root;
        wf = activeFunction(frame);
      }

      const activeGen = Number(exec.active_generation);
      // Restore durable `t: 5` continueAsNew unwind guard across eviction/park/resume (ADR-0020 §2.1).
      if (frame.$comp?.t === 5) {
        this.#continueAsNewUnwind.add(executionId);
      } else {
        this.#continueAsNewUnwind.delete(executionId);
      }

      // Every unwind move is written to storage and the loop carries on from there, so an eviction resumes it.
      const cancelling = fib.status === "CANCELLING" || fib.pending_comp === "CANCEL";
      const standsThere = fib.wait_kind === "Sleep" || fib.wait_kind === "WaitEvent";
      // A crash can have cut off what a cancel would have found in flight, and the provider may have done it. So the
      // operation is entered once more, as one that is over: it asks again for what has an undo and starts nothing.
      const cutOff = fib.status === "CANCELLING" && !asked && !standsThere ? this.#cutOff(executionId, "root") : [];
      if (cutOff.length) {
        asked = true;
        signal = AbortSignal.abort(new Error("Cancelled"));
      } else if (cancelling) {
        if (root.functions) {
          const cleanup = await frameReadsALS.run(reads, () => this.#drainCalls(executionId, root, activeGen, "root."));
          if (cleanup) {
            this.storage.run("UPDATE _premier_fibers SET status='WAITING', wake_at_ms=? WHERE execution_id=? AND fiber_id='root'",
              [cleanup.wakeAtMs ?? null, executionId]);
            return this.#readSnapshot(executionId);
          }
        }
        // ADR-0014: clear any cancelled/parked child fibers before unwinding so timers and spilled waitEvent blobs are released.
        this.storage.transactionSync(() => {
          this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
        });
        // Only a sleep or an event wait stores the frame where the workflow stands. Otherwise the frame is the last
        // checkpoint and a step after it may have run (it is in backoff, or its turn was cut): advance a copy to that
        // operation, and adopt it unless it is in the `finally` of a block the stored frame is in: that one runs whole.
        if (!standsThere) {
          const ahead: CompiledFrame = { ...frame, s: this.#dec(slotsRaw) as Record<string, unknown> };
          try {
            this.#runInTurnToken(executionId, () => wf.step(ahead, this.#makeDurableCtx(executionId, ahead, activeGen), undefined, false));
          } catch {
            // the cancellation outranks what the workflow threw on the way
          }
          await this.#flushDeferredRollbacks(executionId);
          if (!this.#entersFinally(wf, frame.$pc, ahead.$pc)) Object.assign(frame, ahead);
        }
        await this.#unwind(executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
        continue;
      }

      // A wait ends in one transaction that also stores what the workflow resumes with, so the frame in
      // storage is always enough to continue from. A WaitEvent fiber is READY once deliverEvent woke it.
      if (fib.wait_kind === "WaitEvent") {
        const eventName = String(fib.wait_event);
        const capLocked = fib.wait_event_token_hash != null;
        // A capability-gated WaitEvent fiber MUST NOT consume any event until its own evt_cap_ token has been verified & cleared!
        const peek = capLocked ? undefined : this.#nextEvent(executionId, eventName, activeGen, "root", reads);
        if (!peek) {
          if (this.#isCancelling(executionId)) continue;
          if (fib.wake_at_ms == null || this.clock.now() < Number(fib.wake_at_ms)) return this.#readSnapshot(executionId);
          // Clear any stale capability hash on timeout so a subsequent waitEvent after catch{} is not locked!
          this.storage.run(
            `UPDATE _premier_fibers SET wait_event_token_hash = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
            [executionId],
          );
          const err = Object.assign(new Error(`Timeout waiting for event "${eventName}"`), { code: "PREMIER_E_WAIT_TIMEOUT" });
          await this.#unwind(executionId, wf, frame, { t: 2, error: err });
          continue;
        }
        const resumed = await this.#resumeBlob(executionId, frame, peek.payload);
        const consumed = this.storage.transactionSync(() => {
          if (!this.#resume(executionId, resumed)) return false;
          this.#consumeEvent(peek.eventSeq);
          return true;
        });
        if (!consumed) continue;
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      } else if (fib.status === "WAITING" && fib.wait_kind === "Join") {
        // ADR-0014: parent parked in a combinator join (all/allSettled/race/any/map/retry). Wake when any child timer/retry
        // is due or any waiting child fiber has a matching unconsumed event; keep wait_kind='Join' until writeFrame/#unwind so
        // both alarm and deliverEvent wake paths behave identically and circuit breakers never double-count across a crash.
        const wakeAt = fib.wake_at_ms != null ? Number(fib.wake_at_ms) : null;
        if (!this.#hasDueChild(executionId, activeGen, wakeAt)) return this.#readSnapshot(executionId);
        if (!this.storage.get(
          `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status != 'CANCELLING' AND pending_comp IS NOT 'CANCEL' RETURNING pc`, [executionId],
        )) continue;
      } else if (fib.status === "WAITING") {
        // Sleep, or the backoff before a step's next attempt.
        if (fib.wake_at_ms != null && this.clock.now() < Number(fib.wake_at_ms)) return this.#readSnapshot(executionId);
        const resumed = await this.#resumeBlob(executionId, frame, undefined);
        if (!this.#resume(executionId, resumed)) continue;
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      }

      let outcome: ReturnType<CompiledWorkflow["step"]>;
      const createdOps: DurableOp[] = [];
      const prevTracker = this.#opTracker;
      this.#opTracker = createdOps;
      try {
        // Bind the proof to the exact function we invoke. A host may have
        // decorated the switch or retained a descriptor from an older build.
        const step = prepared?.slots && wf.ordinaryTailV1 && (prepared.stepFn ?? wf.step);
        if (step && wf.ordinaryTailV1!(step, frame.$pc)) {
          outcome = Reflect.apply(step, wf, [frame, DIRECT_STEP, undefined, false]);
          prepared.unchanged = true;
        } else {
          const ctx = this.#makeDurableCtx(executionId, frame, activeGen);
          outcome = this.#runInTurnToken(executionId, () => step
            ? Reflect.apply(step, wf, [frame, ctx, undefined, false])
            : wf.step(frame, ctx, undefined, false));
        }
      } catch (err) {
        this.#opTracker = prevTracker;
        const skipFinally = Boolean(
          err &&
            typeof err === "object" &&
            ((err as { $skipFinallyForContinueAsNew?: unknown }).$skipFinallyForContinueAsNew === true ||
              (err as { code?: unknown }).code === "PREMIER_E_PENDING_COMPENSATIONS"),
        );
        if (skipFinally) {
          this.#continueAsNewUnwind.delete(executionId);
          frame.$comp = null;
        }
        await this.#flushDeferredRollbacks(executionId);
        await this.#unwind(executionId, wf, frame, { t: 2, error: err }, false, skipFinally);
        continue;
      } finally {
        this.#opTracker = prevTracker;
      }
      if (this.#deferredRollbacks.has(executionId)) await this.#flushDeferredRollbacks(executionId);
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
              for (const slot of Object.keys(frame.s)) if (slot !== CALLERS && !outerRegion.finally_live.includes(slot)) delete frame.s[slot];
            }
            frame.$comp = comp;
            frame.$pc = outerRegion.finally_pc;
            const compEncoded = await this.#encodePendingComp(executionId, comp, true);
            const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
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
          if (callers(frame)) {
            await this.#returnCall(executionId, frame, comp.v);
            continue;
          }
          // Pending `return v` from inside try/catch completes now after all enclosing finally blocks!
          const resultBlob = await this.#store(executionId, comp.v, "workflow return", true);
          const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
          const completed = this.#finishRoot(executionId, frame, resultBlob, slotsBlob, info);
          if (!completed) continue;
          return completed;
        }
        if (comp && comp.t === 2 && typeof comp.target === "number") {
          frame.$pc = comp.target;
        } else if (currentRegion) {
          frame.$pc = currentRegion.after_finally_pc;
        }
        // Preserve `t: 5` continueAsNew unwind marker if `frame.$pc` is STILL inside an outer `finally` block!
        const stillInOuterFinally =
          comp?.t === 5 &&
          table.some(
            (r) => r !== currentRegion && r.finally_pc != null && frame.$pc >= r.finally_pc && frame.$pc < r.after_finally_pc,
          );
        let nextPendingComp: string | null = null;
        if (stillInOuterFinally) {
          frame.$comp = { t: 5 };
          nextPendingComp = await this.#encodePendingComp(executionId, { t: 5 }, true);
        } else if (comp?.t === 5) {
          this.#continueAsNewUnwind.delete(executionId);
        }
        const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
        this.storage.transactionSync(() => {
          if (this.#isCancelling(executionId)) return;
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, nextPendingComp, slotsBlob, executionId],
          );
        });
        continue;
      }

      const handleSpillBreaker = async (err: unknown): Promise<boolean> => {
        const c = codeOf(err);
        if (c === "PREMIER_E_CIRCUIT_BREAKER_SPILL") {
          const breaker = err as Error & { code: string };
          this.#emit("dead_letter", executionId, {
            reason: "circuit_breaker_spill",
            code: breaker.code,
            error: { name: breaker.name, message: breaker.message, code: breaker.code },
          });
          await this.#unwind(executionId, wf, frame, { t: 2, error: breaker });
          return true;
        }
        return false;
      };

      if (outcome.kind === "RETURN") {
        if (callers(frame)) {
          await this.#returnCall(executionId, frame, outcome.value);
          continue;
        }
        let resultBlob: Uint8Array;
        let slotsBlob: Uint8Array;
        try {
          resultBlob = await this.#store(executionId, outcome.value, "workflow return");
          slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
        } catch (err) {
          if (await handleSpillBreaker(err)) continue;
          throw err;
        }
        const completed = this.#finishRoot(executionId, frame, resultBlob, slotsBlob, info);
        if (!completed) continue;
        return completed;
      }

      if (outcome.kind === "CONTINUE_AS_NEW") {
        if (callers(frame)) {
          await this.#unwind(executionId, wf, frame, { t: 2, error: new IllegalStateError("continueAsNew requires the root frame") });
          continue;
        }
        let canRes: { ok: true } | { ok: false; error: Error };
        try {
          canRes = await this.#continueAsNew(executionId, wf, frame, activeGen, outcome.input, outcome.opts);
        } catch (err) {
          if (await handleSpillBreaker(err)) continue;
          throw err;
        }
        if (!canRes.ok) {
          await this.#unwind(executionId, wf, frame, { t: 2, error: canRes.error });
        }
        continue;
      }

      if (outcome.kind === "SUSPEND") {
        // The recovery clock and alarm can reenter after the frame was loaded.
        if (prepared && prepared.cancel !== lastCancel && !this.#currentIntent(executionId, prepared)) {
          stepsInTurn--;
          continue;
        }
        const op = outcome.op;
        if (!(op instanceof DurableOp)) {
          throw new PremierUncompiledFrameError(`Expected cold DurableOp at PC ${frame.$pc}`);
        }
        // Not the operation that was cut off: the next pass cancels.
        if (cutOff.length && !cutOff.some((f) => op.kind === "step" ? f === "root" : f.startsWith(`root.${op.kind}`))) continue;
        // ADR-0015 §2.4: Per-execution total steps & consecutive identical step-label spin-loop circuit breakers.
        // Skip re-counting when re-entering an already-running step on retry backoff or a parked combinator join!
        // A hook or process exit may interrupt a step after the charge but
        // before the next frame. A repeated label alone is not a receipt.
        const label = (op.payload as { label?: string } | null)?.label;
        const isRetryReentry = !!prepared || cutOff.length > 0 || fib.wait_kind === "Retry" || fib.wait_kind === "Join" ||
          (stepsInTurn === 1 && op.kind === "step" && label && exec.last_step_label === "step:" + label &&
            this.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=? AND fiber_id='root' AND step_key=?",
              [executionId, deterministicStepKey(executionId, activeGen, "root", frame.$pc, frame.$loop, label)]));
        let charge: unknown[] | undefined;
        if (!isRetryReentry) {
          const plan = this.#stepCharge(executionId, exec, op);
          if (plan instanceof Error) {
            await this.#unwind(executionId, wf, frame, { t: 2, error: plan });
            continue;
          }
          if (plan) {
            // Simple root steps can persist the validated counters with the
            // RUNNING intent. Keep pre-dispatch hooks and custom options eager.
            const p = op.payload as Record<string, unknown>;
            if (op.kind === "step" && !p.compensate && !p.retry && !p.idempotent && !this.hasStepHooks()) charge = plan;
            else this.storage.run(CHARGE_STEP, plan);
          }
        }
        let suspendResult: OpResult;
        try {
          if (op.kind === "call") {
            const { label, args } = op.payload as { label: string; args: unknown[] };
            const helper = root.functions?.find(f => f.name === label);
            const stack = callers(frame) ?? [];
            if (!helper || stack.length >= 63) {
              const error = !helper ? new PremierUncompiledFrameError("Unknown durable function")
                : coded("PREMIER_E_STACK_DEPTH", "Durable call stack exceeds 64 frames");
              await this.#unwind(executionId, wf, frame, { t: 2, error });
              continue;
            }
            const { [CALLERS]: _old, ...locals } = frame.s;
            const next = Object.fromEntries(helper.argumentSlots.map((slot, i) => [slot, args[i]]));
            next[CALLERS] = [...stack, {
              callee: label, pc: frame.$pc, result: frame.$resSlot, slots: locals,
              completion: frame.$comp ?? null, unwind: this.#pendingUnwind(wf, fib.unwind_cde, frame.$pc),
            } satisfies Caller];
            await this.#saveCall(executionId, {
              $pc: 0, $loop: frame.$loop + 1, $rng: frame.$rng, $resSlot: null, $comp: null, s: next,
            });
            continue;
          }
          const batch = (!!prepared || !!charge) && this.storage.nestedSavepoints && fib.status === "READY" && !fib.wait_kind &&
            !frame.$comp && !frame.$unwind && !wf.functions?.length && !callers(frame) &&
            !this.blobStore && !this.compressCheckpoints && !this.onLifecycleEvent &&
            !this.#capabilityInterceptor && !this.#replayRecorder;
          suspendResult = await frameReadsALS.run(reads, () => this.#handleSuspendOp(executionId, wf, frame, op, activeGen, "root", signal, undefined, charge, batch, prepared));
        } catch (err) {
          // Promise.all rejects on the first failed admission. Drain already admitted GETs
          // before rollback or retry so they cannot starve the recovery turn.
          if (reads.pending.size) {
            reads.closed = true;
            await Promise.allSettled(reads.pending);
          }
          if (!isRetryReentry && codeOf(err) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") {
            // The suspension was charged, but admission interrupted it before it could park.
            // Preserve the same reentry marker as a normal backoff, including across eviction.
            const join = ["all", "allSettled", "race", "any", "map", "retry"].includes(op.kind);
            this.storage.run(
              `UPDATE _premier_fibers SET wait_kind = ? WHERE execution_id = ? AND fiber_id = 'root' AND status = 'READY' AND wait_kind IS NULL`,
              [join ? "Join" : "Retry", executionId],
            );
          }
          if (await handleSpillBreaker(err)) continue;
          throw err;
        } finally {
          // Ensure `frame.s` is restored to `orig` even if a detached `ctx.race` loser is still pending.
          const sh = this.#stepShadows.get(frame);
          if (sh) {
            sh.detached = true;
            frame.s = sh.orig;
            this.#stepShadows.delete(frame);
          }
        }
        if (suspendResult.parked) return this.#readSnapshot(executionId);
        if (suspendResult.reenter) continue;
        if (suspendResult.continuedAsNew) continue;
        if (suspendResult.threw) {
          await this.#unwind(executionId, wf, frame, { t: 2, error: suspendResult.error }, suspendResult.releaseChildEventsOnUnwind === true);
          continue;
        }
        let compEncoded: string | null;
        let value = suspendResult.value;
        let inTxFailed: { error: unknown } | undefined;
        const { eventSeq } = suspendResult;
        const resultSlot = frame.$resSlot;
        let slotsBlob: Uint8Array | undefined;
        const inline = suspendResult.inlineStep;
        let resultBlob: Uint8Array | undefined;
        try {
          if (inline) {
            // Inline results require no async storage. Validate a decoded copy
            // of the verified bytes before opening the checkpoint savepoint.
            value = this.#dec(inline.encoded);
            if (resultSlot) frame.s[resultSlot] = value;
            frame.$resSlot = null;
            compEncoded = null;
            // A direct return normally discards the joined frame. The two
            // independently decoded small trees cannot alias, have depth <= 9
            // and fit in 4 KiB including a 128-character key and map header.
            // If completion loses to cancellation the write below materializes
            // the frame inside its savepoint. Preserve full validation for
            // secrets, tagged data, larger values and all other continuations.
            if (!prepared?.unchanged || !resultSlot || resultSlot.length > 128 || resultSlot === "prototype" || resultSlot in Object.prototype ||
                turnSecrets.size || inline.encoded[3] !== 0 || inline.encoded.length + slotsRaw.length > 3584 || !smallRecord(value)) {
              slotsBlob = this.#encFor(executionId, frame.s, "checkpoint");
            }
          } else {
            compEncoded = frame.$comp ? await this.#encodePendingComp(executionId, frame.$comp) : null;
            slotsBlob = suspendResult.inTx ? undefined : await this.#resumeBlob(executionId, frame, value);
          }
          // A direct return needs no separate READY checkpoint or second frame read.
          const clears = outcome.returnClears;
          if (clears && resultSlot && (slotsBlob ? slotsBlob.length <= 4096 && slotsBlob[3] === 0 : inline) &&
              op.kind === "step" && fib.status === "READY" && !fib.wait_kind && !frame.$comp && !frame.$unwind &&
              !callers(frame) && !wf.functions?.length && stepsInTurn < this.maxStepsPerTurn &&
              !this.hasStepHooks() && !this.blobStore && !this.compressCheckpoints && !this.onLifecycleEvent &&
              !this.#capabilityInterceptor && !this.#replayRecorder && !signal.aborted &&
              this.clock.now() - genStartedAt <= this.maxExecutionDurationMs &&
              Object.keys(frame.s).every(key => key === resultSlot || clears.includes(key))) {
            resultBlob = inline?.encoded ?? this.#enc(value);
            this.#checkSecrets(executionId, resultBlob, "workflow return");
          }
        } catch (err) {
          // An unencodable next frame must never lose a successful step.
          if (inline) this.storage.transactionSync(inline.receipt);
          if (await handleSpillBreaker(err)) continue;
          throw err;
        }
        if (resultBlob) {
          const completed = this.#finishRoot(executionId, frame, resultBlob, EMPTY_SLOTS, info, inline?.receipt);
          if (completed) return completed;
          // Cancellation won the guarded update. The receipt already committed.
        }
        const writeFrame = (blob: Uint8Array) => this.#writeRootFrame(executionId, frame, compEncoded, blob);
        let spillAfter: Uint8Array | undefined;
        let spillStepVal: Uint8Array | undefined;
        if (eventSeq != null && this.#isCancelling(executionId)) continue;
        try {
          const cancel = lastCancel;
          this.#commitCheckpoint(resultBlob ? undefined : inline?.receipt, () => {
            if (eventSeq != null) this.#consumeEvent(eventSeq);
            if (suspendResult.inTx) {
              try {
                value = suspendResult.inTx();
              } catch (error) {
                inTxFailed = { error };
                throw error; // rolls the transaction back
              }
            }
            if (slotsBlob) {
              let retry: string | undefined;
              // Only an isolated root may hand off a second static dispatch.
              // The previous receipt survives a failed next intent. Check the
              // current fiber again because the provider may have cancelled.
              const step = wf.dispatchSteps?.[frame.$pc];
              let source: Record<string, unknown> | undefined;
              if (inline && !resultBlob && step?.label && step.eventSlot === resultSlot &&
                  stepsInTurn < this.maxStepsPerTurn && slotsBlob.length <= 4096 && slotsBlob[3] === 0 &&
                  !signal.aborted && !this.hasStepHooks()) {
                if (prepared) {
                  if (!this.#isCancelling(executionId)) source = prepared.row;
                } else if (stepsInTurn === 1 && activeGen === 1 && charge?.[0] === 1 &&
                    this.storage.transactionalAlarms && !this.storage.flushAlarms && !this.#metering &&
                    !wf.exTable.length && !Number.isFinite(this.maxExecutionDurationMs)) {
                  // A direct start has no event admission proof. Check isolation
                  // and the persisted charge after the first provider returns.
                  source = this.storage.get(FIRST_STEP, [executionId, executionId, this.jurisdiction, charge[1], replayHashOf(wf)]);
                }
              }
              if (source && step && "step:" + step.label !== source.last_step_label &&
                  Number(source.total_steps) < this.maxExecutionSteps) {
                const key = deterministicStepKey(executionId, activeGen, "root", step.pc, frame.$loop, step.label);
                const providerKey = this.#scopedKey("idem", source.effect_scope, "root", key);
                if (changed(this.storage, CLAIM_STEP, [executionId, "root", key, providerKey, activeGen])) {
                  const total = Number(source.total_steps) + 1;
                  this.storage.run(CHARGE_STEP, [total, "step:" + step.label, 1, executionId]);
                  retry = step.label;
                  info.prepared = { cancel, key, providerKey, row: {
                    ...source, total_steps: total, last_step_label: "step:" + step.label,
                    pc: frame.$pc, rng_seq: frame.$rng, loop_iter: frame.$loop, slots_cde: slotsBlob,
                  } };
                }
              }
              // Publish the retry marker and slots together, after the next
              // intent wins. A conflict leaves normal receipt lookup in charge.
              this.#writeRootFrame(executionId, frame, compEncoded, slotsBlob, retry);
              return;
            }
            if (frame.$resSlot) {
              frame.s[frame.$resSlot] = value;
              frame.$resSlot = null;
            }
            const blob = this.#encFor(executionId, frame.s, "checkpoint");
            if (!this.blobStore || blob.byteLength <= this.spilloverThresholdBytes || !suspendResult.stepWhere) return writeFrame(blob);
            // Check the spill budget while a breaker trip can still roll back the mutation.
            const valBlob = this.#encFor(executionId, value, "ctx.mutate");
            const inlineVal = valBlob.byteLength <= this.spilloverThresholdBytes ? valBlob : null;
            if (Number.isFinite(this.maxSpilledBytesPerExecution)) {
              const curSpilled = Number(
                this.storage.get(`SELECT spilled_bytes FROM _premier_executions WHERE execution_id = ?`, [executionId])?.spilled_bytes ?? 0,
              );
              const worstCaseAdd = blob.byteLength + (inlineVal ? 0 : valBlob.byteLength);
              if (curSpilled + worstCaseAdd > this.maxSpilledBytesPerExecution) {
                const breaker = coded(
                  "PREMIER_E_CIRCUIT_BREAKER_SPILL",
                  `execution "${executionId}" exceeded maxSpilledBytesPerExecution (${curSpilled + worstCaseAdd} > ${this.maxSpilledBytesPerExecution})`,
                );
                inTxFailed = { error: breaker };
                throw breaker;
              }
            }
            if (!inlineVal) spillStepVal = valBlob;
            this.#journalMutationResult(suspendResult.stepWhere, activeGen, valBlob, !inlineVal);
            spillAfter = blob;
          });
        } catch (err) {
          if (!inTxFailed) throw err;
          if (await handleSpillBreaker(inTxFailed.error)) continue;
          // ADR-0017 §2.4 Two-Tier Rollback Semantics:
          // Tier 2 (transient storage error): transactionSync already rolled back; do NOT journal -> retry/backoff retries cleanly.
          if (isTransientStorageError(inTxFailed.error)) throw inTxFailed.error;
          // Tier 1 (intentional DomainRollbackError / RepoNotFoundError / SQLITE_CONSTRAINT):
          // transactionSync already rolled back ALL partial domain writes; journal deterministic FAILED outcome in `_premier_steps`
          // in a clean tiny second transaction so `try/catch` replays deterministically without re-running the failed mutation!
          if (suspendResult.stepWhere) this.#journalRollback(suspendResult.stepWhere, activeGen, inTxFailed.error);
          await this.#unwind(executionId, wf, frame, { t: 2, error: inTxFailed.error });
          continue;
        }
        if (spillAfter) {
          // Spill budget was already enforced atomically above before committing the step row.
          const spilled = await this.#spill(executionId, spillAfter, true);
          const spilledVal = spillStepVal ? await this.#spill(executionId, spillStepVal, true) : undefined;
          this.storage.transactionSync(() => {
            if (spilledVal && suspendResult.stepWhere) {
              this.#finishMutationSpill(suspendResult.stepWhere, spilledVal);
            }
            writeFrame(spilled);
          });
        }
        if (suspendResult.inTx || eventSeq != null) this.maybeCrash(`after-${eventSeq != null ? "wake" : "mutate"}:${String((op.payload as { label?: unknown }).label)}`);
      }
      } catch (err) {
        if (codeOf(err) !== "PREMIER_E_MEMORY_LIMIT_EXCEEDED") throw err;
        const e = err as Error & { code: string };
        const recorded: RecordedError = { name: e.name, code: e.code, message: e.message };
        // No parent checkpoint accepted this join. Return any sibling events with the rollback.
        this.storage.transactionSync(() => this.#startRollback(executionId, failedWith(recorded), true));
        this.#emit("dead_letter", executionId, { reason: "memory_limit_exceeded", code: e.code, error: recorded });
      } finally {
        releaseReads(reads);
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
    opts: ContinueAsNewOptions = {},
  ): Promise<{ ok: true } | { ok: false; error: Error }> {
    this.#continueAsNewUnwind.delete(executionId);
    if (frame.$comp?.t === 5) frame.$comp = null;
    const commitCompensations = opts.commitCompensations === true;

    // Validate `nextInput` against Standard Schema if supplied (ADR-0020 §2.1).
    let validatedInput = nextInput;
    if (opts.inputSchema) {
      try {
        validatedInput = await validateWithSchema(opts.inputSchema, nextInput, `continueAsNew("${wf.name}")`);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    }

    // Enforce continuation loop circuit breakers (ADR-0020 §2.1): >= 20 in 60s OR >= 3 consecutive zero-step rollovers!
    const nowPre = this.clock.now();
    const execMeta = this.storage.get(
      `SELECT total_steps, lifetime_steps, continuation_window_start_ms, continuations_in_window, consecutive_zero_step_continuations FROM _premier_executions WHERE execution_id = ?`,
      [executionId],
    );
    const curSteps = Number(execMeta?.total_steps ?? 0);
    const prevWinStart = Number(execMeta?.continuation_window_start_ms ?? 0);
    const prevInWin = Number(execMeta?.continuations_in_window ?? 0);
    const prevZeroStreak = Number(execMeta?.consecutive_zero_step_continuations ?? 0);
    const inSameWindow = prevWinStart > 0 && nowPre - prevWinStart < 60_000;
    const nextInWin = inSameWindow ? prevInWin + 1 : 1;
    const nextWinStart = inSameWindow ? prevWinStart : nowPre;
    const nextZeroStreak = curSteps === 0 ? prevZeroStreak + 1 : 0;
    if (inSameWindow && prevInWin >= this.maxContinuationsPerMinute) {
      return {
        ok: false,
        error: new ContinuationLoopError(
          `ContinuationLoopError: execution "${executionId}" exceeded ${this.maxContinuationsPerMinute} continueAsNew rollovers within 60s`,
        ),
      };
    }
    if (curSteps === 0 && nextZeroStreak >= this.maxConsecutiveZeroStepContinuations) {
      return {
        ok: false,
        error: new ContinuationLoopError(
          `ContinuationLoopError: execution "${executionId}" performed ${nextZeroStreak} consecutive zero-step continueAsNew rollovers`,
        ),
      };
    }

    // Race-loser compensations MUST ALWAYS run before continuing as new — even with `commitCompensations: true`!
    const loserCount = Number(
      this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER'`, [executionId])?.cnt ?? 0,
    );
    if (loserCount > 0) {
      if (!commitCompensations) {
        return { ok: false, error: new PendingCompensationsError() };
      }
      await this.#runCompensations(executionId, wf, `status = 'LOSER'`, [], new Set());
      const remainingLosers = Number(
        this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER'`, [executionId])?.cnt ?? 0,
      );
      if (remainingLosers > 0) {
        return { ok: false, error: new PendingCompensationsError("PendingCompensationsError: race-loser compensations have not completed") };
      }
    }
    if (!commitCompensations) {
      const pending = this.storage.get(
        `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (status = 'PENDING' AND generation = ?))`,
        [executionId, activeGen],
      );
      if (pending && Number(pending.cnt) > 0) {
        return { ok: false, error: new PendingCompensationsError() };
      }
    }

    const expectedFencingRow = this.storage.get(
      `SELECT fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
      [executionId],
    );
    const expectedFencing = Number(expectedFencingRow?.fencing_token ?? 1);

    const nextGen = activeGen + 1;
    const nextSlots: Record<string, unknown> = Object.create(null);
    if (wf.inputSlot) nextSlots[wf.inputSlot] = validatedInput;

    // Enforce 256 KiB inline cap when no blobStore is configured; otherwise spill via ADR-0007 PENDING _premier_blob_refs!
    const rawSlots = this.#encFor(executionId, nextSlots, "continueAsNew");
    if (!this.blobStore && rawSlots.byteLength > 256 * 1024) {
      return {
        ok: false,
        error: coded(
          "PREMIER_E_CONTINUE_AS_NEW_INPUT_TOO_LARGE",
          `continueAsNew nextInput (${rawSlots.byteLength} bytes) exceeds 256 KiB inline cap without a blobStore`,
        ),
      };
    }

    // Phase 1 (Async, Zero SQLite State Mutation — Idempotent R2 Archival, ADR-0020 §2.2):
    let nextSpilledBytes = 0;
    const encodedSlots = await this.#store(executionId, nextSlots, "continueAsNew", false, {
      freshGenerationBudget: true,
      onStoredBytes: (n) => {
        nextSpilledBytes += n;
      },
    });
    let archiveKey: string | null = null;
    if (opts.archiveTranscript !== undefined && this.blobStore) {
      if (!this.#replayKeyRing) {
        return {
          ok: false,
          error: coded(
            "PREMIER_E_REPLAY_KEY_REQUIRED",
            "continueAsNew({ archiveTranscript }) requires replayKeyRing so transcript archives are never stored unencrypted",
          ),
        };
      }
      const activeSecrets = this.#knownSecrets(executionId);
      const scrubbed = scrubReplayValue(opts.archiveTranscript, activeSecrets);
      const scrubbedBytes = UTF8_ENC.encode(JSON.stringify(scrubbed)).byteLength;
      if (scrubbedBytes > MAX_REPLAY_DECOMPRESSED_BYTES) {
        return {
          ok: false,
          error: coded(
            "PREMIER_E_REPLAY_TOO_LARGE",
            `archiveTranscript (${scrubbedBytes} bytes) exceeds 64 MiB decompressed cap`,
          ),
        };
      }
      let tKey: string;
      try {
        tKey = transcriptObjectKey(this.tenantId, executionId, activeGen);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
      const payload = await encodeReplayContainer(
        [{ type: "event_rx", step: curSteps, eventName: "premier.archiveTranscript", payload: scrubbed }],
        {
          keyRing: this.#replayKeyRing,
          aad: { tenantId: this.tenantId, executionId, bundleHash: `${wf.bundleHash ?? wf.name}:transcript`, generation: activeGen },
          extraSecrets: activeSecrets,
        },
      );
      await this.blobStore.put(tKey, payload, { byteLength: payload.byteLength });
      archiveKey = tKey;
    }

    let replayKey: string | null = null;
    const execReplayRec = this.#execReplayRecorders.get(executionId);
    if (execReplayRec && this.blobStore && this.#replayKeyRing) {
      // Non-destructive snapshot in Phase 1: only clear after Phase 2 CAS commits!
      const segmentRecords = execReplayRec.snapshot();
      if (segmentRecords.length > 0) {
        const bundleHash = wf.bundleHash ?? wf.name;
        const rAad = { tenantId: this.tenantId, executionId, bundleHash, generation: activeGen };
        let rKey: string;
        try {
          rKey = replayObjectKey(rAad);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
        }
        const container = await encodeReplayContainer(segmentRecords, {
          keyRing: this.#replayKeyRing,
          aad: rAad,
          extraSecrets: this.#knownSecrets(executionId),
        });
        await this.blobStore.put(rKey, container, { byteLength: container.byteLength });
        replayKey = rKey;
      }
    }

    // Phase 2 (Strictly O(1) Atomic transactionSync CAS Swap — ZERO DELETE FROM _premier_steps / ZERO UPDATE _premier_events!):
    const now = this.clock.now();
    let racedPending = false;
    let racedCancel = false;
    let racedCas = false;
    this.storage.transactionSync(() => {
      const execNow = this.storage.get(
        `SELECT status, active_generation FROM _premier_executions WHERE execution_id = ?`,
        [executionId],
      );
      const fib = this.storage.get(
        `SELECT status, pending_comp, fencing_token FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
      if (fib?.status === "CANCELLING" || fib?.pending_comp === "CANCEL") {
        racedCancel = true;
        return;
      }
      if (!execNow || execNow.status !== "RUNNING" || Number(execNow.active_generation) !== activeGen || Number(fib?.fencing_token ?? 0) !== expectedFencing) {
        racedCas = true;
        return;
      }
      const again = commitCompensations
        ? this.storage.get(`SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER'`, [executionId])
        : this.storage.get(
            `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (status = 'PENDING' AND generation = ?))`,
            [executionId, activeGen],
          );
      if (again && Number(again.cnt) > 0) {
        racedPending = true;
        return;
      }

      this.storage.run(
        `INSERT INTO _premier_generations (execution_id, generation, archived_at, state, archive_key, replay_key) VALUES (?, ?, ?, 'REAPING', ?, ?)`,
        [executionId, activeGen, now, archiveKey, replayKey],
      );
      // Ring-buffer archived generations to latest 100 (NEVER delete REAPING rows!).
      if (activeGen >= 100) {
        this.storage.run(
          `DELETE FROM _premier_generations WHERE execution_id = ? AND state = 'ARCHIVED' AND generation <= ?`,
          [executionId, activeGen - 100],
        );
      }

      // Roll up AI spend into a single `generation = 0` row so lifetime budget caps persist across generations in O(1),
      // while per-generation `maxGenBudgetNanos` queries `generation = activeGen` with zero label collisions!
      const spent = this.#committedAiNanos(executionId);
      this.storage.run(`DELETE FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId]);
      if (spent > 0n) {
        const spentStr = rtIdxBigIntToString(spent);
        this.storage.run(
          `INSERT INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms, generation) VALUES (?, ?, '__prior_generations__', 'SETTLED', ?, ?, ?, 0)`,
          [`${executionId}:spent-before-g${nextGen}`, executionId, spentStr, spentStr, now],
        );
      }
      this.storage.run(`DELETE FROM _premier_timers WHERE execution_id = ?`, [executionId]);
      this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
      this.storage.run(
        `UPDATE _premier_executions` +
            ` SET active_generation = ?,` +
                ` generation_started_at_ms = ?,` +
                ` lifetime_steps = lifetime_steps + total_steps,` +
                ` total_steps = 0,` +
                ` last_step_label = NULL,` +
                ` consecutive_same_label = 0,` +
                ` spilled_bytes = ?,` +
                ` continuation_window_start_ms = ?,` +
                ` continuations_in_window = ?,` +
                ` consecutive_zero_step_continuations = ?,` +
                ` updated_at_ms = ?` +
          ` WHERE execution_id = ?`,
        [nextGen, now, nextSpilledBytes, nextWinStart, nextInWin, nextZeroStreak, now, executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', pc = 0, loop_iter = 0, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
        [frame.$rng, encodedSlots, executionId],
      );
    });
    if (racedPending) {
      return { ok: false, error: new PendingCompensationsError() };
    }
    if (racedCancel || racedCas) return { ok: true };
    // Clear per-execution Gen `g` replay buffer ONLY after Phase-2 CAS committed (even without blobStore/replayKeyRing)!
    this.#execReplayRecorders.delete(executionId);
    this.#continueAsNewUnwind.delete(executionId);
    return { ok: true };
  }

  /** AI spend the execution is committed to: settled costs, and the worst case of calls whose cost is not known. */
  #committedAiNanos(executionId: string): bigint {
    let committed = 0n;
    const rows = this.storage.all(`SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId]);
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      if (r.status === "REFUNDED") continue;
      committed += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
    }
    return committed;
  }

  // Events are inline, uncompressed encodeSafe values. Charge the decoded value
  // through the checkpoint, including when a sibling in a join is still running.
  #nextEvent(executionId: string, eventName: string, activeGen: number, fiberId = "root", reads = currentReads(this.instanceEpoch)) {
    const row = this.storage.get(
      `SELECT event_seq, payload_cde FROM _premier_events WHERE execution_id = ? AND event_key = ? AND consumed = 0 AND visible_gen <= ? AND (target_fiber_id IS NULL OR target_fiber_id = ?) ORDER BY target_fiber_id DESC, event_seq LIMIT 1`,
      [executionId, eventName, activeGen, fiberId],
    );
    if (!row) return;
    if (!reads || reads.closed || reads.executionId !== executionId) throw new Error("Event read outside active frame");
    const raw = row.payload_cde as Uint8Array | ArrayBuffer;
    rtIdxPush(reads.releases, this.#acquireMemoryLease(executionId, raw.byteLength));
    return { eventSeq: Number(row.event_seq), payload: decodeSafe(raw) };
  }

  /** Commit the exact event used to prepare the checkpoint, in the same transaction. */
  #consumeEvent(seq: number): void {
    if (!this.storage.get(`UPDATE _premier_events SET consumed = 1 WHERE event_seq = ? AND consumed = 0 RETURNING event_seq`, [seq])) {
      throw new Error("Event no longer available at checkpoint");
    }
  }

  #hasDueChild(executionId: string, activeGen: number, wakeAtMs: number | null): boolean {
    const now = this.clock.now();
    return Boolean(
      (wakeAtMs != null && now >= wakeAtMs) ||
        this.storage.get(
          `SELECT 1 AS found FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING' AND wake_at_ms IS NOT NULL AND wake_at_ms <= ? LIMIT 1`,
          [executionId, now],
        ) ||
        this.storage.get(
          `SELECT 1 AS found FROM _premier_fibers f JOIN _premier_events e` +
            ` ON e.execution_id = f.execution_id AND e.event_key = f.wait_event AND e.consumed = 0 AND e.visible_gen <= ?` +
              ` AND (e.target_fiber_id IS NULL OR e.target_fiber_id = f.fiber_id)` +
            ` WHERE f.execution_id = ? AND f.fiber_id != 'root' AND f.status = 'WAITING' AND f.wait_kind = 'WaitEvent' AND f.wait_event_token_hash IS NULL LIMIT 1`,
          [activeGen, executionId],
        ),
    );
  }

  #safeSettledReason(executionId: string, err: unknown): unknown {
    try {
      const b = encodeSafe(err);
      if (!this.#holdsKnownSecret(executionId, b)) return err;
    } catch {
      // fall through to scrubbed RecordedError
    }
    return thrown(recordableError(err, (s) => this.#scrub(s)));
  }

  /**
   * Release any events consumed by matching completed child WaitEvent rows (`rng_seq` holds `event_seq`) and delete
   * those child fiber rows. Must be called inside `this.storage.transactionSync(...)`.
   */
  #releaseAndDeleteChildFibers(executionId: string, filterSql: string, filterParams: unknown[]): void {
    const released = this.storage.all(
      `UPDATE _premier_events` +
          ` SET consumed = 0` +
        ` WHERE execution_id = ?` +
          ` AND event_seq IN (` +
            ` SELECT rng_seq FROM _premier_fibers` +
             ` WHERE execution_id = ? AND wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0 AND (${filterSql})` +
          ` ) RETURNING event_seq`,
      rtIdxConcat([executionId, executionId], filterParams),
    );
    this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND (${filterSql})`, rtIdxConcat([executionId], filterParams));
    // Only for an event: a group that ends inside a parked branch must not make that branch look again for nothing.
    if (released.length) this.#wakeJoins(executionId);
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
      recordActiveSecret(this.#driver?.turnSecrets?.get(executionId), val);
      return new Secret(val);
    };
  }

  #parkRootJoin(executionId: string, label: string, wakeAtMs: number | null, activeGen: number): OpResult {
    let reenter = false;
    this.storage.transactionSync(() => {
      // The next pass cancels, and gives the `finally` blocks of parked branches their time.
      if (this.#isCancelling(executionId)) {
        reenter = true;
        return;
      }
      // P0-2: an event may have arrived or a child timer may have expired while a sibling ran in this turn;
      // check inside the same transaction so we never park and miss a wakeup.
      if (this.#hasDueChild(executionId, activeGen, wakeAtMs)) {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', wait_kind = 'Join', wait_label = ?, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
          [label, executionId],
        );
        reenter = true;
        return;
      }
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'WAITING', wait_kind = 'Join', wait_label = ?, wake_at_ms = ? WHERE execution_id = ? AND fiber_id = 'root'`,
        [label, wakeAtMs, executionId],
      );
    });
    if (reenter) return { parked: false, reenter: true };
    return { parked: true, wakeAtMs };
  }

  /** The fibers of a group that is over, as a filter: only a durable function has `finally` blocks in a branch. */
  #overFibers(executionId: string, wf: CompiledWorkflow, prefix: string): [string, unknown[]] {
    const under = [prefix, `${prefix}.%`];
    return wf.functions?.length ? [`(fiber_id = ? OR fiber_id LIKE ?)${NOT_CLEANING}`, [...under, executionId, under[1]]]
      : ["(fiber_id = ? OR fiber_id LIKE ?)", under];
  }

  #cancelChildFibers(executionId: string, wf: CompiledWorkflow, prefix: string): void {
    const [over, params] = this.#overFibers(executionId, wf, prefix);
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLED', wake_at_ms = NULL WHERE execution_id = ? AND ${over} AND status IN ('READY', 'WAITING')`,
        [executionId, ...params],
      );
    });
  }

  #minWakeAt(results: ReadonlyArray<OpResult | undefined>): number | null {
    let min: number | null = null;
    for (const r of results) {
      if (r?.parked && r.wakeAtMs != null) min = min === null ? r.wakeAtMs : Math.min(min, r.wakeAtMs);
    }
    return min;
  }

  #journalRollback(where: unknown[], activeGen: number, err: unknown): void {
    if (!isIntentionalDomainRollback(err)) return;
    const errBlob = encodeSafe(recordableError(err, (s) => this.#scrub(s)));
    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, error_cde, generation) VALUES (?, ?, ?, ?, 'FAILED', 1, ?, ?)`,
        [where[0], where[1], where[2], `idem:${String(where[2])}`, errBlob, activeGen],
      );
    });
  }

  /** In the domain transaction, preserve the exact CDE result before any asynchronous upload.
   * STAGED stores the byte count in result_cde and the bytes in rows below the DO SQLite row limit. */
  #journalMutationResult(where: unknown[], generation: number, bytes: Uint8Array, stage: boolean): void {
    this.storage.run(
      `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde, generation) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      [where[0], where[1], where[2], `idem:${String(where[2])}`, stage ? "STAGED" : "COMPLETED", stage ? encodeSafe(bytes.byteLength) : bytes, generation],
    );
    if (!stage) return;
    const partSize = 512 * 1024;
    for (let offset = 0; offset < bytes.byteLength; offset += partSize) {
      this.storage.run(
        `INSERT INTO _premier_mutation_chunks (execution_id, fiber_id, step_key, part, data) VALUES (?, ?, ?, ?, ?)`,
        [where[0], where[1], where[2], offset / partSize, bytes.subarray(offset, offset + partSize)],
      );
    }
  }

  /** Replace the staging rows with the durable pointer in the caller's transaction. */
  #finishMutationSpill(where: unknown[], result: Uint8Array): void {
    this.storage.run(
      `UPDATE _premier_steps SET status = 'COMPLETED', result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ? AND status = 'STAGED'`,
      [result, where[0], where[1], where[2]],
    );
    this.storage.run(`DELETE FROM _premier_mutation_chunks WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
  }

  #readMutationChunks(where: unknown[], size: number): Uint8Array {
    if (!Number.isSafeInteger(size) || size < 4 || size > this.#effectiveMaxSpillBytes()) {
      throw coded("PREMIER_E_MUTATION_RESULT_INVALID", "Invalid staged mutation result length");
    }
    const parts = this.storage.all(
      `SELECT part, data FROM _premier_mutation_chunks WHERE execution_id = ? AND fiber_id = ? AND step_key = ? ORDER BY part`,
      where,
    );
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const data = part.data instanceof Uint8Array ? part.data : new Uint8Array(part.data as ArrayBuffer);
      if (part.part !== i || data.byteLength > size - offset) break;
      bytes.set(data, offset);
      offset += data.byteLength;
    }
    if (offset !== size) throw coded("PREMIER_E_MUTATION_RESULT_INVALID", "Incomplete staged mutation result");
    return bytes;
  }

  #stepCharge(executionId: string, exec: Record<string, unknown>, op: DurableOp): Error | unknown[] | undefined {
    if (op.kind === "now" || op.kind === "continueAsNew") return;
    const trip = (reason: "circuit_breaker_max_steps" | "circuit_breaker_spin_loop", code: string, message: string) => {
      const error = coded(code, message);
      const { name } = error;
      this.#emit("dead_letter", executionId, { reason, code, error: { name, message, code } });
      return error;
    };
    const curTotal = Number(exec.total_steps ?? 0) + 1;
    if (curTotal > this.maxExecutionSteps) {
      return trip(
        "circuit_breaker_max_steps", "PREMIER_E_CIRCUIT_BREAKER_MAX_STEPS",
        `execution "${executionId}" exceeded maxExecutionSteps (${this.maxExecutionSteps})`,
      );
    }
    const rawLabel = (op.payload as { label?: unknown } | null)?.label;
    const labelKey = typeof rawLabel === "string" && rawLabel.length > 0 ? `${op.kind}:${rawLabel}` : null;
    const prevLabel = exec.last_step_label != null ? String(exec.last_step_label) : null;
    const nextConsecutive = labelKey !== null && labelKey === prevLabel ? Number(exec.consecutive_same_label ?? 0) + 1 : labelKey !== null ? 1 : 0;
    if (labelKey !== null && nextConsecutive > this.maxConsecutiveSameLabel) {
      return trip(
        "circuit_breaker_spin_loop", "PREMIER_E_CIRCUIT_BREAKER_SPIN_LOOP",
        `execution "${executionId}" executed "${rawLabel}" ${nextConsecutive} times consecutively (limit ${this.maxConsecutiveSameLabel})`,
      );
    }
    return [curTotal, labelKey, nextConsecutive, executionId];
  }

  /** Whether `to` is in the `finally` of a block that `from` is still in: a cancel there runs that `finally` from its start. */
  #entersFinally(wf: CompiledWorkflow, from: number, to: number): boolean {
    return (wf.exTable ?? []).some((r) => r.finally_pc != null && r.finally_pc <= to && to < r.after_finally_pc &&
      ((r.try_start_pc <= from && from <= r.try_end_pc) ||
        (r.catch_pc != null && r.catch_end_pc != null && r.catch_pc <= from && from <= r.catch_end_pc)));
  }

  // Cancel leaves before their callers. Cleanup can itself park. A second
  // cancellation must not restart a finally block that already ran.
  // What a cleanup calls or starts is its own, so it is left to the cleanup.
  async #drainCalls(id: string, root: CompiledWorkflow, gen: number, prefix: string): Promise<OpResult | undefined> {
    const rows = this.storage.all(
      `SELECT fiber_id, wait_label FROM _premier_fibers WHERE execution_id=? AND fiber_id LIKE ? AND wait_kind IN ('Call','Cleaning') AND status IN ('CANCELLED','READY')` +
       ` AND NOT ${IN_CLEANUP} ORDER BY length(fiber_id) DESC, fiber_id`, [id, prefix + "%", id, prefix + "%"]);
    const waiting: string[] = [];
    let wakeAtMs: number | null = null;
    for (const row of rows) {
      const fiber = String(row.fiber_id);
      // Only a caller waits. An alarm for one cleanup would find nothing to do if another one held the rest up.
      if (waiting.some((callee) => callee.startsWith(`${fiber}.`))) continue;
      const result = await this.#callBranch(id, root, undefined, gen, fiber, { label: String(row.wait_label), args: [] });
      if (!result.parked) continue;
      waiting.push(fiber);
      if (result.wakeAtMs != null) wakeAtMs = Math.min(wakeAtMs ?? Infinity, result.wakeAtMs);
    }
    return waiting.length ? { parked: true, wakeAtMs } : undefined;
  }

  // A join reconstructs its descriptors on wake. Each callable branch has its
  // own checkpoint, and each operation beneath it has a stable child ID. Keep
  // terminal rows until the enclosing join commits so a faster sibling never
  // has to run again when a slower one resumes.
  async #callBranch(
    id: string, root: CompiledWorkflow, parent: CompiledFrame | undefined, gen: number, fiber: string,
    payload: { label: string; args: unknown[] }, signal?: AbortSignal, keys?: string[],
  ): Promise<OpResult> {
    const fn = root.functions?.find(f => f.name === payload.label);
    if (!fn) throw new PremierUncompiledFrameError("Unknown durable function");
    if (parent && fiber.split(".call.").length + (callers(parent)?.length ?? 0) >= 64) {
      return { parked: false, threw: true, error: coded("PREMIER_E_STACK_DEPTH", "Durable call stack exceeds 64 frames") };
    }
    const path = parent ? `${fiber}.call.g${gen}-p${parent.$pc}-l${parent.$loop}` : fiber;
    const row = this.storage.get("SELECT status, slots_cde, wait_kind, pc, loop_iter FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?", [id, path]);
    const cancelled = { parked: false, threw: true, error: new Error("Cancelled") };
    // On a failed join the original rejection remains authoritative while a
    // sibling's cleanup sleeps, even when that sibling has a lower index.
    if (parent && row?.wait_kind === "Cleaning") return { parked: true };
    if (!parent && !row || ((parent && row?.status === "CANCELLED") || signal?.aborted) && !this.#cutOff(id, path).length) return cancelled;
    if (keys && row) {
      const pending = this.storage.all(
        "SELECT comp_key FROM _premier_compensations WHERE execution_id = ? AND fiber_id LIKE ? AND status = 'PENDING' ORDER BY comp_seq",
        [id, path + "%"],
      );
      for (const item of pending) if (item.comp_key != null) rtIdxPush(keys, String(item.comp_key));
    }
    const saved = row && await this.#load(id, row.slots_cde as ArrayLike<number>);
    if (row && (row.status === "FAILED" || row.status === "COMPLETED")) return saved as OpResult;
    let injectCancel = !parent && row?.wait_kind !== "Cleaning";
    const frame: CompiledFrame = row ? saved as CompiledFrame : {
      $pc: 0, $loop: 0, $rng: 0, $resSlot: null, $comp: null,
      s: this.#dec(this.#encFor(id, Object.fromEntries(fn.argumentSlots.map((arg, i) => [arg, payload.args[i]])), "branch arguments")) as Record<string, unknown>,
    };
    const save = async (result?: OpResult) => {
      const bytes = await this.#store(id, result ?? frame, "branch checkpoint");
      return this.storage.transactionSync(() => {
        if (signal?.aborted || !this.#genLive(id, gen)) return false;
        this.storage.run(
          `INSERT INTO _premier_fibers (execution_id,fiber_id,parent_id,status,fencing_token,slots_cde,wait_kind,wait_label)` +
           ` VALUES (?,?,'root',?,${NEW_FIBER_FENCE},?,?,?)` +
           ` ON CONFLICT(execution_id,fiber_id) DO UPDATE SET status=excluded.status,slots_cde=excluded.slots_cde,wait_kind=excluded.wait_kind`,
          [id, path, !result ? "READY" : result.threw ? "FAILED" : "COMPLETED", bytes, parent ? "Call" : "Cleaning", fn.name],
        );
        return true;
      });
    };
    if (!row && !await save()) return cancelled;
    for (let tick = 0; tick < this.maxStepsPerTurn; tick++) {
      if (signal?.aborted && (tick || !this.#cutOff(id, path).length)) return cancelled;
      const ops: DurableOp[] = [];
      const previous = this.#opTracker;
      let outcome: ReturnType<CompiledWorkflow["step"]> | undefined;
      let failed: OpResult | undefined;
      this.#opTracker = ops;
      try {
        const ctx = this.#makeDurableCtx(id, frame, gen, path, keys);
        outcome = this.#runInTurnToken(id, () => fn.step(frame, ctx, undefined, false));
        const dropped = this.#findDroppedOp(ops, outcome.op);
        if (dropped) throw dropped;
        if (outcome.kind === "CONTINUE_AS_NEW") throw new IllegalStateError("continueAsNew requires the root frame");
      } catch (error) {
        failed = { parked: false, threw: true, error };
      } finally {
        this.#opTracker = previous;
      }
      await this.#flushDeferredRollbacks(id);
      if (injectCancel) {
        // The stored branch precedes its wait. Advance the synchronous frame
        // to that operation but never dispatch it during cancellation.
        injectCancel = false;
        const stored = await this.#load(id, row!.slots_cde as ArrayLike<number>) as CompiledFrame;
        if (this.#entersFinally(fn, stored.$pc, frame.$pc)) Object.assign(frame, stored);
        // The cancel ended the waits below this branch, and a `finally` that runs from its start waits anew.
        this.storage.run("DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id LIKE ?", [id, path + ".%"]);
        failed = cancelled;
      }
      if (!failed && outcome?.kind === "SUSPEND") {
        const at = `${path}.p${frame.$pc}-l${frame.$loop}`;
        let result: OpResult;
        try {
          // The resume PC and monotone loop identify one logical suspension.
          // Debit it before dispatch, atomically with its reentry marker.
          const op = outcome.op as DurableOp;
          const error = tick === 0 && row?.pc === frame.$pc && row.loop_iter === frame.$loop
            ? undefined : this.storage.transactionSync(() => {
              const limits = this.storage.get(
                "SELECT total_steps, last_step_label, consecutive_same_label FROM _premier_executions WHERE execution_id = ?", [id]);
              if (!limits) return cancelled.error;
              const plan = this.#stepCharge(id, limits, op);
              if (plan instanceof Error) return plan;
              if (plan) this.storage.run(CHARGE_STEP, plan);
              this.storage.run(
                "UPDATE _premier_fibers SET pc=?,loop_iter=? WHERE execution_id=? AND fiber_id=?",
                [frame.$pc, frame.$loop, id, path]);
            });
          result = error ? { parked: false, threw: true, error }
            : await this.#handleSuspendOp(id, root, frame, op, gen, at, signal, keys);
        } finally {
          const shadow = this.#stepShadows.get(frame);
          if (shadow) {
            shadow.detached = true;
            frame.s = shadow.orig;
            this.#stepShadows.delete(frame);
          }
        }
        if (result.parked) return result;
        if (result.threw) failed = result;
        else if (frame.$resSlot) frame.s[frame.$resSlot] = result.value;
        frame.$resSlot = null;
      } else if (!failed && outcome?.kind === "END_FINALLY") {
        const due = this.#pendingUnwind(fn, frame.$unwind, frame.$pc);
        if (due) {
          failed = { parked: false, threw: true, error: due.error };
          frame.$unwind = due.outer;
        } else if (frame.$comp?.t === 1) {
          outcome = { kind: "RETURN", value: frame.$comp.v };
        } else {
          const region = fn.exTable.find(r => r.finally_pc != null && frame.$pc >= r.finally_pc && frame.$pc < r.after_finally_pc);
          frame.$pc = frame.$comp?.t === 2 ? frame.$comp.target! : region!.after_finally_pc;
        }
        frame.$comp = null;
      }
      if (failed) {
        const error = this.#safeSettledReason(id, failed.error);
        const pc = frame.$pc;
        frame.$comp = null;
        let handled = false;
        for (const [i, r] of fn.exTable.entries()) {
          const inTry = pc >= r.try_start_pc && pc <= r.try_end_pc;
          if (!inTry && !(r.catch_pc != null && r.catch_end_pc != null && pc >= r.catch_pc && pc <= r.catch_end_pc)) continue;
          const caught = !!parent && inTry && r.catch_pc != null;
          const target = caught ? r.catch_pc : r.finally_pc;
          if (target == null) continue;
          const live = caught ? r.catch_live : r.finally_live;
          if (live) for (const slot of Object.keys(frame.s)) if (!live.includes(slot)) delete frame.s[slot];
          if (caught && r.catch_slot) frame.s[r.catch_slot] = error;
          const outer = this.#pendingUnwind(fn, frame.$unwind, target);
          frame.$unwind = caught ? outer : { t: parent ? 2 : 4, error, region: i, outer };
          frame.$pc = target;
          handled = true;
          break;
        }
        if (!handled) {
          const result = { parked: false, threw: true, error };
          await save(result);
          return result;
        }
      } else if (outcome?.kind === "RETURN") {
        const result = { parked: false, value: outcome.value };
        await save(result);
        return result;
      }
      if (!await save()) return cancelled;
    }
    return { parked: true, wakeAtMs: this.clock.now() };
  }

  #openJoin(executionId: string, frame: CompiledFrame, signal: AbortSignal, running: number): Join {
    const join: Join = { executionId, frame, signal, running, parked: new Set() };
    signal.addEventListener("abort", () => endWaits(join, false), { once: true });
    return join;
  }

  /** A branch ended or stays parked. Once none runs, nothing holds the turn open and the next one wakes the parked ones. */
  #leaveJoin(join: Join, fatal = false): void {
    join.running = fatal ? -Infinity : join.running - 1;
    if (join.running <= 0) endWaits(join, false);
  }

  /** Events changed: a branch waiting for one looks again, once the transaction that calls this is through. */
  #wakeJoins(executionId: string): void {
    this.#deliveries++;
    const joins = this.#driver?.joins;
    if (joins) for (const join of joins) if (join.executionId === executionId) endWaits(join, true);
  }

  #wakeAt(atMs: number, wake: () => void): () => void {
    if (this.clock.schedule) return this.clock.schedule(atMs, wake);
    let timer: ReturnType<typeof setTimeout>;
    // Looks at the clock again: a timer can fire early and cannot count past 2^31 ms. Never calls `wake` at once, so a
    // branch that is always due lets its siblings' I/O through.
    const arm = () => {
      timer = setTimeout(() => (this.clock.now() < atMs ? arm() : wake()), Math.min(Math.max(0, atMs - this.clock.now()), 0x7fffffff));
    };
    arm();
    return () => clearTimeout(timer);
  }

  /** Whether a parked branch comes due while a sibling still holds the turn open. */
  #dueInTurn(join: Join, res: OpResult, deliveries: number): Promise<boolean> | boolean {
    if (join.running <= 1 || join.signal.aborted) return false;
    if (deliveries !== this.#deliveries) return true;
    join.running--;
    return new Promise((resolve) => {
      let stop: (() => void) | undefined;
      const end = (again: boolean) => {
        stop?.();
        join.parked.delete(end);
        if (!join.parked.size) this.#joins.delete(join);
        join.running++;
        resolve(again);
      };
      join.parked.add(end);
      this.#joins.add(join);
      if (res.wakeAtMs != null) stop = this.#wakeAt(res.wakeAtMs, () => end(true));
    });
  }

  /**
   * A parked branch waits for the next turn, and a sibling's provider call can hold this one open past its deadline or
   * its event. So until every sibling is parked too, the branch runs again here when it is due, as the next turn would
   * run it: the same fiber id over the rows it stored. Otherwise a race against a slow call could only end with that call.
   */
  async #resumeInTurn(join: Join, res: OpResult, deliveries: number, rng: number, keys: string[], run: () => Promise<OpResult>): Promise<OpResult> {
    const { frame, executionId } = join;
    const turnReads = currentReads(this.instanceEpoch);
    while (res.parked && await this.#dueInTurn(join, res, deliveries)) {
      deliveries = this.#deliveries;
      keys.length = 0; // it collects its compensations again
      // What it loads is given back when it parks again: a branch that polls would use up the execution's memory lease.
      const reads = frameReads(executionId, this.instanceEpoch);
      if (turnReads) reads.pending = turnReads.pending;
      const reached = frame.$rng;
      try {
        // A callback that draws an ID gets the one it would get after a crash.
        frame.$rng = rng;
        const next = frameReadsALS.run(reads, run);
        frame.$rng = Math.max(reached, frame.$rng);
        res = await next;
      } finally {
        if (res.parked || !turnReads || turnReads.closed) releaseReads(reads);
        else rtIdxPush(turnReads.releases, () => releaseReads(reads));
      }
    }
    return res;
  }

  /** Launch one branch. One that never parks settles without an extra promise, which could reorder a race. */
  #branch(
    join: Join, keys: string[], run: () => Promise<OpResult>,
    settle: (res: OpResult) => OpResult, fail?: (err: unknown) => void,
  ): Promise<OpResult> {
    const deliveries = this.#deliveries;
    const rng = join.frame.$rng;
    const done = (res: OpResult) => {
      this.#leaveJoin(join);
      return settle(res);
    };
    const failed = (err: unknown): never => {
      this.#leaveJoin(join, true);
      fail?.(err);
      throw err;
    };
    return run().then(
      (res) => res.parked ? this.#resumeInTurn(join, res, deliveries, rng, keys, run).then(done, failed) : done(res),
      failed,
    );
  }

  // Keep settlement in the caller. Adopting an extra promise can reorder a race.
  #restoreBranchKeys(executionId: string, prefix: string, branchComps?: string[]): void {
    if (branchComps) {
      const rows = this.storage.all(
        `SELECT comp_key FROM _premier_compensations WHERE execution_id = ? AND (fiber_id = ? OR fiber_id LIKE ?) AND status = 'PENDING' AND comp_key IS NOT NULL ORDER BY comp_seq ASC`,
        [executionId, prefix, `${prefix}.%`],
      );
      for (let ri = 0; ri < rows.length; ri++) rtIdxPush(branchComps, String(rows[ri].comp_key));
    }
  }

  /**
   * The branches at or under `fiber` with a step a crash cut off: it started, no outcome was recorded and nothing here
   * runs it. The provider may have accepted the call. One that was undone without its answer is over.
   */
  #cutOff(executionId: string, fiber: string): string[] {
    const rows = this.storage.all(
      `SELECT fiber_id, step_key FROM _premier_steps s WHERE execution_id = ? AND (fiber_id = ? OR fiber_id LIKE ?) AND status = 'RUNNING' AND runs > attempts` +
        ` AND NOT EXISTS (SELECT 1 FROM _premier_compensations WHERE execution_id = s.execution_id AND fiber_id = s.fiber_id AND comp_key = s.step_key AND status NOT IN ('PENDING', 'LOSER'))`,
      [executionId, fiber, `${fiber}.%`],
    );
    const out: string[] = [];
    for (let ri = 0; ri < rows.length; ri++) if (!this.#inFlight.has(String(rows[ri].step_key))) rtIdxPush(out, String(rows[ri].fiber_id));
    return out;
  }

  /** What an earlier pass stored for an `all` or `map`: its encoded result, or its failure (`open`: its branches have yet to end). */
  #groupMemo(executionId: string, fiber: string, branchComps?: string[]): (OpResult & { open?: boolean }) | undefined {
    const row = this.storage.get(
      `SELECT status, pc, slots_cde, unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, fiber],
    );
    if (row?.status !== "COMPLETED" && row?.status !== "FAILED") return;
    const open = !!row.pc;
    if (!open) this.#restoreBranchKeys(executionId, fiber, branchComps);
    return row.status === "COMPLETED" ? { parked: false, value: row.slots_cde }
      : { parked: false, threw: true, error: thrown(decodeSafe(row.unwind_cde as ArrayLike<number>) as RecordedError), open };
  }

  /** Memoizes non-root success. Completed WaitEvent rows with rng_seq > 0 stay, so an enclosing race/any can still un-consume them if this branch loses later. */
  #memoGroup(executionId: string, fiber: string, kind: string, stored: Uint8Array): void {
    this.storage.transactionSync(() => {
      this.storage.run(
        `DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id LIKE ? AND NOT (wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0)`,
        [executionId, `${fiber}.%`],
      );
      this.storage.run(
        `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
         ` VALUES (?, ?, 'root', 'COMPLETED', 0, 0, 0, ${NEW_FIBER_FENCE}, 'Join', ?, NULL, ?)` +
         ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'COMPLETED', wake_at_ms = NULL, slots_cde = excluded.slots_cde`,
        [fiber, executionId, kind, stored],
      );
    });
  }

  #endFailedGroup(executionId: string, fiber: string, kind: string, failure: OpResult, root: boolean): OpResult {
    // P0: release child WaitEvent events and delete child fibers atomically inside #unwind's transaction.
    if (root) return { ...failure, releaseChildEventsOnUnwind: true };
    // P1-B: release descendant events, delete descendants, and memoize the real error.
    this.storage.transactionSync(() => {
      this.#releaseAndDeleteChildFibers(executionId, `fiber_id LIKE ?`, [`${fiber}.%`]);
      this.#storeFailure(executionId, fiber, kind, failure.error, 0);
    });
    return failure;
  }

  /** The FAILED row of an `all` or `map`. `open` (its pc): the failure is decided, the branches have yet to end. */
  #storeFailure(executionId: string, fiber: string, kind: string, error: unknown, open: 0 | 1): void {
    this.storage.run(
      `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde, unwind_cde)` +
       ` VALUES (?, ?, 'root', 'FAILED', ?, 0, 0, ${NEW_FIBER_FENCE}, 'Join', ?, NULL, ?, ?)` +
       ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'FAILED', pc = excluded.pc, wake_at_ms = NULL, unwind_cde = excluded.unwind_cde`,
      [fiber, executionId, open, kind, encodeSafe(null), encodeSafe(recordableError(error, (s) => this.#scrub(s)))],
    );
  }

  /** Stores the first failure of a fail-fast group before its siblings hear of it: after a crash, what the abort did to one of them must not take its place. */
  #failGroup(executionId: string, fiber: string, kind: string, error: unknown, ac: AbortController): Promise<void> | void {
    if (ac.signal.aborted) return; // an enclosing group is over already
    this.#storeFailure(executionId, fiber, kind, error, 1);
    if (!this.storage.flush) return ac.abort(error);
    return this.#flushWrites().then(() => ac.abort(error));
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
    charge?: unknown[],
    batch = false,
    prepared?: PreparedStep,
  ): Promise<OpResult> {
    const kind = op.kind;
    const payload = op.payload as Record<string, unknown>;
    // A group that is over enters a branch again only to learn what a step that was cut off did. It starts nothing.
    if (fiberId !== "root" && branchAbortSignal?.aborted && !this.#cutOff(executionId, fiberId).length) {
      this.#restoreBranchKeys(executionId, fiberId, branchComps);
      return { parked: false, threw: true, error: branchAbortSignal.reason };
    }
    // A function stopped by its group, by one around it or by a cancel still runs its `finally` blocks. They come before
    // the group stores how it ended, because that drops its fibers. `over`: the group stopped its branches itself.
    const finishSiblings = async (prefix: string, over: boolean) => {
      if (!wf.functions || !(over || branchAbortSignal?.aborted) || this.#lost) return;
      // A sibling still parked would come due in every pass while the cleanup of another one waits.
      this.#cancelChildFibers(executionId, wf, prefix);
      const pending = await this.#drainCalls(executionId, wf, activeGen, prefix + ".");
      return pending && fiberId === "root"
        ? this.#parkRootJoin(executionId, kind, pending.wakeAtMs ?? null, activeGen) : pending;
    };
    if (kind === "call") return this.#callBranch(executionId, wf, frame, activeGen, fiberId,
      payload as { label: string; args: unknown[] }, branchAbortSignal, branchComps);
    if (kind === "now") return { parked: false, value: this.clock.now() };

    if (kind === "sleep") {
      const duration = () => {
        let durMs = parseDurationMs(payload.duration as string | number);
        const jitterPct = payload.jitterPct;
        if (jitterPct !== undefined) {
          if (typeof jitterPct !== "number" || !Number.isFinite(jitterPct) || jitterPct < 0 || jitterPct > 1) {
            throw coded("PREMIER_E_INVALID_DURATION", `sleep jitterPct must be in [0, 1], got ${String(jitterPct)}`);
          }
          if (jitterPct > 0 && durMs > 0) {
            // Root jitter advances the frame sequence. Children use their own stable fiber ID.
            const root = fiberId === "root";
            const seq = root ? frame.$rng++ : 0;
            const u = parseInt(deterministicUuid(`${executionId}:g${activeGen}` + (root ? "" : ":" + fiberId), seq).slice(0, 8), 16) / 0x1_0000_0000;
            durMs = Math.max(0, Math.round(durMs * (1 + (u * 2 - 1) * jitterPct)));
          }
        }
        return durMs;
      };
      if (fiberId !== "root") {
        // ADR-0014: durable child fiber timer inside all/allSettled/race/any/map.
        const existing = this.storage.get(
          `SELECT status, wake_at_ms FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
          [executionId, fiberId],
        );
        if (existing?.status === "COMPLETED") return { parked: false, value: undefined };
        if (existing?.status === "CANCELLED") return { parked: false, threw: true, error: new Error("Cancelled") };
        if (branchAbortSignal?.aborted) return { parked: false, threw: true, error: new Error("Cancelled") };
        if (existing?.status === "WAITING") {
          const wake = Number(existing.wake_at_ms);
          if (this.clock.now() >= wake) {
            this.storage.transactionSync(() => {
              this.storage.run(
                `UPDATE _premier_fibers SET status = 'COMPLETED', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING'`,
                [executionId, fiberId],
              );
            });
            return { parked: false, value: undefined };
          }
          return { parked: true, wakeAtMs: wake };
        }
        let durMs: number;
        try {
          durMs = duration();
        } catch (error) {
          return { parked: false, threw: true, error };
        }
        const now = this.clock.now();
        const wakeAt = typeof payload.deadline === "number" ? payload.deadline : now + durMs;
        const emptyBlob = encodeSafe(null);
        const doneNow = wakeAt <= now;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde) VALUES (?, ?, 'root', ?, 0, 0, 0, ${NEW_FIBER_FENCE}, 'Sleep', ?, ?, ?)`,
            [fiberId, executionId, doneNow ? "COMPLETED" : "WAITING", payload.label ?? "sleep", doneNow ? null : wakeAt, emptyBlob],
          );
        });
        return doneNow ? { parked: false, value: undefined } : { parked: true, wakeAtMs: wakeAt };
      }

      let wakeAt: number;
      try {
        const durMs = duration();
        wakeAt = typeof payload.deadline === "number" ? payload.deadline : this.clock.now() + durMs;
        if (payload.deadline !== undefined && wakeAt <= this.clock.now()) return { parked: false, value: undefined };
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
      if (fiberId !== "root") {
        // ADR-0014: durable child fiber waitEvent inside all/allSettled/race/any/map.
        const existing = this.storage.get(
          `SELECT status, wake_at_ms, slots_cde, unwind_cde, wait_event_token_hash FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
          [executionId, fiberId],
        );
        if (existing?.status === "COMPLETED") {
          return { parked: false, value: await this.#load(executionId, existing.slots_cde as ArrayLike<number>) };
        }
        if (existing?.status === "FAILED") {
          return { parked: false, threw: true, error: thrown(decodeSafe(existing.unwind_cde as ArrayLike<number>) as RecordedError) };
        }
        if (existing?.status === "CANCELLED") {
          return { parked: false, threw: true, error: new Error("Cancelled") };
        }
        if (branchAbortSignal?.aborted) {
          return { parked: false, threw: true, error: new Error("Cancelled") };
        }
        // P0-3 + P1-A + P0-1A: take ONLY an event allowed for this fiber (and NEVER while capability-locked!)
        let taken: { eventSeq: number; payload: unknown } | null = null;
        let rawVal: Uint8Array | null = null;
        if (existing?.wait_event_token_hash == null) {
          this.storage.transactionSync(() => {
            if (branchAbortSignal?.aborted) return;
            taken = this.#nextEvent(executionId, eventName, activeGen, fiberId) ?? null;
            if (!taken) return;
            this.#consumeEvent(taken.eventSeq);
            rawVal = this.#encFor(executionId, taken.payload, `waitEvent("${eventName}")`);
            if (existing) {
              this.storage.run(
                `UPDATE _premier_fibers SET status = 'COMPLETED', rng_seq = ?, wake_at_ms = NULL, wait_event_token_hash = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = ?`,
                [taken.eventSeq, rawVal, executionId, fiberId],
              );
            } else {
              this.storage.run(
                `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wait_event, wake_at_ms, slots_cde) VALUES (?, ?, 'root', 'COMPLETED', 0, 0, ?, ${NEW_FIBER_FENCE}, 'WaitEvent', ?, ?, NULL, ?)`,
                [fiberId, executionId, taken.eventSeq, payload.label ?? eventName, eventName, rawVal],
              );
            }
          });
        }
        if (taken) {
          if (rawVal && this.blobStore && (rawVal as Uint8Array).byteLength > this.spilloverThresholdBytes) {
            const spilled = await this.#spill(executionId, rawVal);
            if (this.#genLive(executionId, activeGen)) {
              this.storage.run(
                `UPDATE _premier_fibers SET slots_cde = ? WHERE execution_id = ? AND fiber_id = ? AND status = 'COMPLETED'`,
                [spilled, executionId, fiberId],
              );
            }
          }
          return { parked: false, value: (taken as { eventSeq: number; payload: unknown }).payload };
        }
        if (existing?.status === "WAITING") {
          if (existing.wake_at_ms != null && this.clock.now() >= Number(existing.wake_at_ms)) {
            const recorded: RecordedError = {
              name: "Error",
              code: "PREMIER_E_WAIT_TIMEOUT",
              message: `Timeout waiting for event "${eventName}"`,
            };
            this.storage.transactionSync(() => {
              this.storage.run(
                `UPDATE _premier_fibers SET status = 'FAILED', wake_at_ms = NULL, wait_event_token_hash = NULL, unwind_cde = ? WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING'`,
                [encodeSafe(recorded), executionId, fiberId],
              );
            });
            return { parked: false, threw: true, error: thrown(recorded) };
          }
          return { parked: true, wakeAtMs: existing.wake_at_ms != null ? Number(existing.wake_at_ms) : null };
        }
        let wakeAt: number | null = null;
        try {
          if (payload.timeout !== undefined && payload.timeout !== null) wakeAt = this.clock.now() + parseDurationMs(payload.timeout as string | number);
        } catch (error) {
          return { parked: false, threw: true, error };
        }
        const emptyBlob = encodeSafe(null);
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wait_event, wake_at_ms, slots_cde) VALUES (?, ?, 'root', 'WAITING', 0, 0, 0, ${NEW_FIBER_FENCE}, 'WaitEvent', ?, ?, ?, ?)`,
            [fiberId, executionId, payload.label ?? eventName, eventName, wakeAt, emptyBlob],
          );
        });
        return { parked: true, wakeAtMs: wakeAt };
      }

      const peek = this.#nextEvent(executionId, eventName, activeGen);
      if (peek) return { parked: false, eventSeq: peek.eventSeq, value: peek.payload };
      let wakeAt: number | null = null;
      try {
        // `timeout: 0` is a timeout too: it fires on the next turn unless the event is already there.
        if (payload.timeout !== undefined && payload.timeout !== null) wakeAt = this.clock.now() + parseDurationMs(payload.timeout as string | number);
      } catch (error) {
        return { parked: false, threw: true, error };
      }
      const compEncoded = await this.#encodePendingComp(executionId, frame.$comp);
      const slotsBlob = await this.#store(executionId, frame.s, "checkpoint");
      // On a connection that supports preparing SQL, compile the known continuation
      // when parking. A reopened connection simply prepares the same SQL on demand.
      if (this.storage.prepare) {
        try {
          const suffix = this.storage.reportsChanges ? "" : " RETURNING 1 AS inserted";
          const terminal = wf.terminalSteps?.[frame.$pc];
          const statements = terminal
            ? [SELECT_META, RUNNABLE, TERMINAL_WAIT, CONSUMED_EVENT, TERMINAL_RECEIPT + suffix, COMPLETE_EXECUTION, COMPLETE_ROOT]
            : [SELECT_META, RUNNABLE, TERMINAL_WAIT, CONSUMED_EVENT, RESUME_ROOT + suffix, FINISH_EXECUTION, FINISH_ROOT + suffix, AFTER_TERMINAL, SIMPLE_WAKE];
          if (!terminal && wf.dispatchSteps?.[frame.$pc] && this.storage.nestedSavepoints &&
              this.storage.transactionalAlarms) statements.push(CLAIM_STEP + suffix, CHARGE_WAKE, COMPLETE_STEP);
          for (const sql of statements) this.storage.prepare(sql);
        } catch (error) {
          if (this.#isFatal(error)) throw error;
          // Cache pressure or an unsupported hint cannot prevent the wait from committing.
        }
      }
      // Delivery during the asynchronous checkpoint write only buffered the event.
      // Decide whether to park in the same statement that makes the wait visible.
      const saved = this.storage.get(
        `UPDATE _premier_fibers SET status = CASE WHEN EXISTS (` +
           ` SELECT 1 FROM _premier_events WHERE execution_id = ? AND event_key = ? AND consumed = 0` +
             ` AND visible_gen <= ? AND (target_fiber_id IS NULL OR target_fiber_id = 'root')` +
         ` ) THEN 'READY' ELSE 'WAITING' END,` +
         ` pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'WaitEvent', wait_label = ?, wait_event = ?,` +
         ` wake_at_ms = ?, wait_event_token_hash = NULL, pending_comp = ?, slots_cde = ?` +
         ` WHERE execution_id = ? AND fiber_id = 'root' AND status != 'CANCELLING' AND pending_comp IS NOT 'CANCEL'` +
         ` RETURNING status`,
        [executionId, eventName, activeGen, frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label,
          eventName, wakeAt, compEncoded, slotsBlob, executionId],
      );
      if (!saved) return { parked: false, threw: true, error: new Error("Cancelled") };
      return saved.status === "READY" ? { parked: false, reenter: true } : { parked: true };
    }

    if (kind === "query" || kind === "queryLive") {
      const fn = payload.fn as BoundRepoQuery<any[], any>;
      const args = rtIdxHasOwn(payload, "args") && rtIdxIsArray(payload.args) ? rtIdxCopyArray(payload.args) : [];
      if (kind === "queryLive") {
        try {
          const val = executeRepoQuery(fn, args, {
            storage: this.storage,
            registry: this.repositories,
            tenantId: this.tenantId,
            cellId: this.doId,
            nowMs: this.clock.now(),
            drizzleRead: this.#drizzleRead,
          });
          return { parked: false, value: val };
        } catch (err) {
          return { parked: false, threw: true, error: err };
        }
      }
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, `query:${String(payload.label)}`);
      const where = [executionId, fiberId, stepKey];
      const cached = this.storage.get(`SELECT status, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
      if (cached) {
        if (cached.status === "COMPLETED" && cached.result_cde != null) {
          return { parked: false, value: await this.#load(executionId, cached.result_cde as ArrayLike<number>) };
        }
        if (cached.status === "FAILED" && cached.error_cde != null) {
          return { parked: false, threw: true, error: thrown(decodeSafe(cached.error_cde as ArrayLike<number>) as RecordedError) };
        }
      }
      try {
        const val = executeRepoQuery(fn, args, {
          storage: this.storage,
          registry: this.repositories,
          tenantId: this.tenantId,
          cellId: this.doId,
          nowMs: this.clock.now(),
          drizzleRead: this.#drizzleRead,
        });
        const resBlob = this.#encFor(executionId, val, `ctx.query("${String(payload.label)}")`);
        const storedVal = this.blobStore && resBlob.byteLength > this.spilloverThresholdBytes ? await this.#spill(executionId, resBlob) : resBlob;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde, generation) VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?, ?)`,
            [where[0], where[1], where[2], `idem:${stepKey}`, storedVal, activeGen],
          );
        });
        return { parked: false, value: this.#dec(resBlob) };
      } catch (err) {
        this.#journalRollback(where, activeGen, err);
        return { parked: false, threw: true, error: err };
      }
    }

    if (kind === "mutate" || kind === "mutateBatch") {
      let outboxSeq = 0;
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, String(payload.label));
      const repoOutbox = (item: { idempotencyKey?: string; targetKind: string; targetRef: string; payload: unknown; maxAttempts?: number }): string => {
        const key = item.idempotencyKey ?? this.#providerKey("ob", executionId, fiberId, `${stepKey}:${outboxSeq++}`);
        this.outbox.enqueueInTx(executionId, { ...item, idempotencyKey: key } as OutboxEnqueueInput);
        return key;
      };
      const repoEnv = {
        storage: this.storage,
        registry: this.repositories,
        tenantId: this.tenantId,
        cellId: this.doId,
        nowMs: this.clock.now(),
        drizzleWrite: this.#drizzleWrite,
        enqueueOutbox: repoOutbox,
      };
      const legacyOutbox = (item: OutboxEnqueueInput): void => {
        this.outbox.enqueueInTx(executionId, item);
      };
      let apply: () => unknown;
      if (kind === "mutateBatch") {
        const ops = payload.ops;
        if (!rtIdxIsArray(ops)) {
          return { parked: false, threw: true, error: coded("PREMIER_E517", "ctx.mutateBatch requires an array of operations") };
        }
        // Pre-transaction validation (0 SQL writes) across every op in the batch (single-shot resolveVerified, zero TOCTOU, zero iterator spreads)!
        const validatedOps: Array<{ resolved?: ResolvedRepoCall; fn?: unknown; args?: unknown[] }> = [];
        try {
          const opList = ops as Array<{ fn?: unknown; args?: unknown; spreadArgs?: readonly unknown[] }>;
          for (let oi = 0; oi < opList.length; oi++) {
            const opItem = opList[oi];
            const hasOwnSpread = opItem != null && typeof opItem === "object" && rtIdxHasOwn(opItem, "spreadArgs");
            const hasOwnArgs = opItem != null && typeof opItem === "object" && rtIdxHasOwn(opItem, "args");
            const rawArgs =
              hasOwnSpread && rtIdxIsArray(opItem.spreadArgs)
                ? rtIdxCopyArray(opItem.spreadArgs)
                : !hasOwnArgs || opItem.args === undefined
                  ? []
                  : [opItem.args];
            const itemFn = opItem != null && typeof opItem === "object" && rtIdxHasOwn(opItem, "fn") ? opItem.fn : undefined;
            const meta = getRepoMethodMeta(itemFn);
            if (meta) {
              const resolved = resolveAndValidateRepoCall(itemFn, rawArgs, this.repositories, "mutation");
              rtIdxPush(validatedOps, rtIdxFreeze({ resolved }));
            } else if (typeof itemFn === "function") {
              if (this.repositories.isStrict()) {
                throw coded(
                  "PREMIER_E517",
                  "Raw SQL callbacks in ctx.mutateBatch are forbidden on cells with ADR-0017 migrations or repositories; use a host-registered premier.repo mutation",
                );
              }
              rtIdxPush(validatedOps, rtIdxFreeze({ fn: itemFn, args: [hasOwnArgs ? opItem.args : undefined] }));
            } else {
              throw coded("PREMIER_E517", "Each ctx.mutateBatch item must provide a mutation function");
            }
          }
        } catch (err) {
          return { parked: false, threw: true, error: err };
        }
        apply = (): unknown => {
          const out: unknown[] = [];
          for (let vi = 0; vi < validatedOps.length; vi++) {
            const vop = validatedOps[vi];
            if (rtIdxHasOwn(vop, "resolved") && vop.resolved) {
              rtIdxPush(out, executeResolvedRepoMutation(vop.resolved, repoEnv));
            } else {
              if (this.repositories.isStrict()) {
                throw coded(
                  "PREMIER_E517",
                  "Raw SQL callbacks in ctx.mutateBatch are forbidden on cells with ADR-0017 migrations or repositories",
                );
              }
              rtIdxPush(out, (vop.fn as (s: MutateDb, a: unknown) => unknown)(sandboxedDb(this.storage, legacyOutbox), vop.args![0]));
            }
          }
          return out;
        };
      } else {
        const repoMeta = getRepoMethodMeta(payload.fn);
        if (repoMeta) {
          // Pre-transaction single-shot validation (0 SQL writes, zero TOCTOU): signature check, Standard Schema, 8 MiB cap!
          let resolved: ResolvedRepoCall;
          try {
            const hasOwnRest = rtIdxHasOwn(payload, "restArgs");
            const hasOwnSingle = rtIdxHasOwn(payload, "args");
            const rawArgs =
              hasOwnRest && rtIdxIsArray(payload.restArgs)
                ? rtIdxCopyArray(payload.restArgs)
                : !hasOwnSingle || payload.args === undefined
                  ? []
                  : [payload.args];
            resolved = resolveAndValidateRepoCall(payload.fn, rawArgs, this.repositories, "mutation");
          } catch (err) {
            return { parked: false, threw: true, error: err };
          }
          apply = (): unknown => executeResolvedRepoMutation(resolved, repoEnv);
        } else {
          if (this.repositories.isStrict()) {
            return {
              parked: false,
              threw: true,
              error: coded(
                "PREMIER_E517",
                "Raw SQL callbacks in ctx.mutate are forbidden on cells with ADR-0017 migrations or repositories; use a host-registered premier.repo mutation",
              ),
            };
          }
          apply = (): unknown =>
            (payload.fn as (s: MutateDb, a: unknown) => unknown)(
              sandboxedDb(this.storage, legacyOutbox),
              payload.args,
            );
        }
      }
      const where = [executionId, fiberId, stepKey];
      const done = this.storage.get(`SELECT status, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
      let resBlob: Uint8Array;
      if (done) {
        if (done.status === "COMPLETED" && done.result_cde != null) {
          return { parked: false, value: await this.#load(executionId, done.result_cde as ArrayLike<number>) };
        }
        if (done.status === "FAILED" && done.error_cde != null) {
          return { parked: false, threw: true, error: thrown(decodeSafe(done.error_cde as ArrayLike<number>) as RecordedError) };
        }
        // Pre-migration COMPLETED/NULL rows have already applied their SQL but lost the result.
        // Repeating that mutation would duplicate the effect.
        if (done.status !== "STAGED" || done.result_cde == null) {
          return { parked: false, threw: true, error: coded("PREMIER_E_MUTATION_RESULT_MISSING", `Cannot recover committed mutation "${String(payload.label)}"`) };
        }
        resBlob = this.#readMutationChunks(where, Number(decodeSafe(done.result_cde as ArrayLike<number>)));
      } else if (fiberId === "root") {
        // Commit the domain effect with the frame, or stage its result if the frame needs R2.
        return { parked: false, inTx: apply, stepWhere: where };
      } else {
        // Child fibers need a durable result until the entire group has settled.
        try {
          resBlob = this.storage.transactionSync(() => {
            const bytes = this.#encFor(executionId, apply(), `ctx.${kind}("${String(payload.label)}")`);
            this.#journalMutationResult(where, activeGen, bytes, Boolean(this.blobStore) && bytes.byteLength > this.spilloverThresholdBytes);
            return bytes;
          });
        } catch (err) {
          if (isFatalTurnAbort(err) || isTransientStorageError(err)) throw err;
          this.#journalRollback(where, activeGen, err);
          return { parked: false, threw: true, error: err };
        }
        if (!this.blobStore || resBlob.byteLength <= this.spilloverThresholdBytes) {
          return { parked: false, value: await this.#load(executionId, resBlob) };
        }
      }

      // The SQL already committed. Upload errors must retry the turn, never become a domain rollback.
      const spilled = await this.#spill(executionId, resBlob, fiberId === "root");
      if (!this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.${kind}("${String(payload.label)}") finished after its generation ended`) };
      }
      this.storage.transactionSync(() => this.#finishMutationSpill(where, spilled));
      return { parked: false, value: this.#dec(resBlob) };
    }

    if (kind === "continueAsNew") {
      if (fiberId !== "root") {
        const err = coded("PREMIER_E_CONTINUE_AS_NEW_IN_BRANCH", "ctx.continueAsNew cannot be called inside ctx.all/allSettled/race/any/map/retry");
        return { parked: false, threw: true, error: err };
      }
      const res = await this.#continueAsNew(
        executionId,
        wf,
        frame,
        activeGen,
        payload.nextInput,
        (payload.opts as { commitCompensations?: boolean } | undefined) ?? {},
      );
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
      // Keep attempts in chronological order when two reservations share a timestamp.
      const ledgerKey = `ai:v2:${sha256HexSync(JSON.stringify([executionId, fiberId, stepKey]))}`;
      let entryId = ledgerKey;
      let done: Record<string, unknown> | undefined;
      let poisonedErr: RecordedError | undefined;
      let shared = false;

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
          // Poison-pill cap: a call that a crash cuts off every time fails instead of burning money forever.
          if (row?.status === "RUNNING" && Number(row.attempts ?? 0) >= MAX_INTERRUPTED_RUNS) {
            poisonedErr = {
              name: "StepPoisonedError",
              code: "PREMIER_E_STEP_POISONED",
              message: `PREMIER_E_STEP_POISONED: durableGenerate("${label}") never finished in ${Number(row.attempts)} runs`,
            };
            this.storage.run(
              `UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [encodeSafe(poisonedErr), where[0], where[1], where[2]],
            );
            return;
          }
          // A row that a dead call left RESERVED keeps counting at its worst case, and the call that repeats it reserves again.
          // shortcut: at most two reservations per call site, so ten deploys cannot use up the budget. Reserve for each
          // repeat if providers turn out to bill calls that were cut off.
          const call = Number(row?.attempts ?? 0) + 1;
          if (call > 1) entryId = `${ledgerKey}#00000002`;
          shared = call > 2;
          if (!shared) {
            const committed = this.#committedAiNanos(executionId);
            if (committed + worstCaseNanos > this.maxBudgetNanos) {
              throw Object.assign(new Error(`AI budget cap exceeded: ${committed + worstCaseNanos} > ${this.maxBudgetNanos} usd_nanos`), {
                code: "PREMIER_E_AI_BUDGET_EXCEEDED",
              });
            }
            if (this.maxGenBudgetNanos !== undefined) {
              let genCommitted = 0n;
              const genRows = this.storage.all(
                `SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ? AND generation = ?`,
                [executionId, activeGen],
              );
              for (let gi = 0; gi < genRows.length; gi++) {
                const r = genRows[gi];
                if (r.status === "REFUNDED") continue;
                genCommitted += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
              }
              if (genCommitted + worstCaseNanos > this.maxGenBudgetNanos) {
                throw Object.assign(
                  new Error(`AI per-generation budget cap exceeded: ${genCommitted + worstCaseNanos} > ${this.maxGenBudgetNanos} usd_nanos`),
                  { code: "PREMIER_E_AI_BUDGET_EXCEEDED" },
                );
              }
            }
            this.storage.run(
              `INSERT INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms, generation) VALUES (?, ?, ?, 'RESERVED', ?, '0', ?, ?)`,
              [entryId, executionId, label, rtIdxBigIntToString(worstCaseNanos), this.clock.now(), activeGen],
            );
          }
          this.storage.run(
            `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, generation) VALUES (?, ?, ?, ?, 'RUNNING', ?, ?) ON CONFLICT (execution_id, fiber_id, step_key) DO UPDATE SET attempts = excluded.attempts`,
            [where[0], where[1], where[2], `idem:${stepKey}`, call, activeGen],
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

      if (this.storage.flush) await this.#flushWrites();
      const activeSecrets = new Set<string>();
      const secretResolver = this.#makeSecretResolver(executionId, activeSecrets);
      const ac = linkedAbort(branchAbortSignal);
      const traceparent = this.#turnMeta.get(executionId)?.traceparent;

      let out: unknown;
      let costNanos: bigint | undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let interceptedFromPrefix = false;
      let outBlob: Uint8Array | undefined;
      let failure: RecordedError | undefined;
      let preFlightError = false;
      let dispatched = false;
      const curStepNum = Number(
        this.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
      );
      try {
        const opts = payload.opts as {
          model?: string;
          prompt?: string;
          provider?: (o: unknown) => Promise<{ output?: unknown; costNanos?: bigint; inputTokens?: number; outputTokens?: number }>;
          schema?: unknown;
        } | undefined;
        const callOpts = { ...(opts ?? {}), secret: secretResolver, signal: ac.signal, ...(traceparent ? { traceparent } : {}) };
        if (ac.signal.aborted) {
          throw ac.signal.reason ?? new Error("Cancelled");
        }
        const invokeModel = async (): Promise<unknown> => {
          if (Object.hasOwn(this.mockAi, label)) {
            dispatched = true;
            const mock = this.mockAi[label];
            return typeof mock === "function"
              ? await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => (mock as (o: unknown) => unknown)(callOpts))
              : mock;
          }
          if (typeof opts?.provider === "function") {
            dispatched = true;
            const r = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => opts.provider!(callOpts));
            if (r !== null && typeof r === "object") {
              if ("costNanos" in r && r.costNanos !== undefined) {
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
              if (typeof r.inputTokens === "number" && Number.isFinite(r.inputTokens) && r.inputTokens >= 0) {
                inputTokens = Math.floor(r.inputTokens);
              }
              if (typeof r.outputTokens === "number" && Number.isFinite(r.outputTokens) && r.outputTokens >= 0) {
                outputTokens = Math.floor(r.outputTokens);
              }
            }
            return r !== null && typeof r === "object" && "output" in r ? r.output : r;
          }
          preFlightError = true;
          throw new Error(`No mockAi or provider configured for durableGenerate("${label}")`);
        };
        const capArgs = { model: opts?.model ?? "unknown", prompt: opts?.prompt ?? null };
        if (this.#capabilityInterceptor instanceof ReplayInterceptor) {
          const resWithOrigin = await this.#capabilityInterceptor.interceptWithOrigin(
            { step: curStepNum, capability: "llm", target: label, args: capArgs },
            invokeModel,
          );
          interceptedFromPrefix = resWithOrigin.fromPrefix;
          if (!resWithOrigin.ok) throw resWithOrigin.error;
          out = resWithOrigin.value;
        } else if (this.#capabilityInterceptor) {
          out = await this.#capabilityInterceptor.intercept(
            { step: curStepNum, capability: "llm", target: label, args: capArgs },
            invokeModel,
          );
        } else if (this.#replayRecorder) {
          const record = this.#recordCall(executionId, curStepNum, "llm", label, capArgs, activeSecrets);
          try {
            out = await invokeModel();
            record(true, out);
          } catch (error) {
            record(false, error);
            throw error;
          }
        } else {
          out = await invokeModel();
        }
        if (out instanceof Secret) throw new Error("PREMIER_E301: durableGenerate cannot return a raw Secret<T>");
        out = await validateWithSchema(opts?.schema, out, `durableGenerate("${label}")`);
        outBlob = this.#enc(out);
        if (holdsSecret(outBlob, activeSecrets)) throw secretExposed(`durableGenerate("${label}")`);
      } catch (err) {
        if (this.#isFatal(err)) {
          activeSecrets.clear();
          if (isReplayFatal(err)) {
            this.storage.run(`UPDATE _premier_ai_ledger SET status = 'REFUNDED', settled_nanos = '0' WHERE entry_id = ?`, [entryId]);
          }
          throw err;
        }
        failure = recordableError(err, makeScrubber(activeSecrets));
      } finally {
        ac.unlink();
        activeSecrets.clear();
      }

      // A cost the provider did not report is not guessed: the worst-case reservation stays.
      // Only a local pre-flight error or an abort BEFORE calling the provider is refunded to 0n; a post-dispatch abort may have been billed.
      // P1-3 / Round-3 P1-2: When satisfied from ReplayInterceptor prefix replay (`fromPrefix === true`), settle using
      // the recorded `llm_meta` cost, status, and token counts (per-call `fromPrefix` avoids shared-flag races across `ctx.all`)!
      let ledgerStatus: string;
      let settledNanos: bigint;
      const prefixMeta =
        costNanos === undefined &&
        interceptedFromPrefix &&
        this.#capabilityInterceptor instanceof ReplayInterceptor
          ? this.#capabilityInterceptor.takePrefixLlmMeta(curStepNum, label)
          : undefined;
      if (prefixMeta) {
        ledgerStatus = prefixMeta.status;
        settledNanos = prefixMeta.costNanos;
        if (inputTokens === undefined && prefixMeta.inputTokens !== undefined) inputTokens = prefixMeta.inputTokens;
        if (outputTokens === undefined && prefixMeta.outputTokens !== undefined) outputTokens = prefixMeta.outputTokens;
      } else if (costNanos !== undefined) {
        ledgerStatus = "SETTLED";
        settledNanos = costNanos;
      } else if (!shared && (preFlightError || !dispatched && (ac.signal.aborted || failure?.code === "PREMIER_E_REPLAY_EGRESS_DENIED"))) {
        ledgerStatus = "REFUNDED";
        settledNanos = 0n;
      } else {
        ledgerStatus = "AMBIGUOUS_ESTIMATE";
        settledNanos = worstCaseNanos;
      }
      if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `durableGenerate("${label}") finished after its generation ended; nothing was recorded`) };
      }
      const storedOut = failure ? null : await this.#spill(executionId, outBlob!);
      if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `durableGenerate("${label}") finished after its generation ended; nothing was recorded`) };
      }
      this.storage.transactionSync(() => {
        const settled = this.storage.get(
          `UPDATE _premier_ai_ledger SET status = ?, settled_nanos = ? WHERE entry_id = ? AND status = 'RESERVED' RETURNING entry_id`,
          [ledgerStatus, rtIdxBigIntToString(settledNanos), entryId],
        );
        // A replay prefix did not dispatch a provider request. Unpriced calls reserve budget only.
        if (settled && ledgerStatus === "SETTLED" && dispatched && !interceptedFromPrefix) {
          this.#metering?.recordAiSettlementInTx(settledNanos);
        }
        this.storage.run(
          `UPDATE _premier_steps SET status = ?, result_cde = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
          [failure ? "FAILED" : "COMPLETED", storedOut, failure ? encodeSafe(failure) : null, where[0], where[1], where[2]],
        );
      });
      if (this.#replayRecorder || this.#capabilityInterceptor instanceof ReplayInterceptor) {
        const optsMeta = payload.opts as { model?: string } | undefined;
        const commitStepNum = Number(
          this.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
        );
        this.#recordReplayMeta(executionId, {
          type: "llm_meta",
          step: commitStepNum,
          label,
          model: String(optsMeta?.model ?? "unknown"),
          costNanos: rtIdxBigIntToString(settledNanos),
          status: ledgerStatus,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
        });
        this.#recordReplayMeta(executionId, {
          type: "step_commit",
          step: commitStepNum,
          label,
          status: failure ? "FAILED" : "COMPLETED",
          generation: activeGen,
        });
      }
      this.maybeCrash(`after-generate:${label}`);
      return failure ? { parked: false, threw: true, error: thrown(failure) } : { parked: false, value: this.#dec(outBlob!) };
    }

    if (kind === "step") {
      const label = String(payload.label);
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, label);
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
        if (comp && (this.#continueAsNewUnwind.has(executionId) || frame.$comp?.t === 5)) {
          throw new IllegalStateError(`IllegalStateError: cannot register compensation on ctx.step("${label}") during continueAsNew (t: 5) unwind`);
        }
        // Encoded before the body runs: captures that cannot be stored fail the step while nothing has happened yet.
        if (comp?.captures !== undefined) capturesBlob = this.#encFor(executionId, comp.captures, `ctx.step("${label}") compensation`);
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }

      // A normal first dispatch needs one durable intent, not a read followed
      // by an unconditional insert. Capture parity before taking ownership.
      // On conflict, recovery must use the stored key and attempt count.
      const snapshot = () => {
        // This envelope is the same pre-dispatch snapshot only when the
        // original switch did no work on the frame. Keep the isolated copy
        // and verify both copies after the provider, as for a normal step.
        const beforeBytes = prepared?.unchanged ? prepared.row.slots_cde as Uint8Array : this.#enc(frame.s);
        return { beforeBytes, snap: this.#dec(beforeBytes) as Record<string, unknown> };
      };
      let captured: ReturnType<typeof snapshot> | undefined;
      let claimedKey = prepared?.providerKey;
      if (prepared && prepared.key !== stepKey) throw new Error("Dispatch descriptor does not match the compiled step");
      const claim = fiberId === "root" && !comp && payload.idempotent !== true && !this.hasStepHooks();
      if (charge && !claim) this.storage.run(CHARGE_STEP, charge);
      if (claim && !prepared) {
        const shadow = this.#stepShadows.has(frame);
        try { if (!shadow) captured = snapshot(); }
        catch (error) {
          // An already committed receipt doesn't need a new parity snapshot.
          if (charge) this.storage.run(CHARGE_STEP, charge);
          if (isFatalTurnAbort(error)) throw error;
          if (!this.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=? AND fiber_id=? AND step_key=?", where)) throw error;
        }
        if (shadow || captured) {
          const key = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : this.#providerKey("idem", executionId, fiberId, stepKey);
          const insert = () => changed(this.storage, CLAIM_STEP,
              [executionId, fiberId, stepKey, key, activeGen]);
          const inserted = charge ? this.storage.transactionSync(() => {
            this.storage.run(CHARGE_STEP, charge);
            return insert();
          }) : insert();
          if (inserted) claimedKey = key;
        }
      }
      const existing = claimedKey !== undefined ? undefined : this.storage.get(
        `SELECT status, attempts, runs, result_cde, error_cde, idempotency_key FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        where,
      );
      if (claim && claimedKey === undefined && !existing) throw new Error("Step intent was not persisted");
      // A provider may have accepted the first attempt even if its receipt never arrived.
      // Preserve that attempt's persisted key across retries, cold starts and config changes.
      const idempotencyKey = claimedKey ?? (existing
        ? String(existing.idempotency_key)
        : typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : this.#providerKey("idem", executionId, fiberId, stepKey));
      if (existing?.status === "COMPLETED") {
        if (comp && branchComps) rtIdxPush(branchComps, stepKey); // its row was committed with the result
        return { parked: false, value: await this.#load(executionId, existing.result_cde as ArrayLike<number>) };
      }
      // A step that failed for good stays failed: the workflow gets the same error and the body does not run again.
      if (existing?.status === "FAILED") {
        if (comp && branchComps) rtIdxPush(branchComps, stepKey); // a step whose result could not be stored still registered its compensation
        return { parked: false, threw: true, error: thrown(decodeSafe(existing.error_cde as ArrayLike<number>) as RecordedError) };
      }
      // Every start of the body is counted before it runs, and a recorded error levels the counts again.
      const cutOffRuns = existing?.status === "RUNNING" ? Number(existing.runs ?? 0) - Number(existing.attempts ?? 0) : 0;
      // The provider may have accepted the run that was cut off, and its answer to the same key tells what to undo. So the
      // call is made again even when the run is cancelled or the group has been decided without it, the abort reaches it
      // late, and its undo is stored first: by the time of another crash the workflow may be past the group.
      let owed = cutOffRuns > 0 && !!comp;
      const optedIn = payload.compensateOnAmbiguousTimeout === true;
      // An opted-in step has its undo stored, and a cancel takes it as it stands, like that of a call in flight.
      if (branchAbortSignal?.aborted && !this.#lost && (!owed || (optedIn && this.#isCancelling(executionId)))) {
        return { parked: false, threw: true, error: branchAbortSignal.reason };
      }
      if (fiberId !== "root" && backoffMs > 0) {
        // ADR-0014: durable step retry backoff inside a child branch via child fiber row.
        const childRetry = this.storage.get(
          `SELECT status, wake_at_ms FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
          [executionId, fiberId],
        );
        if (childRetry?.status === "CANCELLED" && !owed) return { parked: false, threw: true, error: new Error("Cancelled") };
        if (childRetry?.status === "WAITING" && childRetry.wake_at_ms != null) {
          const wake = Number(childRetry.wake_at_ms);
          if (this.clock.now() < wake) return { parked: true, wakeAtMs: wake };
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING'`,
              [executionId, fiberId],
            );
          });
        }
      }
      // Stored before any row that registers the compensation names it; pin until this step's commit/exit so a turn-end `#collect` cannot delete a detached race loser's capture blob.
      let capPinKey: string | null = null;
      let dispatchKey: string | undefined;
      if (capturesBlob && this.blobStore && capturesBlob.byteLength > this.spilloverThresholdBytes) {
        if (fiberId !== "root" && !this.#genLive(executionId, activeGen)) {
          return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") ran after its generation ended; nothing was recorded`) };
        }
        capturesBlob = await this.#spill(executionId, capturesBlob);
        capPinKey = extractSpilloverKey(capturesBlob);
        if (capPinKey) this.#pinBlob(capPinKey);
      }
      try {
      if (fiberId !== "root") {
        this.#inFlight.add(stepKey);
        if (comp) this.#undoable++;
      }
      const registerUndo = (args: Uint8Array, noResult: boolean, late?: boolean) => this.#registerCompensation(
        executionId, fiberId, stepKey, `compensate:${label}`, comp!.handler, capturesBlob, args, noResult, activeGen, late);
      // Poison pill: a body that keeps taking the process down (out of memory, say) is failed instead of re-run forever.
      if (cutOffRuns >= MAX_INTERRUPTED_RUNS) {
        const recorded: RecordedError = {
          name: "StepPoisonedError",
          code: "PREMIER_E_STEP_POISONED",
          message: `PREMIER_E_STEP_POISONED: step "${label}" never finished in ${cutOffRuns} runs`,
        };
        this.storage.transactionSync(() => {
          this.storage.run(`UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [encodeSafe(recorded), where[0], where[1], where[2]]);
          // The body ran, maybe in part: its undo is owed, with no result to hand it.
          if (comp) registerUndo(encodeSafe(undefined), true);
        });
        if (comp && branchComps) rtIdxPush(branchComps, stepKey);
        return { parked: false, threw: true, error: thrown(recorded) };
      }

      // ADR-0015 §2.1: 1-phase fast path for explicitly idempotent, compensation-free root steps skips pre-IO PENDING writes.
      const fastOnePhase = !existing && payload.idempotent === true && !comp && fiberId === "root";
      const compensateOnAmbiguous = !!comp && (optedIn || owed);
      // The undo row is also the durable ambiguity marker. An interrupted dispatch and a
      // timeout both leave it behind, even when a later attempt gets an ordinary rejection.
      const intent = "execution_id = ? AND fiber_id = ? AND comp_key = ? AND status IN ('PENDING', 'LOSER') AND no_result = 1";
      let ambiguous = !!comp && optedIn && !!existing && !!this.storage.get(
        `SELECT 1 AS present FROM _premier_compensations WHERE ${intent}`, where,
      );
      const clearRejectedIntent = () => {
        if (compensateOnAmbiguous && !ambiguous) {
          this.storage.run(`DELETE FROM _premier_compensations WHERE ${intent}`, where);
        }
      };
      // Runs in the transaction that stores what the step did: a step that happened is never without its undo.
      const storeUndo = (args: Uint8Array, noResult: boolean, late: boolean) => {
        if (!compensateOnAmbiguous) return registerUndo(args, noResult, late);
        this.storage.run(
          `UPDATE _premier_compensations SET args_cde = ?, no_result = ?${late ? ", status = 'LOSER'" : ""} WHERE ${intent}`,
          [args, noResult ? 1 : 0, ...where],
        );
      };
      // `late`: no turn will run the undo, because the race chose another branch or the run or its generation is over.
      const standing = () => {
        const status = fiberId === "root" ? "RUNNING" : this.#genStatus(executionId, activeGen);
        const over = !status || status === "FAILED" || status === "CANCELLED";
        return { live: !!status, late: !!comp && (over || !!this.#losingRace(executionId, fiberId)) };
      };
      let stepRowCreated = Boolean(existing);
      if (!fastOnePhase && claimedKey === undefined && !existing) {
        // Record RUNNING without advancing rng_seq/pc: a crash before the step commits re-enters the same PC with the same ctx.uuid() values.
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, generation) VALUES (?, ?, ?, ?, 'RUNNING', 0, ?)`,
            [where[0], where[1], where[2], idempotencyKey, activeGen],
          );
        });
        stepRowCreated = true;
      }

      this.maybeCrash(`before-step:${label}`);

      const activeSecrets = new Set<string>();
      const secretResolver = this.#makeSecretResolver(executionId, activeSecrets);
      const traceparent = this.#turnMeta.get(executionId)?.traceparent;

      // Attempts that ended in an error are counted in storage, so an eviction does not start the count over.
      let attempt = Number(existing?.attempts ?? 0);
      let failure: unknown;
      let res: unknown;
      let encodedRes: Uint8Array | undefined;
      let storedRes: Uint8Array | undefined;
      let ran = false;
      while (true) {
        attempt++;
        // ADR-0004 §2.4 v3 Parity Guard (active in BOTH dev & prod): encode `frame.s` BEFORE
        // bumping `runs` or running `payload.run` (so an unstorable frame fails before side effects
        // execute!) using a true CDE copy-on-capture snapshot (zero Proxies: preserves DAG sharing,
        // Map/Set key identity, `structuredClone`, and `Object.freeze`, while isolating `orig` across
        // retries and catching ALL in-place mutations including Date/Uint8Array/Map/Set/defineProperty).
        let shadowEntry = this.#stepShadows.get(frame);
        let pendingSnap: { beforeBytes: Uint8Array; snap: Record<string, unknown> } | undefined;
        if (!shadowEntry) pendingSnap = captured ?? snapshot();
        captured = undefined;
        if (claimedKey !== undefined && !stepRowCreated) {
          stepRowCreated = true;
        } else if (stepRowCreated) {
          this.storage.transactionSync(() => {
            this.storage.run(`UPDATE _premier_steps SET runs = runs + 1 WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
            if (compensateOnAmbiguous && !ambiguous) registerUndo(encodeSafe(undefined), true);
          });
          if (compensateOnAmbiguous && fiberId !== "root" && !dispatchKey) {
            dispatchKey = `${executionId}\0${stepKey}`;
            this.#dispatchingCompensable.set(dispatchKey, this.clock.now() + 30_000);
          }
        }
        const ac = owed ? linkedAbort(this.#turnAborts.get(executionId)?.signal, branchAbortSignal) : linkedAbort(branchAbortSignal);
        const t0 = performance.now();
        this.#emit("step_start", executionId, { label, attempt, fiberId });
        if (!shadowEntry) {
          shadowEntry = { orig: frame.s, snap: pendingSnap!.snap, beforeBytes: pendingSnap!.beforeBytes, depth: 0, detached: false };
          this.#stepShadows.set(frame, shadowEntry);
          frame.s = shadowEntry.snap;
        }
        shadowEntry.depth++;
        let skipped = false;
        try {
          if (this.storage.flush) {
            await this.#flushWrites();
            if (branchAbortSignal?.aborted && !owed) {
              skipped = true;
              attempt--;
              throw branchAbortSignal.reason;
            }
          }
          const runStepBody = () =>
            stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => {
              const failure = this.stepFailureHook?.(label, executionId);
              if (failure) throw failure;
              return (payload.run as (s: unknown) => unknown)({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver, ...(traceparent ? { traceparent } : {}) });
            });
          if (this.#capabilityInterceptor || this.#replayRecorder) {
            const curStepNum = Number(
              this.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
            );
            const stepCapArgs = { label, attempt };
            if (this.#capabilityInterceptor) {
              res = await this.#capabilityInterceptor.intercept(
                { step: curStepNum, capability: "step", target: label, args: stepCapArgs },
                runStepBody,
              );
            } else {
              const record = this.#recordCall(executionId, curStepNum, "step", label, stepCapArgs, activeSecrets);
              try {
                res = await runStepBody();
                record(true, res);
              } catch (error) {
                record(false, error);
                throw error;
              }
            }
          } else {
            res = await runStepBody();
          }
        } catch (err) {
          ac.unlink();
          if (this.#isFatal(err)) {
            activeSecrets.clear();
            throw err;
          }
          if (comp && !skipped && (optedIn ? isAmbiguousStepError(err, ac.signal.aborted) : owed && ac.signal.aborted)) ambiguous = true;
          // If the failed attempt mutated `orig` (through an early closure capture) before throwing,
          // fail immediately with E221/E301 instead of retrying on corrupted outer state.
          // Skip when `shadowEntry.detached` (a slow race/any loser whose root already moved on).
          try {
            this.#verifyStepState(label, activeSecrets, shadowEntry, false);
          } catch (violation) {
            failure = violation;
            this.#emit("step_end", executionId, { label, fiberId, attempt, durationMs: performance.now() - t0, status: "error", ...errInfo(recordableError(failure, makeScrubber(activeSecrets))) });
            break;
          }
          failure = err;
          owed = false;
          // Scrubbed: an observer's logs must not get a secret the step resolved.
          const ev = { label, fiberId, attempt, durationMs: performance.now() - t0, status: "error", ...errInfo(recordableError(err, makeScrubber(activeSecrets))) };
          if (attempt >= maxAttempts || branchAbortSignal?.aborted) {
            this.#emit("step_end", executionId, ev);
            break;
          }
          this.#emit("step_retry", executionId, ev);
          const wakeAt = backoffMs > 0 ? this.clock.now() + backoffMs : null;
          this.storage.transactionSync(() => {
            clearRejectedIntent();
            if (!stepRowCreated) {
              this.storage.run(
                `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, runs, generation) VALUES (?, ?, ?, ?, 'RUNNING', ?, ?, ?)`,
                [where[0], where[1], where[2], idempotencyKey, attempt, attempt, activeGen],
              );
              stepRowCreated = true;
            } else {
              this.storage.run(`UPDATE _premier_steps SET attempts = ?, runs = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [attempt, attempt, where[0], where[1], where[2]]);
            }
            // The frame stays at this step's PC, so waking re-enters the step with the stored attempt count.
            if (wakeAt !== null) {
              if (fiberId === "root") {
                this.storage.run(
                  `UPDATE _premier_fibers SET status = 'WAITING', wait_kind = 'Retry', wait_label = ?, wake_at_ms = ? WHERE execution_id = ? AND fiber_id = 'root'`,
                  [label, wakeAt, executionId],
                );
              } else {
                const emptyBlob = encodeSafe(null);
                this.storage.run(
                  `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
                   ` VALUES (?, ?, 'root', 'WAITING', 0, 0, 0, ${NEW_FIBER_FENCE}, 'Retry', ?, ?, ?)` +
                   ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'WAITING', wait_kind = 'Retry', wait_label = excluded.wait_label, wake_at_ms = excluded.wake_at_ms`,
                  [fiberId, executionId, label, wakeAt, emptyBlob],
                );
              }
            }
          });
          if (wakeAt === null) continue;
          activeSecrets.clear();
          return { parked: true, wakeAtMs: wakeAt };
        } finally {
          if (--shadowEntry.depth === 0 && !shadowEntry.detached) {
            frame.s = shadowEntry.orig;
            this.#stepShadows.delete(frame);
          }
        }
        ac.unlink();
        ran = true;
        this.maybeCrash(`after-run:${label}`);
        // The body ran, so nothing from here on may run it again: a result that cannot be kept fails the step for good.
        try {
          this.#verifyStepState(label, activeSecrets, shadowEntry, true);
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
        if (encodedRes) {
          try {
            // Never upload for a detached loser from a superseded generation.
            storedRes = batch || (fiberId !== "root" && !this.#genLive(executionId, activeGen))
              ? encodedRes : await this.#spill(executionId, encodedRes);
          } catch (err) {
            // A deterministic budget rejection after the effect ran owes the same undo as an unencodable result.
            // Transient storage failures still use the normal turn retry, unless no turn will come back for the step.
            if (codeOf(err) !== "PREMIER_E_CIRCUIT_BREAKER_SPILL" && !standing().late) throw err;
            failure = err;
            encodedRes = undefined;
          }
        }
        this.#emit("step_end", executionId, { label, fiberId, attempt, durationMs: performance.now() - t0, status: encodedRes ? "ok" : "error", ...(encodedRes ? {} : errInfo(recordableError(failure, makeScrubber(activeSecrets)))) });
        break;
      }

      const { live, late } = standing();
      // A branch that outlived its run (a race loser after continueAsNew or a prune) writes nothing into a newer
      // generation but the undo it owes, which a pruned run has no place for.
      if (!live) {
        activeSecrets.clear();
        if (comp && (ran || ambiguous) && this.storage.get("SELECT 1 FROM _premier_executions WHERE execution_id = ?", [executionId])) {
          this.storage.transactionSync(() => storeUndo(encodedRes ?? encodeSafe(undefined), !encodedRes, true));
          this.#settleLateLoser(executionId, wf, fiberId);
        }
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") finished after its generation ended; nothing was recorded`) };
      }
      if (!encodedRes) {
        const recorded = recordableError(failure, makeScrubber(activeSecrets));
        activeSecrets.clear();
        const needsComp = Boolean(comp && (ran || ambiguous));
        this.storage.transactionSync(() => {
          if (!stepRowCreated) {
            this.storage.run(
              `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, runs, error_cde, generation) VALUES (?, ?, ?, ?, 'FAILED', ?, ?, ?, ?)`,
              [where[0], where[1], where[2], idempotencyKey, attempt, attempt, encodeSafe(recorded), activeGen],
            );
          } else {
            this.storage.run(
              `UPDATE _premier_steps SET status = 'FAILED', attempts = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [attempt, encodeSafe(recorded), where[0], where[1], where[2]],
            );
          }
          // The body ran (or opt-in compensateOnAmbiguousTimeout), so its undo is owed with no result to hand it.
          if (needsComp) storeUndo(encodeSafe(undefined), true, late);
          else clearRejectedIntent();
          if (fiberId !== "root") this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`, [executionId, fiberId]);
        });
        if (needsComp && branchComps) rtIdxPush(branchComps, stepKey);
        if (ran && recorded.code === "PREMIER_E_CIRCUIT_BREAKER_SPILL") {
          this.#emit("dead_letter", executionId, { reason: "circuit_breaker_spill", code: recorded.code, error: recorded });
        }
        if (this.#replayRecorder || this.#capabilityInterceptor instanceof ReplayInterceptor) {
          const commitStepNum = Number(
            this.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
          );
          this.#recordReplayMeta(executionId, { type: "step_commit", step: commitStepNum, label, status: "FAILED", generation: activeGen });
        }
        this.maybeCrash(`after-step:${label}`);
        if (needsComp && late) this.#settleLateLoser(executionId, wf, fiberId);
        return { parked: false, threw: true, error: thrown(recorded) };
      }

      const receipt = () => {
        if (!stepRowCreated) {
          this.storage.run(
            `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, runs, result_cde, generation) VALUES (?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?)`,
            [where[0], where[1], where[2], idempotencyKey, attempt, attempt, storedRes, activeGen],
          );
        } else {
          this.storage.run(
            `UPDATE _premier_steps SET status = 'COMPLETED', attempts = ?, result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
            [attempt, storedRes, where[0], where[1], where[2]],
          );
        }
        if (comp) storeUndo(storedRes!, false, late);
        if (fiberId !== "root") this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`, [executionId, fiberId]);
      };
      if (batch && !comp && !this.hasStepHooks() && !this.#stepShadows.has(frame)) {
        activeSecrets.clear();
        return { parked: false, inlineStep: { receipt, encoded: encodedRes } };
      }
      this.storage.transactionSync(receipt);
      if (this.#replayRecorder || this.#capabilityInterceptor instanceof ReplayInterceptor) {
        const commitStepNum = Number(
          this.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
        );
        this.#recordReplayMeta(executionId, { type: "step_commit", step: commitStepNum, label, status: "COMPLETED", generation: activeGen });
      }
      if (comp && branchComps) rtIdxPush(branchComps, stepKey);
      activeSecrets.clear();
      this.maybeCrash(`after-step:${label}`);
      if (late) this.#settleLateLoser(executionId, wf, fiberId);
      return { parked: false, value: this.#dec(encodedRes!) };
      } finally {
        // Nothing may be awaited between queueing a late undo and this: see `undoable`.
        if (fiberId !== "root") {
          this.#inFlight.delete(stepKey);
          if (comp) this.#undoable--;
        }
        if (dispatchKey) this.#dispatchingCompensable.delete(dispatchKey);
        if (capPinKey) this.#unpinBlob(capPinKey);
      }
    }

    if (kind === "all" || kind === "allSettled") {
      // ADR-0014: concurrent fan-out with durable child fibers (sleep, waitEvent, retry backoff).
      // In `all`, the first failure aborts siblings; in `allSettled`, every branch runs to settlement.
      const isSettled = kind === "allSettled";
      if (!Array.isArray(payload.ops) || !payload.ops.every((o) => o instanceof DurableOp)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_OP_NOT_AWAITED", `ctx.${kind} expects an array of durable operations`) };
      }
      const ops = payload.ops as DurableOp[];
      if (ops.length === 0) return { parked: false, value: [] };
      const joinPrefix = `${fiberId}.${kind}`;
      // P1-B: replay memoized non-root combinator settlement so outer Join re-entry never sees stale CANCELLED siblings.
      const memo = this.#groupMemo(executionId, joinPrefix, branchComps);
      if (memo && !memo.open) return memo.threw ? memo : { parked: false, value: await this.#load(executionId, memo.value as ArrayLike<number>) };
      const ac = linkedAbort(branchAbortSignal);
      let failure: OpResult | undefined = memo;
      let failed: Promise<void> | void = undefined;
      if (failure) ac.abort(failure.error);
      const perBranchComps: string[][] = [];
      for (let bi = 0; bi < ops.length; bi++) rtIdxPush(perBranchComps, []);
      const join = this.#openJoin(executionId, frame, ac.signal, ops.length);
      let settled: OpResult[];
      try {
        settled = await Promise.all(
          ops.map((childOp, idx) =>
            this.#branch(join, perBranchComps[idx], () => this.#handleSuspendOp(
              executionId,
              wf,
              frame,
              childOp,
              activeGen,
              `${joinPrefix}.${idx}`,
              ac.signal,
              perBranchComps[idx],
            ), (res) => {
              if (!isSettled && res.threw && !failure) {
                failure = res;
                failed = this.#failGroup(executionId, joinPrefix, kind, res.error, ac);
                failed?.catch(() => {}); // awaited below, once every branch has ended
              }
              return res;
            }),
          ),
        );
        await failed;
      } finally {
        ac.unlink();
      }
      this.#orderBranchCompensations(executionId, perBranchComps, branchComps);

      const cleanup = await finishSiblings(joinPrefix, !!failure);
      if (cleanup) return cleanup;
      if (failure) return this.#endFailedGroup(executionId, joinPrefix, kind, failure, fiberId === "root");
      if (settled.some((r) => r.parked)) {
        const minWake = this.#minWakeAt(settled);
        return fiberId === "root" ? this.#parkRootJoin(executionId, kind, minWake, activeGen) : { parked: true, wakeAtMs: minWake };
      }
      const outVal = isSettled
        ? settled.map((r) =>
            r.threw
              ? ({ status: "rejected", reason: this.#safeSettledReason(executionId, r.error) } as const)
              : ({ status: "fulfilled", value: r.value } as const),
          )
        : settled.map((r) => r.value);
      if (fiberId !== "root") {
        this.#memoGroup(executionId, joinPrefix, kind, await this.#store(executionId, outVal, `ctx.${kind}`));
      }
      // P0: at root, child fibers are deleted atomically inside writeFrame's transactionSync once the new $pc commits.
      return { parked: false, value: outVal };
    }

    if (kind === "race" || kind === "any") {
      const isAny = kind === "any";
      if (!Array.isArray(payload.ops) || !payload.ops.every((o) => o instanceof DurableOp)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_OP_NOT_AWAITED", `ctx.${kind} expects an array of durable operations`) };
      }
      const ops = payload.ops as DurableOp[];
      const raceKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, isAny ? "__any__" : "__race__");
      const raceWhere = [executionId, fiberId, raceKey];
      // The branches' fiber ids name this race/any site, so two sites of one fiber never see each other's rows. No `_`
      // in it: that is a LIKE wildcard.
      const racePrefix = `${fiberId}.${kind}.g${activeGen}-p${frame.$pc}-l${frame.$loop}`;
      // A loser that completed anyway did work nobody wants: its compensations run now, not at some later rollback.
      // One that fails is noted on the race's own row, so the race throws for it after a crash as well.
      const settleLosers = async (value: unknown, winnerErr?: unknown): Promise<OpResult> => {
        const cleanup = await finishSiblings(racePrefix, true);
        if (cleanup) return cleanup;
        await this.#runCompensations(executionId, wf, `status = 'LOSER' AND fiber_id LIKE ?`, [`${racePrefix}.%`], new Set(), raceWhere);
        if (winnerErr !== undefined) return { parked: false, threw: true, error: winnerErr };
        const failed = this.storage.get(`SELECT error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, raceWhere)?.error_cde;
        if (failed) return { parked: false, threw: true, error: thrown(decodeSafe(failed as ArrayLike<number>) as RecordedError) };
        return { parked: false, value };
      };
      // The decision is one row, stored before a loser is aborted or journaled: whatever a crash cuts off after it, the
      // replay honours it and carries on from there. 0.1.8 wrote the same row later, with the losers already settled.
      const decided = this.storage.get(
        `SELECT status, idempotency_key, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        raceWhere,
      );
      const decide = (outcome: string, error?: RecordedError, result?: Uint8Array) => this.storage.run(
        `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde, error_cde, generation) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [raceWhere[0], raceWhere[1], raceWhere[2], `idem:${raceKey}:${outcome}`, error ? "FAILED" : "COMPLETED", result ?? null, error ? encodeSafe(error) : null, activeGen],
      );
      if (!decided && ops.length === 0) {
        return {
          parked: false,
          threw: true,
          error: isAny ? new AggregateError([], "All promises were rejected") : new Error("Empty ctx.race"),
        };
      }

      const ac = linkedAbort(branchAbortSignal);
      const perBranchComps: string[][] = [];
      for (let bi = 0; bi < ops.length; bi++) rtIdxPush(perBranchComps, []);
      const settled: Array<OpResult | undefined> = new Array(ops.length);
      let winnerIdx = Number(/:win:(\d+)$/.exec(String(decided?.idempotency_key))?.[1] ?? -1);
      let remaining = 0;
      let winnerCommitted = false;
      let branchFatal: unknown = undefined;
      let hasBranchFatal = false;

      let resolveRace!: () => void;
      let rejectRace!: (err: unknown) => void;
      const raceDecision = new Promise<void>((res, rej) => {
        resolveRace = res;
        rejectRace = rej;
      });
      const lose = () => {
        ac.abort(new Error(`Lost ${kind} to branch ${winnerIdx}`));
        resolveRace();
      };
      const win = (idx: number, res: OpResult) => {
        winnerIdx = idx;
        // Nothing is decided yet, so no loser hears of it: the next turn finds every branch as it was.
        const failed = rejectRace;
        const store = (blob?: Uint8Array) => {
          if (this.#genLive(executionId, activeGen)) decide(`win:${idx}`, res.threw ? recordableError(res.error, (s) => this.#scrub(s)) : undefined, blob);
          return this.storage.flush ? this.#flushWrites().then(lose) : lose();
        };
        try {
          const blob = res.threw ? undefined : this.#encFor(executionId, res.value, `ctx.${kind}`);
          // With nothing to wait for, the losers hear of it before any of them runs on.
          (blob && (this.blobStore || this.compressCheckpoints) ? this.#spill(executionId, blob).then(store) : store(blob))?.catch(failed);
        } catch (err) {
          failed(err);
        }
      };

      // A decided race enters its branches again only if a crash cut a step off in one.
      const branches = decided && (winnerIdx < 0 || !this.#cutOff(executionId, racePrefix).length) ? [] : ops;
      if (decided) lose();
      remaining = branches.length;
      const join = this.#openJoin(executionId, frame, ac.signal, branches.length);
      const branchPromises = branches.map((childOp, idx) =>
        this.#branch(
          join,
          perBranchComps[idx],
          () => this.#handleSuspendOp(
            executionId,
            wf,
            frame,
            childOp,
            activeGen,
            `${racePrefix}.${idx}`,
            ac.signal,
            perBranchComps[idx],
          ),
          (res) => {
            settled[idx] = res;
            remaining--;
            // P1-2: ctx.race settles on first non-parked settlement (fulfilled OR rejected per ADR-0014 §2.3);
            // ctx.any settles on first fulfillment, ignoring rejections unless all branches fail.
            const wins = isAny ? !res.parked && !res.threw : !res.parked;
            if (winnerIdx === -1 && wins) {
              win(idx, res);
            } else if (winnerIdx === -1 && remaining === 0) {
              resolveRace();
            } else if (winnerCommitted && idx !== winnerIdx && perBranchComps[idx].length > 0) {
              this.#settleLateLoser(executionId, wf, `${racePrefix}.${idx}`);
            }
            return res;
          },
          (err) => {
            remaining--;
            if (!hasBranchFatal) {
              hasBranchFatal = true;
              branchFatal = err;
            }
            if (!winnerCommitted) rejectRace(err);
          },
        ),
      );
      // Mark branch promises as observed immediately so same-microtask sibling rejections never leak unhandledRejection
      // while preserving rejection propagation through `branchFatal` / `Promise.all(branchPromises)`.
      for (const p of branchPromises) void p.catch(() => {});

      try {
        await raceDecision;
      } finally {
        // Losers were aborted with the winner (or all settled): a later cancel has nothing left to reach through it.
        ac.unlink();
      }
      if (hasBranchFatal) throw branchFatal;
      if (winnerIdx === -1 && !decided) {
        if (settled.some((r) => r?.parked)) {
          const minWake = this.#minWakeAt(settled);
          return fiberId === "root" ? this.#parkRootJoin(executionId, kind, minWake, activeGen) : { parked: true, wakeAtMs: minWake };
        }
        const cleanup = await finishSiblings(racePrefix, false);
        if (cleanup) return cleanup;
        this.#orderBranchCompensations(executionId, perBranchComps, branchComps);
        if (isAny) {
          const aggErr = new AggregateError(
            settled.map((r) => r?.error ?? new Error("Branch failed")),
            "All promises were rejected",
          );
          if (fiberId === "root") {
            return { parked: false, threw: true, error: aggErr, releaseChildEventsOnUnwind: true };
          }
          // P2-b + P2-c: memoize terminal AggregateError for non-root ctx.any AND release any events taken by failed branches.
          this.storage.transactionSync(() => {
            const [over, params] = this.#overFibers(executionId, wf, racePrefix);
            this.#releaseAndDeleteChildFibers(executionId, `${over} AND wait_kind IS NOT 'Call'`, params);
            decide("all-failed", recordableError(aggErr, (s) => this.#scrub(s)));
          });
          return { parked: false, threw: true, error: aggErr };
        }
        return settled[0] ?? { parked: false, threw: true, error: new Error("Empty ctx.race") };
      }

      // Cancel durable child fibers of losing branches immediately, then wait briefly for fast-settling async losers.
      this.#cancelChildFibers(executionId, wf, racePrefix);
      if (remaining > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const grace = new Promise<"timeout">((res) => {
          // Not unref'd: the turn waits for it, and a loser that ignores its signal may hold nothing else open.
          timer = setTimeout(() => res("timeout"), 50);
        });
        try {
          await Promise.race([Promise.all(branchPromises), grace]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      if (hasBranchFatal) throw branchFatal;
      winnerCommitted = true;

      if (!this.#genLive(executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `${kind} "${raceKey}" finished after generation ${activeGen} ended`) };
      }

      const winBranchFiber = `${racePrefix}.${winnerIdx}`;
      const winFailed = decided ? decided.status === "FAILED" : settled[winnerIdx]!.threw;
      // Does nothing where an earlier pass already did it.
      if (winnerIdx >= 0) this.storage.transactionSync(() => {
        // P1-A: atomically un-consume ALL events consumed by ANY losing branch (same-turn, earlier-turn, or nested) and delete losing rows.
        const [over, params] = this.#overFibers(executionId, wf, racePrefix);
        this.#releaseAndDeleteChildFibers(
          executionId,
          `${over} AND fiber_id NOT IN (?, ?) AND fiber_id NOT LIKE ? AND wait_kind IS NOT 'Call'`,
          [...params, racePrefix, winBranchFiber, `${winBranchFiber}.%`],
        );
        // Atomically mark ALL losing-branch compensations as LOSER (including any committed on earlier turns before a Join wake).
        this.storage.run(
          `UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND fiber_id LIKE ? AND fiber_id != ? AND fiber_id NOT LIKE ? AND status = 'PENDING'`,
          [executionId, `${racePrefix}.%`, winBranchFiber, `${winBranchFiber}.%`],
        );
        // A successful nested winner may still lose an outer race. Keep its consumed event rows until then.
        const keep = winFailed || fiberId === "root" ? "" : " AND NOT (wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0)";
        this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND ${over} AND wait_kind IS NOT 'Call'${keep}`, [executionId, ...params]);
      });
      // Restore the winner's compensation keys (critical when ctx.race/any is nested inside ctx.all) and mark any
      // late-settling loser compensations as LOSER.
      const pendingRaceComps = this.storage.all(
        `SELECT fiber_id, comp_key FROM _premier_compensations WHERE execution_id = ? AND fiber_id LIKE ? AND status = 'PENDING' AND comp_key IS NOT NULL ORDER BY comp_seq ASC`,
        [executionId, `${racePrefix}.%`],
      );
      for (let pi = 0; pi < pendingRaceComps.length; pi++) {
        const { fiber_id: fid, comp_key: key } = pendingRaceComps[pi];
        if (!this.#losingRace(executionId, String(fid), fiberId.length)) {
          if (branchComps) rtIdxPush(branchComps, String(key));
        } else {
          this.storage.run(
            `UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND fiber_id = ? AND status = 'PENDING'`,
            [executionId, key, fid],
          );
        }
      }
      if (!decided) return settleLosers(settled[winnerIdx]!.value, winFailed ? settled[winnerIdx]!.error : undefined);
      return winFailed ? settleLosers(undefined, thrown(decodeSafe(decided.error_cde as ArrayLike<number>) as RecordedError))
        : settleLosers(await this.#load(executionId, decided.result_cde as ArrayLike<number>));
    }

    if (kind === "map") {
      if (!Array.isArray(payload.items)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_MAP_INVALID", "ctx.map items must be an array") };
      }
      const mapOpts = payload.opts as { concurrency?: unknown; onError?: unknown } | undefined;
      const rawConcurrency = mapOpts?.concurrency ?? 4;
      const onError = mapOpts?.onError ?? "fail-fast";
      if (onError !== "fail-fast" && onError !== "collect") {
        return { parked: false, threw: true, error: coded("PREMIER_E_MAP_INVALID", `ctx.map onError must be "fail-fast" or "collect" (got ${String(onError)})`) };
      }
      if (typeof payload.fn !== "function" || typeof rawConcurrency !== "number" || !Number.isFinite(rawConcurrency) || rawConcurrency < 1) {
        return { parked: false, threw: true, error: coded("PREMIER_E_MAP_INVALID", `ctx.map needs a callback and a concurrency >= 1 (got ${String(rawConcurrency)})`) };
      }
      const items = payload.items as unknown[];
      if (items.length === 0) return { parked: false, value: [] };
      const fn = payload.fn as (item: unknown, idx: number) => DurableOp;
      const concurrency = Math.floor(rawConcurrency);
      const mapPrefix = `${fiberId}.map`;
      const memo = this.#groupMemo(executionId, mapPrefix, branchComps);
      if (memo && !memo.open) return memo.threw ? memo : { parked: false, value: await this.#load(executionId, memo.value as ArrayLike<number>) };
      const results: unknown[] = new Array(items.length);
      const perItemComps: string[][] = [];
      for (let ii = 0; ii < items.length; ii++) rtIdxPush(perItemComps, []);
      const parkedResults: OpResult[] = [];
      const ac = linkedAbort(branchAbortSignal);
      const slots = Math.min(concurrency, items.length);
      const join = this.#openJoin(executionId, frame, ac.signal, slots);
      let cursor = 0;
      let failure: OpResult | undefined = memo;
      if (failure) ac.abort(failure.error);
      const fail = (error: unknown) => {
        if (failure) return;
        failure = { parked: false, threw: true, error };
        return this.#failGroup(executionId, mapPrefix, kind, error, ac);
      };
      // Once the map is over, only the items that a crash cut off are entered again.
      let cutOff: number[] | undefined;
      const owed = () => cutOff ??= this.#cutOff(executionId, mapPrefix).map((f) => parseInt(f.slice(mapPrefix.length + 1), 10));

      const worker = async (): Promise<void> => {
        while (true) {
          if (ac.signal.aborted && !owed().some((i) => i >= cursor)) return;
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
            if (onError === "collect") {
              results[idx] = { status: "rejected", reason: this.#safeSettledReason(executionId, error) };
              continue;
            }
            await fail(error);
            continue;
          } finally {
            this.#opTracker = prevTracker;
          }
          await this.#flushDeferredRollbacks(executionId);
          if (ac.signal.aborted && !owed().includes(idx)) continue;
          const badOp =
            !(childOp instanceof DurableOp)
              ? coded("PREMIER_E_OP_NOT_AWAITED", `ctx.map callback at index ${idx} must return a durable operation`)
              : this.#findDroppedOp(mapOps, childOp);
          if (badOp) {
            if (onError === "collect") {
              results[idx] = { status: "rejected", reason: this.#safeSettledReason(executionId, badOp) };
              continue;
            }
            await fail(badOp);
            continue;
          }
          const run = () => this.#handleSuspendOp(
            executionId,
            wf,
            frame,
            childOp,
            activeGen,
            `${mapPrefix}.${idx}`,
            ac.signal,
            perItemComps[idx],
          );
          const deliveries = this.#deliveries;
          const rng = frame.$rng;
          let res = await run();
          if (res.parked) res = await this.#resumeInTurn(join, res, deliveries, rng, perItemComps[idx], run);
          if (res.parked) {
            // Sliding window: a parked item occupies this concurrency slot until its timer/event wakes.
            parkedResults.push(res);
            return;
          }
          if (res.threw) {
            if (onError === "collect") {
              results[idx] = { status: "rejected", reason: this.#safeSettledReason(executionId, res.error) };
              continue;
            }
            await fail(res.error);
            continue;
          }
          results[idx] = onError === "collect" ? { status: "fulfilled", value: res.value } : res.value;
        }
      };

      const workers = Array.from({ length: slots }, () => worker().then(
        () => this.#leaveJoin(join),
        (err) => {
          this.#leaveJoin(join, true);
          throw err;
        },
      ));
      await Promise.all(workers).finally(() => ac.unlink());
      this.#orderBranchCompensations(executionId, perItemComps, branchComps);

      const cleanup = await finishSiblings(mapPrefix, !!failure);
      if (cleanup) return cleanup;
      if (failure) return this.#endFailedGroup(executionId, mapPrefix, kind, failure, fiberId === "root");
      if (parkedResults.length > 0) {
        const minWake = this.#minWakeAt(parkedResults);
        return fiberId === "root" ? this.#parkRootJoin(executionId, "map", minWake, activeGen) : { parked: true, wakeAtMs: minWake };
      }
      if (fiberId !== "root") {
        this.#memoGroup(executionId, mapPrefix, kind, await this.#store(executionId, results, "ctx.map"));
      }
      return { parked: false, value: results };
    }

    if (kind === "retry") {
      // ADR-0014: durable retry supervisor with fresh child fiber namespace per attempt and deterministic jittered backoff.
      const policy = payload.policy as
        | {
            maxAttempts?: unknown;
            backoffMs?: unknown;
            maxBackoffMs?: unknown;
            backoffMultiplier?: unknown;
            jitterPct?: unknown;
            retryIf?: unknown;
          }
        | undefined;
      const maxAttempts = policy?.maxAttempts;
      const backoffMs = policy?.backoffMs ?? 0;
      const maxBackoffMs = policy?.maxBackoffMs ?? Infinity;
      const backoffMultiplier = policy?.backoffMultiplier ?? 2;
      const jitterPct = policy?.jitterPct ?? 0;
      const retryIf = policy?.retryIf;
      if (
        typeof payload.fn !== "function" ||
        typeof maxAttempts !== "number" ||
        !Number.isFinite(maxAttempts) ||
        maxAttempts < 1 ||
        typeof backoffMs !== "number" ||
        !Number.isFinite(backoffMs) ||
        backoffMs < 0 ||
        typeof maxBackoffMs !== "number" ||
        Number.isNaN(maxBackoffMs) ||
        maxBackoffMs < 0 ||
        typeof backoffMultiplier !== "number" ||
        !Number.isFinite(backoffMultiplier) ||
        backoffMultiplier < 1 ||
        typeof jitterPct !== "number" ||
        !Number.isFinite(jitterPct) ||
        jitterPct < 0 ||
        jitterPct > 1 ||
        (retryIf !== undefined && typeof retryIf !== "function")
      ) {
        return {
          parked: false,
          threw: true,
          error: coded("PREMIER_E_STEP_RETRY_INVALID", "ctx.retry requires a callback and valid retry policy (maxAttempts >= 1, backoffMs >= 0, backoffMultiplier >= 1, jitterPct in [0, 1])"),
        };
      }
      const fn = payload.fn as (attempt: number) => DurableOp;
      const retryPrefix = `${fiberId}.retry.g${activeGen}-p${frame.$pc}-l${frame.$loop}`;
      const existing = this.storage.get(
        `SELECT status, loop_iter, wake_at_ms, slots_cde, unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, retryPrefix],
      );
      if (existing?.status === "COMPLETED" || existing?.status === "FAILED") {
        this.#restoreBranchKeys(executionId, retryPrefix, branchComps);
        if (existing.status === "FAILED") {
          return { parked: false, threw: true, error: thrown(decodeSafe(existing.unwind_cde as ArrayLike<number>) as RecordedError) };
        }
        return { parked: false, value: await this.#load(executionId, existing.slots_cde as ArrayLike<number>) };
      }
      // Entered in a group that is over: the attempt to finish is the one that was cut off, whatever became of this row.
      // An earlier attempt can have left a call behind that has no undo, so it is the last one.
      const owed = !branchAbortSignal?.aborted ? 0
        : Math.max(0, ...this.#cutOff(executionId, retryPrefix).map((f) => parseInt(f.slice(retryPrefix.length + 2), 10)));
      if (!owed && existing?.status === "CANCELLED") return { parked: false, threw: true, error: new Error("Cancelled") };
      if (!owed && existing?.status === "WAITING" && existing.wake_at_ms != null) {
        const wake = Number(existing.wake_at_ms);
        if (this.clock.now() < wake) {
          return fiberId === "root" ? this.#parkRootJoin(executionId, "retry", wake, activeGen) : { parked: true, wakeAtMs: wake };
        }
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING'`,
            [executionId, retryPrefix],
          );
        });
      }
      let attempt = owed ? owed : existing ? Math.max(1, Number(existing.loop_iter)) : 1;
      const limit = Math.floor(maxAttempts);
      const MAX_RETRY_DELAY_MS = 365 * 86_400_000;
      while (true) {
        const retryOps: DurableOp[] = [];
        const prevTracker = this.#opTracker;
        this.#opTracker = retryOps;
        let childOp: DurableOp;
        let cbErr: unknown;
        let cbThrew = false;
        try {
          childOp = this.#runInTurnToken(executionId, () => fn(attempt));
        } catch (error) {
          this.#opTracker = prevTracker;
          if ((error as { code?: string } | null)?.code === "INJECTED_CRASH") throw error;
          cbErr = error;
          cbThrew = true;
          childOp = undefined as unknown as DurableOp;
        } finally {
          this.#opTracker = prevTracker;
        }
        await this.#flushDeferredRollbacks(executionId);
        let res: OpResult;
        if (cbThrew) {
          res = { parked: false, threw: true, error: cbErr };
        } else {
          const badOp =
            !(childOp instanceof DurableOp)
              ? coded("PREMIER_E_OP_NOT_AWAITED", `ctx.retry callback at attempt ${attempt} must return a durable operation`)
              : this.#findDroppedOp(retryOps, childOp);
          if (badOp) {
            return { parked: false, threw: true, error: badOp, ...(fiberId === "root" ? { releaseChildEventsOnUnwind: true } : {}) };
          }
          res = await this.#handleSuspendOp(
            executionId,
            wf,
            frame,
            childOp,
            activeGen,
            `${retryPrefix}.a${attempt}`,
            branchAbortSignal,
            branchComps,
          );
        }
        if (res.parked) {
          // Persist current attempt ordinal so re-entry resumes this attempt rather than restarting at attempt 1.
          const emptyBlob = encodeSafe(null);
          this.storage.transactionSync(() => {
            this.storage.run(
              `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
               ` VALUES (?, ?, 'root', 'READY', 0, ?, 0, ${NEW_FIBER_FENCE}, 'Retry', 'retry', NULL, ?)` +
               ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'READY', loop_iter = excluded.loop_iter, wake_at_ms = NULL`,
              [retryPrefix, executionId, attempt, emptyBlob],
            );
          });
          return fiberId === "root" ? this.#parkRootJoin(executionId, "retry", res.wakeAtMs ?? null, activeGen) : { parked: true, wakeAtMs: res.wakeAtMs ?? null };
        }
        if (!res.threw) {
          if (fiberId !== "root") {
            // P0-1 + P1-A: memoize non-root ctx.retry success while keeping completed WaitEvent rows with rng_seq > 0 so an enclosing race/any can un-consume them if this retry loses.
            const storedVal = await this.#store(executionId, res.value, "ctx.retry");
            this.storage.transactionSync(() => {
              this.storage.run(
                `DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id LIKE ? AND NOT (wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0)`,
                [executionId, `${retryPrefix}.%`],
              );
              this.storage.run(
                `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
                 ` VALUES (?, ?, 'root', 'COMPLETED', 0, ?, 0, ${NEW_FIBER_FENCE}, 'Retry', 'retry', NULL, ?)` +
                 ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'COMPLETED', loop_iter = excluded.loop_iter, wake_at_ms = NULL, slots_cde = excluded.slots_cde`,
                [retryPrefix, executionId, attempt, storedVal],
              );
            });
          }
          // P0: at root, writeFrame deletes child fibers atomically with committing the new $pc and result.
          return res;
        }
        const prevAttemptPrefix = `${retryPrefix}.a${attempt}`;
        let shouldRetry = attempt < limit && !branchAbortSignal?.aborted;
        if (shouldRetry && retryIf) {
          try {
            shouldRetry = Boolean((retryIf as (e: unknown) => boolean)(res.error));
          } catch {
            shouldRetry = false;
          }
        }
        if (!shouldRetry) {
          const cleanup = await finishSiblings(retryPrefix, false);
          if (cleanup) return cleanup;
          if (fiberId === "root") {
            return { ...res, releaseChildEventsOnUnwind: true };
          }
          const rec = recordableError(res.error, (s) => this.#scrub(s));
          const emptyBlob = encodeSafe(null);
          this.storage.transactionSync(() => {
            this.#releaseAndDeleteChildFibers(executionId, `fiber_id LIKE ?`, [`${retryPrefix}.%`]);
            this.storage.run(
              `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde, unwind_cde)` +
               ` VALUES (?, ?, 'root', 'FAILED', 0, ?, 0, ${NEW_FIBER_FENCE}, 'Retry', 'retry', NULL, ?, ?)` +
               ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'FAILED', loop_iter = excluded.loop_iter, wake_at_ms = NULL, unwind_cde = excluded.unwind_cde`,
              [retryPrefix, executionId, attempt, emptyBlob, encodeSafe(rec)],
            );
          });
          return res;
        }
        const capMs = Number.isFinite(maxBackoffMs) ? maxBackoffMs : MAX_RETRY_DELAY_MS;
        const rawDelay = backoffMs * Math.pow(backoffMultiplier, attempt - 1);
        let delayMs = Number.isFinite(rawDelay) ? Math.min(capMs, rawDelay) : capMs;
        if (jitterPct > 0 && delayMs > 0) {
          const u = parseInt(deterministicUuid(`${executionId}:g${activeGen}:${retryPrefix}:a${attempt}`, 0).slice(0, 8), 16) / 0x1_0000_0000;
          delayMs = Math.max(0, Math.round(delayMs * (1 + (u * 2 - 1) * jitterPct)));
        }
        attempt++;
        const wakeAt = delayMs > 0 ? this.clock.now() + delayMs : null;
        const emptyBlob = encodeSafe(null);
        // P1-3: atomically release failed attempt's events, delete its rows, and persist the new attempt ordinal (even when delayMs === 0).
        this.storage.transactionSync(() => {
          this.#releaseAndDeleteChildFibers(executionId, `fiber_id = ? OR fiber_id LIKE ?`, [prevAttemptPrefix, `${prevAttemptPrefix}.%`]);
          this.storage.run(
            `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
             ` VALUES (?, ?, 'root', ?, 0, ?, 0, ${NEW_FIBER_FENCE}, 'Retry', 'retry', ?, ?)` +
             ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = excluded.status, loop_iter = excluded.loop_iter, wake_at_ms = excluded.wake_at_ms`,
            [retryPrefix, executionId, wakeAt !== null ? "WAITING" : "READY", attempt, wakeAt, emptyBlob],
          );
        });
        if (wakeAt !== null) {
          return fiberId === "root" ? this.#parkRootJoin(executionId, "retry", wakeAt, activeGen) : { parked: true, wakeAtMs: wakeAt };
        }
      }
    }

    throw new Error(`Unsupported DurableOp kind: ${kind}`);
  }

  /** A race loser that completed after the race returned: its compensations run after the turn in flight, in this execution's turn queue. */
  #settleLateLoser(executionId: string, wf: CompiledWorkflow, branchFiber: string): void {
    this.#enqueue(executionId, async () => {
      // The charge's dispatch lease ends when its receipt arrives. This queued
      // refund bypasses driveTurn, so it must hold its own recovery alarm.
      this.assertOperational();
      // The race may have undone it before its turn ended.
      if (!this.storage.get(HAS_LOSER, [executionId])) return;
      this.#turnRecoveryAt.set(executionId, this.#armTurnRecovery());
      try {
        if (this.storage.flushAlarms) await this.#flushAlarmWrites();
        this.assertOperational();
        await this.#runCompensations(executionId, wf, `status = 'LOSER' AND (fiber_id = ? OR fiber_id LIKE ?)`, [branchFiber, `${branchFiber}.%`], new Set());
        if (this.storage.flush) await this.#flushWrites();
      } finally {
        this.#turnRecoveryAt.delete(executionId);
      }
      this.syncAlarm();
      if (this.storage.flushAlarms) await this.#flushAlarmWrites();
    }).catch((err) => {
      // A failure is already stored on the compensation row (and reported as a dead letter); this is the crash case.
      if (!isCrash(err) && !this.#lost) console.error(`Premier: compensations of a late race loser of execution "${executionId}" did not settle`, err);
    });
  }

  /** The status of the execution, if it still exists and is still in generation `gen`. */
  #genStatus(executionId: string, gen: number): string | undefined {
    const row = this.storage.get(`SELECT active_generation AS g, status FROM _premier_executions WHERE execution_id = ?`, [executionId]);
    return row && Number(row.g) === gen ? String(row.status) : undefined;
  }

  #genLive(executionId: string, gen: number): boolean {
    return this.#genStatus(executionId, gen) !== undefined;
  }

  /**
   * The journal key of the first race or any that chose another branch, if one did. Each `.race.gG-pP-lL.B`
   * segment names the race (its fiber id before the segment, generation, pc, loop) and the branch B taken in it.
   */
  #losingRace(executionId: string, fid: string, from = 0): string[] | undefined {
    const seg = /\.(race|any)\.g(\d+)-p(\d+)-l(\d+)\.(\d+)/g;
    seg.lastIndex = from;
    for (let m = seg.exec(fid); m; m = seg.exec(fid)) {
      const raceFiber = fid.slice(0, m.index);
      const key = deterministicStepKey(executionId, Number(m[2]), raceFiber, Number(m[3]), Number(m[4]), m[1] === "any" ? "__any__" : "__race__");
      const row = this.storage.get(`SELECT status, idempotency_key FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [executionId, raceFiber, key]);
      const win =
        row && (row.status === "COMPLETED" || row.status === "FAILED")
          ? /:win:(\d+)$/.exec(String(row.idempotency_key ?? ""))?.[1]
          : undefined;
      // An undecided inner race/any has no loser yet; a decided one that picked another branch makes this one a loser.
      if (win !== undefined && win !== m[5]) return [executionId, raceFiber, key];
    }
    return undefined;
  }

  /** Spills and commits the `ctx.onRollback` registrations the block just run queued, in the order it made them. */
  async #flushDeferredRollbacks(executionId: string): Promise<void> {
    const queued = this.#deferredRollbacks.get(executionId);
    if (!queued) return;
    this.#deferredRollbacks.delete(executionId);
    const rows: typeof queued = [];
    for (let qi = 0; qi < queued.length; qi++) {
      const r = queued[qi];
      rtIdxPush(rows, { ...r, captures: r.captures && (await this.#spill(executionId, r.captures, true)), args: await this.#spill(executionId, r.args, true) });
    }
    this.storage.transactionSync(() => {
      for (let ri = 0; ri < rows.length; ri++) {
        const r = rows[ri];
        this.#registerCompensation(executionId, r.fiber, r.key, r.name, r.handler, r.captures, r.args, false, r.generation);
      }
    });
  }

  // Keep local journal keys unchanged. Frame each user-controlled component separately
  // so delimiters in a label can never consume a different execution's ID or fiber.
  #providerKey(kind: "idem" | "comp" | "ob", executionId: string, fiberId: string, key: string): string {
    const meta = this.#turnMeta.get(executionId);
    const scope = meta ? meta.effectScope
      : this.storage.get("SELECT effect_scope FROM _premier_executions WHERE execution_id = ?", [executionId])?.effect_scope;
    return this.#scopedKey(kind, scope, fiberId, key);
  }

  #scopedKey(kind: string, scope: unknown, fiberId: string, key: string): string {
    if (scope == null) return `${kind}:${key}`;
    const input = JSON.stringify([scope, fiberId, key]);
    const digest = typeof oneShotHash === "function" ? oneShotHash("sha256", input, "hex")
      : createHash("sha256").update(input).digest("hex");
    return `${kind}:v2:${digest}`;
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
    generation = 0,
    /** Work that ends after its race chose another branch is a loser from the start: the workflow may be past the race. */
    late = !!this.#losingRace(executionId, fiberId),
  ): void {
    this.storage.run(
      `INSERT OR IGNORE INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status, comp_key, captures_cde, no_result, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [executionId, fiberId, label, handler, argsBlob, late ? "LOSER" : "PENDING", key, capturesBlob, noResult ? 1 : 0, generation],
    );
  }

  /**
   * Branch compensations are stored as each step commits, in whatever order the branches finish. Once the group has
   * settled they are renumbered in branch order, so the LIFO rollback does not depend on which branch was faster.
   */
  #orderBranchCompensations(executionId: string, perBranch: string[][], parent?: string[]): void {
    const keys: string[] = [];
    for (let bi = 0; bi < perBranch.length; bi++) {
      const bKeys = perBranch[bi];
      for (let ki = 0; ki < bKeys.length; ki++) rtIdxPush(keys, bKeys[ki]);
    }
    this.storage.transactionSync(() => {
      for (let ki = 0; ki < keys.length; ki++) {
        this.storage.run(
          `UPDATE _premier_compensations SET comp_seq = (SELECT MAX(comp_seq) + 1 FROM _premier_compensations) WHERE execution_id = ? AND comp_key = ?`,
          [executionId, keys[ki]],
        );
      }
    });
    if (parent) {
      for (let ki = 0; ki < keys.length; ki++) rtIdxPush(parent, keys[ki]);
    }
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
    raceWhere?: string[],
    allowBackoff = false,
  ): Promise<boolean> {
    const secret = this.#makeSecretResolver(executionId, activeSecrets);
    let before: number | undefined;
    while (true) {
      const row = this.storage.get(
        `SELECT * FROM _premier_compensations` +
          ` WHERE execution_id = ?` +
            ` AND (${where})` +
            ` ${before === undefined ? "" : "AND comp_seq < ?"}` +
            ` AND (status != 'PENDING' OR generation = (SELECT active_generation FROM _premier_executions e WHERE e.execution_id = _premier_compensations.execution_id))` +
          ` ORDER BY comp_seq DESC LIMIT 1`,
        rtIdxConcat([executionId], before === undefined ? params : rtIdxConcat(params, [before])),
      );
      if (!row) return false;
      const ck = `${executionId}\0${String(row.comp_key ?? `#${String(row.comp_seq)}`)}`;
      // A live race loser can still return a receipt after the grace period. Let
      // #settleLateLoser undo it then. A fresh isolate has no live dispatch to wait for.
      if (row.status === "LOSER" && this.#dispatchingCompensable.has(ck)) {
        before = Number(row.comp_seq);
        continue;
      }
      const busy = this.#activeComps.get(ck);
      if (busy) {
        // Another settle is running this one: wait for it, then look again at what it left.
        await busy;
        continue;
      }
      let release!: () => void;
      this.#activeComps.set(ck, new Promise<void>((r) => (release = r)));
      let retryAttempt = 0;
      const reads = frameReads(executionId, this.instanceEpoch);
      try {
        // A transient failure returns the attempt count (> 0) so we either retry immediately or schedule exponential backoff.
        retryAttempt = await frameReadsALS.run(reads, () => this.#runCompensation(executionId, wf, row, activeSecrets, secret, raceWhere, allowBackoff));
      } finally {
        releaseReads(reads);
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
    raceWhere?: string[],
    rollback = false,
  ): Promise<number> {
    const name = String(row.handler_name);
    const label = String(row.label);
    // `attempts` counts the runs that ended in an error. A run that is cut off leaves the marker stored before it
    // started: it says nothing against the undo, so it never uses up an attempt and the undo runs again.
    const cutOffRuns = row.error_cde == null ? 0 : Number((decodeSafe(row.error_cde as ArrayLike<number>) as { cutOffRuns?: number }).cutOffRuns ?? 0);
    const poisoned = cutOffRuns >= MAX_INTERRUPTED_RUNS;
    const attempts = Number(row.attempts ?? 0) + (poisoned ? 0 : 1);
    let failure: RecordedError | undefined;
    let permanent = false;
    // Admission can be deferred without spending an attempt. Once the handler starts,
    // its errors (even one with the same code) follow the normal retry policy.
    let arg: unknown;
    let captures: Record<string, unknown> | undefined;
    let inputFailure: { error: unknown } | undefined;
    if (!poisoned) {
      try {
        arg = await this.#load(executionId, row.args_cde as ArrayLike<number>);
        if (row.captures_cde != null) captures = await this.#load(executionId, row.captures_cde as ArrayLike<number>) as Record<string, unknown>;
      } catch (error) {
        if (this.#isFatal(error) || codeOf(error) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") throw error;
        inputFailure = { error };
      }
    }
    if (!poisoned) this.storage.transactionSync(() => {
      this.storage.run(`UPDATE _premier_compensations SET error_cde = ? WHERE comp_seq = ?`, [
        encodeSafe({ name: "InterruptedError", message: `${label} started and did not finish`, cutOffRuns: cutOffRuns + 1 }), row.comp_seq]);
      // The wait that a rollback finds if this run is cut off too: ten runs then span hours, not one crash loop.
      if (rollback) this.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ?`,
        [cutOffRuns ? this.clock.now() + Math.min(60_000 * 2 ** (cutOffRuns - 1), 3_600_000) : null, executionId]);
    });
    if (this.storage.flush) await this.#flushWrites();
    const t0 = performance.now();
    this.#emit("compensate_start", executionId, { label, fiberId: String(row.fiber_id ?? "root"), attempt: attempts });
    try {
      if (poisoned) {
        permanent = true;
        throw coded("PREMIER_E_COMPENSATION_POISONED", `${label} was started ${cutOffRuns} times without finishing`);
      }
      if (inputFailure) throw inputFailure.error;
      const forbidCompSql = (): never => {
        throw coded(
          "PREMIER_E517",
          "Raw SQL via cctx.storage is forbidden on cells with ADR-0017 migrations or repositories; use a host-registered repository or side-effect compensation",
        );
      };
      const compStorage = this.repositories.isStrict()
        ? Object.freeze({
            exec: forbidCompSql,
            run: forbidCompSql,
            get: forbidCompSql,
            all: forbidCompSql,
          })
        : sandboxedDb(this.storage);
      const cctx = { secret, storage: compStorage,
        idempotencyKey: this.#providerKey("comp", executionId, String(row.fiber_id), String(row.comp_key ?? row.comp_seq)),
        ...(row.no_result ? { resultUnavailable: true } : {}) };
      if (row.captures_cde != null) {
        const owner = name.startsWith("fn:") ? wf.functions?.find(f => f.compensations && Object.hasOwn(f.compensations, name)) : wf;
        const fn = owner?.compensations && Object.hasOwn(owner.compensations, name) ? owner.compensations[name] : undefined;
        if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `workflow "${wf.name}" has no compiled compensation "${name}"`);
        await fn(captures!, arg, cctx);
      } else {
        const fn = Object.hasOwn(this.handlers, name) ? this.handlers[name] : undefined;
        if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `no handler "${name}" is registered with the runtime`);
        await fn(arg, cctx);
      }
    } catch (err) {
      if (this.#isFatal(err)) throw err;
      failure = recordableError(err, (s) => makeScrubber(activeSecrets)(this.#scrub(s)));
      // A missing handler or a poisoned one will not get better by running again.
      const code = codeOf(err);
      permanent ||= code === "PREMIER_E_COMPENSATION_HANDLER_MISSING" || code === "PREMIER_E_UNCOMPILED_COMPENSATION" || code === "PREMIER_E517";
    }
    // A transient failure leaves the row selected (its status unchanged) and it runs again at once, up to the limit.
    const retry = failure && !permanent && attempts < this.maxCompensationAttempts;
    this.#emit("compensate_end", executionId, { label, fiberId: String(row.fiber_id ?? "root"), attempt: attempts, durationMs: performance.now() - t0, status: failure ? "error" : "ok", ...errInfo(failure) });
    this.storage.transactionSync(() => {
      if (retry) {
        this.storage.run(`UPDATE _premier_compensations SET attempts = ?, error_cde = ? WHERE comp_seq = ?`, [attempts, encodeSafe(failure), row.comp_seq]);
        return;
      }
      this.storage.run(`UPDATE _premier_compensations SET status = ?, attempts = ?, error_cde = ? WHERE comp_seq = ?`, [
        failure ? "FAILED" : "EXECUTED",
        attempts,
        failure ? encodeSafe(failure) : null,
        row.comp_seq,
      ]);
      if (failure && row.status === "LOSER") {
        // Cold recovery can exhaust a refund before replay reaches settleLosers.
        // Commit both failures together so another eviction cannot expose the winner as a success.
        const owner = raceWhere ?? this.#losingRace(executionId, String(row.fiber_id));
        if (owner) {
          const error: RecordedError = {
            name: "CompensationError",
            code: "PREMIER_E_COMPENSATION_FAILED",
            message: `PREMIER_E_COMPENSATION_FAILED: ${label} did not run: ${failure.message}`,
          };
          this.storage.run(
            `UPDATE _premier_steps SET error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ? AND status = 'COMPLETED'`,
            [encodeSafe(error), ...owner],
          );
        }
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
  async #unwind(executionId: string, wf: CompiledWorkflow, frame: CompiledFrame, comp: Unwind, releaseChildEvents = false, skipFinally = false): Promise<void> {
    // A cancel requested while the operation that threw was in flight outranks the throw, so no catch takes it.
    if (comp.t === 2 && this.#isCancelling(executionId)) comp = { t: 4, error: new Error("Cancelled") };
    // A thrown value no checkpoint can hold (or one containing a secret) is replaced with its scrubbed RecordedError form.
    const recorded = comp.recorded ?? recordableError(comp.error, (s) => this.#scrub(s));
    const isPendingCompSkip = skipFinally || recorded.code === "PREMIER_E_PENDING_COMPENSATIONS";
    const preserveContinueAsNewGuard =
      comp.t !== 4 &&
      !isPendingCompSkip &&
      (frame.$comp?.t === 5 || this.#continueAsNewUnwind.has(executionId));
    const table = wf.exTable ?? [];
    const pc = frame.$pc;
    const within = (lo: number | null | undefined, hi: number | null | undefined): boolean => lo != null && hi != null && pc >= lo && pc <= hi;
    const enter = async (targetPc: number, unwindBlob: unknown, live?: readonly string[]): Promise<void> => {
      // The block that threw never reached its own clean-up of dead slots; one of them may not be storable.
      if (live) for (const slot of Object.keys(frame.s)) if (slot !== CALLERS && !live.includes(slot)) delete frame.s[slot];
      // Spilled before the transaction: a frame too large for its row still reaches its catch or finally block (bypasses forward-progress spill breaker).
      const slotsBlob = await this.#store(executionId, frame.s, "checkpoint", true);
      // P0-5 + P1-2: Preserve durable `{ t: 5 }` continueAsNew unwind guard ONLY while `targetPc` remains inside a `finally` block;
      // throwing out of `finally` into an enclosing outer `catch` aborts `continueAsNew` and clears `{ t: 5 }` cleanly!
      const targetInsideFinally = table.some(
        (r) => r.finally_pc != null && targetPc >= r.finally_pc && targetPc < r.after_finally_pc,
      );
      let keepPendingComp: string | null = null;
      if (preserveContinueAsNewGuard && targetInsideFinally) {
        keepPendingComp = await this.#encodePendingComp(executionId, { t: 5 }, true);
      } else if (preserveContinueAsNewGuard) {
        this.#continueAsNewUnwind.delete(executionId);
        frame.$comp = null;
      }
      let racedCancel = false;
      this.storage.transactionSync(() => {
        if (comp.t !== 4 && this.#isCancelling(executionId)) {
          racedCancel = true;
          return;
        }
        // P0 + P2-d: atomically clean up child fibers (and release aborted fail-fast events if flagged) when leaving a Join via catch/finally.
        if (releaseChildEvents) {
          this.#releaseAndDeleteChildFibers(executionId, `fiber_id != 'root'`, []);
        } else {
          this.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
        }
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = ?, slots_cde = ?, unwind_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [targetPc, frame.$loop, frame.$rng, keepPendingComp, slotsBlob, unwindBlob, executionId],
        );
      });
      if (racedCancel) {
        await this.#unwind(executionId, wf, frame, { t: 4, error: new Error("Cancelled") }, releaseChildEvents);
      }
    };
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
        comp.region != null ? comp.outer : frame.$unwind !== undefined ? frame.$unwind :
          this.storage.get(`SELECT unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId])?.unwind_cde,
        targetPc,
      );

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
      if (!isPendingCompSkip && region.finally_pc != null) {
        await enter(region.finally_pc, encodeUnwind(i, stillDue(region.finally_pc)), region.finally_live);
        return;
      }
    }

    if (cancel) {
      await this.#unwind(executionId, wf, frame, cancel, releaseChildEvents);
      return;
    }

    if (callers(frame)) {
      // Do not checkpoint an intermediate pop. A crash must resume either the
      // throwing frame or the selected handler with the full enclosing chain.
      restoreCaller(frame);
      await this.#unwind(executionId, activeFunction(frame), frame,
        { t: comp.t, error: sanitizedErr, recorded }, releaseChildEvents, skipFinally);
      return;
    }
    // Nothing in the workflow handles it.
    this.storage.transactionSync(() => this.#startRollback(executionId, encodeUnwind(), releaseChildEvents));
  }

  /** The durable rollback: run what is left of the execution's compensations, then end it. Returns true if parked for retry backoff. */
  async #rollback(executionId: string, wf: CompiledWorkflow, comp: Unwind): Promise<boolean> {
    const activeSecrets = new Set<string>();
    const backedOff = await this.#runCompensations(executionId, wf, `status IN ('PENDING', 'LOSER')`, [], activeSecrets, undefined, true);
    activeSecrets.clear();
    if (backedOff) return true;

    const cause = comp.recorded ?? recordableError(comp.error, (s) => this.#scrub(s));
    const activeGenRow = this.storage.get(`SELECT active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
    const activeGen = Number(activeGenRow?.active_generation ?? 1);
    const failed = this.storage.all(
      `SELECT label, error_cde FROM _premier_compensations WHERE execution_id = ? AND status = 'FAILED' AND generation = ? ORDER BY comp_seq DESC`,
      [executionId, activeGen],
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
    this.#execReplayRecorders.delete(executionId);
    return false;
  }

  #trackOp(op: DurableOp): DurableOp {
    this.#opTracker?.push(op);
    return op;
  }

  #findDroppedOp(created: readonly DurableOp[], root: unknown): (Error & { code: string }) | null {
    if (created.length === 1 && created[0] === root && root instanceof DurableOp) return null;
    const used = new Set<DurableOp>();
    const visit = (v: unknown): void => {
      if (!(v instanceof DurableOp) || used.has(v)) return;
      used.add(v);
      const p = v.payload as Record<string, unknown> | null | undefined;
      if ((v.kind === "all" || v.kind === "allSettled" || v.kind === "race" || v.kind === "any") && Array.isArray(p?.ops)) {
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

  #makeDurableCtx(executionId: string, frame: CompiledFrame, activeGen: number, fiber = "root", keys?: string[]) {
    const randomScope = fiber === "root" ? executionId : JSON.stringify([executionId, fiber]);
    let rollbacks = 0;
    const assertTick = (): void => {
      const barrier = stepBarrierALS.getStore();
      if (barrier?.inAtomicStep) {
        throw new PremierUncompiledFrameError(
          `Durable ctx.* called inside atomic ctx.step("${barrier.stepLabel}") barrier`,
        );
      }
      const token = turnTokenALS.getStore();
      if (this.#inDurableTick <= 0 || !token || token.closed || token.turnId !== this.#activeTurnIds.get(executionId)) {
        throw new PremierUncompiledFrameError(
          "Durable ctx.* called outside active compiled state-machine turn token (detached microtask, custom Thenable, or inside ctx.step)",
        );
      }
    };
    return {
      // How `durableGenerate` (or another helper outside ctx) reports the op it built, so one never awaited is caught.
      [PREMIER_TRACK_OP]: (op: DurableOp) => {
        assertTick();
        return this.#trackOp(op);
      },
      $call: (label: string, args: unknown[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("call", { label, args }));
      },
      uuid: () => {
        assertTick();
        const id = deterministicUuid(randomScope, frame.$rng, this.#turnMeta.get(executionId)?.effectScope);
        frame.$rng += 1;
        return id;
      },
      random: () => {
        assertTick();
        const hex = deterministicUuid(randomScope, frame.$rng, this.#turnMeta.get(executionId)?.effectScope).slice(0, 8);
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
      sleep: (label: string, duration: string | number, opts?: { jitterPct?: number }) => {
        assertTick();
        return this.#trackOp(new DurableOp("sleep", { label, duration, ...(opts?.jitterPct !== undefined ? { jitterPct: opts.jitterPct } : {}) }));
      },
      sleepUntil: (label: string, instant: number | Date) => {
        assertTick();
        const deadline = instant instanceof Date ? Date.prototype.getTime.call(instant) : instant;
        if (!Number.isSafeInteger(deadline) || Math.abs(deadline) > 8_640_000_000_000_000)
          throw coded("PREMIER_E_INVALID_DURATION", "sleepUntil requires a valid Date or integer epoch-millisecond deadline");
        return this.#trackOp(new DurableOp("sleep", { label, duration: 0, deadline }));
      },
      waitEvent: (label: string, name?: string | { timeout?: string | number }, opts: { timeout?: string | number } = {}) => {
        assertTick();
        const short = name === undefined || (name !== null && typeof name === "object" && !Array.isArray(name));
        return this.#trackOp(new DurableOp("waitEvent", { label, eventName: short ? label : name, timeout: short ? name?.timeout : opts.timeout }));
      },
      search: (label: string, request: import("@premierdev/core").WorkflowSearchRequest) => {
        assertTick();
        const lookup = this.#workflowSearch;
        if (!lookup) throw coded("PREMIER_E518", "Configure workflowSearch on this cell before using ctx.search");
        // Pin inputs before a sibling branch can mutate them. Step receipts preserve the first result on resume.
        const input = structuredClone(request);
        return this.#trackOp(new DurableOp("step", {
          label, run: () => lookup(this, input), retry: { maxAttempts: 1 },
        }));
      },
      step: (label: string, fnOrOpts: unknown) => {
        assertTick();
        const opts = typeof fnOrOpts === "function" ? { run: fnOrOpts } : (fnOrOpts as Record<string, unknown>);
        compensationRef(opts.compensate, `ctx.step("${label}")`); // refuses a closure before the step can run
        return this.#trackOp(new DurableOp("step", { label, ...opts }));
      },
      query: (label: string, fn: unknown, ...args: unknown[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("query", { label, fn, args }));
      },
      queryLive: (fn: unknown, ...args: unknown[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("queryLive", { fn, args }));
      },
      mutate: (label: string, fn: unknown, ...restArgs: unknown[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("mutate", { label, fn, args: restArgs[0], restArgs }));
      },
      mutateBatch: (label: string, ops: unknown) => {
        assertTick();
        return this.#trackOp(new DurableOp("mutateBatch", { label, ops }));
      },
      onRollback: (label: string, handler?: unknown, args: unknown = null) => {
        assertTick();
        if (this.#continueAsNewUnwind.has(executionId) || frame.$comp?.t === 5) {
          throw new IllegalStateError(`IllegalStateError: cannot call ctx.onRollback("${label}") during continueAsNew (t: 5) unwind`);
        }
        const name = `onRollback:${label}`;
        const ref = compensationRef(handler ?? name, `ctx.onRollback("${label}")`)!;
        // Re-running this block after a crash makes the same calls in the same order, so position plus ordinal names the call.
        const legacyKey = `${deterministicStepKey(executionId, activeGen, fiber, frame.$pc, frame.$loop, name)}#${rollbacks++}`;
        // v1 persisted this in the same namespace as ordinary step compensations.
        const key = this.#turnMeta.get(executionId)?.effectScope
          ? `rollback:v2:${sha256HexSync(legacyKey)}` : legacyKey;
        const captures = ref.captures === undefined ? null : this.#encFor(executionId, ref.captures, `ctx.onRollback("${label}")`);
        const argsBlob = this.#encFor(executionId, args, `ctx.onRollback("${label}")`);
        const tooBig = (b: Uint8Array | null): boolean => !!b && !!this.blobStore && b.byteLength > this.spilloverThresholdBytes;
        const queued = this.#deferredRollbacks.get(executionId);
        // Spilling is async and this call is not: the turn stores it once the block returns, and later ones queue behind it to keep their order.
        if (queued || tooBig(captures) || tooBig(argsBlob)) {
          const entry = { fiber, key, name, handler: ref.handler, captures, args: argsBlob, generation: activeGen };
          if (keys) rtIdxPush(keys, key);
          if (queued) queued.push(entry);
          else this.#deferredRollbacks.set(executionId, [entry]);
          return;
        }
        this.storage.transactionSync(() => this.#registerCompensation(executionId, fiber, key, name, ref.handler, captures, argsBlob, false, activeGen));
        if (keys) rtIdxPush(keys, key);
      },
      all: (ops: readonly DurableOp[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("all", { ops }));
      },
      allSettled: (ops: readonly DurableOp[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("allSettled", { ops }));
      },
      race: (ops: readonly DurableOp[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("race", { ops }));
      },
      any: (ops: readonly DurableOp[]) => {
        assertTick();
        return this.#trackOp(new DurableOp("any", { ops }));
      },
      map: (items: readonly unknown[], fn: (item: unknown, idx: number) => DurableOp, opts?: { concurrency?: number; onError?: "fail-fast" | "collect" }) => {
        assertTick();
        return this.#trackOp(new DurableOp("map", { items, fn, opts }));
      },
      retry: (
        policy: { maxAttempts: number; backoffMs?: number; maxBackoffMs?: number; backoffMultiplier?: number; jitterPct?: number; retryIf?: (error: unknown) => boolean },
        fn: (attempt: number) => DurableOp,
      ) => {
        assertTick();
        return this.#trackOp(new DurableOp("retry", { policy, fn }));
      },
      continueAsNew: (nextInput: unknown, opts?: ContinueAsNewOptions) => {
        assertTick();
        return this.#trackOp(new DurableOp("continueAsNew", { nextInput, ...(opts ? { opts } : {}) }));
      },
      /** Internal compiler hook emitted right before entering `finally` on `ctx.continueAsNew` inside `try/finally` (ADR-0020 §2.1). */
      __preflightContinueAsNew: (opts?: ContinueAsNewOptions) => {
        assertTick();
        const commitCompensations = opts?.commitCompensations === true;
        if (!commitCompensations) {
          const deferred = this.#deferredRollbacks.get(executionId)?.length ?? 0;
          const pending = this.storage.get(
            `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND (status = 'LOSER' OR (status = 'PENDING' AND generation = ?))`,
            [executionId, activeGen],
          );
          if (deferred > 0 || (pending && Number(pending.cnt) > 0)) {
            throw Object.assign(new PendingCompensationsError(), { $skipFinallyForContinueAsNew: true });
          }
        }
        // Enter `CompRecord { t: 5 }` unwind: enclosing `finally` blocks run, but registering new compensations throws `IllegalStateError`!
        this.#continueAsNewUnwind.add(executionId);
        frame.$comp = { t: 5 };
      },
    };
  }
}

export {
  CHANNEL_LIMITS,
  CURSOR_RE,
  parseChannelCursor,
  PremierChannelHub,
  WS_CLOSE,
  type AuthRefreshResult,
  type ChannelAuthContext,
  type ChannelHubOptions,
  type ChannelStateLike,
  type ChannelSubscriptionState,
  type ChannelWebSocketLike,
  type PublishChannelOptions,
  type WsChannelAttachment,
} from "./channel.ts";

export {
  createPremierStreamHandler,
  signCancelToken,
  STREAM_LIMITS,
  verifyCancelToken,
  type StreamHandlerOptions,
  type StreamProcedure,
  type StreamSocketLike,
} from "./stream.ts";

export {
  canonicalArgsHash,
  canonicalizeJcs,
  decodeReplayContainer,
  diffReplayTapes,
  encodeReplayContainer,
  MAX_REPLAY_DECOMPRESSED_BYTES,
  REPLAY_FLAG_DEFLATE,
  REPLAY_FOOTER_MAGIC,
  REPLAY_FORMAT_VERSION,
  REPLAY_MAGIC,
  ReplayDivergenceError,
  ReplayEgressDeniedError,
  ReplayFormatError,
  ReplayInterceptor,
  replayObjectKey,
  ReplayRecorder,
  scrubReplayValue,
  stripVolatileFields,
  transcriptObjectKey,
  type CapabilityCallRequest,
  type CapabilityInterceptor,
  type ReplayAad,
  type ReplayContainerHeader,
  type ReplayInterceptorOptions,
  type ReplayRecord,
  type ReplayTapeDiff,
} from "./replay.ts";

export {
  compileMcpCatalog,
  createCloudflareCodeModeLoader,
  createPremierMcpHandler,
  MCP_AUTO_CODEMODE_THRESHOLD,
  MCP_DEFAULT_MAX_TOOL_CALLS,
  MCP_MAX_CODE_BYTES,
  MCP_MAX_CONSOLE_BYTES,
  MCP_MAX_RETURN_BYTES,
  MCP_MAX_SEALED_REF_TTL_MS,
  MCP_PROTOCOL_COMPAT,
  MCP_PROTOCOL_V2,
  searchMcpCatalog,
  truncateUtf8Console,
  validateCodeModeSnippet,
  type CloudflareWorkerLoaderBinding,
  type CodeModeLoader,
  type CodeModeRunResult,
  type CreatePremierMcpHandlerOptions,
  type ExecutionHostStub,
  type McpAttenuatedCapability,
  type McpAuthPrincipal,
  type McpCatalogIndex,
  type McpCompiledCatalog,
  type McpCompiledTool,
} from "./mcp.ts";

export { createNodeCodeModeLoader } from "./mcp-node-loader.ts";
