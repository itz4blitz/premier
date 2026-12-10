// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkFile } from "../src/index.ts";

test("a compiler binary that cannot run is reported by path, not as a JSON parse error", () => {
  const notABinary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "premier-cli-")), "premier-compile.exe");
  fs.writeFileSync(notABinary, "not a program");
  const before = process.env.PREMIER_COMPILE_BIN;
  process.env.PREMIER_COMPILE_BIN = notABinary;
  try {
    assert.throws(() => checkFile("x.ts"), (e: Error) => e.message.includes("Could not run the Premier compiler") && e.message.includes(notABinary));
  } finally {
    if (before === undefined) delete process.env.PREMIER_COMPILE_BIN;
    else process.env.PREMIER_COMPILE_BIN = before;
  }
});
