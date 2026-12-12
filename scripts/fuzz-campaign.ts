// SPDX-License-Identifier: MIT OR Apache-2.0
// Bound module-cache growth by using a fresh Node process for each range.
// Each child compares the first output of every batch byte-for-byte with the installed CLI.
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCompilerBinary } from "../packages/cli/src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "premier-campaign-"));
const program = join(import.meta.dirname, "fuzz-differential.ts");
const env = { ...process.env, PREMIER_COMPILE_BIN: resolveCompilerBinary() };
const total = 10_000;
const chunk = 250;
let next = 1;
let passed = 0;
let failed = false;
console.log(`Individual seed ranges logged in ${dir}`);

async function runRanges() {
  while (!failed && next <= total) {
    const seed = next;
    next += chunk;
    const log = join(dir, `seed-${seed}.log`);
    const fd = openSync(log, "wx");
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [program, "--batch", "--seed", String(seed), "--count", String(chunk)], {
          stdio: ["ignore", fd, fd], env, windowsHide: true,
        });
        child.once("error", reject);
        child.once("close", resolve);
      });
      const report = readFileSync(log, "utf8").split(/\r?\n/).find(line => line.startsWith("PASS [differential fuzz]"));
      if (code !== 0 || !report?.includes(`${chunk} random programs from seed ${seed}:`)) {
        failed = true;
        throw new Error(`Differential check failed for seeds ${seed}–${seed + chunk - 1}. See ${log}`);
      }
      passed += chunk;
      console.log(report);
    } finally {
      closeSync(fd);
    }
  }
}

await Promise.all(Array.from({ length: Math.min(6, availableParallelism()) }, runRanges));
if (passed !== total) throw new Error(`Only ${passed} of ${total} programs checked`);
console.log(`PASS [campaign]: ${passed} programs, seeds 1–${total}. Logs in ${dir}`);
