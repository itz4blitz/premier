// SPDX-License-Identifier: MIT OR Apache-2.0
// Stage third-party dependencies separately from the Premier tarballs published to npm.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadAll } from "js-yaml";
import { TARGETS } from "../packages/compiler-binaries/generate.ts";

const output = process.argv[2];
assert.ok(output, "Usage: node scripts/stage-install-deps.ts <output-dir>");
const version = JSON.parse(readFileSync("packages/cli/package.json", "utf8")).dependencies.esbuild;
assert.match(version, /^\d+\.\d+\.\d+$/);
const locks = loadAll(readFileSync("pnpm-lock.yaml", "utf8")) as {
  packages: Record<string, { resolution: { integrity: string } }>;
}[];
const lock = locks.find(doc => doc.packages?.["esbuild@" + version]);
assert.ok(lock, "Missing esbuild in pnpm-lock.yaml");
mkdirSync(output, { recursive: true });
await Promise.all(["esbuild", ...TARGETS.map(target => "@esbuild/" + target)].map(async name => {
  const key = name + "@" + version;
  const integrity = lock.packages[key]?.resolution.integrity;
  assert.ok(integrity, "Missing locked integrity for " + key);
  const url = `https://registry.npmjs.org/${name}/-/${path.posix.basename(name)}-${version}.tgz`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  assert.ok(response.ok, `${key} returned HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), integrity, key);
  writeFileSync(path.join(output, name.replace("@esbuild/", "esbuild-") + ".tgz"), bytes);
}));
