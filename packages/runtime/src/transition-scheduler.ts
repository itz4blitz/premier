// SPDX-License-Identifier: MIT OR Apache-2.0
import type { createTransitionWorker, TransitionAlarm, TransitionSnapshot } from "./transition-driver.ts";

type Worker = Pick<ReturnType<typeof createTransitionWorker>, "pollPage" | "supportsPaging">;
type Cursor = Parameters<Worker["pollPage"]>[1];

/**
 * Run one scheduler for a long-lived host using the worker's wall clock.
 * Notify it after start/delivery. Only the durable index authorizes a wake.
 * Notifications are optional, including after a restart or store failure.
 * Stop and drain the scheduler before closing storage. Call stop outside
 * the observers because shutdown also waits for them to settle.
 */
export function startTransitionScheduler(options: {
  worker: Worker;
  /** Delay between recovery sweeps, in milliseconds. Defaults to one second. */
  intervalMs?: number;
  pageSize?: number;
  onError(error: unknown, wake?: TransitionAlarm): void;
  onResult?(wake: TransitionAlarm, state: TransitionSnapshot): void;
}) {
  const { worker, intervalMs = 1000, pageSize = 16 } = options;
  if (!worker.supportsPaging) throw new TypeError("The scheduler requires a store with duePage()");
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 0x7fff_ffff) throw new RangeError("Invalid recovery interval");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1024) throw new RangeError("Invalid alarm page size");

  // One timer, no retained IDs or workflow results. Bound local memory even
  // when callers submit many years of deadlines. Overflow uses recovery scans.
  const deadlines = new Set<number>();
  let earliest = Infinity;
  let nextScan = 0;
  let retryAt = 0;
  let cursor: Cursor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let armedAt = Infinity;
  let running: Promise<void> | undefined;
  let stopped = false;

  function notify({ alarmAtMs }: Pick<TransitionSnapshot, "alarmAtMs">) {
    if (stopped || alarmAtMs === null) return;
    if (!Number.isSafeInteger(alarmAtMs) || alarmAtMs < 0) throw new RangeError("Invalid alarm deadline");
    if (deadlines.size < 1024) deadlines.add(alarmAtMs);
    if (alarmAtMs < earliest) {
      earliest = alarmAtMs;
      arm();
    }
  }

  async function report(error: unknown, wake?: TransitionAlarm) {
    try { await options.onError(error, wake); } catch { /* Reporting cannot disable recovery. */ }
  }

  async function scan() {
    if (stopped) return;
    // A cursor freezes its cutoff. Deadlines arriving during any page must
    // survive until a fresh sweep, including those sorting before the cursor.
    if (!cursor) {
      const now = Date.now();
      earliest = Infinity;
      for (const at of deadlines) {
        if (at <= now) deadlines.delete(at);
        else earliest = Math.min(earliest, at);
      }
    }
    const { outcomes, next } = await worker.pollPage(pageSize, cursor);
    cursor = next;
    for (const { wake, outcome } of outcomes) {
      if (outcome.status === "rejected") await report(outcome.reason, wake);
      else {
        notify(outcome.value);
        try { await options.onResult?.(wake, outcome.value); }
        catch (error) { await report(error, wake); }
      }
    }
    retryAt = 0;
    nextScan = cursor ? 0 : Date.now() + intervalMs;
  }

  function arm() {
    if (stopped || running) return;
    const at = Math.max(retryAt, Math.min(nextScan, earliest));
    if (timer !== undefined && armedAt <= at) return;
    clearTimeout(timer);
    armedAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      if (Date.now() < at) return arm();
      running = Promise.resolve().then(scan).catch(async error => {
        // Preserve the cursor on a scan failure. Throttle even if new
        // notifications arrive while the database is unavailable.
        retryAt = Date.now() + intervalMs;
        nextScan = 0;
        await report(error);
      }).finally(() => {
        running = undefined;
        arm();
      });
    }, Math.max(0, Math.min(0x7fff_ffff, at - Date.now())));
  }

  arm();
  return {
    notify,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      deadlines.clear();
      await running;
    },
  };
}
