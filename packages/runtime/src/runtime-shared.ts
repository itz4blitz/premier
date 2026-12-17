// SPDX-License-Identifier: MIT OR Apache-2.0
// Shared internal helpers, types, constants, and bridge contracts for PremierCellRuntime.

import { AsyncLocalStorage } from "node:async_hooks";
import nodeCrypto from "node:crypto";
import { inflateRawSync } from "node:zlib";
import {
  DurableOp,
  sha256HexSync,
  type CompiledAppMigration,
  type ContinueAsNewOptions,
  type DrizzleLikeDb,
  type DurablePromise,
  type MutateDb,
  type OutboxEnqueueInput,
  type PremierDrizzleReadDb,
  type PremierDrizzleWriteDb,
  type PremierRepository,
  type UpgradeLensDefinition,
  coerceErrorCause,
  getRegisteredError,
} from "@premierdev/core";
import { CdeError, decode as cdeDecode } from "@premierdev/cde";
import { pack } from "./transition-record.ts";
import { sha256Hex } from "./crypto.ts";
import type { KeyRing } from "./crypto.ts";
import type { DoStorageAdapter } from "./schema.ts";
import {
  ReplayDivergenceError,
  ReplayFormatError,
  ReplayInterceptor,
  ReplayRecorder,
  type CapabilityInterceptor,
  type ReplayRecord,
} from "./replay.ts";
import type { PremierChannelHub } from "./channel.ts";
import type { TenantKeyRegistryClient } from "./dr.ts";
import type { TenantMeteringEngine } from "./metering.ts";
import { DomainRollbackError, RepoNotFoundError, RepositoryRegistry } from "./repo.ts";
import {
  DEFAULT_SPILLOVER_RAW_THRESHOLD_BYTES,
  isSpilloverPointer,
  type CheckpointBlobStore,
  type Jurisdiction,
  type SpilloverEncryptionContext,
} from "./spillover.ts";
import type { OutboxDispatcher, OutboxInboxEngine } from "./flow-control.ts";

// Module-load primordials immune to prototype/iterator tampering in strict ADR-0017 execution paths.
export const oneShotHash = nodeCrypto.hash;
const rtIdxFnCall = Function.prototype.call;
export const rtIdxHasOwn = /* @__PURE__ */ rtIdxFnCall.bind(Object.prototype.hasOwnProperty) as (o: object, k: PropertyKey) => boolean;
export const rtIdxBigIntToString = /* @__PURE__ */ rtIdxFnCall.bind(BigInt.prototype.toString) as (b: bigint) => string;
const rtIdxDefineProp = Object.defineProperty;
export const rtIdxIsArray = Array.isArray;
export const rtIdxFreeze = Object.freeze;

export function rtIdxPush<T>(a: T[], v: T): number {
  const len = a.length;
  rtIdxDefineProp(a, len, { value: v, writable: true, enumerable: true, configurable: true });
  return len + 1;
}

export function rtIdxCopyArray<T>(src: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < src.length; i++) rtIdxPush(out, src[i]);
  return out;
}

export function rtIdxConcat<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < a.length; i++) rtIdxPush(out, a[i]);
  for (let i = 0; i < b.length; i++) rtIdxPush(out, b[i]);
  return out;
}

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
export interface StoredSnapshot extends ExecutionSnapshot {
  result: ArrayLike<number> | undefined;
}

export interface FrameReads {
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
export const frameReadsALS = new AsyncLocalStorage<FrameReads>();
export function frameReads(executionId: string, owner: symbol): FrameReads {
  const parent = frameReadsALS.getStore();
  // Detached continuations may start fresh turns after every ancestor closed.
  // Keep an intervening closed scope if it still shadows a live ancestor.
  let active = parent;
  while (active?.closed) active = active.parent;
  return { executionId, owner, parent: active && parent, closed: false, releases: [], pending: new Set() };
}

export function currentReads(owner: symbol) {
  let scope = frameReadsALS.getStore();
  while (scope && scope.owner !== owner) scope = scope.parent;
  return scope;
}

export function releaseReads(reads: FrameReads) {
  // A detached race loser completing later observes the closed scope and releases its own read.
  reads.closed = true;
  for (let i = 0; i < reads.releases.length; i++) reads.releases[i]();
  reads.releases.length = 0;
}

/** An all, race, any or map whose branches run in this turn. */
export interface Join {
  readonly executionId: string;
  readonly frame: CompiledFrame;
  readonly signal: AbortSignal;
  /** Branches (map: workers) that are not parked. */
  running: number;
  /** The parked branches: each call runs its branch again in this turn (true) or leaves it to the next one (false). */
  readonly parked: Set<(again: boolean) => void>;
}

export function endWaits(join: Join, again: boolean): void {
  for (const end of join.parked) end(again);
}

export interface TurnToken {
  readonly turnId: symbol;
  closed: boolean;
}

export interface StepBarrierState {
  inAtomicStep: boolean;
  stepLabel: string;
  activeSecrets: Set<string>;
}

export const turnTokenALS = new AsyncLocalStorage<TurnToken>();
export const stepBarrierALS = new AsyncLocalStorage<StepBarrierState>();
export const COMPILED_REGISTRY = new WeakSet<CompiledWorkflow>();

export function stepMutation(label: string) {
  return Object.assign(
    new TypeError(`PREMIER_E221: step "${label}" mutated outer durable state in place; return updated values from ctx.step`),
    { code: "PREMIER_E221" },
  );
}

/** `maxBytes` above the storage default only where the result is spilled (`#enc`). */
export const encodeSafe = (v: unknown, maxBytes?: number): Uint8Array => {
  const b = pack(v, maxBytes);
  // Only `spillIfNeeded` writes a Tag 40966 root: one built from workflow data would name (and free) a blob it does not own.
  if (isSpilloverPointer(b)) throw new CdeError("INTERNAL_TAG_FORBIDDEN", "a value cannot be a Tag 40966 spillover pointer");
  return b;
};

// The codec writes an Error's name where it has no code, so a code equal to the name means there was none.
export function reviveError(code: string | undefined, name: string, msg: string, cause?: unknown): Error {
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
export const replayHashOf = (wf: CompiledWorkflow): string => wf.replayPlanHash ?? wf.bundleHash;
export const UTF8_ENC = new TextEncoder();
export const fnHashOf = async (replayHash: string): Promise<string> => `fn1:${await sha256Hex(UTF8_ENC.encode(`fn1:${replayHash}`))}`;

export const syncInflateBounded = (buf: Uint8Array, maxBytes: number): Uint8Array => {
  try {
    return new Uint8Array(inflateRawSync(buf, { maxOutputLength: maxBytes }));
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new CdeError("DECOMPRESS_LIMIT_EXCEEDED", maxBytes);
    }
    throw err;
  }
};

export const decodeSafe = (blob: ArrayLike<number> | ArrayBuffer, maxBytes?: number): unknown =>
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

export function isAmbiguousStepError(err: unknown, aborted?: boolean): boolean {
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


export const EMPTY_RECORD = Object.freeze({}) as Record<string, never>;

export function checkLimit(name: string, n: number, min = 1, unbounded = false): number {
  if (unbounded && n === Infinity) return n;
  if (!Number.isFinite(n) || n < min) {
    throw new RangeError(`PremierCellRuntime: ${name} must be finite and >= ${min}${unbounded ? " or Infinity" : ""}, got ${n}`);
  }
  return Math.floor(n);
}

export interface RecordedError {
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
export function recordableError(err: unknown, scrub: (s: string) => string, depth = 0): RecordedError {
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

export const thrown = (e: RecordedError): Error => {
  if (e.name === "AggregateError" && Array.isArray(e.errors)) {
    const agg = new AggregateError(e.errors.map(thrown), e.message, e.cause !== undefined ? { cause: e.cause } : undefined);
    if (e.code) (agg as Error & { code?: string }).code = e.code;
    return agg;
  }
  return reviveError(e.code, e.name, e.message, e.cause);
};

export const coded = (code: string, message: string): Error & { code: string } => Object.assign(new Error(`${code}: ${message}`), { code });

/**
 * How a compensation is stored: the name of a handler registered with the runtime, or the id of code the compiler
 * lifted (`wf.compensations[handler]`) plus the values it captured. A closure exists only in the isolate that made
 * it, so there would be nothing to run after an eviction: it is refused.
 */
export function compensationRef(v: unknown, where: string): { handler: string; captures?: unknown } | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return { handler: v };
  const d = v as { $handler?: unknown; $captures?: unknown };
  if (typeof v === "object" && typeof d.$handler === "string") return { handler: d.$handler, captures: d.$captures ?? {} };
  throw coded(
    "PREMIER_E_UNCOMPILED_COMPENSATION",
    `${where} got a compensation function the Premier compiler did not lift; compile the workflow, or pass the name of a handler registered with the runtime`,
  );
}

export type OpResult = {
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
export const base64Of = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
export const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** The secret values themselves, per tracking set: the derived forms (Base64 slices) are too short to accuse a result with. */
const RAW_SECRETS = new WeakMap<Set<string>, Set<string>>();

export function recordActiveSecret(set: Set<string> | undefined, val: string): void {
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

export function makeScrubber(secrets: Set<string> | undefined): (s: string) => string {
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
export function holdsSecret(blob: Uint8Array, secrets: Set<string>): boolean {
  const raw = RAW_SECRETS.get(secrets);
  // Full encodings, or the value itself however short: a short Base64 slice could match innocent text.
  for (const n of secrets) if ((n.length >= 8 || raw?.has(n)) && indexOfBytes(blob, UTF8_ENC.encode(n)) >= 0) return true;
  return false;
}

/** How long a group that is over leaves a call that a crash cut off, and that was made again, to give its answer. */
export const CUT_OFF_GRACE_MS = 30_000;

/** An abort controller that also aborts when `parent` does: a cancellation reaches every nested branch. `late` gets there after `CUT_OFF_GRACE_MS`. */
export function linkedAbort(parent?: AbortSignal, late?: AbortSignal): AbortController & { unlink(): void } {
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
export async function validateWithSchema(schema: unknown, value: unknown, where: string): Promise<unknown> {
  const std = (schema as { "~standard"?: { validate?: unknown } } | null | undefined)?.["~standard"];
  if (typeof std?.validate !== "function") return value;
  const r = (await (std.validate as (v: unknown) => unknown)(value)) as { value?: unknown; issues?: ReadonlyArray<{ message?: unknown }> } | null | undefined;
  if (!r || r.issues) {
    const detail = (r?.issues ?? []).map((i) => String(i?.message ?? "invalid")).join("; ");
    throw coded("PREMIER_E_AI_SCHEMA_MISMATCH", `${where} returned output that does not match its schema${detail ? `: ${detail}` : ""}`);
  }
  return r.value;
}

export const secretExposed = (what: string): Error & { code: string } =>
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
export function sandboxedDb(storage: DoStorageAdapter, enqueueOutbox?: (item: OutboxEnqueueInput) => void): MutateDb {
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

export function deterministicUuid(execId: string, seq: number, effectScope?: string): string {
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
export const CALLERS = "\u0000premier.callers";
export interface Caller {
  callee: string;
  pc: number;
  result: string | null;
  slots: Record<string, unknown>;
  completion: PendingComp | null;
  unwind: Unwind | null;
}

export function callers(frame: CompiledFrame): Caller[] | undefined {
  return frame.s[CALLERS] as Caller[] | undefined;
}

export function activeFunction(frame: CompiledFrame): CompiledWorkflow {
  const root = frame.$root!;
  const top = callers(frame)?.at(-1);
  if (!top) return root;
  const fn = root.functions?.find(f => f.name === top.callee);
  if (!fn) throw coded("PREMIER_E_FRAME_LAYOUT", "Missing durable function in pinned build");
  // Configuration, plan affinity, and rollback ownership belong to the root.
  return { ...root, step: fn.step, exTable: fn.exTable };
}

export function restoreCaller(frame: CompiledFrame): void {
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

export function deterministicStepKey(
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
export interface Unwind {
  t: 2 | 4;
  error: unknown;
  region?: number;
  /** What the execution fails with, taken from the value as thrown: the stored `error` keeps less of an Error's cause. */
  recorded?: RecordedError;
  /** The unwind this one interrupted: it started inside that one's `finally` block, and that one is due again when the block ends. */
  outer?: Unwind | null;
}

/** The stored form of a failure the runtime itself ends the execution with. */
export const failedWith = (recorded: RecordedError): Uint8Array => encodeSafe({ t: 2, error: thrown(recorded), recorded } satisfies Unwind);

/** How many turns in a row may throw before the execution is ended (see `#turnFailed`). */
export const MAX_TURN_ATTEMPTS = 8;
/** A deploy that cuts a run off is not a failure. This many in a row mean that the body kills its process. */
export const MAX_INTERRUPTED_RUNS = 10;

/** `err.code` of a value that was thrown, which may be anything: the read itself can throw. */
export const codeOf = (err: unknown): unknown => {
  try {
    return (err as { code?: unknown } | null | undefined)?.code;
  } catch {
    return undefined;
  }
};

export const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** `code` and `error` of a lifecycle event for a thrown value (nothing for none). */
export const errInfo = (err: unknown): Partial<PremierLifecycleEvent> => {
  if (err === undefined) return {};
  const c = codeOf(err);
  const code = c == null ? undefined : String(c);
  const e = err as { name?: unknown; message?: unknown } | null;
  return { code, error: { name: String(e?.name ?? "Error"), message: String(e?.message ?? err), ...(code ? { code } : {}) } };
};

export const isCrash = (err: unknown): boolean => codeOf(err) === "INJECTED_CRASH";
export const isReplayFatal = (err: unknown): boolean => {
  try {
    return (
      err instanceof ReplayDivergenceError ||
      (err instanceof ReplayFormatError && err.code === "PREMIER_E_REPLAY_INCOMPLETE_TAPE")
    );
  } catch {
    return false;
  }
};
export const isFatalTurnAbort = (err: unknown): boolean => isCrash(err) || isReplayFatal(err);

export const isCodecError = (err: unknown): err is Error & { code: string } => {
  const code = codeOf(err);
  return typeof code === "string" && code.startsWith("PREMIER_E_CDE_");
};

export const isUnstorableError = (err: unknown): err is Error & { code: string } => isCodecError(err) || codeOf(err) === "PREMIER_E301";

// A post-restore workflow or child fiber may reuse an ID that did not yet
// exist in the restored image. Never accept its pre-restore callback token.
export const NEW_FIBER_FENCE = "COALESCE((SELECT CAST(value AS INTEGER) + 1 FROM _premier_meta WHERE key = 'boot_epoch'), 1)";

/**
 * Timed executions with a wake or retry time at or before the two bound times, as (t, id). A retry time outranks the fiber's
 * wake time. Each half reads only the rows that are waiting (idx_exec_retry, idx_fibers_status), never the cell's history.
 */
export const DUE_RETRY = `SELECT retry_at_ms AS t, execution_id AS id FROM _premier_executions INDEXED BY idx_exec_retry WHERE retry_at_ms IS NOT NULL AND retry_at_ms <= ? AND status = 'RUNNING'`;
export const DUE_WAKE = `SELECT f.wake_at_ms AS t, f.execution_id AS id FROM _premier_fibers f INDEXED BY idx_fibers_status CROSS JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.status = 'WAITING' AND f.wake_at_ms <= ? AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;

/** All due executions: timed wakes/retries plus READY/CANCELLING/COMPENSATING fibers awaiting immediate work. */
export const DUE_SQL = `${DUE_RETRY} UNION ALL ${DUE_WAKE}
  UNION ALL
  SELECT 0 AS t, f.execution_id AS id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
   WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;


export interface PreparedStep {
  cancel: object;
  key: string;
  providerKey: string;
  row: Record<string, unknown>;
  slots?: Record<string, unknown>;
  stepFn?: CompiledWorkflow["step"];
  unchanged?: boolean;
}
export interface Admission {
  prepared?: PreparedStep;
  failed?: { error: unknown };
}
export interface TurnInfo {
  prepared?: PreparedStep;
  wakeCharged?: boolean;
  alarmReconciled?: boolean;
  yielded: boolean;
  keepRetryAt: boolean;
  begin?: (status: unknown) => void;
}

export const SELECT_META = "SELECT value FROM _premier_meta WHERE key = ?";
export const SELECT_EXECUTION = "SELECT * FROM _premier_executions WHERE execution_id = ?";
export const SELECT_ROOT = "SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'";
export const IN_CLEANUP = "fiber_id IN (SELECT w.fiber_id FROM _premier_fibers c JOIN _premier_fibers w" +
  " ON w.execution_id = c.execution_id AND w.fiber_id LIKE c.fiber_id || '.%'" +
  " WHERE c.execution_id = ? AND c.fiber_id LIKE ? AND c.wait_kind = 'Cleaning')";
// Below a group that is over or a run that is cancelled, a `finally` block that runs keeps its fiber and what it started.
export const NOT_CLEANING = ` AND wait_kind IS NOT 'Cleaning' AND NOT ${IN_CLEANUP}`;
export const HAS_LOSER = "SELECT 1 FROM _premier_compensations WHERE execution_id = ? AND status = 'LOSER' LIMIT 1";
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
export const TERMINAL_WAIT = isolatedRoot("pc, res_slot, loop_iter, rng_seq, slots_cde, wake_at_ms, last_step_label", "f.status='WAITING' AND wait_kind='WaitEvent' AND wait_event=?");
export const FIRST_STEP = isolatedRoot("e.status, last_step_label", `total_steps=1 AND last_step_label=? AND active_generation=1 AND replay_plan_hash=?
    AND f.status='READY' AND pc=0 AND wait_kind IS NULL`);
export const CLAIM_STEP = "INSERT INTO _premier_steps VALUES(?,?,?,?,'RUNNING',0,NULL,NULL,1,?) ON CONFLICT(execution_id,fiber_id,step_key) DO NOTHING";
export const COMPLETE_STEP = "UPDATE _premier_steps SET status='COMPLETED',attempts=1,result_cde=? WHERE execution_id=? AND fiber_id='root' AND step_key=?";
export const RESUME_ROOT = "UPDATE _premier_fibers SET status='READY',res_slot=NULL,wait_kind=?,wait_label=?,wait_event=NULL,wake_at_ms=NULL,slots_cde=? WHERE execution_id=? AND fiber_id='root' AND status!='CANCELLING' AND pending_comp IS NOT 'CANCEL'";
export const CHARGE_WAKE = "UPDATE _premier_executions SET updated_at_ms=?,wake_count=wake_count+1,bill_turns_delta=bill_turns_delta+1,total_steps=total_steps+1,last_step_label=?,consecutive_same_label=1,bill_steps_delta=bill_steps_delta+1 WHERE execution_id=?";
export const FINISH_ROOT = "UPDATE _premier_fibers SET status='COMPLETED',pc=?,loop_iter=?,rng_seq=?,pending_comp=NULL,unwind_cde=NULL,wait_kind=NULL,wait_label=NULL,wake_at_ms=NULL,slots_cde=? WHERE execution_id=? AND fiber_id='root' AND status!='CANCELLING' AND pending_comp IS NOT 'CANCEL'";
// These positional writes use the physical schema order, verified on both
// fresh and migrated databases. NULL allocates the next event sequence.
export const CONSUMED_EVENT = `INSERT INTO _premier_events VALUES(NULL,?,?,?,1,?,NULL)`;
export const TERMINAL_RECEIPT = `INSERT INTO _premier_steps VALUES(?,'root',?,?,'COMPLETED',1,?,NULL,1,?) ON CONFLICT(execution_id,fiber_id,step_key) DO NOTHING`;
export const COMPLETE_EXECUTION = `UPDATE _premier_executions SET status='COMPLETED', result_cde=?, updated_at_ms=?, wake_count=wake_count+1, bill_turns_delta=bill_turns_delta+1, total_steps=total_steps+1, last_step_label=?, consecutive_same_label=1, bill_steps_delta=bill_steps_delta+1 WHERE execution_id=?`;
export const COMPLETE_ROOT = `UPDATE _premier_fibers SET status='COMPLETED', pc=?, res_slot=NULL, wait_kind=NULL, wait_label=NULL, wait_event=NULL, wake_at_ms=NULL, slots_cde=? WHERE execution_id=? AND fiber_id='root'`;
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
export const AFTER_TERMINAL = `SELECT 1 AS busy FROM _premier_executions WHERE status='RUNNING'` +
      ` UNION ALL SELECT 1 FROM _premier_executions WHERE status='BLOCKED'` + CELL_BUSY;
export const RUNNABLE = `SELECT 1 FROM _premier_fibers WHERE status='READY'` +
      ` UNION ALL SELECT 1 FROM _premier_fibers WHERE status='COMPENSATING'` +
      ` UNION ALL SELECT 1 FROM _premier_fibers WHERE status='CANCELLING' LIMIT 1`;
// When all other alarm sources are absent, the first eligible waiting fiber
// determines the complete cell deadline. A missing row requests a full scan.
export const FIRST_WAKE = `SELECT t FROM (${DUE_WAKE} ORDER BY t LIMIT 1)`;
export const SIMPLE_WAKE = `SELECT (${FIRST_WAKE}) AS t WHERE NOT EXISTS (` +
      `SELECT 1 WHERE EXISTS (` +
      ` SELECT 1 FROM _premier_executions WHERE retry_at_ms IS NOT NULL` +
      ` UNION ALL SELECT 1 FROM _premier_executions WHERE status='BLOCKED'` +
      ` UNION ALL SELECT 1 WHERE EXISTS (${RUNNABLE})` +
      ` UNION ALL SELECT 1 FROM _premier_executions WHERE ? AND status IN ('COMPLETED','FAILED','CANCELLED'))` + CELL_BUSY + `)`;
export const FINISH_EXECUTION = `UPDATE _premier_executions SET status = 'COMPLETED', retry_at_ms = NULL, drive_failures = 0, result_cde = ?, updated_at_ms = ? WHERE execution_id = ? RETURNING durable_name, status, active_generation, wake_count, error_cde`;
export const EMPTY_SLOTS = encodeSafe({});
// Used only by a compiler-verified block which calls step once and cannot
// capture the workflow context. The provider still receives its full context.
export const DIRECT_STEP = Object.freeze({
  step: (label: string, run: unknown) => new DurableOp("step", { label, run }),
});
export const CHARGE_STEP = `UPDATE _premier_executions SET total_steps = ?, last_step_label = ?, consecutive_same_label = ?, bill_steps_delta = bill_steps_delta + 1 WHERE execution_id = ?`;

// Only small data records can be joined without re-encoding an intermediate
// checkpoint. Disallow tags, shared graphs and deeply nested values.
export function smallRecord(value: unknown, depth = 0): boolean {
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

export interface StepShadow {
  orig: Record<string, unknown>;
  snap: Record<string, unknown>;
  beforeBytes: Uint8Array;
  depth: number;
  detached: boolean;
}

// Only a full drive needs the per-turn journals, compensation and spill tracking.
export interface TurnState {
  /** Spilled keys written, per execution, that the next garbage collection decides on. */
  spilled: Map<string, Set<string>>;
  /** Refcount of spilled keys held by in-flight operations (e.g. detached ctx.race losers or active turns) that `#collect` must not delete yet. */
  pinnedBlobs: Map<string, number>;
  /** Per-execution blob keys pinned during the active turn (released right before `#collect` so concurrent turns cannot reclaim claimed dedup blobs). */
  turnPinnedBlobs: Map<string, string[]>;
  /** `ctx.onRollback` registrations whose checkpoints must spill (an async write) before they commit, per execution, in call order. */
  deferredRollbacks: Map<string, { fiber: string; key: string; name: string; handler: string; captures: Uint8Array | null; args: Uint8Array; generation: number }[]>;
  pendingDeletes: Set<Promise<void>>;
  deleteQueue: string[];
  deletingKeys: Set<string>;
  activeTurnIds: Map<string, symbol>;
  stepShadows: WeakMap<CompiledFrame, StepShadow>;
  /** The running turn's abort controller per execution: a cancellation aborts the step or model call in flight. */
  turnAborts: Map<string, AbortController>;
  /** Cached per-turn metadata (workflow name, traceparent, active generation) so `#emit` and `ctx.step` avoid per-event SQL queries. */
  turnMeta: Map<string, { workflow: string; traceparent?: string; generation: number; effectScope?: string }>;
  /** All secret values resolved during an execution's active turn, checked against checkpointed frames, rollbacks, and returns. */
  turnSecrets: Map<string, Set<string>>;
  /** Executions whose last turn stopped at `maxStepsPerTurn` with work left, for `alarm()` to leave to the next alarm. */
  yielded: Set<string>;
  /** Compensations running now, by execution and key: a nested race's settle and its outer race's never run one twice. */
  activeComps: Map<string, Promise<void>>;
  dispatchingCompensable: Map<string, number>;
  /** Branch steps running now, by step key: a started one that is not here was cut off by a crash. */
  inFlight: Set<string>;
  /** Per-execution replay buffers so concurrent executions in the same DO never contaminate each other's tapes (ADR-0020 §4.1). */
  execReplayRecorders: Map<string, ReplayRecorder>;
  /** Executions currently inside a `continueAsNew` (`t: 5`) `finally` unwind — forbids new compensation registrations (ADR-0020 §2.1). */
  continueAsNewUnwind: Set<string>;
  turnRecoveryAt: Map<string, number>;
  /** Joins with a branch parked while a sibling holds the turn open. */
  joins: Set<Join>;
}

export function createTurnState(): TurnState {
  return {
    spilled: new Map(),
    pinnedBlobs: new Map(),
    turnPinnedBlobs: new Map(),
    deferredRollbacks: new Map(),
    pendingDeletes: new Set(),
    deleteQueue: [],
    deletingKeys: new Set(),
    activeTurnIds: new Map(),
    stepShadows: new WeakMap(),
    turnAborts: new Map(),
    turnMeta: new Map(),
    turnSecrets: new Map(),
    yielded: new Set(),
    activeComps: new Map(),
    dispatchingCompensable: new Map(),
    inFlight: new Set(),
    execReplayRecorders: new Map(),
    continueAsNewUnwind: new Set(),
    turnRecoveryAt: new Map(),
    joins: new Set(),
  };
}

export function findDroppedOp(created: readonly DurableOp[], root: unknown): (Error & { code: string }) | null {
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

/** Public surface of `PremierCellRuntime` accessed directly by extracted internal runtime modules. */
export interface RuntimeCellSurface {
  readonly storage: DoStorageAdapter;
  readonly clock: PremierCellRuntimeOptions["clock"];
  readonly secrets: Record<string, string>;
  readonly handlers: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  readonly mockAi: Record<string, unknown>;
  maxBudgetNanos: bigint;
  readonly maxGenBudgetNanos?: bigint;
  readonly maxExecutionSteps: number;
  readonly maxConsecutiveSameLabel: number;
  readonly maxStepsPerTurn: number;
  readonly maxCompensationAttempts: number;
  readonly compensationBackoffMs: number;
  readonly blobStore?: CheckpointBlobStore;
  readonly spilloverThresholdBytes: number;
  readonly maxSpilloverBytes: number;
  readonly compressCheckpoints: boolean;
  readonly doId: string;
  readonly tenantId: string;
  readonly instanceEpoch: symbol;
  readonly memoryLeaseTable: IsolateMemoryLeaseTable;
  readonly repositories: RepositoryRegistry;
  readonly outbox: OutboxInboxEngine;
  stepFailureHook?: (label: string, executionId: string) => Error | undefined;
  maybeCrash(point: string): void;
  assertOperational(): void;
  syncAlarm(): void;
}

/** Narrow internal bridge connecting `PremierCellRuntime` private state/methods to extracted sibling subsystems. */
export interface RuntimeInternalHost {
  turnState(): TurnState;
  driver(): TurnState | undefined;
  isLost(): boolean;
  deliveries(): number;
  wakeJoins(executionId: string): void;
  bumpUndoable(delta: number): void;
  getOpTracker(): DurableOp[] | null;
  setOpTracker(tracker: DurableOp[] | null): void;
  readonly capabilityInterceptor?: CapabilityInterceptor;
  readonly drizzleRead?: PremierDrizzleReadDb;
  readonly drizzleWrite?: PremierDrizzleWriteDb;
  readonly metering?: TenantMeteringEngine;
  readonly replayRecorder?: ReplayRecorder;
  hasStepHooks(): boolean;
  acquireMemoryLease(executionId: string, decompressedBytes: number): () => void;
  armTurnRecovery(start?: boolean): number;
  continueAsNew(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    activeGen: number,
    nextInput: unknown,
    opts?: ContinueAsNewOptions,
  ): Promise<{ ok: true } | { ok: false; error: Error }>;
  emit(type: PremierLifecycleEventType, executionId: string, extra?: Partial<PremierLifecycleEvent>): void;
  enqueue<T>(executionId: string, work: () => Promise<T>, immediate?: boolean): Promise<T>;
  flushAlarmWrites(): Promise<void>;
  flushWrites(): Promise<void>;
  holdsKnownSecret(executionId: string, blob: Uint8Array): boolean;
  load(executionId: string, blob: ArrayLike<number>): Promise<unknown>;
  makeDurableCtx(executionId: string, frame: CompiledFrame, activeGen: number, fiber?: string, keys?: string[]): Record<string, unknown>;
  runInTurnToken<T>(executionId: string, fn: () => T): T;
  scheduleWakeup(executionId: string): void;
  scrub(s: string): string;
  spill(executionId: string, blob: Uint8Array, bypassSpillBreaker?: boolean): Promise<Uint8Array>;
  store(executionId: string, v: unknown, what: string, bypassSpillBreaker?: boolean): Promise<Uint8Array>;
}

export const isFatalRt = (rt: RuntimeInternalHost, err: unknown): boolean => rt.isLost() || isFatalTurnAbort(err);

export async function encodePendingCompIn(
  rt: RuntimeInternalHost,
  executionId: string,
  comp: PendingComp | null | undefined,
  bypass = false,
): Promise<string | null> {
  if (!comp) return null;
  return `cde:${base64Of(await rt.store(executionId, comp, "pending completion", bypass))}`;
}

export function effectiveMaxSpillBytes(cell: Pick<RuntimeCellSurface, "memoryLeaseTable" | "maxSpilloverBytes">): number {
  const leaseRawCap = Math.max(4, Math.floor(Math.min(cell.memoryLeaseTable.maxPerDoBytes, cell.memoryLeaseTable.maxIsolateBytes) / 2));
  return Math.min(cell.maxSpilloverBytes, leaseRawCap);
}

export function encForCell(cell: Pick<RuntimeCellSurface, "blobStore" | "memoryLeaseTable" | "maxSpilloverBytes">, v: unknown): Uint8Array {
  return encodeSafe(v, cell.blobStore ? effectiveMaxSpillBytes(cell) : undefined);
}

export function decForCell(cell: Pick<RuntimeCellSurface, "blobStore" | "maxSpilloverBytes">, blob: ArrayLike<number>): unknown {
  return decodeSafe(blob, cell.blobStore ? cell.maxSpilloverBytes : undefined);
}

export function checkSecrets(driver: TurnState | undefined, executionId: string, blob: Uint8Array, what: string): void {
  const turnSecrets = driver?.turnSecrets.get(executionId);
  if (turnSecrets && turnSecrets.size > 0 && holdsSecret(blob, turnSecrets)) throw secretExposed(what);
}

export function encForCellSecrets(
  cell: Pick<RuntimeCellSurface, "blobStore" | "memoryLeaseTable" | "maxSpilloverBytes">,
  driver: TurnState | undefined,
  executionId: string,
  v: unknown,
  what: string,
): Uint8Array {
  const blob = encForCell(cell, v);
  checkSecrets(driver, executionId, blob, what);
  return blob;
}

export function pinBlobIn(ts: TurnState, key: string): void {
  ts.pinnedBlobs.set(key, (ts.pinnedBlobs.get(key) ?? 0) + 1);
}

export function unpinBlobIn(ts: TurnState, key: string): void {
  const next = (ts.pinnedBlobs.get(key) ?? 1) - 1;
  if (next <= 0) ts.pinnedBlobs.delete(key);
  else ts.pinnedBlobs.set(key, next);
}

export function execRecorderIn(
  ts: TurnState,
  replayRecorder: ReplayRecorder | undefined,
  executionId: string,
): ReplayRecorder | undefined {
  if (!replayRecorder) return undefined;
  let rec = ts.execReplayRecorders.get(executionId);
  if (!rec) {
    rec = new ReplayRecorder();
    ts.execReplayRecorders.set(executionId, rec);
  }
  return rec;
}

export function recordCapCallIn(
  ts: TurnState,
  replayRecorder: ReplayRecorder | undefined,
  id: string,
  step: number,
  kind: "step" | "llm",
  label: string,
  args: unknown,
  secrets: Set<string>,
) {
  const execution = execRecorderIn(ts, replayRecorder, id)!;
  const cell = replayRecorder!;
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

export function recordReplayMetaIn(
  ts: TurnState,
  replayRecorder: ReplayRecorder | undefined,
  capabilityInterceptor: CapabilityInterceptor | undefined,
  executionId: string,
  record: ReplayRecord,
): void {
  const execRec = execRecorderIn(ts, replayRecorder, executionId);
  if (execRec) execRec.record(record);
  if (replayRecorder) replayRecorder.record(record);
  if (capabilityInterceptor instanceof ReplayInterceptor) {
    capabilityInterceptor.forkRecorder.record(record);
  }
}

export function isCancellingExecution(storage: DoStorageAdapter, executionId: string): boolean {
  const cur = storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
  return cur?.status === "CANCELLING" || cur?.pending_comp === "CANCEL";
}

/**
 * Release any events consumed by matching completed child WaitEvent rows (`rng_seq` holds `event_seq`) and delete
 * those child fiber rows. Must be called inside `storage.transactionSync(...)`.
 */
export function releaseAndDeleteChildFibers(
  storage: DoStorageAdapter,
  onWakeJoins: (executionId: string) => void,
  executionId: string,
  filterSql: string,
  filterParams: unknown[],
): void {
  const released = storage.all(
    `UPDATE _premier_events` +
      ` SET consumed = 0` +
      ` WHERE execution_id = ?` +
      ` AND event_seq IN (` +
      ` SELECT rng_seq FROM _premier_fibers` +
      ` WHERE execution_id = ? AND wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0 AND (${filterSql})` +
      ` ) RETURNING event_seq`,
    rtIdxConcat([executionId, executionId], filterParams),
  );
  storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND (${filterSql})`, rtIdxConcat([executionId], filterParams));
  // Only for an event: a group that ends inside a parked branch must not make that branch look again for nothing.
  if (released.length) onWakeJoins(executionId);
}
