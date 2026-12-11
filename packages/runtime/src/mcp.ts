// SPDX-License-Identifier: MIT OR Apache-2.0
// Zero-boilerplate MCP v2 Streamable HTTP server (2026-07-28 + stateless HMAC Mcp-Session-Id for 2025-11-25),
// RFC 9728 OAuth Protected Resource discovery, step-up scopes, attenuated SealedRef, and Auto Code Mode (ADR-0020 §1).
// Pure Web APIs only so it runs identically in Cloudflare workerd and Node.

import {
  SealedRef,
  type McpServerDefinition,
  type McpToolAnnotations,
  type McpToolDefinition,
} from "@premierdev/core";
import { sealRef, verifySealedRef, type KeyRing } from "./crypto.ts";
import type { CapabilityInterceptor, ReplayRecorder } from "./replay.ts";

export const MCP_PROTOCOL_V2 = "2026-07-28";
export const MCP_PROTOCOL_COMPAT = "2025-11-25";
export const MCP_AUTO_CODEMODE_THRESHOLD = 16;
export const MCP_MAX_SEALED_REF_TTL_MS = 60_000;
export const MCP_DEFAULT_MAX_TOOL_CALLS = 32;
export const MCP_MAX_RETURN_BYTES = 512 * 1024; // 512 KiB
export const MCP_MAX_CONSOLE_BYTES = 64 * 1024; // 64 KiB
export const MCP_MAX_CODE_BYTES = 128 * 1024; // 128 KiB

const TE = /* @__PURE__ */ new TextEncoder();
const TD = /* @__PURE__ */ new TextDecoder("utf-8", { fatal: true });

export interface McpCompiledTool {
  readonly name: string;
  readonly description: string;
  readonly inputJsonSchema: Record<string, unknown>;
  readonly tsSignature: string;
  readonly requiredScopes: readonly string[];
  readonly tags: readonly string[];
  readonly annotations: Required<McpToolAnnotations>;
}

export interface McpCatalogIndex {
  readonly docCount: number;
  readonly avgDocLen: number;
  readonly docLengths: Readonly<Record<string, number>>;
  /** Inverted token index: term -> toolName -> term frequency. */
  readonly postings: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Inverted character-trigram index: trigram -> tool names. */
  readonly trigrams: Readonly<Record<string, readonly string[]>>;
}

export interface McpCompiledCatalog {
  readonly name: string;
  readonly version: string;
  readonly mountPath: string;
  readonly mode: "direct" | "codemode" | "auto";
  readonly effectiveMode: "direct" | "codemode";
  readonly tools: readonly McpCompiledTool[];
  readonly premierDts: string;
  readonly catalogIndex: McpCatalogIndex;
}

export interface McpAuthPrincipal {
  readonly tenantId: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
}

export interface McpAttenuatedCapability {
  readonly server: string;
  readonly allowedTools: readonly string[];
  readonly maxInvocations: number;
  readonly tenantId: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
}

export interface ExecutionHostStub {
  invoke(sealedRef: SealedRef<McpAttenuatedCapability>, toolName: string, args: unknown): Promise<unknown>;
  readonly invocationsUsed: number;
  readonly maxInvocations: number;
}

export interface CodeModeRunResult {
  readonly result: unknown;
  readonly console: string;
  readonly consoleTruncated: boolean;
}

/**
 * Pluggable Dynamic Worker / isolated executor matching Cloudflare's
 * `env.LOADER.load({ globalOutbound: null, env: { HOST: ExecutionHostStub } })` contract (ADR-0020 §1.3).
 */
export interface CodeModeLoader {
  load(spec: {
    /** MUST always be null (air-gapped, zero network egress!). */
    readonly globalOutbound: null;
    readonly code: string;
    readonly timeoutMs: number;
    readonly maxConsoleBytes: number;
    readonly allowedToolNames: readonly string[];
    readonly sealedRef: SealedRef<McpAttenuatedCapability>;
    readonly env: { readonly HOST: ExecutionHostStub };
  }): Promise<CodeModeRunResult>;
}

export interface CreatePremierMcpHandlerOptions {
  /** KeyRing for stateless HMAC `Mcp-Session-Id` and attenuated `SealedRef` minting/verification. */
  readonly keyRing: KeyRing;
  /** Verify Bearer token from `Authorization` header (required whenever `def.config.auth` is set). */
  readonly verifyAuthToken?: (token: string, req: Request) => Promise<McpAuthPrincipal | null> | McpAuthPrincipal | null;
  /** Fallback principal when `def.config.auth` is omitted (development / internal tests). */
  readonly defaultPrincipal?: McpAuthPrincipal;
  /** Isolated air-gapped executor for Code Mode `execute()` (`globalOutbound: null`). */
  readonly codeModeLoader?: CodeModeLoader;
  /** Max tool calls per Code Mode `execute()` invocation (default 32). */
  readonly maxToolCalls?: number;
  /** Max return bytes per tool invocation (default 512 KiB). */
  readonly maxReturnBytes?: number;
  /** Max console output bytes per Code Mode execution (default 64 KiB). */
  readonly maxConsoleBytes?: number;
  /** Optional `CapabilityInterceptor` (ADR-0020 §1.3 / §4.2) to record or replay nested MCP/Code Mode calls. */
  readonly capabilityInterceptor?: CapabilityInterceptor;
  /** Optional `ReplayRecorder` when recording live MCP/Code Mode calls without a full `ReplayInterceptor`. */
  readonly replayRecorder?: ReplayRecorder;
  /** Optional step counter provider for replay records. */
  readonly getReplayStep?: () => number;
  /** Clock override (default `Date.now`). */
  readonly now?: () => number;
  /** Session TTL in ms (default 1 hour). */
  readonly sessionTtlMs?: number;
}

function normalizeMountPath(raw?: string): string {
  const s = (raw ?? "/mcp").trim();
  if (!s || s === "/") return "/mcp";
  const withLead = s.startsWith("/") ? s : `/${s}`;
  return withLead.endsWith("/") ? withLead.slice(0, -1) : withLead;
}

function tokenizeText(text: string): string[] {
  const splitCamel = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const raw = splitCamel.toLowerCase().split(/[^a-z0-9]+/);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].length > 0) out.push(raw[i]);
  }
  return out;
}

function extractTrigrams(text: string): string[] {
  const clean = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (clean.length < 3) return clean.length > 0 ? [clean] : [];
  const seen = new Set<string>();
  for (let i = 0; i <= clean.length - 3; i++) {
    const tri = clean.slice(i, i + 3);
    if (!tri.includes(" ")) seen.add(tri);
  }
  return Array.from(seen);
}

function jsonSchemaToTsType(schema: Record<string, unknown> | undefined, depth = 0): string {
  if (!schema || depth > 6) return "unknown";
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ") || "never";
  }
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((s) => jsonSchemaToTsType(s as Record<string, unknown>, depth + 1)).join(" | ") || "unknown";
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((s) => jsonSchemaToTsType(s as Record<string, unknown>, depth + 1)).join(" | ") || "unknown";
  }
  const t = schema.type;
  if (t === "string") return "string";
  if (t === "number" || t === "integer") return "number";
  if (t === "boolean") return "boolean";
  if (t === "null") return "null";
  if (t === "array") {
    return `Array<${jsonSchemaToTsType(schema.items as Record<string, unknown> | undefined, depth + 1)}>`;
  }
  if (t === "object" || schema.properties) {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
    const keys = Object.keys(props);
    if (keys.length === 0) return "Record<string, unknown>";
    const fields = keys.map((k) => {
      const opt = req.has(k) ? "" : "?";
      const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${safeKey}${opt}: ${jsonSchemaToTsType(props[k], depth + 1)}`;
    });
    return `{ ${fields.join("; ")} }`;
  }
  return "unknown";
}

function inferAnnotations(name: string, explicit?: McpToolAnnotations): Required<McpToolAnnotations> {
  const lower = name.toLowerCase();
  const inferredReadOnly = /^(get|list|find|search|read|describe|inspect|fetch|count)/.test(lower);
  const inferredDestructive = /^(delete|remove|destroy|drop|refund|revoke|cancel|purge)/.test(lower);
  const inferredIdempotent = inferredReadOnly || /^(put|set|upsert)/.test(lower);
  return {
    readOnlyHint: explicit?.readOnlyHint ?? inferredReadOnly,
    idempotentHint: explicit?.idempotentHint ?? inferredIdempotent,
    destructiveHint: explicit?.destructiveHint ?? inferredDestructive,
    longRunningHint: explicit?.longRunningHint ?? false,
  };
}

/**
 * Compile a `premier.mcp(...)` definition into a frozen `McpCompiledCatalog`:
 * AOT `StandardJSONSchemaV1` (`draft-2020-12`), tool annotations, `premier.d.ts`, and static BM25/trigram index.
 */
export function compileMcpCatalog(def: McpServerDefinition): McpCompiledCatalog {
  const cfg = def.config;
  const mountPath = normalizeMountPath(cfg.mountPath);
  const toolNames = Object.keys(cfg.tools);
  const mode = cfg.mode ?? "auto";
  const effectiveMode: "direct" | "codemode" =
    mode === "codemode" || (mode === "auto" && toolNames.length >= MCP_AUTO_CODEMODE_THRESHOLD) ? "codemode" : "direct";

  const tools: McpCompiledTool[] = [];
  const docLengths: Record<string, number> = Object.create(null);
  const postings: Record<string, Record<string, number>> = Object.create(null);
  const trigramSets: Record<string, Set<string>> = Object.create(null);
  let totalDocLen = 0;

  for (let i = 0; i < toolNames.length; i++) {
    const name = toolNames[i];
    if (!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(name)) {
      throw Object.assign(new Error(`PREMIER_E_MCP_TOOL_NAME: Invalid MCP tool name "${name}"`), {
        code: "PREMIER_E_MCP_TOOL_NAME",
      });
    }
    const spec = cfg.tools[name];
    const jsonSchemaGen = spec.inputSchema?.["~standard"]?.jsonSchema?.input;
    const inputJsonSchema: Record<string, unknown> = jsonSchemaGen
      ? jsonSchemaGen({ target: "draft-2020-12" })
      : { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} };
    const description = spec.description ?? `Invoke ${name}`;
    const requiredScopes = Object.freeze([...(spec.requiredScopes ?? [])]);
    const tags = Object.freeze([...(spec.tags ?? [])]);
    const annotations = Object.freeze(inferAnnotations(name, spec.annotations));
    const argTs = jsonSchemaToTsType(inputJsonSchema);
    const tsSignature = spec.tsSignature ?? `${name}(args: ${argTs}): Promise<unknown>`;

    tools.push(
      Object.freeze({
        name,
        description,
        inputJsonSchema,
        tsSignature,
        requiredScopes,
        tags,
        annotations,
      }),
    );

    const corpus = `${name} ${name} ${description} ${tags.join(" ")}`;
    const toks = tokenizeText(corpus);
    docLengths[name] = toks.length;
    totalDocLen += toks.length;
    for (let t = 0; t < toks.length; t++) {
      const term = toks[t];
      let map = postings[term];
      if (!map) {
        map = Object.create(null) as Record<string, number>;
        postings[term] = map;
      }
      map[name] = (map[name] ?? 0) + 1;
    }
    const tris = extractTrigrams(`${name} ${description} ${tags.join(" ")}`);
    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t];
      let set = trigramSets[tri];
      if (!set) {
        set = new Set<string>();
        trigramSets[tri] = set;
      }
      set.add(name);
    }
  }

  const trigrams: Record<string, readonly string[]> = Object.create(null);
  for (const [k, s] of Object.entries(trigramSets)) trigrams[k] = Object.freeze(Array.from(s));

  const dtsLines = [
    `// Generated ambient declarations for MCP server "${cfg.name}" (${cfg.version})`,
    `declare const premier: {`,
    ...tools.map((t) => `  /** ${t.description.replace(/\*\//g, "* /")} */\n  readonly ${t.tsSignature};`),
    `};`,
  ];

  return Object.freeze({
    name: cfg.name,
    version: cfg.version ?? "1.0.0",
    mountPath,
    mode,
    effectiveMode,
    tools: Object.freeze(tools),
    premierDts: dtsLines.join("\n"),
    catalogIndex: Object.freeze({
      docCount: tools.length,
      avgDocLen: tools.length > 0 ? totalDocLen / tools.length : 1,
      docLengths: Object.freeze(docLengths),
      postings: Object.freeze(postings),
      trigrams: Object.freeze(trigrams),
    }),
  });
}

function hasAllScopes(granted: readonly string[], required: readonly string[]): boolean {
  if (required.length === 0) return true;
  const set = new Set(granted);
  for (let i = 0; i < required.length; i++) {
    if (!set.has(required[i])) return false;
  }
  return true;
}

/** Sub-millisecond BM25 + trigram search over a compiled MCP catalog, strictly filtered by `scopes`. */
export function searchMcpCatalog(
  catalog: McpCompiledCatalog,
  query: string,
  opts: { tags?: readonly string[]; limit?: number; scopes?: readonly string[] } = {},
): Array<{ name: string; description: string; tsSignature: string; tags: readonly string[]; annotations: Required<McpToolAnnotations>; score: number }> {
  const rawLimit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? opts.limit : 10;
  const limit = Math.max(1, Math.min(50, Math.floor(rawLimit)));
  const scopes = opts.scopes ?? [];
  const requiredTags = opts.tags && opts.tags.length > 0 ? new Set(opts.tags.map((t) => t.toLowerCase())) : null;
  const idx = catalog.catalogIndex;
  const k1 = 1.5;
  const b = 0.75;

  const queryTerms = tokenizeText(query);
  const queryTris = extractTrigrams(query);
  const scores: Record<string, number> = Object.create(null);

  const authorized = catalog.tools.filter((t) => {
    if (!hasAllScopes(scopes, t.requiredScopes)) return false;
    if (requiredTags) {
      let matched = false;
      for (let i = 0; i < t.tags.length; i++) {
        if (requiredTags.has(t.tags[i].toLowerCase())) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
    return true;
  });

  if (queryTerms.length === 0 && queryTris.length === 0) {
    return authorized.slice(0, limit).map((t) => ({
      name: t.name,
      description: t.description,
      tsSignature: t.tsSignature,
      tags: t.tags,
      annotations: t.annotations,
      score: 1,
    }));
  }

  const authorizedSet = new Set(authorized.map((t) => t.name));

  // BM25 term scoring
  for (let i = 0; i < queryTerms.length; i++) {
    const term = queryTerms[i];
    const posting = idx.postings[term];
    if (!posting) continue;
    const docNames = Object.keys(posting);
    const df = docNames.length;
    const idf = Math.log(1 + (idx.docCount - df + 0.5) / (df + 0.5));
    for (let j = 0; j < docNames.length; j++) {
      const name = docNames[j];
      if (!authorizedSet.has(name)) continue;
      const tf = posting[name];
      const dl = idx.docLengths[name] ?? idx.avgDocLen;
      const bm25 = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / Math.max(1, idx.avgDocLen))));
      scores[name] = (scores[name] ?? 0) + bm25 * 3;
    }
  }

  // Character-trigram fallback for partial/fuzzy matching
  for (let i = 0; i < queryTris.length; i++) {
    const list = idx.trigrams[queryTris[i]];
    if (!list) continue;
    for (let j = 0; j < list.length; j++) {
      const name = list[j];
      if (!authorizedSet.has(name)) continue;
      scores[name] = (scores[name] ?? 0) + 0.35;
    }
  }

  const byName = new Map(authorized.map((t) => [t.name, t]));
  return Object.keys(scores)
    .sort((a, bName) => (scores[bName] - scores[a]) || (a < bName ? -1 : a > bName ? 1 : 0))
    .slice(0, limit)
    .map((name) => {
      const t = byName.get(name)!;
      return {
        name: t.name,
        description: t.description,
        tsSignature: t.tsSignature,
        tags: t.tags,
        annotations: t.annotations,
        score: Number(scores[name].toFixed(4)),
      };
    });
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) throw new Error("invalid base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function constantTimeEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacSign(secret: string | Uint8Array, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const raw = typeof secret === "string" ? (TE.encode(secret) as Uint8Array<ArrayBuffer>) : new Uint8Array(secret);
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

interface StatelessSessionClaims {
  readonly v: 1;
  readonly srv: string;
  readonly tid: string;
  readonly pid: string;
  readonly proto: string;
  readonly exp: number;
}

async function mintStatelessSessionId(claims: StatelessSessionClaims, keyRing: KeyRing): Promise<string> {
  const kid = keyRing.activeKid;
  const secret = Object.hasOwn(keyRing.keys, kid) ? keyRing.keys[kid] : undefined;
  if (!secret) throw new Error(`PREMIER_E_MCP_KEY: missing active kid "${kid}"`);
  const payloadB64 = toBase64Url(TE.encode(JSON.stringify(claims)));
  const kidB64 = toBase64Url(TE.encode(kid));
  const signingInput = TE.encode(`mcp-sess:v1:${kidB64}.${payloadB64}`) as Uint8Array<ArrayBuffer>;
  const sig = toBase64Url(await hmacSign(secret, signingInput));
  return `${kidB64}.${payloadB64}.${sig}`;
}

async function verifyStatelessSessionId(
  token: string,
  keyRing: KeyRing,
  expectedServer: string,
  nowMs: number,
): Promise<StatelessSessionClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const kid = TD.decode(fromBase64Url(parts[0]));
    const secret = Object.hasOwn(keyRing.keys, kid) ? keyRing.keys[kid] : undefined;
    if (!secret) return null;
    const signingInput = TE.encode(`mcp-sess:v1:${parts[0]}.${parts[1]}`) as Uint8Array<ArrayBuffer>;
    const expectedSig = await hmacSign(secret, signingInput);
    const actualSig = fromBase64Url(parts[2]);
    if (!constantTimeEq(expectedSig, actualSig)) return null;
    const claims = JSON.parse(TD.decode(fromBase64Url(parts[1]))) as StatelessSessionClaims;
    if (claims.v !== 1 || claims.srv !== expectedServer || typeof claims.exp !== "number" || nowMs >= claims.exp) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

function sanitizeHeaderQuotedValue(raw: string): string {
  // Strip CR/LF/NUL and escape backslash & double-quote for RFC 6750 / RFC 9110 quoted-string safety.
  return raw.replace(/[\r\n\0]/g, "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatWwwAuthenticateScopes(scopes: readonly string[]): string {
  const clean: string[] = [];
  for (let i = 0; i < scopes.length; i++) {
    const s = scopes[i];
    if (typeof s !== "string" || s.length === 0) continue;
    // RFC 6750 scope-token: %x21 / %x23-5B / %x5D-7E (excludes space, quote, backslash, control chars)
    if (/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(s)) {
      clean.push(s);
    }
  }
  return clean.join(" ");
}

function assertJsonCompatibleValue(value: unknown, depth = 0, seen = new Set<unknown>()): void {
  if (depth > 64) {
    throw Object.assign(new Error("PREMIER_E_MCP_NON_JSON_RETURN: Tool return exceeds max nesting depth (64)"), {
      code: "PREMIER_E_MCP_NON_JSON_RETURN",
    });
  }
  if (value === null || value === undefined) return;
  const t = typeof value;
  if (t === "boolean" || t === "string") return;
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw Object.assign(new Error("PREMIER_E_MCP_NON_JSON_RETURN: Tool return contains non-finite number"), {
        code: "PREMIER_E_MCP_NON_JSON_RETURN",
      });
    }
    return;
  }
  if (t !== "object") {
    throw Object.assign(new Error(`PREMIER_E_MCP_NON_JSON_RETURN: Tool return contains non-JSON type "${t}"`), {
      code: "PREMIER_E_MCP_NON_JSON_RETURN",
    });
  }
  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Map ||
    value instanceof Set ||
    value instanceof RegExp ||
    value instanceof Promise ||
    typeof (value as { then?: unknown }).then === "function" ||
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  ) {
    // Allow Date (standard ISO JSON), reject ArrayBuffer/TypedArray/Map/Set/Promise/custom toJSON smuggling!
    if (!(value instanceof Date)) {
      throw Object.assign(
        new Error(`PREMIER_E_MCP_NON_JSON_RETURN: Tool return contains unsupported non-JSON object (${Object.prototype.toString.call(value)})`),
        { code: "PREMIER_E_MCP_NON_JSON_RETURN" },
      );
    }
    return;
  }
  if (seen.has(value)) {
    throw Object.assign(new Error("PREMIER_E_MCP_NON_JSON_RETURN: Tool return contains circular reference"), {
      code: "PREMIER_E_MCP_NON_JSON_RETURN",
    });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) assertJsonCompatibleValue(value[i], depth + 1, seen);
    } else {
      const keys = Object.keys(value as Record<string, unknown>);
      for (let i = 0; i < keys.length; i++) {
        assertJsonCompatibleValue((value as Record<string, unknown>)[keys[i]], depth + 1, seen);
      }
    }
  } finally {
    seen.delete(value);
  }
}

function makeScopedHostStub(opts: {
  serverName: string;
  requestId: string;
  tools: Readonly<Record<string, McpToolDefinition>>;
  allowedTools: ReadonlySet<string>;
  keyRing: KeyRing;
  tenantId: string;
  principalId: string;
  maxInvocations: number;
  maxReturnBytes: number;
  now: () => number;
  capabilityInterceptor?: CapabilityInterceptor;
  replayRecorder?: ReplayRecorder;
  getReplayStep?: () => number;
}): ExecutionHostStub {
  let invocationsUsed = 0;

  return {
    get invocationsUsed() {
      return invocationsUsed;
    },
    get maxInvocations() {
      return opts.maxInvocations;
    },
    async invoke(sealedRef: SealedRef<McpAttenuatedCapability>, toolName: string, args: unknown): Promise<unknown> {
      // Verify per-request attenuated SealedRef FIRST (before tool lookup!) so unauthorized callers get zero tool oracle.
      const cap = await verifySealedRef<McpAttenuatedCapability>(sealedRef, {
        keyRing: opts.keyRing,
        expectedAad: {
          tenantId: opts.tenantId,
          workflowId: `mcp:${opts.serverName}`,
          executionId: `principal:${opts.principalId}:req:${opts.requestId}`,
          stepSeq: 0,
          purpose: "mcp:tool-invocation",
        },
        nowMs: opts.now(),
      });
      if (cap.server !== opts.serverName || cap.tenantId !== opts.tenantId || cap.principalId !== opts.principalId) {
        throw Object.assign(new Error("PREMIER_E_MCP_CAP_MISMATCH: Attenuated SealedRef does not match host context"), {
          code: "PREMIER_E_MCP_CAP_MISMATCH",
        });
      }
      const capMax = Number.isFinite(cap.maxInvocations) ? Math.max(1, Math.floor(cap.maxInvocations)) : 1;
      const effectiveCap = Math.min(opts.maxInvocations, capMax);
      if (invocationsUsed >= effectiveCap) {
        throw Object.assign(
          new Error(`PREMIER_E_MCP_MAX_TOOL_CALLS: Exceeded maxToolCalls limit (${effectiveCap})`),
          { code: "PREMIER_E_MCP_MAX_TOOL_CALLS" },
        );
      }
      invocationsUsed++;

      // Uniform denial for both unknown and unauthorized tools — prevents tool-name enumeration!
      if (
        typeof toolName !== "string" ||
        !cap.allowedTools.includes(toolName) ||
        !opts.allowedTools.has(toolName) ||
        !Object.hasOwn(opts.tools, toolName)
      ) {
        throw Object.assign(new Error(`PREMIER_E_MCP_FORBIDDEN: Tool "${String(toolName)}" is not permitted`), {
          code: "PREMIER_E_MCP_FORBIDDEN",
        });
      }

      const tool = opts.tools[toolName];
      let validatedArgs = args;
      if (tool.inputSchema) {
        const res = await tool.inputSchema["~standard"].validate(args);
        if (res.issues && res.issues.length > 0) {
          throw Object.assign(
            new Error(`PREMIER_E_VALIDATION: ${res.issues.map((i: { message: string }) => i.message).join("; ")}`),
            { code: "PREMIER_E_VALIDATION", issues: res.issues },
          );
        }
        validatedArgs = (res as { value: unknown }).value;
      }

      const runTool = async (): Promise<unknown> =>
        tool.handler(validatedArgs, {
          tenantId: cap.tenantId,
          principalId: cap.principalId,
          scopes: cap.scopes,
          sealedRef,
        });

      const step = opts.getReplayStep ? opts.getReplayStep() : invocationsUsed;
      let result: unknown;
      if (opts.capabilityInterceptor) {
        result = await opts.capabilityInterceptor.intercept(
          { step, capability: "mcp", target: `${opts.serverName}.${toolName}`, args: validatedArgs },
          runTool,
        );
      } else if (opts.replayRecorder) {
        const seq = opts.replayRecorder.recordCapCall(step, "mcp", `${opts.serverName}.${toolName}`, validatedArgs);
        try {
          result = await runTool();
          opts.replayRecorder.recordCapResult(step, seq, "mcp", `${opts.serverName}.${toolName}`, { ok: true, result });
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          opts.replayRecorder.recordCapResult(step, seq, "mcp", `${opts.serverName}.${toolName}`, {
            ok: false,
            error: { name: e.name, message: e.message, code: (e as { code?: string }).code },
          });
          throw err;
        }
      } else {
        result = await runTool();
      }

      assertJsonCompatibleValue(result);
      const serialized = JSON.stringify(result === undefined ? null : result);
      if (serialized === undefined) {
        throw Object.assign(new Error(`PREMIER_E_MCP_NON_JSON_RETURN: Tool "${toolName}" returned a non-JSON value`), {
          code: "PREMIER_E_MCP_NON_JSON_RETURN",
        });
      }
      if (TE.encode(serialized).byteLength > opts.maxReturnBytes) {
        throw Object.assign(
          new Error(`PREMIER_E_MCP_RETURN_TOO_LARGE: Tool "${toolName}" return exceeds ${opts.maxReturnBytes} byte limit`),
          { code: "PREMIER_E_MCP_RETURN_TOO_LARGE" },
        );
      }
      return serialized === "null" ? null : JSON.parse(serialized);
    },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function jsonRpcError(id: unknown, code: number, message: string, data?: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } }, status, headers);
}

const CODEMODE_TOOL_LIST = [
  {
    name: "search",
    description: "Search available Premier tools by keyword, tag, or intent. Returns TypeScript signatures filtered by your scopes.",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords or natural-language intent" },
        tags: { type: "array", items: { type: "string" } },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, longRunningHint: false },
  },
  {
    name: "execute",
    description: "Execute async JavaScript against the `premier` tool namespace inside an air-gapped isolate (zero network egress, max 32 tool calls).",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        code: { type: "string", description: "Async JS function body using `await premier.<tool>(args)` and `return ...`" },
        timeoutMs: { type: "integer", minimum: 100, maximum: 30_000 },
      },
      required: ["code"],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, longRunningHint: true },
  },
];

/**
 * Create a production stateless-first MCP v2 Streamable HTTP handler (`2026-07-28` + `2025-11-25` HMAC `Mcp-Session-Id`)
 * with RFC 9728 OAuth discovery, step-up scopes, attenuated `SealedRef`, and Auto Code Mode (ADR-0020 §1).
 */
export function createPremierMcpHandler(
  def: McpServerDefinition,
  opts: CreatePremierMcpHandlerOptions,
): {
  readonly catalog: McpCompiledCatalog;
  readonly effectiveMode: "direct" | "codemode";
  fetch(req: Request): Promise<Response>;
} {
  const catalog = compileMcpCatalog(def);
  const cfg = def.config;
  const now = opts.now ?? (() => Date.now());
  const finiteClamp = (v: number | undefined, fallback: number, min: number, max: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : fallback;
  const maxToolCalls = finiteClamp(opts.maxToolCalls, MCP_DEFAULT_MAX_TOOL_CALLS, 1, 256);
  const maxReturnBytes = finiteClamp(opts.maxReturnBytes, MCP_MAX_RETURN_BYTES, 1024, 4 * 1024 * 1024);
  const maxConsoleBytes = finiteClamp(opts.maxConsoleBytes, MCP_MAX_CONSOLE_BYTES, 256, MCP_MAX_CONSOLE_BYTES);
  const sessionTtlMs = finiteClamp(opts.sessionTtlMs, 3_600_000, 60_000, 86_400_000);
  const toolByName = new Map(catalog.tools.map((t) => [t.name, t]));

  const allScopesSupported = (() => {
    const s = new Set<string>(cfg.auth?.scopesSupported ?? []);
    for (let i = 0; i < catalog.tools.length; i++) {
      for (const sc of catalog.tools[i].requiredScopes) s.add(sc);
    }
    return Array.from(s);
  })();

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const pathname = url.pathname.endsWith("/") && url.pathname.length > 1 ? url.pathname.slice(0, -1) : url.pathname;
    const resourceMetadataUrl = sanitizeHeaderQuotedValue(`${url.origin}/.well-known/oauth-protected-resource${catalog.mountPath}`);

    // RFC 9728 OAuth Protected Resource Metadata (root + path-scoped)
    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === `/.well-known/oauth-protected-resource${catalog.mountPath}`)
    ) {
      if (!cfg.auth) {
        return jsonResponse({
          resource: `${url.origin}${catalog.mountPath}`,
          authorization_servers: [],
          scopes_supported: allScopesSupported,
          bearer_methods_supported: ["header"],
        });
      }
      return jsonResponse(
        {
          resource: cfg.auth.audience || `${url.origin}${catalog.mountPath}`,
          authorization_servers: [cfg.auth.issuer],
          scopes_supported: allScopesSupported,
          bearer_methods_supported: ["header"],
        },
        200,
        { "cache-control": "public, max-age=300" },
      );
    }

    if (pathname !== catalog.mountPath) {
      return jsonResponse({ error: "Not Found" }, 404);
    }

    // Authenticate Bearer token when `auth` is configured
    let principal: McpAuthPrincipal;
    if (cfg.auth) {
      const authHeader = req.headers.get("authorization") ?? "";
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match || !opts.verifyAuthToken) {
        return jsonResponse(
          { error: "unauthorized", message: "Missing or invalid Bearer token" },
          401,
          { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"` },
        );
      }
      let verified: McpAuthPrincipal | null = null;
      try {
        verified = await opts.verifyAuthToken(match[1].trim(), req);
      } catch {
        verified = null;
      }
      if (!verified) {
        return jsonResponse(
          { error: "unauthorized", message: "Token verification failed" },
          401,
          { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"` },
        );
      }
      principal = verified;
    } else {
      principal = opts.defaultPrincipal ?? { tenantId: "default", principalId: "anonymous", scopes: [] };
    }

    if (req.method === "DELETE") {
      const sid = req.headers.get("mcp-session-id");
      if (sid) {
        const claims = await verifyStatelessSessionId(sid, opts.keyRing, cfg.name, now());
        if (!claims || claims.tid !== principal.tenantId || claims.pid !== principal.principalId) {
          return jsonResponse({ error: "invalid_session" }, 401);
        }
      }
      return new Response(null, { status: 204 });
    }

    if (req.method !== "POST") {
      return jsonResponse({ error: "Method Not Allowed" }, 405, { allow: "POST, DELETE" });
    }

    let body: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return jsonRpcError(null, -32700, "Parse error", undefined, 400);
    }
    if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return jsonRpcError(body?.id ?? null, -32600, "Invalid Request", undefined, 400);
    }

    const rawProtoHeader = req.headers.get("mcp-protocol-version");
    if (rawProtoHeader !== null && rawProtoHeader !== MCP_PROTOCOL_V2 && rawProtoHeader !== MCP_PROTOCOL_COMPAT) {
      return jsonRpcError(
        body.id,
        -32600,
        `Unsupported MCP-Protocol-Version "${rawProtoHeader}" (supported: ${MCP_PROTOCOL_V2}, ${MCP_PROTOCOL_COMPAT})`,
        { code: "PREMIER_E_MCP_UNSUPPORTED_PROTOCOL" },
        400,
      );
    }
    const reqProto = rawProtoHeader ?? MCP_PROTOCOL_V2;
    const sidHeader = req.headers.get("mcp-session-id");

    // Verify stateless HMAC Mcp-Session-Id whenever presented (or required on non-initialize under 2025-11-25)
    if (body.method !== "initialize") {
      if (sidHeader) {
        const claims = await verifyStatelessSessionId(sidHeader, opts.keyRing, cfg.name, now());
        if (
          !claims ||
          claims.tid !== principal.tenantId ||
          claims.pid !== principal.principalId ||
          (rawProtoHeader !== null && claims.proto !== rawProtoHeader)
        ) {
          return jsonRpcError(body.id, -32001, "Invalid or expired Mcp-Session-Id", { code: "PREMIER_E_MCP_SESSION_INVALID" }, 401);
        }
      } else if (reqProto === MCP_PROTOCOL_COMPAT) {
        return jsonRpcError(body.id, -32001, "Mcp-Session-Id header required for protocol 2025-11-25", { code: "PREMIER_E_MCP_SESSION_REQUIRED" }, 400);
      }
    }

    const baseHeaders: Record<string, string> = {
      "mcp-protocol-version": reqProto === MCP_PROTOCOL_COMPAT ? MCP_PROTOCOL_COMPAT : MCP_PROTOCOL_V2,
    };

    if (body.method === "initialize") {
      const clientProto = typeof body.params?.protocolVersion === "string" ? body.params.protocolVersion : MCP_PROTOCOL_V2;
      const negotiated = clientProto === MCP_PROTOCOL_COMPAT ? MCP_PROTOCOL_COMPAT : MCP_PROTOCOL_V2;
      const sessionId = await mintStatelessSessionId(
        {
          v: 1,
          srv: cfg.name,
          tid: principal.tenantId,
          pid: principal.principalId,
          proto: negotiated,
          exp: now() + sessionTtlMs,
        },
        opts.keyRing,
      );
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: body.id ?? null,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: cfg.name, version: catalog.version },
          },
        },
        200,
        { "mcp-protocol-version": negotiated, "mcp-session-id": sessionId },
      );
    }

    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202, headers: baseHeaders });
    }

    if (body.method === "ping") {
      return jsonResponse({ jsonrpc: "2.0", id: body.id ?? null, result: {} }, 200, baseHeaders);
    }

    if (body.method === "tools/list") {
      if (catalog.effectiveMode === "codemode") {
        return jsonResponse(
          { jsonrpc: "2.0", id: body.id ?? null, result: { tools: CODEMODE_TOOL_LIST } },
          200,
          baseHeaders,
        );
      }
      const visible = catalog.tools
        .filter((t) => hasAllScopes(principal.scopes, t.requiredScopes))
        .map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputJsonSchema,
          annotations: t.annotations,
        }));
      return jsonResponse({ jsonrpc: "2.0", id: body.id ?? null, result: { tools: visible } }, 200, baseHeaders);
    }

    if (body.method === "tools/call") {
      const toolName = body.params?.name;
      const rawArgs = (body.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof toolName !== "string") {
        return jsonRpcError(body.id, -32602, "tools/call requires a string tool name", undefined, 400, baseHeaders);
      }

      if (catalog.effectiveMode === "codemode") {
        if (toolName === "search") {
          const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
          const tags = Array.isArray(rawArgs.tags) ? rawArgs.tags.filter((x): x is string => typeof x === "string") : undefined;
          const limit = typeof rawArgs.limit === "number" ? rawArgs.limit : 10;
          const matches = searchMcpCatalog(catalog, query, { tags, limit, scopes: principal.scopes });
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: body.id ?? null,
              result: {
                content: [{ type: "text", text: JSON.stringify(matches) }],
                structuredContent: { tools: matches },
              },
            },
            200,
            baseHeaders,
          );
        }

        if (toolName === "execute") {
          if (!opts.codeModeLoader) {
            return jsonRpcError(body.id, -32603, "Code Mode executor loader is not configured", { code: "PREMIER_E_MCP_NO_LOADER" }, 500, baseHeaders);
          }
          const code = rawArgs.code;
          if (typeof code !== "string" || code.trim().length === 0 || TE.encode(code).byteLength > MCP_MAX_CODE_BYTES) {
            return jsonRpcError(body.id, -32602, "execute requires non-empty `code` string <= 128 KiB", undefined, 400, baseHeaders);
          }
          const rawTimeout = typeof rawArgs.timeoutMs === "number" && Number.isFinite(rawArgs.timeoutMs) ? rawArgs.timeoutMs : 10_000;
          const timeoutMs = Math.max(100, Math.min(30_000, Math.floor(rawTimeout)));

          const allowedTools = catalog.tools
            .filter((t) => hasAllScopes(principal.scopes, t.requiredScopes))
            .map((t) => t.name);
          const requestId = crypto.randomUUID();

          const sealedRef = await sealRef<McpAttenuatedCapability>(
            {
              server: cfg.name,
              allowedTools,
              maxInvocations: maxToolCalls,
              tenantId: principal.tenantId,
              principalId: principal.principalId,
              scopes: [...principal.scopes],
            },
            {
              keyRing: opts.keyRing,
              aad: {
                tenantId: principal.tenantId,
                workflowId: `mcp:${cfg.name}`,
                executionId: `principal:${principal.principalId}:req:${requestId}`,
                stepSeq: 0,
                purpose: "mcp:tool-invocation",
              },
              expiresAtMs: now() + MCP_MAX_SEALED_REF_TTL_MS,
            },
          );

          const hostStub = makeScopedHostStub({
            serverName: cfg.name,
            requestId,
            tools: cfg.tools,
            allowedTools: new Set(allowedTools),
            keyRing: opts.keyRing,
            tenantId: principal.tenantId,
            principalId: principal.principalId,
            maxInvocations: maxToolCalls,
            maxReturnBytes,
            now,
            capabilityInterceptor: opts.capabilityInterceptor,
            replayRecorder: opts.replayRecorder,
            getReplayStep: opts.getReplayStep,
          });

          try {
            const run = await opts.codeModeLoader.load({
              globalOutbound: null,
              code,
              timeoutMs,
              maxConsoleBytes,
              allowedToolNames: allowedTools,
              sealedRef,
              env: { HOST: hostStub },
            });
            const clampedConsole = truncateUtf8Console(String(run.console ?? ""), maxConsoleBytes);
            const payload = {
              result: run.result,
              console: clampedConsole.text,
              consoleTruncated: Boolean(run.consoleTruncated || clampedConsole.truncated),
              toolCallsUsed: hostStub.invocationsUsed,
            };
            const payloadBytes = TE.encode(JSON.stringify(payload)).byteLength;
            if (payloadBytes > maxReturnBytes) {
              return jsonRpcError(
                body.id,
                -32000,
                `PREMIER_E_MCP_RETURN_TOO_LARGE: Code Mode result exceeds ${maxReturnBytes} byte limit`,
                { code: "PREMIER_E_MCP_RETURN_TOO_LARGE" },
                200,
                baseHeaders,
              );
            }
            return jsonResponse(
              {
                jsonrpc: "2.0",
                id: body.id ?? null,
                result: {
                  content: [{ type: "text", text: JSON.stringify(payload) }],
                  structuredContent: payload,
                },
              },
              200,
              baseHeaders,
            );
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            return jsonResponse(
              {
                jsonrpc: "2.0",
                id: body.id ?? null,
                result: {
                  isError: true,
                  content: [{ type: "text", text: e.message }],
                  structuredContent: { error: e.message, code: (e as { code?: string }).code },
                },
              },
              200,
              baseHeaders,
            );
          }
        }

        return jsonRpcError(
          body.id,
          -32601,
          `Tool "${toolName}" is not directly callable in Code Mode; use "search" and "execute"`,
          { code: "PREMIER_E_MCP_CODEMODE_ONLY" },
          200,
          baseHeaders,
        );
      }

      // Direct mode tool dispatch
      const compiledTool = toolByName.get(toolName);
      if (!compiledTool || !Object.hasOwn(cfg.tools, toolName)) {
        return jsonRpcError(body.id, -32601, `Unknown tool "${toolName}"`, undefined, 200, baseHeaders);
      }
      // Step-up OAuth scope enforcement (`403` with `error="insufficient_scope"`)
      if (!hasAllScopes(principal.scopes, compiledTool.requiredScopes)) {
        const needed = formatWwwAuthenticateScopes(compiledTool.requiredScopes);
        const scopeParam = needed ? `, scope="${sanitizeHeaderQuotedValue(needed)}"` : "";
        return jsonResponse(
          { error: "insufficient_scope", scope: needed, message: `Tool "${toolName}" requires scope(s): ${needed}` },
          403,
          {
            ...baseHeaders,
            "www-authenticate": `Bearer error="insufficient_scope"${scopeParam}, resource_metadata="${resourceMetadataUrl}"`,
          },
        );
      }

      const requestId = crypto.randomUUID();
      const sealedRef = await sealRef<McpAttenuatedCapability>(
        {
          server: cfg.name,
          allowedTools: [toolName],
          maxInvocations: 1,
          tenantId: principal.tenantId,
          principalId: principal.principalId,
          scopes: [...principal.scopes],
        },
        {
          keyRing: opts.keyRing,
          aad: {
            tenantId: principal.tenantId,
            workflowId: `mcp:${cfg.name}`,
            executionId: `principal:${principal.principalId}:req:${requestId}`,
            stepSeq: 0,
            purpose: "mcp:tool-invocation",
          },
          expiresAtMs: now() + MCP_MAX_SEALED_REF_TTL_MS,
        },
      );

      const hostStub = makeScopedHostStub({
        serverName: cfg.name,
        requestId,
        tools: cfg.tools,
        allowedTools: new Set([toolName]),
        keyRing: opts.keyRing,
        tenantId: principal.tenantId,
        principalId: principal.principalId,
        maxInvocations: 1,
        maxReturnBytes,
        now,
        capabilityInterceptor: opts.capabilityInterceptor,
        replayRecorder: opts.replayRecorder,
        getReplayStep: opts.getReplayStep,
      });

      try {
        const value = await hostStub.invoke(sealedRef, toolName, rawArgs);
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: {
              content: [{ type: "text", text: JSON.stringify(value === undefined ? null : value) }],
              structuredContent: value === undefined ? null : value,
            },
          },
          200,
          baseHeaders,
        );
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        const code = (e as { code?: string }).code;
        if (code === "PREMIER_E_VALIDATION") {
          return jsonRpcError(body.id, -32602, e.message, { code, issues: (e as { issues?: unknown }).issues }, 200, baseHeaders);
        }
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: {
              isError: true,
              content: [{ type: "text", text: e.message }],
              structuredContent: { error: e.message, code },
            },
          },
          200,
          baseHeaders,
        );
      }
    }

    return jsonRpcError(body.id, -32601, `Method not found: ${body.method}`, undefined, 200, baseHeaders);
  };

  return {
    catalog,
    effectiveMode: catalog.effectiveMode,
    fetch: fetchHandler,
  };
}

/**
 * Minimal typed shape of Cloudflare's Dynamic Worker Loader binding (`env.LOADER`, ADR-0020 §1.3).
 */
export interface CloudflareWorkerLoaderBinding {
  load(config: {
    readonly compatibilityDate: string;
    readonly mainModule: string;
    readonly modules: Readonly<Record<string, string>>;
    readonly globalOutbound: null;
    readonly env: Readonly<Record<string, unknown>>;
  }):
    | { getEntrypoint(): { fetch(request: Request): Promise<Response> } }
    | Promise<{ getEntrypoint(): { fetch(request: Request): Promise<Response> } }>;
}

/** Host-side UTF-8 byte-boundary truncation for Code Mode console output (never trusts isolate-reported size). */
export function truncateUtf8Console(str: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const cap = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  const bytes = TE.encode(str);
  if (bytes.byteLength <= cap) return { text: str, truncated: false };
  let end = cap;
  // Back off any incomplete multi-byte UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, end)), truncated: true };
}

// Strictly unconditional ECMAScript ReservedWords that can NEVER be identifiers in any JS grammar/scope.
// Contextual keywords (`await`, `yield`, `of`, `async`, `let`, `static`) are intentionally excluded and
// rejected before `/` via `AMBIGUOUS_SLASH_IDENTS` so Script-vs-Module parser divergence is impossible.
const REGEX_PRECEDING_KEYWORDS = /* @__PURE__ */ new Set([
  "return",
  "throw",
  "case",
  "default",
  "extends",
  "in",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "instanceof",
  "debugger",
  "break",
  "continue",
]);

const AMBIGUOUS_SLASH_IDENTS = /* @__PURE__ */ new Set(["of", "await", "yield", "async", "let", "static"]);

const STMT_HEADER_KEYWORDS = /* @__PURE__ */ new Set(["if", "while", "for", "with"]);

function isLineTerminator(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isJsWhitespace(ch: string): boolean {
  // ECMA-262 `\s` matches all WhiteSpace (including Unicode Zs & BOM) and all LineTerminators.
  return /\s/.test(ch);
}

const VALID_JS_PUNCT_RE = /^[!%&*+,\-./:;<=>?^|~#]$/;

const UNICODE_ID_START_RE = /^[\p{ID_Start}$_]$/u;
const UNICODE_ID_CONT_RE = /^[\p{ID_Continue}$\u200C\u200D]$/u;

/**
 * Strict fail-closed ECMA-262 lexer-based pre-validator for untrusted Code Mode JS snippets:
 * - Handles all ECMA-262 line terminators (`\n`, `\r`, `\u2028`, `\u2029`), Unicode `ID_Start`/`ID_Continue`
 *   identifiers & surrogate pairs, `\uXXXX`/`\u{...}` escapes, line/block comments, strings, nested template
 *   literals (with EOF check), and RegExp literals (`/pattern/flags` with `[...]`).
 * - Tracks `if`/`while`/`for`/`with` statement-header parens, member-property access (`.`/`?.`/`#`),
 *   and fails closed on ambiguous `}` / `of` followed directly by `/` so RegExp-vs-division desync cannot occur.
 * - Rejects Annex B HTML comments (`<!--`, `-->`), `import`/`export` (outside property access), `eval`/`require`
 *   unconditionally, and unbalanced `{}`/`()`/`[]` delimiters.
 */
export function validateCodeModeSnippet(code: string): void {
  const n = code.length;
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const tplBraceStack: number[] = [];
  const parenKindStack: Array<"stmt-header" | "expr"> = [];
  // Track previous meaningful token for property-access (`.`/`?.`/`#` vs `...`) and RegExp-vs-division disambiguation.
  let prevTok = "";
  let prevKind: string = "none";
  let prevParenWasStmtHeader = false;
  let sawLineTerminator = false;

  const setPrev = (
    tok: string,
    kind: "ident" | "number" | "string" | "regex" | "punct",
    stmtHeader = false,
  ): void => {
    prevTok = tok;
    prevKind = kind;
    prevParenWasStmtHeader = stmtHeader;
    sawLineTerminator = false;
  };

  const isIdentStartCp = (cp: number): boolean => {
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f || cp === 0x24) return true;
    if (cp < 0x80) return false;
    return UNICODE_ID_START_RE.test(String.fromCodePoint(cp));
  };
  const isIdentPartCp = (cp: number): boolean => {
    if (
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      (cp >= 0x30 && cp <= 0x39) ||
      cp === 0x5f ||
      cp === 0x24
    ) {
      return true;
    }
    if (cp < 0x80) return false;
    return UNICODE_ID_CONT_RE.test(String.fromCodePoint(cp));
  };

  const canStartRegex = (): boolean => {
    if (prevKind === "none") return true;
    if (prevKind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prevTok);
    if (prevKind === "number" || prevKind === "string" || prevKind === "regex") return false;
    if (prevTok === ")") return prevParenWasStmtHeader;
    if (prevTok === "]" || prevTok === "++" || prevTok === "--") return false;
    return true;
  };

  const readIdentWithEscapes = (): { name: string; end: number } => {
    let out = "";
    let j = i;
    while (j < n) {
      const ch = code[j];
      if (ch === "\\" && code[j + 1] === "u") {
        let cp = -1;
        let nextJ = j;
        if (code[j + 2] === "{") {
          const close = code.indexOf("}", j + 3);
          const hex = close > j + 3 ? code.slice(j + 3, close) : "";
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            cp = parseInt(hex, 16);
            nextJ = close + 1;
          }
        } else if (j + 6 <= n) {
          const hex = code.slice(j + 2, j + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            cp = parseInt(hex, 16);
            nextJ = j + 6;
          }
        }
        if (cp < 0 || cp > 0x10ffff || !(j === i ? isIdentStartCp(cp) : isIdentPartCp(cp))) {
          throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Invalid Unicode escape in identifier"), {
            code: "PREMIER_E_CODEMODE_SYNTAX",
          });
        }
        out += String.fromCodePoint(cp);
        j = nextJ;
        continue;
      }
      const cp = code.codePointAt(j)!;
      if (j === i ? isIdentStartCp(cp) : isIdentPartCp(cp)) {
        out += String.fromCodePoint(cp);
        j += cp > 0xffff ? 2 : 1;
      } else {
        break;
      }
    }
    return { name: out, end: j };
  };

  const scanTemplateChunk = (): void => {
    let closed = false;
    while (i < n) {
      if (code[i] === "\\") {
        i += 2;
        continue;
      }
      if (code[i] === "`") {
        i++;
        closed = true;
        setPrev("`", "string");
        break;
      }
      if (code[i] === "$" && code[i + 1] === "{") {
        tplBraceStack.push(braceDepth);
        braceDepth++;
        i += 2;
        closed = true;
        setPrev("${", "punct");
        break;
      }
      i++;
    }
    if (!closed) {
      throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unterminated template literal"), {
        code: "PREMIER_E_CODEMODE_SYNTAX",
      });
    }
  };

  while (i < n) {
    const ch = code[i];
    if (isJsWhitespace(ch)) {
      if (isLineTerminator(ch)) sawLineTerminator = true;
      i++;
      continue;
    }
    // Reject Annex B HTML comments (`<!--` and `-->`) unconditionally to prevent sloppy/module parser divergence!
    if (
      (ch === "<" && code[i + 1] === "!" && code[i + 2] === "-" && code[i + 3] === "-") ||
      (ch === "-" && code[i + 1] === "-" && code[i + 2] === ">")
    ) {
      throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: HTML comments are forbidden inside Code Mode snippets"), {
        code: "PREMIER_E_CODEMODE_SYNTAX",
      });
    }
    // Line comment (terminated by ANY ECMA-262 LineTerminator: \n, \r, \u2028, \u2029)
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && !isLineTerminator(code[i])) i++;
      if (i < n && isLineTerminator(code[i])) sawLineTerminator = true;
      continue;
    }
    // Block comment (any embedded LineTerminator counts as a LineTerminator for ASI!)
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (code[i] === "*" && code[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        if (isLineTerminator(code[i])) sawLineTerminator = true;
        i++;
      }
      if (!closed) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unterminated block comment"), {
          code: "PREMIER_E_CODEMODE_SYNTAX",
        });
      }
      continue;
    }
    // Fail closed on ALL ambiguous `/` positions where ECMA-262 ASI or contextual grammar could cause
    // RegExp-vs-division parser divergence:
    //  1. `/` after `}` (block vs object/function expression)
    //  2. `/` after contextual keywords (`of`, `await`, `yield`, `async`, `let`, `static`)
    //  3. `/` after statement-header `)` (`if (...) /re/`, `while (...) /re/`, `for (...) /re/`, `with (...) /re/`)
    //  4. `/` after a LineTerminator following any expression-ending token (blocks ALL ASI-before-RegExp attacks
    //     such as `let x\n/'/`, `var x\n/'/`, `break L\n/'/`, `continue L\n/'/`, `a++\n/'/`!)
    if (ch === "/") {
      const canRegex = canStartRegex();
      if (
        prevTok === "}" ||
        prevTok === "++" ||
        prevTok === "--" ||
        (prevKind === "ident" && AMBIGUOUS_SLASH_IDENTS.has(prevTok)) ||
        (prevTok === ")" && prevParenWasStmtHeader) ||
        (sawLineTerminator && !canRegex)
      ) {
        throw Object.assign(
          new Error(
            "PREMIER_E_CODEMODE_SYNTAX: Ambiguous '/' after '}', '++'/'--', statement header, contextual keyword, or line terminator is forbidden (use ';', '{ ... }', or parentheses)",
          ),
          { code: "PREMIER_E_CODEMODE_SYNTAX" },
        );
      }
    }
    // RegExp literal vs division `/`
    if (ch === "/" && canStartRegex()) {
      i++;
      let inCharClass = false;
      let closed = false;
      while (i < n) {
        const rc = code[i];
        if (isLineTerminator(rc)) break;
        if (rc === "\\") {
          if (i + 1 >= n || isLineTerminator(code[i + 1])) break;
          i += 2;
          continue;
        }
        if (rc === "[") {
          inCharClass = true;
          i++;
          continue;
        }
        if (rc === "]") {
          inCharClass = false;
          i++;
          continue;
        }
        if (rc === "/" && !inCharClass) {
          i++;
          while (i < n && /[a-zA-Z]/.test(code[i])) i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unterminated RegExp literal"), {
          code: "PREMIER_E_CODEMODE_SYNTAX",
        });
      }
      setPrev("/re/", "regex");
      continue;
    }
    // Strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      let closed = false;
      while (i < n) {
        if (code[i] === "\\") {
          // Escaped line continuation (`\r\n` counts as 2 chars after `\`)
          if (code[i + 1] === "\r" && code[i + 2] === "\n") i += 3;
          else i += 2;
          continue;
        }
        if (code[i] === q) {
          i++;
          closed = true;
          break;
        }
        if (isLineTerminator(code[i])) break;
        i++;
      }
      if (!closed) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unterminated string literal"), {
          code: "PREMIER_E_CODEMODE_SYNTAX",
        });
      }
      setPrev(q, "string");
      continue;
    }
    // Template literal
    if (ch === "`") {
      i++;
      scanTemplateChunk();
      continue;
    }
    // Numbers (consume at most one `.` so `1..prop` keeps the second `.` as member access!)
    if (/[0-9]/.test(ch)) {
      if (ch === "0" && (code[i + 1] === "x" || code[i + 1] === "X" || code[i + 1] === "b" || code[i + 1] === "B" || code[i + 1] === "o" || code[i + 1] === "O")) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(code[i])) i++;
        if (code[i] === "n") i++;
      } else {
        while (i < n && /[0-9_]/.test(code[i])) i++;
        if (code[i] === "." && code[i + 1] !== ".") {
          i++;
          while (i < n && /[0-9_]/.test(code[i])) i++;
        }
        if (code[i] === "e" || code[i] === "E") {
          i++;
          if (code[i] === "+" || code[i] === "-") i++;
          while (i < n && /[0-9_]/.test(code[i])) i++;
        }
        if (code[i] === "n") i++;
      }
      setPrev("0", "number");
      continue;
    }
    // Spread `...` MUST NOT set `prevTok = "."` (otherwise `[...eval()]` / `...import()` would look like member access!)
    if (ch === "." && code[i + 1] === "." && code[i + 2] === ".") {
      setPrev("...", "punct");
      i += 3;
      continue;
    }
    // Optional chaining `?.` (unless followed by digit, where `?` is ternary and `.5` is a number!)
    if (ch === "?" && code[i + 1] === "." && !/[0-9]/.test(code[i + 2] ?? "")) {
      setPrev("?.", "punct");
      i += 2;
      continue;
    }
    // `++` / `--`
    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      setPrev(ch + ch, "punct");
      i += 2;
      continue;
    }
    // Braces / parens / brackets
    if (ch === "{") {
      braceDepth++;
      setPrev("{", "punct");
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth--;
      if (braceDepth < 0) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unbalanced closing brace '}' in Code Mode snippet"), {
          code: "PREMIER_E_CODEMODE_SYNTAX",
        });
      }
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth) {
        tplBraceStack.pop();
        i++;
        scanTemplateChunk();
        continue;
      }
      setPrev("}", "punct");
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      const isStmtHeader = prevKind === "ident" && STMT_HEADER_KEYWORDS.has(prevTok);
      parenKindStack.push(isStmtHeader ? "stmt-header" : "expr");
      setPrev("(", "punct");
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth--;
      if (parenDepth < 0) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unbalanced closing parenthesis ')'"), {
          code: "PREMIER_E_CODEMODE_SYNTAX",
        });
      }
      setPrev(")", "punct", parenKindStack.pop() === "stmt-header");
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      setPrev("[", "punct");
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth--;
      if (bracketDepth < 0) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unbalanced closing bracket ']'"), {
          code: "PREMIER_E_CODEMODE_SYNTAX",
        });
      }
      setPrev("]", "punct");
      i++;
      continue;
    }
    // Identifiers (full Unicode ID_Start / ID_Continue + \uXXXX / \u{...} escapes)
    const cp = code.codePointAt(i)!;
    if (isIdentStartCp(cp) || (ch === "\\" && code[i + 1] === "u")) {
      const isMemberProp = prevTok === "." || prevTok === "?." || prevTok === "#";
      const { name, end } = readIdentWithEscapes();
      // `eval` and `require` are forbidden UNCONDITIONALLY (including member access, ternary, indirect, optional call).
      if (name === "eval" || name === "require") {
        throw Object.assign(
          new Error(`PREMIER_E_CODEMODE_IMPORT_FORBIDDEN: "${name}" is forbidden inside Code Mode snippets`),
          { code: "PREMIER_E_CODEMODE_IMPORT_FORBIDDEN" },
        );
      }
      // `import` and `export` are forbidden everywhere outside property access (`.import` / `?.import`).
      if (!isMemberProp && (name === "import" || name === "export")) {
        throw Object.assign(
          new Error(`PREMIER_E_CODEMODE_IMPORT_FORBIDDEN: "${name}" is forbidden inside Code Mode snippets`),
          { code: "PREMIER_E_CODEMODE_IMPORT_FORBIDDEN" },
        );
      }
      // Property names after `.`/`?.`/`#` MUST NOT act as regex-preceding or statement-header keywords (e.g. `o.return / 1`, `o.if(1) / 1`).
      // Preserve `for` across `for await (...)` so the `(` still tags as `"stmt-header"`.
      const isForAwait = !isMemberProp && name === "await" && prevKind === "ident" && prevTok === "for";
      setPrev(isMemberProp ? "<prop>" : isForAwait ? "for" : name, "ident");
      i = end;
      continue;
    }
    // Reject unexpected characters outside whitespace/identifiers/literals/comments/JS punctuators (fail closed).
    if (!VALID_JS_PUNCT_RE.test(ch)) {
      throw Object.assign(new Error(`PREMIER_E_CODEMODE_SYNTAX: Unexpected character "${ch}" in Code Mode snippet`), {
        code: "PREMIER_E_CODEMODE_SYNTAX",
      });
    }
    setPrev(ch, "punct");
    i++;
  }
  if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0 || tplBraceStack.length !== 0) {
    throw Object.assign(new Error("PREMIER_E_CODEMODE_SYNTAX: Unbalanced delimiters in Code Mode snippet"), {
      code: "PREMIER_E_CODEMODE_SYNTAX",
    });
  }
}

const MAX_CF_CODEMODE_RESPONSE_BYTES = 4 * 1024 * 1024 + MCP_MAX_CONSOLE_BYTES + 64 * 1024;

async function readResponseTextCapped(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const cl = res.headers.get("content-length");
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {}
    throw Object.assign(
      new Error(`PREMIER_E_MCP_RESULT_TOO_LARGE: Code Mode worker response exceeds ${maxBytes} bytes`),
      { code: "PREMIER_E_MCP_RESULT_TOO_LARGE" },
    );
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw Object.assign(
        new Error(`PREMIER_E_MCP_RESULT_TOO_LARGE: Code Mode worker response exceeds ${maxBytes} bytes`),
        { code: "PREMIER_E_MCP_RESULT_TOO_LARGE" },
      );
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  }
  const reader = res.body.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw Object.assign(new Error("PREMIER_E_CODEMODE_TIMEOUT: Response stream aborted on timeout"), {
        code: "PREMIER_E_CODEMODE_TIMEOUT",
      });
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_TIMEOUT: Response stream aborted on timeout"), {
          code: "PREMIER_E_CODEMODE_TIMEOUT",
        });
      }
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          throw Object.assign(
            new Error(`PREMIER_E_MCP_RESULT_TOO_LARGE: Code Mode worker response exceeds ${maxBytes} bytes`),
            { code: "PREMIER_E_MCP_RESULT_TOO_LARGE" },
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Build a Cloudflare Dynamic Worker (`env.LOADER`) Code Mode executor with strict air-gap (`globalOutbound: null`),
 * pre-evaluated random-named intrinsics module (guarantees snapshotting BEFORE `snippet.mjs` evaluates by ECMA-262
 * DFS post-order), separate `snippet.mjs` module (zero lexical access to `env`, `HOST`, `sealedRef`, or `logs`),
 * host-side `SealedRef` closure with timeout cancellation, and host-enforced streaming response & UTF-8 console bounds (ADR-0020 §1.3).
 */
export function createCloudflareCodeModeLoader(
  loader: CloudflareWorkerLoaderBinding,
  opts: { compatibilityDate?: string } = {},
): CodeModeLoader {
  const compatibilityDate = opts.compatibilityDate ?? "2026-07-01";
  return {
    async load(spec): Promise<CodeModeRunResult> {
      if (spec.globalOutbound !== null) {
        throw Object.assign(new Error("PREMIER_E_CODEMODE_OUTBOUND: globalOutbound MUST be null"), {
          code: "PREMIER_E_CODEMODE_OUTBOUND",
        });
      }
      validateCodeModeSnippet(spec.code);

      const allowedListJson = JSON.stringify(spec.allowedToolNames);
      const maxConsoleBytes = Number.isFinite(spec.maxConsoleBytes)
        ? Math.max(256, Math.min(MCP_MAX_CONSOLE_BYTES, Math.floor(spec.maxConsoleBytes)))
        : MCP_MAX_CONSOLE_BYTES;
      const timeoutMs = Number.isFinite(spec.timeoutMs)
        ? Math.max(100, Math.min(30_000, Math.floor(spec.timeoutMs)))
        : 10_000;

      // Random-named intrinsics module imported FIRST by `user.mjs` so ECMA-262 DFS post-order evaluation ALWAYS
      // snapshots every intrinsic BEFORE `snippet.mjs` evaluates a single byte!
      const nonceBytes = new Uint8Array(16);
      crypto.getRandomValues(nonceBytes);
      let nonceHex = "";
      for (let i = 0; i < nonceBytes.length; i++) nonceHex += nonceBytes[i].toString(16).padStart(2, "0");
      const intrinsicsModName = `__p_${nonceHex}.mjs`;

      const intrinsicsSource = `"use strict";
const _c=Function.prototype.call,_oc=Object.create,_of=Object.freeze,_odp=Object.defineProperty,_tp=Object.getPrototypeOf(Uint8Array.prototype);
const I=_oc(null);
I.TE=new TextEncoder();I.TD=new TextDecoder("utf-8",{fatal:false});I.Uint8Array=Uint8Array;
I.encode=_c.bind(TextEncoder.prototype.encode);I.decode=_c.bind(TextDecoder.prototype.decode);
I.byteLength=_c.bind(Object.getOwnPropertyDescriptor(_tp,"byteLength").get);
I.taBuffer=_c.bind(Object.getOwnPropertyDescriptor(_tp,"buffer").get);
I.taByteOffset=_c.bind(Object.getOwnPropertyDescriptor(_tp,"byteOffset").get);
I.mathMax=Math.max;I.jsonStringify=JSON.stringify;I.Response=Response;
I.ObjectCreate=_oc;I.ObjectFreeze=_of;I.ObjectDefineProperty=_odp;
I.WeakSet=WeakSet;I.wsHas=_c.bind(WeakSet.prototype.has);I.wsAdd=_c.bind(WeakSet.prototype.add);I.String=String;
export default _of(I);`;
      // Untrusted code lives in its own ES module (`snippet.mjs`) with ZERO access to `env`, `HOST`, `sealedRef`, or `logs`.
      const snippetSource = `"use strict";\nexport default async function __premierSnippet(premier, console) {\n${spec.code}\n}\n`;
      const mainSource = `
"use strict";
import I from "./${intrinsicsModName}";
import runSnippet from "./snippet.mjs";
const ALLOWED = I.ObjectFreeze(${allowedListJson});
const MAX_CONSOLE_BYTES = ${maxConsoleBytes};
function formatArg(v) {
  if (typeof v === "string") return v;
  const seen = new I.WeakSet();
  try {
    const s = I.jsonStringify(v, (_k, val) => {
      if (typeof val === "bigint") return I.String(val) + "n";
      if (typeof val === "object" && val !== null) {
        if (I.wsHas(seen, val)) return "[Circular]";
        I.wsAdd(seen, val);
      }
      return val;
    });
    return typeof s === "string" ? s : I.String(v);
  } catch {
    try { return I.String(v); } catch { return "[Unprintable]"; }
  }
}
function truncateUtf8(str, maxBytes) {
  const bytes = I.encode(I.TE, str);
  if (I.byteLength(bytes) <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return I.decode(I.TD, new I.Uint8Array(I.taBuffer(bytes), I.taByteOffset(bytes), end));
}
function safeReadStr(obj, prop) {
  try {
    if (obj && (typeof obj === "object" || typeof obj === "function")) {
      const v = obj[prop];
      return typeof v === "string" ? v : undefined;
    }
  } catch {}
  return undefined;
}
function safeErrMsg(err) {
  if (typeof err === "string") return err;
  const m = safeReadStr(err, "message");
  if (m !== undefined) return m;
  try { return I.String(err); } catch { return "Code Mode execution error"; }
}
export default {
  async fetch(_request, env) {
    let logText = "";
    let logBytes = 0;
    let consoleTruncated = false;
    const pushLog = (level, args) => {
      if (consoleTruncated) return;
      let line = "[" + level + "] ";
      for (let i = 0; i < args.length; i++) {
        if (i > 0) line += " ";
        line += formatArg(args[i]);
      }
      line += "\\n";
      const byteLen = I.byteLength(I.encode(I.TE, line));
      if (logBytes + byteLen > MAX_CONSOLE_BYTES) {
        const rem = I.mathMax(0, MAX_CONSOLE_BYTES - logBytes);
        if (rem > 0) {
          const sliced = truncateUtf8(line, rem);
          if (sliced.length > 0) {
            logText += sliced;
            logBytes += I.byteLength(I.encode(I.TE, sliced));
          }
        }
        consoleTruncated = true;
        return;
      }
      logBytes += byteLen;
      logText += line;
    };
    const consoleObj = I.ObjectCreate(null);
    consoleObj.log = (...a) => pushLog("log", a);
    consoleObj.info = (...a) => pushLog("info", a);
    consoleObj.warn = (...a) => pushLog("warn", a);
    consoleObj.error = (...a) => pushLog("error", a);
    consoleObj.debug = (...a) => pushLog("debug", a);
    const sandboxConsole = I.ObjectFreeze(consoleObj);
    const premierObj = I.ObjectCreate(null);
    for (let i = 0; i < ALLOWED.length; i++) {
      const name = ALLOWED[i];
      premierObj[name] = (args) => env.HOST.invoke(name, args);
    }
    const premier = I.ObjectFreeze(premierObj);
    const makeJsonRes = (obj) => {
      const hdrs = I.ObjectCreate(null);
      hdrs["content-type"] = "application/json";
      const init = I.ObjectCreate(null);
      init.status = 200;
      init.statusText = "OK";
      init.headers = hdrs;
      const res = new I.Response(I.jsonStringify(obj), init);
      const td = I.ObjectCreate(null);
      td.value = undefined;
      td.writable = false;
      td.enumerable = false;
      td.configurable = false;
      I.ObjectDefineProperty(res, "then", td);
      return res;
    };
    try {
      const result = await runSnippet(premier, sandboxConsole);
      const out = I.ObjectCreate(null);
      out.ok = true;
      out.result = result;
      out.console = logText;
      out.consoleTruncated = consoleTruncated;
      return makeJsonRes(out);
    } catch (err) {
      const out = I.ObjectCreate(null);
      out.ok = false;
      out.error = safeErrMsg(err);
      out.code = safeReadStr(err, "code");
      out.console = logText;
      out.consoleTruncated = consoleTruncated;
      return makeJsonRes(out);
    }
  }
};
`;
      // Host-side bridge holds `spec.sealedRef` privately (NEVER sent to isolate!) and aborts any late calls after timeout.
      let timedOut = false;
      const hostBridge = {
        invoke(toolName: string, args: unknown): Promise<unknown> {
          if (timedOut) {
            return Promise.reject(
              Object.assign(new Error("PREMIER_E_CODEMODE_TIMEOUT: Execution was cancelled after timeout"), {
                code: "PREMIER_E_CODEMODE_TIMEOUT",
              }),
            );
          }
          return spec.env.HOST.invoke(spec.sealedRef, toolName, args);
        },
      };
      const worker = await loader.load({
        compatibilityDate,
        mainModule: "user.mjs",
        modules: {
          "user.mjs": mainSource,
          [intrinsicsModName]: intrinsicsSource,
          "snippet.mjs": snippetSource,
        },
        globalOutbound: null,
        env: { HOST: hostBridge },
      });
      const ep = worker.getEntrypoint();
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const maxRespBytes = Math.min(MAX_CF_CODEMODE_RESPONSE_BYTES, 4 * 1024 * 1024 + maxConsoleBytes + 64 * 1024);
      try {
        const rawText = await Promise.race([
          (async () => {
            const res = await ep.fetch(
              new Request("https://codemode.internal/run", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: "{}",
                signal: ac.signal,
              }),
            );
            return readResponseTextCapped(res, maxRespBytes, ac.signal);
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              ac.abort();
              reject(
                Object.assign(new Error(`PREMIER_E_CODEMODE_TIMEOUT: Execution exceeded ${timeoutMs}ms`), {
                  code: "PREMIER_E_CODEMODE_TIMEOUT",
                }),
              );
            }, timeoutMs);
          }),
        ]);
        const data = JSON.parse(rawText) as {
          ok: boolean;
          result?: unknown;
          error?: string;
          code?: string;
          console?: string;
          consoleTruncated?: boolean;
        };
        if (!data.ok) {
          throw Object.assign(new Error(data.error ?? "PREMIER_E_CODEMODE_ERROR: Code Mode failed"), {
            code: data.code ?? "PREMIER_E_CODEMODE_ERROR",
          });
        }
        // Host-side re-enforcement of UTF-8 `maxConsoleBytes` (never trust isolate-reported length/flag!)
        const clamped = truncateUtf8Console(String(data.console ?? ""), maxConsoleBytes);
        return {
          result: data.result,
          console: clamped.text,
          consoleTruncated: Boolean(data.consoleTruncated || clamped.truncated),
        };
      } finally {
        timedOut = true;
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
