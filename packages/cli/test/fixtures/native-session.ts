// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { compileFile, createCompilerSession, generateLockfile, type CompilerSession } from "../../src/index.ts";

const source = Buffer.from(`// 🚚
import type { Shipment } from "./barrel";
export const Ship = premier.durable({ name: "ship" }, async (ctx, req: Shipment) => {
  await ctx.sleep("pause", "1s");
  return req.tag;
});`);
const file = path.resolve("ship.cell.ts");
const types = path.resolve("shipment.types.ts");
fs.writeFileSync(types, "export interface Shipment { tag: string }");
fs.writeFileSync("barrel.ts", 'export type { Shipment } from "./shipment.types.js";');
fs.writeFileSync(file, source);
const cli = compileFile(file);
assert.equal(cli.ok, true, JSON.stringify(cli.diagnostics));
const s = createCompilerSession();
assert.ok(s);
const padded = Buffer.concat([Buffer.from("!"), source, Buffer.from("!")]);
for (let i = 0; i < 4; i++) {
  const native: ReturnType<CompilerSession["compileSource"]> = s.compileSource(padded.subarray(1, -1), file, { sourceMap: true });
  assert.deepEqual({ ...native.metadata, jsCode: native.code, sourceMap: native.sourceMap }, cli.data);
}
assert.deepEqual(s.stats(), { compilations: 1, hits: 3, generation: 0 });
const lock = generateLockfile(file);
assert.equal(lock.ok, true);
assert.equal(s.verifyLockfile(Buffer.from(JSON.stringify(lock.data.lockfile))), lock.data.integrity);
assert.throws(() => s.verifyLockfile(Buffer.from(JSON.stringify({ ...lock.data.lockfile, integrity: "invalid" }))));
assert.throws(() => s.compileSource(Buffer.from([255]), file), /utf-8/i);
s.invalidate([path.resolve("unrelated.ts")]);
assert.equal(s.compileSource(source, file).sourceMap, undefined);
assert.equal(s.stats().compilations, 1);
fs.writeFileSync(types, "export interface Shipment { tag: string; stream: ReadableStream }");
s.invalidate([types]);
const bad = compileFile(file);
assert.equal(bad.ok, false);
assert.throws(() => s.compileSource(source, file), (error: unknown) => {
  assert.ok(error instanceof Error && "diagnostics" in error && "dependencies" in error);
  assert.deepEqual(error.diagnostics, bad.diagnostics);
  assert.deepEqual(error.dependencies, bad.data.dependencies);
  return true;
});
fs.writeFileSync(types, "export interface Shipment { tag: string }");
s.invalidate();
s.compileSource(source, file);
s.compileSource(source, file, { strict: true });
assert.equal(s.stats().compilations, 4);
assert.throws(() => s.compileSource(Buffer.from("const invalid = ;"), file));
process.env.PREMIER_NATIVE_BIN = "off";
assert.equal(createCompilerSession(), null);
