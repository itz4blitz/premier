// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/runtime - Replay-Free 3-Phase DO SQLite Actor Runtime
// (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { AsyncLocalStorage } from "node:async_hooks";
import util from "node:util";
import {
  DurableOp,
  type DurablePromise,
  PremierUncompiledFrameError,
  Secret,
  SecretRef,
  coerceErrorCause,
  getRegisteredError,
} from "@premierdev/core";
import { decode as cdeDecode, encode as cdeEncode, tagOf } from "@premierdev/cde";
import { ensureRuntimeSchema, type DoStorageAdapter } from "./schema.ts";

export { ensureRuntimeSchema, MIGRATIONS, RUNTIME_CORE_DDL, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY, type DoStorageAdapter, type Migration } from "./schema.ts";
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

const encodeSafe = (v: unknown): Uint8Array => cdeEncode(v, "STORAGE_LOCAL", { isProxy: util.types.isProxy });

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

const decodeSafe = (blob: ArrayLike<number>): unknown => cdeDecode(new Uint8Array(blob), "STORAGE_LOCAL", { resolveError: reviveError });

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
};

function recordActiveSecret(set: Set<string> | undefined, val: string): void {
  if (!set || val.length < 8) return;
  set.add(val);
  const enc = encodeURIComponent(val);
  if (enc !== val) set.add(enc);
  const jsonEsc = JSON.stringify(val).slice(1, -1);
  if (jsonEsc !== val) set.add(jsonEsc);
  const bytes = Buffer.from(val, "utf8");
  set.add(bytes.toString("base64"));
  // Inside a longer Base64 string (`base64("user:" + secret)`) the secret starts 0, 1 or 2 bytes into a 3-byte group.
  // For each, the characters made of the secret's bits alone: at most one mixed character is left at either edge.
  for (let lead = 0; lead < 3; lead++) {
    const b64 = Buffer.concat([new Uint8Array(lead), bytes]).toString("base64");
    set.add(b64.slice(Math.ceil((8 * lead) / 6), Math.floor((8 * (lead + bytes.length)) / 6)));
  }
}

function makeScrubber(secrets: Set<string> | undefined): (s: string) => string {
  if (!secrets || secrets.size === 0) return (s) => s;
  const needles = [...secrets].sort((a, b) => b.length - a.length);
  return (input: string) => {
    let out = typeof input === "string" ? input : String(input);
    for (const needle of needles) {
      if (needle.length >= 8 && out.includes(needle)) {
        out = out.replaceAll(needle, "[REDACTED:Secret]");
      }
    }
    return out;
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function verifyDeepOuterPurity(stepLabel: string, beforeBytes: Uint8Array, afterSlots: Record<string, unknown>): void {
  const afterBytes = encodeSafe(afterSlots);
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
  if (typeof d === "number") return d;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(d).trim());
  if (!m) throw new Error(`Invalid Premier duration: ${d}`);
  const mult = ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[m[2]];
  return Math.round(Number(m[1]) * mult);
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

const isCrash = (err: unknown): boolean => codeOf(err) === "INJECTED_CRASH";

const isCodecError = (err: unknown): err is Error & { code: string } => {
  const code = codeOf(err);
  return typeof code === "string" && code.startsWith("PREMIER_E_CDE_");
};

/**
 * Executions with a wake or retry time at or before the two bound times, as (t, id). A retry time outranks the fiber's
 * wake time. Each half reads only the rows that are waiting (idx_exec_retry, idx_fibers_status), never the cell's history.
 */
const DUE_SQL = `SELECT retry_at_ms AS t, execution_id AS id FROM _premier_executions WHERE retry_at_ms IS NOT NULL AND retry_at_ms <= ? AND status = 'RUNNING'
  UNION ALL
  SELECT f.wake_at_ms, f.execution_id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
   WHERE f.status = 'WAITING' AND f.wake_at_ms <= ? AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL`;

export class PremierCellRuntime {
  readonly storage: DoStorageAdapter;
  readonly clock: { now(): number };
  readonly secrets: Record<string, string>;
  readonly handlers: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  readonly mockAi: Record<string, unknown>;
  readonly strictPurity: boolean;
  maxBudgetNanos: bigint;
  readonly workflows = new Map<string, CompiledWorkflow>();
  readonly crashHooks = new Map<string, () => void>();
  readonly #activeTurnIds = new Map<string, symbol>();
  readonly #turnQueues = new Map<string, Promise<unknown>>();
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
  }: {
    storage: DoStorageAdapter;
    clock: { now(): number };
    secrets?: Record<string, string>;
    handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
    mockAi?: Record<string, unknown>;
    maxBudgetNanos?: bigint;
    strictPurity?: boolean;
  }) {
    this.storage = storage;
    this.clock = clock;
    this.secrets = secrets;
    this.handlers = handlers;
    this.mockAi = mockAi;
    this.maxBudgetNanos = maxBudgetNanos;
    this.strictPurity = strictPurity;
    ensureRuntimeSchema(this.storage);
  }

  register(compiledWorkflow: CompiledWorkflow): CompiledWorkflow {
    if (!compiledWorkflow || compiledWorkflow.$kind !== "premier.compiled") {
      throw new PremierUncompiledFrameError("Expected a premier_lower compiled workflow");
    }
    registerCompiledWorkflow(compiledWorkflow);
    this.workflows.set(compiledWorkflow.name, compiledWorkflow);
    return compiledWorkflow;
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

  startExecution(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown): void {
    this.register(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots: Record<string, unknown> = Object.create(null);
    if (compiledWorkflow.inputSlot) initialSlots[compiledWorkflow.inputSlot] = input;
    const slotsBlob = encodeSafe(initialSlots);

    this.storage.transactionSync(() => {
      if (this.storage.get(`SELECT 1 AS found FROM _premier_executions WHERE execution_id = ?`, [executionId])) {
        throw coded("PREMIER_E_EXECUTION_EXISTS", `an execution with id "${executionId}" already exists in this cell`);
      }
      this.storage.run(
        `INSERT INTO _premier_executions (execution_id, durable_name, bundle_hash, replay_plan_hash, status, active_generation, wake_count, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, 'RUNNING', 1, 0, ?, ?)`,
        [executionId, compiledWorkflow.name, compiledWorkflow.bundleHash, replayHashOf(compiledWorkflow), now, now],
      );
      this.storage.run(
        `INSERT INTO _premier_fibers (fiber_id, execution_id, status, pc, loop_iter, rng_seq, fencing_token, slots_cde)
         VALUES ('root', ?, 'READY', 0, 0, 0, 1, ?)`,
        [executionId, slotsBlob],
      );
    });
  }

  deliverEvent(executionId: string, eventName: string, payload: unknown): boolean {
    const blob = encodeSafe(payload);
    let woke = false;
    this.storage.transactionSync(() => {
      const exec = this.storage.get(`SELECT status, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
      if (exec.status === "COMPLETED" || exec.status === "FAILED" || exec.status === "CANCELLED") {
        return;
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
    return woke;
  }

  requestCancel(executionId: string): void {
    this.storage.transactionSync(() => {
      // A cancellation already on its way out through a finally block is left alone: unwinding again from inside the block would drop the rest of it.
      const at = this.storage.get(
        `SELECT f.pc, f.unwind_cde, e.durable_name FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.execution_id = ? AND f.fiber_id = 'root'`,
        [executionId],
      );
      const wf = at && this.workflows.get(String(at.durable_name));
      if (at && wf) {
        for (let p = this.#pendingUnwind(wf, at.unwind_cde, Number(at.pc)); p; p = this.#pendingUnwind(wf, p.outer, Number(at.pc))) {
          if (p.t === 4) return;
        }
      }
      // A rollback that is already running, or an execution that ended, is left alone.
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root' AND status IN ('READY', 'WAITING')`,
        [executionId],
      );
    });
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

  /** Run the execution until it parks or ends. Turns for one execution run one at a time, whoever calls. */
  driveTurn(executionId: string): Promise<ExecutionSnapshot | null> {
    const run = () =>
      this.#driveTurn(executionId).then(
        (state) => {
          this.storage.run(`UPDATE _premier_executions SET drive_failures = 0, retry_at_ms = NULL WHERE execution_id = ? AND retry_at_ms IS NOT NULL`, [executionId]);
          this.syncAlarm();
          return state;
        },
        (err) => {
          // An injected crash is the process dying: nothing runs after it.
          if (!isCrash(err)) {
            this.#turnFailed(executionId, err);
            this.syncAlarm();
          }
          throw err;
        },
      );
    const next = (this.#turnQueues.get(executionId) ?? Promise.resolve()).then(run);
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
  #interrupted(): string[] {
    // Each half is an index search (idx_exec_blocked, idx_fibers_status): the cost does not grow with finished executions.
    return this.storage
      .all(
        `SELECT execution_id AS id FROM _premier_executions WHERE status = 'BLOCKED' AND retry_at_ms IS NULL
         UNION
         SELECT f.execution_id FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id
          WHERE f.status IN ('READY', 'CANCELLING', 'COMPENSATING') AND f.fiber_id = 'root' AND e.status = 'RUNNING' AND e.retry_at_ms IS NULL
         ORDER BY id`,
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
    const next = this.storage.get(`SELECT MIN(t) AS t FROM (${DUE_SQL} UNION ALL SELECT MIN(due_at_ms), NULL FROM _premier_timers WHERE fired = 0)`, [
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ])?.t;
    const at = !this.#recovered && this.#interrupted().length ? this.clock.now() : next == null ? null : Number(next);
    // Optional on the adapter: without it a finished cell keeps a stale alarm that fires once for nothing.
    const storage = this.storage as DoStorageAdapter & { deleteAlarm?(): void };
    if (at === null) storage.deleteAlarm?.();
    else storage.setAlarm(at);
  }

  /**
   * What the Durable Object's `alarm()` does: drive every execution whose wake or retry time has come, then re-arm.
   * Returns how many turns it drove. They run side by side (each execution still one turn at a time), so a slow step
   * holds back only its own execution. One that throws does not stop the others; `#turnFailed` says when it is tried again.
   */
  async alarm(): Promise<number> {
    const running = new Set<Promise<void>>();
    let driven = 0;
    let crashed: unknown;
    const idle = (r: Record<string, unknown>): boolean => !this.#turnQueues.has(String(r.id));
    const driveDue = (): void => {
      const now = this.clock.now();
      const rows = this.storage.all(`SELECT id FROM (${DUE_SQL}) ORDER BY t, id`, [now, now]);
      // Due, but a caller's turn has it: stay open until that turn ends, then look again. Returning now would re-arm to a time already past.
      for (const r of rows) {
        const busy = this.#turnQueues.get(String(r.id));
        if (busy) {
          const wait: Promise<void> = busy.then(() => void running.delete(wait));
          running.add(wait);
        }
      }
      const due = rows.filter(idle).map((r) => String(r.id));
      if (!this.#recovered) due.push(...this.#interrupted());
      this.#recovered = true;
      for (const id of due) {
        driven++;
        const turn: Promise<void> = this.driveTurn(id)
          .then(
            () => {},
            (err) => {
              if (isCrash(err)) crashed ??= err;
              else console.error(`Premier alarm: execution "${id}" could not be driven`, err);
            },
          )
          .finally(() => running.delete(turn));
        running.add(turn);
      }
    };
    driveDue();
    // The platform delivers no second alarm while this one is open. So while a slow step keeps it open, whatever
    // comes due meanwhile is driven from here, at its time, instead of waiting for that step.
    while (running.size && !crashed) {
      const next = this.storage.all(`SELECT t, id FROM (${DUE_SQL}) ORDER BY t`, [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]).find(idle)?.t;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const racers: Promise<void>[] = [...running];
      if (next != null) racers.push(new Promise((wake) => (timer = setTimeout(wake, Math.min(Math.max(0, Number(next) - this.clock.now()), 0x7fffffff)))));
      await Promise.race(racers);
      clearTimeout(timer);
      driveDue();
    }
    if (crashed) throw crashed;
    this.syncAlarm();
    return driven;
  }

  /**
   * A turn threw something the runtime has no better answer to (storage refused a write, say). The alarm tries again
   * after a minute, then two, doubling up to an hour. The eighth failure in a row is the last: the execution rolls back
   * and ends FAILED with the error, and one whose rollback is what keeps failing ends FAILED as it stands.
   */
  #turnFailed(executionId: string, err: unknown): void {
    const now = this.clock.now();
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
      const cause = recordableError(err, (s) => s);
      const recorded: RecordedError = {
        name: "TurnError",
        code: "PREMIER_E_TURN_FAILED",
        message: `PREMIER_E_TURN_FAILED: execution "${executionId}" could not be driven after ${n} attempts: ${cause.message}`,
        cause,
      };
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

  /** Write a wait's resume value into the frame and make the fiber READY. Call inside the transaction that consumed the value's source. */
  #resume(executionId: string, frame: CompiledFrame, value: unknown): void {
    if (frame.$resSlot) {
      frame.s[frame.$resSlot] = value;
      frame.$resSlot = null;
    }
    this.storage.run(
      `UPDATE _premier_fibers SET status = 'READY', res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
      [encodeSafe(frame.s), executionId],
    );
  }

  /**
   * A turn. State or a return value that no checkpoint can hold would fail every later turn the same way, so it ends
   * the execution instead: whatever the failed write was part of is rolled back with it, and the rollback runs.
   */
  async #driveTurn(executionId: string): Promise<ExecutionSnapshot | null> {
    while (true) {
      try {
        return await this.#turn(executionId);
      } catch (err) {
        if (!isCodecError(err)) throw err;
        const fib = this.storage.get(
          `SELECT f.status FROM _premier_fibers f JOIN _premier_executions e ON e.execution_id = f.execution_id WHERE f.execution_id = ? AND f.fiber_id = 'root' AND e.status = 'RUNNING'`,
          [executionId],
        );
        // A rollback that cannot read what it stored is not started over: `#turnFailed` bounds it.
        if (!fib || fib.status === "COMPENSATING") throw err;
        const message = `${err.code}: execution "${executionId}" holds state or returns a value that cannot be checkpointed: ${err.message}`;
        this.#startRollback(executionId, failedWith({ name: "CdeError", code: err.code, message }));
      }
    }
  }

  async #turn(executionId: string): Promise<ExecutionSnapshot | null> {
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_executions SET wake_count = wake_count + 1, updated_at_ms = ? WHERE execution_id = ?`,
        [this.clock.now(), executionId],
      );
    });

    while (true) {
      let exec: Record<string, unknown> | undefined;
      let fib: Record<string, unknown> | undefined;
      this.storage.transactionSync(() => {
        exec = this.storage.get(`SELECT * FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        fib = this.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      });
      if (!exec || !fib || exec.status === "COMPLETED" || exec.status === "FAILED" || exec.status === "CANCELLED") {
        return this.getExecutionState(executionId);
      }
      const wf = this.workflows.get(String(exec.durable_name));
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
        await this.#rollback(executionId, wf, decodeSafe(fib.unwind_cde as ArrayLike<number>) as Unwind);
        continue;
      }

      const slots = decodeSafe(fib.slots_cde as ArrayLike<number>) as Record<string, unknown>;
      const pendingCompRaw =
        typeof fib.pending_comp === "string" && fib.pending_comp.startsWith("{")
          ? (JSON.parse(fib.pending_comp) as PendingComp)
          : null;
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
          const ahead: CompiledFrame = { ...frame, s: decodeSafe(fib.slots_cde as ArrayLike<number>) as Record<string, unknown> };
          try {
            this.#runInTurnToken(executionId, () => wf.step(ahead, this.#makeDurableCtx(executionId, ahead, activeGen), undefined, false));
          } catch {
            // the cancellation outranks what the workflow threw on the way
          }
          const guards = (pc: number) =>
            (wf.exTable ?? []).filter(
              (r) =>
                (r.try_start_pc <= pc && pc <= r.try_end_pc) ||
                (r.catch_pc != null && r.catch_end_pc != null && r.catch_pc <= pc && pc <= r.catch_end_pc),
            );
          const after = guards(ahead.$pc);
          if (guards(frame.$pc).every((r) => after.includes(r))) Object.assign(frame, ahead);
        }
        this.#unwind(executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
        continue;
      }

      // A wait ends in one transaction that also stores what the workflow resumes with, so the frame in
      // storage is always enough to continue from. A WaitEvent fiber is READY once deliverEvent woke it.
      if (fib.wait_kind === "WaitEvent") {
        const eventName = String(fib.wait_event);
        const consumed = this.storage.transactionSync(() => {
          const ev = this.#takeEvent(executionId, eventName, activeGen);
          if (ev) this.#resume(executionId, frame, ev.payload);
          return !!ev;
        });
        if (!consumed) {
          if (fib.wake_at_ms == null || this.clock.now() < Number(fib.wake_at_ms)) return this.getExecutionState(executionId);
          const err = Object.assign(new Error(`Timeout waiting for event "${eventName}"`), { code: "PREMIER_E_WAIT_TIMEOUT" });
          this.#unwind(executionId, wf, frame, { t: 2, error: err });
          continue;
        }
        this.maybeCrash(`after-wake:${String(fib.wait_label)}`);
      } else if (fib.status === "WAITING") {
        // Sleep, or the backoff before a step's next attempt.
        if (fib.wake_at_ms != null && this.clock.now() < Number(fib.wake_at_ms)) return this.getExecutionState(executionId);
        this.storage.transactionSync(() => this.#resume(executionId, frame, undefined));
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
        this.#unwind(executionId, wf, frame, { t: 2, error: err });
        continue;
      } finally {
        this.#opTracker = prevTracker;
      }
      if (createdOps.length > 0) {
        const dropped = this.#findDroppedOp(createdOps, outcome.kind === "SUSPEND" ? outcome.op : undefined);
        if (dropped) {
          this.#unwind(executionId, wf, frame, { t: 2, error: dropped });
          continue;
        }
      }

      // The finally block an unwind was waiting for has ended (a cancellation is not stopped by a `return` in it either).
      const pending = this.#pendingUnwind(wf, fib.unwind_cde, frame.$pc);
      if (pending && (outcome.kind === "END_FINALLY" || (outcome.kind === "RETURN" && pending.t === 4))) {
        this.#unwind(executionId, wf, frame, pending);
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
            this.storage.transactionSync(() => {
              this.storage.run(
                `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
                [frame.$pc, frame.$loop, frame.$rng, JSON.stringify(comp), encodeSafe(frame.s), executionId],
              );
            });
            continue;
          }
        }

        if (comp && comp.t === 1) {
          // Pending `return v` from inside try/catch completes now after all enclosing finally blocks!
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
              [encodeSafe(comp.v), this.clock.now(), executionId],
            );
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
              [frame.$pc, frame.$rng, encodeSafe(frame.s), executionId],
            );
          });
          return this.getExecutionState(executionId);
        }
        if (comp && comp.t === 2 && typeof comp.target === "number") {
          frame.$pc = comp.target;
        } else if (currentRegion) {
          frame.$pc = currentRegion.after_finally_pc;
        }
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, pending_comp = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, encodeSafe(frame.s), executionId],
          );
        });
        continue;
      }

      if (outcome.kind === "RETURN") {
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
            [encodeSafe(outcome.value), this.clock.now(), executionId],
          );
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, pending_comp = NULL, unwind_cde = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$rng, encodeSafe(frame.s), executionId],
          );
        });
        return this.getExecutionState(executionId);
      }

      if (outcome.kind === "CONTINUE_AS_NEW") {
        const canRes = this.#continueAsNew(executionId, wf, frame, activeGen, outcome.input);
        if (!canRes.ok) {
          this.#unwind(executionId, wf, frame, { t: 2, error: canRes.error });
        }
        continue;
      }

      if (outcome.kind === "SUSPEND") {
        const op = outcome.op;
        if (!(op instanceof DurableOp)) {
          throw new PremierUncompiledFrameError(`Expected cold DurableOp at PC ${frame.$pc}`);
        }
        const suspendResult = await this.#handleSuspendOp(executionId, wf, frame, op, activeGen, "root");
        if (suspendResult.parked) return this.getExecutionState(executionId);
        if (suspendResult.continuedAsNew) continue;
        if (suspendResult.threw) {
          this.#unwind(executionId, wf, frame, { t: 2, error: suspendResult.error });
          continue;
        }
        const compJson = frame.$comp ? JSON.stringify(frame.$comp) : null;
        let value = suspendResult.value;
        let inTxFailed: { error: unknown } | undefined;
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
            if (frame.$resSlot) {
              frame.s[frame.$resSlot] = value;
              frame.$resSlot = null;
            }
            this.storage.run(
              `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
              [frame.$pc, frame.$loop, frame.$rng, compJson, encodeSafe(frame.s), executionId],
            );
          });
        } catch (err) {
          if (!inTxFailed) throw err;
          this.#unwind(executionId, wf, frame, { t: 2, error: inTxFailed.error });
          continue;
        }
        if (suspendResult.inTx) this.maybeCrash(`after-${op.kind === "mutate" ? "mutate" : "wake"}:${String((op.payload as { label?: unknown }).label)}`);
      }
    }
  }

  #continueAsNew(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    activeGen: number,
    nextInput: unknown,
  ): { ok: true } | { ok: false; error: Error } {
    const pending = this.storage.get(
      `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'PENDING'`,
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
    const encodedSlots = encodeSafe(nextSlots);
    const now = this.clock.now();
    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT INTO _premier_generations (execution_id, generation, archived_at) VALUES (?, ?, ?)`,
        [executionId, activeGen, now],
      );
      // Reclaim prior-generation rows so long-running continueAsNew loops stay O(1) in SQLite storage.
      this.storage.run(`DELETE FROM _premier_steps WHERE execution_id = ?`, [executionId]);
      this.storage.run(`DELETE FROM _premier_events WHERE execution_id = ?`, [executionId]);
      this.storage.run(`DELETE FROM _premier_compensations WHERE execution_id = ?`, [executionId]);
      this.storage.run(`DELETE FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId]);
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
    return { ok: true };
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

  #makeSecretResolver(activeSecrets?: Set<string>): (ref: unknown) => Secret<string> {
    return (ref: unknown): Secret<string> => {
      // A live SecretRef or one restored from a checkpoint: both carry the codec brand, which data cannot forge.
      const t = tagOf(ref);
      const p = t?.[0] === 40965 ? t[1] : null;
      // a bare key name is the payload earlier builds checkpointed
      const keyName = typeof p === "string" ? p : (p as { keyName?: unknown } | null)?.keyName;
      if (typeof keyName !== "string" || !keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
      const val = this.secrets[keyName];
      if (val === undefined) throw new Error(`Missing secret: ${keyName}`);
      recordActiveSecret(activeSecrets, val);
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
      const wakeAt = this.clock.now() + parseDurationMs(payload.duration as string | number);
      const compJson = frame.$comp ? JSON.stringify(frame.$comp) : null;
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'Sleep', wait_label = ?, wake_at_ms = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, wakeAt, compJson, encodeSafe(frame.s), executionId],
        );
      });
      return { parked: true };
    }

    if (kind === "waitEvent") {
      const eventName = String(payload.eventName);
      if (this.#nextEvent(executionId, eventName, activeGen)) {
        return { parked: false, inTx: () => this.#takeEvent(executionId, eventName, activeGen)?.payload };
      }
      const wakeAt = payload.timeout ? this.clock.now() + parseDurationMs(payload.timeout as string | number) : null;
      const compJson = frame.$comp ? JSON.stringify(frame.$comp) : null;
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'WaitEvent', wait_label = ?, wait_event = ?, wake_at_ms = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, payload.eventName, wakeAt, compJson, encodeSafe(frame.s), executionId],
        );
      });
      return { parked: true };
    }

    if (kind === "mutate") {
      const apply = (): unknown => (payload.fn as (s: DoStorageAdapter, a: unknown) => unknown)(this.storage, payload.args);
      // The root fiber commits the effect together with its frame checkpoint.
      if (fiberId === "root") return { parked: false, inTx: apply };
      // A branch has no checkpoint until the whole group settles, so its effect commits with a row that says it
      // happened and what it returned: entering the group again after a crash reads the row and applies nothing.
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, String(payload.label));
      const where = [executionId, fiberId, stepKey];
      try {
        const value = this.storage.transactionSync(() => {
          const done = this.storage.get(`SELECT result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
          if (done) return decodeSafe(done.result_cde as ArrayLike<number>);
          const res = apply();
          this.storage.run(
            `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde) VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?)`,
            [...where, `idem:${stepKey}`, encodeSafe(res)],
          );
          return res;
        });
        return { parked: false, value };
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }
    }

    if (kind === "continueAsNew") {
      if (fiberId !== "root") {
        const err = coded("PREMIER_E_CONTINUE_AS_NEW_IN_BRANCH", "ctx.continueAsNew cannot be called inside ctx.all/race/map");
        return { parked: false, threw: true, error: err };
      }
      const res = this.#continueAsNew(executionId, wf, frame, activeGen, payload.nextInput);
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
      if (worstCaseNanos < 0n) {
        return {
          parked: false,
          threw: true,
          error: coded("PREMIER_E_AI_BUDGET_INVALID", `maxCostNanos cannot be negative (${worstCaseNanos}) for durableGenerate("${label}")`),
        };
      }
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, label);
      const where = [executionId, fiberId, stepKey];
      let entryId = stepKey;
      let done: Record<string, unknown> | undefined;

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
          // One ledger row per provider call: a row a dead call left RESERVED keeps counting at its worst case.
          const call = Number(row?.attempts ?? 0) + 1;
          if (call > 1) entryId = `${stepKey}#${call}`;
          const spentRows = this.storage.all(
            `SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`,
            [executionId],
          );
          let committed = 0n;
          for (const r of spentRows) {
            if (r.status === "REFUNDED") continue;
            committed += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
          }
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
      // The output (or the failure) of a call that came back is stored, so that call is never made twice.
      if (done) {
        return done.status === "COMPLETED"
          ? { parked: false, value: decodeSafe(done.result_cde as ArrayLike<number>) }
          : { parked: false, threw: true, error: thrown(decodeSafe(done.error_cde as ArrayLike<number>) as RecordedError) };
      }

      const activeSecrets = new Set<string>();
      const secretResolver = this.#makeSecretResolver(activeSecrets);
      const ac = new AbortController();
      if (branchAbortSignal) {
        if (branchAbortSignal.aborted) ac.abort(branchAbortSignal.reason);
        else branchAbortSignal.addEventListener("abort", () => ac.abort(branchAbortSignal.reason), { once: true });
      }

      let out: unknown;
      let costNanos: bigint | undefined;
      let outBlob: Uint8Array | undefined;
      let failure: RecordedError | undefined;
      let answered = false;
      let preFlightError = false;
      try {
        const opts = payload.opts as { provider?: (o: unknown) => Promise<{ output?: unknown; costNanos?: bigint }> } | undefined;
        const callOpts = { ...(opts ?? {}), secret: secretResolver, signal: ac.signal };
        if (label in this.mockAi) {
          const mock = this.mockAi[label];
          out =
            typeof mock === "function"
              ? await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => (mock as (o: unknown) => unknown)(callOpts))
              : mock;
        } else if (typeof opts?.provider === "function") {
          const r = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => opts.provider!(callOpts));
          out = r?.output ?? r;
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
        answered = true;
        if (out instanceof Secret) throw new Error("PREMIER_E301: durableGenerate cannot return a raw Secret<T>");
        outBlob = encodeSafe(out);
      } catch (err) {
        if (isCrash(err)) {
          activeSecrets.clear();
          throw err;
        }
        failure = recordableError(err, makeScrubber(activeSecrets));
      } finally {
        activeSecrets.clear();
      }

      // A cost the provider did not report is not guessed: the worst-case reservation stays.
      // A local pre-flight error (no mockAi/provider configured) never called out, so its reservation is refunded.
      const [ledgerStatus, settledNanos] =
        costNanos !== undefined
          ? ["SETTLED", costNanos]
          : preFlightError || (!answered && branchAbortSignal?.aborted)
            ? ["REFUNDED", 0n]
            : ["AMBIGUOUS_ESTIMATE", worstCaseNanos];
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_ai_ledger SET status = ?, settled_nanos = ? WHERE entry_id = ?`, [ledgerStatus, settledNanos.toString(), entryId]);
        this.storage.run(
          `UPDATE _premier_steps SET status = ?, result_cde = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
          [failure ? "FAILED" : "COMPLETED", failure ? null : outBlob, failure ? encodeSafe(failure) : null, ...where],
        );
      });
      this.maybeCrash(`after-generate:${label}`);
      return failure ? { parked: false, threw: true, error: thrown(failure) } : { parked: false, value: out };
    }

    if (kind === "step") {
      const label = String(payload.label);
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, label);
      const idempotencyKey = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : `idem:${stepKey}`;
      const retry = payload.retry as { maxAttempts?: number; backoffMs?: number } | undefined;
      const maxAttempts = retry?.maxAttempts ?? 1;
      const backoffMs = retry?.backoffMs ?? 0;
      const where = [executionId, fiberId, stepKey];
      let comp: ReturnType<typeof compensationRef>;
      let capturesBlob: Uint8Array | null = null;
      try {
        comp = compensationRef(payload.compensate, `ctx.step("${label}")`);
        // Encoded before the body runs: captures that cannot be stored fail the step while nothing has happened yet.
        if (comp?.captures !== undefined) capturesBlob = encodeSafe(comp.captures);
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }

      const existing = this.storage.get(
        `SELECT status, attempts, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        where,
      );
      if (existing?.status === "COMPLETED") {
        if (comp) branchComps?.push(stepKey); // its row was committed with the result
        return { parked: false, value: decodeSafe(existing.result_cde as ArrayLike<number>) };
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
      const secretResolver = this.#makeSecretResolver(activeSecrets);

      // Attempts that ended in an error are counted in storage, so an eviction does not start the count over.
      let attempt = Number(existing?.attempts ?? 0);
      let failure: unknown;
      let res: unknown;
      let encodedRes: Uint8Array | undefined;
      let ran = false;
      while (true) {
        attempt++;
        const beforeBytes = this.strictPurity && fiberId === "root" ? encodeSafe(frame.s) : null;
        try {
          const ac = new AbortController();
          if (branchAbortSignal) {
            if (branchAbortSignal.aborted) ac.abort(branchAbortSignal.reason);
            else branchAbortSignal.addEventListener("abort", () => ac.abort(branchAbortSignal.reason), { once: true });
          }
          res = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () =>
            (payload.run as (s: unknown) => unknown)({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver }),
          );
        } catch (err) {
          if (isCrash(err)) {
            activeSecrets.clear();
            throw err;
          }
          failure = err;
          if (attempt >= maxAttempts || branchAbortSignal?.aborted) break;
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
        ran = true;
        this.maybeCrash(`after-run:${label}`);
        // The body ran, so nothing from here on may run it again: a result that cannot be kept fails the step for good.
        try {
          if (beforeBytes) verifyDeepOuterPurity(label, beforeBytes, frame.s);
          if (res instanceof Secret) throw new Error("PREMIER_E301: ctx.step cannot return a raw Secret<T>");
          // A sibling may have aborted the group meanwhile; this step still happened, so it is stored like any other.
          encodedRes = encodeSafe(res);
        } catch (err) {
          failure = isCodecError(err)
            ? Object.assign(new Error(`step "${label}" returned a value that cannot be checkpointed: ${err.message}`), { name: "CdeError", code: err.code })
            : err;
        }
        break;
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
          [attempt, encodedRes, ...where],
        );
        // In the transaction that commits the result, in a branch too: a completed step is never without its compensation.
        if (comp) this.#registerCompensation(executionId, fiberId, stepKey, `compensate:${label}`, comp.handler, capturesBlob, encodedRes!);
      });
      if (comp) branchComps?.push(stepKey);
      activeSecrets.clear();
      this.maybeCrash(`after-step:${label}`);
      return { parked: false, value: res };
    }

    if (kind === "all") {
      // Concurrent fan-out; the first failure aborts the siblings, and every branch is awaited so nothing runs on unobserved.
      if (!Array.isArray(payload.ops) || !payload.ops.every((o) => o instanceof DurableOp)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_OP_NOT_AWAITED", "ctx.all expects an array of durable operations") };
      }
      const ops = payload.ops as DurableOp[];
      const ac = new AbortController();
      const perBranchComps: string[][] = ops.map(() => []);
      const settled = await Promise.all(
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
      // A loser that completed anyway did work nobody wants: its compensations run now, not at some later rollback.
      // One that fails is noted on the race's own row, so the race throws for it after a crash as well.
      const settleLosers = async (value: unknown): Promise<OpResult> => {
        await this.#runCompensations(executionId, wf, `status = 'LOSER' AND fiber_id LIKE ?`, [`${fiberId}.race.%`], new Set(), (failure) =>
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
        const winMatch = /:win:(\d+)$/.exec(String(existingWinner.idempotency_key ?? ""));
        const winFiberPrefix = winMatch ? `${fiberId}.race.${winMatch[1]}` : null;
        const pendingRaceComps = this.storage.all(
          `SELECT fiber_id, comp_key FROM _premier_compensations
           WHERE execution_id = ? AND fiber_id LIKE ? AND status = 'PENDING' AND comp_key IS NOT NULL
           ORDER BY comp_seq ASC`,
          [executionId, `${fiberId}.race.%`],
        );
        const lateLoserKeys: string[] = [];
        for (const row of pendingRaceComps) {
          const fid = String(row.fiber_id);
          const key = String(row.comp_key);
          const isWinner = winFiberPrefix === null || fid === winFiberPrefix || fid.startsWith(`${winFiberPrefix}.`);
          if (isWinner) branchComps?.push(key);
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
        return settleLosers(decodeSafe(existingWinner.result_cde as ArrayLike<number>));
      }
      if (ops.length === 0) return { parked: false, threw: true, error: new Error("Empty ctx.race") };

      const ac = new AbortController();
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
          `${fiberId}.race.${idx}`,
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
              // Uncooperative loser finished after the race already returned: mark and compensate its work cleanly.
              try {
                this.storage.transactionSync(() => {
                  for (const key of perBranchComps[idx]) {
                    this.storage.run(
                      `UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND status = 'PENDING'`,
                      [executionId, key],
                    );
                  }
                });
                void this.#runCompensations(
                  executionId,
                  wf,
                  `status = 'LOSER' AND (fiber_id = ? OR fiber_id LIKE ?)`,
                  [`${fiberId}.race.${idx}`, `${fiberId}.race.${idx}.%`],
                  new Set(),
                ).catch(() => {});
              } catch {
                // Storage may already be closed if the runtime shut down after the winner completed.
              }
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
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde)
           VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?)`,
          [...raceWhere, `idem:${raceKey}:win:${winnerIdx}`, encodeSafe(winVal)],
        );
        for (const key of perBranchComps.flatMap((keys, idx) => (idx === winnerIdx ? [] : keys))) {
          this.storage.run(`UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND status = 'PENDING'`, [executionId, key]);
        }
      });
      branchComps?.push(...perBranchComps[winnerIdx]);
      return settleLosers(winVal);
    }

    if (kind === "map") {
      const items = payload.items as unknown[];
      const fn = payload.fn as (item: unknown, idx: number) => DurableOp;
      const concurrency = Math.max(1, Number((payload.opts as { concurrency?: number } | undefined)?.concurrency ?? 4));
      const results: unknown[] = new Array(items.length);
      const perItemComps: string[][] = items.map(() => []);
      const ac = new AbortController();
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
            if (!firstErr) firstErr = { parked: false, threw: true, error };
            ac.abort(error);
            return;
          } finally {
            this.#opTracker = prevTracker;
          }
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
      await Promise.all(workers);
      this.#orderBranchCompensations(executionId, perItemComps, branchComps);

      if (firstErr) return firstErr;
      return { parked: false, value: results };
    }

    throw new Error(`Unsupported DurableOp kind: ${kind}`);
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
  ): Promise<void> {
    const secret = this.#makeSecretResolver(activeSecrets);
    while (true) {
      const row = this.storage.get(
        `SELECT * FROM _premier_compensations WHERE execution_id = ? AND ${where} ORDER BY comp_seq DESC LIMIT 1`,
        [executionId, ...params],
      );
      if (!row) return;
      const name = String(row.handler_name);
      const label = String(row.label);
      let failure: RecordedError | undefined;
      try {
        const cctx = { secret, storage: this.storage, idempotencyKey: `comp:${String(row.comp_key ?? row.comp_seq)}`, ...(row.no_result ? { resultUnavailable: true } : {}) };
        const arg = decodeSafe(row.args_cde as ArrayLike<number>);
        if (row.captures_cde != null) {
          const fn = wf.compensations && Object.hasOwn(wf.compensations, name) ? wf.compensations[name] : undefined;
          if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `workflow "${wf.name}" has no compiled compensation "${name}"`);
          await fn(decodeSafe(row.captures_cde as ArrayLike<number>) as Record<string, unknown>, arg, cctx);
        } else {
          const fn = Object.hasOwn(this.handlers, name) ? this.handlers[name] : undefined;
          if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `no handler "${name}" is registered with the runtime`);
          await fn(arg, cctx);
        }
      } catch (err) {
        if (isCrash(err)) throw err;
        failure = recordableError(err, makeScrubber(activeSecrets));
      }
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_compensations SET status = ?, error_cde = ? WHERE comp_seq = ?`, [
          failure ? "FAILED" : "EXECUTED",
          failure ? encodeSafe(failure) : null,
          row.comp_seq,
        ]);
        if (failure) {
          onFailedInTx?.({ name: "CompensationError", code: "PREMIER_E_COMPENSATION_FAILED", message: `PREMIER_E_COMPENSATION_FAILED: ${label} did not run: ${failure.message}` });
        }
      });
      this.maybeCrash(`after-comp:${label}`);
    }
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
  #unwind(executionId: string, wf: CompiledWorkflow, frame: CompiledFrame, comp: Unwind): void {
    // A cancel requested while the operation that threw was in flight outranks the throw, so no catch takes it.
    if (comp.t === 2) {
      const f = this.storage.get(`SELECT status, pending_comp FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      if (f?.status === "CANCELLING" || f?.pending_comp === "CANCEL") comp = { t: 4, error: new Error("Cancelled") };
    }
    const pc = frame.$pc;
    const within = (lo: number | null | undefined, hi: number | null | undefined): boolean => lo != null && hi != null && pc >= lo && pc <= hi;
    const enter = (targetPc: number, unwindBlob: unknown, live?: readonly string[]): void => {
      // The block that threw never reached its own clean-up of dead slots; one of them may not be storable.
      if (live) for (const slot of Object.keys(frame.s)) if (!live.includes(slot)) delete frame.s[slot];
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'READY', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, slots_cde = ?, unwind_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [targetPc, frame.$loop, frame.$rng, encodeSafe(frame.s), unwindBlob, executionId],
        );
      });
    };
    // A thrown value no checkpoint can hold is kept as the Error it would be recorded as.
    const recorded = comp.recorded ?? recordableError(comp.error, (s) => s);
    const encodeUnwind = (region?: number, outer?: Unwind | null): Uint8Array => {
      try {
        return encodeSafe({ t: comp.t, error: comp.error, region, recorded, outer });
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
          try {
            encodeSafe(comp.error);
            frame.s[region.catch_slot] = comp.error;
          } catch {
            frame.s[region.catch_slot] = thrown(recorded);
          }
        }
        // This throw is caught. One that an enclosing finally block interrupted is still due when that block ends.
        const outer = stillDue(region.catch_pc);
        enter(region.catch_pc, outer && encodeSafe(outer), region.catch_live);
        return;
      }
      if (region.finally_pc != null) {
        enter(region.finally_pc, encodeUnwind(i, stillDue(region.finally_pc)), region.finally_live);
        return;
      }
    }

    if (cancel) {
      this.#unwind(executionId, wf, frame, cancel);
      return;
    }

    // Nothing in the workflow handles it.
    this.#startRollback(executionId, encodeUnwind());
  }

  /** The durable rollback: run what is left of the execution's compensations, then end it. Entered again after a crash, it carries on. */
  async #rollback(executionId: string, wf: CompiledWorkflow, comp: Unwind): Promise<void> {
    const activeSecrets = new Set<string>();
    await this.#runCompensations(executionId, wf, `status IN ('PENDING', 'LOSER')`, [], activeSecrets);
    activeSecrets.clear();

    const cause = comp.recorded ?? recordableError(comp.error, (s) => s);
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
        const capturesBlob = ref.captures === undefined ? null : encodeSafe(ref.captures);
        this.storage.transactionSync(() => this.#registerCompensation(executionId, "root", key, name, ref.handler, capturesBlob, encodeSafe(args)));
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
