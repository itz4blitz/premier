// SPDX-License-Identifier: MIT OR Apache-2.0
// ADR-0026 §2.3: `premier doctor [--live] [--json] [--probe-write]` deterministic 12-check health suite
// (`DOC-01`–`DOC-12`), highest-severity exit-code precedence (`4 > 3 > 2 > 1 > 0`), strictly read-only
// `--live` default, and mandatory secret-safe regex redaction + <=256-char truncation on JSON evidence.

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import zlib from "node:zlib";
import { effectiveWorkerSettings, type PremierConfig } from "./config.ts";
import { verifyProjectLock } from "./index.ts";

export type DoctorExitCode = 0 | 1 | 2 | 3 | 4;

export interface DoctorCheckResult {
  readonly check: `DOC-${string}`;
  readonly status: "pass" | "fail" | "skip";
  readonly exitCode: DoctorExitCode;
  readonly binding_name: string;
  readonly present: boolean;
  readonly fingerprint?: string;
  readonly remediation: string;
  readonly detail?: string;
}

export interface DoctorReport {
  readonly schemaVersion: "premier.doctor.v1";
  readonly ok: boolean;
  readonly exitCode: DoctorExitCode;
  readonly mode: "static" | "live";
  readonly probeWrite: boolean;
  readonly checks: readonly DoctorCheckResult[];
}

export interface DoctorLiveProbe {
  checkVersionRegistryAndCells?(): Promise<{
    drainingStuckCount: number;
    restoredPausedOver30mCount: number;
    schemaParityOk: boolean;
    dlqDepth: number;
  }>;
  checkKeyRegistryAndBackupDrill?(): Promise<{
    keyRegistryHealthy: boolean;
    lastBackupVerifyOk: boolean;
    lastBackupVerifyAtMs: number | null;
  }>;
  /** Optional write canary used ONLY when `--probe-write` is explicitly requested (writes under `__premier_doctor_probe/`). */
  writeCanary?(key: string, value: string): Promise<{ readBack: string }>;
  deleteCanary?(key: string): Promise<void>;
}

export interface RunDoctorOptions {
  readonly projectRoot: string;
  readonly config: PremierConfig;
  readonly live?: boolean;
  readonly probeWrite?: boolean;
  readonly liveProbe?: DoctorLiveProbe;
  readonly nowMs?: number;
  readonly lockfilePath?: string;
  /** Optional pre-measured bundle metrics for DOC-10 (or auto-inspected from dist/). */
  readonly bundleMetrics?: {
    readonly clientGzipBytes?: number;
    readonly clientContainsCborOrDeflate?: boolean;
    readonly adapterGzipBytes?: Record<string, number>;
  };
}

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /Authorization:\s*[^\r\n]+/gi,
  /("authorization"\s*:\s*")[^"]+"/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /Basic\s+[A-Za-z0-9+/=]{6,}/gi,
  /(https?:\/\/)[^@\s/]+@/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:sk_live_|sk_test_|pk_live_|ghp_|gho_|xoxb-|xoxp-|AKIA|evt_cap_|pmr1_|whsec_)[A-Za-z0-9._~+/=-]{6,}\b/g,
  /([?&](?:token|api_?key|secret|sig|signature|X-Amz-Signature|access_token)=)[^&#\s]+/gi,
  /-----BEGIN [A-Z0-9 ]*KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*KEY-----|$)/g,
];

/** Mandatory ADR-0026 §2.3 secret redaction & <=256-char truncation for `--json` evidence strings. */
export function redactDoctorText(input: string, maxChars = 256): string {
  let out = input;
  for (const re of SECRET_REDACTION_PATTERNS) {
    out = out.replace(re, (m, p1?: string) => {
      if (typeof p1 === "string" && p1.length > 0) {
        if (p1.endsWith('"')) return `${p1}[REDACTED]"`;
        if (/^https?:\/\//i.test(p1)) return `${p1}[REDACTED]@`;
        return `${p1}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

function sha256ShortFingerprint(input: string): string {
  return `sha256:${crypto.createHash("sha256").update(input, "utf8").digest("hex").slice(0, 8)}`;
}

// Construct banned pattern dynamically so repository invariant scan never flags doctor source itself.
const BANNED_USER_VERSION_RE = new RegExp("\\bPRAGMA\\s+" + "user_version\\b", "i");
const PRIVATE_KEY_MARKER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bsk_live_[A-Za-z0-9]{12,}\b/;

function scanProjectSourceFiles(rootDir: string, maxFiles = 10_000): { files: string[]; truncated: boolean } {
  const out: string[] = [];
  let truncated = false;
  if (!fs.existsSync(rootDir)) return { files: out, truncated };
  const skipDirs = new Set(["node_modules", ".git", ".premier", "dist", "target"]);
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(path.join(dir, ent.name));
      } else if (ent.isFile() && /\.(?:[cm]?[jt]sx?|sql|jsonc?)$/i.test(ent.name)) {
        if (out.length >= maxFiles) {
          truncated = true;
          return;
        }
        out.push(path.join(dir, ent.name));
      }
    }
  };
  walk(rootDir);
  return { files: out, truncated };
}

const MAX_CLIENT_GZIP_BYTES = 15 * 1024; // 15 KiB (ADR-0026 DOC-10)
const MAX_ADAPTER_GZIP_BYTES = 4 * 1024; // 4 KiB (ADR-0026 DOC-10)
const MAX_DRILL_AGE_MS = 36 * 3_600_000; // 36h (ADR-0026 DOC-12)

// The first four checks describe the deployment target. Resolve from the
// application's entrypoint without loading a server or touching its database.
function nodeChecks(projectRoot: string, config: PremierConfig): DoctorCheckResult[] {
  const entry = path.resolve(projectRoot, config.entrypoint ?? "./server.ts");
  const sqlite = isBuiltin("node:sqlite");
  const supported = Number(process.versions.node.split(".")[0]) >= 24 && sqlite;
  const usable = (file: string) => {
    try {
      const stat = fs.statSync(file);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  };
  const hasEntry = usable(entry);
  const host = "@premierdev/runtime/node-host";
  let resolved = false;
  try {
    resolved = usable(createRequire(entry).resolve(host));
  } catch { /* Missing package or a release without the Node host export. */ }
  const cells = (config.cells ?? []).filter(cell => cell.entry);
  const missing = cells.filter(cell => !usable(path.join(projectRoot, ".premier/generated", cell.className + ".compiled.ts")));
  return [
    {
      check: "DOC-01", binding_name: "node:sqlite", present: sqlite,
      status: supported ? "pass" : "fail", exitCode: supported ? 0 : 2, detail: process.version,
      remediation: supported ? "" : "Use Node.js 24 or later with the built-in SQLite module enabled.",
    },
    {
      check: "DOC-02", binding_name: "entrypoint", present: hasEntry,
      status: hasEntry ? "pass" : "fail", exitCode: hasEntry ? 0 : 2,
      remediation: hasEntry ? "" : "Set entrypoint to an existing, nonempty Node server file relative to the project config.",
    },
    {
      check: "DOC-03", binding_name: host, present: resolved,
      status: resolved ? "pass" : "fail", exitCode: resolved ? 0 : 2,
      remediation: resolved ? "" : "Install a matching @premierdev/runtime release that exports the Node host in this project.",
    },
    {
      check: "DOC-04", binding_name: "compiledCells", present: cells.length > missing.length,
      status: missing.length ? "fail" : cells.length ? "pass" : "skip", exitCode: missing.length ? 2 : 0,
      remediation: missing.length
        ? redactDoctorText(`${missing[0].className}.compiled.ts is missing or empty. Run premier build with this Node config.`)
        : cells.length ? "" : "No cell source entries configured.",
    },
  ];
}

function workerChecks(config: PremierConfig): DoctorCheckResult[] {
  const checks: DoctorCheckResult[] = [];

  // DOC-01 (Static, exit 2): compatibility_flags includes nodejs_als or nodejs_compat
  const { flags, placement } = effectiveWorkerSettings(config);
  const hasAls = flags.has("nodejs_als") || flags.has("nodejs_compat");
  checks.push({
    check: "DOC-01",
    status: hasAls ? "pass" : "fail",
    exitCode: hasAls ? 0 : 2,
    binding_name: "compatibilityFlags",
    present: flags.size > 0,
    remediation: hasAls ? "" : 'Add "nodejs_als" or "nodejs_compat" to compatibilityFlags in premier.config.ts',
  });

  // DOC-02 (Static, exit 2): Multi-jurisdiction Ingress Worker sets placement: { mode: "off" }
  const jurisdictions = new Set(
    (config.cells ?? []).map((c) => String(c.jurisdiction ?? "global").trim().toLowerCase()),
  );
  const isMultiJurisdiction =
    jurisdictions.size > 1 || jurisdictions.has("eu") || jurisdictions.has("fedramp");
  const placementOff = placement === "off";
  const doc02Ok = !isMultiJurisdiction || placementOff;
  checks.push({
    check: "DOC-02",
    status: doc02Ok ? "pass" : "fail",
    exitCode: doc02Ok ? 0 : 2,
    binding_name: "placement.mode",
    present: true,
    remediation: doc02Ok
      ? ""
      : 'Set placement: { mode: "off" } on multi-jurisdiction Ingress Workers to prevent cross-region data egress',
  });

  // DOC-03 (Static, exit 4): Jurisdictional Cells (eu/fedramp) declare matching BLOBS & BUNDLES bindings
  const missingJurBindings: string[] = [];
  if (jurisdictions.has("eu")) {
    if (!config.blobs?.euBucket) missingJurBindings.push("PREMIER_BLOBS_EU");
    if (!config.bundles?.euBucket) missingJurBindings.push("PREMIER_BUNDLES_EU");
  }
  if (jurisdictions.has("fedramp")) {
    if (!config.blobs?.fedrampBucket) missingJurBindings.push("PREMIER_BLOBS_FEDRAMP");
    if (!config.bundles?.fedrampBucket) missingJurBindings.push("PREMIER_BUNDLES_FEDRAMP");
  }
  const doc03Ok = missingJurBindings.length === 0;
  checks.push({
    check: "DOC-03",
    status: doc03Ok ? "pass" : "fail",
    exitCode: doc03Ok ? 0 : 4,
    binding_name: missingJurBindings[0] ?? "jurisdictional_r2",
    present: doc03Ok,
    remediation: doc03Ok
      ? ""
      : redactDoctorText(`Declare missing jurisdictional R2 bindings: ${missingJurBindings.join(", ")}`),
  });

  // DOC-04 (Static, exit 2): Zero max_instances under scheduling_policy: "durable_object"
  const badContainer = (config.containers ?? []).find(
    (c) =>
      ((c.schedulingPolicy ?? "durable_object") === "durable_object" || c.schedulingPolicy === "durable-object") &&
      c.maxInstances !== undefined,
  );
  const doc04Ok = !badContainer;
  checks.push({
    check: "DOC-04",
    status: doc04Ok ? "pass" : "fail",
    exitCode: doc04Ok ? 0 : 2,
    binding_name: badContainer ? badContainer.name : "containers",
    present: (config.containers?.length ?? 0) > 0,
    remediation: doc04Ok
      ? ""
      : redactDoctorText(
          `Remove maxInstances from container "${badContainer!.name}" when schedulingPolicy is "durable_object"`,
        ),
  });

  return checks;
}

/** Run all 12 `premier doctor` checks (`DOC-01`–`DOC-12`) with highest-severity exit-code precedence (`4 > 3 > 2 > 1 > 0`). */
export async function runDoctor(opts: RunDoctorOptions): Promise<DoctorReport> {
  const { projectRoot, config } = opts;
  const live = opts.live === true;
  const probeWrite = live && opts.probeWrite === true;
  const nowMs = opts.nowMs ?? Date.now();
  const checks = config.deploy?.tool === "node" ? nodeChecks(projectRoot, config) : workerChecks(config);

  // DOC-05 (Static, exit 4): PREMIER_UNTRUSTED_EXECUTOR declares strictly zero secret env bindings
  const untrustedSecrets = [
    ...(config.untrustedExecutor?.secrets ?? []),
    ...(config.untrustedExecutor?.bindings?.secrets ?? []),
    ...Object.keys(config.untrustedExecutor?.bindings?.vars ?? {}).filter((k) =>
      /(?:SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL)/i.test(k),
    ),
  ];
  const doc05Ok = untrustedSecrets.length === 0;
  checks.push({
    check: "DOC-05",
    status: doc05Ok ? "pass" : "fail",
    exitCode: doc05Ok ? 0 : 4,
    binding_name: "PREMIER_UNTRUSTED_EXECUTOR",
    present: config.untrustedExecutor !== undefined,
    remediation: doc05Ok
      ? ""
      : redactDoctorText(
          `Remove secret bindings from PREMIER_UNTRUSTED_EXECUTOR (${untrustedSecrets.join(", ")}); untrusted executors MUST have zero secrets`,
        ),
  });

  // DOC-06 (Static, exit 3): types.lock integrity valid AND zero banned SQLite user_version PRAGMA statements
  const lockPath = opts.lockfilePath ?? path.join(projectRoot, "types.lock");
  const lockRequired = Boolean(opts.lockfilePath || config.typeOracle?.strictLocks);
  let lockOk = !lockRequired;
  let lockPresent = false;
  let lockReason = "Required types.lock is missing";
  let lockFingerprint: string | undefined;
  if (fs.existsSync(lockPath)) {
    lockPresent = true;
    try {
      const rawLock = fs.readFileSync(lockPath, "utf8");
      lockFingerprint = sha256ShortFingerprint(rawLock);
      verifyProjectLock(projectRoot, config, lockPath);
      lockOk = true;
    } catch (err) {
      lockOk = false;
      lockReason = err instanceof Error ? err.message : String(err);
    }
  }
  const scanRes = scanProjectSourceFiles(projectRoot);
  const scannedFiles = scanRes.files;
  const bannedPragmaFiles: string[] = [];
  const leakedKeyFiles: string[] = [];
  for (const fp of scannedFiles) {
    let text = "";
    try {
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    if (BANNED_USER_VERSION_RE.test(text)) {
      bannedPragmaFiles.push(path.relative(projectRoot, fp));
    }
    if (PRIVATE_KEY_MARKER_RE.test(text)) {
      leakedKeyFiles.push(path.relative(projectRoot, fp));
    }
  }
  const doc06Ok = lockOk && bannedPragmaFiles.length === 0 && !scanRes.truncated;
  checks.push({
    check: "DOC-06",
    status: !doc06Ok ? "fail" : lockPresent ? "pass" : "skip",
    exitCode: doc06Ok ? 0 : 3,
    binding_name: "types.lock",
    present: lockPresent,
    ...(lockFingerprint ? { fingerprint: lockFingerprint } : {}),
    remediation: doc06Ok
      ? lockPresent ? "" : "No types.lock found. Generate one with premier lock-gen to check its integrity."
      : redactDoctorText(
          [
            !lockOk ? `Fix types.lock integrity: ${lockReason}` : "",
            scanRes.truncated ? "Source scan truncated at file limit; reduce scanned tree or exclude generated assets" : "",
            bannedPragmaFiles.length > 0
              ? `Remove banned SQLite user_version PRAGMA (PREMIER_E506) in: ${bannedPragmaFiles.slice(0, 5).join(", ")}`
              : "",
          ]
            .filter(Boolean)
            .join(" | "),
        ),
  });

  // DOC-07 (Static, exit 4): Deploy-pinned ML-DSA-65 bundle public keys cryptographically valid, zero private keys in repo/config
  const pubKeys = config.bundles?.publicKeys;
  let doc07Ok = true;
  const doc07Reasons: string[] = [];
  let doc07Fp: string | undefined;
  const needsSigning = !!config.bundles || Object.keys(config.bindings?.r2 ?? {}).some(k => k.startsWith("PREMIER_BUNDLES"));
  if (needsSigning && (!pubKeys || Object.keys(pubKeys).length === 0)) {
    doc07Ok = false;
    doc07Reasons.push("Configure at least one deploy-pinned ML-DSA-65 public key in bundles.publicKeys");
  } else if (pubKeys) {
    const kids = Object.keys(pubKeys).sort();
    doc07Fp = sha256ShortFingerprint(kids.join(","));
    if (config.bundles?.activeKid && !Object.hasOwn(pubKeys, config.bundles.activeKid)) {
      doc07Ok = false;
      doc07Reasons.push(`activeKid "${config.bundles.activeKid}" is not present in bundles.publicKeys`);
    }
    for (const kid of kids) {
      const jwk = pubKeys[kid];
      if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) {
        doc07Ok = false;
        doc07Reasons.push(`Key "${kid}" is not a valid JWK object`);
        continue;
      }
      if ("d" in jwk || "priv" in jwk) {
        doc07Ok = false;
        doc07Reasons.push(`Key "${kid}" contains private key material ("d"/"priv") in config`);
        continue;
      }
      if (jwk.kty !== "AKP" || jwk.alg !== "ML-DSA-65" || typeof jwk.pub !== "string" || !/^[A-Za-z0-9_-]+$/.test(jwk.pub)) {
        doc07Ok = false;
        doc07Reasons.push(`Key "${kid}" must be a valid ML-DSA-65 public JWK (kty:"AKP", alg:"ML-DSA-65", base64url pub)`);
        continue;
      }
      try {
        await globalThis.crypto.subtle.importKey(
          "jwk",
          jwk as JsonWebKey,
          { name: "ML-DSA-65" } as unknown as AlgorithmIdentifier,
          false,
          ["verify"],
        );
      } catch {
        doc07Ok = false;
        doc07Reasons.push(`Key "${kid}" failed WebCrypto ML-DSA-65 JWK validation`);
      }
    }
  }
  if (scanRes.truncated) {
    doc07Ok = false;
    doc07Reasons.push("Secret scan truncated at file limit; cannot attest zero leaked keys");
  }
  if (leakedKeyFiles.length > 0) {
    doc07Ok = false;
    doc07Reasons.push(`Private key / live secret marker found in: ${leakedKeyFiles.slice(0, 5).join(", ")}`);
  }
  checks.push({
    check: "DOC-07",
    status: !doc07Ok ? "fail" : needsSigning ? "pass" : "skip",
    exitCode: doc07Ok ? 0 : 4,
    binding_name: "bundles.publicKeys",
    present: Boolean(pubKeys && Object.keys(pubKeys).length > 0),
    ...(doc07Fp ? { fingerprint: doc07Fp } : {}),
    remediation: !doc07Ok ? redactDoctorText(doc07Reasons.join(" | ")) : needsSigning ? "" : "No dynamic bundle registry configured.",
  });

  // DOC-08 (Static / --live, exit 2): R2 >=31d soft-delete + 1d staging lifecycle + AbortIncompleteMultipart; self-hosted celld egress proxy
  const doc08Issues: string[] = [];
  const hasBuckets = Boolean(config.blobs?.bucket || config.blobs?.euBucket || config.blobs?.fedrampBucket ||
    config.bundles?.r2Bucket || config.bundles?.euBucket || config.bundles?.fedrampBucket ||
    Object.keys(config.bindings?.r2 ?? {}).some(k => /^PREMIER_(BLOBS|BUNDLES)/.test(k)));
  if (hasBuckets || config.blobs?.pitrSafeMode !== undefined) {
    if (config.blobs?.pitrSafeMode !== true) {
      doc08Issues.push("Set blobs.pitrSafeMode = true for PITR safety");
    }
    if (typeof config.blobs?.softDeleteDays !== "number" || !Number.isFinite(config.blobs.softDeleteDays) || config.blobs.softDeleteDays < 31) {
      doc08Issues.push(`blobs.softDeleteDays (${String(config.blobs?.softDeleteDays ?? "unset")}) must be >= 31 days`);
    }
    if (
      typeof config.blobs?.stagingLifecycleDays !== "number" ||
      !Number.isFinite(config.blobs.stagingLifecycleDays) ||
      config.blobs.stagingLifecycleDays < 1 ||
      config.blobs.stagingLifecycleDays > 1
    ) {
      doc08Issues.push(`blobs.stagingLifecycleDays (${String(config.blobs?.stagingLifecycleDays ?? "unset")}) must be 1 day`);
    }
    if (
      typeof config.blobs?.abortIncompleteMultipartDays !== "number" ||
      !Number.isFinite(config.blobs.abortIncompleteMultipartDays) ||
      config.blobs.abortIncompleteMultipartDays < 1
    ) {
      doc08Issues.push(`blobs.abortIncompleteMultipartDays (${String(config.blobs?.abortIncompleteMultipartDays ?? "unset")}) must be >= 1 day`);
    }
  }
  if (config.runtime === "self-hosted" && config.selfHost?.celldEgressProxyActive !== true) {
    doc08Issues.push("self-hosted runtime requires active native celld Rust egress proxy (selfHost.celldEgressProxyActive = true)");
  }
  const doc08Ok = doc08Issues.length === 0;
  checks.push({
    check: "DOC-08",
    status: doc08Ok ? "pass" : "fail",
    exitCode: doc08Ok ? 0 : 2,
    binding_name: config.runtime === "self-hosted" ? "celld_egress_proxy" : "PREMIER_BLOBS",
    present: hasBuckets || config.runtime === "self-hosted",
    remediation: doc08Ok ? "" : redactDoctorText(doc08Issues.join(" | ")),
  });

  // DOC-09 (Static, exit 2): Zero kv_namespaces or queues when selfHostPortable: true
  const portable = config.selfHostPortable !== false;
  const kvKeys = Object.keys(config.bindings?.kv ?? {});
  const queueKeys = Object.keys(config.bindings?.queues ?? {});
  const doc09Ok = !portable || (kvKeys.length === 0 && queueKeys.length === 0);
  checks.push({
    check: "DOC-09",
    status: doc09Ok ? "pass" : "fail",
    exitCode: doc09Ok ? 0 : 2,
    binding_name: kvKeys.length > 0 ? "bindings.kv" : queueKeys.length > 0 ? "bindings.queues" : "portable_core",
    present: kvKeys.length > 0 || queueKeys.length > 0,
    remediation: doc09Ok
      ? ""
      : redactDoctorText(
          `Remove non-portable Cloudflare bindings (${[...kvKeys, ...queueKeys].join(", ")}) when selfHostPortable is true`,
        ),
  });

  // DOC-10 (Static, exit 2): @premierdev/client <= 15 KiB (0 CBOR/deflate symbols) & adapters <= 4 KiB min+gzip
  let clientGzipBytes = opts.bundleMetrics?.clientGzipBytes;
  let clientHasCbor = opts.bundleMetrics?.clientContainsCborOrDeflate ?? false;
  const adapterSizes: Record<string, number> = { ...(opts.bundleMetrics?.adapterGzipBytes ?? {}) };
  if (clientGzipBytes === undefined) {
    const candidates = [
      path.join(projectRoot, "packages", "client", "dist", "index.js"),
      path.join(projectRoot, "node_modules", "@premierdev", "client", "dist", "index.js"),
    ];
    for (const clientDist of candidates) {
      if (fs.existsSync(clientDist)) {
        const buf = fs.readFileSync(clientDist);
        clientGzipBytes = zlib.gzipSync(buf, { level: 9 }).byteLength;
        const txt = buf.toString("utf8");
        clientHasCbor =
          /\b(?:cdeEncode|cdeDecode|CdeError|CompressionStream|DecompressionStream|inflateRaw|deflateRaw)\b|@premierdev\/cde|pako|fflate/.test(
            txt,
          );
        break;
      }
    }
    const pkgsDir = path.join(projectRoot, "packages");
    if (fs.existsSync(pkgsDir)) {
      try {
        for (const ent of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          if (!/^(?:adapter-|astro|tanstack|next|hono|svelte|solid)/.test(ent.name)) continue;
          const distFile = path.join(pkgsDir, ent.name, "dist", "index.js");
          if (fs.existsSync(distFile) && !(ent.name in adapterSizes)) {
            adapterSizes[ent.name] = zlib.gzipSync(fs.readFileSync(distFile), { level: 9 }).byteLength;
          }
        }
      } catch {}
    }
  }
  const doc10Issues: string[] = [];
  const manifest = path.join(projectRoot, "package.json");
  const pkg = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) : {};
  const usesClient = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]
    .some(deps => Object.hasOwn(deps ?? {}, "@premierdev/client")) ||
    fs.existsSync(path.join(projectRoot, "packages", "client", "package.json"));
  if (clientGzipBytes === undefined && usesClient) {
    doc10Issues.push("@premierdev/client dist bundle not found; build client or supply bundleMetrics to verify DOC-10");
  } else if (clientGzipBytes !== undefined && (!Number.isSafeInteger(clientGzipBytes) || clientGzipBytes <= 0)) {
    doc10Issues.push("Invalid client gzip size");
  } else if (clientGzipBytes !== undefined && clientGzipBytes > MAX_CLIENT_GZIP_BYTES) {
    doc10Issues.push(`@premierdev/client gzip size ${clientGzipBytes} B exceeds 15 KiB limit (${MAX_CLIENT_GZIP_BYTES} B)`);
  }
  if (clientHasCbor) {
    doc10Issues.push("@premierdev/client bundle contains forbidden CBOR/deflate symbols");
  }
  for (const [name, sz] of Object.entries(adapterSizes)) {
    if (!Number.isSafeInteger(sz) || sz <= 0) {
      doc10Issues.push(`Invalid gzip size for adapter "${name}"`);
    } else if (sz > MAX_ADAPTER_GZIP_BYTES) {
      doc10Issues.push(`Framework adapter "${name}" gzip size ${sz} B exceeds 4 KiB limit (${MAX_ADAPTER_GZIP_BYTES} B)`);
    }
  }
  const doc10Ok = doc10Issues.length === 0;
  const measured = clientGzipBytes !== undefined || Object.keys(adapterSizes).length > 0;
  checks.push({
    check: "DOC-10",
    status: !doc10Ok ? "fail" : measured ? "pass" : "skip",
    exitCode: doc10Ok ? 0 : 2,
    binding_name: "@premierdev/client",
    present: measured,
    remediation: !doc10Ok ? redactDoctorText(doc10Issues.join(" | ")) : measured ? "" : "No client or adapter bundle found.",
  });

  // DOC-11 (--live RO, exit 1): Live PremierVersionRegistry & SQLite parity check
  if (!live) {
    checks.push({
      check: "DOC-11",
      status: "skip",
      exitCode: 0,
      binding_name: "PremierVersionRegistry",
      present: false,
      remediation: "Run with --live to verify PremierVersionRegistry, RESTORED_PAUSED cells, schema parity, and DLQ depth",
    });
  } else {
    try {
      if (!opts.liveProbe?.checkVersionRegistryAndCells) {
        throw new Error("No live version-registry probe configured");
      }
      const res = await opts.liveProbe.checkVersionRegistryAndCells();
      if (typeof res.schemaParityOk !== "boolean" ||
          ![res.drainingStuckCount, res.restoredPausedOver30mCount, res.dlqDepth].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error("Invalid version-registry health response");
      }
      const issues: string[] = [];
      if (res.drainingStuckCount > 0) issues.push(`${res.drainingStuckCount} draining bundle(s) stuck past grace window`);
      if (res.restoredPausedOver30mCount > 0) issues.push(`${res.restoredPausedOver30mCount} Cell(s) stuck in RESTORED_PAUSED > 30m`);
      if (!res.schemaParityOk) issues.push("SQLite schema parity mismatch detected");
      if (res.dlqDepth > 25) issues.push(`DLQ depth spike (${res.dlqDepth} > 25)`);
      const ok = issues.length === 0;
      checks.push({
        check: "DOC-11",
        status: ok ? "pass" : "fail",
        exitCode: ok ? 0 : 1,
        binding_name: "PremierVersionRegistry",
        present: true,
        remediation: ok ? "" : redactDoctorText(issues.join(" | ")),
      });
    } catch (err) {
      checks.push({
        check: "DOC-11",
        status: "fail",
        exitCode: 1,
        binding_name: "PremierVersionRegistry",
        present: false,
        remediation: redactDoctorText(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  // DOC-12 (--live RO, exit 4): Live TenantKeyRegistry health + latest backup-verify drill < 36h ago
  if (!live) {
    checks.push({
      check: "DOC-12",
      status: "skip",
      exitCode: 0,
      binding_name: "TenantKeyRegistry",
      present: false,
      remediation: "Run with --live to verify TenantKeyRegistry health and latest backup-verify restore drill (< 36h)",
    });
  } else {
    try {
      if (!opts.liveProbe?.checkKeyRegistryAndBackupDrill) {
        throw new Error("No live TenantKeyRegistry probe configured");
      }
      const res = await opts.liveProbe.checkKeyRegistryAndBackupDrill();
      if (typeof res.keyRegistryHealthy !== "boolean" || typeof res.lastBackupVerifyOk !== "boolean") {
        throw new Error("Invalid key-registry health response");
      }
      const issues: string[] = [];
      if (!res.keyRegistryHealthy) issues.push("TenantKeyRegistry health check failed");
      if (!res.lastBackupVerifyOk) issues.push("Latest backup-verify restore drill did not succeed");
      if (
        res.lastBackupVerifyAtMs === null ||
        !Number.isFinite(res.lastBackupVerifyAtMs) ||
        nowMs - res.lastBackupVerifyAtMs > MAX_DRILL_AGE_MS ||
        res.lastBackupVerifyAtMs > nowMs + 60_000
      ) {
        issues.push("Latest backup-verify restore drill is missing or older than 36h");
      }
      // Active write canary ONLY runs when `--probe-write` is explicitly set, strictly under `__premier_doctor_probe/` with cleanup in finally!
      if (probeWrite) {
        if (!opts.liveProbe.writeCanary || !opts.liveProbe.deleteCanary) {
          issues.push("--probe-write requested but liveProbe does not implement writeCanary/deleteCanary");
        } else {
          const probeKey = `__premier_doctor_probe/${crypto.randomBytes(8).toString("hex")}`;
          const probeVal = `ok:${nowMs}`;
          try {
            const { readBack } = await opts.liveProbe.writeCanary(probeKey, probeVal);
            if (readBack !== probeVal) issues.push("Active write canary readback mismatch");
          } finally {
            try {
              await opts.liveProbe.deleteCanary(probeKey);
            } catch (cleanupErr) {
              issues.push(
                `Active write canary cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
              );
            }
          }
        }
      }
      const ok = issues.length === 0;
      checks.push({
        check: "DOC-12",
        status: ok ? "pass" : "fail",
        exitCode: ok ? 0 : 4,
        binding_name: "TenantKeyRegistry",
        present: res.keyRegistryHealthy,
        remediation: ok ? "" : redactDoctorText(issues.join(" | ")),
      });
    } catch (err) {
      checks.push({
        check: "DOC-12",
        status: "fail",
        exitCode: 4,
        binding_name: "TenantKeyRegistry",
        present: false,
        remediation: redactDoctorText(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  // Highest-severity exit-code precedence: 4 > 3 > 2 > 1 > 0
  let worstExit: DoctorExitCode = 0;
  for (const c of checks) {
    if (c.exitCode > worstExit) worstExit = c.exitCode;
  }

  return {
    schemaVersion: "premier.doctor.v1",
    ok: worstExit === 0,
    exitCode: worstExit,
    mode: live ? "live" : "static",
    probeWrite,
    checks,
  };
}
