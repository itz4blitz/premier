// SPDX-License-Identifier: MIT OR Apache-2.0
import { setTimeout as delay } from "node:timers/promises";

// Only registry misses and stale dist-tags qualify. Integrity, provenance and
// parsing failures must reach the release job on their first occurrence.
export class PendingPublication extends Error {}

export async function afterPropagation<T>(
  check: () => Promise<T>,
  deadline: AbortSignal,
  wait = (ms: number) => delay(ms, undefined, { signal: deadline }),
): Promise<T> {
  const intervals = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (let attempt = 0; ; attempt++) {
    deadline.throwIfAborted();
    try {
      return await check();
    } catch (error) {
      if (!(error instanceof PendingPublication) || attempt >= intervals.length) throw error;
      await wait(intervals[attempt]);
    }
  }
}
