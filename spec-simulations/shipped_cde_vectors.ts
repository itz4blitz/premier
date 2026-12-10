// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: @premierdev/cde against the vectors written in docs/specs/PREMIER_CDE_WIRE_SPEC.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import { CdeError, Tagged, decode, encode } from "../packages/cde/src/index.ts";

const spec = fs.readFileSync(new URL("../docs/specs/PREMIER_CDE_WIRE_SPEC.md", import.meta.url), "utf8");

function hex(s: string): Uint8Array {
  const clean = s.replace(/[^0-9a-fA-F]/g, "");
  return Uint8Array.from({ length: clean.length / 2 }, (_, i) => parseInt(clean.slice(i * 2, i * 2 + 2), 16));
}
// No output cap here on purpose: AV-01 then shows the decoder's own size check, not zlib's.
const inflateRaw = (buf: Uint8Array) => new Uint8Array(zlib.inflateRawSync(buf));

// 1. The twelve TV vectors decode, and every uncompressed one re-encodes to the same bytes.
const vectors = new Map<string, Uint8Array>();
for (const m of spec.matchAll(/### (TV-\d+):[^\r\n]*\r?\n[\s\S]*?\*\*Byte Length:\*\* `(\d+)` bytes[\s\S]*?```text\r?\n([\s\S]*?)\r?\n[ \t]*```/g)) {
  const [, id, len, block] = m as unknown as [string, string, string, string];
  const raw = hex(block);
  assert.equal(raw.length, Number(len), `${id} length`);
  const decoded = decode(raw, "STORAGE_LOCAL", { inflateRaw });
  if (((raw[3] as number) & 1) === 0) assert.deepEqual(encode(decoded, "STORAGE_LOCAL"), raw, `${id} re-encode`);
  vectors.set(id, raw);
}
assert.equal(vectors.size, 12);
console.log("PASS [TV decode]: 12 spec vectors decode; the uncompressed ones re-encode byte for byte");

// 2. Encoding the JS value each vector describes gives the vector, without decoding it first.
const node: Record<string, unknown> = { id: 1 };
node.self = node;
const fromScratch: Array<[string, unknown]> = [
  ["TV-01", [null, undefined, true, false, 0, -1, 42, "ok"]],
  ["TV-02", -0],
  ["TV-03", [NaN, Infinity, -Infinity, 0.5, 0.1]],
  ["TV-04", [0n, -1n, 18446744073709551616n, -18446744073709551617n]],
  ["TV-05", new Map<unknown, number>([["aa", 1], ["b", 2], [100, 3], [10, 4], [-1, 5], [true, 6]])],
  ["TV-06", node],
  ["TV-07", new Date("2026-01-01T00:00:00.123Z")],
  ["TV-08", /^cell-[a-f0-9]+$/gi],
];
// STORAGE_LOCAL keeps a Map in insertion order by design; the sorted bytes of TV-05 are what the wire profiles write.
for (const [id, value] of fromScratch) assert.deepEqual(encode(value, id === "TV-05" ? "WIRE_EXTERNAL" : "STORAGE_LOCAL"), vectors.get(id), `${id} encode from a JS value`);
assert.ok(Object.is(decode(vectors.get("TV-02") as Uint8Array, "STORAGE_LOCAL"), 0), "-0 is stored as +0");
// A tag the caller gave no reviver for decodes to a Tagged instance, never to a plain object that could be mistaken for user data.
assert.ok(decode(vectors.get("TV-10") as Uint8Array, "STORAGE_LOCAL") instanceof Tagged);
console.log(`PASS [TV encode]: ${fromScratch.length} vectors produced from JS values; unknown tags decode to Tagged`);

// 3. On the wire, key order does not depend on insertion order.
const entries = Array.from({ length: 40 }, (_, i) => [`k${(i * 7919) % 101}`, i] as [string, number]);
const sorted = encode(Object.fromEntries(entries), "WIRE_EXTERNAL");
for (let round = 0; round < 20; round++) {
  const shuffled = entries.map((e, i) => [e, (i * (round + 3) * 31) % 41] as const).sort((x, y) => x[1] - y[1]).map(([e]) => e);
  assert.deepEqual(encode(Object.fromEntries(shuffled), "WIRE_EXTERNAL"), sorted);
}
console.log("PASS [wire order]: 20 insertion orders of one 40-key object encode to the same WIRE_EXTERNAL bytes");

// 4. Reject vectors AV-01 to AV-08, with the code the spec names.
const zipBomb = new Uint8Array([0x50, 0x43, 0x01, 0x01, ...zlib.deflateRawSync(Buffer.concat([Buffer.from([0x5a, 0x00, 0x40, 0x00, 0x00]), Buffer.alloc(4_194_304)]))]);
const rejects: Array<[string, Uint8Array, string]> = [
  ["AV-01", zipBomb, "DECOMPRESS_LIMIT_EXCEEDED"],
  ["AV-02", hex("50430100" + "81".repeat(65) + "00"), "MAX_DEPTH_EXCEEDED"],
  ["AV-03a", hex("50430104d81d00"), "INVALID_SHARED_REF"],
  ["AV-03b", hex("5043010482d81d00d81ca0"), "INVALID_SHARED_REF"],
  ["AV-04a", hex("50430100a1695f5f70726f746f5f5fa167697341646d696ef5"), "FORBIDDEN_KEY"],
  ["AV-04b", hex("50430100a16b636f6e7374727563746f7201"), "FORBIDDEN_KEY"],
  ["AV-04c", hex("50430100a16970726f746f7479706501"), "FORBIDDEN_KEY"],
  ["AV-05", hex("504301001805"), "NON_CANONICAL_INT"],
  ["AV-06a", hex("50430100a2616101616102"), "DUPLICATE_KEY"],
  ["AV-07", hex("504301009f0102ff"), "INDEFINITE_LENGTH"],
  ["AV-08", hex("504301006568656c"), "UNEXPECTED_EOF"],
];
for (const [id, bytes, code] of rejects) {
  assert.throws(() => decode(bytes, "STORAGE_LOCAL", { inflateRaw }), (e: unknown) => e instanceof CdeError && e.code === `PREMIER_E_CDE_${code}`, id);
}
assert.throws(() => decode(hex("50430100a262626201616102"), "WIRE_EXTERNAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER", "AV-06b");
decode(hex("50430100" + "81".repeat(64) + "00"), "STORAGE_LOCAL"); // AV-02 control: depth 64 is allowed
assert.equal(({} as Record<string, unknown>).isAdmin, undefined);
console.log(`PASS [AV reject]: ${rejects.length + 1} reject vectors fail with the code the spec names`);

console.log("ALL shipped CDE checks passed");
