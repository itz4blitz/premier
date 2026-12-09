// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/runtime — Replay-Free 3-Phase DO SQLite Actor Runtime (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { AsyncLocalStorage } from "node:async_hooks";
import { DurableOp, PremierUncompiledFrameError, Secret, SecretRef } from "../../core/src/index.ts";
import { coerceErrorCause, decode as cdeDecode, encode as cdeEncode } from "../../cde/src/index.ts";
import { ensureRuntimeSchema, type DoStorageAdapter } from "./schema.ts";

export { ensureRuntimeSchema, RUNTIME_CORE_DDL, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY, type DoStorageAdapter } from "./schema.ts";

export interface CompiledExRegion {
  try_start_pc: number;
  try_end_pc: number;
  catch_pc: number | null;
  catch_slot: string | null;
  finally_pc: number | null;
  after_finally_pc: number;
}

export interface CompiledFrame {
  $pc: number;
  $loop: number;
  $rng: number;
  $resSlot: string | null;
  s: Record<string, unknown>;
}

export interface CompiledWorkflow {
  readonly $kind: "premier.compiled";
  readonly name: string;
  readonly bundleHash: string;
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

const stepBarrierALS = new AsyncLocalStorage<{ inAtomicStep: boolean; stepLabel: string }>();
const COMPILED_REGISTRY = new WeakSet<CompiledWorkflow>();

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

function deterministicStepKey(execId: string, gen: number, fiberId: string, pc: number, loopIter: number, label: string): string {
  return `${execId}:g${gen}:${fiberId}:${pc}:${loopIter}:${label}`;
}

export class PremierCellRuntime {
  readonly storage: DoStorageAdapter;
  readonly clock: { now(): number };
  readonly secrets: Record<string, string>;
  readonly handlers: Record<string, (arg: unknown, ctx: unknown) => unknown>;
  readonly mockAi: Record<string, unknown>;
  maxBudgetNanos: bigint;
  readonly workflows = new Map<string, CompiledWorkflow>();
  inDurableTick = false;
  readonly crashHooks = new Map<string, () => void>();

  constructor({
    storage,
    clock,
    secrets = {},
    handlers = {},
    mockAi = {},
    maxBudgetNanos = 5_000_000_000n,
  }: {
    storage: DoStorageAdapter;
    clock: { now(): number };
    secrets?: Record<string, string>;
    handlers?: Record<string, (arg: unknown, ctx: unknown) => unknown>;
    mockAi?: Record<string, unknown>;
    maxBudgetNanos?: bigint;
  }) {
    this.storage = storage;
    this.clock = clock;
    this.secrets = secrets;
    this.handlers = handlers;
    this.mockAi = mockAi;
    this.maxBudgetNanos = maxBudgetNanos;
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

  startExecution(executionId: string, compiledWorkflow: CompiledWorkflow, input: unknown): void {
    this.register(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots: Record<string, unknown> = Object.create(null);
    if (compiledWorkflow.inputSlot) initialSlots[compiledWorkflow.inputSlot] = input;
    const slotsBlob = cdeEncode(initialSlots);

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
    const blob = cdeEncode(payload);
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
      result: row.result_cde ? cdeDecode(new Uint8Array(row.result_cde as ArrayLike<number>), "STORAGE_LOCAL") : undefined,
      error: row.error_cde
        ? (cdeDecode(new Uint8Array(row.error_cde as ArrayLike<number>), "STORAGE_LOCAL") as ExecutionSnapshot["error"])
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

      const slots = cdeDecode(new Uint8Array(fib.slots_cde as ArrayLike<number>), "STORAGE_LOCAL") as Record<string, unknown>;
      const frame: CompiledFrame = {
        $pc: Number(fib.pc),
        $loop: Number(fib.loop_iter),
        $rng: Number(fib.rng_seq),
        $resSlot: (fib.res_slot as string | null) ?? null,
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
        this.inDurableTick = true;
        outcome = wf.step(frame, ctx, resumeVal, hasResume);
      } catch (err) {
        this.inDurableTick = false;
        await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: err });
        return this.getExecutionState(executionId);
      } finally {
        this.inDurableTick = false;
      }

      if (outcome.kind === "RETURN") {
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_executions SET status = 'COMPLETED', result_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
            [cdeEncode(outcome.value), this.clock.now(), executionId],
          );
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'COMPLETED', pc = ?, rng_seq = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$rng, cdeEncode(frame.s), executionId],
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
            `UPDATE _premier_fibers SET status = 'READY', pc = 0, loop_iter = 0, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [cdeEncode(nextSlots), executionId],
          );
        });
        continue;
      }

      if (outcome.kind === "SUSPEND") {
        const op = outcome.op;
        if (!(op instanceof DurableOp)) {
          throw new PremierUncompiledFrameError(`Expected cold DurableOp at PC ${frame.$pc}`);
        }
        const suspendResult = await this.#handleSuspendOp(executionId, wf, frame, op, activeGen);
        if (suspendResult.parked) return this.getExecutionState(executionId);
        if (suspendResult.threw) {
          await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: suspendResult.error });
          return this.getExecutionState(executionId);
        }
        this.storage.transactionSync(() => {
          if (frame.$resSlot) {
            frame.s[frame.$resSlot] = suspendResult.value;
            frame.$resSlot = null;
          }
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, frame.$loop, frame.$rng, cdeEncode(frame.s), executionId],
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
        payload = cdeDecode(new Uint8Array(row.payload_cde as ArrayLike<number>), "STORAGE_LOCAL");
      }
    });
    return { found, payload };
  }

  async #handleSuspendOp(
    executionId: string,
    wf: CompiledWorkflow,
    frame: CompiledFrame,
    op: DurableOp,
    activeGen: number,
  ): Promise<{ parked: boolean; threw?: boolean; error?: unknown; value?: unknown }> {
    const kind = op.kind;
    const payload = op.payload as Record<string, unknown>;

    if (kind === "now") return { parked: false, value: this.clock.now() };

    if (kind === "sleep") {
      const wakeAt = this.clock.now() + parseDurationMs(payload.duration as string | number);
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'Sleep', wait_label = ?, wake_at_ms = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, wakeAt, cdeEncode(frame.s), executionId],
        );
      });
      this.storage.setAlarm(wakeAt);
      return { parked: true };
    }

    if (kind === "waitEvent") {
      const immediate = this.#tryConsumeEvent(executionId, String(payload.eventName), activeGen);
      if (immediate.found) return { parked: false, value: immediate.payload };
      const wakeAt = payload.timeout ? this.clock.now() + parseDurationMs(payload.timeout as string | number) : null;
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET status = 'WAITING', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = ?, wait_kind = 'WaitEvent', wait_label = ?, wait_event = ?, wake_at_ms = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$pc, frame.$loop, frame.$rng, frame.$resSlot, payload.label, payload.eventName, wakeAt, cdeEncode(frame.s), executionId],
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
      const entryId = `${executionId}:${frame.$pc}:${frame.$loop}:${label}`;

      try {
        this.storage.transactionSync(() => {
          const spentRows = this.storage.all(
            `SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`,
            [executionId],
          );
          let committed = 0n;
          for (const r of spentRows) {
            committed += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
          }
          if (committed + worstCaseNanos > this.maxBudgetNanos) {
            throw Object.assign(new Error(`AI budget cap exceeded: ${committed + worstCaseNanos} > ${this.maxBudgetNanos} usd_nanos`), {
              code: "PREMIER_E_AI_BUDGET_EXCEEDED",
            });
          }
          this.storage.run(
            `INSERT OR IGNORE INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms)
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
          this.storage.run(
            `UPDATE _premier_ai_ledger SET status = 'AMBIGUOUS_ESTIMATE', settled_nanos = reserved_nanos WHERE entry_id = ?`,
            [entryId],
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
      const stepKey = deterministicStepKey(executionId, activeGen, "root", frame.$pc, frame.$loop, label);
      const idempotencyKey = `idem:${stepKey}`;

      const existing = this.storage.get(
        `SELECT status, result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = 'root' AND step_key = ?`,
        [executionId, stepKey],
      );
      if (existing && existing.status === "COMPLETED") {
        return { parked: false, value: cdeDecode(new Uint8Array(existing.result_cde as ArrayLike<number>), "STORAGE_LOCAL") };
      }

      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_fibers SET rng_seq = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
          [frame.$rng, cdeEncode(frame.s), executionId],
        );
        this.storage.run(
          `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts)
           VALUES (?, 'root', ?, ?, 'RUNNING', 0)`,
          [executionId, stepKey, idempotencyKey],
        );
      });

      this.maybeCrash(`before-step:${label}`);

      const maxAttempts = (payload.retry as { maxAttempts?: number } | undefined)?.maxAttempts ?? 1;
      const secretResolver = (ref: unknown): Secret<string> => {
        const keyName =
          ref instanceof SecretRef
            ? ref.keyName
            : ref && typeof ref === "object" && (ref as { $tag?: number; payload?: unknown }).$tag === 40965 && typeof (ref as { payload?: unknown }).payload === "string"
              ? String((ref as { payload: string }).payload)
              : null;
        if (!keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
        const val = this.secrets[keyName];
        if (val === undefined) throw new Error(`Missing secret: ${keyName}`);
        return new Secret(val);
      };

      let lastErr: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const ac = new AbortController();
          const res = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: label }, () =>
            (payload.run as (s: unknown) => unknown)({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver }),
          );
          if (res instanceof Secret) throw new Error("PREMIER_E301: ctx.step cannot return a raw Secret<T>");

          const encodedRes = cdeEncode(res);
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_steps SET status = 'COMPLETED', attempts = ?, result_cde = ? WHERE execution_id = ? AND fiber_id = 'root' AND step_key = ?`,
              [attempt, encodedRes, executionId, stepKey],
            );
            if (payload.compensate) {
              const handlerKey = typeof payload.compensate === "string" ? payload.compensate : `step-comp:${label}`;
              if (typeof payload.compensate === "function") {
                this.handlers[handlerKey] = payload.compensate as (arg: unknown, ctx: unknown) => unknown;
              }
              this.storage.run(
                `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
                 VALUES (?, 'root', ?, ?, ?, 'PENDING')`,
                [executionId, `compensate:${label}`, handlerKey, encodedRes],
              );
            }
          });
          this.maybeCrash(`after-step:${label}`);
          return { parked: false, value: res };
        } catch (err) {
          if (err && typeof err === "object" && (err as { code?: string }).code === "INJECTED_CRASH") throw err;
          lastErr = err;
          if (attempt < maxAttempts) continue;
        }
      }

      const e = lastErr as { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
      const safeErr = {
        name: e?.name ?? "Error",
        message: e?.message ?? String(lastErr),
        code: e?.code,
        cause: coerceErrorCause(e?.cause),
      };
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = 'root' AND step_key = ?`,
          [cdeEncode(safeErr), executionId, stepKey],
        );
      });
      return { parked: false, threw: true, error: safeErr };
    }

    if (kind === "all") {
      const results: unknown[] = [];
      for (const childOp of payload.ops as DurableOp[]) {
        const sub = await this.#handleSuspendOp(executionId, wf, frame, childOp, activeGen);
        if (sub.threw) return sub;
        results.push(sub.value);
      }
      return { parked: false, value: results };
    }

    throw new Error(`Unsupported DurableOp kind: ${kind}`);
  }

  async #unwindUnwindable(executionId: string, wf: CompiledWorkflow, frame: CompiledFrame, comp: { t: 2 | 4; error: unknown }): Promise<void> {
    const currentPc = frame.$pc;
    for (const region of wf.exTable ?? []) {
      const insideTry = currentPc >= region.try_start_pc && currentPc <= region.try_end_pc;
      if (!insideTry) continue;

      if (comp.t === 2 && region.catch_pc !== null && region.catch_pc !== undefined) {
        if (region.catch_slot) frame.s[region.catch_slot] = comp.error;
        frame.$pc = region.catch_pc;
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_fibers SET status = 'READY', pc = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, cdeEncode(frame.s), executionId],
          );
        });
        await this.driveTurn(executionId);
        return;
      }

      if (region.finally_pc !== null && region.finally_pc !== undefined) {
        frame.$pc = region.finally_pc;
        const ctx = this.#makeDurableCtx(executionId, frame);
        this.inDurableTick = true;
        try {
          wf.step(frame, ctx, undefined, false);
        } finally {
          this.inDurableTick = false;
        }
        frame.$pc = region.after_finally_pc;
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_fibers SET pc = ?, slots_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
            [frame.$pc, cdeEncode(frame.s), executionId],
          );
        });
      }
    }

    const secretResolver = (ref: unknown): Secret<string> => {
      const keyName =
        ref instanceof SecretRef
          ? ref.keyName
          : ref && typeof ref === "object" && (ref as { $tag?: number }).$tag === 40965
            ? String((ref as { payload: string }).payload)
            : null;
      if (!keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
      return new Secret(this.secrets[keyName]);
    };

    while (true) {
      const nextComp = this.storage.get(
        `SELECT * FROM _premier_compensations WHERE execution_id = ? AND status = 'PENDING' ORDER BY comp_seq DESC LIMIT 1`,
        [executionId],
      );
      if (!nextComp) break;

      const handler = this.handlers[String(nextComp.handler_name)];
      const arg = cdeDecode(new Uint8Array(nextComp.args_cde as ArrayLike<number>), "STORAGE_LOCAL");
      if (typeof handler === "function") {
        await handler(arg, { secret: secretResolver, storage: this.storage });
      }
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_compensations SET status = 'EXECUTED' WHERE comp_seq = ?`, [nextComp.comp_seq]);
      });
      this.maybeCrash(`after-comp:${String(nextComp.label)}`);
    }

    const e = comp.error as { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
    const safeErr = {
      name: e?.name ?? (comp.t === 4 ? "CancelledError" : "Error"),
      message: e?.message ?? String(comp.error),
      code: e?.code,
      cause: coerceErrorCause(e?.cause),
    };
    const finalStatus = comp.t === 4 ? "CANCELLED" : "FAILED";
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_executions SET status = ?, error_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
        [finalStatus, cdeEncode(safeErr), this.clock.now(), executionId],
      );
      this.storage.run(
        `UPDATE _premier_fibers SET status = ?, pending_comp = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [finalStatus, executionId],
      );
    });
  }

  #makeDurableCtx(executionId: string, frame: CompiledFrame) {
    const assertTick = (): void => {
      if (!this.inDurableTick || stepBarrierALS.getStore()?.inAtomicStep) {
        throw new PremierUncompiledFrameError("Durable ctx.* called outside compiled state-machine tick or inside ctx.step");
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
            [executionId, `onRollback:${label}`, handlerName, cdeEncode(args)],
          );
        });
      },
      all: (ops: readonly DurableOp[]) => {
        assertTick();
        return new DurableOp("all", { ops });
      },
      continueAsNew: (nextInput: unknown) => {
        assertTick();
        return new DurableOp("continueAsNew", { nextInput });
      },
    };
  }
}
