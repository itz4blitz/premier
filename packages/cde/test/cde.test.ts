// SPDX-License-Identifier: MIT OR Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { CdeError, coerceErrorCause, decode, encode } from "../src/index.ts";

const SPEC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "docs",
  "specs",
  "PREMIER_CDE_WIRE_SPEC.md",
);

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

test("decodes all 12 normative TV-01..TV-12 vectors and re-encodes TV-01..TV-11 byte-for-byte", () => {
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

    const flags = raw[3];
    if ((flags & 0x05) === 0) {
      const re = encode(decoded, { spillover: (flags & 0x02) !== 0 });
      assert.deepEqual(re, raw, `${id} byte-for-byte re-encode mismatch`);
    }
  }
  assert.equal(count, 12);
});

test("rejects prototype keys, internal tags on WIRE_EXTERNAL, and non-canonical map order", () => {
  const protoBytes = hexToBytes("50430100a1695f5f70726f746f5f5f01");
  assert.throws(() => decode(protoBytes, "STORAGE_LOCAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_FORBIDDEN_KEY");

  const secretRef = encode({ $tag: 40965, payload: "OPENAI_API_KEY" });
  assert.throws(() => decode(secretRef, "WIRE_EXTERNAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_FORBIDDEN_TAG");
  assert.deepEqual(decode(secretRef, "STORAGE_LOCAL"), { $tag: 40965, payload: "OPENAI_API_KEY" });

  const unsorted = hexToBytes("50430100a2616201616102");
  assert.throws(() => decode(unsorted, "WIRE_EXTERNAL"), (e: unknown) => e instanceof CdeError && e.code === "PREMIER_E_CDE_NON_CANONICAL_MAP_ORDER");
});

test("coerceErrorCause caps non-Storable cause chains strictly at depth 5", () => {
  let err: Error = Object.assign(new Error("root"), { status: 503 });
  for (let i = 1; i < 8; i++) err = new Error(`wrap-${i}`, { cause: err });
  const coerced = coerceErrorCause(err);
  let depth = 0;
  let cur = coerced;
  while (cur) { depth++; cur = cur.cause; }
  assert.equal(depth, 5);
});
