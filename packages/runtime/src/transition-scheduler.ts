// SPDX-License-Identifier: MIT OR Apache-2.0
import type { createTransitionWorker, TransitionAlarm, TransitionSnapshot } from "./transition-driver.ts";

type TransitionWorker = ReturnType<typeof createTransitionWorker>;
type Worker = Pick<TransitionWorker, "pollPage" | "supportsPaging"> &
  Partial<Pick<TransitionWorker, "selectPage" | "alarm">>;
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
  /** Run up to this many independent deliveries, including observers, across
   * pages. Omit to wait for each page and report results in page order. */
  concurrency?: number;
  onError(error: unknown, wake?: TransitionAlarm): void;
  onResult?(wake: TransitionAlarm, state: TransitionSnapshot): void;
}) {
  const { worker, intervalMs = 1000, pageSize = 16, concurrency } = options;
  if (!worker.supportsPaging) throw new TypeError("The scheduler requires a store with duePage()");
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 0x7fff_ffff) throw new RangeError("Invalid recovery interval");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1024) throw new RangeError("Invalid alarm page size");

  if (concurrency !== undefined) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 1024) throw new RangeError("Invalid concurrency");
    if (!worker.selectPage || !worker.alarm) throw new TypeError("Concurrent scheduling requires selectPage() and alarm()");
  }

  // One timer. Deadline hints carry no IDs or results. Only active calls
  // retain their wake keys. Overflow uses periodic recovery scans.
  const deadlines = new Set<number>();
  let earliest = Infinity;
  let nextScan = 0;
  let retrying = false;
  let failedCursor: Cursor;
  let cursor: Cursor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let armedAt = Infinity;
  let running: Promise<void> | undefined;
  let stopped = false;
  const active = new Map<string, Promise<void>>();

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

  async function observe(wake: TransitionAlarm, state: TransitionSnapshot) {
    notify(state);
    try { await options.onResult?.(wake, state); }
    catch (error) { await report(error, wake); }
  }

  function launch(wake: TransitionAlarm) {
    // An unfinished read can overlap a new sweep. Reserve its exact version
    // before calling host code, while allowing a newer recovery token.
    const key = wake.token + ":" + wake.id;
    if (active.has(key)) return;
    active.set(key, Promise.resolve().then(() => worker.alarm!(wake))
      .then(state => observe(wake, state))
      .catch(error => report(error, wake))
      .finally(() => {
        active.delete(key);
        arm();
      }));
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
    if (concurrency) {
      // Fill free slots without one timer hop per page. Charge the starting
      // budget even for stale tokens so an immediate provider or a busy
      // index cannot keep this scan on the microtask queue indefinitely.
      let remaining = concurrency - active.size;
      do {
        const limit = Math.min(pageSize, remaining);
        const page = await worker.selectPage!(limit, cursor);
        if (stopped) return;
        if (page.alarms.length > limit) throw new RangeError("Alarm page exceeds limit");
        cursor = page.next;
        for (const wake of page.alarms) launch(wake);
        remaining -= Math.max(1, page.alarms.length);
      } while (cursor && remaining);
    } else {
      const { outcomes, next } = await worker.pollPage(pageSize, cursor);
      cursor = next;
      for (const { wake, outcome } of outcomes) {
        if (outcome.status === "rejected") await report(outcome.reason, wake);
        else await observe(wake, outcome.value);
      }
    }
    retrying = false;
    failedCursor = undefined;
    nextScan = cursor ? 0 : performance.now() + intervalMs;
  }

  function run() {
    running = Promise.resolve().then(scan).catch(async error => {
      // Retry a failed continuation once. A store can expire a cursor,
      // so a second failure at that position must allow a fresh sweep.
      if (cursor && cursor === failedCursor) cursor = undefined;
      failedCursor = cursor;
      retrying = true;
      nextScan = performance.now() + intervalMs;
      await report(error);
    }).finally(() => {
      running = undefined;
      arm();
    });
  }

  function arm() {
    if (stopped || running || active.size === concurrency) return;
    // Maintenance and backoff use elapsed time. Only durable deadlines
    // use the wall clock. A clock correction can cause an extra read, but
    // the worker still checks the due time and token before delivery.
    const now = performance.now();
    const at = retrying ? nextScan : Math.min(nextScan, now + (earliest - Date.now()));
    if (timer !== undefined && armedAt <= at) return;
    clearTimeout(timer);
    armedAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped) run();
    }, Math.max(0, Math.ceil(at - now)));
  }

  // An initial sweep is already due. Yield to the caller, without waiting
  // for a platform timer. Subsequent pages still yield to the event loop.
  run();
  return {
    notify,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      deadlines.clear();
      await running;
      await Promise.all(active.values());
    },
  };
}
