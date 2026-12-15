// SPDX-License-Identifier: MIT OR Apache-2.0
// Trusted local build outputs, like the compiler itself. The hashes detect
// accidental mixing of sources or builds. They do not authenticate a download.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function artifact(source: string, code: string, bundleHash: string) {
  return { sourceSha256: digest(source), moduleSha256: digest(code), bundleHash, code };
}

export function loadArtifacts(path = process.env.PREMIER_RESUME_ARTIFACTS) {
  if (!path) return;
  const raw = readFileSync(path, "utf8");
  const data: {
    format: number;
    buildPlatform: string;
    compilerBinary: string;
    compilerProfile: string;
    compilerSha256: string;
    step: ReturnType<typeof artifact>;
    host: ReturnType<typeof artifact>;
  } = JSON.parse(raw);
  assert.equal(data.format, 1);
  assert.match(data.compilerSha256, /^[0-9a-f]{64}$/);
  assert.match(data.compilerProfile, /^(debug|release|installed)$/);
  assert.match(data.compilerBinary, /^[^\\/]+$/);
  assert.ok(data.buildPlatform);
  return {
    compilerBinary: data.compilerBinary,
    compilerProfile: data.compilerProfile,
    compilerSha256: data.compilerSha256,
    precompiled: { buildPlatform: data.buildPlatform, manifestSha256: digest(raw) },
    read(which: "step" | "host", source: string) {
      const item = data[which];
      assert.equal(digest(source), item.sourceSha256, "precompiled fixture source changed");
      assert.equal(digest(item.code), item.moduleSha256, "precompiled module changed");
      assert.match(item.bundleHash, /^sha256:[0-9a-f]{64}$/);
      return item;
    },
  };
}
