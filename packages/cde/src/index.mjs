// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/cde — Zero-dependency, zero-eval RFC 8949 §4.2 Premier-CDE codec (<= 4 kB gzip)

export const MAGIC = new Uint8Array([0x50, 0x43, 0x01]);
export const FLAG_DEFLATE = 0x01;
export const FLAG_SPILLOVER = 0x02;
export const FLAG_CYCLES = 0x04;

export const PROFILES = Object.freeze({
  WIRE_EXTERNAL: Object.freeze({ allowDeflate: false, allowCycles: false, allowInternalTags: false, maxBytes: 262144, maxDecompressedBytes: 262144, maxDepth: 32, maxNodes: 100000 }),
  WIRE_SANDBOX: Object.freeze({ allowDeflate: true, allowCycles: false, allowInternalTags: false, maxBytes: 4194304, maxDecompressedBytes: 4194304, maxDepth: 64, maxNodes: 100000 }),
  STORAGE_LOCAL: Object.freeze({ allowDeflate: true, allowCycles: true, allowInternalTags: true, maxBytes: 4194304, maxDecompressedBytes: 4194304, maxDepth: 64, maxNodes: 100000 }),
});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INTERNAL_TAGS = new Set([40963, 40965, 40966, 40967]);
const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8", { fatal: true });

export class CdeError extends Error {
  constructor(code, msg) {
    super(`PREMIER_E_CDE_${code}: ${msg}`);
    this.name = "CdeError";
    this.code = `PREMIER_E_CDE_${code}`;
  }
}

const fail = (code, msg) => { throw new CdeError(code, msg); };

export function compareCdeKeyBytes(a, b) {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function writeHead(out, mt, n) {
  const p = mt << 5;
  if (n < 24) out.push(p | n);
  else if (n < 256) out.push(p | 24, n);
  else if (n < 65536) out.push(p | 25, n >>> 8, n & 0xff);
  else if (n < 4294967296) out.push(p | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  else {
    const b = BigInt(n);
    out.push(p | 27);
    for (let s = 56n; s >= 0n; s -= 8n) out.push(Number((b >> s) & 0xffn));
  }
}

function f64ToHalfBits(v) {
  if (Number.isNaN(v)) return 0x7e00;
  if (v === Infinity) return 0x7c00;
  if (v === -Infinity) return 0xfc00;
  const f32 = Math.fround(v);
  if (f32 !== v) return -1;
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, f32, false);
  const x = dv.getUint32(0, false);
  const exp = ((x >>> 23) & 0xff) - 127;
  const mant = x & 0x7fffff;
  if (exp < -14 || exp > 15 || (mant & 0x1fff) !== 0) return -1;
  return ((x >>> 16) & 0x8000) | ((exp + 15) << 10) | (mant >>> 13);
}

function decodeHalfFloat(bits) {
  const sign = bits & 0x8000 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Infinity : NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function writeSortedPairs(pairs, out) {
  pairs.sort((a, b) => compareCdeKeyBytes(a[0], b[0]));
  writeHead(out, 5, pairs.length);
  for (const [kb, vb] of pairs) {
    for (let i = 0; i < kb.length; i++) out.push(kb[i]);
    for (let i = 0; i < vb.length; i++) out.push(vb[i]);
  }
}

function encodeItem(v, out) {
  if (v === false) return out.push(0xf4);
  if (v === true) return out.push(0xf5);
  if (v === null) return out.push(0xf6);
  if (v === undefined) return out.push(0xf7);
  if (typeof v === "number") {
    if (Number.isNaN(v)) return out.push(0xf9, 0x7e, 0x00);
    if (v === 0) return out.push(0x00);
    if (Number.isInteger(v) && Math.abs(v) <= 9007199254740991) return writeHead(out, v > 0 ? 0 : 1, v > 0 ? v : -1 - v);
    const h = f64ToHalfBits(v);
    if (h >= 0) return out.push(0xf9, h >>> 8, h & 0xff);
    const f32 = Math.fround(v);
    const b = new Uint8Array(f32 === v ? 4 : 8);
    const dv = new DataView(b.buffer);
    if (f32 === v) { dv.setFloat32(0, f32, false); out.push(0xfa, ...b); }
    else { dv.setFloat64(0, v, false); out.push(0xfb, ...b); }
    return;
  }
  if (typeof v === "bigint") {
    const neg = v < 0n;
    let mag = neg ? -1n - v : v;
    const bytes = [];
    while (mag > 0n) { bytes.push(Number(mag & 0xffn)); mag >>= 8n; }
    bytes.reverse();
    writeHead(out, 6, neg ? 3 : 2);
    writeHead(out, 2, bytes.length);
    return out.push(...bytes);
  }
  if (typeof v === "string") {
    const b = UTF8_ENC.encode(v);
    writeHead(out, 3, b.length);
    for (let i = 0; i < b.length; i++) out.push(b[i]);
    return;
  }
  if (v instanceof Uint8Array) {
    writeHead(out, 2, v.length);
    for (let i = 0; i < v.length; i++) out.push(v[i]);
    return;
  }
  if (v instanceof Date) { writeHead(out, 6, 1); return encodeItem(v.getTime(), out); }
  if (v instanceof RegExp) { writeHead(out, 6, 35); return encodeItem([v.source, v.flags], out); }
  if (v instanceof Map) {
    writeHead(out, 6, 40961);
    const pairs = [];
    for (const [k, val] of v.entries()) {
      const kb = []; encodeItem(k, kb);
      const vb = []; encodeItem(val, vb);
      pairs.push([new Uint8Array(kb), vb]);
    }
    return writeSortedPairs(pairs, out);
  }
  if (Array.isArray(v)) {
    writeHead(out, 4, v.length);
    for (let i = 0; i < v.length; i++) encodeItem(v[i], out);
    return;
  }
  if (typeof v === "object") {
    if (v.constructor?.name === "SecretRef") { writeHead(out, 6, 40965); return encodeItem(v.keyName, out); }
    if (typeof v.$tag === "number") {
      writeHead(out, 6, v.$tag);
      if ("payload" in v && Object.keys(v).length === 2) return encodeItem(v.payload, out);
      const rest = Object.create(null);
      for (const k of Object.keys(v)) if (k !== "$tag") rest[k] = v[k];
      return encodeItem(rest, out);
    }
    const pairs = [];
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) fail("FORBIDDEN_KEY", k);
      const desc = Object.getOwnPropertyDescriptor(v, k);
      if (!desc || !("value" in desc)) fail("ACCESSOR_FORBIDDEN", k);
      const kb = []; encodeItem(k, kb);
      const vb = []; encodeItem(desc.value, vb);
      pairs.push([new Uint8Array(kb), vb]);
    }
    return writeSortedPairs(pairs, out);
  }
  fail("UNSUPPORTED_TYPE", typeof v);
}

export function encode(value, opts = {}) {
  const cbor = [];
  encodeItem(value, cbor);
  const flags = (opts.spillover ? FLAG_SPILLOVER : 0) | (opts.cycles ? FLAG_CYCLES : 0);
  const out = new Uint8Array(4 + cbor.length);
  out[0] = 0x50; out[1] = 0x43; out[2] = 0x01; out[3] = flags;
  out.set(cbor, 4);
  return out;
}

export function decode(rawBytes, profileName, opts = {}) {
  const lim = PROFILES[profileName];
  if (!lim) fail("MISSING_PROFILE", "profile required");
  if (rawBytes.length > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", rawBytes.length);
  if (rawBytes.length < 4) fail("UNEXPECTED_EOF", "header");
  if (rawBytes[0] !== 0x50 || rawBytes[1] !== 0x43 || rawBytes[2] !== 0x01) fail("BAD_MAGIC", "magic");
  const flags = rawBytes[3];
  if ((flags & 0xf8) !== 0) fail("BAD_FLAGS", flags);
  if ((flags & FLAG_DEFLATE) && !lim.allowDeflate) fail("DEFLATE_FORBIDDEN", "deflate");
  if ((flags & FLAG_CYCLES) && !lim.allowCycles) fail("CYCLES_FORBIDDEN", "cycles");

  let body = rawBytes.subarray(4);
  if (flags & FLAG_DEFLATE) {
    if (typeof opts.inflateRaw !== "function") fail("INFLATER_REQUIRED", "inflateRaw");
    body = opts.inflateRaw(body, lim.maxDecompressedBytes);
    if (body.length > lim.maxDecompressedBytes) fail("DECOMPRESS_LIMIT_EXCEEDED", body.length);
  }

  let pos = 0;
  let nodes = 0;
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const shared = [];
  const need = (n, tag) => { if (pos + n > body.length) fail("UNEXPECTED_EOF", tag); };

  function readArg(ai) {
    if (ai < 24) return ai;
    if (ai === 24) { need(1, "u8"); const v = body[pos++]; if (v < 24) fail("NON_CANONICAL_INT", "u8"); return v; }
    if (ai === 25) { need(2, "u16"); const v = dv.getUint16(pos, false); pos += 2; if (v < 256) fail("NON_CANONICAL_INT", "u16"); return v; }
    if (ai === 26) { need(4, "u32"); const v = dv.getUint32(pos, false); pos += 4; if (v < 65536) fail("NON_CANONICAL_INT", "u32"); return v; }
    if (ai === 27) { need(8, "u64"); const hi = dv.getUint32(pos, false); const lo = dv.getUint32(pos + 4, false); pos += 8; if (!hi) fail("NON_CANONICAL_INT", "u64"); return Number((BigInt(hi) << 32n) | BigInt(lo)); }
    if (ai === 31) fail("INDEFINITE_LENGTH", "indef");
    fail("INVALID_AI", ai);
  }

  function decodePairs(len, depth, onEntry) {
    let prev = null;
    for (let i = 0; i < len; i++) {
      const ks = pos;
      const k = item(depth + 1);
      const kb = body.subarray(ks, pos);
      if (prev) {
        const c = compareCdeKeyBytes(prev, kb);
        if (c === 0) fail("DUPLICATE_KEY", k);
        if (c > 0) fail("NON_CANONICAL_MAP_ORDER", k);
      }
      prev = kb;
      onEntry(k, item(depth + 1));
    }
  }

  function item(depth, sharedSlot = -1) {
    if (depth > lim.maxDepth) fail("MAX_DEPTH_EXCEEDED", depth);
    if (++nodes > lim.maxNodes) fail("MAX_NODES_EXCEEDED", nodes);
    need(1, "item");
    const b = body[pos++];
    const mt = b >> 5;
    const ai = b & 0x1f;
    if (mt === 0) return readArg(ai);
    if (mt === 1) return -1 - readArg(ai);
    if (mt === 2) { const len = readArg(ai); need(len, "bstr"); const out = body.slice(pos, pos + len); pos += len; return out; }
    if (mt === 3) { const len = readArg(ai); need(len, "tstr"); const s = UTF8_DEC.decode(body.subarray(pos, pos + len)); pos += len; return s; }
    if (mt === 4) {
      const len = readArg(ai);
      if (len > body.length - pos) fail("UNEXPECTED_EOF", "arr");
      const arr = [];
      if (sharedSlot >= 0) shared[sharedSlot] = arr;
      for (let i = 0; i < len; i++) arr.push(item(depth + 1));
      return arr;
    }
    if (mt === 5) {
      const len = readArg(ai);
      if (len * 2 > body.length - pos) fail("UNEXPECTED_EOF", "map");
      const obj = {};
      if (sharedSlot >= 0) shared[sharedSlot] = obj;
      decodePairs(len, depth, (k, v) => {
        if (typeof k === "string" && FORBIDDEN_KEYS.has(k)) fail("FORBIDDEN_KEY", k);
        Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
      });
      return obj;
    }
    if (mt === 6) {
      const tag = readArg(ai);
      if (INTERNAL_TAGS.has(tag) && !lim.allowInternalTags) fail("FORBIDDEN_TAG", tag);
      if (tag === 28) {
        if (!lim.allowCycles) fail("CYCLES_FORBIDDEN", 28);
        const slot = shared.length; shared.push(undefined);
        const val = item(depth + 1, slot); shared[slot] = val;
        return val;
      }
      if (tag === 29) {
        if (!lim.allowCycles) fail("CYCLES_FORBIDDEN", 29);
        const idx = item(depth + 1);
        if (!Number.isInteger(idx) || idx < 0 || idx >= shared.length || shared[idx] === undefined) fail("INVALID_SHARED_REF", idx);
        return shared[idx];
      }
      if (tag === 40961) {
        need(1, "40961");
        const mb = body[pos++];
        if ((mb >> 5) !== 5) fail("BAD_TAG_PAYLOAD", 40961);
        const m = new Map();
        decodePairs(readArg(mb & 0x1f), depth, (k, v) => m.set(k, v));
        return m;
      }
      const payload = item(depth + 1);
      if (tag === 1) return new Date(payload);
      if (tag === 2 || tag === 3) {
        let n = 0n;
        for (let i = 0; i < payload.length; i++) n = (n << 8n) | BigInt(payload[i]);
        return tag === 2 ? n : -1n - n;
      }
      if (tag === 35) return new RegExp(payload[0], payload[1]);
      return { $tag: tag, payload };
    }
    if (mt === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
      if (ai === 25) { need(2, "f16"); const v = decodeHalfFloat(dv.getUint16(pos, false)); pos += 2; return v; }
      if (ai === 26) { need(4, "f32"); const v = dv.getFloat32(pos, false); pos += 4; return v; }
      if (ai === 27) { need(8, "f64"); const v = dv.getFloat64(pos, false); pos += 8; return v; }
      fail("INVALID_SIMPLE", ai);
    }
  }

  const root = item(0);
  if (pos !== body.length) fail("TRAILING_BYTES", body.length - pos);
  return root;
}

/** Lossy safe-coercion for Error.cause (max depth 5, ADR-0007). */
export function coerceErrorCause(err, depth = 0) {
  if (err == null || depth >= 5) return undefined;
  const out = { name: typeof err?.name === "string" ? err.name : "Error", message: typeof err?.message === "string" ? err.message : String(err) };
  if (typeof err?.code === "string") out.code = err.code;
  if (typeof err?.status === "number") out.status = err.status;
  if (depth + 1 < 5 && err?.cause !== undefined) {
    const inner = coerceErrorCause(err.cause, depth + 1);
    if (inner !== undefined) out.cause = inner;
  }
  return out;
}
