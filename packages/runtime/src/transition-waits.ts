// SPDX-License-Identifier: MIT OR Apache-2.0
import { types } from "node:util";
import { decode } from "@premierdev/cde";
import { buildWorker, type Head, type createTransitionWorker } from "./transition-driver.ts";
import { pack } from "./transition-record.ts";
import { integer, TransitionConflict } from "./transition-validation.ts";
import type { TransitionState } from "./transition.ts";

const unpack = (bytes: Uint8Array) => decode(bytes, "STORAGE_LOCAL");

// Only private copies of successfully parked rows enter this bounded FIFO.
// A hit replaces a read, never the versioned commit. Take once, including on
// failure. A retry can always load the same version from durable storage.
function waitCache(limit: number) {
  const rows = new Map<string, TransitionState>();
  let used = 0;
  function take(id: string) {
    const row = rows.get(id);
    if (row) {
      rows.delete(id);
      used -= row.state!.byteLength + id.length * 2;
    }
    return row;
  }
  function remember(row: TransitionState) {
    const bytes = row.state!;
    const size = bytes.byteLength + row.id.length * 2;
    take(row.id);
    if (size > limit) return;
    while (size > limit - used) take(rows.keys().next().value!);
    rows.set(row.id, { ...row, state: new Uint8Array(bytes) });
    used += size;
  }
  return { take, remember };
}

/** Pin approval events to one occurrence of a wait. Enable local reuse only
 * when the host can retain private checkpoint bytes between deliveries. */
export function createVersionedWorker(options: Parameters<typeof createTransitionWorker>[0] & {
  /** Budget for encoded waits and UTF-16 execution IDs. Map overhead is additional. Default 0. */
  waitCacheBytes?: number;
}) {
  const budget = integer(options.waitCacheBytes ?? 0, 0, "Invalid wait cache budget");
  const cache = budget ? waitCache(budget) : undefined;
  const { worker, load, resolve, store } = buildWorker(options, cache?.remember);
  return {
    ...worker,
    deliverEvent(id: string, eventId: string, name: string, payload: unknown) {
      cache?.take(id);
      return worker.deliverEvent(id, eventId, name, payload);
    },
    /** Deliver only to this occurrence of a wait, even after a restart.
     * A lost race is never redirected to a later wait with the same name. */
    async deliverEventAt(id: string, version: number, eventId: string, name: string, payload: unknown) {
      integer(version, 1, "Invalid wait version");
      const saved = cache?.take(id);
      let encoded: Uint8Array | undefined;
      if (saved?.version === version) {
        const h = unpack(saved.state!) as Head;
        const frame = h.frame!;
        if (h.event === name) {
          const wf = resolve(h.name, h.plan);
          // Only the original generated switch may reduce a potentially
          // obsolete frame. Guard arithmetic on the canonical event value.
          encoded = pack(payload);
          // Require an immutable data property on the workflow. A proxy could
          // advertise the original method while dispatching through a wrapper.
          // Pure evaluators have a separate identity and use the durable read.
          const step = typeof types.isProxy === "function" && !types.isProxy(wf)
            && Object.isFrozen(wf) && !("terminalSteps" in wf)
            && Object.getOwnPropertyDescriptor(wf, "step")?.value;
          const guard = wf.guardedDispatchSteps?.[frame.$pc];
          if (step && (wf.ordinaryTailV1?.(step, frame.$pc) ||
              guard?.isOriginalStep?.(step) && guard.eventSlot === frame.$resSlot &&
              guard.check({ ...frame.s, [guard.eventSlot]: unpack(encoded) }, Object.getOwnPropertyDescriptor, Number.isFinite))) {
            const execution = load(id, saved, h);
            return await execution.deliverEvent(eventId, name, payload, encoded);
          }
        }
      }
      const current = await store.read(id);
      if (current && current.version !== version) throw new TransitionConflict("stale");
      return await load(id, current).deliverEvent(eventId, name, payload, encoded);
    },
  };
}
