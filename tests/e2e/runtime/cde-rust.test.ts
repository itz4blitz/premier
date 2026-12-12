// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  CdeError, Tagged, decode, decodeFramed, encode, encodeFramed, type DecodeProfileName,
} from "../../../packages/cde/src/index.ts";

const profiles: DecodeProfileName[] = ["WIRE_EXTERNAL", "WIRE_SANDBOX", "STORAGE_LOCAL"];
const hex = (input: Uint8Array) => Buffer.from(input).toString("hex");
function rust(lines: string[]) {
  // CI hands off this checkout's example alongside the CLI so the Node runners need no Rust build.
  const binary = process.env.PREMIER_CDE_BIN;
  const run = spawnSync(binary || "cargo", binary ? [] : ["run", "--locked", "--quiet", "-p", "premier_cde", "--example", "conformance"], {
    input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 16_777_216, windowsHide: true,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr.slice(0, 2000));
  const results = run.stdout.trim().split(/\r?\n/);
  assert.equal(results.length, lines.length);
  return results;
}

test("Rust and TypeScript agree on canonical bytes and local graph references", () => {
  let state = 1234567;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const floats = new DataView(new ArrayBuffer(8));
  const numeric = Array.from({ length: 1000 }, () => {
    floats.setUint32(0, random());
    floats.setUint32(4, random());
    return floats.getFloat64(0);
  });
  const corpus: unknown[] = [
    [false, true, null, undefined, -0, 0, 0n, -1n, 1n << 256n, -(1n << 200n), (1n << 32768n) - 1n],
    [23, 24, -25, 255, 256, 65535, -65536, 65536, 2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
    [2 ** -24, 2 ** -25, 1.5, Math.fround(1.1), Math.PI, Infinity, -Infinity, NaN, Number.MIN_VALUE, Number.MAX_VALUE],
    numeric, numeric.map(Math.fround), new Uint8Array(4096).map(() => random() >>> 24),
    ["", "\uFEFF", "mañana", "日本語", "🦊", "x".repeat(65536)],
    new Map<unknown, unknown>([[true, null], [4n, new Set(["z", "abc", "x"])], [{ y: 1, x: 2 }, [55]]]),
    { z: { x: undefined }, "💡": new Date(-1234567), a: new URL("https://example.com/notes?id=3") },
    /foo\/bar[0-9]+/giu, new Tagged(40962, { name: "Declined", code: "DENIED" }), new Tagged(40964, { token: "test" }),
  ];
  const shared = new Map<unknown, unknown>();
  const local = { shared, twice: [shared, shared] };
  shared.set(local, new Set([shared, local]));
  const secret = new Tagged(40965, { keyName: "EXAMPLE" });
  const lines: string[] = [], expected: string[] = [];
  for (const p of profiles) {
    const cases = p === "STORAGE_LOCAL" ? [...corpus, local, [secret, secret],
      new Tagged(40963, { kind: "cell" }), new Tagged(40965, { keyName: "EXAMPLE" }),
      new Tagged(40966, { id: "blob" }), new Tagged(40967, { fn: "start" })] : corpus;
    for (const value of cases) {
      const bytes = hex(encode(value, p));
      lines.push(p + " raw " + bytes);
      expected.push(bytes);
    }
  }
  const actual = rust(lines);
  for (const [i, bytes] of expected.entries()) {
    assert.ok(bytes === actual[i], "conformance case " + i + " returned " + actual[i].slice(0, 70));
  }
});

test("wire decoders agree on malformed frames and deterministic mutations", () => {
  const lines: string[] = [], expected: string[] = [];
  for (const p of profiles) {
    const valid = encode({ nested: ["abc", 2n, null, 1.5, false] }, p);
    function check(bytes: Uint8Array) {
      lines.push(p + " raw " + hex(bytes));
      try { expected.push(hex(encode(decode(bytes, p), p))); }
      catch (error) {
        assert.ok(error instanceof CdeError);
        expected.push(error.code);
      }
    }
    for (const raw of ["", "504301", "504301001805", "50430100f98000", "50430100a2616201616102",
      "50430100d9a005616b", "50430100c24100", "50430100d9a005a0", "50430100a16b636f6e7374727563746f7201",
      "50430100d82382615b6167", "50430100d9a008656e6f706521", "5043010482d81d00d81ca0",
      "50430104d9a002d81c80", "5043010482d81c80d9a002d81d00"]) {
      check(Buffer.from(raw, "hex"));
    }
    for (let i = 4; i < valid.length; i++) {
      check(valid.subarray(0, i));
      for (let k = 0; k < 8; k++) {
        const changed = valid.slice();
        changed[i] ^= 1 << k;
        check(changed);
      }
    }
  }
  const actual = rust(lines);
  for (const [i, line] of lines.entries()) assert.equal(actual[i], expected[i], line);
});

test("both codecs read each other's compressed frames and Rust bounds the inflated output", async () => {
  const value = { text: "CDE checkpoint ".repeat(4000), data: Array.from({ length: 8192 }, (_, i) => i % 97) };
  const p = "STORAGE_LOCAL";
  const frame = await encodeFramed(value, p);
  const plain = encode(value, p);
  const stored = Buffer.concat([Buffer.from("50430101", "hex"), deflateRawSync(plain.subarray(4), { level: 0 })]);
  const oversize = Buffer.concat([Buffer.from("50430101", "hex"), deflateRawSync(Buffer.alloc(4_194_305))]);
  const [dynamic, raw, fixed, bomb] = rust([
    p + " raw " + hex(frame), p + " raw " + hex(stored),
    p + " framed " + hex(plain), p + " raw " + hex(oversize),
  ]);
  assert.equal(dynamic, hex(plain));
  assert.equal(raw, hex(plain));
  const zipped = Buffer.from(fixed, "hex");
  assert.equal(zipped[3], 1);
  assert.deepEqual(await decodeFramed(zipped, p), value);
  assert.equal(bomb, "PREMIER_E_CDE_DECOMPRESS_LIMIT_EXCEEDED");
});
