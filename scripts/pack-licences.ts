// SPDX-License-Identifier: MIT OR Apache-2.0
// Puts the two licence texts in the package being packed, and with --remove takes them out again, so every tarball
// carries them while the repository keeps one copy. Each package runs this as its "prepack" and "postpack" script,
// which pnpm pack and pnpm publish run in the package's directory.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
// Run from the root itself, --remove would delete the originals.
assert.notEqual(path.resolve(process.cwd()), ROOT, "run this from a package directory, as its prepack or postpack script");

for (const name of ["LICENSE-MIT", "LICENSE-APACHE"]) {
  const copy = path.join(process.cwd(), name);
  if (process.argv.includes("--remove")) fs.rmSync(copy, { force: true });
  else fs.copyFileSync(path.join(ROOT, name), copy);
}
