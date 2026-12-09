// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/runtime — Replay-Free 3-Phase DO SQLite Actor Runtime
// (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { AsyncLocalStorage } from "node:async_hooks";
import util from "node:util";
import {
  DurableOp,
  PremierUncompiledFrameError,
  Secret,
  SecretRef,
  coerceErrorCause,
  getRegisteredError,
} from "../../core/src/index.ts";
import { decode as cdeDecode, encode as cdeEncode } from "../../cde/src/index.ts";
import { ensureRuntimeSchema, type DoStorageAdapter } from "./schema.ts";

export { ensureRuntimeSchema, RUNTIME_CORE_DDL, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY, type DoStorageAdapter } from "./schema.ts";
export { sealRef, verifySealedRef, signRpcRequest, verifyRpcRequest, type KeyRing, type SealedRefAad } from "./crypto.ts";
export { parseCron, getZonedParts, nextCronFireUtcMs, evaluateGcra, type DstPolicy, type GcraDecision } from "./schedulers.ts";
export {
  MAX_WS_ATTACHMENT_BYTES,
  SingleAlarmMultiplexer,
  createPremierCellClass,
  createPremierWorkerHandler,
  type CloudflareDoStateLike,
  type CloudflareWebSocketLike,
  type PremierCellClassOptions,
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
  readonly replayPlanHash?: string;
  readonly inputSlot: string | null;
  readonly exTable: readonly CompiledExRegion[];
  readonly meta: unknown;
  step(frame: CompiledFrame, ctx: unknown, resumeVal: unknown, hasResume: boolean): {
    kind: "RETURN" | "SUSPEND" | "CONTINUE_AS_NEW" | "END_FINALLY";
    value?: unknown;
    input?: unknown;
    op?: DurableOp;
    nextPc?: number;
  };
}

export interface ExecutionSnapshot {
  executionId: string;
  durableName: string;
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

const encodeSafe = (v: unknown): Uint8Array => cdeEncode(v, { isProxy: util.types.isProxy });

const decodeSafe = (blob: ArrayLike<number>): unknown =>
  cdeDecode(new Uint8Array(blob), "STORAGE_LOCAL", {
    resolveError: (code, name, msg, cause) => {
      const Ctor = getRegisteredError(code);
      if (Ctor) return new Ctor(msg, cause ? { cause } : undefined);
      const err = new Error(msg, cause ? { cause } : undefined) as Error & { code: string };
      err.name = name;
      err.code = code;
      return err;
    },
  });

function recordActiveSecret(set: Set<string> | undefined, val: string): void {
  if (!set || val.length < 8) return;
  set.add(val);
  const enc = encodeURIComponent(val);
  if (enc !== val) set.add(enc);
  try {
    set.add(Buffer.from(val, "utf8").toString("base64"));
  } catch {
    // ignore
  }
}

function makeScrubber(secrets: Set<string> | undefined): (s: string) => string {
  if (!secrets || secrets.size === 0) return (s) => s;
  const needles = [...secrets].sort((a, b) => b.length - a.length);
  return (input: string) => {
    let out = input;
    for (const needle of needles) {
      if (needle.length >= 8 && out.includes(needle)) {
        out = out.replaceAll(needle, "[REDACTED:Secret]");
      }
    }
    return out;
  };
}

function snapshotContainerShallow(obj: Record<string, unknown>): Map<string, { ref: unknown; len?: number; keys?: number }> {
  const snap = new Map<string, { ref: unknown; len?: number; keys?: number }>();
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) snap.set(k, { ref: v, len: v.length });
    else if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      snap.set(k, { ref: v, keys: Object.keys(v).length });
    } else {
      snap.set(k, { ref: v });
    }
  }
  return snap;
}

function verifyOuterPurity(
  stepLabel: string,
  before: Map<string, { ref: unknown; len?: number; keys?: number }>,
  after: Record<string, unknown>,
): void {
  for (const [k, prev] of before.entries()) {
    const cur = after[k];
    if (cur !== prev.ref) {
      throw Object.assign(
        new Error(`PREMIER_E221: step "${stepLabel}" reassigned outer durable binding "${k}"; return updated values from ctx.step`),
        { code: "PREMIER_E221" },
      );
    }
    if (prev.len !== undefined && Array.isArray(cur) && cur.length !== prev.len) {
      throw Object.assign(
        new Error(`PREMIER_E221: step "${stepLabel}" mutated outer durable array "${k}" (len ${prev.len} -> ${cur.length})`),
        { code: "PREMIER_E221" },
      );
    }
    if (prev.keys !== undefined && cur && typeof cur === "object" && Object.keys(cur).length !== prev.keys) {
      throw Object.assign(
        new Error(`PREMIER_E221: step "${stepLabel}" mutated outer durable object "${k}" keys (${prev.keys} -> ${Object.keys(cur).length})`),
        { code: "PREMIER_E221" },
      );
    }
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

interface BranchCompensation {
  label: string;
  handlerKey: string;
  argsBlob: Uint8Array;
}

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
  #activeTurnId: symbol | null = null;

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

  #runInTurnToken<T>(fn: () => T): T {
    const token: TurnToken = { turnId: Symbol("premier-turn"), closed: false };
    const prev = this.#activeTurnId;
    this.#activeTurnId = token.turnId;
    try {
      return turnTokenALS.run(token, fn);
    } finally {
      token.closed = true;
      this.#activeTurnId = prev;
    }
  }

  startExecution(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown): void {
    this.register(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots: Record<string, unknown> = Object.create(null);
    if (compiledWorkflow.inputSlot) initialSlots[compiledWorkflow.inputSlot] = input;
    const slotsBlob = encodeSafe(initialSlots);

    this.storage.transactionSync(() => {
      this.storage.run(
        `INSERT INTO _premier_executions (execution_id, durable_name, bundle_hash, status, active_generation, wake_count, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, 'RUNNING', 1, 0, ?, ?)`,
        [executionId, compiledWorkflow.name, compiledWorkflow.bundleHash, now, now],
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
      const exec = this.storage.get(`SELECT active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
      if (!exec) throw new Error(`Execution not found: ${executionId}`);
      this.storage.run(
        `INSERT INTO _premier_events (execution_id, event_key, visible_gen, consumed, payload_cde) VALUES (?, ?, ?, 0, ?)`,
        [executionId, eventName, exec.active_generation, blob],
      );
      const fib = this.storage.get(
        `SELECT fiber_id, wait_kind, wait_event FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
      if (fib && fib.wait_kind === "WaitEvent" && fib.wait_event === eventName) {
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
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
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

  async driveTurn(executionId: string): Promise<ExecutionSnapshot | null> {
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
      if (!wf) throw new Error(`Workflow not registered: ${String(exec.durable_name)}`);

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

      if (fib.status === "CANCELLING" || fib.pending_comp === "CANCEL") {
        await this.#unwindUnwindable(executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
        return this.getExecutionState(executionId);
      }

      let hasResume = false;
      let resumeVal: unknown = undefined;
      const activeGen = Number(exec.active_generation);

      if (fib.status === "WAITING") {
        if (fib.wait_kind === "Sleep") {
          if (fib.wake_at_ms != null && this.clock.now() < Number(fib.wake_at_ms)) {
            return this.getExecutionState(executionId);
          }
          hasResume = true;
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'READY', wait_kind = NULL, wait_label = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
              [executionId],
            );
          });
        } else if (fib.wait_kind === "WaitEvent") {
          const ev = this.#tryConsumeEvent(executionId, String(fib.wait_event), activeGen);
          if (ev.found) {
            hasResume = true;
            resumeVal = ev.payload;
            this.storage.transactionSync(() => {
              this.storage.run(
                `UPDATE _premier_fibers SET status = 'READY', wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
                [executionId],
              );
            });
          } else if (fib.wake_at_ms != null && this.clock.now() >= Number(fib.wake_at_ms)) {
            const err = Object.assign(new Error(`Timeout waiting for event "${String(fib.wait_event)}"`), { code: "PREMIER_E_WAIT_TIMEOUT" });
            await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: err });
            return this.getExecutionState(executionId);
          } else {
            return this.getExecutionState(executionId);
          }
        }
      } else if (fib.wait_kind === "WaitEvent") {
        const ev = this.#tryConsumeEvent(executionId, String(fib.wait_event), activeGen);
        if (ev.found) {
          hasResume = true;
          resumeVal = ev.payload;
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_fibers SET wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
              [executionId],
            );
          });
        }
      }

      const ctx = this.#makeDurableCtx(executionId, frame);
      let outcome: ReturnType<CompiledWorkflow["step"]>;
      try {
        outcome = this.#runInTurnToken(() => wf.step(frame, ctx, resumeVal, hasResume));
      } catch (err) {
        await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: err });
        return this.getExecutionState(executionId);
      }

      if (outcome.kind === "END_FINALLY") {
        const comp = frame.$comp;
        frame.$comp = null;
        if (comp && comp.t === 1) {
          // Pending `return v` from inside try/catch completes now after finally!
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
              [encodeSafe(comp.v), this.clock.now(), executionId],
            );
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, pending_comp = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
              [frame.$pc, frame.$rng, encodeSafe(frame.s), executionId],
            );
          });
          return this.getExecutionState(executionId);
        }
        if (comp && comp.t === 2 && typeof comp.target === "number") {
          frame.$pc = comp.target;
        } else {
          const region = (wf.exTable ?? []).find((r) => r.finally_pc !== null && frame.$pc >= r.finally_pc && frame.$pc < r.after_finally_pc);
          if (region) frame.$pc = region.after_finally_pc;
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
            `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, pending_comp = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$rng, encodeSafe(frame.s), executionId],
          );
        });
        return this.getExecutionState(executionId);
      }

      if (outcome.kind === "CONTINUE_AS_NEW") {
        const pending = this.storage.get(
          `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'PENDING'`,
          [executionId],
        );
        if (pending && Number(pending.cnt) > 0) {
          const err = Object.assign(new Error("PendingCompensationsError: cannot continueAsNew with active compensations"), {
            code: "PREMIER_E_PENDING_COMPENSATIONS",
          });
          await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: err });
          return this.getExecutionState(executionId);
        }
        const nextGen = activeGen + 1;
        const nextSlots: Record<string, unknown> = Object.create(null);
        if (wf.inputSlot) nextSlots[wf.inputSlot] = outcome.input;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT INTO _premier_generations (execution_id, generation, archived_at) VALUES (?, ?, ?)`,
            [executionId, activeGen, this.clock.now()],
          );
          this.storage.run(
            `UPDATE _premier_executions SET active_generation = ?, updated_at_ms = ? WHERE execution_id = ?`,
            [nextGen, this.clock.now(), executionId],
          );
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'READY', pc = 0, loop_iter = 0, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [encodeSafe(nextSlots), executionId],
          );
        });
        continue;
      }

      if (outcome.kind === "SUSPEND") {
        const op = outcome.op;
        if (!(op instanceof DurableOp)) {
          throw new PremierUncompiledFrameError(`Expected cold DurableOp at PC ${frame.$pc}`);
        }
        const suspendResult = await this.#handleSuspendOp(executionId, wf, frame, op, activeGen, "root");
        if (suspendResult.parked) return this.getExecutionState(executionId);
        if (suspendResult.threw) {
          await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: suspendResult.error });
          return this.getExecutionState(executionId);
        }
        const compJson = frame.$comp ? JSON.stringify(frame.$comp) : null;
        this.storage.transactionSync(() => {
          if (frame.$resSlot) {
            frame.s[frame.$resSlot] = suspendResult.value;
            frame.$resSlot = null;
          }
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, compJson, encodeSafe(frame.s), executionId],
          );
        });
      }
    }
  }

  #tryConsumeEvent(executionId: string, eventName: string, activeGen: number): { found: boolean; payload: unknown } {
    let found = false;
    let payload: unknown = undefined;
    this.storage.transactionSync(() => {
      const row = this.storage.get(
        `SELECT event_seq, payload_cde FROM _premier_events
         WHERE execution_id = ? AND event_key = ? AND consumed = 0 AND visible_gen <= ?
         ORDER BY event_seq ASC LIMIT 1`,
        [executionId, eventName, activeGen],
      );
      if (row) {
        this.storage.run(`UPDATE _premier_events SET consumed = 1 WHERE event_seq = ?`, [row.event_seq]);
        found = true;
        payload = decodeSafe(row.payload_cde as ArrayLike<number>);
      }
    });
    return { found, payload };
  }

  #makeSecretResolver(activeSecrets?: Set<string>): (ref: unknown) => Secret<string> {
    return (ref: unknown): Secret<string> => {
      const keyName =
        ref instanceof SecretRef
          ? ref.keyName
          : ref && typeof ref === "object" && (ref as { $tag?: number; payload?: unknown }).$tag === 40965 && typeof (ref as { payload?: unknown }).payload === "string"
            ? String((ref as { payload: string }).payload)
            : null;
      if (!keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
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
    branchComps?: BranchCompensation[],
  ): Promise<{ parked: boolean; threw?: boolean; error?: unknown; value?: unknown }> {
    const kind = op.kind;
    const payload = op.payload as Record<string, unknown>;

    if (kind === "now") return { parked: false, value: this.clock.now() };

    if (kind === "sleep") {
      const wakeAt = this.clock.now() + parseDurationMs(payload.duration as string | number);
      const compJson = frame.$comp ? JSON.stringify(frame.$comp) : null;
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'Sleep', wait_label = ?, wake_at_ms = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, wakeAt, compJson, encodeSafe(frame.s), executionId],
        );
      });
      this.storage.setAlarm(wakeAt);
      return { parked: true };
    }

    if (kind === "waitEvent") {
      const immediate = this.#tryConsumeEvent(executionId, String(payload.eventName), activeGen);
      if (immediate.found) return { parked: false, value: immediate.payload };
      const wakeAt = payload.timeout ? this.clock.now() + parseDurationMs(payload.timeout as string | number) : null;
      const compJson = frame.$comp ? JSON.stringify(frame.$comp) : null;
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'WaitEvent', wait_label = ?, wait_event = ?, wake_at_ms = ?, pending_comp = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, payload.eventName, wakeAt, compJson, encodeSafe(frame.s), executionId],
        );
      });
      if (wakeAt !== null) this.storage.setAlarm(wakeAt);
      return { parked: true };
    }

    if (kind === "mutate") {
      try {
        let res: unknown;
        this.storage.transactionSync(() => {
          res = (payload.fn as (s: DoStorageAdapter, a: unknown) => unknown)(this.storage, payload.args);
        });
        return { parked: false, value: res };
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }
    }

    if (kind === "durableGenerate") {
      const label = String(payload.label);
      const worstCaseNanos = BigInt((payload.maxCostNanos as bigint | number | undefined) ?? 500_000_000n);
      const entryId = `${executionId}:g${activeGen}:${fiberId}:${frame.$pc}:${frame.$loop}:${label}`;

      try {
        this.storage.transactionSync(() => {
          const existingEntry = this.storage.get(`SELECT status FROM _premier_ai_ledger WHERE entry_id = ?`, [entryId]);
          if (existingEntry) return;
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
        });
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }

      let out: unknown;
      let actualNanos = 120_000_000n;
      try {
        const opts = payload.opts as { provider?: (o: unknown) => Promise<{ output?: unknown; costNanos?: bigint }> } | undefined;
        if (label in this.mockAi) {
          const mock = this.mockAi[label];
          out = typeof mock === "function" ? await (mock as (o: unknown) => unknown)(opts) : mock;
        } else if (typeof opts?.provider === "function") {
          const r = await opts.provider(opts);
          out = r?.output ?? r;
          if (r?.costNanos !== undefined) actualNanos = BigInt(r.costNanos);
        } else {
          throw new Error(`No mockAi or provider configured for durableGenerate("${label}")`);
        }
      } catch (err) {
        this.storage.transactionSync(() => {
          const nextStatus = branchAbortSignal?.aborted ? "REFUNDED" : "AMBIGUOUS_ESTIMATE";
          const settled = branchAbortSignal?.aborted ? "0" : worstCaseNanos.toString();
          this.storage.run(
            `UPDATE _premier_ai_ledger SET status = ?, settled_nanos = ? WHERE entry_id = ?`,
            [nextStatus, settled, entryId],
          );
        });
        return { parked: false, threw: true, error: err };
      }

      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_ai_ledger SET status = 'SETTLED', settled_nanos = ? WHERE entry_id = ?`,
          [actualNanos.toString(), entryId],
        );
      });
      return { parked: false, value: out };
    }

    if (kind === "step") {
      const label = String(payload.label);
      const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, label);
      const idempotencyKey = `idem:${stepKey}`;

      const existing = this.storage.get(
        `SELECT status, result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        [executionId, fiberId, stepKey],
      );
      if (existing && existing.status === "COMPLETED") {
        return { parked: false, value: decodeSafe(existing.result_cde as ArrayLike<number>) };
      }

      if (fiberId === "root") {
        // Phase 1: record RUNNING step WITHOUT advancing rng_seq/pc until Phase 3 commit,
        // so crashing before step commit re-enters the same PC with identical rng_seq (bit-identical ctx.uuid()!).
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts)
             VALUES (?, ?, ?, ?, 'RUNNING', 0)`,
            [executionId, fiberId, stepKey, idempotencyKey],
          );
        });
      } else {
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts)
             VALUES (?, ?, ?, ?, 'RUNNING', 0)`,
            [executionId, fiberId, stepKey, idempotencyKey],
          );
        });
      }

      this.maybeCrash(`before-step:${label}`);

      const maxAttempts = (payload.retry as { maxAttempts?: number } | undefined)?.maxAttempts ?? 1;
      const activeSecrets = new Set<string>();
      const secretResolver = this.#makeSecretResolver(activeSecrets);

      let lastErr: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const beforeSnap = this.strictPurity && fiberId === "root" ? snapshotContainerShallow(frame.s) : null;
        try {
          const ac = new AbortController();
          if (branchAbortSignal) {
            if (branchAbortSignal.aborted) ac.abort(branchAbortSignal.reason);
            else branchAbortSignal.addEventListener("abort", () => ac.abort(branchAbortSignal.reason), { once: true });
          }
          const res = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () =>
            (payload.run as (s: unknown) => unknown)({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver }),
          );
          if (beforeSnap) verifyOuterPurity(label, beforeSnap, frame.s);
          if (res instanceof Secret) throw new Error("PREMIER_E301: ctx.step cannot return a raw Secret<T>");

          if (branchAbortSignal?.aborted) {
            return { parked: false, threw: true, error: new Error("Sibling branch cancelled") };
          }

          const encodedRes = encodeSafe(res);
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_steps SET status = 'COMPLETED', attempts = ?, result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
              [attempt, encodedRes, executionId, fiberId, stepKey],
            );
            if (payload.compensate) {
              const handlerKey = typeof payload.compensate === "string" ? payload.compensate : `step-comp:${label}`;
              if (typeof payload.compensate === "function") {
                this.handlers[handlerKey] = payload.compensate as (arg: unknown, ctx: unknown) => unknown;
              }
              if (branchComps) {
                branchComps.push({ label: `compensate:${label}`, handlerKey, argsBlob: encodedRes });
              } else {
                this.storage.run(
                  `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
                   VALUES (?, ?, ?, ?, ?, 'PENDING')`,
                  [executionId, fiberId, `compensate:${label}`, handlerKey, encodedRes],
                );
              }
            }
          });
          activeSecrets.clear();
          this.maybeCrash(`after-step:${label}`);
          return { parked: false, value: res };
        } catch (err) {
          if (err && typeof err === "object" && (err as { code?: string }).code === "INJECTED_CRASH") {
            activeSecrets.clear();
            throw err;
          }
          lastErr = err;
          if (attempt < maxAttempts && !branchAbortSignal?.aborted) continue;
        }
      }

      const scrub = makeScrubber(activeSecrets);
      const e = lastErr as { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
      const safeErr = {
        name: e?.name ?? "Error",
        message: scrub(e?.message ?? String(lastErr)),
        code: e?.code ? scrub(e.code) : undefined,
        cause: coerceErrorCause(e?.cause, 0, { scrub }),
      };
      activeSecrets.clear();
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
          [encodeSafe(safeErr), executionId, fiberId, stepKey],
        );
      });
      return { parked: false, threw: true, error: safeErr };
    }

    if (kind === "all") {
      // True concurrent fan-out with deterministic branchIdx compensation promotion & sibling cancellation!
      const ops = payload.ops as DurableOp[];
      const ac = new AbortController();
      const perBranchComps: BranchCompensation[][] = ops.map(() => []);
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

      // Promote ALL committed branch compensations atomically in strict deterministic branchIdx order (0, 1, 2...)
      // so LIFO unwind runs (...2, 1, 0) regardless of wall-clock completion order!
      this.storage.transactionSync(() => {
        for (let idx = 0; idx < perBranchComps.length; idx++) {
          for (const c of perBranchComps[idx]) {
            this.storage.run(
              `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
               VALUES (?, ?, ?, ?, ?, 'PENDING')`,
              [executionId, fiberId, c.label, c.handlerKey, c.argsBlob],
            );
          }
        }
      });

      const firstFailure = settled.find((r) => r.threw);
      if (firstFailure) return firstFailure;
      return { parked: false, value: settled.map((r) => r.value) };
    }

    if (kind === "race") {
      const ops = payload.ops as DurableOp[];
      const raceKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, "__race__");
      const existingWinner = this.storage.get(
        `SELECT status, result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        [executionId, fiberId, raceKey],
      );
      if (existingWinner && existingWinner.status === "COMPLETED") {
        return { parked: false, value: decodeSafe(existingWinner.result_cde as ArrayLike<number>) };
      }

      const ac = new AbortController();
      const perBranchComps: BranchCompensation[][] = ops.map(() => []);
      let winnerIdx = -1;
      let winnerRes: { parked: boolean; threw?: boolean; error?: unknown; value?: unknown } | null = null;

      await new Promise<void>((resolve) => {
        let remaining = ops.length;
        if (remaining === 0) { resolve(); return; }
        ops.forEach((childOp, idx) => {
          void this.#handleSuspendOp(
            executionId,
            wf,
            frame,
            childOp,
            activeGen,
            `${fiberId}.race.${idx}`,
            ac.signal,
            perBranchComps[idx],
          ).then((res) => {
            if (winnerIdx === -1 && !res.threw) {
              winnerIdx = idx;
              winnerRes = res;
              ac.abort(new Error(`Lost race to branch ${idx}`));
              resolve();
            } else {
              remaining--;
              if (remaining === 0 && winnerIdx === -1) {
                winnerRes = res;
                resolve();
              }
            }
          });
        });
      });

      if (!winnerRes || (winnerRes as { threw?: boolean }).threw) {
        return winnerRes ?? { parked: false, threw: true, error: new Error("Empty ctx.race") };
      }
      const winVal = (winnerRes as { value: unknown }).value;
      this.storage.transactionSync(() => {
        this.storage.run(
          `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde)
           VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?)`,
          [executionId, fiberId, raceKey, `idem:${raceKey}`, encodeSafe(winVal)],
        );
        for (const c of perBranchComps[winnerIdx] ?? []) {
          this.storage.run(
            `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
             VALUES (?, ?, ?, ?, ?, 'PENDING')`,
            [executionId, fiberId, c.label, c.handlerKey, c.argsBlob],
          );
        }
      });
      return { parked: false, value: winVal };
    }

    if (kind === "map") {
      const items = payload.items as unknown[];
      const fn = payload.fn as (item: unknown, idx: number) => DurableOp;
      const concurrency = Math.max(1, Number((payload.opts as { concurrency?: number } | undefined)?.concurrency ?? 4));
      const results: unknown[] = new Array(items.length);
      const perItemComps: BranchCompensation[][] = items.map(() => []);
      const ac = new AbortController();
      let cursor = 0;
      let firstErr: { parked: boolean; threw?: boolean; error?: unknown } | null = null;

      const worker = async (): Promise<void> => {
        while (true) {
          if (ac.signal.aborted) return;
          const idx = cursor++;
          if (idx >= items.length) return;
          const childOp = this.#runInTurnToken(() => fn(items[idx], idx));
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

      this.storage.transactionSync(() => {
        for (let idx = 0; idx < perItemComps.length; idx++) {
          for (const c of perItemComps[idx]) {
            this.storage.run(
              `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
               VALUES (?, ?, ?, ?, ?, 'PENDING')`,
              [executionId, fiberId, c.label, c.handlerKey, c.argsBlob],
            );
          }
        }
      });

      if (firstErr) return firstErr;
      return { parked: false, value: results };
    }

    throw new Error(`Unsupported DurableOp kind: ${kind}`);
  }

  async #unwindUnwindable(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    comp: { t: 2 | 4; error: unknown },
  ): Promise<void> {
    const currentPc = frame.$pc;
    for (const region of wf.exTable ?? []) {
      const insideTry = currentPc >= region.try_start_pc && currentPc <= region.try_end_pc;
      const insideCatch =
        region.catch_pc !== null &&
        region.catch_end_pc != null &&
        currentPc >= region.catch_pc &&
        currentPc <= region.catch_end_pc;
      if (!insideTry && !insideCatch) continue;

      if (insideTry && comp.t === 2 && region.catch_pc !== null && region.catch_pc !== undefined) {
        if (region.catch_slot) frame.s[region.catch_slot] = comp.error;
        frame.$pc = region.catch_pc;
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'READY', pc = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, encodeSafe(frame.s), executionId],
          );
        });
        await this.driveTurn(executionId);
        return;
      }

      if (region.finally_pc !== null && region.finally_pc !== undefined) {
        frame.$pc = region.finally_pc;
        const ctx = this.#makeDurableCtx(executionId, frame);
        let finOutcome = this.#runInTurnToken(() => wf.step(frame, ctx, undefined, false));
        // Drive any durable suspends inside finally!
        while (finOutcome.kind === "SUSPEND" && finOutcome.op instanceof DurableOp) {
          const exec = this.storage.get(`SELECT active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
          const sub = await this.#handleSuspendOp(executionId, wf, frame, finOutcome.op, Number(exec?.active_generation ?? 1), "root");
          if (sub.threw) throw sub.error;
          if (frame.$resSlot) {
            frame.s[frame.$resSlot] = sub.value;
            frame.$resSlot = null;
          }
          finOutcome = this.#runInTurnToken(() => wf.step(frame, ctx, sub.value, true));
        }
        frame.$pc = region.after_finally_pc;
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, encodeSafe(frame.s), executionId],
          );
        });
      }
    }

    const activeSecrets = new Set<string>();
    const secretResolver = this.#makeSecretResolver(activeSecrets);

    while (true) {
      const nextComp = this.storage.get(
        `SELECT * FROM _premier_compensations WHERE execution_id = ? AND status = 'PENDING' ORDER BY comp_seq DESC LIMIT 1`,
        [executionId],
      );
      if (!nextComp) break;

      const handler = this.handlers[String(nextComp.handler_name)];
      const arg = decodeSafe(nextComp.args_cde as ArrayLike<number>);
      if (typeof handler === "function") {
        await handler(arg, { secret: secretResolver, storage: this.storage });
      }
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_compensations SET status = 'EXECUTED' WHERE comp_seq = ?`, [nextComp.comp_seq]);
      });
      this.maybeCrash(`after-comp:${String(nextComp.label)}`);
    }

    const scrub = makeScrubber(activeSecrets);
    const e = comp.error as { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
    const safeErr = {
      name: e?.name ?? (comp.t === 4 ? "CancelledError" : "Error"),
      message: scrub(e?.message ?? String(comp.error)),
      code: e?.code ? scrub(e.code) : undefined,
      cause: coerceErrorCause(e?.cause, 0, { scrub }),
    };
    activeSecrets.clear();
    const finalStatus = comp.t === 4 ? "CANCELLED" : "FAILED";
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_executions SET status = ?, error_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
        [finalStatus, encodeSafe(safeErr), this.clock.now(), executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = ?, pending_comp = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [finalStatus, executionId],
      );
    });
  }

  #makeDurableCtx(executionId: string, frame: CompiledFrame) {
    const assertTick = (): void => {
      const token = turnTokenALS.getStore();
      if (!token || token.closed || token.turnId !== this.#activeTurnId || stepBarrierALS.getStore()?.inAtomicStep) {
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
        return new DurableOp("now", {});
      },
      sleep: (label: string, duration: string | number) => {
        assertTick();
        return new DurableOp("sleep", { label, duration });
      },
      waitEvent: (label: string, eventName: string, opts: { timeout?: string | number } = {}) => {
        assertTick();
        return new DurableOp("waitEvent", { label, eventName, timeout: opts.timeout });
      },
      step: (label: string, fnOrOpts: unknown) => {
        assertTick();
        const opts = typeof fnOrOpts === "function" ? { run: fnOrOpts } : (fnOrOpts as Record<string, unknown>);
        return new DurableOp("step", { label, ...opts });
      },
      mutate: (label: string, fn: unknown, args?: unknown) => {
        assertTick();
        return new DurableOp("mutate", { label, fn, args });
      },
      onRollback: (label: string, fnOrName?: unknown, args: unknown = null) => {
        assertTick();
        const handlerName = typeof fnOrName === "string" ? fnOrName : `onRollback:${label}`;
        if (typeof fnOrName === "function") {
          this.handlers[handlerName] = fnOrName as (arg: unknown, ctx: unknown) => unknown;
        }
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
             VALUES (?, 'root', ?, ?, ?, 'PENDING')`,
            [executionId, `onRollback:${label}`, handlerName, encodeSafe(args)],
          );
        });
      },
      all: (ops: readonly DurableOp[]) => {
        assertTick();
        return new DurableOp("all", { ops });
      },
      race: (ops: readonly DurableOp[]) => {
        assertTick();
        return new DurableOp("race", { ops });
      },
      map: (items: readonly unknown[], fn: (item: unknown, idx: number) => DurableOp, opts?: { concurrency?: number }) => {
        assertTick();
        return new DurableOp("map", { items, fn, opts });
      },
      continueAsNew: (nextInput: unknown) => {
        assertTick();
        return new DurableOp("continueAsNew", { nextInput });
      },
    };
  }
}
