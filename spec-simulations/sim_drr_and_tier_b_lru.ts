// SPDX-License-Identifier: MIT OR Apache-2.0
// Simulation of a design, no shipped code: the bundle-fair and execution-fair deficit round-robin alarm pump
// with a 4-slot LRU of loaded bundle versions (ADR-0009/0015/0021). The loop below is the model.
import assert from "node:assert/strict";

interface Fiber {
  id: string;
  execId: string;
  bundle: string;
}

class LruPool {
  slots = new Map<string, number>();
  peakSlots = 0;
  readonly maxSlots: number;
  constructor(maxSlots: number) {
    this.maxSlots = maxSlots;
  }
  acquire(bundle: string, tick: number): void {
    if (!this.slots.delete(bundle) && this.slots.size >= this.maxSlots) {
      // A Map iterates in insertion order, so its first key is the least recently used.
      for (const oldest of this.slots.keys()) {
        this.slots.delete(oldest);
        break;
      }
    }
    this.slots.set(bundle, tick);
    this.peakSlots = Math.max(this.peakSlots, this.slots.size);
  }
}

function groupBy(fibers: Fiber[], key: (f: Fiber) => string): Map<string, Fiber[]> {
  const out = new Map<string, Fiber[]>();
  for (const f of fibers) {
    const list = out.get(key(f)) ?? [];
    list.push(f);
    out.set(key(f), list);
  }
  return out;
}

// One execution with 500 due fibers on v1, and 50 executions with 2 fibers each spread over nine versions.
let due: Fiber[] = [];
for (let i = 0; i < 500; i++) due.push({ id: `w-${i}`, execId: "exec-whale", bundle: "v1" });
for (let e = 0; e < 50; e++) {
  for (const n of [0, 1]) due.push({ id: `n-${e}-${n}`, execId: `exec-norm-${e}`, bundle: `v${(e % 9) + 1}` });
}

const pool = new LruPool(4);
const BATCH_LIMIT = 32;
const remaining = new Map<string, number>();
for (const f of due) remaining.set(f.execId, (remaining.get(f.execId) ?? 0) + 1);
const doneAtTick = new Map<string, number>();
let tick = 0;
let rotation = 0;

while (due.length > 0) {
  tick++;
  assert.ok(tick < 500, "the pump stopped making progress");
  const byBundle = groupBy(due, (f) => f.bundle);
  const bundles = [...byBundle.keys()].sort();
  // Up to four bundles a tick (the pool size), rotating so every version gets a turn.
  const active = Array.from({ length: Math.min(4, bundles.length) }, (_, i) => bundles[(rotation + i) % bundles.length] as string);
  rotation = (rotation + 1) % bundles.length;
  const quantum = Math.max(4, Math.floor(BATCH_LIMIT / active.length));
  const picked = new Set<string>();

  for (const bundle of active) {
    pool.acquire(bundle, tick);
    // Round-robin over executions inside the bundle, so one execution's backlog cannot take the whole quantum.
    const queues = [...groupBy(byBundle.get(bundle) ?? [], (f) => f.execId).entries()].sort(([a], [b]) => a.localeCompare(b));
    let taken = 0;
    for (let progressed = true; progressed; ) {
      progressed = false;
      for (const [execId, queue] of queues) {
        if (taken >= quantum || picked.size >= BATCH_LIMIT) break;
        const fiber = queue.shift();
        if (!fiber) continue;
        picked.add(fiber.id);
        taken++;
        progressed = true;
        const left = (remaining.get(execId) ?? 0) - 1;
        remaining.set(execId, left);
        if (left === 0) doneAtTick.set(execId, tick);
      }
    }
  }
  due = due.filter((f) => !picked.has(f.id));
}

const whaleDone = doneAtTick.get("exec-whale");
assert.ok(whaleDone !== undefined);
let lastNormalDone = 0;
for (let e = 0; e < 50; e++) {
  const t = doneAtTick.get(`exec-norm-${e}`);
  assert.ok(t !== undefined, `exec-norm-${e} never finished`);
  lastNormalDone = Math.max(lastNormalDone, t);
}
assert.equal(pool.peakSlots, 4);
assert.ok(lastNormalDone < whaleDone, `normal executions finished at tick ${lastNormalDone}, the 500-fiber one at ${whaleDone}`);

console.log(`PASS [round-robin pump]: nine versions drained in ${tick} ticks with at most 4 loaded; all 50 small executions done by tick ${lastNormalDone}, the 500-fiber one at tick ${whaleDone}`);
console.log("ALL passed (simulation of a design, no shipped code)");
