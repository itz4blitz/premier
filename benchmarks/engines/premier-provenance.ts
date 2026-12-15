// SPDX-License-Identifier: MIT OR Apache-2.0
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Capture once before timing. Hash the working tree as well as recording HEAD.
// Include all three source trees so newly imported runtime helpers count too.
export function premierProvenance() {
  const root = resolve(import.meta.dirname, "../..");
  const premierRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const hash = createHash("sha256");
  for (const pkg of ["cde", "core", "runtime"]) {
    const dir = resolve(root, "packages", pkg, "src");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter(name => name.endsWith(".ts")).map(name => name.replaceAll("\\", "/")).sort();
    for (const name of files) {
      const bytes = readFileSync(resolve(dir, name));
      hash.update(pkg + "/src/" + name + "\0" + bytes.length + "\0").update(bytes);
    }
  }
  return { premierRevision, premierSourceSha256: hash.digest("hex") };
}
