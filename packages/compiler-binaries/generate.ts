// SPDX-License-Identifier: MIT OR Apache-2.0
// Writes the per-platform compiler packages (`@premierdev/compiler-<os>-<cpu>`) next to this file. Each one holds only
// the native `premier-compile` and `premier-lsp` binaries, which the release workflow (or scripts/pack-smoke.ts) puts in place before
// packing, and the two licence texts; the binaries are never committed. `@premierdev/cli` lists them all as optionalDependencies, so an install
// brings the one whose `os` and `cpu` match.
// Run it after changing TARGETS or the version: node packages/compiler-binaries/generate.ts

import fs from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname;

export const TARGETS = ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];
// The existing Windows package carries both native architectures.
export const PACKAGE_TARGETS = TARGETS.filter((target) => target !== "win32-arm64");

export function binaryName(os: string): string {
  return os === "win32" ? "premier-compile.exe" : "premier-compile";
}

export function lspBinaryName(os: string): string {
  return os === "win32" ? "premier-lsp.exe" : "premier-lsp";
}

/** Every generated file, keyed by its path relative to this directory. */
export function platformPackageFiles(): Record<string, string> {
  const { version } = JSON.parse(fs.readFileSync(path.join(HERE, "..", "cli", "package.json"), "utf8")) as { version: string };
  const files: Record<string, string> = {};
  for (const target of PACKAGE_TARGETS) {
    const [os, cpu] = target.split("-");
    const name = `@premierdev/compiler-${target}`;
    const cpus = os === "win32" ? ["x64", "arm64"] : [cpu];
    const binaries = [binaryName(os), lspBinaryName(os)];
    const description = `The Premier compiler and language server binaries for ${os} ${cpus.join(" and ")}. Installed by @premierdev/cli.`;
    const manifest = {
      name,
      version,
      description,
      license: "MIT OR Apache-2.0",
      repository: { type: "git", url: "git+https://github.com/itz4blitz/premier.git", directory: `packages/compiler-binaries/${target}` },
      homepage: "https://premier.dev",
      os: [os],
      cpu: cpus,
      // No "libc": the release workflow links the Linux binaries statically against musl, so one runs on glibc and on Alpine.
      files: [...binaries, ...(os === "win32" ? binaries.map((file) => `arm64/${file}`) : []), "LICENSE-MIT", "LICENSE-APACHE"],
      // The licence texts are copied in for the pack and removed after it, as in every other package.
      scripts: { prepack: "node ../../../scripts/pack-licences.ts", postpack: "node ../../../scripts/pack-licences.ts --remove" },
      publishConfig: { access: "public" },
    };
    files[`${target}/package.json`] = JSON.stringify(manifest, null, 2) + "\n";
    files[`${target}/README.md`] =
      `# ${name}\n\n${description}\n\nDo not depend on this package directly: install \`@premierdev/cli\`, which picks the package for your platform.\n\n` +
      `Part of [Premier](https://github.com/itz4blitz/premier). Licensed under MIT OR Apache-2.0.\n`;
  }
  return files;
}

if (import.meta.main) {
  for (const [rel, content] of Object.entries(platformPackageFiles())) {
    fs.mkdirSync(path.dirname(path.join(HERE, rel)), { recursive: true });
    fs.writeFileSync(path.join(HERE, rel), content);
  }
  console.log(`Wrote ${PACKAGE_TARGETS.length} platform packages under ${HERE}`);
}
