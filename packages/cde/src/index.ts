// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/cde - Zero-dependency, zero-eval Premier-CDE codec (RFC 8949 §4.2 canonical in the wire profiles)

export type DecodeProfileName = "WIRE_EXTERNAL" | "WIRE_SANDBOX" | "STORAGE_LOCAL";

export const MAGIC = new Uint8Array([0x50, 0x43, 0x01]);
export const FLAG_DEFLATE = 1, FLAG_SPILLOVER = 2, FLAG_CYCLES = 4;
/** Brand for tagged values: only an object with a method under this symbol is written as a CBOR tag. JSON and decoded bytes cannot carry a symbol key. */
export const CDE_TAG: unique symbol = Symbol.for("premier.cde.tag") as never;

const F = Object.freeze;
// sorted: canonical key order and no shared references (wire); otherwise insertion order is kept (storage)
const mkP = (d: boolean, c: boolean, i: boolean, m: number, md: number, mdec = m) =>
  F({ allowDeflate: d, allowCycles: c, allowInternalTags: i, sorted: !c, maxBytes: m, maxDecompressedBytes: mdec, maxDepth: md, maxNodes: 1e5, maxBignumBytes: 4096 });
type Lim = ReturnType<typeof mkP>;

export const DEFAULT_INLINE_COMPRESS_THRESHOLD = 4_096;
export const DEFAULT_COMPRESS_KEEP_RATIO = 0.9;
export const DEFAULT_SPILLOVER_COMPRESSED_THRESHOLD = 524_288;
export const DEFAULT_SPILLOVER_RAW_THRESHOLD = 4_194_304;

export const PROFILES = F({
  WIRE_EXTERNAL: mkP(false, false, false, 262144, 32),
  WIRE_SANDBOX: mkP(true, false, false, 4194304, 64),
  // Keep inline checkpoints comfortably under Cloudflare Durable Object SQLite's 2 MiB row/BLOB cap,
  // while bounding streaming inflate at 4 MiB (ADR-0007 / ADR-0021 zip-bomb ceiling).
  STORAGE_LOCAL: mkP(true, true, true, 1_500_000, 64, DEFAULT_SPILLOVER_RAW_THRESHOLD),
});

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INT_TAGS = new Set([40963, 40965, 40966, 40967]);
// Registry tags carried as opaque Tagged values; every other tag is built in or rejected.
const OPAQUE = new Set([40962, 40963, 40964, 40965, 40966, 40967]);
const PRIM: readonly unknown[] = [false, true, null, undefined];
const WIRE_SYM = Symbol.for("premier.wire");
// ignoreBOM: a leading U+FEFF is data and must survive the round trip
const TE = new TextEncoder(), TD = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const charCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt) as (s: string, i: number) => number;
const fromCharCode = String.fromCharCode;
const F9 = new Uint8Array(9), DV9 = new DataView(F9.buffer);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
const isPlain = (v: unknown): v is Record<string, unknown> => isObj(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const str = (x: unknown, d: string): string => (typeof x === "string" ? x : typeof x === "number" ? `${x}` : d);

export class CdeError extends Error {
  readonly code: string;
  constructor(c: string, m: unknown) {
    super(`PREMIER_E_CDE_${c}: ${m}`);
    this.name = "CdeError";
    this.code = `PREMIER_E_CDE_${c}`;
  }
}

// m must be a number or a string the codec made: a decoded value can throw when stringified
function fail(c: string, m: number | string = 0): never { throw new CdeError(c, m); }

/** A CBOR-tagged value the codec carries without interpreting it (SecretRef, SealedRef, an unresolved RegisteredError, ...). */
export class Tagged {
  readonly tag: number;
  readonly payload: unknown;
  constructor(tag: number, payload: unknown) {
    this.tag = tag;
    this.payload = payload;
    F(this);
  }
  [CDE_TAG](): [number, unknown] { return [this.tag, this.payload]; }
}
F(Tagged.prototype);

/** `[tag, payload]` of a branded value (a `Tagged`, or any class with a `CDE_TAG` method), else null. */
export function tagOf(v: unknown): [number, unknown] | null {
  const f = isObj(v) ? (v as { [CDE_TAG]?: unknown })[CDE_TAG] : 0;
  return typeof f === "function" ? f.call(v) : null;
}

export function compareCdeKeyBytes(a: Uint8Array, b: Uint8Array): number {
  let d = a.length - b.length;
  for (let i = 0; !d && i < a.length; i++) d = a[i] - b[i];
  return d;
}
const kCmp = (a: Uint8Array[], b: Uint8Array[]) => compareCdeKeyBytes(a[0], b[0]);

/** Write a short ASCII CBOR text item into scratch space. Returns the next
 * offset or -1 for insufficient space, non-ASCII or a length above 255.
 * On failure discard any partial bytes starting at the supplied offset. */
export function writeCdeAscii(buf: Uint8Array, pos: number, text: string): number {
  const n = text.length;
  if (n >= 256 || !Number.isSafeInteger(pos) || pos < 0 || pos + n + (n < 24 ? 1 : 2) > buf.length) return -1;
  if (n < 24) buf[pos++] = 0x60 + n;
  else { buf[pos++] = 0x78; buf[pos++] = n; }
  for (let i = 0; i < n; i++) {
    const c = charCodeAt(text, i);
    if (c > 127) return -1;
    buf[pos++] = c;
  }
  return pos;
}

function byteLimit(n: number, min = 4): number {
  return Number.isSafeInteger(n) && n >= min ? n : fail("BAD_MAX_BYTES", `${n}`);
}

function prof(p: DecodeProfileName, mb?: number, mdec?: number): Lim {
  const l = Object.hasOwn(PROFILES, p) ? PROFILES[p] : fail("MISSING_PROFILE", `${p}`);
  // Only STORAGE_LOCAL can be raised (spilled checkpoints); the wire profiles never relax their caps.
  if (p !== "STORAGE_LOCAL" || (mb === undefined && mdec === undefined)) return l;
  const maxBytes = mb === undefined ? l.maxBytes : byteLimit(mb);
  const maxDecompressedBytes = mdec === undefined ? maxBytes : byteLimit(mdec);
  if (maxBytes === l.maxBytes && maxDecompressedBytes === l.maxDecompressedBytes) return l;
  return { ...l, maxBytes, maxDecompressedBytes };
}

// Called once per CBOR item at the same points by encode and decode, so both sides count depth and nodes identically.
const mkTick = (lim: Lim) => {
  let n = 0;
  return (d: number): void => {
    if (d > lim.maxDepth) fail("MAX_DEPTH_EXCEEDED", d);
    if (++n > lim.maxNodes) fail("MAX_NODES_EXCEEDED", n);
  };
};

// Shared by encode and decode so the encoder cannot write an opaque tag its own decoder refuses.
function chkTag(tag: number, p: unknown, lim: Lim, root: boolean): void {
  if (!OPAQUE.has(tag)) fail("UNSUPPORTED_TAG", `${tag}`);
  if (INT_TAGS.has(tag) && !lim.allowInternalTags) fail("FORBIDDEN_TAG", tag);
  if (tag === 40966 && !root) fail("FORBIDDEN_NESTED_SPILLOVER");
  // SecretRef is { keyName }; a bare key name is what earlier builds stored and must stay readable.
  const ref = typeof p === "string" || (isPlain(p) && typeof p.keyName === "string" && Object.keys(p).length === 1);
  if (tag === 40962 ? !isPlain(p) : tag === 40965 && !ref) fail("BAD_TAG_PAYLOAD", tag);
}

// Shortest exact IEEE-754 form of a number that is not a safe integer. Decode re-runs it to reject non-canonical floats.
function flt(v: number): Uint8Array {
  let n = 3;
  F9[0] = 0xf9; F9[1] = 0x7e; F9[2] = 0;
  if (Number.isNaN(v)) return F9.subarray(0, n);
  if (Math.fround(v) !== v) { F9[0] = 0xfb; DV9.setFloat64(1, v); return F9; }
  DV9.setFloat32(1, v);
  const x = DV9.getUint32(1), e = ((x >>> 23) & 255) - 127, sub = e < -14, m = (x & 0x7fffff) | (sub ? 0x800000 : 0), sh = sub ? -1 - e : 13;
  // binary16 holds exponents -14..15 as normals and -24..-15 as subnormals, if no mantissa bit is lost
  const h = e === 128 ? (x >>> 16) & 0xfc00 : e >= -24 && e <= 15 && !(m & ((1 << sh) - 1)) ? ((x >>> 16) & 0x8000) | (sub ? 0 : (e + 15) << 10) | (m >>> sh) : -1;
  if (h < 0) { F9[0] = 0xfa; n = 5; } else { F9[1] = h >>> 8; F9[2] = h; }
  return F9.subarray(0, n);
}

const MAX_BIGNUM = 1n << 32768n;

function leafTag(v: Record<string, unknown>): [number, unknown] | null {
  try {
    if (v instanceof Date) return [1, v.getTime()];
    if (v instanceof RegExp) return [35, [v.source, v.flags]];
    if (v instanceof URL) return [40968, v.href];
    if (v instanceof Error) {
      const e = v.cause;
      const rawErrs = (v as { errors?: unknown }).errors;
      const errs = Array.isArray(rawErrs)
        ? rawErrs.slice(0, 64).map((sub) =>
            isObj(sub)
              ? {
                  name: str(sub.name, "Error"),
                  message: str(sub.message, ""),
                  ...(typeof sub.code === "string" ? { code: sub.code } : {}),
                }
              : { name: "Error", message: str(sub, "") },
          )
        : undefined;
      return [40962, {
        code: (v as { code?: unknown }).code ?? v.name,
        name: v.name,
        message: v.message,
        ...(isObj(e) ? { cause: { name: str(e.name, "Error"), message: str(e.message, "") } } : {}),
        ...(errs ? { errors: errs } : {}),
      }];
    }
  } catch (e) {
    if (e instanceof CdeError) throw e;
    fail("BAD_TAG_PAYLOAD", v instanceof Error ? 40962 : 0);
  }
  return null;
}

/** `maxBytes` overrides the byte cap of STORAGE_LOCAL only; the wire profiles ignore it. */
export interface EncodeOptions {
  isProxy?: (v: unknown) => boolean;
  maxBytes?: number;
  /** On successful STORAGE_LOCAL encoding, optionally return detached bytes
   * for an embedded record. Unsupported or shared graphs yield undefined. */
  capture?: { target: object; bytes?: Uint8Array };
}
export interface EncodeFramedOptions extends EncodeOptions {
  /** Set `false` to skip inline deflate-raw compression. Default: true for profiles allowing deflate. */
  compress?: boolean;
  /** Minimum raw CBOR payload size before attempting deflate-raw (default 4_096 bytes). */
  compressThreshold?: number;
  /** Keep compressed bytes only if `compressed.length < raw.length * keepRatio` (default 0.90). */
  keepRatio?: number;
}
export interface DecodeOptions {
  inflateRaw?: (buf: Uint8Array, maxBytes: number) => Uint8Array;
  resolveError?: (code: string, name: string, message: string, cause?: unknown) => Error;
  maxBytes?: number;
  maxDecompressedBytes?: number;
}

export function encode(value: unknown, profile: DecodeProfileName, opts: EncodeOptions = {}): Uint8Array {
  const lim = prof(profile, opts.maxBytes), tick = mkTick(lim), tick1 = mkTick(lim);
  // Small checkpoints often contain neither tags nor shared references.
  let tags: Map<object, [number, unknown]> | undefined;
  let ids: Map<object, number> | undefined;
  let inTag: Set<object> | undefined;
  // What pass 1 found each object to be, and its entries or bytes as read then: pass 2 dispatches on this kind and
  // writes these, and never runs a getter, iterator or instanceof check on the live value again.
  type Snapshot = { k: "arr" | "set" | "map" | "obj"; es: unknown[]; refs: number } | { k: "u8"; b: Uint8Array };
  // Keep the common single-record case free of lookup tables. Reference
  // counts live with the descriptor snapshot, including on a back-edge.
  let root: Snapshot | undefined, snap: Map<object, Snapshot> | undefined;
  function remember(v: object, entry: Snapshot) {
    if (v === value) root = entry;
    else (snap ??= new Map()).set(v, entry);
  }
  let buf: Uint8Array, pos = 4;

  function entries(v: Record<string, unknown>): unknown[] {
    if (!isPlain(v) || Object.getOwnPropertySymbols(v).length) fail("UNSUPPORTED_TYPE", Object.prototype.toString.call(v));
    return Object.keys(v).map((k) => {
      if (BAD_KEYS.has(k)) fail("FORBIDDEN_KEY", k);
      const pd = Object.getOwnPropertyDescriptor(v, k);
      if (!pd || !("value" in pd)) fail("ACCESSOR_FORBIDDEN", k);
      return [k, pd.value];
    });
  }

  // Pass 1: safety checks and reference counts. Its depth and node counts never exceed pass 2's; here they only bound the work.
  function scan(v: unknown, d: number): void {
    tick1(d);
    if (!isObj(v)) return;
    if (opts.isProxy?.(v)) fail("PROXY_FORBIDDEN");
    if (WIRE_SYM in v) fail("SECRET_FORBIDDEN");
    let s = v === value ? root : snap?.get(v), lt = tags?.get(v);
    if (s?.k === "u8") return;
    // A value reached twice (a DAG) runs its tag getter or extractor once.
    if (!s && !lt) {
      if (v instanceof Uint8Array) { remember(v, { k: "u8", b: Uint8Array.prototype.slice.call(v) }); return; }
      let bt: [number, unknown] | null = null;
      try { bt = tagOf(v); } catch (e) { if (e instanceof CdeError) throw e; fail("BAD_TAG_PAYLOAD", 0); }
      if (bt) chkTag(bt[0], bt[1], lim, !d);
      lt = bt ?? leafTag(v) ?? undefined;
      if (lt) (tags ??= new Map()).set(v, lt);
    } else if (lt?.[0] === 40966 && d) fail("FORBIDDEN_NESTED_SPILLOVER");
    // cached so pass 2 writes exactly the payload that was checked here
    if (lt) {
      inTag ??= new Set();
      if (inTag.has(v)) fail("CYCLES_FORBIDDEN");
      inTag.add(v);
      try { scan(lt[1], d + 1); } finally { inTag.delete(v); }
      return;
    }
    if (s) {
      if (s.refs++) {
        if (lim.sorted) fail("CYCLES_FORBIDDEN");
        return;
      }
      // wire DAG: seen on another path, so walk what was read then
      for (const x of s.es) if (s.k === "arr" || s.k === "set") scan(x, d + 1); else { scan((x as unknown[])[0], d + 1); scan((x as unknown[])[1], d + 1); }
    } else {
      const k = Array.isArray(v) ? "arr" : v instanceof Set ? "set" : v instanceof Map ? "map" : "obj";
      const es: unknown[] = k === "obj" ? entries(v) : [];
      s = { k, es, refs: 1 };
      remember(v, s);
      // Arrays, Sets and Maps are read one item at a time as each is checked, so a huge sparse length or an endless
      // iterator hits the node limit, not memory.
      if (k === "arr") for (let i = 0; i < (v as unknown as unknown[]).length; i++) {
        const pd = Object.getOwnPropertyDescriptor(v, i);
        if (pd && !("value" in pd)) fail("ACCESSOR_FORBIDDEN", i);
        es.push(pd?.value); // a hole reads as undefined
        scan(pd?.value, d + 1);
      }
      else if (k === "obj") for (let i = 0; i < es.length; i++) {
        tick1(d + 1); // Object.keys only returns strings.
        const field = (es[i] as unknown[])[1];
        if (isObj(field)) scan(field, d + 1);
        else tick1(d + 1);
      }
      else try {
        for (const e of v as unknown as Iterable<unknown>) {
          if (k === "set") { es.push(e); scan(e, d + 1); continue; }
          if (!Array.isArray(e)) fail("UNSUPPORTED_TYPE", "Map entry");
          const kv = [e[0], e[1]];
          es.push(kv); scan(kv[0], d + 1); scan(kv[1], d + 1);
        }
      } catch (e) {
        // a Set or Map that is not one underneath (a bare prototype object, say) throws a TypeError
        if (e instanceof CdeError) throw e;
        fail("UNSUPPORTED_TYPE", k === "set" ? "Set" : "Map");
      }
    }
    // Wire counts only the current path. A shared value is written twice.
    if (lim.sorted) s.refs = 0;
  }

  const room = (n: number): void => {
    // Leave space for trailing checkpoint fields after a large string or byte
    // array. Growing to exactly pos + n copies the entire field again as
    // soon as the encoder sees the next key.
    if (pos + n > buf.length) { const b = new Uint8Array(Math.max(buf.length * 2, pos + n + 512)); b.set(buf); buf = b; }
  };
  const put = (b: Uint8Array): void => {
    if (pos + b.length > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", pos + b.length);
    room(b.length); buf.set(b, pos); pos += b.length;
  };
  const u32 = (x: number): void => { for (let s = 24; s >= 0; s -= 8) buf[pos++] = x >>> s; };
  function head(mt: number, n: number): void {
    room(9);
    const p = mt << 5;
    if (n < 24) buf[pos++] = p | n;
    else if (n < 256) { buf[pos++] = p | 24; buf[pos++] = n; }
    else if (n < 65536) { buf[pos++] = p | 25; buf[pos++] = n >>> 8; buf[pos++] = n; }
    else if (n < 4294967296) { buf[pos++] = p | 26; u32(n); }
    else { buf[pos++] = p | 27; u32(Math.floor(n / 4294967296)); u32(n); }
  }

  // STORAGE_LOCAL preserves entry order. Without reference tags an embedded
  // record encodes identically on its own, apart from the four-byte header.
  const capture = opts.capture, target = capture?.target;
  let from = 0, to = 0;
  // Pass 2: emission.
  function w(v: unknown, d: number): void {
    tick(d);
    if (typeof v === "number") {
      if (Number.isSafeInteger(v)) head(v < 0 ? 1 : 0, v < 0 ? -1 - v : v);
      else put(flt(v));
      return;
    }
    if (typeof v === "bigint") {
      const mag = v < 0n ? -1n - v : v;
      const limit = lim.maxBignumBytes === 4096 ? MAX_BIGNUM : 1n << BigInt(lim.maxBignumBytes * 8);
      if (mag >= limit) fail("MAX_BIGNUM_EXCEEDED", lim.maxBignumBytes + 1);
      let h = mag.toString(16);
      h = h === "0" ? "" : h.length & 1 ? "0" + h : h;
      const b = new Uint8Array(h.length / 2);
      for (let i = 0; i < b.length; i++) b[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
      head(6, v < 0n ? 3 : 2);
      tick(d + 1); head(2, b.length); put(b); return;
    }
    if (typeof v === "string") {
      if (v.length > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", v.length);
      // ASCII keys and identifiers fit one or two CBOR header bytes. Leave pos untouched on a
      // non-ASCII code unit so the full UTF-8 writer overwrites the prefix.
      if (v.length < 256) {
        room(v.length + 2);
        const end = writeCdeAscii(buf, pos, v);
        if (end >= 0) {
          pos = end;
          if (pos > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", pos);
          return;
        }
      }
      if (!v.isWellFormed()) fail("INVALID_UTF8");
      const b = TE.encode(v);
      head(3, b.length); put(b); return;
    }
    if (!isObj(v)) {
      const pi = PRIM.indexOf(v);
      if (pi < 0) fail("UNSUPPORTED_TYPE", typeof v);
      room(1); buf[pos++] = 0xf4 + pi; return;
    }
    const lt = tags?.get(v), sn = v === value ? root : snap?.get(v);
    if (lt) { head(6, lt[0]); return w(lt[1], d + 1); }
    if (!sn) return fail("UNSUPPORTED_TYPE", "unscanned");
    if (sn.k === "u8") { head(2, sn.b.length); put(sn.b); return; }
    if (sn.refs > 1) {
      ids ??= new Map();
      const id = ids.get(v);
      if (id !== undefined) { head(6, 29); return w(id, d + 1); }
      ids.set(v, ids.size); head(6, 28); tick(++d);
    }
    if (sn.k === "arr") { head(4, sn.es.length); for (const x of sn.es) w(x, d + 1); return; }
    const set = sn.k === "set";
    if (sn.k !== "obj") { head(6, set ? 40960 : 40961); tick(++d); }
    const es = (set ? sn.es.map((x) => [x]) : sn.es) as unknown[][];
    const at = pos;
    head(set ? 4 : 5, es.length);
    if (!lim.sorted) {
      for (let i = 0; i < es.length; i++) {
        w(es[i][0], d + 1);
        if (!set) w(es[i][1], d + 1);
      }
      if (v === target && sn.k === "obj") { from = at; to = pos; }
      return;
    }
    const start = pos, offs: number[][] = [];
    for (const e of es) {
      const s = pos;
      w(e[0], d + 1);
      const ke = pos;
      if (!set) w(e[1], d + 1);
      offs.push([s - start, ke - start, pos - start]);
    }
    // Wire: each entry was encoded once above; put the entries in canonical key order.
    const seg = buf.slice(start, pos), ps = offs.map(([s, ke, e]) => [seg.subarray(s, ke), seg.subarray(s, e)]).sort(kCmp);
    pos = start;
    ps.forEach((p, i) => {
      if (i && !kCmp(ps[i - 1], p)) fail("DUPLICATE_KEY");
      buf.set(p[1], pos); pos += p[1].length;
    });
  }

  scan(value, 0);
  // Wider checkpoint records usually carry a plan hash, scope and frame.
  // Avoid repeated growth while keeping tiny event buffers on the small path.
  buf = new Uint8Array(root?.k === "obj" && root.es.length > 4 ? 512 : 64);
  w(value, 0);
  if (pos > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", pos);
  buf.set(MAGIC);
  buf[3] = (tags?.get(value as object)?.[0] === 40966 ? FLAG_SPILLOVER : 0) | (ids?.size ? FLAG_CYCLES : 0);
  if (capture) {
    const bytes = to && !buf[3] ? buf.slice(from - 4, to) : undefined;
    if (bytes) bytes.set(buf.subarray(0, 4));
    capture.bytes = bytes;
  }
  return buf.slice(0, pos);
}

function ascii(bytes: Uint8Array, pos: number, n: number): string | null {
  let s = "";
  for (let end = pos + n; pos < end; pos++) {
    const c = bytes[pos];
    if (c > 127) return null;
    s += fromCharCode(c);
  }
  return s;
}

// A multibyte character only needs the UTF-8 decoder for its own string.
// Keep the same fatal decoder and BOM handling on both read paths.
function utf8(bytes: Uint8Array, pos: number, n: number): string | null {
  if (n < 24) {
    const s = ascii(bytes, pos, n);
    if (s !== null) return s;
  }
  try { return TD.decode(bytes.subarray(pos, pos + n)); } catch { return null; }
}

// Small unflagged checkpoints often contain only records, strings, simple
// values and uint32 counters. Bound depth explicitly and nodes by the 512-byte frame. Leave
// other shapes and all diagnostics to the general decoder.
function smallRecord(bytes: Uint8Array): unknown {
  let pos = 4;
  function text(b: number): string | null {
    const n = b === 0x78 ? bytes[pos++] : b - 0x60;
    if (!(b >= 0x60 && b <= 0x78 && pos + n <= bytes.length)) return null;
    if (b === 0x78 && n < 24) return null;
    const s = utf8(bytes, pos, n);
    pos += n;
    return s;
  }
  function read(depth: number): unknown {
    const b = bytes[pos++];
    if (b < 24) return b;
    if (b <= 26) {
      const width = 1 << (b - 24);
      let n = 0;
      for (let end = pos + width; pos < end; pos++) n = n * 256 + bytes[pos];
      return n >= (width === 1 ? 24 : width === 2 ? 256 : 65536) ? n : null;
    }
    if (b < 0xa0) return text(b);
    if (!(b < 0xb8) || depth > 5) return null;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < b - 0xa0; i++) {
      const key = text(bytes[pos++]);
      if (key === null || BAD_KEYS.has(key) || key in out) return null;
      // Consume simple values here so CBOR null never collides with read's
      // fallback marker. Only the four single-byte forms are canonical.
      const next = bytes[pos];
      if (next >= 0xf4 && next <= 0xf7) {
        pos++;
        out[key] = PRIM[next - 0xf4];
      } else {
        const value = read(depth + 1);
        if (value === null) return null;
        out[key] = value;
      }
    }
    return out;
  }
  const value = read(0);
  return pos === bytes.length ? value : null;
}

export function decode(
  raw: Uint8Array,
  profile: DecodeProfileName,
  opts: DecodeOptions = {},
): unknown {
  const lim = prof(profile, opts.maxBytes, opts.maxDecompressedBytes);
  if (raw.length > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", raw.length);
  if (raw.length < 4) fail("UNEXPECTED_EOF", 4);
  if (raw[0] !== MAGIC[0] || raw[1] !== MAGIC[1] || raw[2] !== MAGIC[2]) fail("BAD_MAGIC");
  const fl = raw[3];
  if (!fl && !lim.sorted && raw.length <= 512 && raw[4] >= 0xa0 && raw[4] < 0xb8 && !(CDE_TAG in Object.prototype)) {
    const record = smallRecord(raw);
    if (record !== null) return record;
  }
  const tick = mkTick(lim);
  if (fl & 0xf8 || (fl & 3) === 3) fail("BAD_FLAGS", fl);
  if ((fl & 1) && !lim.allowDeflate) fail("DEFLATE_FORBIDDEN");
  if ((fl & 4) && !lim.allowCycles) fail("CYCLES_FORBIDDEN");
  let body = raw.subarray(4);
  if (fl & 1) {
    const inflate = opts.inflateRaw;
    if (typeof inflate !== "function") fail("INFLATER_REQUIRED");
    // A bounded inflater reports its own overflow as a CdeError, which passes through.
    try { body = inflate(body, lim.maxDecompressedBytes); } catch (e) { if (e instanceof CdeError) throw e; fail("DECOMPRESS_FAILED"); }
    if (body.length > lim.maxDecompressedBytes) fail("DECOMPRESS_LIMIT_EXCEEDED", body.length);
  }
  let pos = 0;
  let view: DataView | undefined;
  // Short strings and counters need no multibyte numeric reads.
  const dv = () => view ??= new DataView(body.buffer, body.byteOffset, body.byteLength);
  const sh: unknown[] = [];
  const need = (n: number): void => { if (pos + n > body.length) fail("UNEXPECTED_EOF", n); };

  function rArg(ai: number): number {
    if (ai < 24) return ai;
    if (ai === 31 || ai > 27) fail(ai === 31 ? "INDEFINITE_LENGTH" : "INVALID_AI", ai);
    const sz = 1 << (ai - 24); need(sz);
    let v = sz === 1 ? body[pos] : sz === 2 ? dv().getUint16(pos, false) : sz === 4 ? dv().getUint32(pos, false) : 0;
    if (sz === 8) { const hi = dv().getUint32(pos, false); if (!hi) fail("NON_CANONICAL_INT", ai); v = hi * 4294967296 + dv().getUint32(pos + 4, false); }
    pos += sz;
    if (sz < 8 && v < [24, 256, 0, 65536][sz - 1]) fail("NON_CANONICAL_INT", ai);
    return v;
  }

  // Reads n Set elements (kv false) or map entries. The wire profiles require ascending key bytes; storage accepts any order.
  function each(n: number, kv: boolean, d: number, fn: (k: unknown, v: unknown) => void): void {
    if (n * (kv ? 2 : 1) > body.length - pos) fail("UNEXPECTED_EOF", n);
    let prev: Uint8Array | null = null;
    for (let i = 0; i < n; i++) {
      const ks = pos, k = it(d);
      if (lim.sorted) {
        const kb = body.subarray(ks, pos);
        if (prev) { const c = compareCdeKeyBytes(prev, kb); if (c >= 0) fail(c ? "NON_CANONICAL_MAP_ORDER" : "DUPLICATE_KEY", ks); }
        prev = kb;
      }
      fn(k, kv ? it(d) : 0);
    }
  }

  function it(d: number, slot = -1): unknown {
    tick(d); need(1);
    const st = pos, b = body[pos++], mt = b >> 5, ai = b & 31;
    const reg = <T>(x: T): T => (slot >= 0 && (sh[slot] = x), x);
    if (mt < 2) { const n = rArg(ai), v = mt ? -1 - n : n; return Number.isSafeInteger(v) ? v : fail("UNSAFE_INTEGER", st); }
    if (mt < 4) {
      const n = rArg(ai); need(n);
      // Buffer.slice() aliases the transport's memory. Always copy byte strings.
      if (mt === 2) return new Uint8Array(body.subarray(pos, pos += n));
      const text = utf8(body, pos, n);
      pos += n;
      return text ?? fail("INVALID_UTF8", st);
    }
    if (mt === 4) { const n = rArg(ai); if (n > body.length - pos) fail("UNEXPECTED_EOF", n); const a = reg<unknown[]>([]); for (let i = 0; i < n; i++) a.push(it(d + 1)); return a; }
    if (mt === 5) {
      const obj = reg<Record<string, unknown>>({});
      each(rArg(ai), true, d + 1, (k, v) => {
        if (typeof k !== "string") fail("NON_STRING_OBJECT_KEY", st);
        if (BAD_KEYS.has(k)) fail("FORBIDDEN_KEY", k);
        if (Object.hasOwn(obj, k)) fail("DUPLICATE_KEY", k);
        // Never invoke an inherited setter, including on a modified prototype.
        if (k in obj) Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
        else obj[k] = v;
      });
      return obj;
    }
    if (mt === 6) {
      const tag = rArg(ai);
      if (tag === 28 || tag === 29) {
        if (!lim.allowCycles) fail("CYCLES_FORBIDDEN", tag);
        // Tag 28 wraps a container only; the container registers itself in its slot before its children are read.
        if (tag === 28) { const i = sh.push(undefined) - 1, x = it(d + 1, i); return isObj(x) && sh[i] === x ? x : fail("INVALID_SHARED_REF", st); }
        const i = it(d + 1);
        return typeof i === "number" && sh[i] !== undefined ? sh[i] : fail("INVALID_SHARED_REF", st);
      }
      if (tag === 40960 || tag === 40961) {
        tick(d + 1); need(1);
        const mb = body[pos++], set = tag === 40960;
        if (mb >> 5 !== (set ? 4 : 5)) fail("BAD_TAG_PAYLOAD", tag);
        const c = reg<{ has(k: unknown): boolean; add?(k: unknown): unknown; set?(k: unknown, v: unknown): unknown }>(set ? new Set() : new Map());
        each(rArg(mb & 31), !set, d + 2, (k, v) => {
          if (c.has(k)) fail("DUPLICATE_KEY", st);
          set ? c.add!(k) : c.set!(k, v);
        });
        return c;
      }
      const p = it(d + 1);
      if (tag === 1) return typeof p === "number" && Object.is(new Date(p).getTime(), p) ? new Date(p) : fail("BAD_TAG_PAYLOAD", tag);
      if (tag === 2 || tag === 3) {
        if (!(p instanceof Uint8Array) || p[0] === 0) fail("BAD_TAG_PAYLOAD", tag);
        if (p.length > lim.maxBignumBytes) fail("MAX_BIGNUM_EXCEEDED", p.length);
        let h = "0x0";
        for (const x of p) h += (x < 16 ? "0" : "") + x.toString(16);
        const n = BigInt(h);
        return tag === 2 ? n : -1n - n;
      }
      if (tag === 35 || tag === 40968) {
        // Accepted only if the value re-encodes to the same payload (canonical href; escaped source, sorted flags).
        try {
          if (tag === 40968) { const u = new URL(p as string); if (u.href === p) return u; }
          else if (Array.isArray(p) && p.length === 2) { const re = new RegExp(p[0], p[1]); if (re.source === p[0] && re.flags === p[1]) return re; }
        } catch { /* rejected below */ }
        fail("BAD_TAG_PAYLOAD", tag);
      }
      chkTag(tag, p, lim, !d);
      if (tag === 40962 && opts.resolveError) {
        const e = p as Record<string, unknown>;
        const err = opts.resolveError(str(e.code, str(e.name, "Error")), str(e.name, "Error"), str(e.message, ""), e.cause);
        if (Array.isArray(e.errors) && !("errors" in err)) (err as Error & { errors?: unknown }).errors = e.errors;
        return err;
      }
      return new Tagged(tag, p);
    }
    if (ai >= 20 && ai <= 23) return PRIM[ai - 20];
    if (ai >= 25 && ai <= 27) {
      const sz = 2 << (ai - 25); need(sz);
      const v = sz === 2 ? (() => { const bits = dv().getUint16(pos, false), s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 31, f = bits & 1023; return e ? (e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024)) : s * 2 ** -14 * (f / 1024); })() : sz === 4 ? dv().getFloat32(pos, false) : dv().getFloat64(pos, false);
      pos += sz;
      const c = flt(v);
      if (Number.isSafeInteger(v) || c.length !== sz + 1 || c.some((x, i) => x !== body[st + i])) fail("NON_CANONICAL_FLOAT", st);
      return v;
    }
    return fail("INVALID_SIMPLE", ai);
  }

  const root = it(0);
  if (pos !== body.length) fail("TRAILING_BYTES", body.length - pos);
  // Flags must describe the payload: spillover iff the root is a Tag 40966 pointer (which itself must not contain Tag 28);
  // cycles iff a Tag 28 was read (or on Tag 40966, FLAG_CYCLES describes the spilled payload per Wire Spec §1.3).
  const isSpill = tagOf(root)?.[0] === 40966;
  if (!(fl & 2) !== !isSpill || (isSpill ? sh.length !== 0 : !(fl & 4) !== !sh.length)) fail("FLAG_MISMATCH", fl);
  return root;
}

const STREAM_CHUNK = 16_384;

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array<ArrayBuffer>> {
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK, bytes.byteLength);
      const slice = new Uint8Array(new ArrayBuffer(end - offset));
      slice.set(bytes.subarray(offset, end));
      offset = end;
      controller.enqueue(slice);
    },
  });
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(total));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Compress raw bytes with RFC 1951 `deflate-raw` via Web CompressionStream (Node 24+ and Cloudflare workerd). */
export async function deflateRawStream(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const readable = streamFromBytes(bytes).pipeThrough(new CompressionStream("deflate-raw"));
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  return concatChunks(chunks, total);
}

/**
 * Streaming RFC 1951 `deflate-raw` inflate with an immediate byte ceiling (ADR-0007 / ADR-0021 zip-bomb defense).
 * Cancels the stream and throws `PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED` the instant output exceeds `maxBytes`.
 */
export async function inflateRawBounded(bytes: Uint8Array, maxBytes: number, beforeBuffer?: (totalBytes: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  byteLimit(maxBytes, 0);
  const readable = streamFromBytes(bytes).pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => fail("DECOMPRESS_FAILED"));
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) fail("DECOMPRESS_LIMIT_EXCEEDED", total);
      // Legacy deflate streams carry no output length. Reserve each chunk before retaining it.
      beforeBuffer?.(total);
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  return concatChunks(chunks, total);
}

/**
 * Encode `value` into a Premier-CDE envelope, applying inline `deflate-raw` compression when the raw CBOR payload
 * exceeds `compressThreshold` (default 4 KiB) and compresses below `keepRatio` (default 90%).
 * Never compresses under `WIRE_EXTERNAL` or when the root is a `Tag 40966` spillover pointer.
 */
export async function encodeFramed(
  value: unknown,
  profile: DecodeProfileName,
  opts: EncodeFramedOptions = {},
): Promise<Uint8Array> {
  const raw = encode(value, profile, opts);
  const lim = prof(profile, opts.maxBytes);
  if (!lim.allowDeflate || opts.compress === false || (raw[3] & FLAG_SPILLOVER) !== 0) return raw;
  const threshold = opts.compressThreshold ?? DEFAULT_INLINE_COMPRESS_THRESHOLD;
  const keepRatio = opts.keepRatio ?? DEFAULT_COMPRESS_KEEP_RATIO;
  const payload = raw.subarray(4);
  if (payload.byteLength <= threshold) return raw;
  const compressed = await deflateRawStream(payload);
  if (compressed.byteLength >= payload.byteLength * keepRatio) return raw;
  const out = new Uint8Array(4 + compressed.byteLength);
  out.set(MAGIC, 0);
  out[3] = raw[3] | FLAG_DEFLATE;
  out.set(compressed, 4);
  return out;
}

/**
 * Decode a Premier-CDE envelope, streaming-inflating `FLAG_DEFLATE` payloads with `inflateRawBounded` up to the
 * profile's `maxDecompressedBytes` (4 MiB on `STORAGE_LOCAL` and `WIRE_SANDBOX`; forbidden on `WIRE_EXTERNAL`).
 */
export async function decodeFramed(
  raw: Uint8Array,
  profile: DecodeProfileName,
  opts: DecodeOptions = {},
): Promise<unknown> {
  const lim = prof(profile, opts.maxBytes, opts.maxDecompressedBytes);
  if (raw.length > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", raw.length);
  if (raw.length < 4) fail("UNEXPECTED_EOF", 4);
  if (MAGIC.some((m, i) => raw[i] !== m)) fail("BAD_MAGIC");
  const fl = raw[3];
  if (fl & 0xf8 || (fl & 3) === 3) fail("BAD_FLAGS", fl);
  if ((fl & FLAG_DEFLATE) && !lim.allowDeflate) fail("DEFLATE_FORBIDDEN");
  if ((fl & FLAG_CYCLES) && !lim.allowCycles) fail("CYCLES_FORBIDDEN");
  if ((fl & FLAG_DEFLATE) && typeof opts.inflateRaw !== "function") {
    const inflated = await inflateRawBounded(raw.subarray(4), lim.maxDecompressedBytes);
    return decode(raw, profile, { ...opts, inflateRaw: () => inflated });
  }
  return decode(raw, profile, opts);
}
