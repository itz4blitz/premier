// SPDX-License-Identifier: MIT OR Apache-2.0
import { Buffer } from "node:buffer";
import { types } from "node:util";
import { CDE_TAG, MAGIC, encode, writeCdeAscii } from "@premierdev/cde";

// Captures only require byte equality. Keep the original native comparator
// across callbacks. Canonical key ordering still belongs to CDE.
export const compareCaptures = Buffer.compare;

const wire = Symbol.for("premier.wire");
let scratch: Uint8Array | undefined = new Uint8Array(512);

// Emit ordinary STORAGE_LOCAL bytes in one traversal for small record trees.
// No accessors, iterators, brand methods or custom proxy checks run here.
// Shared references, tags, unsupported shapes and all diagnostics stay with CDE.
function record(value: unknown, buf: Uint8Array, t?: boolean): Uint8Array | undefined {
  let seen: Set<object> | undefined, pos = 4;
  t &&= !(CDE_TAG in Object.prototype || wire in Object.prototype);
  function write(v: unknown, depth: number): boolean {
    if (pos + 5 > buf.length) return false;
    if (typeof v === "number" && (v > 0 || v === 0 && 1 / v > 0) && v <= 0xffff_ffff && Number.isInteger(v)) {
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
    if (typeof v !== "object" || depth >= 6 || (!t && types.isProxy(v)) || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return false;
    if (!t) {
      if (CDE_TAG in v || wire in v || Object.getOwnPropertySymbols(v).length) return false;
      // Flat records need no identity set. A reference back to the root or
      // to any earlier child requires the general shared-reference encoder.
      if (depth) {
        if (v === value || seen?.has(v)) return false;
        (seen ??= new Set()).add(v);
      }
    }
    const keys = Object.keys(v);
    if (keys.length >= 24) return false;
    buf[pos++] = 0xa0 + keys.length;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "__proto__" || k === "constructor" || k === "prototype") return false;
      const pd = !t && Object.getOwnPropertyDescriptor(v, k);
      if (pd && !Object.hasOwn(pd, "value") || pd === undefined || !write(k, depth + 1) || !write(pd ? pd.value : (v as Record<string, unknown>)[k], depth + 1)) return false;
    }
    return true;
  }
  if (!write(value, 0)) return;
  buf.set(MAGIC);
  buf[3] = 0;
  return buf.slice(0, pos);
}

export function smallBytes(value: unknown, t?: boolean) {
  const buf = scratch;
  if (buf && typeof types.isProxy === "function") {
    scratch = undefined;
    try {
      return record(value, buf, t);
    } finally {
      scratch = buf;
    }
  }
}

export function pack(value: unknown, maxBytes?: number, t?: boolean): Uint8Array {
  return maxBytes === undefined && smallBytes(value, t) || encode(value, "STORAGE_LOCAL", { isProxy: types.isProxy, maxBytes });
}
