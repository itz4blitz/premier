// SPDX-License-Identifier: MIT OR Apache-2.0
// Compare the current cell implementation to its predecessor on exactly
// the same adapters and compiler output. No prior source runs on import.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function loadDispatchBaseline(revision: "6857870" | "c1f85cf" = "c1f85cf") {
  const root = resolve(import.meta.dirname, "..");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", cwd: root, maxBuffer: 4e6 });
  const baseline = git("rev-parse", revision).trim();
  const current = git("rev-parse", "HEAD").trim();
  const entry = "packages/runtime/src/index.ts";
  assert.equal(git("diff", "--name-only", "HEAD", "--", "packages").trim(), "", "Use a clean package build");
  const paths = [entry, "packages/testing/src/index.ts"];
  if (revision === "6857870") paths.push("packages/runtime/src/schema.ts", "packages/runtime/src/node-sqlite.ts");
  const changed = git("diff", "--name-only", baseline, "--", "packages").trim().split("\n")
    .filter(name => name.includes("/src/"));
  assert.deepEqual(changed, revision === "6857870" ? [...paths].sort() : [entry], "Another runtime dependency changed");
  const files = new Map(paths.map(path =>
    [pathToFileURL(resolve(root, path)).href, git("cat-file", "blob", baseline + ":" + path)]));
  const used = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      return files.has(r.url) ? { ...r, url: r.url + "?baseline" } : r;
    },
    load(url, context, next) {
      if (!url.endsWith("?baseline")) return next(url, context);
      const source = files.get(url.split("?")[0]);
      assert.ok(source);
      used.add(url);
      return { shortCircuit: true, format: "module-typescript", source };
    },
  });
  try {
    const { createTestRuntime } = await import("../packages/testing/src/index.ts");
    const { PremierCellRuntime } = await import("../packages/runtime/src/index.ts");
    const { openNodeSqliteStorage } = await import("../packages/runtime/src/node-sqlite.ts");
    assert.equal(used.size, files.size);
    return { createTestRuntime, PremierCellRuntime, openNodeSqliteStorage, provenance: { baseline, current,
      runtimeSha256: createHash("sha256").update(readFileSync(resolve(root, entry))).digest("hex") } };
  } finally { hooks.deregister(); }
}
