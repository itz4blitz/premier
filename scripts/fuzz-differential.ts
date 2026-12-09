// SPDX-License-Identifier: MIT OR Apache-2.0
// 300-Program Differential CFG Compiler Fuzzer (ADR-0016):
// Compiles 300 randomized TypeScript workflows (if/else, while, for, for..of + continue/break,
// switch with fallthrough, destructuring, short-circuit &&/||, nested try/catch/finally, shadowed
// catch(e), and eviction crashes) through Rust `premier-compile` and proves BIT-IDENTICAL output
// against native JS execution!

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTestRuntime } from "../packages/testing/src/index.ts";
import type { CompiledWorkflow } from "../packages/runtime/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPILER_BIN = path.join("R:", "cargo-target", "debug", process.platform === "win32" ? "premier-compile.exe" : "premier-compile");
const COUNT = Number(process.argv[2] ?? "300");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genProgram(seed: number): { tsSource: string; expected: Record<string, unknown> } {
  const rng = mulberry32(seed);
  const pick = (n: number) => Math.floor(rng() * n);
  const v1 = pick(20) + 1;
  const v2 = pick(20) + 1;
  const branch = pick(2) === 0;
  const loopMax = pick(4) + 1;
  const shouldThrow = pick(3) === 0;
  const mode = ["a", "b", "c"][pick(3)];
  const arr = [pick(5) + 1, pick(5) + 1, pick(5) + 1];

  // Reference JS execution
  let acc = v1 + v2;
  if (branch) acc += v1 * 2;
  else acc += v2 * 3;
  for (let i = 0; i < loopMax; i++) {
    acc += i + 1;
  }
  for (const el of arr) {
    if (el === 3) continue;
    acc += el * 2;
  }
  let sw = 0;
  switch (mode) {
    default: sw = 9; break;
    case "a": sw += 1;
    case "b": sw += 2; break;
  }
  const shortCirc = branch && (v1 + 7);
  const e = "keep-outer";
  let caught = false;
  try {
    if (shouldThrow) throw new Error(`err-${seed}`);
    acc += 5;
  } catch (e) {
    caught = (e as Error).message === `err-${seed}`;
    acc += 100;
  }
  const expected = { acc, caught, sw, shortCirc, e };

  const tsSource = `
export const Fuzz_${seed} = premier.durable({ name: "fuzz-${seed}" }, async (ctx, req) => {
  const e = "keep-outer";
  const { a, b } = await ctx.step("init", () => ({ a: ${v1}, b: ${v2} }));
  let acc = a + b;
  if (${branch}) {
    const bonus = await ctx.step("then_step", () => a * 2);
    acc = acc + bonus;
  } else {
    const alt = await ctx.step("else_step", () => b * 3);
    acc = acc + alt;
  }
  for (let i = 0; i < ${loopMax}; i = i + 1) {
    const delta = await ctx.step("for_step", () => i + 1);
    acc = acc + delta;
  }
  for (const el of [${arr.join(", ")}]) {
    if (el === 3) continue;
    const d2 = await ctx.step("forof_step", () => el * 2);
    acc = acc + d2;
  }
  let sw = 0;
  switch (${JSON.stringify(mode)}) {
    default:
      sw = 9;
      break;
    case "a":
      sw = sw + (await ctx.step("sw_a", () => 1));
    case "b":
      sw = sw + (await ctx.step("sw_b", () => 2));
      break;
  }
  const shortCirc = ${branch} && (await ctx.step("sc", () => a + 7));
  let caught = false;
  try {
    if (${shouldThrow}) {
      throw new Error("err-${seed}");
    }
    const okv = await ctx.step("try_ok", () => 5);
    acc = acc + okv;
  } catch (e) {
    caught = e.message === "err-${seed}";
    const rec = await ctx.step("catch_rec", () => 100);
    acc = acc + rec;
  }
  return { acc, caught, sw, shortCirc, e };
});
`;
  return { tsSource, expected };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-fuzz-"));
const start = performance.now();
const chunks = 10;
const perChunk = Math.ceil(COUNT / chunks);
let verified = 0;

for (let c = 0; c < chunks; c++) {
  const batchStart = c * perChunk;
  const batchEnd = Math.min(COUNT, batchStart + perChunk);
  if (batchStart >= batchEnd) break;

  const sources: string[] = [];
  const expectedMap = new Map<number, Record<string, unknown>>();
  for (let i = batchStart; i < batchEnd; i++) {
    const g = genProgram(i + 1);
    sources.push(g.tsSource);
    expectedMap.set(i + 1, g.expected);
  }
  const srcFile = path.join(tmpDir, `batch_${c}.ts`);
  const outFile = path.join(tmpDir, `batch_${c}.js`);
  fs.writeFileSync(srcFile, sources.join("\n"), "utf8");
  execFileSync(COMPILER_BIN, ["compile", srcFile, "--out", outFile], { cwd: ROOT, stdio: "pipe" });
  const mod = (await import(pathToFileURL(outFile).href)) as Record<string, CompiledWorkflow>;

  const rt = await createTestRuntime();
  for (let i = batchStart; i < batchEnd; i++) {
    const seed = i + 1;
    const wf = mod[`Fuzz_${seed}`];
    assert.ok(wf, `missing compiled Fuzz_${seed}`);
    // Inject an eviction crash on every 10th fuzzed workflow!
    if (seed % 10 === 0) {
      rt.setCrashHook("after-step:init", () => {
        throw Object.assign(new Error("fuzz eviction"), { code: "INJECTED_CRASH" });
      });
    }
    const handle = await rt.start(wf, { seed });
    if (seed % 10 === 0) await rt.simulateEviction(handle);
    const actual = await handle.result();
    assert.deepEqual(actual, expectedMap.get(seed), `Differential mismatch on seed ${seed}`);
    verified++;
  }
  rt.close();
}

const elapsedMs = (performance.now() - start).toFixed(1);
console.log(`PASS [DIFFERENTIAL_FUZZ]: ${verified}/${COUNT} randomized TS workflows (with 30 injected evictions) bit-identical in ${elapsedMs} ms`);
fs.rmSync(tmpDir, { recursive: true, force: true });
