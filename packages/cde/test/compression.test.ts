// SPDX-License-Identifier: MIT OR Apache-2.0
// Inline deflate-raw framing, 90% keep threshold, WIRE_EXTERNAL deflate rejection, and 4 MiB streaming zip-bomb guard.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CdeError,
  DEFAULT_INLINE_COMPRESS_THRESHOLD,
  FLAG_CYCLES,
  FLAG_DEFLATE,
  MAGIC,
  PROFILES,
  decodeFramed,
  deflateRawStream,
  encode,
  encodeFramed,
  inflateRawBounded,
} from "../src/index.ts";

const code = (c: string) => (e: unknown): boolean => e instanceof CdeError && e.code === `PREMIER_E_CDE_${c}`;

test("encodeFramed leaves payloads <= 4 KiB uncompressed and compresses larger compressible payloads", async () => {
  const small = { msg: "a".repeat(2_000) };
  const smallFramed = await encodeFramed(small, "STORAGE_LOCAL");
  assert.equal(smallFramed[3] & FLAG_DEFLATE, 0);
  assert.deepEqual(await decodeFramed(smallFramed, "STORAGE_LOCAL"), small);

  const large = { messages: Array.from({ length: 120 }, (_, i) => ({ role: "assistant", i, text: "hello durable agent world ".repeat(8) })) };
  const raw = encode(large, "STORAGE_LOCAL");
  assert.ok(raw.byteLength > DEFAULT_INLINE_COMPRESS_THRESHOLD);
  const framed = await encodeFramed(large, "STORAGE_LOCAL");
  assert.equal(framed[3] & FLAG_DEFLATE, FLAG_DEFLATE);
  assert.ok(framed.byteLength < raw.byteLength * 0.5, `expected strong compression, got ${framed.byteLength} vs ${raw.byteLength}`);
  assert.deepEqual(await decodeFramed(framed, "STORAGE_LOCAL"), large);
});

test("encodeFramed skips compression when ratio >= 90% (incompressible bytes) or under WIRE_EXTERNAL", async () => {
  // Deterministic pseudo-random bytes that cannot compress below 90%.
  const rand = new Uint8Array(12_000);
  let s = 0x12345678;
  for (let i = 0; i < rand.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    rand[i] = s >>> 24;
  }
  const framed = await encodeFramed(rand, "STORAGE_LOCAL");
  assert.equal(framed[3] & FLAG_DEFLATE, 0);
  assert.deepEqual(await decodeFramed(framed, "STORAGE_LOCAL"), rand);

  const wireVal = { text: "compressible ".repeat(600) };
  const wireFramed = await encodeFramed(wireVal, "WIRE_EXTERNAL");
  assert.equal(wireFramed[3] & FLAG_DEFLATE, 0);
});

test("encodeFramed + decodeFramed preserve FLAG_CYCLES alongside FLAG_DEFLATE in STORAGE_LOCAL", async () => {
  const shared = { payload: "repeated-json-content-".repeat(400) };
  const cyclic: Record<string, unknown> = { a: shared, b: shared };
  cyclic.self = cyclic;
  const framed = await encodeFramed(cyclic, "STORAGE_LOCAL");
  assert.equal(framed[3] & (FLAG_DEFLATE | FLAG_CYCLES), FLAG_DEFLATE | FLAG_CYCLES);
  const out = (await decodeFramed(framed, "STORAGE_LOCAL")) as Record<string, unknown>;
  assert.equal(out.self, out);
  assert.equal(out.a, out.b);
});

test("WIRE_EXTERNAL hard-rejects FLAG_DEFLATE payloads", async () => {
  const framed = await encodeFramed({ big: "z".repeat(10_000) }, "STORAGE_LOCAL");
  assert.equal(framed[3] & FLAG_DEFLATE, FLAG_DEFLATE);
  await assert.rejects(() => decodeFramed(framed, "WIRE_EXTERNAL"), code("DEFLATE_FORBIDDEN"));
});

test("streaming inflateRawBounded aborts zip bombs immediately at 4 MiB ceiling", async () => {
  assert.equal(PROFILES.STORAGE_LOCAL.maxDecompressedBytes, 4 * 1024 * 1024);
  // Build a 6 MiB raw CBOR envelope of zeros -> compresses to ~6 KiB!
  const bombPayload = new Uint8Array(6 * 1024 * 1024);
  const compressedBomb = await deflateRawStream(bombPayload);
  assert.ok(compressedBomb.byteLength < 20_000, `expected tiny zip bomb, got ${compressedBomb.byteLength}`);

  await assert.rejects(() => inflateRawBounded(compressedBomb, 4 * 1024 * 1024), code("DECOMPRESS_LIMIT_EXCEEDED"));
  await assert.rejects(() => inflateRawBounded(compressedBomb, 65_536), code("DECOMPRESS_LIMIT_EXCEEDED"));

  const envelope = new Uint8Array(4 + compressedBomb.byteLength);
  envelope.set(MAGIC, 0);
  envelope[3] = FLAG_DEFLATE;
  envelope.set(compressedBomb, 4);
  await assert.rejects(() => decodeFramed(envelope, "STORAGE_LOCAL"), code("DECOMPRESS_LIMIT_EXCEEDED"));
  await assert.rejects(() => decodeFramed(envelope, "WIRE_SANDBOX"), code("DECOMPRESS_LIMIT_EXCEEDED"));
});

test("corrupt deflate stream fails with PREMIER_E_CDE_DECOMPRESS_FAILED", async () => {
  const corrupt = new Uint8Array([0x50, 0x43, 0x01, FLAG_DEFLATE, 0xff, 0xff, 0xff, 0x00]);
  await assert.rejects(() => decodeFramed(corrupt, "STORAGE_LOCAL"), code("DECOMPRESS_FAILED"));
});
