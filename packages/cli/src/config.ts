// SPDX-License-Identifier: MIT OR Apache-2.0
// `premier.config.ts` (`defineConfig`), config loader, and verified `cf` 1.0 `cloudflare.config.ts`
// / legacy `wrangler.jsonc` synthesis with ADR-0019 §3 guardrails.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface PremierContainerConfig {
  name: string;
  schedulingPolicy?: "durable_object" | "durable-object" | "default" | "regional";
  maxInstances?: number;
  transport?: "rpc";
  image?: { dockerfile: string; buildContext?: string; buildVars?: Record<string, string> } | { reference: string };
  images?: Record<string, { dockerfile: string; buildContext?: string; buildVars?: Record<string, string> } | { reference: string }>;
}

export interface PremierCellConfig {
  /** Durable Object class export name (JS identifier). */
  className: string;
  /** Worker env binding name (JS identifier). */
  binding: string;
  /** Source file path(s) for this cell. */
  entry?: string;
  jurisdiction?: "global" | "eu" | "fedramp";
}

export interface PremierBindingsConfig {
  r2?: Record<string, { bucketName: string; jurisdiction?: "eu" | "fedramp" }>;
  kv?: Record<string, { id: string }>;
  d1?: Record<string, { databaseId: string }>;
  queues?: Record<string, { queue: string }>;
  vars?: Record<string, string>;
  secrets?: readonly string[];
}

export interface PremierConfig {
  appId: string;
  entrypoint?: string;
  compatibilityDate?: string;
  compatibilityFlags?: readonly string[];
  typeOracle?: {
    mode?: "tsrs" | "tsgo-ipc";
    tsconfig?: string;
    strictLocks?: boolean;
  };
  auth?: {
    allowedOrigins?: readonly string[];
  };
  cells?: readonly PremierCellConfig[];
  actors?: {
    codeUpdateStrategy?: "strict-pin" | "rolling";
  };
  channels?: {
    maxEvents?: number;
    ttlMs?: number;
    maxActorRingBytes?: number;
  };
  streams?: {
    defaultCredits?: number;
    backpressureTimeoutMs?: number;
  };
  bundles?: {
    r2Bucket?: string;
    loaderBinding?: string;
  };
  blobs?: {
    bucket?: string;
    euBucket?: string;
    fedrampBucket?: string;
  };
  containers?: readonly PremierContainerConfig[];
  bindings?: PremierBindingsConfig;
  limits?: {
    maxBatchCallsPerHttpRequest?: number;
    maxOpenStreamsPerSession?: number;
  };
  observability?: {
    enabled?: boolean;
    otlpEndpoint?: string;
  };
  selfHost?: {
    port?: number;
    dataDir?: string;
  };
  deploy?: {
    tool?: "cf" | "wrangler";
  };
  cloudflare?: {
    /** Raw escape-hatch transform applied to the synthesized config output. */
    transform?: (generated: string) => string;
  };
}

/** Identity helper providing full TypeScript autocomplete & validation for `premier.config.ts`. */
export function defineConfig(config: PremierConfig): PremierConfig {
  return config;
}

const JS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface SynthesizedArtifact {
  tool: "cf" | "wrangler";
  relativePath: string;
  content: string;
}

/** Validate `PremierConfig` against all ADR-0019 §3 guardrails (throws `PREMIER_E_CONFIG` -> exit code 2). */
export function validatePremierConfig(config: PremierConfig): void {
  if (!config || typeof config !== "object") {
    throw Object.assign(new Error("PREMIER_E_CONFIG: premier.config.ts must default-export a config object"), {
      code: "PREMIER_E_CONFIG",
      exitCode: 2,
    });
  }
  if (typeof config.appId !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(config.appId)) {
    throw Object.assign(
      new Error(`PREMIER_E_CONFIG: appId ${JSON.stringify(config.appId)} must be a valid Worker name`),
      { code: "PREMIER_E_CONFIG", exitCode: 2 },
    );
  }
  for (const c of config.cells ?? []) {
    if (!c || typeof c !== "object" || typeof c.className !== "string" || !JS_IDENT.test(c.className)) {
      throw Object.assign(new Error(`PREMIER_E_CONFIG: cell className ${JSON.stringify(c?.className)} is not a JS identifier`), {
        code: "PREMIER_E_CONFIG",
        exitCode: 2,
      });
    }
    if (typeof c.binding !== "string" || !JS_IDENT.test(c.binding)) {
      throw Object.assign(new Error(`PREMIER_E_CONFIG: cell binding ${JSON.stringify(c?.binding)} is not a JS identifier`), {
        code: "PREMIER_E_CONFIG",
        exitCode: 2,
      });
    }
  }
  for (const ctr of config.containers ?? []) {
    const policy = ctr.schedulingPolicy === "durable_object" ? "durable-object" : ctr.schedulingPolicy;
    if (policy === "durable-object" && ctr.maxInstances !== undefined) {
      throw Object.assign(
        new Error(
          `PREMIER_E_CONFIG: Container "${ctr.name}" forbids maxInstances when schedulingPolicy is "durable_object"`,
        ),
        { code: "PREMIER_E_CONFIG", exitCode: 2 },
      );
    }
  }
}

export interface SynthesizeOptions {
  /** Directory containing `premier.config.ts`; used to resolve `entrypoint` relative to `.premier/generated/`. */
  projectRoot?: string;
  /** Compiled cell artifacts emitted by `premier build` to wire into `.premier/generated/cells.ts`. */
  compiledCells?: readonly { className: string; entry: string; outPath: string }[];
}

function toPosixRelativeImport(fromDir: string, targetPath: string): string {
  const fromAbs = path.resolve(fromDir);
  const targetAbs = path.isAbsolute(targetPath) ? targetPath : path.resolve(fromAbs, targetPath);
  const rel = path.relative(fromAbs, targetAbs).split(path.sep).join("/");
  // If on Windows across different drives, `path.relative` returns an absolute path; use file:// URL as last resort.
  if (/^[A-Za-z]:\//.test(rel)) return pathToFileURL(targetAbs).href;
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/**
 * Synthesize `.premier/generated/cloudflare.config.ts` (default `deploy.tool: "cf"` for Cloudflare CLI 1.0 GA)
 * OR `.premier/generated/wrangler.jsonc` when `deploy.tool === "wrangler"` (ADR-0019 §3).
 */
export function synthesizeProjectConfig(config: PremierConfig, synthOpts: SynthesizeOptions = {}): SynthesizedArtifact {
  validatePremierConfig(config);
  const tool = config.deploy?.tool ?? "cf";
  const projectRoot = path.resolve(synthOpts.projectRoot ?? ".");
  const generatedDir = path.join(projectRoot, ".premier", "generated");
  const rawEntrypoint = config.entrypoint ?? "./worker.ts";
  const entrypointAbs = path.resolve(projectRoot, rawEntrypoint);
  const entrypoint = toPosixRelativeImport(generatedDir, entrypointAbs);
  const compatibilityDate = config.compatibilityDate ?? "2026-12-08";
  const flags = new Set<string>(config.compatibilityFlags ?? ["nodejs_compat", "webcrypto_modern_algorithms"]);
  // ADR-0019 §3(2): ALWAYS ensure `nodejs_als` is enabled for `stepBarrierALS.run()`!
  flags.add("nodejs_als");

  const cells = config.cells ?? [];
  const multiJurisdiction =
    cells.some((c) => c.jurisdiction && c.jurisdiction !== "global") ||
    Boolean(config.blobs?.euBucket || config.blobs?.fedrampBucket) ||
    Object.values(config.bindings?.r2 ?? {}).some((b) => b.jurisdiction !== undefined);

  const containers = (config.containers ?? []).map((ctr) => {
    const policy = ctr.schedulingPolicy === "durable_object" ? "durable-object" : ctr.schedulingPolicy;
    const entry: Record<string, unknown> = { name: ctr.name };
    if (policy !== undefined) entry.schedulingPolicy = policy;
    if (ctr.maxInstances !== undefined) entry.maxInstances = ctr.maxInstances;
    if (ctr.image !== undefined) entry.image = ctr.image;
    if (ctr.images !== undefined) entry.images = ctr.images;
    return entry;
  });

  const vars: Record<string, string> = { ...(config.bindings?.vars ?? {}) };
  if (containers.length > 0 && !("SANDBOX_TRANSPORT" in vars)) {
    vars.SANDBOX_TRANSPORT = "rpc";
  }

  const r2Map: Record<string, { bucketName: string; jurisdiction?: "eu" | "fedramp" }> = {
    ...(config.bindings?.r2 ?? {}),
  };
  if (config.blobs?.bucket && !r2Map.PREMIER_BLOBS) r2Map.PREMIER_BLOBS = { bucketName: config.blobs.bucket };
  if (config.blobs?.euBucket && !r2Map.PREMIER_BLOBS_EU) {
    r2Map.PREMIER_BLOBS_EU = { bucketName: config.blobs.euBucket, jurisdiction: "eu" };
  }
  if (config.blobs?.fedrampBucket && !r2Map.PREMIER_BLOBS_FEDRAMP) {
    r2Map.PREMIER_BLOBS_FEDRAMP = { bucketName: config.blobs.fedrampBucket, jurisdiction: "fedramp" };
  }
  if (config.bundles?.r2Bucket && !r2Map.PREMIER_BUNDLES) {
    r2Map.PREMIER_BUNDLES = { bucketName: config.bundles.r2Bucket };
  }

  if (tool === "wrangler") {
    const wrangler: Record<string, unknown> = {
      $schema: "node_modules/wrangler/config-schema.json",
      name: config.appId,
      main: entrypoint,
      compatibility_date: compatibilityDate,
      compatibility_flags: [...flags],
      placement: { mode: multiJurisdiction ? "off" : "smart" },
    };
    if (cells.length > 0) {
      wrangler.durable_objects = {
        bindings: cells.map((c) => ({ name: c.binding, class_name: c.className })),
      };
      wrangler.migrations = [{ tag: "v1", new_sqlite_classes: cells.map((c) => c.className) }];
    }
    if (Object.keys(r2Map).length > 0) {
      wrangler.r2_buckets = Object.entries(r2Map).map(([binding, cfg]) => ({
        binding,
        bucket_name: cfg.bucketName,
        ...(cfg.jurisdiction ? { jurisdiction: cfg.jurisdiction } : {}),
      }));
    }
    if (Object.keys(vars).length > 0) wrangler.vars = vars;
    if (containers.length > 0) {
      wrangler.containers = containers.map((c) => ({
        name: c.name,
        ...(c.schedulingPolicy ? { scheduling_policy: c.schedulingPolicy === "durable-object" ? "durable_object" : c.schedulingPolicy } : {}),
        ...(c.maxInstances !== undefined ? { max_instances: c.maxInstances } : {}),
        ...(c.image ? { image: c.image } : {}),
        ...(c.images ? { images: c.images } : {}),
      }));
    }
    let text = `// Generated by Premier (legacy Wrangler mode)\n${JSON.stringify(wrangler, null, 2)}\n`;
    if (config.cloudflare?.transform) text = config.cloudflare.transform(text);
    return { tool: "wrangler", relativePath: ".premier/generated/wrangler.jsonc", content: text };
  }

  // Default: Cloudflare `cf` 1.0 GA (`cf/config`)
  const exportLines = cells.map((c) => `      ${c.className}: exports.durableObject({ storage: "sqlite" }),`);
  const envLines: string[] = [];
  for (const c of cells) {
    envLines.push(
      `      ${c.binding}: bindings.durableObject({ worker: ${JSON.stringify(config.appId)}, exportName: ${JSON.stringify(c.className)} }),`,
    );
  }
  for (const [binding, r2] of Object.entries(r2Map)) {
    if (!JS_IDENT.test(binding)) {
      throw Object.assign(new Error(`PREMIER_E_CONFIG: R2 binding ${JSON.stringify(binding)} is not a JS identifier`), {
        code: "PREMIER_E_CONFIG",
        exitCode: 2,
      });
    }
    const r2Arg = r2.jurisdiction
      ? `{ bucketName: ${JSON.stringify(r2.bucketName)}, jurisdiction: ${JSON.stringify(r2.jurisdiction)} }`
      : `{ bucketName: ${JSON.stringify(r2.bucketName)} }`;
    envLines.push(`      ${binding}: bindings.r2(${r2Arg}),`);
  }
  for (const [k, v] of Object.entries(vars)) {
    if (!JS_IDENT.test(k)) {
      throw Object.assign(new Error(`PREMIER_E_CONFIG: var ${JSON.stringify(k)} is not a JS identifier`), {
        code: "PREMIER_E_CONFIG",
        exitCode: 2,
      });
    }
    envLines.push(`      ${k}: ${JSON.stringify(v)},`);
  }

  const lines = [
    `// Generated by Premier for Cloudflare CLI (\`cf\` 1.0 GA)`,
    `import { defineConfig, bindings, exports } from "cf/config";`,
    `import * as entrypoint from ${JSON.stringify(entrypoint)} with { type: "cf-worker" };`,
    ...(synthOpts.compiledCells && synthOpts.compiledCells.length > 0
      ? [`export * from "./cells.ts";`]
      : []),
    ``,
    `export default defineConfig({`,
    `  worker: {`,
    `    name: ${JSON.stringify(config.appId)},`,
    `    entrypoint,`,
    `    compatibilityDate: ${JSON.stringify(compatibilityDate)},`,
    `    compatibilityFlags: ${JSON.stringify([...flags])},`,
    `    placement: { mode: ${JSON.stringify(multiJurisdiction ? "off" : "smart")} },`,
  ];
  if (exportLines.length > 0) lines.push(`    exports: {`, ...exportLines, `    },`);
  if (envLines.length > 0) lines.push(`    env: {`, ...envLines, `    },`);
  lines.push(`  },`);
  if (containers.length > 0) {
    lines.push(`  containers: ${JSON.stringify(containers, null, 2).replace(/\n/g, "\n  ")},`);
  }
  lines.push(`});`, ``);

  let text = lines.join("\n");
  if (config.cloudflare?.transform) text = config.cloudflare.transform(text);
  return { tool: "cf", relativePath: ".premier/generated/cloudflare.config.ts", content: text };
}

/** Load `premier.config.ts` (or `.json` / explicit path) from `cwd`. */
export async function loadPremierConfig(cwd: string, configPath?: string): Promise<{ path: string; config: PremierConfig }> {
  const candidates = configPath
    ? [path.resolve(cwd, configPath)]
    : [path.join(cwd, "premier.config.ts"), path.join(cwd, "premier.config.mts"), path.join(cwd, "premier.config.json")];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw Object.assign(
      new Error(`PREMIER_E_CONFIG_NOT_FOUND: No premier.config.ts found in ${cwd}`),
      { code: "PREMIER_E_CONFIG_NOT_FOUND", exitCode: 2 },
    );
  }
  if (found.endsWith(".json")) {
    const config = JSON.parse(fs.readFileSync(found, "utf8")) as PremierConfig;
    validatePremierConfig(config);
    return { path: found, config };
  }
  // Cache-bust dynamic import so repeated loads in the same Node process see updated files
  const url = `${pathToFileURL(found).href}?t=${fs.statSync(found).mtimeMs}`;
  const mod = (await import(url)) as { default?: PremierConfig };
  const config = mod.default;
  if (!config) {
    throw Object.assign(new Error(`PREMIER_E_CONFIG: ${found} must default-export defineConfig({...})`), {
      code: "PREMIER_E_CONFIG",
      exitCode: 2,
    });
  }
  validatePremierConfig(config);
  return { path: found, config };
}

/** Write synthesized `.premier/generated/cloudflare.config.ts` (or `wrangler.jsonc`) and compiled cells barrel to disk. */
export function writeSynthesizedConfig(
  projectRoot: string,
  config: PremierConfig,
  synthOpts: Omit<SynthesizeOptions, "projectRoot"> = {},
): { outPath: string; artifact: SynthesizedArtifact; cellsBarrelPath?: string } {
  const absRoot = path.resolve(projectRoot);
  const artifact = synthesizeProjectConfig(config, { ...synthOpts, projectRoot: absRoot });
  const outPath = path.resolve(absRoot, artifact.relativePath);
  const generatedDir = path.dirname(outPath);
  fs.mkdirSync(generatedDir, { recursive: true });
  let cellsBarrelPath: string | undefined;
  if (synthOpts.compiledCells && synthOpts.compiledCells.length > 0) {
    cellsBarrelPath = path.join(generatedDir, "cells.ts");
    const barrelLines = [
      `// Generated by Premier: compiled cell exports barrel`,
      ...synthOpts.compiledCells.map((c) => {
        const spec = toPosixRelativeImport(generatedDir, c.outPath);
        return `export * as ${c.className}Module from ${JSON.stringify(spec)};`;
      }),
      ``,
    ];
    fs.writeFileSync(cellsBarrelPath, barrelLines.join("\n"), "utf8");
  }
  fs.writeFileSync(outPath, artifact.content, "utf8");
  return { outPath, artifact, ...(cellsBarrelPath ? { cellsBarrelPath } : {}) };
}
