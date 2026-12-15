// SPDX-License-Identifier: MIT OR Apache-2.0
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stagedCells, type stageBuild } from "./build-output.ts";
import type { PremierCellConfig, PremierConfig, SynthesizedArtifact } from "./config.ts";

type Mode = "init" | "check" | "candidate";
const digest = (source: string) => createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex");
interface Compilation {
  dependencies: string[];
  functions: Array<{ durable_name: string; export_name: string; replay_plan_hash: string; bundle_hash: string }>;
}

function fail(reason: string): never {
  throw Object.assign(new Error(reason), { code: "PREMIER_E_DEPLOYMENT_LOCK", exitCode: 3 });
}

// Bind the actual compiled plans to their cell, Worker and local dependencies.
// A types.lock alone cannot detect a binding swap or a changed provider implementation.
export function deploymentLock(root: string, config: PremierConfig, mode: Mode) {
  const node = config.deploy?.tool === "node";
  const filename = node ? "premier.node.deployment.lock.json" : "premier.deployment.lock.json";
  const baseline = path.join(root, filename);
  if (mode === "check" && !fs.existsSync(baseline)) {
    fail(`Missing ${filename}. Restore the reviewed release lock. Only a new application should use --deployment-lock init.`);
  }
  if (mode === "init" && fs.existsSync(baseline)) {
    fail(`${filename} already exists. Use --deployment-lock check for subsequent deployments.`);
  }
  if (!config.cells?.length || config.cells.some(cell => !cell.entry)) {
    fail("Deployment verification requires a source entry for every cell.");
  }
  const files = new Map<string, string>();
  function track(name: string): string {
    const file = path.resolve(root, name);
    const relative = path.relative(root, file).split(path.sep).join("/");
    files.set(relative, digest(fs.readFileSync(file, "utf8")));
    return relative;
  }
  const entrypoint = track(config.entrypoint ?? (node ? "./server.ts" : "./worker.ts"));
  const cells: Array<Record<string, unknown>> = [];
  return {
    record(cell: PremierCellConfig, compiled: Compilation) {
      if (!compiled.functions.length) fail(`No compiled workflows for ${cell.className}.`);
      const workflows = compiled.functions.map(fn => ({
        name: fn.durable_name, export: fn.export_name, replayPlanHash: fn.replay_plan_hash, bundleHash: fn.bundle_hash,
      }));
      for (const file of compiled.dependencies) track(file);
      cells.push({
        className: cell.className, binding: cell.binding, jurisdiction: cell.jurisdiction ?? "global",
        entry: track(cell.entry!), workflows,
      });
    },
    async finish(staged: ReturnType<typeof stageBuild>, artifact: SynthesizedArtifact) {
      // Self-host manifests already name the exact content-addressed Worker.
      // For cf/Wrangler, resolve the staged Worker with workerd conditions,
      // before publishing any output. Never include source text in the lock.
      let workerSha256: string | undefined;
      if (artifact.tool !== "workerd") {
        const { build } = await import("esbuild");
        // esbuild starts bare-package lookup at the generated module's directory.
        // On the first locked build only its staged sibling exists.
        fs.mkdirSync(path.join(root, ".premier/generated"), { recursive: true });
        const result = await build({
          absWorkingDir: root, entryPoints: [entrypoint], bundle: true, write: false,
          metafile: true, format: "esm", target: "esnext", platform: node ? "node" : "neutral",
          mainFields: node ? ["main"] : ["module", "main"], conditions: node ? ["node"] : ["workerd", "worker", "browser"],
          external: node ? ["node:*"] : ["node:*", "cloudflare:*"], plugins: [stagedCells(staged)],
          logLevel: "silent", minifyWhitespace: true, legalComments: "none",
        }).catch((error: import("esbuild").BuildFailure) => {
          const location = error.errors?.[0]?.location;
          fail(`Cannot bundle ${node ? "Node server" : "Worker"} for deployment review${location ? " at " + location.file + ":" + location.line : ""}. Check imports and installed dependencies.`);
        });
        workerSha256 = digest(result.outputFiles[0].text);
        for (const file of Object.keys(result.metafile.inputs)) {
          const absolute = path.resolve(root, file);
          if (staged.stagedFile(absolute) || file.split("/").includes("node_modules")) continue;
          track(absolute);
        }
        for (const file of ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "tsconfig.json"]) {
          if (fs.existsSync(path.join(root, file))) track(file);
        }
      }
      // cf loads both root modules. The assets driver can be part of this
      // build, so hash the pending output before looking at the previous build.
      if (artifact.tool === "cf") {
        for (const name of ["cloudflare.config.ts", "wrangler.config.ts"]) {
          const file = path.join(root, name);
          const pending = staged.stagedFile(file);
          if (pending) files.set(name, digest(fs.readFileSync(pending, "utf8")));
          else if (fs.existsSync(file)) track(name);
        }
      }
      const manifest = {
        schemaVersion: "premier.deployment.v1", appId: config.appId, entrypoint, cells,
        // Hash the final output after transforms. Never copy binding values into the lock.
        deployment: { tool: artifact.tool, sha256: digest(artifact.content), ...(node ? { serverSha256: workerSha256 } : workerSha256 && { workerSha256 }) },
        sources: Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
      };
      if (mode !== "check") {
        const target = mode === "init" ? baseline : path.join(root, ".premier/generated", filename);
        staged.write(target, JSON.stringify(manifest, null, 2) + "\n", mode === "init");
        return;
      }
      let prior: unknown;
      try {
        prior = JSON.parse(fs.readFileSync(baseline, "utf8"));
      } catch {
        fail(`Could not read ${filename}. Restore the reviewed release lock.`);
      }
      if (!isDeepStrictEqual(prior, manifest)) {
        const previous = (prior as { sources?: Record<string, string> } | null)?.sources;
        const changed = [...files].filter(([file, hash]) => previous?.[file] !== hash).map(([file]) => file);
        for (const file of Object.keys(previous ?? {})) if (!files.has(file)) changed.push(file);
        const reason = changed.length ? `Changed sources: ${changed.join(", ")}.` : "Check the generated deployment config, cell mapping and compiled workflow versions.";
        fail(`Deployment differs from ${filename}. ${reason} Run premier build --deployment-lock candidate for review. Retain previous workflows and adapters or drain existing runs before replacing the lock.`);
      }
    },
  };
}
