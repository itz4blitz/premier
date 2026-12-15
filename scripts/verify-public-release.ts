// SPDX-License-Identifier: MIT OR Apache-2.0
// Run once after publishing, using the tarballs downloaded from the release workflow.
// This compares public bytes and provenance claims. It does not authenticate Sigstore signatures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { PACKAGE_TARGETS } from "../packages/compiler-binaries/generate.ts";
import { afterPropagation, PendingPublication } from "./verify-propagation.ts";

const [directory, version, commit] = process.argv.slice(2);
if (process.argv.length !== 5 || !/^\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?$/.test(version) || !/^[a-f0-9]{40}$/i.test(commit)) {
  console.error("Usage: node scripts/verify-public-release.ts <tarballs-dir> <version> <commit-sha>");
  process.exit(2);
}

const tag = version.includes("-") ? "next" : "latest";
const ref = `refs/tags/v${version}`;
const repository = "https://github.com/itz4blitz/premier";
const registry = "https://registry.npmjs.org";
const provenanceType = "https://slsa.dev/provenance/v1";
const packages = [
  "create-premier",
  ...["cde", "core", "client", "ai", "runtime", "testing", "cli", "vite"].map((pkg) => `@premierdev/${pkg}`),
  ...PACKAGE_TARGETS.map((target) => `@premierdev/compiler-${target}`),
];
const deadline = AbortSignal.timeout(180_000);

interface Manifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  dist: { tarball: string; integrity: string; shasum: string; attestations?: { url: string } };
}

interface Attestation {
  predicateType: string;
  bundle: { dsseEnvelope: { payload: string } };
}

interface Statement {
  _type: string;
  predicateType: string;
  subject: Array<{ name: string; digest: { sha512: string } }>;
  predicate: {
    buildDefinition: {
      externalParameters: { workflow: { repository: string; ref: string; path: string } };
      resolvedDependencies: Array<{ uri: string; digest: { gitCommit: string } }>;
    };
  };
}

// Every request uses a locally constructed npm registry URL. Never follow redirects.
async function get(url: string, limit = 1024 * 1024): Promise<Buffer> {
  const response = await fetch(url, {
    signal: AbortSignal.any([deadline, AbortSignal.timeout(30_000)]),
    headers: { "cache-control": "no-cache" },
    redirect: "error",
  });
  if (response.status === 404) {
    await response.body?.cancel();
    throw new PendingPublication(`HTTP 404 from ${url}`);
  }
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} from ${url}`);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error(`Response exceeds ${limit} bytes from ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function checkStatement(attestations: Attestation[], name: string, digest: string) {
  const attestation = attestations.find((a) => a.predicateType === provenanceType);
  assert.ok(attestation, "Missing SLSA v1 provenance");
  const payload = Buffer.from(attestation.bundle.dsseEnvelope.payload, "base64");
  const statement: Statement = JSON.parse(payload.toString("utf8"));
  assert.equal(statement._type, "https://in-toto.io/Statement/v1");
  assert.equal(statement.predicateType, provenanceType);
  const subject = `pkg:npm/${name.replace("@", "%40")}@${version}`;
  assert.ok(statement.subject.some((s) => s.name === subject && s.digest.sha512 === digest), "Provenance subject or SHA-512 mismatch");
  const build = statement.predicate.buildDefinition;
  const workflow = build.externalParameters.workflow;
  assert.equal(workflow.repository, repository, "Unexpected provenance repository");
  assert.equal(workflow.path, ".github/workflows/release.yml", "Unexpected provenance workflow");
  assert.equal(workflow.ref, ref, "Unexpected release tag");
  assert.ok(
    build.resolvedDependencies.some((d) => d.uri === `git+${repository}@${ref}` && d.digest.gitCommit === commit.toLowerCase()),
    "Expected tagged source and commit missing from resolved dependencies",
  );
}

async function verify(name: string) {
  const short = name.replace("@premierdev/", "");
  const file = path.join(directory, `${short}.tgz`);
  const info = await stat(file);
  assert.ok(info.isFile() && info.size <= 64 * 1024 * 1024, "Expected a release tarball up to 64 MiB");
  const artifact = await readFile(file);
  const packed: Manifest = JSON.parse(execFileSync("tar", ["-xzOf", "-", "package/package.json"], {
    input: artifact, encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 512 * 1024,
  }));
  assert.equal(packed.name, name, "Wrong package in Actions tarball");
  assert.equal(packed.version, version, "Wrong version in Actions tarball");
  const manifest: Manifest = JSON.parse((await get(`${registry}/${name}/${tag}`)).toString("utf8"));
  assert.equal(manifest.name, name, "Wrong npm package name");
  if (manifest.version !== version) {
    assert.equal(typeof manifest.version, "string", "Malformed npm manifest");
    throw new PendingPublication(`npm ${tag} points to ${manifest.version}, expected ${version}`);
  }
  for (const [dep, range] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
    if (packages.includes(dep)) assert.equal(range, version, `Unexpected dependency ${dep}@${range}`);
  }
  const { dist } = manifest;
  const tarball = `${registry}/${name}/-/${short}-${version}.tgz`;
  assert.equal(dist.tarball, tarball, "Noncanonical npm tarball URL");
  const bytes = await get(tarball, artifact.length);
  assert.ok(artifact.equals(bytes), "npm tarball differs from the Actions artifact");
  const digest = createHash("sha512").update(bytes).digest();
  assert.equal(dist.integrity, `sha512-${digest.toString("base64")}`, "npm integrity mismatch");
  assert.equal(dist.shasum, createHash("sha1").update(bytes).digest("hex"), "npm shasum mismatch");
  const url = `${registry}/-/npm/v1/attestations/${name.replace("/", "%2f")}@${version}`;
  if (!dist.attestations) throw new PendingPublication("Missing npm attestation metadata");
  assert.equal(dist.attestations.url, url, "Unexpected npm attestation URL");
  const { attestations }: { attestations: Attestation[] } = JSON.parse((await get(url)).toString("utf8"));
  checkStatement(attestations, name, digest.toString("hex"));
  return bytes.length;
}

const results = await Promise.allSettled(packages.map(name => afterPropagation(() => verify(name), deadline)));
let passed = 0;
for (const [i, result] of results.entries()) {
  if (result.status === "fulfilled") {
    console.log(`PASS ${packages[i]}@${version} (${result.value} bytes)`);
    passed++;
  } else {
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    console.error(`FAIL ${packages[i]} ${message.slice(0, 400)}`);
  }
}
console.log(`${passed}/${packages.length} npm ${tag} packages matched Actions artifacts and provenance metadata for ${ref} at ${commit}.`);
console.log("Signature verification was not performed.");
if (passed !== packages.length) process.exitCode = 1;
