// SPDX-License-Identifier: MIT OR Apache-2.0
// Review-hardening regression tests for @premierdev/cde (findings F1-F10, M1, M2, M5, M6 of the codec review).
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import * as cde from "../src/index.ts";
import { PREMIER_CDE_TAG, SealedRef, SecretRef } from "../../core/src/index.ts";

type Profile = cde.DecodeProfileName;
const { CdeError, Tagged, tagOf } = cde;
const enc = (v: unknown, p: Profile = "STORAGE_LOCAL"): Uint8Array => cde.encode(v, p);
const dec = (b: Uint8Array, p: Profile = "STORAGE_LOCAL"): unknown => cde.decode(b, p);
const rt = (v: unknown, p: Profile = "STORAGE_LOCAL"): unknown => dec(enc(v, p), p);
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const raw = (h: string): Uint8Array => new Uint8Array(Buffer.from("50430100" + h.replace(/\s+/g, ""), "hex"));
const rawFlags = (flags: number, h: string): Uint8Array => { const b = raw(h); b[3] = flags; return b; };
const code = (c: string) => (e: unknown): boolean => e instanceof CdeError && e.code === `PREMIER_E_CDE_${c}`;
const PROFILES: Profile[] = ["WIRE_EXTERNAL", "WIRE_SANDBOX", "STORAGE_LOCAL"];

test("F1: a 1 MiB string inside an object and a 1 MiB Uint8Array round-trip", () => {
  const big = "x".repeat(1 << 20);
  assert.equal((rt({ page: big }) as { page: string }).page, big);
  const bytes = new Uint8Array(1 << 20).map((_, i) => i * 31);
  assert.deepEqual(rt(bytes), bytes);
  assert.deepEqual(rt({ rows: Array.from({ length: 400 }, (_, i) => "r".repeat(1024) + i) }), { rows: Array.from({ length: 400 }, (_, i) => "r".repeat(1024) + i) });
  assert.equal(rt(2n ** 20000n), 2n ** 20000n);
});

test("F2/M5: encode enforces the decode limits at write time with the same CdeError codes", () => {
  // Wide: 33,334 one-field rows is 100,003 items.
  assert.throws(() => enc(Array.from({ length: 33334 }, (_, i) => ({ id: i }))), code("MAX_NODES_EXCEEDED"));
  assert.throws(() => enc({ a: Array(100000).fill(0) }), code("MAX_NODES_EXCEEDED"));
  assert.throws(() => enc(new Array(1e9)), code("MAX_NODES_EXCEEDED"));
  // Deep: 70 and 20,000 nested objects fail with a CdeError, never a RangeError.
  const chain = (n: number): unknown => { let v: unknown = 0; for (let i = 0; i < n; i++) v = { next: v }; return v; };
  assert.throws(() => enc(chain(70)), code("MAX_DEPTH_EXCEEDED"));
  assert.throws(() => enc(chain(20000)), code("MAX_DEPTH_EXCEEDED"));
  // Large: over 4 MiB.
  assert.throws(() => enc(new Uint8Array(5_400_000)), code("MAX_BYTES_EXCEEDED"));
  assert.throws(() => enc("y".repeat(5_400_000)), code("MAX_BYTES_EXCEEDED"));
  assert.throws(() => enc("y".repeat(300_000), "WIRE_EXTERNAL"), code("MAX_BYTES_EXCEEDED"));
  assert.throws(() => enc(1n << 40000n), code("MAX_BIGNUM_EXCEEDED"));

  // Exact boundaries: the largest value encode accepts is accepted by decode, one more is refused by encode.
  for (const p of PROFILES) {
    const maxDepth = cde.PROFILES[p].maxDepth;
    const nest = (n: number): unknown => { let v: unknown = 0; for (let i = 0; i < n; i++) v = [v]; return v; };
    assert.deepEqual(rt(nest(maxDepth), p), nest(maxDepth), `${p} depth ${maxDepth}`);
    assert.throws(() => enc(nest(maxDepth + 1), p), code("MAX_DEPTH_EXCEEDED"));
    assert.deepEqual(rt(chain(maxDepth), p), chain(maxDepth));
    assert.throws(() => enc(chain(maxDepth + 1), p), code("MAX_DEPTH_EXCEEDED"));
    // Sets and Maps nest two levels each (tag, then container).
    const sets = (n: number): unknown => { let v: unknown = 0; for (let i = 0; i < n; i++) v = new Set([v]); return v; };
    assert.deepEqual(rt(sets(maxDepth / 2), p), sets(maxDepth / 2));
    assert.throws(() => enc(sets(maxDepth / 2 + 1), p), code("MAX_DEPTH_EXCEEDED"));
    const maps = (n: number): unknown => { let v: unknown = 0; for (let i = 0; i < n; i++) v = new Map([["k", v]]); return v; };
    assert.deepEqual(rt(maps(maxDepth / 2), p), maps(maxDepth / 2));
    assert.throws(() => enc(maps(maxDepth / 2 + 1), p), code("MAX_DEPTH_EXCEEDED"));
  }
  assert.equal((rt(Array(99999).fill(0)) as unknown[]).length, 99999);
  assert.throws(() => enc(Array(100000).fill(0)), code("MAX_NODES_EXCEEDED"));
  const fits = new Uint8Array(1_500_000 - 4 - 5);
  assert.equal((rt(fits) as Uint8Array).length, fits.length);
  assert.throws(() => enc(new Uint8Array(fits.length + 1)), code("MAX_BYTES_EXCEEDED"));
  assert.equal(rt((1n << 32768n) - 1n), (1n << 32768n) - 1n);
  assert.throws(() => enc(1n << 32768n), code("MAX_BIGNUM_EXCEEDED"));

  // A shared object used as a Map key next to a longer key used to be written out of canonical order.
  const k = { a: 1 };
  const out = rt([new Map<unknown, number>([[k, 1], [100000, 2]]), k]) as [Map<unknown, number>, object];
  assert.equal(out[0].get(out[1]), 1);
  assert.equal(out[0].get(100000), 2);
});

test("F3: values the codec cannot represent are refused instead of silently altered", () => {
  class Point { x = 1; }
  const cases: Array<[string, unknown]> = [
    ["ArrayBuffer", new ArrayBuffer(3)],
    ["Float64Array", new Float64Array([1.5, 2.5])],
    ["Int32Array", new Int32Array(2)],
    ["DataView", new DataView(new ArrayBuffer(2))],
    ["WeakMap", new WeakMap()],
    ["Promise", Promise.resolve(1)],
    ["boxed Number", new Number(5)],
    ["boxed String", new String("s")],
    ["class instance", new Point()],
    ["symbol-keyed property", { a: 1, [Symbol("s")]: 2 }],
    ["function", () => 1],
    ["symbol", Symbol("x")],
  ];
  for (const [name, v] of cases) {
    for (const p of PROFILES) {
      assert.throws(() => enc(v, p), code("UNSUPPORTED_TYPE"), name);
      assert.throws(() => enc({ nested: [v] }, p), code("UNSUPPORTED_TYPE"), `nested ${name}`);
    }
  }
  assert.throws(() => enc("a\uD800b"), code("INVALID_UTF8"));
  assert.throws(() => enc({ ["k\uDC00"]: 1 }), code("INVALID_UTF8"));
  // Still supported: null-prototype objects, Uint8Array, and a leading BOM (which TextDecoder strips by default).
  assert.deepEqual(rt(Object.assign(Object.create(null), { a: 1 })), { a: 1 });
  assert.equal(rt("﻿bom"), "﻿bom");
  assert.deepEqual(Object.keys(rt({ "﻿a": 1, a: 2 }) as object), ["﻿a", "a"]);
  assert.equal(rt("😀 ok"), "😀 ok");
});

test("F4: untagged map keys must be text strings", () => {
  // {["__proto__"]: {isAdmin: true}}: the key is a one-element array.
  const arrayKey = raw("a1 81 69 5f5f70726f746f5f5f a1 67 69734164 6d696e f5");
  const ctorKey = raw("a1 81 6b 636f6e7374727563746f72 01");
  const intAndText = raw("a2 01 61 61 61 31 61 62");
  for (const p of PROFILES) {
    assert.throws(() => dec(arrayKey, p), code("NON_STRING_OBJECT_KEY"));
    assert.throws(() => dec(ctorKey, p), code("NON_STRING_OBJECT_KEY"));
    assert.throws(() => dec(intAndText, p), code("NON_STRING_OBJECT_KEY"));
    assert.throws(() => dec(raw("a1 01 02"), p), code("NON_STRING_OBJECT_KEY"));
  }
  assert.equal(({} as { isAdmin?: boolean }).isAdmin, undefined);
  // Non-string keys stay legal inside a Map.
  assert.deepEqual(rt(new Map<unknown, unknown>([[1, "a"], ["1", "b"], [["__proto__"], 1]]), "WIRE_EXTERNAL"), new Map<unknown, unknown>([[1, "a"], ["1", "b"], [["__proto__"], 1]]));
});

test("F5/M1: tagged values cannot be forged from data", () => {
  // Route 1: a plain object with a numeric $tag is an ordinary map.
  for (const forged of [{ $tag: 1, payload: "2020" }, { $tag: 2, payload: 5 }, { $tag: -1, payload: 1 }, { $tag: 40965, payload: "STRIPE_KEY" }, { $tag: 40964, token: "t" }, { $tag: 1.5 }]) {
    for (const p of PROFILES) {
      const out = rt(forged, p);
      assert.deepEqual(out, forged);
      assert.equal(Object.getPrototypeOf(out), Object.prototype);
      assert.equal(tagOf(out), null);
    }
  }
  assert.equal(hex(enc([{ $tag: 29, payload: 0 }])).includes("d81d"), false);

  // Route 2: an object that names its constructor "SecretRef" is not a SecretRef.
  const byName = JSON.parse('{"constructor":{"name":"SecretRef"},"keyName":"STRIPE_KEY"}');
  assert.throws(() => enc(byName), code("FORBIDDEN_KEY"));
  assert.equal(tagOf(byName), null);

  // Route 3: a wire map {"$tag": 40965, "payload": "STRIPE_KEY"} decodes to a plain object and re-encodes as a map.
  const wireMap = raw("a2 64 24746167 19a005 67 7061796c6f6164 6a 5354524950455f4b4559");
  const decoded = dec(wireMap, "WIRE_EXTERNAL");
  assert.deepEqual(decoded, { $tag: 40965, payload: "STRIPE_KEY" });
  assert.equal(tagOf(decoded), null);
  assert.deepEqual(enc(decoded, "WIRE_EXTERNAL"), wireMap);
  assert.equal(hex(enc(decoded)).includes("d9a005"), false);

  // The real thing still round-trips, and only in the profile that may hold internal references.
  const ref = new SecretRef("STRIPE_KEY");
  const refBytes = enc({ ref });
  assert.ok(hex(refBytes).includes("d9a005a1676b65794e616d656a5354524950455f4b4559"));
  const back = (dec(refBytes) as { ref: unknown }).ref;
  assert.ok(back instanceof Tagged);
  assert.deepEqual(tagOf(back), [40965, { keyName: "STRIPE_KEY" }]);
  assert.deepEqual(enc({ ref: back }), refBytes);
  assert.throws(() => enc(ref, "WIRE_EXTERNAL"), code("FORBIDDEN_TAG"));
  assert.throws(() => enc(ref, "WIRE_SANDBOX"), code("FORBIDDEN_TAG"));
  assert.throws(() => dec(refBytes, "WIRE_EXTERNAL"), code("FORBIDDEN_TAG"));

  const sealed = new SealedRef("body.sig");
  for (const p of PROFILES) assert.deepEqual(tagOf(rt(sealed, p)), [40964, { token: "body.sig" }]);
});

test("M2: a branded class round-trips whatever its (minified) name is", () => {
  class a {
    readonly keyName: string;
    constructor(keyName: string) { this.keyName = keyName; }
    [PREMIER_CDE_TAG](): [number, unknown] { return [40965, { keyName: this.keyName }]; }
  }
  assert.equal(a.name, "a");
  assert.deepEqual(tagOf(rt(new a("STRIPE_KEY"))), [40965, { keyName: "STRIPE_KEY" }]);
  assert.deepEqual(enc(new a("STRIPE_KEY")), enc(new SecretRef("STRIPE_KEY")));
  // Same shape and name as SecretRef but no brand: refused as an unknown class, never written as tag 40965.
  class SecretRefLookalike { keyName = "STRIPE_KEY"; }
  Object.defineProperty(SecretRefLookalike, "name", { value: "SecretRef" });
  assert.throws(() => enc(new SecretRefLookalike()), code("UNSUPPORTED_TYPE"));
});

test("F5: the payload under a tag goes through the same checks as any other value", () => {
  let fired = false;
  const getter = Object.defineProperty({}, "evil", { enumerable: true, get() { fired = true; return 1; } });
  assert.throws(() => enc(new Tagged(40964, getter)), code("ACCESSOR_FORBIDDEN"));
  assert.equal(fired, false);
  assert.throws(() => enc(new Tagged(40964, JSON.parse('{"__proto__":1}'))), code("FORBIDDEN_KEY"));
  assert.throws(() => enc(new Tagged(40964, { f: () => 1 })), code("UNSUPPORTED_TYPE"));

  const cyc: Record<string, unknown> = {};
  cyc.self = cyc;
  const out = rt(new Tagged(40964, cyc)) as InstanceType<typeof Tagged>;
  assert.equal((out.payload as typeof cyc).self, out.payload);
  assert.throws(() => enc(new Tagged(40964, cyc), "WIRE_EXTERNAL"), code("CYCLES_FORBIDDEN"));

  // Only registry tags the codec does not build itself may be carried, with the payload shape the decoder requires.
  for (const t of [-1, 1.5, 0, 1, 2, 28, 29, 35, 64, 9999, 40960, 40961, 40968, NaN]) {
    assert.throws(() => enc(new Tagged(t, 0)), code("UNSUPPORTED_TAG"), `tag ${t}`);
  }
  assert.throws(() => enc(new Tagged(40965, 5)), code("BAD_TAG_PAYLOAD"));
  assert.throws(() => enc(new Tagged(40965, { key: "STRIPE_KEY" })), code("BAD_TAG_PAYLOAD"));
  // Checkpoints written before SecretRef became { keyName } hold a bare key name; they stay readable and re-encode unchanged.
  const legacy = raw("d9a005 6a 5354524950455f4b4559");
  assert.deepEqual(tagOf(dec(legacy)), [40965, "STRIPE_KEY"]);
  assert.deepEqual(enc(dec(legacy)), legacy);
  assert.throws(() => dec(legacy, "WIRE_EXTERNAL"), code("FORBIDDEN_TAG"));
  assert.throws(() => enc(new Tagged(40965, { keyName: "K", value: "sk_live" })), code("BAD_TAG_PAYLOAD"));
  assert.throws(() => enc(new Tagged(40962, "boom")), code("BAD_TAG_PAYLOAD"));
  assert.throws(() => enc([new Tagged(40966, {})]), code("FORBIDDEN_NESTED_SPILLOVER"));
  const rootPtr = enc(new Tagged(40966, { v: 1 }));
  assert.equal(rootPtr[3], cde.FLAG_SPILLOVER);
  assert.deepEqual(tagOf(dec(rootPtr)), [40966, { v: 1 }]);
});

test("F6: hostile bytes only ever raise CdeError, and tag payloads are type-checked", () => {
  // Bignum: capped at 4096 bytes and built in linear time.
  const bignum = (n: number): Uint8Array => { const b = new Uint8Array(4 + 4 + n).fill(0xff); b.set([0x50, 0x43, 0x01, 0x00, 0xc2, 0x59, n >> 8, n & 255]); return b; };
  assert.equal(dec(bignum(4096), "WIRE_EXTERNAL"), (1n << 32768n) - 1n);
  const big = new Uint8Array(8 + 5 + 262000 - 13).fill(0xff);
  big.set([0x50, 0x43, 0x01, 0x00, 0xc2, 0x5a, 0x00, 0x03, 0xff, 0x63]);
  const t0 = performance.now();
  assert.throws(() => dec(bignum(4097), "WIRE_EXTERNAL"), code("MAX_BIGNUM_EXCEEDED"));
  assert.throws(() => dec(big.subarray(0, 10 + 0x3ff63), "WIRE_EXTERNAL"), code("MAX_BIGNUM_EXCEEDED"));
  assert.ok(performance.now() - t0 < 1000, "oversized bignum must be rejected without building it");
  assert.throws(() => dec(raw("c2 42 0001"), "WIRE_EXTERNAL"), code("BAD_TAG_PAYLOAD"));

  const bad: Array<[string, string, string]> = [
    ["tag 2 with an int", "c2 05", "BAD_TAG_PAYLOAD"],
    ["tag 2 with text", "c2 61 78", "BAD_TAG_PAYLOAD"],
    ["tag 3 with an array", "c3 80", "BAD_TAG_PAYLOAD"],
    ["tag 35 with an invalid pattern", "d823 82 61 28 60", "BAD_TAG_PAYLOAD"],
    ["tag 35 with an int", "d823 05", "BAD_TAG_PAYLOAD"],
    ["tag 35 with bare text", "d823 62 6167", "BAD_TAG_PAYLOAD"],
    ["tag 35 with unsorted flags", "d823 82 61 61 62 6967", "BAD_TAG_PAYLOAD"],
    ["tag 35 with three elements", "d823 83 61 61 60 60", "BAD_TAG_PAYLOAD"],
    ["tag 40968 with a non-URL", "d9a008 61 78", "BAD_TAG_PAYLOAD"],
    ["tag 40968 with a non-canonical URL", "d9a008 70 485454503a2f2f612e636f6d2f782f2e2e", "BAD_TAG_PAYLOAD"],
    ["tag 40968 with an int", "d9a008 05", "BAD_TAG_PAYLOAD"],
    ["tag 1 with text", "c1 64 32303230", "BAD_TAG_PAYLOAD"],
    ["tag 1 with a fraction", "c1 f9 3e00", "BAD_TAG_PAYLOAD"],
    ["tag 1 out of Date range", "c1 fb 7e37e43c8800759c", "BAD_TAG_PAYLOAD"],
    ["tag 40960 with a map", "d9a000 a0", "BAD_TAG_PAYLOAD"],
    ["tag 40961 with an array", "d9a001 80", "BAD_TAG_PAYLOAD"],
    ["tag 40962 with text", "d9a002 61 78", "BAD_TAG_PAYLOAD"],
    ["unknown tag 9999", "d9270f 00", "UNSUPPORTED_TAG"],
    ["tag 0 date string", "c0 60", "UNSUPPORTED_TAG"],
    ["tag 64 typed array", "d840 40", "UNSUPPORTED_TAG"],
    ["invalid UTF-8", "62 c328", "INVALID_UTF8"],
    ["invalid UTF-8 map key", "a1 62 c328 00", "INVALID_UTF8"],
  ];
  for (const [name, h, c] of bad) {
    for (const p of PROFILES) assert.throws(() => dec(raw(h), p), code(c), `${name} under ${p}`);
  }
  assert.throws(() => dec(raw("d9a005 05")), code("BAD_TAG_PAYLOAD"));
  assert.throws(() => dec(raw("d9a005 a1 67 6b65794e616d65 05")), code("BAD_TAG_PAYLOAD"));
  assert.throws(() => dec(raw("d9a005 a2 61 61 00 67 6b65794e616d65 61 78")), code("BAD_TAG_PAYLOAD"));
  // A map key whose own "toString" is not callable must not crash error reporting.
  assert.throws(() => dec(raw("d9a001 a2 a1 68 746f537472696e67 01 00 a1 68 746f537472696e67 01 00"), "WIRE_EXTERNAL"), code("DUPLICATE_KEY"));
  const err = cde.decode(raw("d9a002 a2 64 636f6465 a1 68 746f537472696e67 01 64 6e616d65 61 45"), "WIRE_EXTERNAL", {
    resolveError: (c, n, m) => Object.assign(new Error(m), { code: c, name: n }),
  }) as Error & { code: string };
  assert.equal(err.code, "E");

  // Profile names are own properties only.
  for (const p of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.throws(() => cde.decode(raw("00"), p as Profile), code("MISSING_PROFILE"));
    assert.throws(() => cde.encode(0, p as Profile), code("MISSING_PROFILE"));
  }
  assert.throws(() => cde.decode(rawFlags(1, "00"), "WIRE_SANDBOX", { inflateRaw: () => { throw new RangeError("boom"); } }), code("DECOMPRESS_FAILED"));
});

test("spec section 6: reject vectors AV-01..AV-08 against the shipped decoder", () => {
  // AV-01: a 4 MiB + 5 byte payload behind a ~4 KiB deflate stream, with an inflater that stops at the limit.
  const bomb = new Uint8Array(4 + 4_194_309);
  bomb.set([0x5a, 0x00, 0x40, 0x00, 0x00]);
  const av01 = new Uint8Array([0x50, 0x43, 0x01, 0x01, ...zlib.deflateRawSync(bomb)]);
  const bounded = (buf: Uint8Array, maxBytes: number): Uint8Array => {
    try { return zlib.inflateRawSync(buf, { maxOutputLength: maxBytes }); } catch (e) {
      throw (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? new CdeError("DECOMPRESS_LIMIT_EXCEEDED", maxBytes) : e;
    }
  };
  assert.ok(av01.length < 8192);
  assert.throws(() => cde.decode(av01, "STORAGE_LOCAL", { inflateRaw: bounded }), code("DECOMPRESS_LIMIT_EXCEEDED"));
  assert.throws(() => cde.decode(av01, "STORAGE_LOCAL", { inflateRaw: (b) => zlib.inflateRawSync(b) }), code("DECOMPRESS_LIMIT_EXCEEDED"));
  assert.throws(() => cde.decode(rawFlags(1, "ffff"), "STORAGE_LOCAL", { inflateRaw: bounded }), code("DECOMPRESS_FAILED"));
  assert.throws(() => cde.decode(av01, "STORAGE_LOCAL"), code("INFLATER_REQUIRED"));
  assert.throws(() => cde.decode(av01, "WIRE_EXTERNAL", { inflateRaw: bounded }), code("DEFLATE_FORBIDDEN"));
  const small = new Uint8Array([0x50, 0x43, 0x01, 0x01, ...zlib.deflateRawSync(enc({ a: [1, 2, 3] }, "WIRE_SANDBOX").subarray(4))]);
  assert.deepEqual(cde.decode(small, "WIRE_SANDBOX", { inflateRaw: bounded }), { a: [1, 2, 3] });

  assert.deepEqual(dec(raw("81".repeat(64) + "00")), JSON.parse("[".repeat(64) + "0" + "]".repeat(64)));
  const reject: Array<[string, Uint8Array, string]> = [
    ["AV-02", raw("81".repeat(65) + "00"), "MAX_DEPTH_EXCEEDED"],
    ["AV-03a", rawFlags(4, "d81d 00"), "INVALID_SHARED_REF"],
    ["AV-03b", rawFlags(4, "82 d81d 00 d81c a0"), "INVALID_SHARED_REF"],
    ["AV-04a", raw("a1 69 5f5f70726f746f5f5f a1 67 69734164 6d696e f5"), "FORBIDDEN_KEY"],
    ["AV-04b", raw("a1 6b 636f6e7374727563746f72 01"), "FORBIDDEN_KEY"],
    ["AV-04c", raw("a1 69 70726f746f74797065 01"), "FORBIDDEN_KEY"],
    ["AV-05", raw("18 05"), "NON_CANONICAL_INT"],
    ["AV-06a", raw("a2 6161 01 6161 02"), "DUPLICATE_KEY"],
    ["AV-07", raw("9f 01 02 ff"), "INDEFINITE_LENGTH"],
    ["AV-08", raw("65 68656c"), "UNEXPECTED_EOF"],
  ];
  for (const [id, bytes, c] of reject) assert.throws(() => dec(bytes), code(c), id);
  assert.throws(() => dec(raw("a2 626262 01 6161 02"), "WIRE_EXTERNAL"), code("NON_CANONICAL_MAP_ORDER"), "AV-06b");
  assert.equal(({} as { isAdmin?: boolean }).isAdmin, undefined);
});

test("F7: non-canonical numbers, unsafe integers and inconsistent flags are rejected", () => {
  const bad: Array<[string, string, string]> = [
    ["f64 1.5", "fb 3ff8000000000000", "NON_CANONICAL_FLOAT"],
    ["f32 1.5", "fa 3fc00000", "NON_CANONICAL_FLOAT"],
    ["f16 -0.0", "f9 8000", "NON_CANONICAL_FLOAT"],
    ["f16 +0.0", "f9 0000", "NON_CANONICAL_FLOAT"],
    ["f16 1.0", "f9 3c00", "NON_CANONICAL_FLOAT"],
    ["f64 NaN with payload", "fb 7ff8000000000001", "NON_CANONICAL_FLOAT"],
    ["f64 NaN", "fb 7ff8000000000000", "NON_CANONICAL_FLOAT"],
    ["f16 NaN with payload", "f9 7e01", "NON_CANONICAL_FLOAT"],
    ["f32 Infinity", "fa 7f800000", "NON_CANONICAL_FLOAT"],
    ["f32 subnormal that fits f16", "fa 33800000", "NON_CANONICAL_FLOAT"],
    ["uint 2^53", "1b 0020000000000000", "UNSAFE_INTEGER"],
    ["uint 2^53+1", "1b 0020000000000001", "UNSAFE_INTEGER"],
    ["uint 2^64-1", "1b ffffffffffffffff", "UNSAFE_INTEGER"],
    ["nint -2^53", "3b 001fffffffffffff", "UNSAFE_INTEGER"],
    ["Set with a duplicate element", "d9a000 82 01 01", "DUPLICATE_KEY"],
  ];
  for (const [name, h, c] of bad) {
    for (const p of PROFILES) assert.throws(() => dec(raw(h), p), code(c), `${name} under ${p}`);
  }
  assert.equal(dec(raw("1b 001fffffffffffff")), Number.MAX_SAFE_INTEGER);
  assert.equal(dec(raw("3b 001ffffffffffffe")), Number.MIN_SAFE_INTEGER);
  assert.equal(dec(raw("fa 5a000000")), 2 ** 53);
  assert.throws(() => dec(raw("d9a000 82 02 01"), "WIRE_EXTERNAL"), code("NON_CANONICAL_MAP_ORDER"));

  // Flags: deflate with spillover; cycles flag without a shared value; shared value without the flag; spillover flag vs root tag.
  assert.throws(() => cde.decode(rawFlags(3, "00"), "STORAGE_LOCAL", { inflateRaw: (b) => b }), code("BAD_FLAGS"));
  assert.throws(() => dec(rawFlags(4, "a0")), code("FLAG_MISMATCH"));
  assert.throws(() => dec(rawFlags(0, "d81c a0")), code("FLAG_MISMATCH"));
  assert.throws(() => dec(rawFlags(2, "a0")), code("FLAG_MISMATCH"));
  assert.throws(() => dec(rawFlags(0, "d9a006 a0")), code("FLAG_MISMATCH"));
  assert.throws(() => dec(rawFlags(2, "81 d9a006 a0")), code("FORBIDDEN_NESTED_SPILLOVER"));
  // Tag 28 may only wrap a container.
  assert.throws(() => dec(rawFlags(4, "d81c 05")), code("INVALID_SHARED_REF"));
  assert.throws(() => dec(rawFlags(4, "d81c d81c a0")), code("INVALID_SHARED_REF"));
  assert.throws(() => dec(rawFlags(4, "d81c c1 00")), code("INVALID_SHARED_REF"));
});

test("F8: binary16 subnormals use the shortest form and every binary16 bit pattern is canonical or rejected", () => {
  assert.equal(hex(enc(2 ** -15)), "50430100f90200");
  assert.equal(hex(enc(2 ** -24)), "50430100f90001");
  assert.equal(hex(enc(-(2 ** -24))), "50430100f98001");
  assert.equal(hex(enc(1023 * 2 ** -24)), "50430100f903ff");
  assert.equal(hex(enc(2 ** -14)), "50430100f90400");
  assert.equal(hex(enc(2 ** -25)), "50430100fa33000000");
  assert.equal(hex(enc(2 ** -24 + 2 ** -30)), "50430100fa33820000");
  assert.equal(hex(enc(2 ** -149)), "50430100fa00000001");
  assert.equal(hex(enc(5e-324)), "50430100fb0000000000000001");
  assert.equal(hex(enc(65504)), "5043010019ffe0");
  assert.equal(hex(enc(0.1)), "50430100fb3fb999999999999a");
  assert.equal(hex(enc(1.5)), "50430100f93e00");
  assert.equal(hex(enc(-0)), "5043010000");
  assert.equal(rt(2 ** -24), 2 ** -24);

  // Float16Array is the platform's own binary16 reader (not yet in the ES2024 lib typings).
  const f16 = new (globalThis as unknown as { Float16Array: Float32ArrayConstructor }).Float16Array(1), bits = new Uint16Array(f16.buffer);
  let accepted = 0;
  for (let h = 0; h < 65536; h++) {
    const bytes = raw("f9 0000");
    bytes[5] = h >> 8; bytes[6] = h & 255;
    bits[0] = h;
    let v: unknown;
    try { v = dec(bytes, "WIRE_EXTERNAL"); } catch (e) { assert.ok(e instanceof CdeError && e.code === "PREMIER_E_CDE_NON_CANONICAL_FLOAT", `f16 0x${h.toString(16)}: ${e}`); continue; }
    accepted++;
    assert.ok(Object.is(v, f16[0]), `f16 0x${h.toString(16)} decodes to ${v}, expected ${f16[0]}`);
    assert.deepEqual(enc(v, "WIRE_EXTERNAL"), bytes, `f16 0x${h.toString(16)} must re-encode to itself`);
  }
  // Rejected: +0, -0, every integer-valued pattern and every NaN but 0x7e00.
  assert.ok(accepted > 30000 && accepted < 65536, `accepted ${accepted}`);
  for (const v of [2 ** -15, 2 ** -24, 3 * 2 ** -24, 0.5, 1.5, 65504.5, 1 / 3, Math.PI, 1e300, 2 ** 53, 1e20, -(2 ** 60), 3.4028234663852886e38]) {
    for (const x of [v, -v]) assert.ok(Object.is(rt(x, "WIRE_EXTERNAL"), x), `${x}`);
  }
});

test("F9: cycles through a Set element or a Map key are restored in storage and refused on the wire", () => {
  const parent: { name: string; children: Set<unknown> } = { name: "p", children: new Set() };
  parent.children.add({ name: "c", parent });
  const p2 = rt(parent) as typeof parent;
  const [child] = [...p2.children] as Array<{ name: string; parent: unknown }>;
  assert.equal(child.name, "c");
  assert.equal(child.parent, p2);

  const m = new Map<unknown, unknown>();
  m.set(m, "self-keyed");
  const m2 = rt(m) as Map<unknown, unknown>;
  assert.equal(m2.get(m2), "self-keyed");

  const s = new Set<unknown>();
  s.add(s);
  const s2 = rt(s) as Set<unknown>;
  assert.ok(s2.has(s2) && s2.size === 1);

  for (const p of ["WIRE_EXTERNAL", "WIRE_SANDBOX"] as const) {
    assert.throws(() => enc(parent, p), code("CYCLES_FORBIDDEN"));
    assert.throws(() => enc(m, p), code("CYCLES_FORBIDDEN"));
    assert.throws(() => enc(s, p), code("CYCLES_FORBIDDEN"));
    const selfArr: unknown[] = [];
    selfArr.push(selfArr);
    assert.throws(() => enc(selfArr, p), code("CYCLES_FORBIDDEN"));
  }

  // Nested Sets are encoded once per level: 31 levels would take 2^31 passes if each level re-encoded its elements.
  let nested: unknown = 1;
  for (let i = 0; i < 31; i++) nested = new Set([nested, i]);
  assert.deepEqual(rt(nested, "WIRE_SANDBOX"), nested);
  assert.deepEqual(rt(nested), nested);
});

test("F10: storage restores insertion order; the wire profiles stay canonical and write shared values twice", () => {
  const obj = { zebra: 1, b: 2, apple: 3, a: 4, 10: 5, 9: 6 };
  const map = new Map<unknown, unknown>([["zz", 1], ["b", 2], ["a", 3], [100, 4], [1, 5]]);
  const set = new Set<unknown>(["b", "aa", "a", 3, 1]);
  const back = rt({ obj, map, set }) as { obj: typeof obj; map: typeof map; set: typeof set };
  assert.deepEqual(Object.keys(back.obj), Object.keys(obj));
  assert.deepEqual([...back.map.keys()], ["zz", "b", "a", 100, 1]);
  assert.deepEqual([...back.set], ["b", "aa", "a", 3, 1]);
  assert.deepEqual(Object.keys(back), ["obj", "map", "set"]);

  // Wire output does not depend on insertion order and is what a canonical decoder expects.
  for (const p of ["WIRE_EXTERNAL", "WIRE_SANDBOX"] as const) {
    assert.deepEqual(enc({ b: 1, aa: 2, a: 3 }, p), enc({ a: 3, aa: 2, b: 1 }, p));
    assert.equal(hex(enc({ b: 1, aa: 2, a: 3 }, p)), "50430100a361610361620162616102");
    assert.deepEqual(enc(new Map([["zz", 1], ["a", 3]]), p), enc(new Map([["a", 3], ["zz", 1]]), p));
    assert.deepEqual(enc(new Set(["b", "aa", "a"]), p), enc(new Set(["aa", "a", "b"]), p));
    assert.deepEqual([...(rt(set, p) as Set<unknown>)], [1, 3, "a", "b", "aa"]);
    assert.throws(() => dec(raw("a2 6162 01 6161 02"), p), code("NON_CANONICAL_MAP_ORDER"));
    // Two structurally equal keys are distinct in a JS Map but one key on the wire.
    assert.throws(() => enc(new Map([[{ a: 1 }, 1], [{ a: 1 }, 2]]), p), code("DUPLICATE_KEY"));
    assert.throws(() => enc(new Set([[1], [1]]), p), code("DUPLICATE_KEY"));

    const a = { id: 7 }, EMPTY: unknown[] = [];
    const twice = rt([a, a, { x: EMPTY, y: EMPTY }], p) as [object, object, { x: unknown[]; y: unknown[] }];
    assert.deepEqual(twice, [{ id: 7 }, { id: 7 }, { x: [], y: [] }]);
    assert.notEqual(twice[0], twice[1]);
    assert.equal(enc([a, a], p)[3], 0);
  }
  // Storage accepts unsorted maps but still rejects duplicates.
  assert.deepEqual(Object.keys(dec(raw("a2 6162 01 6161 02")) as object), ["b", "a"]);
  for (const p of PROFILES) {
    assert.throws(() => dec(raw("a2 6161 01 6161 02"), p), code("DUPLICATE_KEY"));
    assert.throws(() => dec(raw("d9a001 a2 01 01 01 02"), p), code("DUPLICATE_KEY"));
  }
  assert.throws(() => dec(raw("a3 6162 01 6161 02 6162 03")), code("DUPLICATE_KEY"));
  assert.throws(() => dec(raw("d9a001 a3 02 00 01 00 02 00")), code("DUPLICATE_KEY"));
  assert.throws(() => dec(raw("d9a000 83 02 01 02")), code("DUPLICATE_KEY"));
  assert.deepEqual(rt(new Map([[{ a: 1 }, 1], [{ a: 1 }, 2]])), new Map([[{ a: 1 }, 1], [{ a: 1 }, 2]]));
  // Storage keeps identity for values that appear twice.
  const shared = { id: 7 };
  const pair = rt([shared, shared]) as object[];
  assert.equal(pair[0], pair[1]);
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomValue(rnd: () => number, depth: number, pool: object[], allowCycles: boolean): unknown {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const str = (): string => pick(["", "a", "b", "aa", "key", "zebra", "﻿x", "é", "😀", "__proto", "x".repeat(30), String(Math.floor(rnd() * 1000))]);
  const leaf = (): unknown => pick<() => unknown>([
    () => null, () => undefined, () => true, () => false,
    () => Math.floor(rnd() * 50) - 25, () => Math.floor((rnd() - 0.5) * 2 ** 40), () => pick([2 ** 53 - 1, -(2 ** 53 - 1), 2 ** 53, 2 ** 32, 65536, 255, 256, 23, 24]),
    () => pick([NaN, Infinity, -Infinity, 0.5, 0.1, 2 ** -24, 2 ** -15, 1e300, 1.5, -2.25, 3.4028234663852886e38, 5e-324]),
    () => (rnd() - 0.5) * 1e6, () => BigInt(Math.floor((rnd() - 0.5) * 1e15)) ** BigInt(Math.floor(rnd() * 6)),
    str, () => new Uint8Array(Array.from({ length: Math.floor(rnd() * 5) }, () => Math.floor(rnd() * 256))),
    () => new Date(Math.floor(rnd() * 2e12)), () => new Date(NaN), () => pick([/a+b/gi, /^x$/, /[/]\//u, new RegExp("")]),
    () => new URL(`https://premier.dev/p${Math.floor(rnd() * 9)}?q=${str().length}`),
    () => new Tagged(40964, { token: str() }), () => new SecretRef("K" + Math.floor(rnd() * 9)), () => new RangeError("boom " + str()),
  ])();
  if (depth <= 0 || rnd() < 0.3) return leaf();
  if (pool.length && rnd() < 0.15) return pick(pool);
  const n = Math.floor(rnd() * 5);
  const kind = Math.floor(rnd() * 4);
  const child = (): unknown => randomValue(rnd, depth - 1, pool, allowCycles);
  let out: object;
  if (kind === 0) { const a: unknown[] = []; out = a; if (allowCycles) pool.push(a); for (let i = 0; i < n; i++) a.push(child()); }
  else if (kind === 1) { const o: Record<string, unknown> = {}; out = o; if (allowCycles) pool.push(o); for (let i = 0; i < n; i++) o[str()] = child(); }
  else if (kind === 2) { const m = new Map<unknown, unknown>(); out = m; if (allowCycles) pool.push(m); for (let i = 0; i < n; i++) m.set(rnd() < 0.7 ? leaf() : child(), child()); }
  else { const s = new Set<unknown>(); out = s; if (allowCycles) pool.push(s); for (let i = 0; i < n; i++) s.add(rnd() < 0.7 ? leaf() : child()); }
  if (!allowCycles) pool.push(out);
  return out;
}

test("F2 property: whatever encode accepts, its own decoder accepts and restores to the same bytes", () => {
  const rnd = mulberry32(0xc0dec);
  let roundTripped = 0;
  for (let i = 0; i < 3000; i++) {
    const p = PROFILES[i % 3];
    const v = randomValue(rnd, 5, [], p === "STORAGE_LOCAL");
    let bytes: Uint8Array;
    try { bytes = enc(v, p); } catch (e) { assert.ok(e instanceof CdeError, `case ${i} (${p}): encode threw ${e}`); continue; }
    let back: unknown;
    try { back = dec(bytes, p); } catch (e) { assert.fail(`case ${i} (${p}): decoder refused its own encoder's output: ${e}\n${hex(bytes)}`); }
    // Equal bytes after a round trip means equal order, sharing and number forms, not just deep equality.
    assert.deepEqual(enc(back, p), bytes, `case ${i} (${p})`);
    roundTripped++;
  }
  assert.ok(roundTripped > 2500, `only ${roundTripped} cases round-tripped`);
});

test("F2 property: encode and decode agree exactly at the depth and node limits", () => {
  const rnd = mulberry32(0x11417);
  const agree = (v: unknown, p: Profile, what: string): boolean => {
    let bytes: Uint8Array;
    try { bytes = enc(v, p); } catch (e) { assert.ok(e instanceof CdeError && /MAX_(DEPTH|NODES)_EXCEEDED/.test(e.code), `${what}: ${e}`); return false; }
    try { assert.deepEqual(enc(dec(bytes, p), p), bytes, what); } catch (e) { assert.fail(`${what}: decoder disagreed with its own encoder: ${e}`); }
    return true;
  };
  // Depth: random towers of every container kind, ending within a few levels of the limit.
  let ok = 0, refused = 0;
  for (let i = 0; i < 1500; i++) {
    const p = PROFILES[i % 3], storage = p === "STORAGE_LOCAL";
    let v: unknown = rnd() < 0.5 ? 0 : {};
    for (let n = Math.floor(rnd() * 10); n < cde.PROFILES[p].maxDepth + 3; ) {
      const k = Math.floor(rnd() * 8), inner = v;
      if (k === 0) v = [inner];
      else if (k === 1) v = { k: inner };
      else if (k === 2) v = new Set([inner]);
      else if (k === 3) v = new Map([["k", inner]]);
      else if (k === 4) v = new Map([[inner, 1]]);
      else if (k === 5) v = new Tagged(40964, inner);
      else if (k === 6) v = storage && typeof inner === "object" ? [inner, inner] : [inner, 1n];
      else v = { a: 1, b: [inner], c: new Date(0) };
      n += k === 2 || k === 3 || k === 4 ? 2 : 1;
    }
    agree(v, p, `depth case ${i} (${p})`) ? ok++ : refused++;
  }
  assert.ok(ok > 200 && refused > 200, `depth cases accepted ${ok}, refused ${refused}`);

  // Nodes: flat arrays of mixed items whose total lands within a few items of 100,000.
  ok = 0; refused = 0;
  const shared = { s: 1 };
  const items: Array<() => unknown> = [() => 1, () => 1n, () => new Date(0), () => new Set([1]), () => new Map([[1, 2]]), () => ({ a: 1 }), () => shared, () => new Tagged(40964, [1, 2]), () => "s", () => [[]]];
  for (let i = 0; i < 40; i++) {
    const arr: unknown[] = Array(99960).fill(0);
    for (let n = Math.floor(rnd() * 30); n > 0; n--) arr.push(items[Math.floor(rnd() * items.length)]());
    agree(arr, "STORAGE_LOCAL", `node case ${i}`) ? ok++ : refused++;
  }
  assert.ok(ok > 3 && refused > 3, `node cases accepted ${ok}, refused ${refused}`);
});

test("F6 property: mutated and random bytes raise only CdeError, and accepted wire bytes are canonical", () => {
  const rnd = mulberry32(0xbadb17e5);
  const seeds: Uint8Array[] = [];
  for (let i = 0; i < 60; i++) {
    try { seeds.push(enc(randomValue(rnd, 4, [], i % 2 === 0), i % 2 === 0 ? "STORAGE_LOCAL" : "WIRE_SANDBOX")); } catch (e) { assert.ok(e instanceof CdeError); }
  }
  let accepted = 0;
  for (let i = 0; i < 20000; i++) {
    let bytes: Uint8Array;
    if (i % 4 === 0) {
      bytes = new Uint8Array(4 + Math.floor(rnd() * 24)).map(() => Math.floor(rnd() * 256));
      bytes.set([0x50, 0x43, 0x01, rnd() < 0.8 ? 0 : Math.floor(rnd() * 8)]);
    } else {
      bytes = seeds[Math.floor(rnd() * seeds.length)].slice();
      for (let k = 0, n = 1 + Math.floor(rnd() * 3); k < n && bytes.length > 4; k++) {
        const at = 3 + Math.floor(rnd() * (bytes.length - 3));
        bytes[at] = rnd() < 0.5 ? Math.floor(rnd() * 256) : bytes[at] ^ (1 << Math.floor(rnd() * 8));
      }
      if (rnd() < 0.2) bytes = bytes.subarray(0, 4 + Math.floor(rnd() * (bytes.length - 4)));
    }
    for (const p of PROFILES) {
      let v: unknown;
      try { v = dec(bytes, p); } catch (e) { assert.ok(e instanceof CdeError, `case ${i} (${p}): decode threw ${(e as Error)?.stack}\n${hex(bytes)}`); continue; }
      accepted++;
      let again!: Uint8Array;
      try { again = enc(v, p); } catch (e) { assert.fail(`case ${i} (${p}): accepted bytes could not be re-encoded: ${e}\n${hex(bytes)}`); }
      if (p !== "STORAGE_LOCAL") assert.deepEqual(again, bytes, `case ${i} (${p}): accepted wire bytes are not canonical\n${hex(bytes)}`);
      else assert.deepEqual(enc(dec(again, p), p), again, `case ${i}`);
    }
  }
  assert.ok(accepted > 500, `only ${accepted} mutated inputs were accepted`);
});
