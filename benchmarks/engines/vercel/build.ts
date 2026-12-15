// SPDX-License-Identifier: MIT OR Apache-2.0
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StandaloneBuilder } from "@workflow/builders";

export async function build(entry: "approve" | "approveHistory" | "approveRetry" = "approve") {
  const root = join(import.meta.dirname, "target");
  mkdirSync(root, { recursive: true });
  const workingDir = mkdtempSync(join(root, "approval-"));
  const source = entry === "approveRetry" ? "retry-workflow.ts" : "workflow.ts";
  copyFileSync(join(import.meta.dirname, source), join(workingDir, "workflow.ts"));
  const routes = join(workingDir, ".well-known/workflow/v1");
  const workflowsBundlePath = join(routes, "flow.mjs");
  const builder = new StandaloneBuilder({
    buildTarget: "standalone", workingDir, dirs: ["."], sourcemap: false,
    stepsBundlePath: join(routes, "steps.mjs"), workflowsBundlePath,
    webhookBundlePath: join(routes, "webhook.mjs"),
    externalPackages: ["workflow", "@workflow/core"],
  });
  const cwd = process.cwd();
  // SWC puts its WASM cache under cwd. Keep it in the ignored target directory.
  process.chdir(root);
  try { await builder.build(); } finally { process.chdir(cwd); }
  const manifest = JSON.parse(readFileSync(join(routes, "manifest.json"), "utf8"));
  const workflowId: string = manifest.workflows["workflow.ts"][entry].workflowId;
  assert.ok(workflowId);
  return {
    workflowId,
    flow: pathToFileURL(workflowsBundlePath).href,
  };
}
