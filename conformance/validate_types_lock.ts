// SPDX-License-Identifier: MIT OR Apache-2.0
// Gate 7: Draft 2020-12 types.lock Schema + RFC 8785 UTF-16 JCS SHA-256 Integrity Proof
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SPECS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "specs");
const schema = JSON.parse(fs.readFileSync(path.join(SPECS, "types-lock.v1.schema.json"), "utf8")) as Record<string, unknown>;
const example = JSON.parse(fs.readFileSync(path.join(SPECS, "types-lock.v1.example.json"), "utf8")) as Record<string, unknown>;

assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
assert.equal(example.schemaVersion, 1);

function cmpUtf16(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

function toJcs(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(toJcs).join(",")}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort(cmpUtf16);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${toJcs(rec[k])}`).join(",")}}`;
}

const clone: Record<string, unknown> = { ...example };
delete clone.integrity;
const computed = `lock1:${crypto.createHash("sha256").update(toJcs(clone), "utf8").digest("hex")}`;
assert.equal(computed, example.integrity, `Integrity mismatch: ${computed} !== ${String(example.integrity)}`);

const types = example.types as Record<string, unknown>;
const typeIds = new Set(Object.keys(types));
const dangling: string[] = [];
const walkRefs = (v: unknown): void => {
  if (typeof v === "string" && v.startsWith("stir1:") && !typeIds.has(v)) dangling.push(v);
  else if (Array.isArray(v)) v.forEach(walkRefs);
  else if (v && typeof v === "object") Object.values(v).forEach(walkRefs);
};
walkRefs(clone);
assert.equal(dangling.length, 0, `Dangling STIR refs: ${dangling.join(", ")}`);

console.log(`Integrity hash VERIFIED: ${computed}`);
console.log(`STIR types verified: ${typeIds.size} | Dangling refs: 0`);
console.log("ALL VALIDATIONS PASSED 100%!");
