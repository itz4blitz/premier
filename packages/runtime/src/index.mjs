// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/runtime — Replay-Free 3-Phase DO SQLite Actor Runtime (ADR-0004, ADR-0005, ADR-0010, ADR-0014, ADR-0015, ADR-0021)

import { AsyncLocalStorage } from "node:async_hooks";
import { DurableOp, PremierUncompiledFrameError, Secret, SecretRef } from "../../core/src/index.mjs";
import { coerceErrorCause, decode as cdeDecode, encode as cdeEncode } from "../../cde/src/index.mjs";
import { ensureRuntimeSchema } from "./schema.mjs";

export { ensureRuntimeSchema, RUNTIME_CORE_DDL, SCHEMA_VERSION, SCHEMA_WATERMARK_KEY } from "./schema.mjs";

const stepBarrierALS = new AsyncLocalStorage();
const COMPILED_REGISTRY = new WeakSet();

export function registerCompiledWorkflow(wf) {
  if (wf && wf.$kind === "premier.compiled") COMPILED_REGISTRY.add(wf);
  return wf;
}

/** Shared-Isolate Memory Lease Table (8 MiB/DO, 32 MiB/isolate, instanceEpoch-tagged, ADR-0015). */
export class IsolateMemoryLeaseTable {
  constructor({ maxPerDoBytes = 8 * 1024 * 1024, maxIsolateBytes = 32 * 1024 * 1024, ttlMs = 30_000 } = {}) {
    this.maxPerDoBytes = maxPerDoBytes;
    this.maxIsolateBytes = maxIsolateBytes;
    this.ttlMs = ttlMs;
    this.leases = new Map(); // doId -> { epoch, bytes, expiresAt }
  }
  evictExpired(nowMs) {
    for (const [id, l] of this.leases) if (l.expiresAt <= nowMs) this.leases.delete(id);
  }
  totalBytes() {
    let sum = 0;
    for (const l of this.leases.values()) sum += l.bytes;
    return sum;
  }
  acquire(doId, epoch, bytes, nowMs) {
    this.evictExpired(nowMs);
    const prev = this.leases.get(doId);
    const curDo = prev && prev.epoch === epoch ? prev.bytes : 0;
    if (curDo + bytes > this.maxPerDoBytes) return false;
    const baseTotal = this.totalBytes() - (prev ? prev.bytes : 0);
    if (baseTotal + curDo + bytes > this.maxIsolateBytes) return false;
    this.leases.set(doId, { epoch, bytes: curDo + bytes, expiresAt: nowMs + this.ttlMs });
    return true;
  }
  release(doId, epoch) {
    const prev = this.leases.get(doId);
    if (prev && prev.epoch === epoch) this.leases.delete(doId);
  }
}

export function parseDurationMs(d) {
  if (typeof d === "number") return d;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(String(d).trim());
  if (!m) throw new Error(`Invalid Premier duration: ${d}`);
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
  return Math.round(Number(m[1]) * mult);
}

/** Deterministic xorshift128+ PRNG & UUIDv4 generator persisted via `_premier_fibers.rng_seq` (VS-07). */
function deterministicUuid(execId, seq) {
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

function deterministicStepKey(execId, gen, fiberId, pc, loopIter, label) {
  return `${execId}:g${gen}:${fiberId}:${pc}:${loopIter}:${label}`;
}

/**
 * 3-Phase Co-Transactional Durable Cell Execution Engine.
 * Works identically on Cloudflare DO SQLite adapters and `@premier/testing`'s in-memory `node:sqlite`.
 */
export class PremierCellRuntime {
  constructor({ storage, clock, secrets = {}, handlers = {}, mockAi = {}, maxBudgetNanos = 5_000_000_000n }) {
    this.storage = storage;
    this.clock = clock;
    this.secrets = secrets;
    this.handlers = handlers; // registered compensation / rollback / repository handlers
    this.mockAi = mockAi;
    this.maxBudgetNanos = maxBudgetNanos;
    this.workflows = new Map(); // durableName -> compiledWorkflow
    this.inDurableTick = false;
    this.crashHooks = new Map(); // hookName -> () => void (for deterministic crash injection tests)
    ensureRuntimeSchema(this.storage);
  }

  register(compiledWorkflow) {
    if (!compiledWorkflow || compiledWorkflow.$kind !== "premier.compiled") {
      throw new PremierUncompiledFrameError("Expected a premier_lower compiled workflow");
    }
    registerCompiledWorkflow(compiledWorkflow);
    this.workflows.set(compiledWorkflow.name, compiledWorkflow);
    return compiledWorkflow;
  }

  setCrashHook(point, fn) {
    this.crashHooks.set(point, fn);
  }

  maybeCrash(point) {
    const fn = this.crashHooks.get(point);
    if (fn) {
      this.crashHooks.delete(point); // one-shot crash injection
      fn();
    }
  }

  startExecution(executionId, compiledWorkflow, input) {
    this.register(compiledWorkflow);
    const now = this.clock.now();
    const initialSlots = Object.create(null);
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

  deliverEvent(executionId, eventName, payload) {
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

  requestCancel(executionId) {
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_fibers SET status = 'CANCELLING', pending_comp = 'CANCEL', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [executionId],
      );
    });
  }

  getExecutionState(executionId) {
    const row = this.storage.get(`SELECT * FROM _premier_executions WHERE execution_id = ?`, [executionId]);
    if (!row) return null;
    const fib = this.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
    return {
      executionId: row.execution_id,
      durableName: row.durable_name,
      status: row.status,
      activeGeneration: row.active_generation,
      wakeCount: row.wake_count,
      result: row.result_cde ? cdeDecode(new Uint8Array(row.result_cde), "STORAGE_LOCAL") : undefined,
      error: row.error_cde ? cdeDecode(new Uint8Array(row.error_cde), "STORAGE_LOCAL") : undefined,
      pc: fib?.pc ?? 0,
      waitKind: fib?.wait_kind ?? null,
      wakeAtMs: fib?.wake_at_ms ?? null,
    };
  }

  /**
   * Drive one wake turn of an execution until it completes, fails, or cleanly suspends
   * waiting on an alarm (`sleep`) or external event (`waitEvent`).
   */
  async driveTurn(executionId) {
    this.storage.transactionSync(() => {
      this.storage.run(
        `UPDATE _premier_executions SET wake_count = wake_count + 1, updated_at_ms = ? WHERE execution_id = ?`,
        [this.clock.now(), executionId],
      );
    });

    while (true) {
      // Phase 1: Hydrate execution & fiber inside transactionSync
      let exec;
      let fib;
      this.storage.transactionSync(() => {
        exec = this.storage.get(`SELECT * FROM _premier_executions WHERE execution_id = ?`, [executionId]);
        fib = this.storage.get(`SELECT * FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
      });
      if (!exec || exec.status === "COMPLETED" || exec.status === "FAILED" || exec.status === "CANCELLED") {
        return this.getExecutionState(executionId);
      }
      const wf = this.workflows.get(exec.durable_name);
      if (!wf) throw new Error(`Workflow not registered: ${exec.durable_name}`);

      const slots = cdeDecode(new Uint8Array(fib.slots_cde), "STORAGE_LOCAL");
      const frame = {
        $pc: fib.pc,
        $loop: fib.loop_iter,
        $rng: fib.rng_seq,
        $resSlot: fib.res_slot,
        s: slots,
      };

      // Handle explicit CANCEL (CompRecord { t: 4 }) before stepping further!
      if (fib.status === "CANCELLING" || fib.pending_comp === "CANCEL") {
        await this.#unwindUnwindable(executionId, wf, frame, { t: 4, error: new Error("Cancelled") });
        return this.getExecutionState(executionId);
      }

      // Check if waking from sleep / waitEvent
      let hasResume = false;
      let resumeVal = undefined;

      if (fib.status === "WAITING") {
        if (fib.wait_kind === "Sleep") {
          if (fib.wake_at_ms !== null && this.clock.now() < fib.wake_at_ms) {
            return this.getExecutionState(executionId); // still sleeping at $0 idle!
          }
          hasResume = true;
          resumeVal = undefined;
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_fibers SET status = 'READY', wait_kind = NULL, wait_label = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
              [executionId],
            );
          });
        } else if (fib.wait_kind === "WaitEvent") {
          const ev = this.#tryConsumeEvent(executionId, fib.wait_event, exec.active_generation);
          if (ev.found) {
            hasResume = true;
            resumeVal = ev.payload;
            this.storage.transactionSync(() => {
              this.storage.run(
                `UPDATE _premier_fibers SET status = 'READY', wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
                [executionId],
              );
            });
          } else if (fib.wake_at_ms !== null && this.clock.now() >= fib.wake_at_ms) {
            // Timeout! Throw deterministic timeout error through EX_TABLE + LIFO Sagas
            const err = Object.assign(new Error(`Timeout waiting for event "${fib.wait_event}"`), { code: "PREMIER_E_WAIT_TIMEOUT" });
            await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: err });
            return this.getExecutionState(executionId);
          } else {
            return this.getExecutionState(executionId); // still waiting at $0 idle!
          }
        }
      } else if (fib.wait_kind === "WaitEvent") {
        // Woken immediately after deliverEvent set status='READY'
        const ev = this.#tryConsumeEvent(executionId, fib.wait_event, exec.active_generation);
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

      // Build synchronous durable `ctx` bound to this frame & tick
      const ctx = this.#makeDurableCtx(executionId, frame);

      // Run synchronous state-machine trampoline step (Layer 2 `inDurableTick` guard!)
      let outcome;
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

      // Persist deterministic rng_seq & slots before dispatching Phase 2!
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
        // Fail-fast pending compensations check (ADR-0020 v5)
        const pending = this.storage.get(
          `SELECT COUNT(*) AS cnt FROM _premier_compensations WHERE execution_id = ? AND status = 'PENDING'`,
          [executionId],
        );
        if (pending && pending.cnt > 0) {
          const err = Object.assign(new Error("PendingCompensationsError: cannot continueAsNew with active compensations"), {
            code: "PREMIER_E_PENDING_COMPENSATIONS",
          });
          await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: err });
          return this.getExecutionState(executionId);
        }
        const nextGen = exec.active_generation + 1;
        const nextSlots = Object.create(null);
        if (wf.inputSlot) nextSlots[wf.inputSlot] = outcome.input;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT INTO _premier_generations (execution_id, generation, archived_at) VALUES (?, ?, ?)`,
            [executionId, exec.active_generation, this.clock.now()],
          );
          this.storage.run(
            `UPDATE _premier_executions SET active_generation = ?, updated_at_ms = ? WHERE execution_id = ?`,
            [nextGen, this.clock.now(), executionId],
          );
          // Zero bulk UPDATE on _premier_events! Only reset root fiber to pc=0!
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
        const suspendResult = await this.#handleSuspendOp(executionId, wf, frame, outcome, exec.active_generation);
        if (suspendResult.parked) {
          return this.getExecutionState(executionId);
        }
        if (suspendResult.threw) {
          await this.#unwindUnwindable(executionId, wf, frame, { t: 2, error: suspendResult.error });
          return this.getExecutionState(executionId);
        }
        // Step/mutate/now completed synchronously in this turn — loop cleanly into next PC!
        // Persist updated frame + result into next turn state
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
        continue;
      }
    }
  }

  #tryConsumeEvent(executionId, eventName, activeGen) {
    let found = false;
    let payload = undefined;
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
        payload = cdeDecode(new Uint8Array(row.payload_cde), "STORAGE_LOCAL");
      }
    });
    return { found, payload };
  }

  async #handleSuspendOp(executionId, _wf, frame, outcome, activeGen) {
    const { kind, payload } = outcome.op;

    if (kind === "now") {
      return { parked: false, value: this.clock.now() };
    }

    if (kind === "sleep") {
      const wakeAt = this.clock.now() + parseDurationMs(payload.duration);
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
      // Check if an event already arrived before parking!
      const immediate = this.#tryConsumeEvent(executionId, payload.eventName, activeGen);
      if (immediate.found) {
        return { parked: false, value: immediate.payload };
      }
      const wakeAt = payload.timeout ? this.clock.now() + parseDurationMs(payload.timeout) : null;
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
      // Co-transactional SQLite Repository mutation — atomic commit or full rollback (VS-09)!
      try {
        let res;
        this.storage.transactionSync(() => {
          res = payload.fn(this.storage, payload.args);
        });
        return { parked: false, value: res };
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }
    }

    if (kind === "durableGenerate") {
      // 2-phase Reserve -> Settle in exact integer usd_nanos (`_premier_ai_ledger`, ADR-0020)
      const label = payload.label;
      const worstCaseNanos = BigInt(payload.maxCostNanos ?? 500_000_000n);
      const entryId = `${executionId}:${frame.$pc}:${frame.$loop}:${label}`;

      // Phase 1: Atomic reserve inside transactionSync
      try {
        this.storage.transactionSync(() => {
          const spentRows = this.storage.all(
            `SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`,
            [executionId],
          );
          let committed = 0n;
          for (const r of spentRows) {
            committed += r.status === "SETTLED" ? BigInt(r.settled_nanos) : BigInt(r.reserved_nanos);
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

      // Phase 2: Async off-DO LLM execution
      let out;
      let actualNanos = 120_000_000n;
      try {
        if (label in this.mockAi) {
          const mock = this.mockAi[label];
          out = typeof mock === "function" ? await mock(payload.opts) : mock;
        } else if (typeof payload.opts?.provider === "function") {
          const r = await payload.opts.provider(payload.opts);
          out = r.output ?? r;
          if (r.costNanos !== undefined) actualNanos = BigInt(r.costNanos);
        } else {
          throw new Error(`No mockAi or provider configured for durableGenerate("${label}")`);
        }
      } catch (err) {
        // Conservative lock: mark AMBIGUOUS_ESTIMATE so failed/timed-out calls never auto-refund!
        this.storage.transactionSync(() => {
          this.storage.run(
            `UPDATE _premier_ai_ledger SET status = 'AMBIGUOUS_ESTIMATE', settled_nanos = reserved_nanos WHERE entry_id = ?`,
            [entryId],
          );
        });
        return { parked: false, threw: true, error: err };
      }

      // Phase 3: Atomic settle
      this.storage.transactionSync(() => {
        this.storage.run(
          `UPDATE _premier_ai_ledger SET status = 'SETTLED', settled_nanos = ? WHERE entry_id = ?`,
          [actualNanos.toString(), entryId],
        );
      });
      return { parked: false, value: out };
    }

    if (kind === "step") {
      // Save rng_seq & current pre-step state atomically BEFORE Phase 2 so crashes replay deterministic UUIDs (VS-07)!
      const stepKey = deterministicStepKey(executionId, activeGen, "root", frame.$pc, frame.$loop, payload.label);
      const idempotencyKey = `idem:${stepKey}`;

      // Check step journal first (O(1) idempotency on crash right before PC advance!)
      const existing = this.storage.get(
        `SELECT status, result_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = 'root' AND step_key = ?`,
        [executionId, stepKey],
      );
      if (existing && existing.status === "COMPLETED") {
        return { parked: false, value: cdeDecode(new Uint8Array(existing.result_cde), "STORAGE_LOCAL") };
      }

      // Persist deterministic rng_seq before running Phase 2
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

      this.maybeCrash(`before-step:${payload.label}`);

      const maxAttempts = payload.retry?.maxAttempts ?? 1;
      const secretResolver = (ref) => {
        const keyName =
          ref instanceof SecretRef
            ? ref.keyName
            : ref && ref.$tag === 40965 && typeof ref.payload === "string"
              ? ref.payload
              : null;
        if (!keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
        const val = this.secrets[keyName];
        if (val === undefined) throw new Error(`Missing secret: ${keyName}`);
        return new Secret(val);
      };

      let lastErr;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          // Layer 3 AsyncLocalStorage Step Barrier
          const ac = new AbortController();
          const res = await stepBarrierALS.run({ inAtomicStep: true, stepLabel: payload.label }, () =>
            payload.run({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver }),
          );
          if (res instanceof Secret) {
            throw new Error("PREMIER_E301: ctx.step cannot return a raw Secret<T>");
          }

          // Phase 3: Atomically commit step result + register LIFO compensation (if present)!
          const encodedRes = cdeEncode(res);
          this.storage.transactionSync(() => {
            this.storage.run(
              `UPDATE _premier_steps SET status = 'COMPLETED', attempts = ?, result_cde = ? WHERE execution_id = ? AND fiber_id = 'root' AND step_key = ?`,
              [attempt, encodedRes, executionId, stepKey],
            );
            if (payload.compensate) {
              const handlerKey = typeof payload.compensate === "string"
                ? payload.compensate
                : `step-comp:${payload.label}`;
              if (typeof payload.compensate === "function") {
                this.handlers[handlerKey] = payload.compensate;
              }
              this.storage.run(
                `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
                 VALUES (?, 'root', ?, ?, ?, 'PENDING')`,
                [executionId, `compensate:${payload.label}`, handlerKey, encodedRes],
              );
            }
          });
          this.maybeCrash(`after-step:${payload.label}`);
          return { parked: false, value: res };
        } catch (err) {
          if (err && err.code === "INJECTED_CRASH") throw err;
          lastErr = err;
          if (attempt < maxAttempts) continue;
        }
      }

      // Coerce non-Storable Error.cause safely (max depth 5, VS-08)!
      const safeErr = {
        name: lastErr?.name ?? "Error",
        message: lastErr?.message ?? String(lastErr),
        code: lastErr?.code,
        cause: coerceErrorCause(lastErr?.cause),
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
      // Structured concurrency fan-out barrier (ADR-0014)
      const results = [];
      for (const childOp of payload.ops) {
        const sub = await this.#handleSuspendOp(executionId, _wf, frame, { op: childOp }, activeGen);
        if (sub.threw) return sub;
        results.push(sub.value);
      }
      return { parked: false, value: results };
    }

    throw new Error(`Unsupported DurableOp kind: ${kind}`);
  }

  async #unwindUnwindable(executionId, wf, frame, comp) {
    // 1. Check EX_TABLE for enclosing try/catch/finally regions!
    //    CRITICAL INVARIANT (ADR-0014, VS-04): CompRecord { t: 4 } (CANCEL) SKIPS user catch {}
    //    blocks while STILL executing every enclosing finally {} block!
    const currentPc = frame.$pc;
    for (const region of wf.exTable ?? []) {
      const insideTry = currentPc >= region.try_start_pc && currentPc <= region.try_end_pc;
      if (!insideTry) continue;

      if (comp.t === 2 && region.catch_pc !== null && region.catch_pc !== undefined) {
        // Normal thrown error enters catch {}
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
        // Both CANCEL (t: 4) and uncaught throw (t: 2) execute finally {} ONCE,
        // then advance persisted PC past after_finally_pc so crashes mid-rollback never re-run finally!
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

    // 2. Drain all PENDING _premier_compensations in strict LIFO (comp_seq DESC) order!
    //    Crash-safe: marks each compensation EXECUTED atomically right after running so crashes
    //    mid-rollback NEVER duplicate already-completed compensations (VS-04)!
    const secretResolver = (ref) => {
      const keyName = ref instanceof SecretRef ? ref.keyName : ref && ref.$tag === 40965 ? ref.payload : null;
      if (!keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
      return new Secret(this.secrets[keyName]);
    };
    while (true) {
      const nextComp = this.storage.get(
        `SELECT * FROM _premier_compensations WHERE execution_id = ? AND status = 'PENDING' ORDER BY comp_seq DESC LIMIT 1`,
        [executionId],
      );
      if (!nextComp) break;

      const handler = this.handlers[nextComp.handler_name];
      const arg = cdeDecode(new Uint8Array(nextComp.args_cde), "STORAGE_LOCAL");
      if (typeof handler === "function") {
        await handler(arg, { secret: secretResolver, storage: this.storage });
      }
      this.storage.transactionSync(() => {
        this.storage.run(`UPDATE _premier_compensations SET status = 'EXECUTED' WHERE comp_seq = ?`, [nextComp.comp_seq]);
      });
      this.maybeCrash(`after-comp:${nextComp.label}`);
    }

    // 3. Finalize execution as CANCELLED or FAILED (with safe-coerced Error.cause!)
    const safeErr = {
      name: comp.error?.name ?? (comp.t === 4 ? "CancelledError" : "Error"),
      message: comp.error?.message ?? String(comp.error),
      code: comp.error?.code,
      cause: coerceErrorCause(comp.error?.cause),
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

  #makeDurableCtx(executionId, frame) {
    const assertTick = () => {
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
      secret: (keyName) => {
        assertTick();
        return new SecretRef(keyName);
      },
      now: () => {
        assertTick();
        return new DurableOp("now", {});
      },
      sleep: (label, duration) => {
        assertTick();
        return new DurableOp("sleep", { label, duration });
      },
      waitEvent: (label, eventName, opts = {}) => {
        assertTick();
        return new DurableOp("waitEvent", { label, eventName, timeout: opts.timeout });
      },
      step: (label, fnOrOpts) => {
        assertTick();
        const opts = typeof fnOrOpts === "function" ? { run: fnOrOpts } : fnOrOpts;
        return new DurableOp("step", { label, ...opts });
      },
      mutate: (label, fn, args) => {
        assertTick();
        return new DurableOp("mutate", { label, fn, args });
      },
      onRollback: (label, fnOrName, args = null) => {
        assertTick();
        let handlerName = typeof fnOrName === "string" ? fnOrName : `onRollback:${label}`;
        if (typeof fnOrName === "function") this.handlers[handlerName] = fnOrName;
        this.storage.transactionSync(() => {
          this.storage.run(
            `INSERT INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status)
             VALUES (?, 'root', ?, ?, ?, 'PENDING')`,
            [executionId, `onRollback:${label}`, handlerName, cdeEncode(args)],
          );
        });
      },
      all: (ops) => {
        assertTick();
        return new DurableOp("all", { ops });
      },
      continueAsNew: (nextInput) => {
        assertTick();
        return new DurableOp("continueAsNew", { nextInput });
      },
    };
  }
}
