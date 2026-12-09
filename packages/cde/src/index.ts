// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/cde — Zero-dependency, zero-eval RFC 8949 §4.2 Premier-CDE codec (<= 4 kB gzip)

export type DecodeProfileName = "WIRE_EXTERNAL" | "WIRE_SANDBOX" | "STORAGE_LOCAL";

export const MAGIC = new Uint8Array([0x50, 0x43, 0x01]);
export const FLAG_DEFLATE = 1, FLAG_SPILLOVER = 2, FLAG_CYCLES = 4;

const F = Object.freeze;
const mkP = (d: boolean, c: boolean, i: boolean, m: number, md: number) =>
  F({ allowDeflate: d, allowCycles: c, allowInternalTags: i, maxBytes: m, maxDecompressedBytes: m, maxDepth: md, maxNodes: 1e5 });

export const PROFILES = F({
  WIRE_EXTERNAL: mkP(false, false, false, 262144, 32),
  WIRE_SANDBOX: mkP(true, false, false, 4194304, 64),
  STORAGE_LOCAL: mkP(true, true, true, 4194304, 64),
});

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INT_TAGS = new Set([40963, 40965, 40966, 40967]);
const PRIM: readonly unknown[] = [false, true, null, undefined];
const WIRE_SYM = Symbol.for("premier.wire");
const TE = new TextEncoder(), TD = new TextDecoder("utf-8", { fatal: true });
const F8 = new Uint8Array(8), DV8 = new DataView(F8.buffer);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";

export class CdeError extends Error {
  readonly code: string;
  constructor(c: string, m: unknown) {
    super(`PREMIER_E_CDE_${c}: ${m}`);
    this.name = "CdeError";
    this.code = `PREMIER_E_CDE_${c}`;
  }
}

const fail = (c: string, m: unknown = 0): never => { throw new CdeError(c, m); };

export function compareCdeKeyBytes(a: Uint8Array, b: Uint8Array): number {
  let d = a.length - b.length;
  for (let i = 0; !d && i < a.length; i++) d = a[i] - b[i];
  return d;
}

function wH(o: number[], mt: number, n: number): void {
  const p = mt << 5;
  if (n < 24) o.push(p | n);
  else if (n < 256) o.push(p | 24, n);
  else if (n < 65536) o.push(p | 25, n >>> 8, n & 255);
  else if (n < 4294967296) o.push(p | 26, n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  else { const b = BigInt(n); o.push(p | 27); for (let s = 56n; s >= 0n; s -= 8n) o.push(Number((b >> s) & 255n)); }
}

type EncSt = { c: Map<object, number>; id: Map<object, number>; n: number; cyc: boolean; isProxy?: (v: unknown) => boolean };

function leafTag(v: Record<string, unknown>): [number, unknown] | null {
  if (v instanceof Date) return [1, v.getTime()];
  if (v instanceof RegExp) return [35, [v.source, v.flags]];
  if (v instanceof URL) return [40968, v.href];
  if (v instanceof Error) {
    const e = v.cause as Error | undefined;
    return [40962, { code: (v as { code?: string }).code ?? v.name, name: v.name, message: v.message, ...(isObj(e) ? { cause: { name: `${e.name ?? "Error"}`, message: `${e.message ?? e}` } } : {}) }];
  }
  if (v.constructor?.name === "SecretRef") return [40965, v.keyName];
  if (typeof v.$tag === "number") {
    const ks = Object.keys(v);
    if ("payload" in v && ks.length === 2) return [v.$tag, v.payload];
    const rest: Record<string, unknown> = Object.create(null);
    for (const k of ks) if (k !== "$tag") rest[k] = v[k];
    return [v.$tag, rest];
  }
  return null;
}

function scan(v: unknown, st: EncSt): void {
  if (!isObj(v)) return;
  if (st.isProxy?.(v)) fail("PROXY_FORBIDDEN");
  if (WIRE_SYM in v) fail("SECRET_FORBIDDEN");
  if (v instanceof Uint8Array || leafTag(v)) return;
  const p = st.c.get(v) ?? 0;
  st.c.set(v, p + 1);
  if (p) { st.cyc = true; return; }
  if (Array.isArray(v) || v instanceof Set) for (const x of v) scan(x, st);
  else if (v instanceof Map) for (const [k, x] of v) { scan(k, st); scan(x, st); }
  else for (const k of Object.keys(v)) {
    if (BAD_KEYS.has(k)) fail("FORBIDDEN_KEY", k);
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (!d || !("value" in d)) fail("ACCESSOR_FORBIDDEN", k);
    scan(d.value, st);
  }
}

const encB = (v: unknown, st: EncSt = { c: new Map(), id: new Map(), n: 0, cyc: false }): number[] => { const b: number[] = []; encI(v, b, st); return b; };
const kCmp = (a: [Uint8Array, unknown], b: [Uint8Array, unknown]) => compareCdeKeyBytes(a[0], b[0]);
function wMap(es: Iterable<[unknown, unknown]>, o: number[], st: EncSt): void {
  const ps = [...es].map((e) => [new Uint8Array(encB(e[0])), e] as [Uint8Array, [unknown, unknown]]).sort(kCmp);
  wH(o, 5, ps.length);
  for (const [, [k, x]] of ps) o.push(...encB(k, st), ...encB(x, st));
}

function encI(v: unknown, o: number[], st: EncSt): void {
  const pi = PRIM.indexOf(v);
  if (pi >= 0) { o.push(0xf4 + pi); return; }
  if (typeof v === "number") {
    if (v === 0) { o.push(0); return; }
    if (Number.isInteger(v) && Math.abs(v) <= 9007199254740991) { wH(o, v > 0 ? 0 : 1, v > 0 ? v : -1 - v); return; }
    let h = Number.isNaN(v) ? 0x7e00 : !Number.isFinite(v) ? (v > 0 ? 0x7c00 : 0xfc00) : -1;
    const f = Math.fround(v);
    if (h < 0 && f === v) {
      DV8.setFloat32(0, f, false);
      const x = DV8.getUint32(0, false), e = ((x >>> 23) & 255) - 127, m = x & 0x7fffff;
      if (e >= -14 && e <= 15 && !(m & 0x1fff)) h = ((x >>> 16) & 0x8000) | ((e + 15) << 10) | (m >>> 13);
    }
    if (h >= 0) o.push(0xf9, h >>> 8, h & 255);
    else if (f === v) { DV8.setFloat32(0, f, false); o.push(0xfa, F8[0], F8[1], F8[2], F8[3]); }
    else { DV8.setFloat64(0, v, false); o.push(0xfb, ...F8); }
    return;
  }
  if (typeof v === "bigint") {
    const neg = v < 0n, bs: number[] = [];
    for (let m = neg ? -1n - v : v; m > 0n; m >>= 8n) bs.push(Number(m & 255n));
    wH(o, 6, neg ? 3 : 2); wH(o, 2, bs.length); o.push(...bs.reverse()); return;
  }
  if (typeof v === "string") { const b = TE.encode(v); wH(o, 3, b.length); o.push(...b); return; }
  if (v instanceof Uint8Array) { wH(o, 2, v.length); o.push(...v); return; }
  if (!isObj(v)) fail("UNSUPPORTED_TYPE", typeof v);
  const lt = leafTag(v);
  if (lt) { wH(o, 6, lt[0]); encI(lt[1], o, st); return; }
  if ((st.c.get(v) ?? 0) > 1) {
    const id = st.id.get(v);
    if (id !== undefined) { wH(o, 6, 29); wH(o, 0, id); return; }
    st.id.set(v, st.n++); wH(o, 6, 28);
  }
  if (v instanceof Set) {
    wH(o, 6, 40960);
    const els = [...v].map((el) => [new Uint8Array(encB(el)), el] as [Uint8Array, unknown]).sort(kCmp);
    wH(o, 4, els.length); for (const [, el] of els) o.push(...encB(el, st)); return;
  }
  if (v instanceof Map) { wH(o, 6, 40961); wMap(v, o, st); return; }
  if (Array.isArray(v)) { wH(o, 4, v.length); for (const x of v) encI(x, o, st); return; }
  wMap(Object.entries(v), o, st);
}

export function encode(value: unknown, opts: { spillover?: boolean; cycles?: boolean; isProxy?: (v: unknown) => boolean } = {}): Uint8Array {
  const st: EncSt = { c: new Map(), id: new Map(), n: 0, cyc: false, isProxy: opts.isProxy };
  scan(value, st);
  const cbor = encB(value, st), out = new Uint8Array(4 + cbor.length);
  out.set(MAGIC, 0);
  out[3] = (opts.spillover ? 2 : 0) | (opts.cycles || st.cyc ? 4 : 0);
  out.set(cbor, 4);
  return out;
}

export function decode(
  raw: Uint8Array,
  profile: DecodeProfileName,
  opts: {
    inflateRaw?: (buf: Uint8Array, maxBytes: number) => Uint8Array;
    resolveError?: (code: string, name: string, message: string, cause?: unknown) => Error;
  } = {},
): unknown {
  const lim = PROFILES[profile] ?? fail("MISSING_PROFILE", profile);
  if (raw.length > lim.maxBytes) fail("MAX_BYTES_EXCEEDED", raw.length);
  if (raw.length < 4) fail("UNEXPECTED_EOF", 4);
  if (MAGIC.some((m, i) => raw[i] !== m)) fail("BAD_MAGIC");
  const fl = raw[3];
  if (fl & 0xf8) fail("BAD_FLAGS", fl);
  if ((fl & 1) && !lim.allowDeflate) fail("DEFLATE_FORBIDDEN");
  if ((fl & 4) && !lim.allowCycles) fail("CYCLES_FORBIDDEN");
  let body = raw.subarray(4);
  if (fl & 1) {
    if (typeof opts.inflateRaw !== "function") fail("INFLATER_REQUIRED");
    body = opts.inflateRaw(body, lim.maxDecompressedBytes);
    if (body.length > lim.maxDecompressedBytes) fail("DECOMPRESS_LIMIT_EXCEEDED", body.length);
  }
  let pos = 0, nodes = 0;
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength), sh: unknown[] = [];
  const need = (n: number): void => { if (pos + n > body.length) fail("UNEXPECTED_EOF", n); };

  function rArg(ai: number): number {
    if (ai < 24) return ai;
    if (ai === 31 || ai > 27) fail(ai === 31 ? "INDEFINITE_LENGTH" : "INVALID_AI", ai);
    const sz = 1 << (ai - 24); need(sz);
    let v = sz === 1 ? body[pos] : sz === 2 ? dv.getUint16(pos, false) : sz === 4 ? dv.getUint32(pos, false) : 0;
    if (sz === 8) { const hi = dv.getUint32(pos, false); if (!hi) fail("NON_CANONICAL_INT", ai); v = Number((BigInt(hi) << 32n) | BigInt(dv.getUint32(pos + 4, false))); }
    pos += sz;
    if (sz < 8 && v < [24, 256, 0, 65536][sz - 1]) fail("NON_CANONICAL_INT", ai);
    return v;
  }

  function decP(len: number, d: number, fn: (k: unknown, v: unknown) => void): void {
    let prev: Uint8Array | null = null;
    for (let i = 0; i < len; i++) {
      const ks = pos, k = it(d + 1), kb = body.subarray(ks, pos);
      if (prev) { const c = compareCdeKeyBytes(prev, kb); if (c >= 0) fail(c ? "NON_CANONICAL_MAP_ORDER" : "DUPLICATE_KEY", k); }
      prev = kb; fn(k, it(d + 1));
    }
  }

  function it(d: number, slot = -1): unknown {
    if (d > lim.maxDepth) fail("MAX_DEPTH_EXCEEDED", d);
    if (++nodes > lim.maxNodes) fail("MAX_NODES_EXCEEDED", nodes);
    need(1);
    const b = body[pos++], mt = b >> 5, ai = b & 31;
    const reg = <T>(x: T): T => (slot >= 0 && (sh[slot] = x), x);
    if (mt < 2) return mt ? -1 - rArg(ai) : rArg(ai);
    if (mt < 4) { const n = rArg(ai); need(n); const s = body.subarray(pos, pos + n); pos += n; return mt === 2 ? s.slice() : TD.decode(s); }
    if (mt === 4) { const n = rArg(ai); if (n > body.length - pos) fail("UNEXPECTED_EOF", n); const a = reg<unknown[]>([]); for (let i = 0; i < n; i++) a.push(it(d + 1)); return a; }
    if (mt === 5) {
      const n = rArg(ai); if (n * 2 > body.length - pos) fail("UNEXPECTED_EOF", n);
      const obj = reg<Record<string, unknown>>({});
      decP(n, d, (k, v) => {
        if (typeof k === "string" && BAD_KEYS.has(k)) fail("FORBIDDEN_KEY", k);
        Object.defineProperty(obj, k as PropertyKey, { value: v, enumerable: true, writable: true, configurable: true });
      });
      return obj;
    }
    if (mt === 6) {
      const tag = rArg(ai);
      if (INT_TAGS.has(tag) && !lim.allowInternalTags) fail("FORBIDDEN_TAG", tag);
      if (tag === 28 || tag === 29) {
        if (!lim.allowCycles) fail("CYCLES_FORBIDDEN", tag);
        if (tag === 28) { const i = sh.length; sh.push(undefined); return (sh[i] = it(d + 1, i)); }
        const i = it(d + 1);
        return typeof i === "number" && Number.isInteger(i) && i >= 0 && i < sh.length && sh[i] !== undefined ? sh[i] : fail("INVALID_SHARED_REF", i);
      }
      if (tag === 40961) { need(1); const mb = body[pos++]; if ((mb >> 5) !== 5) fail("BAD_TAG_PAYLOAD", tag); const m = reg(new Map<unknown, unknown>()); decP(rArg(mb & 31), d, (k, v) => m.set(k, v)); return m; }
      const p = it(d + 1);
      if (tag === 40960) return Array.isArray(p) ? reg(new Set(p)) : fail("BAD_TAG_PAYLOAD", tag);
      if (tag === 1) return new Date(p as number);
      if (tag === 2 || tag === 3) { let n = 0n; for (const x of p as Uint8Array) n = (n << 8n) | BigInt(x); return tag === 2 ? n : -1n - n; }
      if (tag === 35) return new RegExp((p as [string, string])[0], (p as [string, string])[1]);
      if (tag === 40968) return typeof p === "string" ? new URL(p) : fail("BAD_TAG_PAYLOAD", tag);
      if (tag === 40962 && opts.resolveError && isObj(p) && !Array.isArray(p))
        return opts.resolveError(`${p.code ?? p.name ?? "Error"}`, `${p.name ?? "Error"}`, `${p.message ?? ""}`, p.cause);
      return { $tag: tag, payload: p };
    }
    if (ai >= 20 && ai <= 23) return PRIM[ai - 20];
    if (ai >= 25 && ai <= 27) {
      const sz = 2 << (ai - 25); need(sz);
      const v = sz === 2 ? (() => { const bits = dv.getUint16(pos, false), s = bits & 0x8000 ? -1 : 1, e = (bits >> 10) & 31, f = bits & 1023; return e ? (e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024)) : s * 2 ** -14 * (f / 1024); })() : sz === 4 ? dv.getFloat32(pos, false) : dv.getFloat64(pos, false);
      pos += sz; return v;
    }
    return fail("INVALID_SIMPLE", ai);
  }

  const root = it(0);
  if (pos !== body.length) fail("TRAILING_BYTES", body.length - pos);
  return root;
}
