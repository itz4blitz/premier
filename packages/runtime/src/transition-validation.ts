// SPDX-License-Identifier: MIT OR Apache-2.0
import { Buffer } from "node:buffer";
import { types } from "node:util";
import type { TransitionCommit, TransitionState } from "./transition.ts";

export class TransitionConflict extends Error {
  readonly code: "stale" | "stale-alarm" | "duplicate-event" | "duplicate-step";
  constructor(code: TransitionConflict["code"]) {
    super("Transition rejected (" + code + ")");
    this.name = "TransitionConflict";
    this.code = code;
  }
}

export function key(s: string): string {
  if (typeof s !== "string" || !s || s.length > 512 || s.includes("\0") || !s.isWellFormed()) {
    throw new TypeError("Expected a nonempty transition key of at most 512 characters");
  }
  return s;
}

export function integer(n: number, min = 0, message = "Invalid transition counter or deadline"): number {
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError(message);
  return n;
}

export function bounds(nowMs: number, limit = 64): number[] {
  if (limit > 1024) throw new RangeError("Alarm page exceeds 1024");
  return [integer(nowMs), integer(limit, 1)];
}

// Preserve both existing cursor layouts. DynamoDB's cursor also identifies
// its table, index and partition. Hosts can resume a sweep after upgrading.
export function alarmCursor(at: number, id: string, scope?: string[]) {
  const fields = scope ? [...scope, id, at] : [at, id];
  return Buffer.from(JSON.stringify(fields)).toString("base64url");
}

export function parseAlarmCursor(cursor: string, scope?: string[]) {
  try {
    // Include six-byte JSON escapes and base64 expansion of the key and namespace.
    if (typeof cursor !== "string" || cursor.length > (scope ? 25_000 : 4200)) throw new TypeError();
    const fields = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(fields)) throw new TypeError();
    const at = integer(fields[scope ? 4 : 0]), id = key(fields[scope ? 3 : 1]);
    // Exact re-encoding catches padding, alternate alphabets, extra fields,
    // malformed UTF-8 and cursors from a different namespace.
    if (alarmCursor(at, id, scope) !== cursor) throw new TypeError();
    return { at, id };
  } catch {
    throw new TypeError("Invalid alarm cursor");
  }
}

export function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array || types.isUint8Array(value)) return value;
  if (types.isArrayBuffer(value)) return new Uint8Array(value);
  throw new TypeError("Expected binary transition data");
}

export function validate(c: TransitionCommit): void {
  key(c.id);
  integer(c.epoch, 1);
  integer(c.version);
  integer(c.version + 1);
  bytes(c.state);
  if (c.create !== undefined && (c.create !== true || c.epoch !== 1 || c.version !== 0 ||
      c.alarmToken !== undefined || c.receipt !== undefined)) {
    throw new TypeError("Invalid initial transition");
  }
  if (c.alarmAtMs !== null) integer(c.alarmAtMs);
  if (c.eventId !== undefined) key(c.eventId);
  if (c.eventPayload !== undefined) {
    if (c.eventId === undefined) throw new TypeError("A transition event payload requires an eventId");
    bytes(c.eventPayload);
  }
  if (c.intent !== undefined) key(c.intent);
  if (c.receipt !== undefined) {
    key(c.receipt.key);
    bytes(c.receipt.result);
  }
  if (c.alarmToken !== undefined && c.alarmToken !== c.version) throw new TransitionConflict("stale-alarm");
}

export function next(c: TransitionCommit): TransitionState {
  return { id: c.id, epoch: c.epoch, version: c.version + 1, state: c.state, alarmAtMs: c.alarmAtMs };
}

// Detach Node buffers, SDK binary views and bare ArrayBuffers before handing
// the bytes to a different owner or yielding a pending commit.
export const copyBytes = (value: unknown) => new Uint8Array(bytes(value));

// Read every field once, including inherited properties. Validate exactly
// what a remote or grouped store will submit after yielding.
export function remoteCommit(c: TransitionCommit): TransitionCommit {
  const { eventPayload, receipt } = c;
  const change = {
    id: c.id, epoch: c.epoch, version: c.version, alarmAtMs: c.alarmAtMs,
    eventId: c.eventId, intent: c.intent, create: c.create, alarmToken: c.alarmToken,
    state: copyBytes(c.state),
    eventPayload: eventPayload === undefined ? undefined : copyBytes(eventPayload),
    receipt: receipt && { key: receipt.key, result: copyBytes(receipt.result) },
  };
  validate(change);
  return change;
}
