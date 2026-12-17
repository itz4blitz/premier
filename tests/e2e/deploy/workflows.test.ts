// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { TARGETS } from "../../../packages/compiler-binaries/generate.ts";
import { campaignRange } from "../../../scripts/fuzz-campaign.ts";

const root = path.resolve(import.meta.dirname, "../../..");
type Step = { uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> };
type Job = {
  if?: string;
  needs?: string | string[];
  uses?: string;
  permissions?: Record<string, string>;
  secrets?: Record<string, string>;
  environment?: string;
  steps: Step[];
  strategy: { matrix: { include: { target: string }[]; suite: string[]; os: string[] } };
};
function workflow(name: string) {
  const source = fs.readFileSync(path.join(root, ".github/workflows", name + ".yml"), "utf8");
  const parsed = load(source) as { jobs: Record<string, Job>; permissions: Record<string, string> };
  assert.deepEqual(parsed.permissions, { contents: "read" });
  return parsed.jobs;
}
const commands = (job: Job) => job.steps.map(step => step.run).join("\n");
const release = workflow("release");
const ci = workflow("ci");
const platform = workflow("platform");
const { deploy } = workflow("cloudflare");

test("all six compiler builds reach packaging and a native install before publication", () => {
  const linux = release.linux.steps.find(step => step.uses === "./.github/actions/compiler");
  const other = release.compiler.strategy.matrix.include.map(row => row.target);
  assert.deepEqual([linux?.with?.target, ...other].sort(), [...TARGETS].sort());
  assert.deepEqual(release.install.strategy.matrix.include.map(row => row.target).sort(), [...TARGETS].sort());
  assert.deepEqual(release.package.needs, ["linux", "compiler", "tools"]);
  assert.equal(release.install.needs, "package");
  assert.match(commands(release.install), /node scripts\/verify-platform-install\.ts tarballs "\$\{\{ matrix\.target \}\}"/);
  assert.match(commands(release.tools), /Cargo\.toml/);
  assert.deepEqual(release.publish.needs, ["checks", "suites", "package", "install"]);
  assert.equal(release.checks.uses, "./.github/workflows/ci.yml");
  assert.deepEqual(ci.ci.strategy.matrix.os.sort(), ["macos-latest", "ubuntu-latest", "windows-latest"]);
  assert.equal(ci.ci.uses, "./.github/workflows/platform.yml");
  assert.match(commands(platform.rust), /cargo test --workspace --locked/);
  assert.match(commands(platform.node), /node --test "tests\/e2e/);
  assert.match(commands(release.suites), /node --test "tests\/e2e/);
});

test("the configured release shards cover each 250-program batch exactly once", () => {
  const suites = release.suites.strategy.matrix.suite;
  assert.ok(suites.includes("framework"));
  const ranges = suites.filter(s => s !== "framework").map(s => campaignRange(s)).sort((a, b) => a.start - b.start);
  let next = 1;
  for (const { start, end } of ranges) {
    assert.equal(start, next);
    assert.ok(end >= start);
    assert.equal(end % 250, 0);
    next = end + 1;
  }
  assert.equal(next, 10_001);
  assert.deepEqual(campaignRange(), { start: 1, end: 10_000 });
  for (const invalid of ["", "0/4", "5/4", "1/41", "1/2/3"]) assert.throws(() => campaignRange(invalid));
});

test("only a tag push can mint an npm token and the publisher never checks out or builds code", () => {
  for (const [name, job] of Object.entries(release)) {
    if (name !== "publish") assert.doesNotMatch(JSON.stringify(job), /secrets\.|id-token|NPM_TOKEN|NODE_AUTH_TOKEN/);
  }
  assert.equal(release.publish.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')");
  assert.equal(release.publish.permissions?.["id-token"], "write");
  assert.doesNotMatch(JSON.stringify(release.publish), /pnpm|actions\/checkout|npm (install|ci)|cargo/);
  assert.match(commands(release.publish), /dist\.integrity/);
  assert.equal(release.verify.needs, "publish");
  assert.match(commands(release.verify), /verify-public-release\.ts/);
});

test("only checked main builds can deploy either prebuilt Worker with environment secrets", () => {
  for (const job of [ci.docs, ci.demo]) {
    assert.deepEqual(job.needs, ["audit", "js-audit", "ci"]);
    assert.equal(job.uses, "./.github/workflows/cloudflare.yml");
    assert.deepEqual(Object.keys(job.secrets ?? {}).sort(), ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]);
    assert.match(job.if ?? "", /github.ref == 'refs\/heads\/main'/);
  }
  assert.doesNotMatch(JSON.stringify([ci.ci, ci.audit, ci["js-audit"], platform]), /secrets\.|id-token/);
  assert.equal(deploy.environment, "cloudflare-production");
  assert.match(deploy.if ?? "", /github.ref == 'refs\/heads\/main'/);
  assert.match(deploy.if ?? "", /github.event_name == 'push' \|\| github.event_name == 'workflow_dispatch'/);
  const privileged = deploy.steps.filter(step => JSON.stringify(step).includes("secrets."));
  assert.equal(privileged.length, 1);
  assert.match(privileged[0].run ?? "", /cf deploy --prebuilt/);
  assert.match(commands(platform.node), /cf deploy --prebuilt --dry-run/);
});

test("npm reads local files and publishes each package after its dependencies with the correct tag", () => {
  const publishing = commands(release.publish);
  // `tarballs/x.tgz` is a GitHub repository to npm; only a leading `./` or `/` makes it a file.
  const published = [...publishing.matchAll(/npm publish (\S+)/g)].map((m) => m[1]);
  assert.ok(published.length > 0);
  for (const arg of published) assert.match(arg, /^"\.\//, `npm publish ${arg}`);
  // Prerelease versions must get --tag next while stable versions (even scoped/hyphenated names) get --tag latest.
  assert.match(publishing, /case "\$\{id##\*@\}" in \*-\*\) tag=next ;; \*\) tag=latest ;; esac/);
  assert.match(publishing, /npm publish "\.\/\$1" --access public --provenance --tag "\$tag"/);
  const order = /for name in ([a-z -]+); do publish "tarballs\/\$name\.tgz"; done/.exec(publishing)?.[1].split(" ") ?? [];
  const packages = fs.readdirSync(path.join(root, "packages")).filter((d) => d !== "compiler-binaries");
  assert.deepEqual([...order].sort(), packages.sort(), "every package is published");
  for (const [i, name] of order.entries()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "packages", name, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    for (const dep of Object.keys(pkg.dependencies ?? {}).filter((d) => d.startsWith("@premierdev/"))) {
      assert.ok(order.slice(0, i).includes(dep.slice("@premierdev/".length)), `${name} is published before its dependency ${dep}`);
    }
  }
});
