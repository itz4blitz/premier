// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/decode-checkpoints.ts > report.json
// This isolates the decoder. Latencies are per-record means over each batch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import type * as Codec from "../packages/cde/src/index.ts";

const base = "c9bb69b", path = "packages/cde/src/index.ts";
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const code = [git("show", base + ":" + path), readFileSync(path, "utf8")].map(s => s.replaceAll("\r\n", "\n"));
const hashes = code.map(s => createHash("sha256").update(s).digest("hex"));
assert.notEqual(hashes[0], hashes[1]);
const codecs: (typeof Codec)[] = await Promise.all(code.map(s => {
  const js = stripTypeScriptTypes(s);
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}));

const cases = [
  ["ASCII", "order", "packing"],
  ["UTF8 value", "order", "café 📦"],
  ["UTF8 key", "注文", "packing"],
  ["BOM", "\ufeff鍵", "\ufeff📦"],
  ["Long UTF8", "order", "é".repeat(32)],
  ["General", "注文", "📦".repeat(150)],
];
const trials = 256, warmups = 64, batch = 64;
const quantile = (samples: number[], q: number) =>
  +samples.toSorted((a, b) => a - b)[Math.ceil(q * samples.length) - 1].toFixed(3);
const rows = cases.map(([name, key, text]) => {
  const value = { format: 1, name: "shipping", plan: JSON.stringify(["a".repeat(64), "b".repeat(64)]),
    scope: "481c8848-c3c1-44df-8a9c-33bb22b0b914", count: 2, phase: "waiting",
    frame: { $pc: 2, $loop: 0, $rng: 0, $resSlot: "ev", s: { req: { steps: 1, [key]: text } } }, event: "go" };
  const bytes = codecs[0].encode(value, "STORAGE_LOCAL");
  assert.deepEqual(bytes, codecs[1].encode(value, "STORAGE_LOCAL"));
  assert.equal(bytes.length > 512, name === "General");
  for (const codec of codecs) assert.deepEqual(codec.decode(bytes, "STORAGE_LOCAL"), value);
  const samples: number[][] = [[], []];
  for (let i = -warmups; i < trials; ++i) {
    for (const side of i % 2 ? [1, 0] : [0, 1]) {
      const { decode } = codecs[side];
      let sum = 0;
      const start = performance.now();
      for (let j = 0; j < batch; ++j) {
        const head = decode(bytes, "STORAGE_LOCAL") as typeof value;
        sum += (head.frame.s.req[key] as string).length;
      }
      const elapsed = 1000 * (performance.now() - start) / batch;
      assert.equal(sum, batch * text.length);
      if (i >= 0) samples[side].push(+elapsed.toFixed(5));
    }
  }
  const [before, after] = samples.map(s => ({ p50: quantile(s, .5), p95: quantile(s, .95) }));
  return { name, bytes: bytes.length, before, after, samples };
});
console.log(JSON.stringify({ base, revision: git("rev-parse", "--short", "HEAD").trim(), hashes,
  node: process.version, date: new Date().toISOString(), units: "microseconds per decode in a batch",
  trials, warmups, batch, rows }, null, 2));
