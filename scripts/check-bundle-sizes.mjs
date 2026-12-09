// SPDX-License-Identifier: MIT OR Apache-2.0
// Hard CI bundle-size & zero-eval gate (V0_1_IMPLEMENTATION_BLUEPRINT §1.3)
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const GATES = [
  { name: "@premier/core", entry: "packages/core/src/index.mjs", maxGzipBytes: 4096, forbid: ["eval(", "new Function"] },
  { name: "@premier/cde", entry: "packages/cde/src/index.mjs", maxGzipBytes: 4096, forbid: ["eval(", "new Function", "node:"] },
];

let failed = false;
for (const gate of GATES) {
  const full = path.join(ROOT, gate.entry);
  const src = fs.readFileSync(full, "utf8");
  const gz = zlib.gzipSync(Buffer.from(src, "utf8"), { level: 9 }).length;
  for (const banned of gate.forbid) {
    if (src.includes(banned)) {
      console.error(`FAIL [${gate.name}]: forbidden token "${banned}" found in ${gate.entry}`);
      failed = true;
    }
  }
  if (gz > gate.maxGzipBytes) {
    console.error(`FAIL [${gate.name}]: ${gz} B gzip > budget ${gate.maxGzipBytes} B`);
    failed = true;
  } else {
    console.log(`PASS [${gate.name}]: ${gz} B gzip <= ${gate.maxGzipBytes} B (zero forbidden imports)`);
  }
}

if (failed) process.exit(1);
