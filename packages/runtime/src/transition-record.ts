// SPDX-License-Identifier: MIT OR Apache-2.0
import { Buffer } from "node:buffer";
import { types } from "node:util";
import { CDE_TAG, MAGIC, encode, writeCdeAscii, type EncodeOptions } from "@premierdev/cde";

// Captures only require byte equality. Keep the original native comparator
// across callbacks. Canonical key ordering still belongs to CDE.
export const compareCaptures = Buffer.compare;

export type Capture = NonNullable<EncodeOptions["capture"]>;
const wire = Symbol.for("premier.wire");
let scratch: Uint8Array | undefined = new Uint8Array(512);

// Emit ordinary STORAGE_LOCAL bytes in one traversal for small record trees.
// No accessors, iterators, brand methods or custom proxy checks run here.
// Shared references, tags, unsupported shapes and all diagnostics stay with CDE.
function record(value: unknown, buf: Uint8Array, capture?: Capture): Uint8Array | undefined {
  let from = 0, to = 0;
  let seen: Set<object> | undefined;
  let pos = 4;
  function write(v: unknown, depth: number): boolean {
    if (pos + 5 > buf.length) return false;
    if (typeof v === "number" && v >= 0 && v <= 0xffff_ffff && Number.isInteger(v)) {
      if (v < 24) buf[pos++] = v;
      else if (v < 256) { buf[pos++] = 24; buf[pos++] = v; }
      else {
        if (v < 65536) buf[pos++] = 25;
        else { buf[pos++] = 26; buf[pos++] = v >>> 24; buf[pos++] = v >>> 16; }
        buf[pos++] = v >>> 8;
        buf[pos++] = v;
      }
      return true;
    }
    if (typeof v === "string") {
      pos = writeCdeAscii(buf, pos, v);
      return pos >= 0;
    }
    if (v === null || v === true || v === false || v === undefined) {
      buf[pos++] = v === null ? 0xf6 : v === true ? 0xf5 : v === false ? 0xf4 : 0xf7;
      return true;
    }
    if (typeof v !== "object" || depth >= 6 || types.isProxy(v) || Array.isArray(v) ||
        Object.getPrototypeOf(v) !== Object.prototype || CDE_TAG in v || wire in v ||
        Object.getOwnPropertySymbols(v).length) return false;
    // Flat records need no identity set. A reference back to the root or
    // to any earlier child requires the general shared-reference encoder.
    if (depth) {
      if (v === value || seen?.has(v)) return false;
      (seen ??= new Set()).add(v);
    }
    const keys = Object.keys(v);
    if (keys.length >= 24) return false;
    const at = pos;
    buf[pos++] = 0xa0 + keys.length;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "__proto__" || k === "constructor" || k === "prototype") return false;
      const pd = Object.getOwnPropertyDescriptor(v, k);
      if (!pd || !Object.hasOwn(pd, "value") || !write(k, depth + 1) || !write(pd.value, depth + 1)) return false;
    }
    if (v === capture?.target) { from = at; to = pos; }
    return true;
  }
  if (!write(value, 0)) return;
  buf.set(MAGIC);
  buf[3] = 0;
  if (capture && to) {
    capture.bytes = buf.slice(from - 4, to);
    capture.bytes.set(buf.subarray(0, 4));
  }
  return buf.slice(0, pos);
}

export function pack(value: unknown, maxBytes?: number, capture?: Capture): Uint8Array {
  const buf = scratch;
  if (maxBytes === undefined && buf && typeof types.isProxy === "function") {
    scratch = undefined;
    try {
      const bytes = record(value, buf, capture);
      if (bytes) return bytes;
    } finally {
      buf.fill(0);
      scratch = buf;
    }
  }
  return encode(value, "STORAGE_LOCAL", { isProxy: types.isProxy, maxBytes, capture });
}
