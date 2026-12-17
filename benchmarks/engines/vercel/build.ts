// SPDX-License-Identifier: MIT OR Apache-2.0
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StandaloneBuilder } from "@workflow/builders";

export const version = (pkg: string): string =>
  JSON.parse(readFileSync(join(import.meta.dirname, "node_modules", pkg, "package.json"), "utf8")).version;

/** The official migrations for the Postgres World. */
export function setup(url: string): void {
  execFileSync(process.execPath, [join(import.meta.dirname, "node_modules/@workflow/world-postgres/bin/setup.js")], {
    cwd: import.meta.dirname, env: { ...process.env, WORKFLOW_POSTGRES_URL: url }, windowsHide: true,
  });
}

export async function build() {
  const root = join(import.meta.dirname, "target"), workingDir = join(root, "app");
  rmSync(workingDir, { recursive: true, force: true });
  mkdirSync(workingDir, { recursive: true });
  copyFileSync(join(import.meta.dirname, "workflow.ts"), join(workingDir, "workflow.ts"));
  const routes = join(workingDir, ".well-known/workflow/v1");
  const builder = new StandaloneBuilder({
    buildTarget: "standalone", workingDir, dirs: ["."], sourcemap: false,
    stepsBundlePath: join(routes, "steps.mjs"), workflowsBundlePath: join(routes, "flow.mjs"),
    webhookBundlePath: join(routes, "webhook.mjs"),
    externalPackages: ["workflow", "@workflow/core"],
  });
  const cwd = process.cwd();
  // SWC puts its WASM cache under cwd. Keep it in the ignored target directory.
  process.chdir(root);
  try { await builder.build(); } finally { process.chdir(cwd); }
  const ids = JSON.parse(readFileSync(join(routes, "manifest.json"), "utf8")).workflows["workflow.ts"];
  return { flow: pathToFileURL(join(routes, "flow.mjs")).href, steps: ids.steps.workflowId as string, approval: ids.approve.workflowId as string };
}
