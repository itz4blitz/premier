// SPDX-License-Identifier: MIT OR Apache-2.0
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

export function integer(n: number, min = 0): number {
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError("Invalid transition counter or deadline");
  return n;
}

export function bounds(nowMs: number, limit = 64): number[] {
  if (limit > 1024) throw new RangeError("Alarm page exceeds 1024");
  return [integer(nowMs), integer(limit, 1)];
}

export function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError("Expected binary transition data");
}

export function validate(c: TransitionCommit): void {
  key(c.id);
  integer(c.epoch, 1);
  integer(c.version);
  integer(c.version + 1);
  bytes(c.state);
  if (c.create !== undefined && (c.create !== true || c.epoch !== 1 || c.version !== 0 ||
      c.alarmToken !== undefined || c.eventId !== undefined || c.receipt !== undefined)) {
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

// Copy binary parameters before a remote adapter yields to the event loop.
export function remoteCommit(change: TransitionCommit): TransitionCommit {
  validate(change);
  return {
    ...change,
    state: new Uint8Array(change.state),
    eventPayload: change.eventPayload && new Uint8Array(change.eventPayload),
    receipt: change.receipt && { key: change.receipt.key, result: new Uint8Array(change.receipt.result) },
  };
}
