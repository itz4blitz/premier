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

/** Append-only Wrangler Durable Object SQLite/KV class migration tag (ADR-0017 §2.3). */
export interface WranglerDoMigrationEntry {
  tag: string;
  new_sqlite_classes?: readonly string[];
  new_classes?: readonly string[];
  renamed_classes?: readonly { from: string; to: string }[];
  deleted_classes?: readonly string[];
  transferred_classes?: readonly { from: string; from_script: string; to: string }[];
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
  assets?: {
    directory: string;
    fallback?: "spa" | "404" | "none";
    /** Additional application prefixes which must reach the Worker before static files. */
    routes?: readonly string[];
  };
  entrypoint?: string;
  compatibilityDate?: string;
  compatibilityFlags?: readonly string[];
  typeOracle?: {
    mode?: "tsrs" | "tsgo-ipc";
    tsconfig?: string;
    strictLocks?: boolean;
    /** With strictLocks, gate builds against an independently retained previous release lock. */
    previousLock?: string;
  };
  auth?: {
    allowedOrigins?: readonly string[];
  };
  cells?: readonly PremierCellConfig[];
  /** Explicit append-only Wrangler Durable Object `migrations` tags (historical tags are immutable; `PREMIER_E516`). */
  doMigrations?: readonly WranglerDoMigrationEntry[];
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
    euBucket?: string;
    fedrampBucket?: string;
    loaderBinding?: string;
    /** Deploy-pinned ML-DSA-65 (FIPS 204) public JWKs (`kty: "AKP"`, NEVER private keys!). */
    publicKeys?: Record<string, Record<string, unknown>>;
    activeKid?: string;
  };
  blobs?: {
    bucket?: string;
    euBucket?: string;
    fedrampBucket?: string;
    pitrSafeMode?: boolean;
    softDeleteDays?: number;
    stagingLifecycleDays?: number;
    abortIncompleteMultipartDays?: number;
  };
  placement?: {
    mode?: "off" | "smart";
  };
  untrustedExecutor?: {
    secrets?: readonly string[];
    bindings?: PremierBindingsConfig;
  };
  runtime?: "cloudflare" | "self-hosted";
  selfHostPortable?: boolean;
  containers?: readonly PremierContainerConfig[];
  bindings?: PremierBindingsConfig;
  limits?: {
    maxBatchCallsPerHttpRequest?: number;
    maxOpenStreamsPerSession?: number;
  };
  observability?: {
    enabled?: boolean;
    otlpEndpoint?: string;
    otelEndpoints?: Partial<Record<"global" | "eu" | "fedramp", string>>;
    meteringEndpoints?: Partial<Record<"global" | "eu" | "fedramp", string>>;
  };
  selfHost?: {
    port?: number;
    dataDir?: string;
    celldEgressProxyActive?: boolean;
  };
  deploy?: {
    tool?: "node" | "cf" | "wrangler";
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
  tool: "node" | "cf" | "wrangler" | "workerd";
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
      new Error(`PREMIER_E_CONFIG: appId ${JSON.stringify(config.appId)} must be a valid application name`),
      { code: "PREMIER_E_CONFIG", exitCode: 2 },
    );
  }
  const baseline = config.typeOracle?.previousLock;
  if (config.deploy?.tool !== undefined && !["node", "cf", "wrangler"].includes(config.deploy.tool)) {
    throw Object.assign(new Error("PREMIER_E_CONFIG: unknown deployment tool"), { code: "PREMIER_E_CONFIG", exitCode: 2 });
  }
  if (config.deploy?.tool === "node" && (config.runtime || config.cloudflare || config.assets || config.doMigrations ||
      config.bindings || config.containers || config.placement || config.compatibilityFlags || config.compatibilityDate)) {
    throw Object.assign(new Error("PREMIER_E_CONFIG: Node requires a separate config without Worker settings. Configure host resources in the Node entrypoint."),
      { code: "PREMIER_E_CONFIG", exitCode: 2 });
  }
  if (config.typeOracle !== undefined && (!config.typeOracle || typeof config.typeOracle !== "object" ||
      Array.isArray(config.typeOracle) ||
      (config.typeOracle.mode !== undefined && !["tsrs", "tsgo-ipc"].includes(config.typeOracle.mode)) ||
      (config.typeOracle.tsconfig !== undefined && (typeof config.typeOracle.tsconfig !== "string" || !config.typeOracle.tsconfig.trim())))) {
    throw Object.assign(new Error("PREMIER_E_CONFIG: typeOracle requires mode tsrs or tsgo-ipc and an optional tsconfig path"), {
      code: "PREMIER_E_CONFIG", exitCode: 2,
    });
  }
  if (config.assets) {
    const { directory, fallback, routes } = config.assets;
    const parts = typeof directory === "string" ? directory.replace(/^\.\//, "").split("/") : [];
    if (!parts.length || parts.some(s => !/^[a-z0-9_][a-z0-9_.-]*$/i.test(s) || /^node_modules$/i.test(s)) ||
        !["none", "404", "spa"].includes(fallback ?? "none") ||
        (routes !== undefined && (!Array.isArray(routes) || routes.some(r => typeof r !== "string" || !/^(\/[a-z0-9_-]+)+$/i.test(r))))) {
      throw Object.assign(new Error("PREMIER_E_CONFIG: Invalid public assets directory, fallback or route prefix"), {
        code: "PREMIER_E_CONFIG", exitCode: 2,
      });
    }
  }
  if (baseline !== undefined && (!config.typeOracle?.strictLocks || typeof baseline !== "string" || !baseline.trim())) {
    throw Object.assign(new Error("typeOracle.previousLock requires a path and strictLocks: true"), {
      code: "PREMIER_E_CONFIG", exitCode: 2,
    });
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
  /** Previously deployed/synthesized DO migrations history used to enforce append-only immutability (`PREMIER_E516`). */
  previousDoMigrations?: readonly WranglerDoMigrationEntry[];
}

function canonicalMigrationEntry(e: WranglerDoMigrationEntry): string {
  return JSON.stringify({
    tag: e.tag,
    new_sqlite_classes: e.new_sqlite_classes?.length ? [...e.new_sqlite_classes] : undefined,
    new_classes: e.new_classes?.length ? [...e.new_classes] : undefined,
    renamed_classes: e.renamed_classes?.length ? e.renamed_classes.map((r) => ({ from: r.from, to: r.to })) : undefined,
    deleted_classes: e.deleted_classes?.length ? [...e.deleted_classes] : undefined,
    transferred_classes: e.transferred_classes?.length
      ? e.transferred_classes.map((t) => ({ from: t.from, from_script: t.from_script, to: t.to }))
      : undefined,
  });
}

function cloneMigrationEntry(e: WranglerDoMigrationEntry): WranglerDoMigrationEntry {
  return {
    tag: e.tag,
    ...(e.new_sqlite_classes?.length ? { new_sqlite_classes: [...e.new_sqlite_classes] } : {}),
    ...(e.new_classes?.length ? { new_classes: [...e.new_classes] } : {}),
    ...(e.renamed_classes?.length ? { renamed_classes: e.renamed_classes.map((r) => ({ from: r.from, to: r.to })) } : {}),
    ...(e.deleted_classes?.length ? { deleted_classes: [...e.deleted_classes] } : {}),
    ...(e.transferred_classes?.length
      ? { transferred_classes: e.transferred_classes.map((t) => ({ from: t.from, from_script: t.from_script, to: t.to })) }
      : {}),
  };
}

function migrationError(message: string): Error & { code: string; exitCode: number } {
  return Object.assign(new Error(`PREMIER_E516: ${message}`), {
    code: "PREMIER_E516",
    exitCode: 3,
  });
}

/**
 * Synthesize and validate append-only Cloudflare Durable Object `migrations` tags (ADR-0017 §2.3).
 * Refuses any mutation, reordering, or deletion of historical tags (`PREMIER_E516`).
 */
export function synthesizeAppendOnlyDoMigrations(
  cells: readonly PremierCellConfig[],
  configured?: readonly WranglerDoMigrationEntry[],
  previous?: readonly WranglerDoMigrationEntry[],
): WranglerDoMigrationEntry[] {
  const base: WranglerDoMigrationEntry[] = configured
    ? configured.map(cloneMigrationEntry)
    : previous
      ? previous.map(cloneMigrationEntry)
      : [];

  // Validate tag uniqueness and valid class identifiers
  const seenTags = new Set<string>();
  const activeClasses = new Set<string>();
  for (const entry of base) {
    if (!entry.tag || typeof entry.tag !== "string") {
      throw migrationError("Every DO migration entry must have a non-empty string tag");
    }
    if (seenTags.has(entry.tag)) {
      throw migrationError(`Duplicate DO migration tag "${entry.tag}"`);
    }
    seenTags.add(entry.tag);
    for (const cls of [...(entry.new_sqlite_classes ?? []), ...(entry.new_classes ?? [])]) {
      if (!JS_IDENT.test(cls)) throw migrationError(`Invalid class name "${cls}" in migration tag "${entry.tag}"`);
      if (activeClasses.has(cls)) throw migrationError(`Class "${cls}" already registered before tag "${entry.tag}"`);
      activeClasses.add(cls);
    }
    for (const r of entry.renamed_classes ?? []) {
      if (!JS_IDENT.test(r.from) || !JS_IDENT.test(r.to)) {
        throw migrationError(`Invalid rename "${r.from}" -> "${r.to}" in migration tag "${entry.tag}"`);
      }
      if (!activeClasses.has(r.from)) {
        throw migrationError(`Cannot rename unknown class "${r.from}" in migration tag "${entry.tag}"`);
      }
      activeClasses.delete(r.from);
      activeClasses.add(r.to);
    }
    for (const cls of entry.deleted_classes ?? []) {
      if (!activeClasses.has(cls)) {
        throw migrationError(`Cannot delete unknown class "${cls}" in migration tag "${entry.tag}"`);
      }
      activeClasses.delete(cls);
    }
    for (const t of entry.transferred_classes ?? []) {
      if (!JS_IDENT.test(t.from) || !JS_IDENT.test(t.to) || !t.from_script) {
        throw migrationError(`Invalid transfer "${t.from}" -> "${t.to}" in migration tag "${entry.tag}"`);
      }
      activeClasses.add(t.to);
    }
  }

  // Enforce strict append-only prefix match against `previous`
  if (previous && previous.length > 0) {
    if (base.length < previous.length) {
      throw migrationError(
        `Historical DO migration tags cannot be deleted (expected at least ${previous.length} tags, got ${base.length})`,
      );
    }
    for (let i = 0; i < previous.length; i++) {
      if (canonicalMigrationEntry(base[i]) !== canonicalMigrationEntry(previous[i])) {
        throw migrationError(
          `Historical DO migration tag at index ${i} ("${previous[i].tag}") was mutated or reordered; Wrangler DO migrations are strictly append-only`,
        );
      }
    }
  }

  // Verify no active class was silently removed from `cells` without an explicit deleted_classes / renamed_classes entry
  const cellClasses = new Set(cells.map((c) => c.className));
  if (previous && previous.length > 0) {
    for (const active of activeClasses) {
      if (!cellClasses.has(active)) {
        throw migrationError(
          `Active DO SQLite class "${active}" was removed from cells without an explicit deleted_classes or renamed_classes entry in doMigrations`,
        );
      }
    }
  }

  // Auto-append any newly added cell classes into the next version tag
  const added = cells.map((c) => c.className).filter((cls) => !activeClasses.has(cls));
  if (added.length > 0) {
    let nextNum = base.length + 1;
    while (seenTags.has(`v${nextNum}`)) nextNum++;
    base.push({ tag: `v${nextNum}`, new_sqlite_classes: added });
  }
  return base;
}

function toPosixRelativeImport(fromDir: string, targetPath: string): string {
  const fromAbs = path.resolve(fromDir);
  const targetAbs = path.isAbsolute(targetPath) ? targetPath : path.resolve(fromAbs, targetPath);
  const rel = path.relative(fromAbs, targetAbs).split(path.sep).join("/");
  // If on Windows across different drives, `path.relative` returns an absolute path; use file:// URL as last resort.
  if (/^[A-Za-z]:\//.test(rel)) return pathToFileURL(targetAbs).href;
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** The worker settings shared by both generators and the static health checks. */
export function effectiveWorkerSettings(config: PremierConfig) {
  const flags = new Set<string>(config.compatibilityFlags ?? ["nodejs_compat", "webcrypto_modern_algorithms"]);
  flags.add("nodejs_als");
  const regional = config.cells?.some(c => c.jurisdiction && c.jurisdiction !== "global") ||
    Boolean(config.blobs?.euBucket || config.blobs?.fedrampBucket || config.bundles?.euBucket || config.bundles?.fedrampBucket) ||
    Object.values(config.bindings?.r2 ?? {}).some(b => b.jurisdiction !== undefined);
  const placement = regional ? "off" : config.placement?.mode ?? "smart";
  return { flags, placement };
}

/**
 * Generate the Node entry module or a Worker configuration for cf or Wrangler.
 * Existing configurations without an explicit tool keep their original cf target.
 */
export function synthesizeProjectConfig(config: PremierConfig, synthOpts: SynthesizeOptions = {}): SynthesizedArtifact {
  validatePremierConfig(config);
  if (config.runtime === "self-hosted") {
    throw Object.assign(new Error("PREMIER_E_CONFIG: bundle self-hosted workerd with premier build --target self-host or use deploy.tool node for a standalone server"), {
      code: "PREMIER_E_CONFIG", exitCode: 2,
    });
  }
  const tool = config.deploy?.tool ?? "cf";
  const projectRoot = path.resolve(synthOpts.projectRoot ?? ".");
  const generatedDir = path.join(projectRoot, ".premier", "generated");
  const rawEntrypoint = config.entrypoint ?? (tool === "node" ? "./server.ts" : "./worker.ts");
  const entrypointAbs = path.resolve(projectRoot, rawEntrypoint);
  const entrypoint = toPosixRelativeImport(generatedDir, entrypointAbs);
  if (tool === "node") {
    return { tool, relativePath: ".premier/generated/node.mjs", content: `import ${JSON.stringify(entrypoint)};\n` };
  }
  const assets = config.assets;
  const runWorkerFirst = [...new Set(["/__premier", "/_premier", "/api", "/webhooks", ...assets?.routes ?? []])]
    .flatMap(prefix => [prefix, prefix + "/*"]);
  const notFoundHandling = assets?.fallback === "spa" ? "single-page-application"
    : assets?.fallback === "404" ? "404-page" : "none";
  const compatibilityDate = config.compatibilityDate ?? "2026-12-08";
  const { flags, placement } = effectiveWorkerSettings(config);
  const cells = config.cells ?? [];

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
  if (config.bundles?.euBucket && !r2Map.PREMIER_BUNDLES_EU) {
    r2Map.PREMIER_BUNDLES_EU = { bucketName: config.bundles.euBucket, jurisdiction: "eu" };
  }
  if (config.bundles?.fedrampBucket && !r2Map.PREMIER_BUNDLES_FEDRAMP) {
    r2Map.PREMIER_BUNDLES_FEDRAMP = { bucketName: config.bundles.fedrampBucket, jurisdiction: "fedramp" };
  }

  // All resources share a Worker environment, including implicit bindings.
  const names = new Set<string>();
  const invalid = (detail: string): never => {
    throw Object.assign(new Error(`PREMIER_E_CONFIG: ${detail}`), { code: "PREMIER_E_CONFIG", exitCode: 2 });
  };
  const claim = (name: string, kind: string) => {
    if (!JS_IDENT.test(name) || name === "__proto__") invalid(`${kind} binding ${JSON.stringify(name)} is not a valid Worker identifier`);
    if (names.has(name)) invalid(`Duplicate binding ${JSON.stringify(name)} in the Worker environment`);
    names.add(name);
  };
  if (assets) claim("ASSETS", "assets");
  for (const cell of cells) claim(cell.binding, "cell");
  for (const name of Object.keys(r2Map)) claim(name, "R2");
  for (const name of Object.keys(vars)) claim(name, "var");
  const resource = (name: string, kind: string, value: string) => {
    claim(name, kind);
    if (typeof value !== "string" || !value.trim()) invalid(`Missing resource identifier for ${kind} binding ${name}`);
    return value;
  };
  const kv = Object.entries(config.bindings?.kv ?? {}).map(([binding, v]) =>
    ({ binding, id: resource(binding, "KV", v?.id) }));
  const databases = Object.entries(config.bindings?.d1 ?? {}).map(([binding, v]) =>
    ({ binding, database_id: resource(binding, "D1", v?.databaseId) }));
  const producers = Object.entries(config.bindings?.queues ?? {}).map(([binding, v]) =>
    ({ binding, queue: resource(binding, "queue", v?.queue) }));

  if (tool === "wrangler") {
    const wrangler: Record<string, unknown> = {
      $schema: "node_modules/wrangler/config-schema.json",
      name: config.appId,
      main: entrypoint,
      compatibility_date: compatibilityDate,
      compatibility_flags: [...flags],
      placement: { mode: placement },
      ...(assets ? { assets: {
        directory: toPosixRelativeImport(generatedDir, path.resolve(projectRoot, assets.directory)),
        binding: "ASSETS", run_worker_first: runWorkerFirst, not_found_handling: notFoundHandling,
      } } : {}),
    };
    if (cells.length > 0 || (config.doMigrations && config.doMigrations.length > 0) || (synthOpts.previousDoMigrations && synthOpts.previousDoMigrations.length > 0)) {
      if (cells.length > 0) {
        wrangler.durable_objects = {
          bindings: cells.map((c) => ({ name: c.binding, class_name: c.className })),
        };
      }
      const migrations = synthesizeAppendOnlyDoMigrations(cells, config.doMigrations, synthOpts.previousDoMigrations);
      if (migrations.length > 0) {
        wrangler.migrations = migrations;
      }
    }
    if (Object.keys(r2Map).length > 0) {
      wrangler.r2_buckets = Object.entries(r2Map).map(([binding, cfg]) => ({
        binding,
        bucket_name: cfg.bucketName,
        ...(cfg.jurisdiction ? { jurisdiction: cfg.jurisdiction } : {}),
      }));
    }
    if (kv.length) wrangler.kv_namespaces = kv;
    if (databases.length) wrangler.d1_databases = databases;
    if (producers.length) wrangler.queues = { producers };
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
  if (assets) envLines.push("      ASSETS: bindings.assets(),");
  for (const c of cells) {
    envLines.push(
      `      ${c.binding}: bindings.durableObject({ worker: ${JSON.stringify(config.appId)}, exportName: ${JSON.stringify(c.className)} }),`,
    );
  }
  for (const [binding, r2] of Object.entries(r2Map)) {
    const r2Arg = r2.jurisdiction
      ? `{ name: ${JSON.stringify(r2.bucketName)}, jurisdiction: ${JSON.stringify(r2.jurisdiction)} }`
      : `{ name: ${JSON.stringify(r2.bucketName)} }`;
    envLines.push(`      ${binding}: bindings.r2(${r2Arg}),`);
  }
  for (const { binding, id } of kv) envLines.push(`      ${binding}: bindings.kv({ id: ${JSON.stringify(id)} }),`);
  for (const { binding, database_id } of databases) envLines.push(`      ${binding}: bindings.d1({ id: ${JSON.stringify(database_id)} }),`);
  for (const { binding, queue } of producers) envLines.push(`      ${binding}: bindings.queue({ name: ${JSON.stringify(queue)} }),`);
  for (const [k, v] of Object.entries(vars)) {
    envLines.push(`      ${k}: bindings.text(${JSON.stringify(v)}),`);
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
    ...(assets ? [`    assets: ${JSON.stringify({ runWorkerFirst, notFoundHandling })},`] : []),
    `    compatibilityDate: ${JSON.stringify(compatibilityDate)},`,
    `    compatibilityFlags: ${JSON.stringify([...flags])},`,
    `    placement: { mode: ${JSON.stringify(placement)} },`,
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

/** Strip JSONC line comments, block comments, and trailing commas without touching string literals. */
function stripJsonc(raw: string): string {
  // Pass 1: strip // and /* */ comments while preserving string literals verbatim.
  let noComments = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] ?? "";
    if (inStr) {
      noComments += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) noComments += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    noComments += ch;
  }
  // Pass 2: strip trailing commas before `}` or `]` ONLY outside string literals.
  let out = "";
  inStr = false;
  esc = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] === "}" || noComments[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function readCommittedDoMigrations(absRoot: string): {
  lockPath: string;
  previous?: readonly WranglerDoMigrationEntry[];
} {
  // Store lockfile at committed project root (`premier.do-migrations.lock.json`), NOT gitignored `.premier/generated/`!
  const lockPath = path.join(absRoot, "premier.do-migrations.lock.json");
  if (fs.existsSync(lockPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    } catch (err) {
      throw migrationError(
        `Corrupt or unreadable "${path.basename(lockPath)}": ${(err as Error).message}. Refusing to overwrite append-only DO migration history`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw migrationError(`"${path.basename(lockPath)}" must contain a JSON array of DO migration entries`);
    }
    return { lockPath, previous: parsed as WranglerDoMigrationEntry[] };
  }
  // Fallback: derive historical DO migrations from committed `wrangler.jsonc` / `wrangler.json` if present!
  for (const fname of ["wrangler.jsonc", "wrangler.json"]) {
    const candidate = path.join(absRoot, fname);
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(stripJsonc(fs.readFileSync(candidate, "utf8"))) as { migrations?: unknown };
      if (parsed && Array.isArray(parsed.migrations)) {
        return { lockPath, previous: parsed.migrations as WranglerDoMigrationEntry[] };
      }
    } catch (err) {
      throw migrationError(
        `Unable to parse committed "${fname}" to verify append-only DO migration history: ${(err as Error).message}`,
      );
    }
  }
  return { lockPath };
}

/** Write synthesized `.premier/generated/cloudflare.config.ts` (or `wrangler.jsonc`) and compiled cells barrel to disk. */
export function writeSynthesizedConfig(
  projectRoot: string,
  config: PremierConfig,
  synthOpts: Omit<SynthesizeOptions, "projectRoot"> = {},
  write: (destination: string, content: string) => void = (destination, content) => {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content, "utf8");
  },
): { outPath: string; artifact: SynthesizedArtifact; cellsBarrelPath?: string; migrationLockPath?: string } {
  const absRoot = path.resolve(projectRoot);
  const generatedDir = path.join(absRoot, ".premier", "generated");
  const node = config.deploy?.tool === "node";
  const { lockPath: migLockPath, previous: diskPrevious } = node || synthOpts.previousDoMigrations
    ? { lockPath: path.join(absRoot, "premier.do-migrations.lock.json"), previous: synthOpts.previousDoMigrations }
    : readCommittedDoMigrations(absRoot);
  const previousDoMigrations = synthOpts.previousDoMigrations ?? diskPrevious;
  // Always enforce append-only DO migrations (even in `cf` 1.0 mode so class renames/deletes are guarded)
  const resolvedMigrations =
    !node && ((config.cells?.length ?? 0) > 0 || (config.doMigrations?.length ?? 0) > 0 || (previousDoMigrations?.length ?? 0) > 0)
      ? synthesizeAppendOnlyDoMigrations(config.cells ?? [], config.doMigrations, previousDoMigrations)
      : [];
  const artifact = synthesizeProjectConfig(config, { ...synthOpts, projectRoot: absRoot, previousDoMigrations });
  const outPath = path.resolve(absRoot, artifact.relativePath);
  if (config.assets) {
    const dir = path.resolve(absRoot, config.assets.directory);
    for (let cursor = dir; cursor !== absRoot; cursor = path.dirname(cursor)) {
      if (fs.existsSync(cursor) && (fs.lstatSync(cursor).isSymbolicLink() || !fs.statSync(cursor).isDirectory())) {
        throw new Error("Expected a local directory for assets");
      }
    }
    if (artifact.tool === "cf") {
      const driver = path.join(absRoot, "wrangler.config.ts");
      const marker = "// Generated by Premier for static assets\n";
      if (fs.existsSync(driver) && !fs.readFileSync(driver, "utf8").replaceAll("\r\n", "\n").startsWith(marker)) {
        throw new Error("Premier cannot replace a hand-written wrangler.config.ts. Configure assets manually or remove assets from premier.config.ts.");
      }
      write(driver, marker + 'import { defineWranglerConfig } from "wrangler/experimental-config";\n' +
        `export default defineWranglerConfig({ assetsDirectory: ${JSON.stringify(config.assets.directory)} });\n`);
    }
  }
  let migrationLockPath: string | undefined;
  if (resolvedMigrations.length > 0) {
    write(migLockPath, `${JSON.stringify(resolvedMigrations, null, 2)}\n`);
    migrationLockPath = migLockPath;
  }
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
    write(cellsBarrelPath, barrelLines.join("\n"));
  }
  write(outPath, artifact.content);
  return {
    outPath,
    artifact,
    ...(cellsBarrelPath ? { cellsBarrelPath } : {}),
    ...(migrationLockPath ? { migrationLockPath } : {}),
  };
}
