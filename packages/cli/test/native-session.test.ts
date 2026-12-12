// SPDX-License-Identifier: MIT OR Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveCompilerBinary } from "../src/index.ts";

test("native sessions agree with the CLI and invalidate type dependencies", () => {
  const directory = path.dirname(resolveCompilerBinary());
  const lib = process.platform === "win32" ? "premier_napi.dll" : process.platform === "darwin" ? "libpremier_napi.dylib" : "libpremier_napi.so";
  const built = path.join(directory, lib);
  const addon = fs.existsSync(built) ? built : path.join(directory, "premier-native.node");
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "premier-native-"));
  try {
    // Load in a child so Windows can release its library handle before cleanup.
    const binary = path.join(fixture, "premier-native.node");
    fs.copyFileSync(addon, binary);
    const child = spawnSync(process.execPath, [path.join(import.meta.dirname, "fixtures/native-session.ts")], {
      cwd: fixture,
      env: { ...process.env, PREMIER_NATIVE_BIN: binary },
      encoding: "utf8", windowsHide: true, timeout: 30_000,
    });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
