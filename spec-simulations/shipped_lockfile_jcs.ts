// SPDX-License-Identifier: MIT OR Apache-2.0
// Shipped code: `premier-compile lock-verify` (crates/premier_lock) on the example lockfile and on edited copies of it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCompiler, type CompilerEnvelope } from "../packages/cli/src/index.ts";

const example = fileURLToPath(new URL("../docs/specs/types-lock.v1.example.json", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premier-lock-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

function verifyFile(file: string): { exitCode: number; envelope: CompilerEnvelope } {
  const res = runCompiler(["lock-verify", file, "--json"]);
  return { exitCode: res.exitCode, envelope: JSON.parse(res.stdout) as CompilerEnvelope };
}
function verify(name: string, text: string) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return verifyFile(file);
}
const codes = (r: { envelope: CompilerEnvelope }) => r.envelope.diagnostics.map((d) => d.code);

// 1. The example in docs/specs verifies as written.
const ok = verifyFile(example);
assert.equal(ok.exitCode, 0, JSON.stringify(ok.envelope.diagnostics));
assert.equal(ok.envelope.ok, true);
console.log("PASS [example]: docs/specs/types-lock.v1.example.json verifies");

// 2. Whitespace and key order are not part of the hash; any value is.
const doc = JSON.parse(fs.readFileSync(example, "utf8")) as Record<string, unknown>;
const reordered = Object.fromEntries(Object.entries(doc).reverse());
assert.equal(verify("reordered.json", JSON.stringify(reordered, null, 4)).exitCode, 0, "key order and whitespace must not matter");
const tampered = verify("tampered.json", JSON.stringify({ ...doc, schemaVersion: 2 }));
assert.equal(tampered.exitCode, 1);
assert.deepEqual(codes(tampered), ["LOCK_INTEGRITY"]);
console.log("PASS [canonical form]: reordered keys and whitespace verify; an edited value is LOCK_INTEGRITY");

// 3. A number the canonical form cannot write exactly is refused, not rounded.
const unsafe = verify("unsafe.json", JSON.stringify(doc).replace(/\}$/, ',"n":9007199254740993}'));
assert.equal(unsafe.exitCode, 1);
assert.equal(unsafe.envelope.ok, false);
console.log(`PASS [numbers]: an integer past 2^53 is refused (${codes(unsafe).join(", ")})`);

console.log("ALL shipped lockfile checks passed");
