// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import util from "node:util";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { CdeError, Tagged, decode, encode } from "../src/index.ts";
import { Secret, SecretRef, coerceErrorCause, createRegisteredError, getRegisteredError } from "../../core/src/index.ts";

const SPEC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "docs",
  "specs",
  "PREMIER_CDE_WIRE_SPEC.md",
);

test("growing a checkpoint around a large field preserves trailing values and exact byte limits", () => {
  for (const n of [511, 512, 513, 65_535, 65_536]) {
    const bytes = new Uint8Array(n).fill(0x5a);
    for (const value of [bytes, "s".repeat(n)]) {
      const record = { field: value, done: true, next: { key: "x".repeat(160), count: 42 } };
      const encoded = encode(record, "STORAGE_LOCAL");
      assert.equal(encoded.buffer.byteLength, encoded.length);
      assert.deepEqual(decode(encoded, "STORAGE_LOCAL"), record);
      assert.deepEqual(encode(record, "STORAGE_LOCAL", { maxBytes: encoded.length }), encoded);
      assert.throws(() => encode(record, "STORAGE_LOCAL", { maxBytes: encoded.length - 1 }),
        { code: "PREMIER_E_CDE_MAX_BYTES_EXCEEDED" });
      for (const profile of ["WIRE_EXTERNAL", "WIRE_SANDBOX"] as const) {
        const wire = encode(record, profile);
        assert.deepEqual(decode(wire, profile), record);
        assert.deepEqual(encode({ next: record.next, done: true, field: value }, profile), wire);
      }
    }
  }
});

test("decoded byte strings own their bytes even when the transport reuses a Node Buffer", () => {
  const packet = Buffer.from(encode(new Uint8Array([1, 2, 3]), "STORAGE_LOCAL"));
  const bytes = decode(packet, "STORAGE_LOCAL") as Uint8Array;
  packet.fill(0);
  assert.deepEqual(bytes, new Uint8Array([1, 2, 3]));
});

function hexToBytes(hexStr: string): Uint8Array {
  const clean = hexStr.replace(/[^0-9a-fA-F]/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function inflateRawBounded(buf: Uint8Array, maxBytes: number): Uint8Array {
  const res = zlib.inflateRawSync(buf, { maxOutputLength: maxBytes });
  return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
}

test("decodes all 12 normative TV-01..TV-12 vectors and re-encodes them byte-for-byte", () => {
  const specText = fs.readFileSync(SPEC_PATH, "utf8");
  const tvRegex = /### (TV-\d+):[^\r\n]*\r?\n[\s\S]*?\*\*Byte Length:\*\* `(\d+)` bytes[\s\S]*?```text\r?\n([\s\S]*?)\r?\n[ \t]*```/g;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = tvRegex.exec(specText)) !== null) {
    const [, id, expectedLenStr, hexBlock] = m;
    const raw = hexToBytes(hexBlock);
    assert.equal(raw.length, Number(expectedLenStr), `${id} byte length`);
    const decoded = decode(raw, "STORAGE_LOCAL", { inflateRaw: inflateRawBounded });
    count++;

    // Every uncompressed vector re-encodes byte-for-byte: storage keeps the decoded order, and the vectors are canonical.
    if ((raw[3] & 0x01) === 0) {
      assert.deepEqual(encode(decoded, "STORAGE_LOCAL"), raw, `${id} byte-for-byte re-encode mismatch`);
      const wireOk = (raw[3] & 0x04) === 0 && !["TV-10", "TV-12"].includes(id);
      if (wireOk) assert.deepEqual(encode(decode(raw, "WIRE_EXTERNAL"), "WIRE_EXTERNAL"), raw, `${id} wire re-encode mismatch`);
    }
  }
  assert.equal(count, 12);
});

test("small checkpoint records preserve canonical lengths, flags, limits and storage key order", () => {
  const record = { req: { steps: 10 }, acc: 0x01020304 };
  const expected = hexToBytes("50430100 a2 63 726571 a1 65 7374657073 0a 63 616363 1a 01020304");
  assert.deepEqual(encode(record, "STORAGE_LOCAL"), expected);
  assert.deepEqual(decode(expected, "STORAGE_LOCAL"), record);
  for (const key of ["", "\0A\x7f", "a".repeat(23), "a".repeat(24), "Aé", "x\uFEFF", "abc🌻"]) {
    const utf8 = new TextEncoder().encode(key);
    const size = utf8.length < 24 ? [0x60 + utf8.length] : [0x78, utf8.length];
    const bytes = new Uint8Array([0x50, 0x43, 1, 0, 0xa1, ...size, ...utf8, 0x20]);
    for (const profile of ["STORAGE_LOCAL", "WIRE_EXTERNAL", "WIRE_SANDBOX"] as const) {
      assert.deepEqual(encode({ [key]: -1 }, profile), bytes);
      assert.deepEqual(decode(bytes, profile), { [key]: -1 });
    }
    assert.throws(() => encode({ [key]: -1 }, "STORAGE_LOCAL", { maxBytes: bytes.length - 2 }), { code: "PREMIER_E_CDE_MAX_BYTES_EXCEEDED" });
  }
});

test("rejects prototype keys, internal tags on WIRE_EXTERNAL, and non-canonical map order", () => {
  const protoBytes = hexToBytes("50430100a1695f5f70726f746f5f5f01");
  assert.throws(() => decode(protoBytes, "STORAGE_LOCAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_FORBIDDEN_KEY");

  const secretRef = encode(new SecretRef("OPENAI_API_KEY"), "STORAGE_LOCAL");
  assert.throws(() => decode(secretRef, "WIRE_EXTERNAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_FORBIDDEN_TAG");
  assert.deepEqual(decode(secretRef, "STORAGE_LOCAL"), new Tagged(40965, { keyName: "OPENAI_API_KEY" }));

  const unsorted = hexToBytes("50430100a2616201616102");
  assert.throws(() => decode(unsorted, "WIRE_EXTERNAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER");
});

test("roundtrips cyclic graphs (Tag 28/29), canonical Set (40960), URL (40968), and RegisteredError (40962)", () => {
  // Cyclic self-ref + diamond DAG identity
  const cyc: Record<string, unknown> = { name: "root" };
  cyc.self = cyc;
  const shared = { id: 7 };
  cyc.pair = [shared, shared];
  const bytes = encode(cyc, "STORAGE_LOCAL");
  assert.throws(() => decode(bytes, "WIRE_EXTERNAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_CYCLES_FORBIDDEN");
  const out = decode(bytes, "STORAGE_LOCAL") as Record<string, unknown>;
  assert.equal(out.self, out);
  const pair = out.pair as unknown[];
  assert.equal(pair[0], pair[1]);

  // Canonical Set permutation invariance (wire profiles)
  const s1 = encode(new Set(["b", "a", "aa"]), "WIRE_EXTERNAL");
  const s2 = encode(new Set(["aa", "a", "b"]), "WIRE_EXTERNAL");
  assert.deepEqual(s1, s2);
  const sOut = decode(s1, "WIRE_EXTERNAL") as Set<string>;
  assert.ok(sOut instanceof Set && sOut.size === 3 && sOut.has("aa"));

  // R29B #1 regression: Set/Map canonical sort MUST NOT swap Tag 28/29 ref indices!
  const objA = { z: 1 };
  const objB = { a: 1 };
  const setRefBytes = encode({ s: new Set([objA, objB]), refA: objA, refB: objB }, "STORAGE_LOCAL");
  const setRefOut = decode(setRefBytes, "STORAGE_LOCAL") as { s: Set<Record<string, number>>; refA: Record<string, number>; refB: Record<string, number> };
  assert.equal(setRefOut.refA.z, 1, "refA must NOT silently swap to objB");
  assert.equal(setRefOut.refB.a, 1, "refB must NOT silently swap to objA");
  assert.ok(setRefOut.s.has(setRefOut.refA) && setRefOut.s.has(setRefOut.refB));

  const xObj = { z: 1 };
  const yObj = { a: xObj };
  const forwardSafe = decode(encode(new Set([xObj, yObj]), "STORAGE_LOCAL"), "STORAGE_LOCAL") as Set<Record<string, unknown>>;
  assert.equal(forwardSafe.size, 2);

  // URL roundtrip
  const uBytes = encode(new URL("https://premier.dev/docs?a=1"), "WIRE_EXTERNAL");
  const uOut = decode(uBytes, "WIRE_EXTERNAL");
  assert.ok(uOut instanceof URL && uOut.href === "https://premier.dev/docs?a=1");

  // RegisteredError restores true instanceof
  const PaymentDeclined = createRegisteredError("PaymentDeclined", "PAYMENT_DECLINED");
  const errBytes = encode(new PaymentDeclined("insufficient funds"), "STORAGE_LOCAL");
  const decodedErr = decode(errBytes, "STORAGE_LOCAL", {
    resolveError: (code, _name, msg, cause) => {
      const Ctor = getRegisteredError(code);
      return Ctor ? new Ctor(msg, cause ? { cause } : undefined) : new Error(msg);
    },
  });
  assert.ok(decodedErr instanceof PaymentDeclined);
  assert.equal(decodedErr.message, "insufficient funds");
});

test("hard-rejects Secret instances, getter accessors, and Proxy traps in encode()", () => {
  const sec = new Secret("sk_live_supersecret_999");
  assert.throws(() => encode({ key: sec }, "STORAGE_LOCAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_SECRET_FORBIDDEN");

  const withGetter = Object.defineProperty({}, "evil", {
    enumerable: true,
    get() { return "side-effect"; },
  });
  assert.throws(() => encode(withGetter, "STORAGE_LOCAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_ACCESSOR_FORBIDDEN");

  let trapFired = false;
  const prox = new Proxy({}, { get() { trapFired = true; return 1; } });
  assert.throws(
    () => encode(prox, "STORAGE_LOCAL", { isProxy: util.types.isProxy }),
    (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_PROXY_FORBIDDEN",
  );
  assert.equal(trapFired, false);
});

test("coerceErrorCause caps depth 5, survives cycles, handles AggregateError, and scrubs active secrets", () => {
  let err: Error = Object.assign(new Error("root"), { status: 503 });
  for (let i = 1; i < 8; i++) err = new Error(`wrap-${i}`, { cause: err });
  const coerced = coerceErrorCause(err);
  let depth = 0;
  let cur = coerced;
  while (cur) { depth++; cur = cur.cause; }
  assert.equal(depth, 5);

  // Cyclic cause chain must never stack overflow
  const e1 = new Error("cycle-1") as Error & { cause?: unknown };
  const e2 = new Error("cycle-2", { cause: e1 });
  e1.cause = e2;
  const cycCoerced = coerceErrorCause(e1);
  assert.equal(cycCoerced?.cause?.cause?.name, "CircularError");

  // AggregateError + active secret scrubbing
  const rawSecret = "sk_live_top_secret_token_999";
  const agg = new AggregateError([new Error(`failed auth with ${rawSecret}`)], `top ${rawSecret}`);
  const scrubbed = coerceErrorCause(agg, 0, {
    scrub: (s) => s.replaceAll(rawSecret, "[REDACTED:Secret]"),
  });
  assert.ok(!JSON.stringify(scrubbed).includes(rawSecret));
  assert.equal(scrubbed?.errors?.[0]?.message, "failed auth with [REDACTED:Secret]");
});
