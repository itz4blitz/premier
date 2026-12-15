// SPDX-License-Identifier: MIT OR Apache-2.0
// Strictly synchronous Repository layer, tagged-template SQL, declarative migrations & Drizzle interop (ADR-0017).

import type { StandardSchemaV1 } from "./schema.ts";
import { claimRepoRegistrar } from "./repo-bridge.ts";

const registerRepoHandler = claimRepoRegistrar();

// Capture primordial methods at module initialization so prototype tampering cannot subvert SQL or repo registries.
const fnCall = Function.prototype.call;
const wmHas = /* @__PURE__ */ fnCall.bind(WeakMap.prototype.has) as <K extends WeakKey>(m: WeakMap<K, any>, k: K) => boolean;
const wmGet = /* @__PURE__ */ fnCall.bind(WeakMap.prototype.get) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K) => V | undefined;
const wmSet = /* @__PURE__ */ fnCall.bind(WeakMap.prototype.set) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K, v: V) => WeakMap<K, V>;
const hasOwn = /* @__PURE__ */ fnCall.bind(Object.prototype.hasOwnProperty) as (o: object, k: PropertyKey) => boolean;
const freeze = Object.freeze;
const objAssign = Object.assign;
const objCreate = Object.create;
const isArray = Array.isArray;
const strIncludes = /* @__PURE__ */ fnCall.bind(String.prototype.includes) as (s: string, sub: string) => boolean;
const strCharCodeAt = /* @__PURE__ */ fnCall.bind(String.prototype.charCodeAt) as (s: string, i: number) => number;
const strSlice = /* @__PURE__ */ fnCall.bind(String.prototype.slice) as (s: string, a?: number, b?: number) => string;
const strTrim = /* @__PURE__ */ fnCall.bind(String.prototype.trim) as (s: string) => string;
const strIndexOf = /* @__PURE__ */ fnCall.bind(String.prototype.indexOf) as (s: string, sub: string, pos?: number) => number;
const fnToString = /* @__PURE__ */ fnCall.bind(Function.prototype.toString) as (f: Function) => string;
const defineProp = Object.defineProperty;
const objectEntries = Object.entries;
const jsonStringify = JSON.stringify;
const numIsInteger = Number.isInteger;
const mathFloor = Math.floor;
const CoreUint8Array = Uint8Array;
const CoreUint32Array = Uint32Array;
const typedArrayByteLen = /* @__PURE__ */ fnCall.bind(
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!,
) as (v: ArrayBufferView) => number;
const sqlTextEncoder = /* @__PURE__ */ new TextEncoder();
const encodeUtf8 = /* @__PURE__ */ TextEncoder.prototype.encode.bind(sqlTextEncoder);
const HEX_DIGITS = "0123456789abcdef";

/** `[[DefineOwnProperty]]` push immune to `Object.prototype[N]` / `Array.prototype[N]` setters. */
function arrPush<T>(a: T[], v: T): number {
  const len = a.length;
  defineProp(a, len, { value: v, writable: true, enumerable: true, configurable: true });
  return len + 1;
}

function copyArray<T>(src: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < src.length; i++) arrPush(out, src[i]);
  return out;
}

/** Compile-time sync safety: rejects `async` handlers and forgotten `.all()`/`.get()`/`.run()` on Drizzle thenables. */
export type SyncValue<T> = T extends PromiseLike<unknown> ? never : T;

export const REPO_LIMITS = Object.freeze({
  maxColumnsPerTable: 100,
  maxBoundParams: 100,
  maxSqlBytes: 102_400,
  maxPayloadBytes: 8 * 1024 * 1024,
} as const);

const SQL_FRAG_BRAND = /* @__PURE__ */ Symbol("premier.sql.fragment");
const SQL_EMBED_BRAND = /* @__PURE__ */ Symbol("premier.sql.embed");

type SqlPart = string | { readonly paramIdx: number };
interface GenuineSqlData {
  readonly text: string;
  readonly params: readonly unknown[];
  readonly parts: readonly SqlPart[];
}

/** Module-private registries: impossible to forge from user code (unlike Symbol.for). */
const GENUINE_FRAGMENTS = /* @__PURE__ */ new WeakMap<object, GenuineSqlData>();
const GENUINE_EMBEDS = /* @__PURE__ */ new WeakMap<object, GenuineSqlData>();

/** Parameterized SQL fragment built by the `sql\`...\`` tagged template. */
export interface SqlFragment {
  readonly [SQL_FRAG_BRAND]: true;
  readonly text: string;
  readonly params: readonly unknown[];
}

/** Explicitly marked SQL fragment wrapper for intentional composition (`sql.embed(frag)`). */
export interface EmbeddedSqlFragment {
  readonly [SQL_EMBED_BRAND]: true;
  readonly fragment: SqlFragment;
}

export function isSqlFragment(v: unknown): v is SqlFragment {
  return Boolean(v && typeof v === "object" && wmHas(GENUINE_FRAGMENTS, v));
}

/** Internal tamper-proof reader for runtime execution (rejects forged objects and mutated clones). */
export function readGenuineSqlFragment(v: unknown): { readonly text: string; readonly params: readonly unknown[] } | null {
  if (!v || typeof v !== "object") return null;
  const data = wmGet(GENUINE_FRAGMENTS, v);
  return data ? { text: data.text, params: data.params } : null;
}

function readGenuineEmbed(v: unknown): GenuineSqlData | null {
  if (!v || typeof v !== "object") return null;
  return wmGet(GENUINE_EMBEDS, v) ?? null;
}

type SqlLexState = "none" | "single" | "double" | "backtick" | "bracket" | "line_comment" | "block_comment";

/**
 * Scan one SQL template quasi while preserving continuous SQLite quote/comment state across chunks.
 * Rejects raw `?`, `:name`, `@name`, `$name` placeholders outside quotes/comments, and returns the
 * ending lexer state so `${...}` inside open quotes/comments is also caught (`PREMIER_E507`).
 */
function scanSqlQuasi(chunk: string, initialState: SqlLexState): { state: SqlLexState; hasRawPlaceholder: boolean } {
  let state: SqlLexState = initialState;
  let i = 0;
  const n = chunk.length;
  while (i < n) {
    const ch = chunk[i];
    if (state === "line_comment") {
      if (ch === "\n") state = "none";
      i++;
      continue;
    }
    if (state === "block_comment") {
      if (ch === "*" && chunk[i + 1] === "/") {
        state = "none";
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state === "single" || state === "double" || state === "backtick") {
      const q = state === "single" ? "'" : state === "double" ? '"' : "`";
      if (ch === q) {
        if (chunk[i + 1] === q) {
          i += 2;
          continue;
        }
        state = "none";
      }
      i++;
      continue;
    }
    if (state === "bracket") {
      if (ch === "]") state = "none";
      i++;
      continue;
    }
    // state === "none"
    if (ch === "-" && chunk[i + 1] === "-") {
      state = "line_comment";
      i += 2;
      continue;
    }
    if (ch === "/" && chunk[i + 1] === "*") {
      state = "block_comment";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      i++;
      continue;
    }
    if (ch === '"') {
      state = "double";
      i++;
      continue;
    }
    if (ch === "`") {
      state = "backtick";
      i++;
      continue;
    }
    if (ch === "[") {
      state = "bracket";
      i++;
      continue;
    }
    if (ch === "?") return { state, hasRawPlaceholder: true };
    if (ch === ":" || ch === "@" || ch === "$") {
      const nx = chunk[i + 1];
      if (nx) {
        const c = strCharCodeAt(nx, 0);
        if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
          return { state, hasRawPlaceholder: true };
        }
      }
    }
    i++;
  }
  return { state, hasRawPlaceholder: false };
}

/**
 * Tagged-template SQL builder compiling into positional `?1..?N` parameters while enforcing
 * Cloudflare DO SQLite hard limits (`<= 100` bound params, `<= 100 KB` SQL text -> `PREMIER_E515`).
 *
 * Plain `${val}` interpolations ALWAYS bind scalar parameters (rejecting raw `SqlFragment` splicing
 * with `PREMIER_E507` so untrusted variables cannot smuggle SQL text). Use `sql.embed(fragment)` for
 * explicit fragment composition (statically inlined or flagged `PREMIER_E507` by the compiler).
 */
export interface SqlTagFunction {
  (strings: TemplateStringsArray, ...values: unknown[]): SqlFragment;
  embed(fragment: SqlFragment): EmbeddedSqlFragment;
}

function sqlTag(strings: TemplateStringsArray, ...values: unknown[]): SqlFragment {
  if (!isArray(strings) || !hasOwn(strings, "raw")) {
    throw Object.assign(new Error("PREMIER_E507: sql must be invoked as a tagged template literal"), {
      code: "PREMIER_E507",
    });
  }
  let text = "";
  const params: unknown[] = [];
  const parts: SqlPart[] = [];
  let lexState: SqlLexState = "none";
  for (let i = 0; i < strings.length; i++) {
    // Reject invalid template escape sequences (e.g. `\u`) where cooked `strings[i]` is `undefined`!
    if (typeof strings[i] !== "string") {
      throw Object.assign(
        new Error("PREMIER_E507: Invalid escape sequence in sql`...` template literal"),
        { code: "PREMIER_E507" },
      );
    }
    const chunk = strings[i];
    if (strIncludes(chunk, "\0")) {
      throw Object.assign(
        new Error("PREMIER_E507: NUL byte is forbidden inside sql`...` template literal"),
        { code: "PREMIER_E507" },
      );
    }
    const scanned = scanSqlQuasi(chunk, lexState);
    if (scanned.hasRawPlaceholder) {
      throw Object.assign(
        new Error("PREMIER_E507: Do not mix raw SQL placeholders (?, :name, @name, $name) inside sql`...` templates; use ${expr} interpolations"),
        { code: "PREMIER_E507" },
      );
    }
    lexState = scanned.state;
    if (chunk.length > 0) {
      text += chunk;
      arrPush(parts, chunk);
    }
    if (i < values.length) {
      if (lexState !== "none") {
        throw Object.assign(
          new Error("PREMIER_E507: Cannot interpolate ${...} inside an open SQL quote or comment in sql`...`"),
          { code: "PREMIER_E507" },
        );
      }
      const val = values[i];
      const embedded = readGenuineEmbed(val);
      if (embedded) {
        const offset = params.length;
        for (let pi = 0; pi < embedded.parts.length; pi++) {
          const p = embedded.parts[pi];
          if (typeof p === "string") {
            text += p;
            arrPush(parts, p);
          } else {
            const idx = offset + p.paramIdx;
            text += `?${idx}`;
            arrPush(parts, { paramIdx: idx });
          }
        }
        for (let vi = 0; vi < embedded.params.length; vi++) arrPush(params, embedded.params[vi]);
      } else if (isSqlFragment(val)) {
        throw Object.assign(
          new Error(
            "PREMIER_E507: Cannot splice a SqlFragment directly into a value interpolation; wrap intentional composition in sql.embed(fragment)",
          ),
          { code: "PREMIER_E507" },
        );
      } else {
        arrPush(params, val);
        const idx = params.length;
        text += `?${idx}`;
        arrPush(parts, { paramIdx: idx });
      }
    }
  }
  if (lexState !== "none") {
    throw Object.assign(
      new Error("PREMIER_E507: Unterminated SQL string literal, identifier, or comment inside sql`...`"),
      { code: "PREMIER_E507" },
    );
  }
  if (params.length > REPO_LIMITS.maxBoundParams) {
    throw Object.assign(
      new Error(`PREMIER_E515: SQL query binds ${params.length} parameters (Cloudflare DO SQLite limit is ${REPO_LIMITS.maxBoundParams})`),
      { code: "PREMIER_E515" },
    );
  }
  if (typedArrayByteLen(encodeUtf8(text)) > REPO_LIMITS.maxSqlBytes) {
    throw Object.assign(
      new Error(`PREMIER_E515: SQL statement exceeds ${REPO_LIMITS.maxSqlBytes} byte Cloudflare DO SQLite limit`),
      { code: "PREMIER_E515" },
    );
  }
  const frozenParams = freeze(params);
  const frozenParts = freeze(parts);
  const frag = freeze({ [SQL_FRAG_BRAND]: true as const, text, params: frozenParams });
  wmSet(GENUINE_FRAGMENTS, frag, { text, params: frozenParams, parts: frozenParts });
  return frag;
}

function embedSqlFragment(fragment: SqlFragment): EmbeddedSqlFragment {
  const data = fragment && typeof fragment === "object" ? wmGet(GENUINE_FRAGMENTS, fragment) : undefined;
  if (!data) {
    throw Object.assign(new Error("PREMIER_E507: sql.embed() requires a genuine SqlFragment created by sql`...`"), {
      code: "PREMIER_E507",
    });
  }
  const wrapped = freeze({ [SQL_EMBED_BRAND]: true as const, fragment });
  wmSet(GENUINE_EMBEDS, wrapped, data);
  return wrapped;
}

export const sql: SqlTagFunction = /* @__PURE__ */ Object.assign(sqlTag, { embed: embedSqlFragment });

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowid?: number | bigint;
}

/** Read-only SQL client exposed inside `repo.queries` (never exposes raw `SqlStorageCursor`). */
export interface ReadOnlySqlClient {
  all<T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T[];
  one<T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T;
  maybeOne<T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T | null;
}

/** Read-write SQL client exposed inside `repo.mutations` (never exposes `BEGIN`/`COMMIT` or raw cursor). */
export interface SqlClient extends ReadOnlySqlClient {
  run(query: SqlFragment | string, params?: readonly unknown[]): SqlRunResult;
  returningAll<T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T[];
  returningOne<T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T;
}

/** Opt-in Drizzle read-only surface (`Pick<DrizzleSqliteDODatabase, "select" | "selectDistinct" | "query" | "$with" | "with">`). */
export interface PremierDrizzleReadDb {
  select(...args: unknown[]): unknown;
  selectDistinct(...args: unknown[]): unknown;
  readonly query?: Record<string, unknown>;
  $with?(...args: unknown[]): unknown;
  with?(...args: unknown[]): unknown;
}

/** Opt-in Drizzle write surface (`Omit<DrizzleSqliteDODatabase, "transaction" | "$client" | "batch">`). */
export interface PremierDrizzleWriteDb extends PremierDrizzleReadDb {
  insert(...args: unknown[]): unknown;
  update(...args: unknown[]): unknown;
  delete(...args: unknown[]): unknown;
}

/** Minimal Drizzle-compatible Durable SQLite DB shape accepted by Premier's runtime Drizzle adapter. */
export interface DrizzleLikeDb {
  select?: (...args: unknown[]) => unknown;
  selectDistinct?: (...args: unknown[]) => unknown;
  query?: Record<string, unknown>;
  $with?: (...args: unknown[]) => unknown;
  with?: (...args: unknown[]) => unknown;
  insert?: (...args: unknown[]) => unknown;
  update?: (...args: unknown[]) => unknown;
  delete?: (...args: unknown[]) => unknown;
}

export interface ReadRepoContext {
  readonly tenantId: string;
  readonly cellId: string;
  readonly nowMs: number;
  readonly sql: ReadOnlySqlClient;
  readonly db?: PremierDrizzleReadDb;
}

export interface WriteRepoContext {
  readonly tenantId: string;
  readonly cellId: string;
  readonly nowMs: number;
  readonly sql: SqlClient;
  readonly db?: PremierDrizzleWriteDb;
  readonly enqueueOutbox?: (item: {
    idempotencyKey?: string;
    targetKind: string;
    targetRef: string;
    payload: unknown;
    maxAttempts?: number;
  }) => string;
}

/** Explicit column access contract required for dynamic SQL methods (audited at runtime -> `PREMIER_E511`). */
export interface RepoColumnContract {
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];
}

export type RepoQueryHandler<Args extends any[] = any[], R = any> = (
  ctx: ReadRepoContext,
  ...args: Args
) => SyncValue<R>;

export type RepoMutationHandler<Args extends any[] = any[], R = any> = (
  ctx: WriteRepoContext,
  ...args: Args
) => SyncValue<R>;

export interface RepoMethodDescriptor<Ctx, Args extends any[] = any[], R = any> {
  readonly inputSchema?: StandardSchemaV1;
  readonly columns?: RepoColumnContract;
  readonly handler: (ctx: Ctx, ...args: Args) => SyncValue<R>;
}

export type RepoQuerySpec<Args extends any[] = any[], R = any> =
  | RepoQueryHandler<Args, R>
  | RepoMethodDescriptor<ReadRepoContext, Args, R>;

export type RepoMutationSpec<Args extends any[] = any[], R = any> =
  | RepoMutationHandler<Args, R>
  | RepoMethodDescriptor<WriteRepoContext, Args, R>;

export interface RepoMethodMeta {
  readonly repo: string;
  readonly method: string;
  readonly kind: "query" | "mutation";
  readonly signatureHash: string;
  readonly tenantBound: boolean;
  readonly cellGlobalTables: readonly string[];
  readonly inputSchema?: StandardSchemaV1;
  readonly columns?: RepoColumnContract;
}

export interface BoundRepoQuery<Args extends unknown[] = any[], R = any> {
  (ctx: ReadRepoContext, ...args: Args): SyncValue<R>;
  readonly $premierRepoMethod: RepoMethodMeta;
}

export interface BoundRepoMutation<Args extends unknown[] = any[], R = any> {
  (ctx: WriteRepoContext, ...args: Args): SyncValue<R>;
  readonly $premierRepoMethod: RepoMethodMeta;
}

export interface RepoDefinitionInput<
  Q extends Record<string, RepoQuerySpec> = Record<string, RepoQuerySpec>,
  M extends Record<string, RepoMutationSpec> = Record<string, RepoMutationSpec>,
> {
  readonly queries?: Q & Record<string, RepoQuerySpec>;
  readonly mutations?: M & Record<string, RepoMutationSpec>;
  /** Default `true`: requires host `ctx.tenantId` scoping unless a table is in `cellGlobalTables`. */
  readonly tenantBound?: boolean;
  /** Tables explicitly exempt from per-tenant `tenant_id` scoping. */
  readonly cellGlobalTables?: readonly string[];
}

type InferArgs<S> = S extends (ctx: any, ...args: infer A) => any
  ? A
  : S extends { handler: (ctx: any, ...args: infer A) => any }
    ? A
    : unknown[];

type InferRet<S> = S extends (ctx: any, ...args: any[]) => infer R
  ? R
  : S extends { handler: (ctx: any, ...args: any[]) => infer R }
    ? R
    : unknown;

export interface PremierRepository<
  Q extends Record<string, RepoQuerySpec> = Record<string, RepoQuerySpec>,
  M extends Record<string, RepoMutationSpec> = Record<string, RepoMutationSpec>,
> {
  readonly $kind: "premier.repo";
  readonly name: string;
  readonly tenantBound: boolean;
  readonly cellGlobalTables: readonly string[];
  readonly queries: { readonly [K in keyof Q]: BoundRepoQuery<InferArgs<Q[K]>, InferRet<Q[K]>> };
  readonly mutations: { readonly [K in keyof M]: BoundRepoMutation<InferArgs<M[K]>, InferRet<M[K]>> };
}

/** Intentional domain rollback error: aborts `transactionSync` AND journals failure in `_premier_steps` for deterministic `try/catch` replay. */
export class DomainRollbackError extends Error {
  readonly code: string;
  readonly $premierDomainRollback = true as const;
  constructor(message: string, code = "PREMIER_E_DOMAIN_ROLLBACK") {
    super(message);
    this.name = "DomainRollbackError";
    this.code = code;
  }
}

/** Deterministic not-found rollback error (two-tier rollback semantics, ADR-0017 §2.4). */
export class RepoNotFoundError extends DomainRollbackError {
  constructor(message = "Requested row not found") {
    super(message, "PREMIER_E_REPO_NOT_FOUND");
    this.name = "RepoNotFoundError";
  }
}

/** Pure-JS synchronous FIPS 180-4 SHA-256 hex digest (zero deps, browser & workerd safe). */
const SHA256_K = /* @__PURE__ */ new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function u32Hex(n: number): string {
  let out = "";
  for (let shift = 28; shift >= 0; shift -= 4) {
    out += HEX_DIGITS[(n >>> shift) & 0xf];
  }
  return out;
}

export function sha256HexSync(input: string): string {
  const bytes = encodeUtf8(input);
  const len = typedArrayByteLen(bytes);
  const bitLen = len * 8;
  const padLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new CoreUint8Array(padLen);
  for (let i = 0; i < len; i++) buf[i] = bytes[i];
  buf[len] = 0x80;
  const hi = mathFloor(bitLen / 0x100000000) >>> 0;
  const lo = bitLen >>> 0;
  buf[padLen - 8] = (hi >>> 24) & 0xff;
  buf[padLen - 7] = (hi >>> 16) & 0xff;
  buf[padLen - 6] = (hi >>> 8) & 0xff;
  buf[padLen - 5] = hi & 0xff;
  buf[padLen - 4] = (lo >>> 24) & 0xff;
  buf[padLen - 3] = (lo >>> 16) & 0xff;
  buf[padLen - 2] = (lo >>> 8) & 0xff;
  buf[padLen - 1] = lo & 0xff;

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new CoreUint32Array(64);

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      const p = off + i * 4;
      w[i] = ((buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return u32Hex(h0) + u32Hex(h1) + u32Hex(h2) + u32Hex(h3) + u32Hex(h4) + u32Hex(h5) + u32Hex(h6) + u32Hex(h7);
}

function isThenable(v: unknown): boolean {
  return v !== null && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";
}

function wrapRepoMethod<Ctx>(
  repo: string,
  method: string,
  kind: "query" | "mutation",
  spec: ((ctx: Ctx, ...args: any[]) => any) | RepoMethodDescriptor<Ctx, any[], any>,
  tenantBound: boolean,
  cellGlobalTables: readonly string[],
) {
  const fn = typeof spec === "function" ? spec : spec.handler;
  const inputSchema = typeof spec === "function" ? undefined : hasOwn(spec, "inputSchema") ? spec.inputSchema : undefined;
  const columns = typeof spec === "function" ? undefined : hasOwn(spec, "columns") ? spec.columns : undefined;
  const reads = columns && hasOwn(columns, "reads") && isArray(columns.reads) ? copyArray(columns.reads) : undefined;
  const writes = columns && hasOwn(columns, "writes") && isArray(columns.writes) ? copyArray(columns.writes) : undefined;
  const bodyHash = sha256HexSync(fnToString(fn));
  const sigSeed = jsonStringify({
    repo,
    method,
    kind,
    tenantBound,
    cellGlobalTables,
    arity: fn.length,
    bodyHash,
    reads: reads ?? null,
    writes: writes ?? null,
  });
  const signatureHash = `rsig:${strSlice(sha256HexSync(sigSeed), 0, 24)}`;
  const meta: RepoMethodMeta = freeze({
    repo,
    method,
    kind,
    signatureHash,
    tenantBound,
    cellGlobalTables: freeze(copyArray(cellGlobalTables)),
    ...(inputSchema ? { inputSchema } : {}),
    ...(columns
      ? {
          columns: freeze(
            objAssign(objCreate(null), {
              ...(reads ? { reads: freeze(reads) } : {}),
              ...(writes ? { writes: freeze(writes) } : {}),
            }),
          ),
        }
      : {}),
  });
  const bound = function premierRepoMethod(_ctx: Ctx, ..._args: unknown[]): never {
    throw Object.assign(
      new Error(
        `PREMIER_E303: Repository ${kind} "${repo}.${method}" cannot be invoked directly; call it through ctx.query / ctx.mutate`,
      ),
      { code: "PREMIER_E303" },
    );
  };
  registerRepoHandler(bound, { fn: fn as (ctx: unknown, ...args: unknown[]) => unknown, repo, method, kind });
  defineProp(bound, "$premierRepoMethod", { value: meta, enumerable: true });
  return bound;
}

/** Define a strictly synchronous typed Repository (ADR-0017 §2.1). */
export function defineRepository<
  Q extends Record<string, RepoQuerySpec> = {},
  M extends Record<string, RepoMutationSpec> = {},
>(name: string, def: RepoDefinitionInput<Q, M>): PremierRepository<Q, M> {
  const tenantBound = hasOwn(def, "tenantBound") ? def.tenantBound !== false : true;
  const rawGlobals = hasOwn(def, "cellGlobalTables") && isArray(def.cellGlobalTables) ? def.cellGlobalTables : [];
  const cellGlobalTables = freeze(copyArray(rawGlobals));
  const queries: Record<string, unknown> = {};
  const rawQueries = (hasOwn(def, "queries") && def.queries ? def.queries : {}) as Record<string, RepoQuerySpec>;
  const qEntries = objectEntries(rawQueries);
  for (let i = 0; i < qEntries.length; i++) {
    const entry = qEntries[i];
    queries[entry[0]] = wrapRepoMethod(name, entry[0], "query", entry[1], tenantBound, cellGlobalTables);
  }
  const mutations: Record<string, unknown> = {};
  const rawMutations = (hasOwn(def, "mutations") && def.mutations ? def.mutations : {}) as Record<string, RepoMutationSpec>;
  const mEntries = objectEntries(rawMutations);
  for (let i = 0; i < mEntries.length; i++) {
    const entry = mEntries[i];
    mutations[entry[0]] = wrapRepoMethod(name, entry[0], "mutation", entry[1], tenantBound, cellGlobalTables);
  }
  return freeze({
    $kind: "premier.repo" as const,
    name,
    tenantBound,
    cellGlobalTables,
    queries: freeze(queries),
    mutations: freeze(mutations),
  }) as unknown as PremierRepository<Q, M>;
}

export interface AppMigrationInput {
  readonly version: number;
  readonly name: string;
  readonly sql: string | readonly string[];
}

export interface CompiledAppMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface DrizzleMigrationBundle {
  readonly journal: {
    readonly entries: readonly { readonly idx: number; readonly tag: string; readonly when?: number }[];
  };
  readonly migrations: Readonly<Record<string, string>>;
}

function normalizeCrlf(s: string): string {
  let out = "";
  let pos = 0;
  while (true) {
    const idx = strIndexOf(s, "\r\n", pos);
    if (idx < 0) return pos === 0 ? s : out + strSlice(s, pos);
    out += strSlice(s, pos, idx) + "\n";
    pos = idx + 2;
  }
}

function stripTrailingSemicolons(s: string): string {
  let end = s.length;
  while (end > 0) {
    const c = strCharCodeAt(s, end - 1);
    if (c === 59 || c === 32 || c === 9 || c === 10 || c === 13) end--;
    else break;
  }
  return strSlice(s, 0, end);
}

function stripDrizzleBreakpoints(s: string): string {
  let out = "";
  let pos = 0;
  while (pos < s.length) {
    const idx = strIndexOf(s, "-->", pos);
    if (idx < 0) return pos === 0 ? s : out + strSlice(s, pos);
    let j = idx + 3;
    while (j < s.length && (strCharCodeAt(s, j) === 32 || strCharCodeAt(s, j) === 9 || strCharCodeAt(s, j) === 10 || strCharCodeAt(s, j) === 13)) j++;
    const tag = "statement-breakpoint";
    if (strSlice(s, j, j + tag.length) === tag) {
      out += strSlice(s, pos, idx) + "\n";
      pos = j + tag.length;
    } else {
      out += strSlice(s, pos, idx + 3);
      pos = idx + 3;
    }
  }
  return out;
}

function coreErr(code: string, msg: string): Error {
  return objAssign(new Error(`${code}: ${msg}`), { code });
}

/** Validate and checksum declarative SQLite app migrations (strictly ascending 1..N). */
export function defineAppMigrations(list: readonly AppMigrationInput[]): readonly CompiledAppMigration[] {
  const out: CompiledAppMigration[] = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const expectedVersion = i + 1;
    if (!numIsInteger(m.version) || m.version !== expectedVersion) {
      throw coreErr("PREMIER_E512", `App migrations must be contiguous versions starting at 1 (expected ${expectedVersion}, got ${String(m.version)})`);
    }
    let joinedSql = "";
    if (isArray(m.sql)) {
      let first = true;
      for (let j = 0; j < m.sql.length; j++) {
        const part = stripTrailingSemicolons(strTrim(String(m.sql[j])));
        if (part.length > 0) {
          joinedSql += first ? part : `;\n${part}`;
          first = false;
        }
      }
    } else if (typeof m.sql === "string") {
      joinedSql = m.sql;
    }
    if (!m.name || !strTrim(joinedSql)) {
      throw coreErr("PREMIER_E512", `App migration v${m.version} requires a non-empty name and SQL body`);
    }
    const normalizedSql = strTrim(normalizeCrlf(joinedSql));
    arrPush(
      out,
      freeze({
        version: m.version,
        name: m.name,
        sql: normalizedSql,
        checksum: sha256HexSync(`${m.version}:${m.name}:${normalizedSql}`),
      }),
    );
  }
  return freeze(out);
}

/**
 * Convert a Drizzle Kit SQLite migration bundle (`journal` + `migrations` map) into Premier's
 * 0-waste 3-tier `ctx.storage.kv` watermark migration list (ADR-0017 §2.3).
 */
export function fromDrizzleMigrations(bundle: DrizzleMigrationBundle): readonly CompiledAppMigration[] {
  const rawEntries = bundle.journal?.entries;
  const sorted = rawEntries ? copyArray(rawEntries) : [];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    let j = i - 1;
    while (j >= 0 && sorted[j].idx > cur.idx) {
      defineProp(sorted, j + 1, { value: sorted[j], writable: true, enumerable: true, configurable: true });
      j--;
    }
    defineProp(sorted, j + 1, { value: cur, writable: true, enumerable: true, configurable: true });
  }
  const items: AppMigrationInput[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i];
    let numStr = String(entry.idx);
    while (numStr.length < 4) numStr = "0" + numStr;
    const key = `m${numStr}`;
    const rawSql = hasOwn(bundle.migrations, key)
      ? bundle.migrations[key]
      : hasOwn(bundle.migrations, entry.tag)
        ? bundle.migrations[entry.tag]
        : undefined;
    if (typeof rawSql !== "string" || !strTrim(rawSql)) {
      throw coreErr("PREMIER_E512", `Drizzle migration entry "${entry.tag}" (${key}) is missing SQL text`);
    }
    const cleanedSql = stripDrizzleBreakpoints(rawSql);
    arrPush(items, { version: i + 1, name: entry.tag, sql: cleanedSql });
  }
  return defineAppMigrations(items);
}

// Cells in one isolate often use the same app migrations. Keep one bounded
// serialized input and digest. Always reread the caller's migration fields.
let lastChain: [string, string] | undefined;

/** Compute the cumulative chain checksum over migrations `1..count` for Tier-1 cold-boot watermark verification. */
export function computeMigrationChainChecksum(migrations: readonly CompiledAppMigration[]): string {
  let acc = "";
  for (let i = 0; i < migrations.length; i++) {
    const m = migrations[i];
    acc += (i > 0 ? "|" : "") + `${m.version}:${m.checksum}`;
  }
  if (lastChain?.[0] === acc) return lastChain[1];
  const digest = sha256HexSync(acc);
  if (acc.length <= 65_536) lastChain = [acc, digest];
  return digest;
}
