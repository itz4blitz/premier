// SPDX-License-Identifier: MIT OR Apache-2.0
// Saga compensation, unwind, and rollback subsystem extracted from PremierCellRuntime.

import { createHash } from "node:crypto";
import { Secret } from "@premierdev/core";
import { tagOf } from "@premierdev/cde";
import {
  CALLERS,
  HAS_LOSER,
  MAX_INTERRUPTED_RUNS,
  activeFunction,
  callers,
  codeOf,
  coded,
  decodeSafe,
  deterministicStepKey,
  encodePendingCompIn,
  encodeSafe,
  errInfo,
  failedWith,
  frameReads,
  frameReadsALS,
  isCancellingExecution,
  isCrash,
  isFatalRt,
  makeScrubber,
  oneShotHash,
  recordActiveSecret,
  recordableError,
  releaseAndDeleteChildFibers,
  releaseReads,
  restoreCaller,
  rtIdxConcat,
  rtIdxPush,
  sandboxedDb,
  thrown,
  type CompiledFrame,
  type CompiledWorkflow,
  type RecordedError,
  type RuntimeCellSurface,
  type RuntimeInternalHost,
  type Unwind,
} from "./runtime-shared.ts";

export function makeSecretResolver(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, activeSecrets?: Set<string>): (ref: unknown) => Secret<string> {
  return (ref: unknown): Secret<string> => {
    // A live SecretRef or one restored from a checkpoint: both carry the codec brand, which data cannot forge.
    const t = tagOf(ref);
    const p = t?.[0] === 40965 ? t[1] : null;
    // a bare key name is the payload earlier builds checkpointed
    const keyName = typeof p === "string" ? p : (p as { keyName?: unknown } | null)?.keyName;
    if (typeof keyName !== "string" || !keyName) throw new TypeError("secret() requires a SecretRef from ctx.secret()");
    const val = Object.hasOwn(c.secrets, keyName) ? c.secrets[keyName] : undefined;
    if (typeof val !== "string") throw new Error(`Missing secret: ${keyName}`);
    recordActiveSecret(activeSecrets, val);
    recordActiveSecret(rt.driver()?.turnSecrets?.get(executionId), val);
    return new Secret(val);
  };
}

export function startRollback(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, unwindBlob: Uint8Array, releaseChildEvents = false): void {
  rt.turnState().continueAsNewUnwind.delete(executionId);
  if (releaseChildEvents) {
    releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, executionId, `fiber_id != 'root'`, []);
  } else {
    c.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
  }
  c.storage.run(
    `UPDATE _premier_fibers SET status = 'COMPENSATING', res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = NULL, unwind_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
    [unwindBlob, executionId],
  );
}

export function settleLateLoser(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, wf: CompiledWorkflow, branchFiber: string): void {
  rt.enqueue(executionId, async () => {
    // The charge's dispatch lease ends when its receipt arrives. This queued
    // refund bypasses driveTurn, so it must hold its own recovery alarm.
    c.assertOperational();
    // The race may have undone it before its turn ended.
    if (!c.storage.get(HAS_LOSER, [executionId])) return;
    rt.turnState().turnRecoveryAt.set(executionId, rt.armTurnRecovery());
    try {
      if (c.storage.flushAlarms) await rt.flushAlarmWrites();
      c.assertOperational();
      await runCompensations(c, rt, executionId, wf, `status = 'LOSER' AND (fiber_id = ? OR fiber_id LIKE ?)`, [branchFiber, `${branchFiber}.%`], new Set());
      if (c.storage.flush) await rt.flushWrites();
    } finally {
      rt.turnState().turnRecoveryAt.delete(executionId);
    }
    c.syncAlarm();
    if (c.storage.flushAlarms) await rt.flushAlarmWrites();
  }).catch((err) => {
    // A failure is already stored on the compensation row (and reported as a dead letter); this is the crash case.
    if (!isCrash(err) && !rt.isLost()) console.error(`Premier: compensations of a late race loser of execution "${executionId}" did not settle`, err);
  });
}

/** The status of the execution, if it still exists and is still in generation `gen`. */
export function genStatus(c: RuntimeCellSurface, executionId: string, gen: number): string | undefined {
  const row = c.storage.get(`SELECT active_generation AS g, status FROM _premier_executions WHERE execution_id = ?`, [executionId]);
  return row && Number(row.g) === gen ? String(row.status) : undefined;
}

export function genLive(c: RuntimeCellSurface, executionId: string, gen: number): boolean {
  return genStatus(c, executionId, gen) !== undefined;
}

/**
 * The journal key of the first race or any that chose another branch, if one did. Each `.race.gG-pP-lL.B`
 * segment names the race (its fiber id before the segment, generation, pc, loop) and the branch B taken in it.
 */
export function losingRace(c: RuntimeCellSurface, executionId: string, fid: string, from = 0): string[] | undefined {
  const seg = /\.(race|any)\.g(\d+)-p(\d+)-l(\d+)\.(\d+)/g;
  seg.lastIndex = from;
  for (let m = seg.exec(fid); m; m = seg.exec(fid)) {
    const raceFiber = fid.slice(0, m.index);
    const key = deterministicStepKey(executionId, Number(m[2]), raceFiber, Number(m[3]), Number(m[4]), m[1] === "any" ? "__any__" : "__race__");
    const row = c.storage.get(`SELECT status, idempotency_key FROM _premier_steps WHERE execution_id = ? AND fiber_id = ? AND step_key = ?`, [executionId, raceFiber, key]);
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
export async function flushDeferredRollbacks(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string): Promise<void> {
  const queued = rt.turnState().deferredRollbacks.get(executionId);
  if (!queued) return;
  rt.turnState().deferredRollbacks.delete(executionId);
  const rows: typeof queued = [];
  for (let qi = 0; qi < queued.length; qi++) {
    const r = queued[qi];
    rtIdxPush(rows, { ...r, captures: r.captures && (await rt.spill(executionId, r.captures, true)), args: await rt.spill(executionId, r.args, true) });
  }
  c.storage.transactionSync(() => {
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      registerCompensation(c, rt, executionId, r.fiber, r.key, r.name, r.handler, r.captures, r.args, false, r.generation);
    }
  });
}

// Keep local journal keys unchanged. Frame each user-controlled component separately
// so delimiters in a label can never consume a different execution's ID or fiber.
export function providerKey(c: RuntimeCellSurface, rt: RuntimeInternalHost, kind: "idem" | "comp" | "ob", executionId: string, fiberId: string, key: string): string {
  const meta = rt.turnState().turnMeta.get(executionId);
  const scope = meta ? meta.effectScope
    : c.storage.get("SELECT effect_scope FROM _premier_executions WHERE execution_id = ?", [executionId])?.effect_scope;
  return scopedKey(kind, scope, fiberId, key);
}

export function scopedKey(kind: string, scope: unknown, fiberId: string, key: string): string {
  if (scope == null) return `${kind}:${key}`;
  const input = JSON.stringify([scope, fiberId, key]);
  const digest = typeof oneShotHash === "function" ? oneShotHash("sha256", input, "hex")
    : createHash("sha256").update(input).digest("hex");
  return `${kind}:v2:${digest}`;
}

/** Store a compensation. `key` is where in the run it was registered, so doing it again after a crash changes nothing. */
export function registerCompensation(
  c: RuntimeCellSurface,
  rt: RuntimeInternalHost,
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
  late = !!losingRace(c, executionId, fiberId),
): void {
  c.storage.run(
    `INSERT OR IGNORE INTO _premier_compensations (execution_id, fiber_id, label, handler_name, args_cde, status, comp_key, captures_cde, no_result, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [executionId, fiberId, label, handler, argsBlob, late ? "LOSER" : "PENDING", key, capturesBlob, noResult ? 1 : 0, generation],
  );
}

/**
 * Branch compensations are stored as each step commits, in whatever order the branches finish. Once the group has
 * settled they are renumbered in branch order, so the LIFO rollback does not depend on which branch was faster.
 */
export function orderBranchCompensations(c: RuntimeCellSurface, executionId: string, perBranch: string[][], parent?: string[]): void {
  const keys: string[] = [];
  for (let bi = 0; bi < perBranch.length; bi++) {
    const bKeys = perBranch[bi];
    for (let ki = 0; ki < bKeys.length; ki++) rtIdxPush(keys, bKeys[ki]);
  }
  c.storage.transactionSync(() => {
    for (let ki = 0; ki < keys.length; ki++) {
      c.storage.run(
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
export async function runCompensations(
  c: RuntimeCellSurface,
  rt: RuntimeInternalHost,
  executionId: string,
  wf: CompiledWorkflow,
  where: string,
  params: unknown[],
  activeSecrets: Set<string>,
  raceWhere?: string[],
  allowBackoff = false,
): Promise<boolean> {
  const secret = makeSecretResolver(c, rt, executionId, activeSecrets);
  let before: number | undefined;
  while (true) {
    const row = c.storage.get(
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
    if (row.status === "LOSER" && rt.turnState().dispatchingCompensable.has(ck)) {
      before = Number(row.comp_seq);
      continue;
    }
    const busy = rt.turnState().activeComps.get(ck);
    if (busy) {
      // Another settle is running this one: wait for it, then look again at what it left.
      await busy;
      continue;
    }
    let release!: () => void;
    rt.turnState().activeComps.set(ck, new Promise<void>((r) => (release = r)));
    let retryAttempt = 0;
    const reads = frameReads(executionId, c.instanceEpoch);
    try {
      // A transient failure returns the attempt count (> 0) so we either retry immediately or schedule exponential backoff.
      retryAttempt = await frameReadsALS.run(reads, () => runCompensation(c, rt, executionId, wf, row, activeSecrets, secret, raceWhere, allowBackoff));
    } finally {
      releaseReads(reads);
      rt.turnState().activeComps.delete(ck);
      release();
    }
    if (retryAttempt > 0 && allowBackoff && c.compensationBackoffMs > 0) {
      const delayMs = Math.min(c.compensationBackoffMs * 2 ** (retryAttempt - 1), 60_000);
      c.storage.run(
        `UPDATE _premier_executions SET retry_at_ms = ?, updated_at_ms = ? WHERE execution_id = ? AND status = 'RUNNING'`,
        [c.clock.now() + delayMs, c.clock.now(), executionId],
      );
      return true;
    }
  }
}

/** One run of one compensation row. Returns attempt count (> 0) when it failed transiently and is to run again, else 0. */
async function runCompensation(
  c: RuntimeCellSurface,
  rt: RuntimeInternalHost,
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
      arg = await rt.load(executionId, row.args_cde as ArrayLike<number>);
      if (row.captures_cde != null) captures = await rt.load(executionId, row.captures_cde as ArrayLike<number>) as Record<string, unknown>;
    } catch (error) {
      if (isFatalRt(rt, error) || codeOf(error) === "PREMIER_E_MEMORY_BUDGET_EXCEEDED") throw error;
      inputFailure = { error };
    }
  }
  if (!poisoned) c.storage.transactionSync(() => {
    c.storage.run(`UPDATE _premier_compensations SET error_cde = ? WHERE comp_seq = ?`, [
      encodeSafe({ name: "InterruptedError", message: `${label} started and did not finish`, cutOffRuns: cutOffRuns + 1 }), row.comp_seq]);
    // The wait that a rollback finds if this run is cut off too: ten runs then span hours, not one crash loop.
    if (rollback) c.storage.run(`UPDATE _premier_executions SET retry_at_ms = ? WHERE execution_id = ?`,
      [cutOffRuns ? c.clock.now() + Math.min(60_000 * 2 ** (cutOffRuns - 1), 3_600_000) : null, executionId]);
  });
  if (c.storage.flush) await rt.flushWrites();
  const t0 = performance.now();
  rt.emit("compensate_start", executionId, { label, fiberId: String(row.fiber_id ?? "root"), attempt: attempts });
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
    const compStorage = c.repositories.isStrict()
      ? Object.freeze({
          exec: forbidCompSql,
          run: forbidCompSql,
          get: forbidCompSql,
          all: forbidCompSql,
        })
      : sandboxedDb(c.storage);
    const cctx = { secret, storage: compStorage,
      idempotencyKey: providerKey(c, rt, "comp", executionId, String(row.fiber_id), String(row.comp_key ?? row.comp_seq)),
      ...(row.no_result ? { resultUnavailable: true } : {}) };
    if (row.captures_cde != null) {
      const owner = name.startsWith("fn:") ? wf.functions?.find(f => f.compensations && Object.hasOwn(f.compensations, name)) : wf;
      const fn = owner?.compensations && Object.hasOwn(owner.compensations, name) ? owner.compensations[name] : undefined;
      if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `workflow "${wf.name}" has no compiled compensation "${name}"`);
      await fn(captures!, arg, cctx);
    } else {
      const fn = Object.hasOwn(c.handlers, name) ? c.handlers[name] : undefined;
      if (typeof fn !== "function") throw coded("PREMIER_E_COMPENSATION_HANDLER_MISSING", `no handler "${name}" is registered with the runtime`);
      await fn(arg, cctx);
    }
  } catch (err) {
    if (isFatalRt(rt, err)) throw err;
    failure = recordableError(err, (s) => makeScrubber(activeSecrets)(rt.scrub(s)));
    // A missing handler or a poisoned one will not get better by running again.
    const code = codeOf(err);
    permanent ||= code === "PREMIER_E_COMPENSATION_HANDLER_MISSING" || code === "PREMIER_E_UNCOMPILED_COMPENSATION" || code === "PREMIER_E517";
  }
  // A transient failure leaves the row selected (its status unchanged) and it runs again at once, up to the limit.
  const retry = failure && !permanent && attempts < c.maxCompensationAttempts;
  rt.emit("compensate_end", executionId, { label, fiberId: String(row.fiber_id ?? "root"), attempt: attempts, durationMs: performance.now() - t0, status: failure ? "error" : "ok", ...errInfo(failure) });
  c.storage.transactionSync(() => {
    if (retry) {
      c.storage.run(`UPDATE _premier_compensations SET attempts = ?, error_cde = ? WHERE comp_seq = ?`, [attempts, encodeSafe(failure), row.comp_seq]);
      return;
    }
    c.storage.run(`UPDATE _premier_compensations SET status = ?, attempts = ?, error_cde = ? WHERE comp_seq = ?`, [
      failure ? "FAILED" : "EXECUTED",
      attempts,
      failure ? encodeSafe(failure) : null,
      row.comp_seq,
    ]);
    if (failure && row.status === "LOSER") {
      // Cold recovery can exhaust a refund before replay reaches settleLosers.
      // Commit both failures together so another eviction cannot expose the winner as a success.
      const owner = raceWhere ?? losingRace(c, executionId, String(row.fiber_id));
      if (owner) {
        const error: RecordedError = {
          name: "CompensationError",
          code: "PREMIER_E_COMPENSATION_FAILED",
          message: `PREMIER_E_COMPENSATION_FAILED: ${label} did not run: ${failure.message}`,
        };
        c.storage.run(
          `UPDATE _premier_steps SET error_cde = ? WHERE execution_id = ? AND fiber_id = ? AND step_key = ? AND status = 'COMPLETED'`,
          [encodeSafe(error), ...owner],
        );
      }
    }
  });
  if (retry) return attempts;
  if (failure) {
    rt.emit("dead_letter", executionId, { reason: "compensation_failed", label, fiberId: String(row.fiber_id ?? "root"), code: failure.code, error: { name: failure.name, message: failure.message, code: failure.code } });
  }
  c.maybeCrash(`after-comp:${label}`);
  return 0;
}

/**
 * The unwind a `finally` block interrupted, while `pc` is still inside that block: jumping out of the block drops it,
 * as in JavaScript. `chain` is innermost first; the first one whose block holds `pc` is the one still due.
 */
export function pendingUnwind(wf: CompiledWorkflow, chain: unknown, pc: number): Unwind | null {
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
export async function unwind(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, wf: CompiledWorkflow, frame: CompiledFrame, comp: Unwind, releaseChildEvents = false, skipFinally = false): Promise<void> {
  // A cancel requested while the operation that threw was in flight outranks the throw, so no catch takes it.
  if (comp.t === 2 && isCancellingExecution(c.storage, executionId)) comp = { t: 4, error: new Error("Cancelled") };
  // A thrown value no checkpoint can hold (or one containing a secret) is replaced with its scrubbed RecordedError form.
  const recorded = comp.recorded ?? recordableError(comp.error, (s) => rt.scrub(s));
  const isPendingCompSkip = skipFinally || recorded.code === "PREMIER_E_PENDING_COMPENSATIONS";
  const preserveContinueAsNewGuard =
    comp.t !== 4 &&
    !isPendingCompSkip &&
    (frame.$comp?.t === 5 || rt.turnState().continueAsNewUnwind.has(executionId));
  const table = wf.exTable ?? [];
  const pc = frame.$pc;
  const within = (lo: number | null | undefined, hi: number | null | undefined): boolean => lo != null && hi != null && pc >= lo && pc <= hi;
  const enter = async (targetPc: number, unwindBlob: unknown, live?: readonly string[]): Promise<void> => {
    // The block that threw never reached its own clean-up of dead slots; one of them may not be storable.
    if (live) for (const slot of Object.keys(frame.s)) if (slot !== CALLERS && !live.includes(slot)) delete frame.s[slot];
    // Spilled before the transaction: a frame too large for its row still reaches its catch or finally block (bypasses forward-progress spill breaker).
    const slotsBlob = await rt.store(executionId, frame.s, "checkpoint", true);
    // P0-5 + P1-2: Preserve durable `{ t: 5 }` continueAsNew unwind guard ONLY while `targetPc` remains inside a `finally` block;
    // throwing out of `finally` into an enclosing outer `catch` aborts `continueAsNew` and clears `{ t: 5 }` cleanly!
    const targetInsideFinally = table.some(
      (r) => r.finally_pc != null && targetPc >= r.finally_pc && targetPc < r.after_finally_pc,
    );
    let keepPendingComp: string | null = null;
    if (preserveContinueAsNewGuard && targetInsideFinally) {
      keepPendingComp = await encodePendingCompIn(rt, executionId, { t: 5 }, true);
    } else if (preserveContinueAsNewGuard) {
      rt.turnState().continueAsNewUnwind.delete(executionId);
      frame.$comp = null;
    }
    let racedCancel = false;
    c.storage.transactionSync(() => {
      if (comp.t !== 4 && isCancellingExecution(c.storage, executionId)) {
        racedCancel = true;
        return;
      }
      // P0 + P2-d: atomically clean up child fibers (and release aborted fail-fast events if flagged) when leaving a Join via catch/finally.
      if (releaseChildEvents) {
        releaseAndDeleteChildFibers(c.storage, rt.wakeJoins, executionId, `fiber_id != 'root'`, []);
      } else {
        c.storage.run(`DELETE FROM _premier_fibers WHERE execution_id = ? AND fiber_id != 'root'`, [executionId]);
      }
      c.storage.run(
        `UPDATE _premier_fibers SET status = 'READY', pc = ?, loop_iter = ?, rng_seq = ?, res_slot = NULL, wait_kind = NULL, wait_label = NULL, wait_event = NULL, wake_at_ms = NULL, pending_comp = ?, slots_cde = ?, unwind_cde = ? WHERE execution_id = ? AND fiber_id = 'root'`,
        [targetPc, frame.$loop, frame.$rng, keepPendingComp, slotsBlob, unwindBlob, executionId],
      );
    });
    if (racedCancel) {
      await unwind(c, rt, executionId, wf, frame, { t: 4, error: new Error("Cancelled") }, releaseChildEvents);
    }
  };
  const safeErrorValue = (): unknown => {
    try {
      const b = encodeSafe(comp.error);
      return rt.holdsKnownSecret(executionId, b) ? thrown(recorded) : comp.error;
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
    pendingUnwind(
      wf,
      comp.region != null ? comp.outer : frame.$unwind !== undefined ? frame.$unwind :
        c.storage.get(`SELECT unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId])?.unwind_cde,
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
    for (let p = stillDue(pc); p; p = pendingUnwind(wf, p.outer, pc)) {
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
    await unwind(c, rt, executionId, wf, frame, cancel, releaseChildEvents);
    return;
  }

  if (callers(frame)) {
    // Do not checkpoint an intermediate pop. A crash must resume either the
    // throwing frame or the selected handler with the full enclosing chain.
    restoreCaller(frame);
    await unwind(c, rt, executionId, activeFunction(frame), frame,
      { t: comp.t, error: sanitizedErr, recorded }, releaseChildEvents, skipFinally);
    return;
  }
  // Nothing in the workflow handles it.
  c.storage.transactionSync(() => startRollback(c, rt, executionId, encodeUnwind(), releaseChildEvents));
}

/** The durable rollback: run what is left of the execution's compensations, then end it. Returns true if parked for retry backoff. */
export async function rollback(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string, wf: CompiledWorkflow, comp: Unwind): Promise<boolean> {
  const activeSecrets = new Set<string>();
  const backedOff = await runCompensations(c, rt, executionId, wf, `status IN ('PENDING', 'LOSER')`, [], activeSecrets, undefined, true);
  activeSecrets.clear();
  if (backedOff) return true;

  const cause = comp.recorded ?? recordableError(comp.error, (s) => rt.scrub(s));
  const activeGenRow = c.storage.get(`SELECT active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
  const activeGen = Number(activeGenRow?.active_generation ?? 1);
  const failed = c.storage.all(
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
  c.storage.transactionSync(() => {
    c.storage.run(
      `UPDATE _premier_executions SET status = ?, error_cde = ?, updated_at_ms = ? WHERE execution_id = ?`,
      [finalStatus, encodeSafe(safeErr), c.clock.now(), executionId],
    );
    c.storage.run(
      `UPDATE _premier_fibers SET status = ?, pending_comp = NULL, wake_at_ms = NULL, unwind_cde = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
      [finalStatus, executionId],
    );
  });
  rt.turnState().execReplayRecorders.delete(executionId);
  return false;
}

export function retryFailedCompensationsImpl(c: RuntimeCellSurface, rt: RuntimeInternalHost, executionId: string): number {
  let reset = 0;
  c.storage.transactionSync(() => {
    const exec = c.storage.get(`SELECT status, error_cde, active_generation FROM _premier_executions WHERE execution_id = ?`, [executionId]);
    if (!exec) throw coded("PREMIER_E_EXECUTION_NOT_FOUND", `Execution not found: ${executionId}`);
    const activeGen = Number(exec.active_generation ?? 1);
    const count = c.storage.get(
      `SELECT SUM(status = 'FAILED') AS failed, SUM(status = 'PENDING' AND generation = ?) AS pending FROM _premier_compensations WHERE execution_id = ?`,
      [activeGen, executionId],
    );
    const pending = Number(count?.pending ?? 0);
    reset = Number(count?.failed ?? 0) + (exec.status === "FAILED" ? pending : 0);
    if (reset === 0) return;
    const fib = c.storage.get(`SELECT status, unwind_cde FROM _premier_fibers WHERE execution_id = ? AND fiber_id = 'root'`, [executionId]);
    const rollbackDue = exec.status === "FAILED" || fib?.status === "COMPENSATING" || (exec.status === "CANCELLED" && pending > 0);
    c.storage.run(
      `UPDATE _premier_compensations SET status = CASE WHEN generation = ? THEN ? ELSE 'LOSER' END, attempts = 0, error_cde = NULL WHERE execution_id = ? AND status = 'FAILED'`,
      [activeGen, rollbackDue ? "PENDING" : "LOSER", executionId],
    );
    if (!rollbackDue) return;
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
    c.storage.run(
      `UPDATE _premier_executions SET status = 'RUNNING', error_cde = NULL, retry_at_ms = NULL, drive_failures = 0, updated_at_ms = ? WHERE execution_id = ?`,
      [c.clock.now(), executionId],
    );
    c.storage.run(
      `UPDATE _premier_fibers SET status = 'COMPENSATING', unwind_cde = ?, wake_at_ms = NULL, pending_comp = NULL WHERE execution_id = ? AND fiber_id = 'root'`,
      [unwindBlob, executionId],
    );
  });
  if (reset > 0) rt.scheduleWakeup(executionId);
  return reset;
}
