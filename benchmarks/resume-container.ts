// SPDX-License-Identifier: MIT OR Apache-2.0
// node benchmarks/resume-container.ts LOCAL_NODE_IMAGE [--smoke]
// No pulls, network, installs, native addons or Windows SQLite bind mounts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, statfsSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const packages = ["core", "cde", "client", "runtime", "testing", "cli"];
const args = process.argv.slice(2);
const smoke = args[1] === "--smoke";
const out = "target/benchmarks";
const manifest = out + "/resume-artifacts.json";
const node = (args: string[], cwd: string) => execFileSync(process.execPath, args, { cwd, stdio: "inherit" });

if (args[0] === "--guest") {
  assert.equal(import.meta.dirname, "/fixtures/benchmarks");
  const dir = mkdtempSync("/tmp/premier-");
  cpSync("/fixtures", dir, { recursive: true });
  const fsType = statfsSync(dir).type;
  assert.notEqual(fsType, 0x01021994, "SQLite needs a disk-backed working directory");
  const scope = join(dir, "node_modules/@premierdev");
  mkdirSync(scope, { recursive: true });
  for (const name of packages) symlinkSync(join(dir, "packages", name), join(scope, name));
  process.env.PREMIER_RESUME_ARTIFACTS = join(dir, manifest);
  console.log("Guest", process.version, process.platform, process.arch, "SQLite", process.versions.sqlite,
    "filesystem magic", fsType.toString(16));
  if (smoke) {
    node(["benchmarks/run.ts", "--check-resume-sql"], dir);
    node(["benchmarks/run.ts", "--transition-smoke"], dir);
    node(["benchmarks/worker-reopen.ts", "--smoke"], dir);
  } else {
    for (const round of [1, 2]) {
      for (const suite of ["resume-matrix", "transition-matrix", "worker-reopen"]) {
        console.log("Round", round, suite);
        node(suite === "worker-reopen" ? ["benchmarks/worker-reopen.ts"] : ["benchmarks/run.ts", "--" + suite], dir);
        copyFileSync(join(dir, out, suite + ".json"), "/reports/" + suite + "-" + round + ".json");
      }
    }
  }
} else {
  const image = args[0];
  assert.ok(image && !image.startsWith("-") && args.length === (smoke ? 2 : 1), "Supply a local image and optional --smoke");
  const root = resolve(import.meta.dirname, "..");
  node(["benchmarks/run.ts", "--prepare-resume"], root);
  const base = mkdtempSync(join(root, out, "container-"));
  const fixtures = join(base, "fixtures"), reports = join(base, "reports");
  mkdirSync(reports);
  for (const file of ["package.json", "tests/e2e/compiler/harness.ts", manifest,
    ...["run", "worker-reopen", "host-workflow", "hosts-cell", "resume-artifacts", "resume-container"].map(f => "benchmarks/" + f + ".ts"),
    ...packages.flatMap(name => ["src", "package.json"].map(file => "packages/" + name + "/" + file))]) {
    cpSync(join(root, file), join(fixtures, file), { recursive: true });
  }
  const id = execFileSync("docker", ["image", "inspect", image, "--format", "{{.Id}}"], { encoding: "utf8" }).trim();
  assert.match(id, /^sha256:[0-9a-f]{64}$/);
  console.log("Image", id, "reports", reports);
  execFileSync("docker", ["run", "--rm", "--pull=never", "--network=none", "--entrypoint=node",
    "--mount", "type=bind,source=" + fixtures + ",target=/fixtures,readonly",
    "--mount", "type=bind,source=" + reports + ",target=/reports",
    id, "/fixtures/benchmarks/resume-container.ts", "--guest", ...args.slice(1)], { stdio: "inherit" });
  if (!smoke) {
    for (const suite of ["resume-matrix", "transition-matrix", "worker-reopen"]) {
      const files = [1, 2].map(i => join(reports, suite + "-" + i + ".json"));
      node(["benchmarks/repeat-resume.ts", ...files], root);
    }
  }
}
