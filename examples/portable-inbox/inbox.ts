// SPDX-License-Identifier: MIT OR Apache-2.0
import { types } from "node:util";
import { decode, encode } from "../../packages/cde/src/index.ts";
import {
  TransitionConflict, type createTransitionWorker, type TransitionAlarm,
  type TransitionState, type TransitionStore,
} from "../../packages/runtime/src/transition-driver.ts";

type Message = { eventId: string; name: string; payload: Uint8Array };
type Inbox = { format: "inbox-1"; pending: Message[]; sending: boolean };
type Outcome = "delivered" | "deferred" | "empty" | "terminal";
const capacity = 64, maxBytes = 256 * 1024, maxEventBytes = 64 * 1024;

function read(row: TransitionState): Inbox {
  if (row.state === null) return { format: "inbox-1", pending: [], sending: false };
  const inbox = decode(row.state, "STORAGE_LOCAL") as Inbox;
  if (inbox?.format !== "inbox-1") throw new Error("Expected a dedicated inbox store");
  return inbox;
}

function same(a: Uint8Array | null, b: Uint8Array) {
  return a !== null && a.length === b.length && b.every((x, i) => x === a[i]);
}

// Retry only queue writes. A failed provider call must never be replayed here.
async function retry<T>(edit: (attempt: number) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await edit(i); }
    catch (error) {
      if (i >= 7 || !(error instanceof TransitionConflict) ||
          (error.code !== "stale" && error.code !== "duplicate-event")) throw error;
    }
  }
}

/**
 * Give the inbox a separate SQLite file, PostgreSQL schema or DynamoDB table.
 * Distinct clients can still point to the same data, which we cannot detect.
 * Route all events for these executions through this inbox to preserve FIFO.
 * Schedule both inbox polling and worker alarm polling, including after restart.
 */
export function createInbox(options: {
  queue: TransitionStore;
  executions: TransitionStore;
  worker: Pick<ReturnType<typeof createTransitionWorker>, "inspect" | "deliverEvent">;
  now?: () => number;
  retryMs?: number;
}) {
  const { queue, executions, worker, now = Date.now, retryMs = 1000 } = options;
  if (queue === executions) throw new TypeError("Use a separate inbox store");
  if (!Number.isSafeInteger(retryMs) || retryMs < 1) throw new RangeError("Invalid inbox retry delay");

  function save(row: TransitionState, inbox: Inbox, alarmAtMs: number | null) {
    return queue.commit({ id: row.id, epoch: row.epoch, version: row.version,
      state: encode(inbox, "STORAGE_LOCAL", { maxBytes }), alarmAtMs });
  }

  async function send(id: string, eventId: string, name: string, payload: unknown): Promise<"accepted" | "duplicate"> {
    if (typeof name !== "string" || !name || name.length > 512 || !name.isWellFormed()) {
      throw new TypeError("Invalid inbox event name");
    }
    // Snapshot before any await. The immutable queue event is the deduplication
    // record, including the name and canonical bytes, even after acknowledgement.
    const message = { eventId, name, payload: encode(payload, "WIRE_EXTERNAL", { isProxy: types.isProxy }) };
    const eventPayload = encode(message, "STORAGE_LOCAL", { maxBytes: maxEventBytes });
    return retry<"accepted" | "duplicate">(async () => {
      const [before, snapshot] = await Promise.all([queue.read(id), worker.inspect(id)]);
      const terminal = snapshot.phase === "completed" || snapshot.phase === "failed";
      // No history exists without its queue row. A racing creation fails the
      // conditional write, so retry reads the winner and checks its identity.
      if (!before && !terminal && queue.supportsAtomicEnqueue) {
        const initial: Inbox = { format: "inbox-1", pending: [message], sending: false };
        await queue.commit({ id, create: true, version: 0, epoch: 1, eventId, eventPayload,
          state: encode(initial, "STORAGE_LOCAL", { maxBytes }), alarmAtMs: now() });
        return "accepted";
      }
      // The pending entry was committed atomically with the identity record.
      // Once acknowledged, only the immutable record remains.
      const current = before && read(before);
      const pending = current?.pending.find(m => m.eventId === eventId);
      const prior = pending ? encode(pending, "STORAGE_LOCAL", { maxBytes: maxEventBytes }) : await queue.event(id, eventId);
      if (prior !== undefined) {
        if (!same(prior, eventPayload)) throw new Error("Conflicting inbox event ID");
        return "duplicate";
      }
      if (terminal) throw new Error("Execution is terminal");
      const row = before ?? await queue.initialize(id);
      if (!before && row.state !== null) throw new TransitionConflict("stale");
      const inbox = current ?? read(row);
      // Reserve one slot and an entire envelope so early approvals cannot
      // prevent the event that opens their gate from entering the queue.
      // The two reads above can finish out of order. Confirm that this is
      // still the matching wait after reading the version we are editing.
      if (inbox.pending.length >= capacity) throw new RangeError("Inbox is full");
      inbox.pending.push(message);
      const state = encode(inbox, "STORAGE_LOCAL", { maxBytes });
      if (inbox.pending.length === capacity || state.length > maxBytes - maxEventBytes) {
        const matching = snapshot.phase === "waiting" && snapshot.event === name &&
          inbox.pending.find(m => m.name === name) === message && (await worker.inspect(id)).event === name;
        if (!matching) throw new RangeError("Inbox is full");
      }
      await queue.commit({ id, epoch: row.epoch, version: row.version, state, alarmAtMs: now(), eventId, eventPayload });
      return "accepted";
    });
  }

  async function proven(id: string, message: Message) {
    const recorded = await executions.event(id, message.eventId);
    if (recorded === undefined) return false;
    const expected = encode(decode(message.payload, "WIRE_EXTERNAL"), "STORAGE_LOCAL");
    if (!same(recorded, expected)) throw new Error("Execution event payload mismatch");
    return true;
  }

  // Persist the selected ID before crossing stores. After a crash the workflow
  // may have moved to another wait or finished, so reconcile this ID first.
  async function reserve(id: string, wake?: TransitionAlarm): Promise<
    "empty" | "deferred" | "terminal" | { message: Message; delivered: boolean; row: TransitionState }
  > {
    const row = await queue.read(id);
    if (!row?.state) return "empty";
    if (wake && (row.version !== wake.token || row.alarmAtMs === null || row.alarmAtMs > now())) return "deferred";
    const inbox = read(row);
    if (!inbox.pending.length) return "empty";
    const active = inbox.sending ? inbox.pending[0] : undefined;
    const snapshot = await worker.inspect(id);
    // Read proof after inspection so a concurrent completion cannot disarm
    // the queue between a negative proof check and the terminal snapshot.
    if (active && await proven(id, active)) return { message: active, delivered: true, row };
    if (snapshot.phase === "completed" || snapshot.phase === "failed") {
      // The execution can finish between admission and enqueue. Retain any
      // unmatched messages for inspection and stop waking a finished run.
      await save(row, inbox, null);
      return "terminal";
    }
    const index = snapshot.phase === "waiting" ? inbox.pending.findIndex(m => m.name === snapshot.event) : -1;
    if (index < 0 || (active && index !== 0)) {
      await save(row, inbox, now() + retryMs);
      return "deferred";
    }
    // Move the oldest matching event to the front. This preserves per-name
    // order and keeps the encoded size fixed even when the queue is full.
    const [message] = inbox.pending.splice(index, 1);
    inbox.pending.unshift(message);
    inbox.sending = true;
    const saved = await save(row, inbox, now() + retryMs);
    return { message, delivered: false, row: saved };
  }

  async function pumpOne(id: string, wake?: TransitionAlarm): Promise<Outcome> {
    const reserved = await retry(() => reserve(id, wake));
    if (typeof reserved === "string") return reserved;
    const { message } = reserved;
    if (!reserved.delivered) {
      let failure: unknown;
      try {
        await worker.deliverEvent(id, message.eventId, message.name, decode(message.payload, "WIRE_EXTERNAL"));
      } catch (error) {
        failure = error;
      }
      if (!await proven(id, message)) throw failure ?? new Error("Missing execution event receipt");
    }
    // A concurrent send, claim or acknowledgment invalidates this version.
    // Reload on conflict, without delivering the event a second time.
    await retry(async attempt => {
      const row = attempt === 0 ? reserved.row : await queue.read(id);
      if (!row?.state) throw new Error("Missing inbox");
      const inbox = read(row);
      if (!inbox.sending || inbox.pending[0].eventId !== message.eventId) return; // Already acknowledged.
      inbox.pending.shift();
      inbox.sending = false;
      await save(row, inbox, inbox.pending.length ? now() : null);
    });
    return "delivered";
  }

  async function pollPage(limit = 16, cursor?: string) {
    // Keep one cutoff per sweep. Deferred work belongs to the next sweep.
    let through = now(), after: string | undefined;
    if (cursor !== undefined) {
      if (!queue.duePage) throw new TypeError("Inbox store does not support paging");
      const parts: unknown = JSON.parse(cursor);
      if (!Array.isArray(parts) || parts.length !== 2 || !Number.isSafeInteger(parts[0]) || parts[0] < 0 ||
          typeof parts[1] !== "string") throw new TypeError("Invalid inbox cursor");
      [through, after] = parts;
    }
    const page = queue.duePage ? await queue.duePage(through, limit, after) : { alarms: await queue.due(through, limit) };
    const settled = await Promise.allSettled(page.alarms.map(wake => pumpOne(wake.id, wake)));
    return { outcomes: page.alarms.map(({ id }, i) => ({ id, outcome: settled[i] })),
      cursor: page.cursor === undefined ? undefined : JSON.stringify([through, page.cursor]) };
  }

  return { send, pump: (id: string) => pumpOne(id), pollPage };
}
