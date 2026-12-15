// SPDX-License-Identifier: MIT OR Apache-2.0
/** Deliver durable deadlines in a single-owner process. Storage remains the source
 * of truth across restarts. Call refresh after external turns, including failures.
 * Drain incoming requests and await stop before closing the database. */
export function startCellAlarms(options: {
  getAlarm(): number | null;
  deliver(): Promise<unknown>;
  onError(error: unknown): void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let retryAt = 0;
  let failures = 0;

  function retry(error: unknown) {
    retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, failures++));
    try { options.onError(error); } catch { /* a reporting failure must not stop delivery */ }
  }

  function refresh() {
    if (stopped || running) return;
    clearTimeout(timer);
    let due: number | null;
    try { due = options.getAlarm(); }
    catch (error) { retry(error); due = retryAt; }
    if (due === null) return;
    const delay = Math.max(0, Math.max(retryAt, due) - Date.now());
    timer = setTimeout(() => {
      running = Promise.resolve().then(async () => {
        if (stopped) return;
        const at = options.getAlarm();
        if (at !== null && at <= Date.now()) await options.deliver();
        failures = retryAt = 0;
      }).catch(retry).finally(() => {
        running = undefined;
        refresh();
      });
    }, Math.min(delay, 0x7fff_ffff));
  }

  refresh();
  return {
    refresh,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
