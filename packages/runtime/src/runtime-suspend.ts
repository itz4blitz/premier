// SPDX-License-Identifier: MIT OR Apache-2.0
// Suspend-op dispatch and child-fiber / join / mutation subsystem extracted from PremierCellRuntime.

import {
  DurableOp,
  IllegalStateError,
  PremierUncompiledFrameError,
  Secret,
  sha256HexSync,
  type BoundRepoQuery,
  type MutateDb,
  type OutboxEnqueueInput,
} from "@premierdev/core";
import { parseDurationMs } from "./duration.ts";
import { changed } from "./sql-changes.ts";
import { compareCaptures } from "./transition-record.ts";
import { ReplayInterceptor } from "./replay.ts";
import {
  executeRepoQuery,
  executeResolvedRepoMutation,
  getRepoMethodMeta,
  isIntentionalDomainRollback,
  isTransientStorageError,
  resolveAndValidateRepoCall,
  type ResolvedRepoCall,
} from "./repo.ts";
import { extractSpilloverKey } from "./spillover.ts";
import {
  AFTER_TERMINAL,
  CHARGE_STEP,
  CHARGE_WAKE,
  CLAIM_STEP,
  COMPLETE_EXECUTION,
  COMPLETE_ROOT,
  COMPLETE_STEP,
  CONSUMED_EVENT,
  FINISH_EXECUTION,
  FINISH_ROOT,
  IN_CLEANUP,
  MAX_INTERRUPTED_RUNS,
  NEW_FIBER_FENCE,
  NOT_CLEANING,
  RESUME_ROOT,
  RUNNABLE,
  SELECT_META,
  SIMPLE_WAKE,
  TERMINAL_RECEIPT,
  TERMINAL_WAIT,
  callers,
  codeOf,
  coded,
  compensationRef,
  currentReads,
  decForCell,
  decodeSafe,
  deterministicStepKey,
  deterministicUuid,
  effectiveMaxSpillBytes,
  encForCell,
  encForCellSecrets,
  encodePendingCompIn,
  encodeSafe,
  endWaits,
  errInfo,
  findDroppedOp,
  frameReads,
  frameReadsALS,
  holdsSecret,
  isAmbiguousStepError,
  isCancellingExecution,
  isCodecError,
  isFatalRt,
  isFatalTurnAbort,
  isReplayFatal,
  linkedAbort,
  makeScrubber,
  pinBlobIn,
  recordCapCallIn,
  recordReplayMetaIn,
  recordableError,
  releaseAndDeleteChildFibers,
  releaseReads,
  rtIdxBigIntToString,
  rtIdxCopyArray,
  rtIdxFreeze,
  rtIdxHasOwn,
  rtIdxIsArray,
  rtIdxPush,
  sandboxedDb,
  secretExposed,
  stepBarrierALS,
  stepMutation,
  thrown,
  unpinBlobIn,
  validateWithSchema,
  type CompiledFrame,
  type CompiledWorkflow,
  type Join,
  type OpResult,
  type PreparedStep,
  type RecordedError,
  type RuntimeCellSurface,
  type RuntimeInternalHost,
  type StepShadow,
} from "./runtime-shared.ts";
import {
  flushDeferredRollbacks,
  genLive,
  genStatus,
  losingRace,
  makeSecretResolver,
  orderBranchCompensations,
  pendingUnwind,
  providerKey,
  registerCompensation,
  runCompensations,
  settleLateLoser,
} from "./runtime-compensation.ts";

function verifyStepState(c: RuntimeCellSurface, label: string, secrets: Set<string>, shadow: StepShadow, includeSnapshot: boolean): void {
  const { detached, beforeBytes } = shadow;
  let snap: Uint8Array | undefined;
  let orig: Uint8Array | undefined;
  try {
    if (includeSnapshot) snap = encForCell(c, shadow.snap);
    if (!detached) orig = encForCell(c, shadow.orig);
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

export function committedAiNanos(c: RuntimeCellSurface, executionId: string): bigint {
  let committed = 0n;
  const rows = c.storage.all(`SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ?`, [executionId]);
  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri];
    if (r.status === "REFUNDED") continue;
    committed += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
  }
  return committed;
}

// Events are inline, uncompressed encodeSafe values. Charge the decoded value
// through the checkpoint, including when a sibling in a join is still running.
export function nextEvent(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, eventName: string, activeGen: number, fiberId = "root", reads = currentReads(c.instanceEpoch)) {
  const row = c.storage.get(
    `SELECT event_seq, payload_cde FROM _premier_events WHERE execution_id = ? AND event_key = ? AND consumed = 0 AND visible_gen <= ? AND (target_fiber_id IS NULL OR target_fiber_id = ?) ORDER BY target_fiber_id DESC, event_seq LIMIT 1`,
    [executionId, eventName, activeGen, fiberId],
  );
  if (!row) return;
  if (!reads || reads.closed || reads.executionId !== executionId) throw new Error("Event read outside active frame");
  const raw = row.payload_cde as Uint8Array | ArrayBuffer;
  rtIdxPush(reads.releases, rt.acquireMemoryLease(executionId, raw.byteLength));
  return { eventSeq: Number(row.event_seq), payload: decodeSafe(raw) };
}

/** Commit the exact event used to prepare the checkpoint, in the same transaction. */
export function consumeEvent(c: RuntimeCellSurface, seq: number): void {
  if (!c.storage.get(`UPDATE _premier_events SET consumed = 1 WHERE event_seq = ? AND consumed = 0 RETURNING event_seq`, [seq])) {
    throw new Error("Event no longer available at checkpoint");
  }
}

export function hasDueChild(c: RuntimeCellSurface, executionId: string, activeGen: number, wakeAtMs: number | null): boolean {
  const now = c.clock.now();
  return Boolean(
    (wakeAtMs != null && now >= wakeAtMs) ||
      c.storage.get(
        `SELECT 1 AS found FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root' AND status = 'WAITING' AND wake_at_ms IS NOT NULL AND wake_at_ms <= ? LIMIT 1`,
        [executionId, now],
      ) ||
      c.storage.get(
        `SELECT 1 AS found FROM _premier_fibers f JOIN _premier_events e` +
          ` ON e.execution_id = f.execution_id AND e.event_key = f.wait_event AND e.consumed = 0 AND e.visible_gen <= ?` +
            ` AND (e.target_fiber_id IS NULL OR e.target_fiber_id = f.fiber_id)` +
          ` WHERE f.execution_id = ? AND f.fiber_id != 'root' AND f.status = 'WAITING' AND f.wait_kind = 'WaitEvent' AND f.wait_event_token_hash IS NULL LIMIT 1`,
        [activeGen, executionId],
      ),
  );
}

function safeSettledReason(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, err: unknown): unknown {
  try {
    const b = encodeSafe(err);
    if (!rt.holdsKnownSecret(executionId, b)) return err;
  } catch {
    // fall through to scrubbed RecordedError
  }
  return thrown(recordableError(err, (s) => rt.scrub(s)));
}


function parkRootJoin(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, label: string, wakeAtMs: number | null, activeGen: number): OpResult {
  let reenter = false;
  c.storage.transactionSync(() => {
    // The next pass cancels, and gives the `finally` blocks of parked branches their time.
    if (isCancellingExecution(c.storage, executionId)) {
      reenter = true;
      return;
    }
    // P0-2: an event may have arrived or a child timer may have expired while a sibling ran in this turn;
    // check inside the same transaction so we never park and miss a wakeup.
    if (hasDueChild(c, executionId, activeGen, wakeAtMs)) {
      c.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', wait_kind = 'Join', wait_label = ?, wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
        [label, executionId],
      );
      reenter = true;
      return;
    }
    c.storage.run(
      `UPDATE _premier_fibers SET status = 'WAITING', wait_kind = 'Join', wait_label = ?, wake_at_ms = ? WHERE execution_id = ? AND fiber_id = 'root'`,
      [label, wakeAtMs, executionId],
    );
  });
  if (reenter) return { parked: false, reenter: true };
  return { parked: true, wakeAtMs };
}

/** The fibers of a group that is over, as a filter: only a durable function has `finally` blocks in a branch. */
function overFibers(executionId: string, wf: CompiledWorkflow, prefix: string): [string, unknown[]] {
  const under = [prefix, `${prefix}.%`];
  return wf.functions?.length ? [`(fiber_id = ? OR fiber_id LIKE ?)${NOT_CLEANING}`, [...under, executionId, under[1]]]
    : ["(fiber_id = ? OR fiber_id LIKE ?)", under];
}

function cancelChildFibers(c: RuntimeCellSurface, executionId: string, wf: CompiledWorkflow, prefix: string): void {
  const [over, params] = overFibers(executionId, wf, prefix);
  c.storage.transactionSync(() => {
    c.storage.run(
      `UPDATE _premier_fibers SET status = 'CANCELLED', wake_at_ms = NULL WHERE execution_id = ? AND ${over} AND status IN ('READY', 'WAITING')`,
      [executionId, ...params],
    );
  });
}

function minWakeAt(results: ReadonlyArray<OpResult | undefined>): number | null {
  let min: number | null = null;
  for (const r of results) {
    if (r?.parked && r.wakeAtMs != null) min = min === null ? r.wakeAtMs : Math.min(min, r.wakeAtMs);
  }
  return min;
}

export function journalRollback(c: RuntimeCellSurface, rt: RuntimeInternalHost, where: unknown[], activeGen: number, err: unknown): void {
  if (!isIntentionalDomainRollback(err)) return;
  const errBlob = encodeSafe(recordableError(err, (s) => rt.scrub(s)));
  c.storage.transactionSync(() => {
    c.storage.run(
      `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, error_cde, generation) VALUES (?, ?, ?, ?, 'FAILED', 1, ?, ?)`,
      [where[0], where[1], where[2], `idem:${String(where[2])}`, errBlob, activeGen],
    );
  });
}

/** In the domain transaction, preserve the exact CDE result before any asynchronous upload.
 * STAGED stores the byte count in result_cde and the bytes in rows below the DO SQLite row limit. */
export function journalMutationResult(c: RuntimeCellSurface, where: unknown[], generation: number, bytes: Uint8Array, stage: boolean): void {
  c.storage.run(
    `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde, generation) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    [where[0], where[1], where[2], `idem:${String(where[2])}`, stage ? "STAGED" : "COMPLETED", stage ? encodeSafe(bytes.byteLength) : bytes, generation],
  );
  if (!stage) return;
  const partSize = 512 * 1024;
  for (let offset = 0; offset < bytes.byteLength; offset += partSize) {
    c.storage.run(
      `INSERT INTO _premier_mutation_chunks (execution_id, fiber_id, step_key, part, data) VALUES (?, ?, ?, ?, ?)`,
      [where[0], where[1], where[2], offset / partSize, bytes.subarray(offset, offset + partSize)],
    );
  }
}

/** Replace the staging rows with the durable pointer in the caller's transaction. */
export function finishMutationSpill(c: RuntimeCellSurface, where: unknown[], result: Uint8Array): void {
  c.storage.run(
    `UPDATE _premier_steps SET status = 'COMPLETED', result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ? AND status = 'STAGED'`,
    [result, where[0], where[1], where[2]],
  );
  c.storage.run(`DELETE FROM _premier_mutation_chunks WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
}

function readMutationChunks(c: RuntimeCellSurface, where: unknown[], size: number): Uint8Array {
  if (!Number.isSafeInteger(size) || size < 4 || size > effectiveMaxSpillBytes(c)) {
    throw coded("PREMIER_E_MUTATION_RESULT_INVALID", "Invalid staged mutation result length");
  }
  const parts = c.storage.all(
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

export function stepCharge(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, exec: Record<string, unknown>, op: DurableOp): Error | unknown[] | undefined {
  if (op.kind === "now" || op.kind === "continueAsNew") return;
  const trip = (reason: "circuit_breaker_max_steps" | "circuit_breaker_spin_loop", code: string, message: string) => {
    const error = coded(code, message);
    const { name } = error;
    rt.emit("dead_letter", executionId, { reason, code, error: { name, message, code } });
    return error;
  };
  const curTotal = Number(exec.total_steps ?? 0) + 1;
  if (curTotal > c.maxExecutionSteps) {
    return trip(
      "circuit_breaker_max_steps", "PREMIER_E_CIRCUIT_BREAKER_MAX_STEPS",
      `execution "${executionId}" exceeded maxExecutionSteps (${c.maxExecutionSteps})`,
    );
  }
  const rawLabel = (op.payload as { label?: unknown } | null)?.label;
  const labelKey = typeof rawLabel === "string" && rawLabel.length > 0 ? `${op.kind}:${rawLabel}` : null;
  const prevLabel = exec.last_step_label != null ? String(exec.last_step_label) : null;
  const nextConsecutive = labelKey !== null && labelKey === prevLabel ? Number(exec.consecutive_same_label ?? 0) + 1 : labelKey !== null ? 1 : 0;
  if (labelKey !== null && nextConsecutive > c.maxConsecutiveSameLabel) {
    return trip(
      "circuit_breaker_spin_loop", "PREMIER_E_CIRCUIT_BREAKER_SPIN_LOOP",
      `execution "${executionId}" executed "${rawLabel}" ${nextConsecutive} times consecutively (limit ${c.maxConsecutiveSameLabel})`,
    );
  }
  return [curTotal, labelKey, nextConsecutive, executionId];
}

/** Whether `to` is in the `finally` of a block that `from` is still in: a cancel there runs that `finally` from its start. */
export function entersFinally(wf: CompiledWorkflow, from: number, to: number): boolean {
  return (wf.exTable ?? []).some((r) => r.finally_pc != null && r.finally_pc <= to && to < r.after_finally_pc &&
    ((r.try_start_pc <= from && from <= r.try_end_pc) ||
      (r.catch_pc != null && r.catch_end_pc != null && r.catch_pc <= from && from <= r.catch_end_pc)));
}

// Cancel leaves before their callers. Cleanup can itself park. A second
// cancellation must not restart a finally block that already ran.
// What a cleanup calls or starts is its own, so it is left to the cleanup.
export async function drainCalls(c: RuntimeCellSurface, rt: RuntimeInternalHost, id: string, root: CompiledWorkflow, gen: number, prefix: string): Promise<OpResult | undefined> {
  const rows = c.storage.all(
    `SELECT fiber_id, wait_label FROM _premier_fibers WHERE execution_id=? AND fiber_id LIKE ? AND wait_kind IN ('Call','Cleaning') AND status IN ('CANCELLED','READY')` +
     ` AND NOT ${IN_CLEANUP} ORDER BY length(fiber_id) DESC, fiber_id`, [id, prefix + "%", id, prefix + "%"]);
  const waiting: string[] = [];
  let wakeAtMs: number | null = null;
  for (const row of rows) {
    const fiber = String(row.fiber_id);
    // Only a caller waits. An alarm for one cleanup would find nothing to do if another one held the rest up.
    if (waiting.some((callee) => callee.startsWith(`${fiber}.`))) continue;
    const result = await callBranch(c, rt, id, root, undefined, gen, fiber, { label: String(row.wait_label), args: [] });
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
async function callBranch(
  c: RuntimeCellSurface,
  rt: RuntimeInternalHost,
  id: string, root: CompiledWorkflow, parent: CompiledFrame | undefined, gen: number, fiber: string,
  payload: { label: string; args: unknown[] }, signal?: AbortSignal, keys?: string[],
): Promise<OpResult> {
  const fn = root.functions?.find(f => f.name === payload.label);
  if (!fn) throw new PremierUncompiledFrameError("Unknown durable function");
  if (parent && fiber.split(".call.").length + (callers(parent)?.length ?? 0) >= 64) {
    return { parked: false, threw: true, error: coded("PREMIER_E_STACK_DEPTH", "Durable call stack exceeds 64 frames") };
  }
  const path = parent ? `${fiber}.call.g${gen}-p${parent.$pc}-l${parent.$loop}` : fiber;
  const row = c.storage.get("SELECT status, slots_cde, wait_kind, pc, loop_iter FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?", [id, path]);
  const cancelled = { parked: false, threw: true, error: new Error("Cancelled") };
  // On a failed join the original rejection remains authoritative while a
  // sibling's cleanup sleeps, even when that sibling has a lower index.
  if (parent && row?.wait_kind === "Cleaning") return { parked: true };
  if (!parent && !row || ((parent && row?.status === "CANCELLED") || signal?.aborted) && !findCutOffFibers(c, rt, id, path).length) return cancelled;
  if (keys && row) {
    const pending = c.storage.all(
      "SELECT comp_key FROM _premier_compensations WHERE execution_id = ? AND fiber_id LIKE ? AND status = 'PENDING' ORDER BY comp_seq",
      [id, path + "%"],
    );
    for (const item of pending) if (item.comp_key != null) rtIdxPush(keys, String(item.comp_key));
  }
  const saved = row && await rt.load(id, row.slots_cde as ArrayLike<number>);
  if (row && (row.status === "FAILED" || row.status === "COMPLETED")) return saved as OpResult;
  let injectCancel = !parent && row?.wait_kind !== "Cleaning";
  const frame: CompiledFrame = row ? saved as CompiledFrame : {
    $pc: 0, $loop: 0, $rng: 0, $resSlot: null, $comp: null,
    s: decForCell(c, encForCellSecrets(c, rt.driver(), id, Object.fromEntries(fn.argumentSlots.map((arg, i) => [arg, payload.args[i]])), "branch arguments")) as Record<string, unknown>,
  };
  const save = async (result?: OpResult) => {
    const bytes = await rt.store(id, result ?? frame, "branch checkpoint");
    return c.storage.transactionSync(() => {
      if (signal?.aborted || !genLive(c, id, gen)) return false;
      c.storage.run(
        `INSERT INTO _premier_fibers (execution_id,fiber_id,parent_id,status,fencing_token,slots_cde,wait_kind,wait_label)` +
         ` VALUES (?,?,'root',?,${NEW_FIBER_FENCE},?,?,?)` +
         ` ON CONFLICT(execution_id,fiber_id) DO UPDATE SET status=excluded.status,slots_cde=excluded.slots_cde,wait_kind=excluded.wait_kind`,
        [id, path, !result ? "READY" : result.threw ? "FAILED" : "COMPLETED", bytes, parent ? "Call" : "Cleaning", fn.name],
      );
      return true;
    });
  };
  if (!row && !await save()) return cancelled;
  for (let tick = 0; tick < c.maxStepsPerTurn; tick++) {
    if (signal?.aborted && (tick || !findCutOffFibers(c, rt, id, path).length)) return cancelled;
    const ops: DurableOp[] = [];
    const previous = rt.getOpTracker();
    let outcome: ReturnType<CompiledWorkflow["step"]> | undefined;
    let failed: OpResult | undefined;
    rt.setOpTracker(ops);
    try {
      const ctx = rt.makeDurableCtx(id, frame, gen, path, keys);
      outcome = rt.runInTurnToken(id, () => fn.step(frame, ctx, undefined, false));
      const dropped = findDroppedOp(ops, outcome.op);
      if (dropped) throw dropped;
      if (outcome.kind === "CONTINUE_AS_NEW") throw new IllegalStateError("continueAsNew requires the root frame");
    } catch (error) {
      failed = { parked: false, threw: true, error };
    } finally {
      rt.setOpTracker(previous);
    }
    await flushDeferredRollbacks(c, rt, id);
    if (injectCancel) {
      // The stored branch precedes its wait. Advance the synchronous frame
      // to that operation but never dispatch it during cancellation.
      injectCancel = false;
      const stored = await rt.load(id, row!.slots_cde as ArrayLike<number>) as CompiledFrame;
      if (entersFinally(fn, stored.$pc, frame.$pc)) Object.assign(frame, stored);
      // The cancel ended the waits below this branch, and a `finally` that runs from its start waits anew.
      c.storage.run("DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id LIKE ?", [id, path + ".%"]);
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
          ? undefined : c.storage.transactionSync(() => {
            const limits = c.storage.get(
              "SELECT total_steps, last_step_label, consecutive_same_label FROM _premier_executions WHERE execution_id = ?", [id]);
            if (!limits) return cancelled.error;
            const plan = stepCharge(c, rt, id, limits, op);
            if (plan instanceof Error) return plan;
            if (plan) c.storage.run(CHARGE_STEP, plan);
            c.storage.run(
              "UPDATE _premier_fibers SET pc=?,loop_iter=? WHERE execution_id=? AND fiber_id=?",
              [frame.$pc, frame.$loop, id, path]);
          });
        result = error ? { parked: false, threw: true, error }
          : await handleSuspendOp(c, rt, id, root, frame, op, gen, at, signal, keys);
      } finally {
        const shadow = rt.turnState().stepShadows.get(frame);
        if (shadow) {
          shadow.detached = true;
          frame.s = shadow.orig;
          rt.turnState().stepShadows.delete(frame);
        }
      }
      if (result.parked) return result;
      if (result.threw) failed = result;
      else if (frame.$resSlot) frame.s[frame.$resSlot] = result.value;
      frame.$resSlot = null;
    } else if (!failed && outcome?.kind === "END_FINALLY") {
      const due = pendingUnwind(fn, frame.$unwind, frame.$pc);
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
      const error = safeSettledReason(c, rt, id, failed.error);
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
        const outer = pendingUnwind(fn, frame.$unwind, target);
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
  return { parked: true, wakeAtMs: c.clock.now() };
}

function openJoin(executionId: string, frame: CompiledFrame, signal: AbortSignal, running: number): Join {
  const join: Join = { executionId, frame, signal, running, parked: new Set() };
  signal.addEventListener("abort", () => endWaits(join, false), { once: true });
  return join;
}

/** A branch ended or stays parked. Once none runs, nothing holds the turn open and the next one wakes the parked ones. */
function leaveJoin(join: Join, fatal = false): void {
  join.running = fatal ? -Infinity : join.running - 1;
  if (join.running <= 0) endWaits(join, false);
}

function wakeAt(c: RuntimeCellSurface, atMs: number, wake: () => void): () => void {
  if (c.clock.schedule) return c.clock.schedule(atMs, wake);
  let timer: ReturnType<typeof setTimeout>;
  // Looks at the clock again: a timer can fire early and cannot count past 2^31 ms. Never calls `wake` at once, so a
  // branch that is always due lets its siblings' I/O through.
  const arm = () => {
    timer = setTimeout(() => (c.clock.now() < atMs ? arm() : wake()), Math.min(Math.max(0, atMs - c.clock.now()), 0x7fffffff));
  };
  arm();
  return () => clearTimeout(timer);
}

/** Whether a parked branch comes due while a sibling still holds the turn open. */
function dueInTurn(c: RuntimeCellSurface, rt: RuntimeInternalHost, join: Join, res: OpResult, deliveries: number): Promise<boolean> | boolean {
  if (join.running <= 1 || join.signal.aborted) return false;
  if (deliveries !== rt.deliveries()) return true;
  join.running--;
  return new Promise((resolve) => {
    let stop: (() => void) | undefined;
    const end = (again: boolean) => {
      stop?.();
      join.parked.delete(end);
      if (!join.parked.size) rt.turnState().joins.delete(join);
      join.running++;
      resolve(again);
    };
    join.parked.add(end);
    rt.turnState().joins.add(join);
    if (res.wakeAtMs != null) stop = wakeAt(c, res.wakeAtMs, () => end(true));
  });
}

/**
 * A parked branch waits for the next turn, and a sibling's provider call can hold this one open past its deadline or
 * its event. So until every sibling is parked too, the branch runs again here when it is due, as the next turn would
 * run it: the same fiber id over the rows it stored. Otherwise a race against a slow call could only end with that call.
 */
async function resumeInTurn(c: RuntimeCellSurface, rt: RuntimeInternalHost, join: Join, res: OpResult, deliveries: number, rng: number, keys: string[], run: () => Promise<OpResult>): Promise<OpResult> {
  const { frame, executionId } = join;
  const turnReads = currentReads(c.instanceEpoch);
  while (res.parked && await dueInTurn(c, rt, join, res, deliveries)) {
    deliveries = rt.deliveries();
    keys.length = 0; // it collects its compensations again
    // What it loads is given back when it parks again: a branch that polls would use up the execution's memory lease.
    const reads = frameReads(executionId, c.instanceEpoch);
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
function branch(
  c: RuntimeCellSurface,
  rt: RuntimeInternalHost,
  join: Join, keys: string[], run: () => Promise<OpResult>,
  settle: (res: OpResult) => OpResult, fail?: (err: unknown) => void,
): Promise<OpResult> {
  const deliveries = rt.deliveries();
  const rng = join.frame.$rng;
  const done = (res: OpResult) => {
    leaveJoin(join);
    return settle(res);
  };
  const failed = (err: unknown): never => {
    leaveJoin(join, true);
    fail?.(err);
    throw err;
  };
  return run().then(
    (res) => res.parked ? resumeInTurn(c, rt, join, res, deliveries, rng, keys, run).then(done, failed) : done(res),
    failed,
  );
}

// Keep settlement in the caller. Adopting an extra promise can reorder a race.
function restoreBranchKeys(c: RuntimeCellSurface, executionId: string, prefix: string, branchComps?: string[]): void {
  if (branchComps) {
    const rows = c.storage.all(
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
export function findCutOffFibers(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, fiber: string): string[] {
  const rows = c.storage.all(
    `SELECT fiber_id, step_key FROM _premier_steps s WHERE execution_id = ? AND (fiber_id = ? OR fiber_id LIKE ?) AND status = 'RUNNING' AND runs > attempts` +
      ` AND NOT EXISTS (SELECT 1 FROM _premier_compensations WHERE execution_id = s.execution_id AND fiber_id = s.fiber_id AND comp_key = s.step_key AND status NOT IN ('PENDING', 'LOSER'))`,
    [executionId, fiber, `${fiber}.%`],
  );
  const out: string[] = [];
  for (let ri = 0; ri < rows.length; ri++) if (!rt.turnState().inFlight.has(String(rows[ri].step_key))) rtIdxPush(out, String(rows[ri].fiber_id));
  return out;
}

/** What an earlier pass stored for an `all` or `map`: its encoded result, or its failure (`open`: its branches have yet to end). */
function groupMemo(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, fiber: string, branchComps?: string[]): (OpResult & { open?: boolean }) | undefined {
  const row = c.storage.get(
    `SELECT status, pc, slots_cde, unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
    [executionId, fiber],
  );
  if (row?.status !== "COMPLETED" && row?.status !== "FAILED") return;
  const open = !!row.pc;
  if (!open) restoreBranchKeys(c, executionId, fiber, branchComps);
  return row.status === "COMPLETED" ? { parked: false, value: row.slots_cde }
    : { parked: false, threw: true, error: thrown(decodeSafe(row.unwind_cde as ArrayLike<number>) as RecordedError), open };
}

/** Memoizes non-root success. Completed WaitEvent rows with rng_seq > 0 stay, so an enclosing race/any can still un-consume them if this branch loses later. */
function memoGroup(c: RuntimeCellSurface, executionId: string, fiber: string, kind: string, stored: Uint8Array): void {
  c.storage.transactionSync(() => {
    c.storage.run(
      `DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id LIKE ? AND NOT (wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0)`,
      [executionId, `${fiber}.%`],
    );
    c.storage.run(
      `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
       ` VALUES (?, ?, 'root', 'COMPLETED', 0, 0, 0, ${NEW_FIBER_FENCE}, 'Join', ?, NULL, ?)` +
       ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'COMPLETED', wake_at_ms = NULL, slots_cde = excluded.slots_cde`,
      [fiber, executionId, kind, stored],
    );
  });
}

function endFailedGroup(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, fiber: string, kind: string, failure: OpResult, root: boolean): OpResult {
  // P0: release child WaitEvent events and delete child fibers atomically inside #unwind's transaction.
  if (root) return { ...failure, releaseChildEventsOnUnwind: true };
  // P1-B: release descendant events, delete descendants, and memoize the real error.
  c.storage.transactionSync(() => {
    releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, executionId, `fiber_id LIKE ?`, [`${fiber}.%`]);
    storeFailure(c, rt, executionId, fiber, kind, failure.error, 0);
  });
  return failure;
}

/** The FAILED row of an `all` or `map`. `open` (its pc): the failure is decided, the branches have yet to end. */
function storeFailure(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, fiber: string, kind: string, error: unknown, open: 0 | 1): void {
  c.storage.run(
    `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde, unwind_cde)` +
     ` VALUES (?, ?, 'root', 'FAILED', ?, 0, 0, ${NEW_FIBER_FENCE}, 'Join', ?, NULL, ?, ?)` +
     ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'FAILED', pc = excluded.pc, wake_at_ms = NULL, unwind_cde = excluded.unwind_cde`,
    [fiber, executionId, open, kind, encodeSafe(null), encodeSafe(recordableError(error, (s) => rt.scrub(s)))],
  );
}

/** Stores the first failure of a fail-fast group before its siblings hear of it: after a crash, what the abort did to one of them must not take its place. */
function failGroup(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, fiber: string, kind: string, error: unknown, ac: AbortController): Promise<void> | void {
  if (ac.signal.aborted) return; // an enclosing group is over already
  storeFailure(c, rt, executionId, fiber, kind, error, 1);
  if (!c.storage.flush) return ac.abort(error);
  return rt.flushWrites().then(() => ac.abort(error));
}

export async function handleSuspendOp(
  c: RuntimeCellSurface,
  rt: RuntimeInternalHost,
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
  if (fiberId !== "root" && branchAbortSignal?.aborted && !findCutOffFibers(c, rt, executionId, fiberId).length) {
    restoreBranchKeys(c, executionId, fiberId, branchComps);
    return { parked: false, threw: true, error: branchAbortSignal.reason };
  }
  // A function stopped by its group, by one around it or by a cancel still runs its `finally` blocks. They come before
  // the group stores how it ended, because that drops its fibers. `over`: the group stopped its branches itself.
  const finishSiblings = async (prefix: string, over: boolean) => {
    if (!wf.functions || !(over || branchAbortSignal?.aborted) || rt.isLost()) return;
    // A sibling still parked would come due in every pass while the cleanup of another one waits.
    cancelChildFibers(c, executionId, wf, prefix);
    const pending = await drainCalls(c, rt, executionId, wf, activeGen, prefix + ".");
    return pending && fiberId === "root"
      ? parkRootJoin(c, rt, executionId, kind, pending.wakeAtMs ?? null, activeGen) : pending;
  };
  if (kind === "call") return callBranch(c, rt, executionId, wf, frame, activeGen, fiberId,
    payload as { label: string; args: unknown[] }, branchAbortSignal, branchComps);
  if (kind === "now") return { parked: false, value: c.clock.now() };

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
      const existing = c.storage.get(
        `SELECT status, wake_at_ms FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (existing?.status === "COMPLETED") return { parked: false, value: undefined };
      if (existing?.status === "CANCELLED") return { parked: false, threw: true, error: new Error("Cancelled") };
      if (branchAbortSignal?.aborted) return { parked: false, threw: true, error: new Error("Cancelled") };
      if (existing?.status === "WAITING") {
        const wake = Number(existing.wake_at_ms);
        if (c.clock.now() >= wake) {
          c.storage.transactionSync(() => {
            c.storage.run(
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
      const now = c.clock.now();
      const wakeAt = typeof payload.deadline === "number" ? payload.deadline : now + durMs;
      const emptyBlob = encodeSafe(null);
      const doneNow = wakeAt <= now;
      c.storage.transactionSync(() => {
        c.storage.run(
          `INSERT OR IGNORE INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde) VALUES (?, ?, 'root', ?, 0, 0, 0, ${NEW_FIBER_FENCE}, 'Sleep', ?, ?, ?)`,
          [fiberId, executionId, doneNow ? "COMPLETED" : "WAITING", payload.label ?? "sleep", doneNow ? null : wakeAt, emptyBlob],
        );
      });
      return doneNow ? { parked: false, value: undefined } : { parked: true, wakeAtMs: wakeAt };
    }

    let wakeAt: number;
    try {
      const durMs = duration();
      wakeAt = typeof payload.deadline === "number" ? payload.deadline : c.clock.now() + durMs;
      if (payload.deadline !== undefined && wakeAt <= c.clock.now()) return { parked: false, value: undefined };
    } catch (error) {
      return { parked: false, threw: true, error };
    }
    const compEncoded = await encodePendingCompIn(rt, executionId, frame.$comp);
    const slotsBlob = await rt.store(executionId, frame.s, "checkpoint");
    let racedCancel = false;
    c.storage.transactionSync(() => {
      if (isCancellingExecution(c.storage, executionId)) {
        racedCancel = true;
        return;
      }
      c.storage.run(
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
      const existing = c.storage.get(
        `SELECT status, wake_at_ms, slots_cde, unwind_cde, wait_event_token_hash FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (existing?.status === "COMPLETED") {
        return { parked: false, value: await rt.load(executionId, existing.slots_cde as ArrayLike<number>) };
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
        c.storage.transactionSync(() => {
          if (branchAbortSignal?.aborted) return;
          taken = nextEvent(c, rt, executionId, eventName, activeGen, fiberId) ?? null;
          if (!taken) return;
          consumeEvent(c, taken.eventSeq);
          rawVal = encForCellSecrets(c, rt.driver(), executionId, taken.payload, `waitEvent("${eventName}")`);
          if (existing) {
            c.storage.run(
              `UPDATE _premier_fibers SET status = 'COMPLETED', rng_seq = ?, wake_at_ms = NULL, wait_event_token_hash = NULL, slots_cde = ? WHERE execution_id = ? AND fiber_id = ?`,
              [taken.eventSeq, rawVal, executionId, fiberId],
            );
          } else {
            c.storage.run(
              `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wait_event, wake_at_ms, slots_cde) VALUES (?, ?, 'root', 'COMPLETED', 0, 0, ?, ${NEW_FIBER_FENCE}, 'WaitEvent', ?, ?, NULL, ?)`,
              [fiberId, executionId, taken.eventSeq, payload.label ?? eventName, eventName, rawVal],
            );
          }
        });
      }
      if (taken) {
        if (rawVal && c.blobStore && (rawVal as Uint8Array).byteLength > c.spilloverThresholdBytes) {
          const spilled = await rt.spill(executionId, rawVal);
          if (genLive(c, executionId, activeGen)) {
            c.storage.run(
              `UPDATE _premier_fibers SET slots_cde = ? WHERE execution_id = ? AND fiber_id = ? AND status = 'COMPLETED'`,
              [spilled, executionId, fiberId],
            );
          }
        }
        return { parked: false, value: (taken as { eventSeq: number; payload: unknown }).payload };
      }
      if (existing?.status === "WAITING") {
        if (existing.wake_at_ms != null && c.clock.now() >= Number(existing.wake_at_ms)) {
          const recorded: RecordedError = {
            name: "Error",
            code: "PREMIER_E_WAIT_TIMEOUT",
            message: `Timeout waiting for event "${eventName}"`,
          };
          c.storage.transactionSync(() => {
            c.storage.run(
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
        if (payload.timeout !== undefined && payload.timeout !== null) wakeAt = c.clock.now() + parseDurationMs(payload.timeout as string | number);
      } catch (error) {
        return { parked: false, threw: true, error };
      }
      const emptyBlob = encodeSafe(null);
      c.storage.transactionSync(() => {
        c.storage.run(
          `INSERT OR IGNORE INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wait_event, wake_at_ms, slots_cde) VALUES (?, ?, 'root', 'WAITING', 0, 0, 0, ${NEW_FIBER_FENCE}, 'WaitEvent', ?, ?, ?, ?)`,
          [fiberId, executionId, payload.label ?? eventName, eventName, wakeAt, emptyBlob],
        );
      });
      return { parked: true, wakeAtMs: wakeAt };
    }

    const peek = nextEvent(c, rt, executionId, eventName, activeGen);
    if (peek) return { parked: false, eventSeq: peek.eventSeq, value: peek.payload };
    let wakeAt: number | null = null;
    try {
      // `timeout: 0` is a timeout too: it fires on the next turn unless the event is already there.
      if (payload.timeout !== undefined && payload.timeout !== null) wakeAt = c.clock.now() + parseDurationMs(payload.timeout as string | number);
    } catch (error) {
      return { parked: false, threw: true, error };
    }
    const compEncoded = await encodePendingCompIn(rt, executionId, frame.$comp);
    const slotsBlob = await rt.store(executionId, frame.s, "checkpoint");
    // On a connection that supports preparing SQL, compile the known continuation
    // when parking. A reopened connection simply prepares the same SQL on demand.
    if (c.storage.prepare) {
      try {
        const suffix = c.storage.reportsChanges ? "" : " RETURNING 1 AS inserted";
        const terminal = wf.terminalSteps?.[frame.$pc];
        const statements = terminal
          ? [SELECT_META, RUNNABLE, TERMINAL_WAIT, CONSUMED_EVENT, TERMINAL_RECEIPT + suffix, COMPLETE_EXECUTION, COMPLETE_ROOT]
          : [SELECT_META, RUNNABLE, TERMINAL_WAIT, CONSUMED_EVENT, RESUME_ROOT + suffix, FINISH_EXECUTION, FINISH_ROOT + suffix, AFTER_TERMINAL, SIMPLE_WAKE];
        if (!terminal && wf.dispatchSteps?.[frame.$pc] && c.storage.nestedSavepoints &&
            c.storage.transactionalAlarms) statements.push(CLAIM_STEP + suffix, CHARGE_WAKE, COMPLETE_STEP);
        for (const sql of statements) c.storage.prepare(sql);
      } catch (error) {
        if (isFatalRt(rt, error)) throw error;
        // Cache pressure or an unsupported hint cannot prevent the wait from committing.
      }
    }
    // Delivery during the asynchronous checkpoint write only buffered the event.
    // Decide whether to park in the same statement that makes the wait visible.
    const saved = c.storage.get(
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
          storage: c.storage,
          registry: c.repositories,
          tenantId: c.tenantId,
          cellId: c.doId,
          nowMs: c.clock.now(),
          drizzleRead: rt.drizzleRead,
        });
        return { parked: false, value: val };
      } catch (err) {
        return { parked: false, threw: true, error: err };
      }
    }
    const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, `query:${String(payload.label)}`);
    const where = [executionId, fiberId, stepKey];
    const cached = c.storage.get(`SELECT status, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
    if (cached) {
      if (cached.status === "COMPLETED" && cached.result_cde != null) {
        return { parked: false, value: await rt.load(executionId, cached.result_cde as ArrayLike<number>) };
      }
      if (cached.status === "FAILED" && cached.error_cde != null) {
        return { parked: false, threw: true, error: thrown(decodeSafe(cached.error_cde as ArrayLike<number>) as RecordedError) };
      }
    }
    try {
      const val = executeRepoQuery(fn, args, {
        storage: c.storage,
        registry: c.repositories,
        tenantId: c.tenantId,
        cellId: c.doId,
        nowMs: c.clock.now(),
        drizzleRead: rt.drizzleRead,
      });
      const resBlob = encForCellSecrets(c, rt.driver(), executionId, val, `ctx.query("${String(payload.label)}")`);
      const storedVal = c.blobStore && resBlob.byteLength > c.spilloverThresholdBytes ? await rt.spill(executionId, resBlob) : resBlob;
      c.storage.transactionSync(() => {
        c.storage.run(
          `INSERT OR REPLACE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, result_cde, generation) VALUES (?, ?, ?, ?, 'COMPLETED', 1, ?, ?)`,
          [where[0], where[1], where[2], `idem:${stepKey}`, storedVal, activeGen],
        );
      });
      return { parked: false, value: decForCell(c, resBlob) };
    } catch (err) {
      journalRollback(c, rt, where, activeGen, err);
      return { parked: false, threw: true, error: err };
    }
  }

  if (kind === "mutate" || kind === "mutateBatch") {
    let outboxSeq = 0;
    const stepKey = deterministicStepKey(executionId, activeGen, fiberId, frame.$pc, frame.$loop, String(payload.label));
    const repoOutbox = (item: { idempotencyKey?: string; targetKind: string; targetRef: string; payload: unknown; maxAttempts?: number }): string => {
      const key = item.idempotencyKey ?? providerKey(c, rt, "ob", executionId, fiberId, `${stepKey}:${outboxSeq++}`);
      c.outbox.enqueueInTx(executionId, { ...item, idempotencyKey: key } as OutboxEnqueueInput);
      return key;
    };
    const repoEnv = {
      storage: c.storage,
      registry: c.repositories,
      tenantId: c.tenantId,
      cellId: c.doId,
      nowMs: c.clock.now(),
      drizzleWrite: rt.drizzleWrite,
      enqueueOutbox: repoOutbox,
    };
    const legacyOutbox = (item: OutboxEnqueueInput): void => {
      c.outbox.enqueueInTx(executionId, item);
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
            const resolved = resolveAndValidateRepoCall(itemFn, rawArgs, c.repositories, "mutation");
            rtIdxPush(validatedOps, rtIdxFreeze({ resolved }));
          } else if (typeof itemFn === "function") {
            if (c.repositories.isStrict()) {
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
            if (c.repositories.isStrict()) {
              throw coded(
                "PREMIER_E517",
                "Raw SQL callbacks in ctx.mutateBatch are forbidden on cells with ADR-0017 migrations or repositories",
              );
            }
            rtIdxPush(out, (vop.fn as (s: MutateDb, a: unknown) => unknown)(sandboxedDb(c.storage, legacyOutbox), vop.args![0]));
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
          resolved = resolveAndValidateRepoCall(payload.fn, rawArgs, c.repositories, "mutation");
        } catch (err) {
          return { parked: false, threw: true, error: err };
        }
        apply = (): unknown => executeResolvedRepoMutation(resolved, repoEnv);
      } else {
        if (c.repositories.isStrict()) {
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
            sandboxedDb(c.storage, legacyOutbox),
            payload.args,
          );
      }
    }
    const where = [executionId, fiberId, stepKey];
    const done = c.storage.get(`SELECT status, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
    let resBlob: Uint8Array;
    if (done) {
      if (done.status === "COMPLETED" && done.result_cde != null) {
        return { parked: false, value: await rt.load(executionId, done.result_cde as ArrayLike<number>) };
      }
      if (done.status === "FAILED" && done.error_cde != null) {
        return { parked: false, threw: true, error: thrown(decodeSafe(done.error_cde as ArrayLike<number>) as RecordedError) };
      }
      // Pre-migration COMPLETED/NULL rows have already applied their SQL but lost the result.
      // Repeating that mutation would duplicate the effect.
      if (done.status !== "STAGED" || done.result_cde == null) {
        return { parked: false, threw: true, error: coded("PREMIER_E_MUTATION_RESULT_MISSING", `Cannot recover committed mutation "${String(payload.label)}"`) };
      }
      resBlob = readMutationChunks(c, where, Number(decodeSafe(done.result_cde as ArrayLike<number>)));
    } else if (fiberId === "root") {
      // Commit the domain effect with the frame, or stage its result if the frame needs R2.
      return { parked: false, inTx: apply, stepWhere: where };
    } else {
      // Child fibers need a durable result until the entire group has settled.
      try {
        resBlob = c.storage.transactionSync(() => {
          const bytes = encForCellSecrets(c, rt.driver(), executionId, apply(), `ctx.${kind}("${String(payload.label)}")`);
          journalMutationResult(c, where, activeGen, bytes, Boolean(c.blobStore) && bytes.byteLength > c.spilloverThresholdBytes);
          return bytes;
        });
      } catch (err) {
        if (isFatalTurnAbort(err) || isTransientStorageError(err)) throw err;
        journalRollback(c, rt, where, activeGen, err);
        return { parked: false, threw: true, error: err };
      }
      if (!c.blobStore || resBlob.byteLength <= c.spilloverThresholdBytes) {
        return { parked: false, value: await rt.load(executionId, resBlob) };
      }
    }

    // The SQL already committed. Upload errors must retry the turn, never become a domain rollback.
    const spilled = await rt.spill(executionId, resBlob, fiberId === "root");
    if (!genLive(c, executionId, activeGen)) {
      return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.${kind}("${String(payload.label)}") finished after its generation ended`) };
    }
    c.storage.transactionSync(() => finishMutationSpill(c, where, spilled));
    return { parked: false, value: decForCell(c, resBlob) };
  }

  if (kind === "continueAsNew") {
    if (fiberId !== "root") {
      const err = coded("PREMIER_E_CONTINUE_AS_NEW_IN_BRANCH", "ctx.continueAsNew cannot be called inside ctx.all/allSettled/race/any/map/retry");
      return { parked: false, threw: true, error: err };
    }
    const res = await rt.continueAsNew(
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
      c.storage.transactionSync(() => {
        const row = c.storage.get(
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
          c.storage.run(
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
          const committed = committedAiNanos(c, executionId);
          if (committed + worstCaseNanos > c.maxBudgetNanos) {
            throw Object.assign(new Error(`AI budget cap exceeded: ${committed + worstCaseNanos} > ${c.maxBudgetNanos} usd_nanos`), {
              code: "PREMIER_E_AI_BUDGET_EXCEEDED",
            });
          }
          if (c.maxGenBudgetNanos !== undefined) {
            let genCommitted = 0n;
            const genRows = c.storage.all(
              `SELECT status, reserved_nanos, settled_nanos FROM _premier_ai_ledger WHERE execution_id = ? AND generation = ?`,
              [executionId, activeGen],
            );
            for (let gi = 0; gi < genRows.length; gi++) {
              const r = genRows[gi];
              if (r.status === "REFUNDED") continue;
              genCommitted += r.status === "SETTLED" ? BigInt(String(r.settled_nanos)) : BigInt(String(r.reserved_nanos));
            }
            if (genCommitted + worstCaseNanos > c.maxGenBudgetNanos) {
              throw Object.assign(
                new Error(`AI per-generation budget cap exceeded: ${genCommitted + worstCaseNanos} > ${c.maxGenBudgetNanos} usd_nanos`),
                { code: "PREMIER_E_AI_BUDGET_EXCEEDED" },
              );
            }
          }
          c.storage.run(
            `INSERT INTO _premier_ai_ledger (entry_id, execution_id, label, status, reserved_nanos, settled_nanos, created_at_ms, generation) VALUES (?, ?, ?, 'RESERVED', ?, '0', ?, ?)`,
            [entryId, executionId, label, rtIdxBigIntToString(worstCaseNanos), c.clock.now(), activeGen],
          );
        }
        c.storage.run(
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
        ? { parked: false, value: await rt.load(executionId, done.result_cde as ArrayLike<number>) }
        : { parked: false, threw: true, error: thrown(decodeSafe(done.error_cde as ArrayLike<number>) as RecordedError) };
    }

    if (c.storage.flush) await rt.flushWrites();
    const activeSecrets = new Set<string>();
    const secretResolver = makeSecretResolver(c, rt, executionId, activeSecrets);
    const ac = linkedAbort(branchAbortSignal);
    const traceparent = rt.turnState().turnMeta.get(executionId)?.traceparent;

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
      c.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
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
        if (Object.hasOwn(c.mockAi, label)) {
          dispatched = true;
          const mock = c.mockAi[label];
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
      if (rt.capabilityInterceptor instanceof ReplayInterceptor) {
        const resWithOrigin = await rt.capabilityInterceptor.interceptWithOrigin(
          { step: curStepNum, capability: "llm", target: label, args: capArgs },
          invokeModel,
        );
        interceptedFromPrefix = resWithOrigin.fromPrefix;
        if (!resWithOrigin.ok) throw resWithOrigin.error;
        out = resWithOrigin.value;
      } else if (rt.capabilityInterceptor) {
        out = await rt.capabilityInterceptor.intercept(
          { step: curStepNum, capability: "llm", target: label, args: capArgs },
          invokeModel,
        );
      } else if (rt.replayRecorder) {
        const record = recordCapCallIn(rt.turnState(), rt.replayRecorder, executionId, curStepNum, "llm", label, capArgs, activeSecrets);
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
      outBlob = encForCell(c, out);
      if (holdsSecret(outBlob, activeSecrets)) throw secretExposed(`durableGenerate("${label}")`);
    } catch (err) {
      if (isFatalRt(rt, err)) {
        activeSecrets.clear();
        if (isReplayFatal(err)) {
          c.storage.run(`UPDATE _premier_ai_ledger SET status = 'REFUNDED', settled_nanos = '0' WHERE entry_id = ?`, [entryId]);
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
      rt.capabilityInterceptor instanceof ReplayInterceptor
        ? rt.capabilityInterceptor.takePrefixLlmMeta(curStepNum, label)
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
    if (fiberId !== "root" && !genLive(c, executionId, activeGen)) {
      return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `durableGenerate("${label}") finished after its generation ended; nothing was recorded`) };
    }
    const storedOut = failure ? null : await rt.spill(executionId, outBlob!);
    if (fiberId !== "root" && !genLive(c, executionId, activeGen)) {
      return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `durableGenerate("${label}") finished after its generation ended; nothing was recorded`) };
    }
    c.storage.transactionSync(() => {
      const settled = c.storage.get(
        `UPDATE _premier_ai_ledger SET status = ?, settled_nanos = ? WHERE entry_id = ? AND status = 'RESERVED' RETURNING entry_id`,
        [ledgerStatus, rtIdxBigIntToString(settledNanos), entryId],
      );
      // A replay prefix did not dispatch a provider request. Unpriced calls reserve budget only.
      if (settled && ledgerStatus === "SETTLED" && dispatched && !interceptedFromPrefix) {
        rt.metering?.recordAiSettlementInTx(settledNanos);
      }
      c.storage.run(
        `UPDATE _premier_steps SET status = ?, result_cde = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
        [failure ? "FAILED" : "COMPLETED", storedOut, failure ? encodeSafe(failure) : null, where[0], where[1], where[2]],
      );
    });
    if (rt.replayRecorder || rt.capabilityInterceptor instanceof ReplayInterceptor) {
      const optsMeta = payload.opts as { model?: string } | undefined;
      const commitStepNum = Number(
        c.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
      );
      recordReplayMetaIn(rt.turnState(), rt.replayRecorder, rt.capabilityInterceptor, executionId, {
        type: "llm_meta",
        step: commitStepNum,
        label,
        model: String(optsMeta?.model ?? "unknown"),
        costNanos: rtIdxBigIntToString(settledNanos),
        status: ledgerStatus,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
      });
      recordReplayMetaIn(rt.turnState(), rt.replayRecorder, rt.capabilityInterceptor, executionId, {
        type: "step_commit",
        step: commitStepNum,
        label,
        status: failure ? "FAILED" : "COMPLETED",
        generation: activeGen,
      });
    }
    c.maybeCrash(`after-generate:${label}`);
    return failure ? { parked: false, threw: true, error: thrown(failure) } : { parked: false, value: decForCell(c, outBlob!) };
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
      if (comp && (rt.turnState().continueAsNewUnwind.has(executionId) || frame.$comp?.t === 5)) {
        throw new IllegalStateError(`IllegalStateError: cannot register compensation on ctx.step("${label}") during continueAsNew (t: 5) unwind`);
      }
      // Encoded before the body runs: captures that cannot be stored fail the step while nothing has happened yet.
      if (comp?.captures !== undefined) capturesBlob = encForCellSecrets(c, rt.driver(), executionId, comp.captures, `ctx.step("${label}") compensation`);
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
      const beforeBytes = prepared?.unchanged ? prepared.row.slots_cde as Uint8Array : encForCell(c, frame.s);
      return { beforeBytes, snap: decForCell(c, beforeBytes) as Record<string, unknown> };
    };
    let captured: ReturnType<typeof snapshot> | undefined;
    let claimedKey = prepared?.providerKey;
    if (prepared && prepared.key !== stepKey) throw new Error("Dispatch descriptor does not match the compiled step");
    const claim = fiberId === "root" && !comp && payload.idempotent !== true && !rt.hasStepHooks();
    if (charge && !claim) c.storage.run(CHARGE_STEP, charge);
    if (claim && !prepared) {
      const shadow = rt.turnState().stepShadows.has(frame);
      try { if (!shadow) captured = snapshot(); }
      catch (error) {
        // An already committed receipt doesn't need a new parity snapshot.
        if (charge) c.storage.run(CHARGE_STEP, charge);
        if (isFatalTurnAbort(error)) throw error;
        if (!c.storage.get("SELECT 1 FROM _premier_steps WHERE execution_id=? AND fiber_id=? AND step_key=?", where)) throw error;
      }
      if (shadow || captured) {
        const key = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : providerKey(c, rt, "idem", executionId, fiberId, stepKey);
        const insert = () => changed(c.storage, CLAIM_STEP,
            [executionId, fiberId, stepKey, key, activeGen]);
        const inserted = charge ? c.storage.transactionSync(() => {
          c.storage.run(CHARGE_STEP, charge);
          return insert();
        }) : insert();
        if (inserted) claimedKey = key;
      }
    }
    const existing = claimedKey !== undefined ? undefined : c.storage.get(
      `SELECT status, attempts, runs, result_cde, error_cde, idempotency_key FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
      where,
    );
    if (claim && claimedKey === undefined && !existing) throw new Error("Step intent was not persisted");
    // A provider may have accepted the first attempt even if its receipt never arrived.
    // Preserve that attempt's persisted key across retries, cold starts and config changes.
    const idempotencyKey = claimedKey ?? (existing
      ? String(existing.idempotency_key)
      : typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : providerKey(c, rt, "idem", executionId, fiberId, stepKey));
    if (existing?.status === "COMPLETED") {
      if (comp && branchComps) rtIdxPush(branchComps, stepKey); // its row was committed with the result
      return { parked: false, value: await rt.load(executionId, existing.result_cde as ArrayLike<number>) };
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
    if (branchAbortSignal?.aborted && !rt.isLost() && (!owed || (optedIn && isCancellingExecution(c.storage, executionId)))) {
      return { parked: false, threw: true, error: branchAbortSignal.reason };
    }
    if (fiberId !== "root" && backoffMs > 0) {
      // ADR-0014: durable step retry backoff inside a child branch via child fiber row.
      const childRetry = c.storage.get(
        `SELECT status, wake_at_ms FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
        [executionId, fiberId],
      );
      if (childRetry?.status === "CANCELLED" && !owed) return { parked: false, threw: true, error: new Error("Cancelled") };
      if (childRetry?.status === "WAITING" && childRetry.wake_at_ms != null) {
        const wake = Number(childRetry.wake_at_ms);
        if (c.clock.now() < wake) return { parked: true, wakeAtMs: wake };
        c.storage.transactionSync(() => {
          c.storage.run(
            `UPDATE _premier_fibers SET status = 'READY', wake_at_ms = NULL WHERE execution_id = ? AND fiber_id = ? AND status = 'WAITING'`,
            [executionId, fiberId],
          );
        });
      }
    }
    // Stored before any row that registers the compensation names it; pin until this step's commit/exit so a turn-end `#collect` cannot delete a detached race loser's capture blob.
    let capPinKey: string | null = null;
    let dispatchKey: string | undefined;
    if (capturesBlob && c.blobStore && capturesBlob.byteLength > c.spilloverThresholdBytes) {
      if (fiberId !== "root" && !genLive(c, executionId, activeGen)) {
        return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") ran after its generation ended; nothing was recorded`) };
      }
      capturesBlob = await rt.spill(executionId, capturesBlob);
      capPinKey = extractSpilloverKey(capturesBlob);
      if (capPinKey) pinBlobIn(rt.turnState(), capPinKey);
    }
    try {
    if (fiberId !== "root") {
      rt.turnState().inFlight.add(stepKey);
      if (comp) rt.bumpUndoable(1);
    }
    const registerUndo = (args: Uint8Array, noResult: boolean, late?: boolean) => registerCompensation(c, rt, 
      executionId, fiberId, stepKey, `compensate:${label}`, comp!.handler, capturesBlob, args, noResult, activeGen, late);
    // Poison pill: a body that keeps taking the process down (out of memory, say) is failed instead of re-run forever.
    if (cutOffRuns >= MAX_INTERRUPTED_RUNS) {
      const recorded: RecordedError = {
        name: "StepPoisonedError",
        code: "PREMIER_E_STEP_POISONED",
        message: `PREMIER_E_STEP_POISONED: step "${label}" never finished in ${cutOffRuns} runs`,
      };
      c.storage.transactionSync(() => {
        c.storage.run(`UPDATE _premier_steps SET status = 'FAILED', error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [encodeSafe(recorded), where[0], where[1], where[2]]);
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
    let ambiguous = !!comp && optedIn && !!existing && !!c.storage.get(
      `SELECT 1 AS present FROM _premier_compensations WHERE ${intent}`, where,
    );
    const clearRejectedIntent = () => {
      if (compensateOnAmbiguous && !ambiguous) {
        c.storage.run(`DELETE FROM _premier_compensations WHERE ${intent}`, where);
      }
    };
    // Runs in the transaction that stores what the step did: a step that happened is never without its undo.
    const storeUndo = (args: Uint8Array, noResult: boolean, late: boolean) => {
      if (!compensateOnAmbiguous) return registerUndo(args, noResult, late);
      c.storage.run(
        `UPDATE _premier_compensations SET args_cde = ?, no_result = ?${late ? ", status = 'LOSER'" : ""} WHERE ${intent}`,
        [args, noResult ? 1 : 0, ...where],
      );
    };
    // `late`: no turn will run the undo, because the race chose another branch or the run or its generation is over.
    const standing = () => {
      const status = fiberId === "root" ? "RUNNING" : genStatus(c, executionId, activeGen);
      const over = !status || status === "FAILED" || status === "CANCELLED";
      return { live: !!status, late: !!comp && (over || !!losingRace(c, executionId, fiberId)) };
    };
    let stepRowCreated = Boolean(existing);
    if (!fastOnePhase && claimedKey === undefined && !existing) {
      // Record RUNNING without advancing rng_seq/pc: a crash before the step commits re-enters the same PC with the same ctx.uuid() values.
      c.storage.transactionSync(() => {
        c.storage.run(
          `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, generation) VALUES (?, ?, ?, ?, 'RUNNING', 0, ?)`,
          [where[0], where[1], where[2], idempotencyKey, activeGen],
        );
      });
      stepRowCreated = true;
    }

    c.maybeCrash(`before-step:${label}`);

    const activeSecrets = new Set<string>();
    const secretResolver = makeSecretResolver(c, rt, executionId, activeSecrets);
    const traceparent = rt.turnState().turnMeta.get(executionId)?.traceparent;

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
      let shadowEntry = rt.turnState().stepShadows.get(frame);
      let pendingSnap: { beforeBytes: Uint8Array; snap: Record<string, unknown> } | undefined;
      if (!shadowEntry) pendingSnap = captured ?? snapshot();
      captured = undefined;
      if (claimedKey !== undefined && !stepRowCreated) {
        stepRowCreated = true;
      } else if (stepRowCreated) {
        c.storage.transactionSync(() => {
          c.storage.run(`UPDATE _premier_steps SET runs = runs + 1 WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, where);
          if (compensateOnAmbiguous && !ambiguous) registerUndo(encodeSafe(undefined), true);
        });
        if (compensateOnAmbiguous && fiberId !== "root" && !dispatchKey) {
          dispatchKey = `${executionId}\0${stepKey}`;
          rt.turnState().dispatchingCompensable.set(dispatchKey, c.clock.now() + 30_000);
        }
      }
      const ac = owed ? linkedAbort(rt.turnState().turnAborts.get(executionId)?.signal, branchAbortSignal) : linkedAbort(branchAbortSignal);
      const t0 = performance.now();
      rt.emit("step_start", executionId, { label, attempt, fiberId });
      if (!shadowEntry) {
        shadowEntry = { orig: frame.s, snap: pendingSnap!.snap, beforeBytes: pendingSnap!.beforeBytes, depth: 0, detached: false };
        rt.turnState().stepShadows.set(frame, shadowEntry);
        frame.s = shadowEntry.snap;
      }
      shadowEntry.depth++;
      let skipped = false;
      try {
        if (c.storage.flush) {
          await rt.flushWrites();
          if (branchAbortSignal?.aborted && !owed) {
            skipped = true;
            attempt--;
            throw branchAbortSignal.reason;
          }
        }
        const runStepBody = () =>
          stepBarrierALS.run({ inAtomicStep: true, stepLabel: label, activeSecrets }, () => {
            const failure = c.stepFailureHook?.(label, executionId);
            if (failure) throw failure;
            return (payload.run as (s: unknown) => unknown)({ idempotencyKey, attempt, signal: ac.signal, secret: secretResolver, ...(traceparent ? { traceparent } : {}) });
          });
        if (rt.capabilityInterceptor || rt.replayRecorder) {
          const curStepNum = Number(
            c.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
          );
          const stepCapArgs = { label, attempt };
          if (rt.capabilityInterceptor) {
            res = await rt.capabilityInterceptor.intercept(
              { step: curStepNum, capability: "step", target: label, args: stepCapArgs },
              runStepBody,
            );
          } else {
            const record = recordCapCallIn(rt.turnState(), rt.replayRecorder, executionId, curStepNum, "step", label, stepCapArgs, activeSecrets);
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
        if (isFatalRt(rt, err)) {
          activeSecrets.clear();
          throw err;
        }
        if (comp && !skipped && (optedIn ? isAmbiguousStepError(err, ac.signal.aborted) : owed && ac.signal.aborted)) ambiguous = true;
        // If the failed attempt mutated `orig` (through an early closure capture) before throwing,
        // fail immediately with E221/E301 instead of retrying on corrupted outer state.
        // Skip when `shadowEntry.detached` (a slow race/any loser whose root already moved on).
        try {
          verifyStepState(c, label, activeSecrets, shadowEntry, false);
        } catch (violation) {
          failure = violation;
          rt.emit("step_end", executionId, { label, fiberId, attempt, durationMs: performance.now() - t0, status: "error", ...errInfo(recordableError(failure, makeScrubber(activeSecrets))) });
          break;
        }
        failure = err;
        owed = false;
        // Scrubbed: an observer's logs must not get a secret the step resolved.
        const ev = { label, fiberId, attempt, durationMs: performance.now() - t0, status: "error", ...errInfo(recordableError(err, makeScrubber(activeSecrets))) };
        if (attempt >= maxAttempts || branchAbortSignal?.aborted) {
          rt.emit("step_end", executionId, ev);
          break;
        }
        rt.emit("step_retry", executionId, ev);
        const wakeAt = backoffMs > 0 ? c.clock.now() + backoffMs : null;
        c.storage.transactionSync(() => {
          clearRejectedIntent();
          if (!stepRowCreated) {
            c.storage.run(
              `INSERT OR IGNORE INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, runs, generation) VALUES (?, ?, ?, ?, 'RUNNING', ?, ?, ?)`,
              [where[0], where[1], where[2], idempotencyKey, attempt, attempt, activeGen],
            );
            stepRowCreated = true;
          } else {
            c.storage.run(`UPDATE _premier_steps SET attempts = ?, runs = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [attempt, attempt, where[0], where[1], where[2]]);
          }
          // The frame stays at this step's PC, so waking re-enters the step with the stored attempt count.
          if (wakeAt !== null) {
            if (fiberId === "root") {
              c.storage.run(
                `UPDATE _premier_fibers SET status = 'WAITING', wait_kind = 'Retry', wait_label = ?, wake_at_ms = ? WHERE execution_id = ? AND fiber_id = 'root'`,
                [label, wakeAt, executionId],
              );
            } else {
              const emptyBlob = encodeSafe(null);
              c.storage.run(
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
          rt.turnState().stepShadows.delete(frame);
        }
      }
      ac.unlink();
      ran = true;
      c.maybeCrash(`after-run:${label}`);
      // The body ran, so nothing from here on may run it again: a result that cannot be kept fails the step for good.
      try {
        verifyStepState(c, label, activeSecrets, shadowEntry, true);
        if (res instanceof Secret) throw new Error("PREMIER_E301: ctx.step cannot return a raw Secret<T>");
        // A sibling may have aborted the group meanwhile; this step still happened, so it is stored like any other.
        const blob = encForCell(c, res);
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
          storedRes = batch || (fiberId !== "root" && !genLive(c, executionId, activeGen))
            ? encodedRes : await rt.spill(executionId, encodedRes);
        } catch (err) {
          // A deterministic budget rejection after the effect ran owes the same undo as an unencodable result.
          // Transient storage failures still use the normal turn retry, unless no turn will come back for the step.
          if (codeOf(err) !== "PREMIER_E_CIRCUIT_BREAKER_SPILL" && !standing().late) throw err;
          failure = err;
          encodedRes = undefined;
        }
      }
      rt.emit("step_end", executionId, { label, fiberId, attempt, durationMs: performance.now() - t0, status: encodedRes ? "ok" : "error", ...(encodedRes ? {} : errInfo(recordableError(failure, makeScrubber(activeSecrets)))) });
      break;
    }

    const { live, late } = standing();
    // A branch that outlived its run (a race loser after continueAsNew or a prune) writes nothing into a newer
    // generation but the undo it owes, which a pruned run has no place for.
    if (!live) {
      activeSecrets.clear();
      if (comp && (ran || ambiguous) && c.storage.get("SELECT 1 FROM _premier_executions WHERE execution_id = ?", [executionId])) {
        c.storage.transactionSync(() => storeUndo(encodedRes ?? encodeSafe(undefined), !encodedRes, true));
        settleLateLoser(c, rt, executionId, wf, fiberId);
      }
      return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `ctx.step("${label}") finished after its generation ended; nothing was recorded`) };
    }
    if (!encodedRes) {
      const recorded = recordableError(failure, makeScrubber(activeSecrets));
      activeSecrets.clear();
      const needsComp = Boolean(comp && (ran || ambiguous));
      c.storage.transactionSync(() => {
        if (!stepRowCreated) {
          c.storage.run(
            `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, runs, error_cde, generation) VALUES (?, ?, ?, ?, 'FAILED', ?, ?, ?, ?)`,
            [where[0], where[1], where[2], idempotencyKey, attempt, attempt, encodeSafe(recorded), activeGen],
          );
        } else {
          c.storage.run(
            `UPDATE _premier_steps SET status = 'FAILED', attempts = ?, error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
            [attempt, encodeSafe(recorded), where[0], where[1], where[2]],
          );
        }
        // The body ran (or opt-in compensateOnAmbiguousTimeout), so its undo is owed with no result to hand it.
        if (needsComp) storeUndo(encodeSafe(undefined), true, late);
        else clearRejectedIntent();
        if (fiberId !== "root") c.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`, [executionId, fiberId]);
      });
      if (needsComp && branchComps) rtIdxPush(branchComps, stepKey);
      if (ran && recorded.code === "PREMIER_E_CIRCUIT_BREAKER_SPILL") {
        rt.emit("dead_letter", executionId, { reason: "circuit_breaker_spill", code: recorded.code, error: recorded });
      }
      if (rt.replayRecorder || rt.capabilityInterceptor instanceof ReplayInterceptor) {
        const commitStepNum = Number(
          c.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
        );
        recordReplayMetaIn(rt.turnState(), rt.replayRecorder, rt.capabilityInterceptor, executionId, { type: "step_commit", step: commitStepNum, label, status: "FAILED", generation: activeGen });
      }
      c.maybeCrash(`after-step:${label}`);
      if (needsComp && late) settleLateLoser(c, rt, executionId, wf, fiberId);
      return { parked: false, threw: true, error: thrown(recorded) };
    }

    const receipt = () => {
      if (!stepRowCreated) {
        c.storage.run(
          `INSERT INTO _premier_steps (execution_id, fiber_id, step_key, idempotency_key, status, attempts, runs, result_cde, generation) VALUES (?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?)`,
          [where[0], where[1], where[2], idempotencyKey, attempt, attempt, storedRes, activeGen],
        );
      } else {
        c.storage.run(
          `UPDATE _premier_steps SET status = 'COMPLETED', attempts = ?, result_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
          [attempt, storedRes, where[0], where[1], where[2]],
        );
      }
      if (comp) storeUndo(storedRes!, false, late);
      if (fiberId !== "root") c.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`, [executionId, fiberId]);
    };
    if (batch && !comp && !rt.hasStepHooks() && !rt.turnState().stepShadows.has(frame)) {
      activeSecrets.clear();
      return { parked: false, inlineStep: { receipt, encoded: encodedRes } };
    }
    c.storage.transactionSync(receipt);
    if (rt.replayRecorder || rt.capabilityInterceptor instanceof ReplayInterceptor) {
      const commitStepNum = Number(
        c.storage.get(`SELECT total_steps FROM _premier_executions WHERE execution_id = ?`, [executionId])?.total_steps ?? frame.$pc,
      );
      recordReplayMetaIn(rt.turnState(), rt.replayRecorder, rt.capabilityInterceptor, executionId, { type: "step_commit", step: commitStepNum, label, status: "COMPLETED", generation: activeGen });
    }
    if (comp && branchComps) rtIdxPush(branchComps, stepKey);
    activeSecrets.clear();
    c.maybeCrash(`after-step:${label}`);
    if (late) settleLateLoser(c, rt, executionId, wf, fiberId);
    return { parked: false, value: decForCell(c, encodedRes!) };
    } finally {
      // Nothing may be awaited between queueing a late undo and this: see `undoable`.
      if (fiberId !== "root") {
        rt.turnState().inFlight.delete(stepKey);
        if (comp) rt.bumpUndoable(-1);
      }
      if (dispatchKey) rt.turnState().dispatchingCompensable.delete(dispatchKey);
      if (capPinKey) unpinBlobIn(rt.turnState(), capPinKey);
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
    const memo = groupMemo(c, rt, executionId, joinPrefix, branchComps);
    if (memo && !memo.open) return memo.threw ? memo : { parked: false, value: await rt.load(executionId, memo.value as ArrayLike<number>) };
    const ac = linkedAbort(branchAbortSignal);
    let failure: OpResult | undefined = memo;
    let failed: Promise<void> | void = undefined;
    if (failure) ac.abort(failure.error);
    const perBranchComps: string[][] = [];
    for (let bi = 0; bi < ops.length; bi++) rtIdxPush(perBranchComps, []);
    const join = openJoin(executionId, frame, ac.signal, ops.length);
    let settled: OpResult[];
    try {
      settled = await Promise.all(
        ops.map((childOp, idx) =>
          branch(c, rt, join, perBranchComps[idx], () => handleSuspendOp(c, rt, 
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
              failed = failGroup(c, rt, executionId, joinPrefix, kind, res.error, ac);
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
    orderBranchCompensations(c, executionId, perBranchComps, branchComps);

    const cleanup = await finishSiblings(joinPrefix, !!failure);
    if (cleanup) return cleanup;
    if (failure) return endFailedGroup(c, rt, executionId, joinPrefix, kind, failure, fiberId === "root");
    if (settled.some((r) => r.parked)) {
      const minWake = minWakeAt(settled);
      return fiberId === "root" ? parkRootJoin(c, rt, executionId, kind, minWake, activeGen) : { parked: true, wakeAtMs: minWake };
    }
    const outVal = isSettled
      ? settled.map((r) =>
          r.threw
            ? ({ status: "rejected", reason: safeSettledReason(c, rt, executionId, r.error) } as const)
            : ({ status: "fulfilled", value: r.value } as const),
        )
      : settled.map((r) => r.value);
    if (fiberId !== "root") {
      memoGroup(c, executionId, joinPrefix, kind, await rt.store(executionId, outVal, `ctx.${kind}`));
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
      await runCompensations(c, rt, executionId, wf, `status = 'LOSER' AND fiber_id LIKE ?`, [`${racePrefix}.%`], new Set(), raceWhere);
      if (winnerErr !== undefined) return { parked: false, threw: true, error: winnerErr };
      const failed = c.storage.get(`SELECT error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, raceWhere)?.error_cde;
      if (failed) return { parked: false, threw: true, error: thrown(decodeSafe(failed as ArrayLike<number>) as RecordedError) };
      return { parked: false, value };
    };
    // The decision is one row, stored before a loser is aborted or journaled: whatever a crash cuts off after it, the
    // replay honours it and carries on from there. 0.1.8 wrote the same row later, with the losers already settled.
    const decided = c.storage.get(
      `SELECT status, idempotency_key, result_cde, error_cde FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`,
      raceWhere,
    );
    const decide = (outcome: string, error?: RecordedError, result?: Uint8Array) => c.storage.run(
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
        if (genLive(c, executionId, activeGen)) decide(`win:${idx}`, res.threw ? recordableError(res.error, (s) => rt.scrub(s)) : undefined, blob);
        return c.storage.flush ? rt.flushWrites().then(lose) : lose();
      };
      try {
        const blob = res.threw ? undefined : encForCellSecrets(c, rt.driver(), executionId, res.value, `ctx.${kind}`);
        // With nothing to wait for, the losers hear of it before any of them runs on.
        (blob && (c.blobStore || c.compressCheckpoints) ? rt.spill(executionId, blob).then(store) : store(blob))?.catch(failed);
      } catch (err) {
        failed(err);
      }
    };

    // A decided race enters its branches again only if a crash cut a step off in one.
    const branches = decided && (winnerIdx < 0 || !findCutOffFibers(c, rt, executionId, racePrefix).length) ? [] : ops;
    if (decided) lose();
    remaining = branches.length;
    const join = openJoin(executionId, frame, ac.signal, branches.length);
    const branchPromises = branches.map((childOp, idx) =>
      branch(c, rt, 
        join,
        perBranchComps[idx],
        () => handleSuspendOp(c, rt, 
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
            settleLateLoser(c, rt, executionId, wf, `${racePrefix}.${idx}`);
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
        const minWake = minWakeAt(settled);
        return fiberId === "root" ? parkRootJoin(c, rt, executionId, kind, minWake, activeGen) : { parked: true, wakeAtMs: minWake };
      }
      const cleanup = await finishSiblings(racePrefix, false);
      if (cleanup) return cleanup;
      orderBranchCompensations(c, executionId, perBranchComps, branchComps);
      if (isAny) {
        const aggErr = new AggregateError(
          settled.map((r) => r?.error ?? new Error("Branch failed")),
          "All promises were rejected",
        );
        if (fiberId === "root") {
          return { parked: false, threw: true, error: aggErr, releaseChildEventsOnUnwind: true };
        }
        // P2-b + P2-c: memoize terminal AggregateError for non-root ctx.any AND release any events taken by failed branches.
        c.storage.transactionSync(() => {
          const [over, params] = overFibers(executionId, wf, racePrefix);
          releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, executionId, `${over} AND wait_kind IS NOT 'Call'`, params);
          decide("all-failed", recordableError(aggErr, (s) => rt.scrub(s)));
        });
        return { parked: false, threw: true, error: aggErr };
      }
      return settled[0] ?? { parked: false, threw: true, error: new Error("Empty ctx.race") };
    }

    // Cancel durable child fibers of losing branches immediately, then wait briefly for fast-settling async losers.
    cancelChildFibers(c, executionId, wf, racePrefix);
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

    if (!genLive(c, executionId, activeGen)) {
      return { parked: false, threw: true, error: coded("PREMIER_E_STALE_GENERATION", `${kind} "${raceKey}" finished after generation ${activeGen} ended`) };
    }

    const winBranchFiber = `${racePrefix}.${winnerIdx}`;
    const winFailed = decided ? decided.status === "FAILED" : settled[winnerIdx]!.threw;
    // Does nothing where an earlier pass already did it.
    if (winnerIdx >= 0) c.storage.transactionSync(() => {
      // P1-A: atomically un-consume ALL events consumed by ANY losing branch (same-turn, earlier-turn, or nested) and delete losing rows.
      const [over, params] = overFibers(executionId, wf, racePrefix);
      releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, 
        executionId,
        `${over} AND fiber_id NOT IN (?, ?) AND fiber_id NOT LIKE ? AND wait_kind IS NOT 'Call'`,
        [...params, racePrefix, winBranchFiber, `${winBranchFiber}.%`],
      );
      // Atomically mark ALL losing-branch compensations as LOSER (including any committed on earlier turns before a Join wake).
      c.storage.run(
        `UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND fiber_id LIKE ? AND fiber_id != ? AND fiber_id NOT LIKE ? AND status = 'PENDING'`,
        [executionId, `${racePrefix}.%`, winBranchFiber, `${winBranchFiber}.%`],
      );
      // A successful nested winner may still lose an outer race. Keep its consumed event rows until then.
      const keep = winFailed || fiberId === "root" ? "" : " AND NOT (wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0)";
      c.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND ${over} AND wait_kind IS NOT 'Call'${keep}`, [executionId, ...params]);
    });
    // Restore the winner's compensation keys (critical when ctx.race/any is nested inside ctx.all) and mark any
    // late-settling loser compensations as LOSER.
    const pendingRaceComps = c.storage.all(
      `SELECT fiber_id, comp_key FROM _premier_compensations WHERE execution_id = ? AND fiber_id LIKE ? AND status = 'PENDING' AND comp_key IS NOT NULL ORDER BY comp_seq ASC`,
      [executionId, `${racePrefix}.%`],
    );
    for (let pi = 0; pi < pendingRaceComps.length; pi++) {
      const { fiber_id: fid, comp_key: key } = pendingRaceComps[pi];
      if (!losingRace(c, executionId, String(fid), fiberId.length)) {
        if (branchComps) rtIdxPush(branchComps, String(key));
      } else {
        c.storage.run(
          `UPDATE _premier_compensations SET status = 'LOSER' WHERE execution_id = ? AND comp_key = ? AND fiber_id = ? AND status = 'PENDING'`,
          [executionId, key, fid],
        );
      }
    }
    if (!decided) return settleLosers(settled[winnerIdx]!.value, winFailed ? settled[winnerIdx]!.error : undefined);
    return winFailed ? settleLosers(undefined, thrown(decodeSafe(decided.error_cde as ArrayLike<number>) as RecordedError))
      : settleLosers(await rt.load(executionId, decided.result_cde as ArrayLike<number>));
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
    const memo = groupMemo(c, rt, executionId, mapPrefix, branchComps);
    if (memo && !memo.open) return memo.threw ? memo : { parked: false, value: await rt.load(executionId, memo.value as ArrayLike<number>) };
    const results: unknown[] = new Array(items.length);
    const perItemComps: string[][] = [];
    for (let ii = 0; ii < items.length; ii++) rtIdxPush(perItemComps, []);
    const parkedResults: OpResult[] = [];
    const ac = linkedAbort(branchAbortSignal);
    const slots = Math.min(concurrency, items.length);
    const join = openJoin(executionId, frame, ac.signal, slots);
    let cursor = 0;
    let failure: OpResult | undefined = memo;
    if (failure) ac.abort(failure.error);
    const fail = (error: unknown) => {
      if (failure) return;
      failure = { parked: false, threw: true, error };
      return failGroup(c, rt, executionId, mapPrefix, kind, error, ac);
    };
    // Once the map is over, only the items that a crash cut off are entered again.
    let cutOff: number[] | undefined;
    const owed = () => cutOff ??= findCutOffFibers(c, rt, executionId, mapPrefix).map((f) => parseInt(f.slice(mapPrefix.length + 1), 10));

    const worker = async (): Promise<void> => {
      while (true) {
        if (ac.signal.aborted && !owed().some((i) => i >= cursor)) return;
        const idx = cursor++;
        if (idx >= items.length) return;
        const mapOps: DurableOp[] = [];
        const prevTracker = rt.getOpTracker();
        rt.setOpTracker(mapOps);
        let childOp: DurableOp;
        try {
          childOp = rt.runInTurnToken(executionId, () => fn(items[idx], idx));
        } catch (error) {
          rt.setOpTracker(prevTracker);
          if ((error as { code?: string } | null)?.code === "INJECTED_CRASH") throw error;
          await flushDeferredRollbacks(c, rt, executionId);
          if (onError === "collect") {
            results[idx] = { status: "rejected", reason: safeSettledReason(c, rt, executionId, error) };
            continue;
          }
          await fail(error);
          continue;
        } finally {
          rt.setOpTracker(prevTracker);
        }
        await flushDeferredRollbacks(c, rt, executionId);
        if (ac.signal.aborted && !owed().includes(idx)) continue;
        const badOp =
          !(childOp instanceof DurableOp)
            ? coded("PREMIER_E_OP_NOT_AWAITED", `ctx.map callback at index ${idx} must return a durable operation`)
            : findDroppedOp(mapOps, childOp);
        if (badOp) {
          if (onError === "collect") {
            results[idx] = { status: "rejected", reason: safeSettledReason(c, rt, executionId, badOp) };
            continue;
          }
          await fail(badOp);
          continue;
        }
        const run = () => handleSuspendOp(c, rt, 
          executionId,
          wf,
          frame,
          childOp,
          activeGen,
          `${mapPrefix}.${idx}`,
          ac.signal,
          perItemComps[idx],
        );
        const deliveries = rt.deliveries();
        const rng = frame.$rng;
        let res = await run();
        if (res.parked) res = await resumeInTurn(c, rt, join, res, deliveries, rng, perItemComps[idx], run);
        if (res.parked) {
          // Sliding window: a parked item occupies this concurrency slot until its timer/event wakes.
          parkedResults.push(res);
          return;
        }
        if (res.threw) {
          if (onError === "collect") {
            results[idx] = { status: "rejected", reason: safeSettledReason(c, rt, executionId, res.error) };
            continue;
          }
          await fail(res.error);
          continue;
        }
        results[idx] = onError === "collect" ? { status: "fulfilled", value: res.value } : res.value;
      }
    };

    const workers = Array.from({ length: slots }, () => worker().then(
      () => leaveJoin(join),
      (err) => {
        leaveJoin(join, true);
        throw err;
      },
    ));
    await Promise.all(workers).finally(() => ac.unlink());
    orderBranchCompensations(c, executionId, perItemComps, branchComps);

    const cleanup = await finishSiblings(mapPrefix, !!failure);
    if (cleanup) return cleanup;
    if (failure) return endFailedGroup(c, rt, executionId, mapPrefix, kind, failure, fiberId === "root");
    if (parkedResults.length > 0) {
      const minWake = minWakeAt(parkedResults);
      return fiberId === "root" ? parkRootJoin(c, rt, executionId, "map", minWake, activeGen) : { parked: true, wakeAtMs: minWake };
    }
    if (fiberId !== "root") {
      memoGroup(c, executionId, mapPrefix, kind, await rt.store(executionId, results, "ctx.map"));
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
    const existing = c.storage.get(
      `SELECT status, loop_iter, wake_at_ms, slots_cde, unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = ?`,
      [executionId, retryPrefix],
    );
    if (existing?.status === "COMPLETED" || existing?.status === "FAILED") {
      restoreBranchKeys(c, executionId, retryPrefix, branchComps);
      if (existing.status === "FAILED") {
        return { parked: false, threw: true, error: thrown(decodeSafe(existing.unwind_cde as ArrayLike<number>) as RecordedError) };
      }
      return { parked: false, value: await rt.load(executionId, existing.slots_cde as ArrayLike<number>) };
    }
    // Entered in a group that is over: the attempt to finish is the one that was cut off, whatever became of this row.
    // An earlier attempt can have left a call behind that has no undo, so it is the last one.
    const owed = !branchAbortSignal?.aborted ? 0
      : Math.max(0, ...findCutOffFibers(c, rt, executionId, retryPrefix).map((f) => parseInt(f.slice(retryPrefix.length + 2), 10)));
    if (!owed && existing?.status === "CANCELLED") return { parked: false, threw: true, error: new Error("Cancelled") };
    if (!owed && existing?.status === "WAITING" && existing.wake_at_ms != null) {
      const wake = Number(existing.wake_at_ms);
      if (c.clock.now() < wake) {
        return fiberId === "root" ? parkRootJoin(c, rt, executionId, "retry", wake, activeGen) : { parked: true, wakeAtMs: wake };
      }
      c.storage.transactionSync(() => {
        c.storage.run(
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
      const prevTracker = rt.getOpTracker();
      rt.setOpTracker(retryOps);
      let childOp: DurableOp;
      let cbErr: unknown;
      let cbThrew = false;
      try {
        childOp = rt.runInTurnToken(executionId, () => fn(attempt));
      } catch (error) {
        rt.setOpTracker(prevTracker);
        if ((error as { code?: string } | null)?.code === "INJECTED_CRASH") throw error;
        cbErr = error;
        cbThrew = true;
        childOp = undefined as unknown as DurableOp;
      } finally {
        rt.setOpTracker(prevTracker);
      }
      await flushDeferredRollbacks(c, rt, executionId);
      let res: OpResult;
      if (cbThrew) {
        res = { parked: false, threw: true, error: cbErr };
      } else {
        const badOp =
          !(childOp instanceof DurableOp)
            ? coded("PREMIER_E_OP_NOT_AWAITED", `ctx.retry callback at attempt ${attempt} must return a durable operation`)
            : findDroppedOp(retryOps, childOp);
        if (badOp) {
          return { parked: false, threw: true, error: badOp, ...(fiberId === "root" ? { releaseChildEventsOnUnwind: true } : {}) };
        }
        res = await handleSuspendOp(c, rt, 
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
        c.storage.transactionSync(() => {
          c.storage.run(
            `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
             ` VALUES (?, ?, 'root', 'READY', 0, ?, 0, ${NEW_FIBER_FENCE}, 'Retry', 'retry', NULL, ?)` +
             ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = 'READY', loop_iter = excluded.loop_iter, wake_at_ms = NULL`,
            [retryPrefix, executionId, attempt, emptyBlob],
          );
        });
        return fiberId === "root" ? parkRootJoin(c, rt, executionId, "retry", res.wakeAtMs ?? null, activeGen) : { parked: true, wakeAtMs: res.wakeAtMs ?? null };
      }
      if (!res.threw) {
        if (fiberId !== "root") {
          // P0-1 + P1-A: memoize non-root ctx.retry success while keeping completed WaitEvent rows with rng_seq > 0 so an enclosing race/any can un-consume them if this retry loses.
          const storedVal = await rt.store(executionId, res.value, "ctx.retry");
          c.storage.transactionSync(() => {
            c.storage.run(
              `DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id LIKE ? AND NOT (wait_kind = 'WaitEvent' AND status = 'COMPLETED' AND rng_seq > 0)`,
              [executionId, `${retryPrefix}.%`],
            );
            c.storage.run(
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
        const rec = recordableError(res.error, (s) => rt.scrub(s));
        const emptyBlob = encodeSafe(null);
        c.storage.transactionSync(() => {
          releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, executionId, `fiber_id LIKE ?`, [`${retryPrefix}.%`]);
          c.storage.run(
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
      const wakeAt = delayMs > 0 ? c.clock.now() + delayMs : null;
      const emptyBlob = encodeSafe(null);
      // P1-3: atomically release failed attempt's events, delete its rows, and persist the new attempt ordinal (even when delayMs === 0).
      c.storage.transactionSync(() => {
        releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, executionId, `fiber_id = ? OR fiber_id LIKE ?`, [prevAttemptPrefix, `${prevAttemptPrefix}.%`]);
        c.storage.run(
          `INSERT INTO _premier_fibers (fiber_id, execution_id, parent_id, status, pc, loop_iter, rng_seq, fencing_token, wait_kind, wait_label, wake_at_ms, slots_cde)` +
           ` VALUES (?, ?, 'root', ?, 0, ?, 0, ${NEW_FIBER_FENCE}, 'Retry', 'retry', ?, ?)` +
           ` ON CONFLICT (execution_id, fiber_id) DO UPDATE SET status = excluded.status, loop_iter = excluded.loop_iter, wake_at_ms = excluded.wake_at_ms`,
          [retryPrefix, executionId, wakeAt !== null ? "WAITING" : "READY", attempt, wakeAt, emptyBlob],
        );
      });
      if (wakeAt !== null) {
        return fiberId === "root" ? parkRootJoin(c, rt, executionId, "retry", wakeAt, activeGen) : { parked: true, wakeAtMs: wakeAt };
      }
    }
  }

  throw new Error(`Unsupported DurableOp kind: ${kind}`);
}

/** A race loser that completed after the race returned: its compensations run after the turn in flight, in this execution's turn queue. */
