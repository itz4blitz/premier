// SPDX-License-Identifier: MIT OR Apache-2.0
// Runtime Repository executor, token-stream SQLite sandbox (E303/E505/E506/E511/E515),
// host-registered signature verification (PREMIER_E517), guarded Drizzle storage proxy,
// and Two-Tier Rollback classifier (ADR-0017 §2.1-§2.4).

import {
  DomainRollbackError,
  readGenuineSqlFragment,
  REPO_LIMITS,
  RepoNotFoundError,
  type BoundRepoMutation,
  type BoundRepoQuery,
  type DrizzleLikeDb,
  type PremierDrizzleReadDb,
  type PremierDrizzleWriteDb,
  type PremierRepository,
  type ReadOnlySqlClient,
  type ReadRepoContext,
  type RepoColumnContract,
  type RepoMethodMeta,
  type SqlClient,
  type SqlFragment,
  type SqlRunResult,
  type WriteRepoContext,
} from "@premierdev/core";
import { claimRepoExecutor } from "@premierdev/core/internal/repo-bridge";
import type { DoStorageAdapter } from "./schema.ts";

/** Module-private capability claimed once at `@premierdev/runtime` load time; never re-exported. */
const invokeRepoHandler = claimRepoExecutor();

// Capture primordial helpers at module load so prototype/static tampering cannot subvert repo isolation.
const rtFnCall = Function.prototype.call;
const rtBind = <T>(f: Function): T => rtFnCall.bind(f) as T;
const rtBindGet = <T, R>(proto: object, prop: string): ((o: T) => R) =>
  rtBind(Object.getOwnPropertyDescriptor(proto, prop)!.get!);
const rtHasOwn = /* @__PURE__ */ rtBind<(o: object, k: PropertyKey) => boolean>(Object.prototype.hasOwnProperty);
const rtFreeze = Object.freeze;
const rtIsArray = Array.isArray;
const rtAssign = Object.assign;
const rtCreate = Object.create;
const rtDefineProp = Object.defineProperty;
const rtEntries = Object.entries;
const rtMapGet = /* @__PURE__ */ rtBind<<K, V>(m: Map<K, V>, k: K) => V | undefined>(Map.prototype.get);
const rtMapSet = /* @__PURE__ */ rtBind<<K, V>(m: Map<K, V>, k: K, v: V) => Map<K, V>>(Map.prototype.set);
const rtMapForEach = /* @__PURE__ */ rtBind<<K, V>(m: ReadonlyMap<K, V>, cb: (v: V, k: K) => void) => void>(Map.prototype.forEach);
const rtSetHas = /* @__PURE__ */ rtBind<<T>(s: ReadonlySet<T>, v: T) => boolean>(Set.prototype.has);
const rtSetAdd = /* @__PURE__ */ rtBind<<T>(s: Set<T>, v: T) => Set<T>>(Set.prototype.add);
const rtSetForEach = /* @__PURE__ */ rtBind<<T>(s: ReadonlySet<T>, cb: (v: T) => void) => void>(Set.prototype.forEach);
const rtSetSize = /* @__PURE__ */ rtBindGet<ReadonlySet<unknown>, number>(Set.prototype, "size");
const rtStrStartsWith = /* @__PURE__ */ rtBind<(s: string, p: string) => boolean>(String.prototype.startsWith);
const rtStrToLower = /* @__PURE__ */ rtBind<(s: string) => string>(String.prototype.toLowerCase);
const rtStrSlice = /* @__PURE__ */ rtBind<(s: string, a?: number, b?: number) => string>(String.prototype.slice);
const rtStrIncludes = /* @__PURE__ */ rtBind<(s: string, sub: string) => boolean>(String.prototype.includes);
const rtStrIndexOf = /* @__PURE__ */ rtBind<(s: string, sub: string) => number>(String.prototype.indexOf);
const rtCharCodeAt = /* @__PURE__ */ rtBind<(s: string, i: number) => number>(String.prototype.charCodeAt);
/** `[[DefineOwnProperty]]` push immune to `Object.prototype[N]` / `Array.prototype[N]` setters. */
function rtArrPush<T>(a: T[], v: T): number {
  const len = a.length;
  rtDefineProp(a, len, { value: v, writable: true, enumerable: true, configurable: true });
  return len + 1;
}
const rtReflectGet = Reflect.get;
const rtReflectApply = Reflect.apply;
const RtSet = Set;
const RtMap = Map;
const rtMapSize = /* @__PURE__ */ rtBindGet<ReadonlyMap<unknown, unknown>, number>(Map.prototype, "size");
const rtIsView = ArrayBuffer.isView;
const rtAbByteLength = /* @__PURE__ */ rtBindGet<ArrayBuffer, number>(ArrayBuffer.prototype, "byteLength");
const rtSabByteLength = typeof SharedArrayBuffer === "function" ? /* @__PURE__ */ rtBindGet<SharedArrayBuffer, number>(SharedArrayBuffer.prototype, "byteLength") : null;
const rtIsProtoOf = /* @__PURE__ */ rtBind<(proto: object, v: unknown) => boolean>(Object.prototype.isPrototypeOf);
const DOMAIN_ROLLBACK_PROTO = DomainRollbackError.prototype;
const rtTypedArrByteLen = /* @__PURE__ */ rtBindGet<ArrayBufferView, number>(Object.getPrototypeOf(Uint8Array.prototype), "byteLength");
const rtDataViewByteLen = /* @__PURE__ */ rtBindGet<DataView, number>(DataView.prototype, "byteLength");
const rtBigIntToString = /* @__PURE__ */ rtBind<(b: bigint) => string>(BigInt.prototype.toString);
const rtDateGetTime = /* @__PURE__ */ rtBind<(d: Date) => number>(Date.prototype.getTime);
const rtTextEncoder = /* @__PURE__ */ new TextEncoder();
const rtEncodeUtf8 = /* @__PURE__ */ TextEncoder.prototype.encode.bind(rtTextEncoder);

function rtUtf8ByteLength(s: string): number {
  return rtTypedArrByteLen(rtEncodeUtf8(s));
}

function rtViewByteLength(v: ArrayBufferView): number {
  try {
    return rtTypedArrByteLen(v);
  } catch {
    return rtDataViewByteLen(v as DataView);
  }
}

function rtArrayBufferByteLength(v: unknown): number | null {
  if (!v || typeof v !== "object") return null;
  try {
    return rtAbByteLength(v as ArrayBuffer);
  } catch {
    if (rtSabByteLength) {
      try {
        return rtSabByteLength(v as SharedArrayBuffer);
      } catch {}
    }
    return null;
  }
}

function isAsciiDigit(ch: string): boolean {
  const c = rtCharCodeAt(ch, 0);
  return c >= 48 && c <= 57;
}
function isAsciiWordStart(ch: string): boolean {
  const c = rtCharCodeAt(ch, 0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}
function isAsciiParamChar(ch: string): boolean {
  return isAsciiWordStart(ch) || isAsciiDigit(ch);
}
function isAsciiWordChar(ch: string): boolean {
  return isAsciiParamChar(ch) || rtCharCodeAt(ch, 0) === 36;
}
function isAsciiNumChar(ch: string): boolean {
  const c = rtCharCodeAt(ch, 0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 46 || c === 88 || c === 120;
}

/** Indexed array copy immune to `Array.prototype[Symbol.iterator]` tampering. */
function rtCopyArray<T>(src: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < src.length; i++) rtArrPush(out, src[i]);
  return out;
}

/** Bounds-checked array read immune to `Object.prototype[N]` / `Object.prototype[-1]` pollution. */
function tokAt<T>(arr: readonly T[], idx: number): T | undefined {
  return idx >= 0 && idx < arr.length ? arr[idx] : undefined;
}

function rtIsDate(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  try {
    rtDateGetTime(v as Date);
    return true;
  } catch {
    return false;
  }
}

const wordSet = (s: string) => new RtSet(s.split(" "));
const FORBIDDEN_DRIZZLE_INTERNALS = /* @__PURE__ */ wordSet("$client session client _ dialect cache schema");
const FORBIDDEN_DRIZZLE_READ_WRITES = /* @__PURE__ */ wordSet("insert update delete run execute");
const FORBIDDEN_DRIZZLE_TX = /* @__PURE__ */ wordSet("transaction batch");
const DRIZZLE_RESULT_TERMINALS = /* @__PURE__ */ wordSet("all get values run execute sync toSQL");

function wrapDrizzleObject<T extends object>(
  target: T,
  mode: "read" | "write",
  isQueryBuilder: boolean,
): T {
  const forbidErr = (code: string, msg: string): never => {
    throw codedRepoError(code, msg);
  };
  return new Proxy(rtCreate(null) as T, {
    get(_t, prop, _receiver) {
      if (typeof prop === "string") {
        if (rtSetHas(FORBIDDEN_DRIZZLE_INTERNALS, prop)) {
          forbidErr("PREMIER_E303", `Raw Drizzle internal "${prop}" access is forbidden inside Premier repositories`);
        }
        if (rtSetHas(FORBIDDEN_DRIZZLE_TX, prop)) {
          return () => forbidErr("PREMIER_E510", `Drizzle .${prop}() is forbidden; Premier Host DO owns transactionSync()`);
        }
        if (mode === "read" && rtSetHas(FORBIDDEN_DRIZZLE_READ_WRITES, prop)) {
          return () => forbidErr("PREMIER_E505", `Write operation ".${prop}()" is forbidden inside repo queries`);
        }
      }
      const val = rtReflectGet(target, prop, target);
      if (typeof val === "function") {
        return (...args: unknown[]) => {
          const out = rtReflectApply(val, target, args);
          if (out && typeof out === "object" && !rtIsArray(out) && !rtIsDate(out) && !rtIsView(out)) {
            if (typeof prop === "string" && rtSetHas(DRIZZLE_RESULT_TERMINALS, prop)) {
              return out;
            }
            return wrapDrizzleObject(out as object, mode, true);
          }
          return out;
        };
      }
      if (val && typeof val === "object" && !rtIsArray(val) && !rtIsDate(val) && !rtIsView(val)) {
        return wrapDrizzleObject(val as object, mode, isQueryBuilder);
      }
      return val;
    },
    getPrototypeOf() {
      return null;
    },
  });
}

function wrapRevocableDrizzle<T extends object>(inner: T, mode: "read" | "write", isActive: () => boolean): T {
  const forbidErr = (code: string, msg: string): never => {
    throw rtAssign(new Error(`${code}: ${msg}`), { code });
  };
  return new Proxy(rtCreate(null) as T, {
    get(_target, prop) {
      if (!isActive()) {
        forbidErr("PREMIER_E303", "Repository Drizzle handle cannot be used after the repository handler has returned");
      }
      const val = rtReflectGet(inner, prop, inner);
      if (typeof val === "function") {
        return (...args: unknown[]) => {
          if (!isActive()) {
            forbidErr("PREMIER_E303", "Repository Drizzle handle cannot be used after the repository handler has returned");
          }
          const out = rtReflectApply(val, inner, args);
          if (out && typeof out === "object" && !rtIsArray(out) && !rtIsDate(out) && !rtIsView(out)) {
            if (typeof prop === "string" && rtSetHas(DRIZZLE_RESULT_TERMINALS, prop)) {
              return out;
            }
            return wrapRevocableDrizzle(out as object, mode, isActive);
          }
          return out;
        };
      }
      if (val && typeof val === "object" && !rtIsArray(val)) {
        return wrapRevocableDrizzle(val as object, mode, isActive);
      }
      return val;
    },
    getPrototypeOf() {
      return null;
    },
  });
}

/**
 * Runtime-internal Drizzle Durable SQLite sandbox adapter (never re-exported from `@premierdev/runtime` root).
 * Actively forbids `.transaction()` (`PREMIER_E510`), `.batch()` (`PREMIER_E510`),
 * `.$client`/`.session`/`.client`/`._`/`.dialect` (`PREMIER_E303`), and writes on the read surface (`PREMIER_E505`).
 */
export function createPremierDrizzleAdapter(rawDb: DrizzleLikeDb): {
  read: PremierDrizzleReadDb;
  write: PremierDrizzleWriteDb;
} {
  const forbid = (code: string, msg: string) => () => {
    throw rtAssign(new Error(`${code}: ${msg}`), { code });
  };
  const wrapMethod = <K extends keyof DrizzleLikeDb>(k: K, mode: "read" | "write", recurseDb = false) => {
    const orig = rawDb[k];
    if (typeof orig !== "function") return undefined;
    return (...args: unknown[]) => {
      const out = rtReflectApply(orig as (...a: unknown[]) => unknown, rawDb, args);
      if (out && typeof out === "object") {
        return recurseDb
          ? (createPremierDrizzleAdapter(out as DrizzleLikeDb)[mode] as unknown)
          : wrapDrizzleObject(out as object, mode, true);
      }
      return out;
    };
  };

  const makeBase = (mode: "read" | "write"): Record<string, unknown> => {
    const base: Record<string, unknown> = {
      select: wrapMethod("select", mode) ?? forbid("PREMIER_E506", "Drizzle select() unavailable"),
      selectDistinct: wrapMethod("selectDistinct", mode) ?? forbid("PREMIER_E506", "Drizzle selectDistinct() unavailable"),
      ...(rawDb.query ? { query: wrapDrizzleObject(rawDb.query, mode, false) } : {}),
      ...(wrapMethod("$with", mode) ? { $with: wrapMethod("$with", mode) } : {}),
      ...(wrapMethod("with", mode, true) ? { with: wrapMethod("with", mode, true) } : {}),
      insert: mode === "read" ? forbid("PREMIER_E505", "Writes via db.insert() are forbidden inside repo queries") : wrapMethod("insert", "write") ?? forbid("PREMIER_E506", "Drizzle insert() unavailable"),
      update: mode === "read" ? forbid("PREMIER_E505", "Writes via db.update() are forbidden inside repo queries") : wrapMethod("update", "write") ?? forbid("PREMIER_E506", "Drizzle update() unavailable"),
      delete: mode === "read" ? forbid("PREMIER_E505", "Writes via db.delete() are forbidden inside repo queries") : wrapMethod("delete", "write") ?? forbid("PREMIER_E506", "Drizzle delete() unavailable"),
      ...(mode === "read" ? { run: forbid("PREMIER_E505", "Raw db.run() is forbidden inside repo queries") } : {}),
      transaction: forbid("PREMIER_E510", "Nested db.transaction() is forbidden; Premier Host DO owns transactionSync()"),
      batch: forbid("PREMIER_E510", "db.batch() is forbidden; use ctx.mutateBatch()"),
    };
    rtSetForEach(FORBIDDEN_DRIZZLE_INTERNALS, (internalKey) => {
      rtDefineProp(base, internalKey, {
        get: forbid("PREMIER_E303", `Raw db.${internalKey} access is forbidden inside Premier repositories`),
        enumerable: false,
      });
    });
    return rtFreeze(base);
  };

  return {
    read: makeBase("read") as unknown as PremierDrizzleReadDb,
    write: makeBase("write") as unknown as PremierDrizzleWriteDb,
  };
}

export interface SqlToken {
  readonly kind: "word" | "ident" | "string" | "punct" | "param" | "number" | "other";
  /** Lowercased unquoted value for `word`/`ident`/`string`, raw text for `punct`/`param`/`number`. */
  readonly value: string;
}

const FORBIDDEN_SQL_VERBS = /* @__PURE__ */ wordSet("begin commit end rollback savepoint release attach detach pragma vacuum reindex create drop alter analyze explain");
const WRITE_SQL_VERBS = /* @__PURE__ */ wordSet("insert update delete replace");
const SQL_KEYWORDS_NON_COL = /* @__PURE__ */ wordSet(
  "select distinct all from where and or not in is null true false as case when then else end cast between like glob match regexp escape collate asc desc nulls first last order group by having limit offset union intersect except exists over partition filter within rowid _rowid_ oid current_timestamp current_date current_time default values",
);

function codedRepoError(code: string, message: string): Error {
  return rtAssign(new Error(`${code}: ${message}`), { code });
}

export function isReservedInternalName(name: string): boolean {
  const lower = rtStrToLower(name);
  return (
    rtStrStartsWith(lower, "_premier_") ||
    rtStrStartsWith(lower, "_cf_") ||
    rtStrStartsWith(lower, "__cf_") ||
    rtStrStartsWith(lower, "sqlite_")
  );
}

function isPragmaFunctionName(name: string): boolean {
  return rtStrStartsWith(rtStrToLower(name), "pragma_");
}

/**
 * Deterministic SQLite tokenizer (handles `'...'`, `"..."`, `` `...` ``, `[...]`, `--` line comments,
 * `/* ... *\/` block comments, parameters `?1`/`:name`/`$name`, numbers, words, punctuation).
 * Quoted identifiers and strings stay discrete tokens so identifier contents can NEVER desync
 * parentheses, keywords, or statement boundaries!
 */
export function tokenizeSqlite(rawSql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = rawSql.length;
  let i = 0;

  while (i < n) {
    const ch = rawSql[i];
    const next = rawSql[i + 1] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      i++;
      continue;
    }
    // Line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && rawSql[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (rawSql[i] === "*" && rawSql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw codedRepoError("PREMIER_E506", "Unterminated SQL block comment");
      }
      continue;
    }
    // Single-quoted literal (SQLite also resolves 'tbl' as an identifier in table positions!)
    if (ch === "'") {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (rawSql[i] === "'" && rawSql[i + 1] === "'") {
          val += "'";
          i += 2;
        } else if (rawSql[i] === "'") {
          i++;
          closed = true;
          break;
        } else {
          val += rawSql[i++];
        }
      }
      if (!closed) {
        throw codedRepoError("PREMIER_E506", "Unterminated SQL string literal");
      }
      rtArrPush(tokens, { kind: "string", value: rtStrToLower(val) });
      continue;
    }
    // Double-quoted identifier
    if (ch === '"') {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (rawSql[i] === '"' && rawSql[i + 1] === '"') {
          val += '"';
          i += 2;
        } else if (rawSql[i] === '"') {
          i++;
          closed = true;
          break;
        } else {
          val += rawSql[i++];
        }
      }
      if (!closed) {
        throw codedRepoError("PREMIER_E506", "Unterminated double-quoted SQL identifier");
      }
      rtArrPush(tokens, { kind: "ident", value: rtStrToLower(val) });
      continue;
    }
    // Backtick identifier
    if (ch === "`") {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (rawSql[i] === "`" && rawSql[i + 1] === "`") {
          val += "`";
          i += 2;
        } else if (rawSql[i] === "`") {
          i++;
          closed = true;
          break;
        } else {
          val += rawSql[i++];
        }
      }
      if (!closed) {
        throw codedRepoError("PREMIER_E506", "Unterminated backtick SQL identifier");
      }
      rtArrPush(tokens, { kind: "ident", value: rtStrToLower(val) });
      continue;
    }
    // Bracketed identifier `[...]`
    if (ch === "[") {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (rawSql[i] === "]") {
          i++;
          closed = true;
          break;
        }
        val += rawSql[i++];
      }
      if (!closed) {
        throw codedRepoError("PREMIER_E506", "Unterminated bracketed SQL identifier");
      }
      rtArrPush(tokens, { kind: "ident", value: rtStrToLower(val) });
      continue;
    }
    // Positional / named parameters (`?`, `?123`, `:name`, `@name`, `$name`)
    if (ch === "?" || ch === ":" || ch === "@" || ch === "$") {
      const start = i++;
      while (i < n && isAsciiParamChar(rawSql[i])) i++;
      rtArrPush(tokens, { kind: "param", value: rtStrSlice(rawSql, start, i) });
      continue;
    }
    // Word (keyword or bare identifier) — also handle X'...' blob literals
    if (isAsciiWordStart(ch)) {
      if ((ch === "x" || ch === "X") && next === "'") {
        i += 2;
        let closed = false;
        while (i < n) {
          if (rawSql[i] === "'") {
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) throw codedRepoError("PREMIER_E506", "Unterminated SQL blob literal");
        rtArrPush(tokens, { kind: "string", value: "" });
        continue;
      }
      const start = i++;
      while (i < n && isAsciiWordChar(rawSql[i])) i++;
      rtArrPush(tokens, { kind: "word", value: rtStrToLower(rtStrSlice(rawSql, start, i)) });
      continue;
    }
    // Number
    if (isAsciiDigit(ch)) {
      const start = i++;
      while (i < n && isAsciiNumChar(rawSql[i])) i++;
      rtArrPush(tokens, { kind: "number", value: rtStrSlice(rawSql, start, i) });
      continue;
    }
    // Single-char punctuation
    if (rtStrIncludes("(),.;=*+-/%<>!|&~", ch)) {
      rtArrPush(tokens, { kind: "punct", value: ch });
      i++;
      continue;
    }
    rtArrPush(tokens, { kind: "other", value: ch });
    i++;
  }
  return tokens;
}

function countStatements(tokens: readonly SqlToken[]): number {
  let count = 0;
  let hasContent = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct" && t.value === ";") {
      if (hasContent) {
        count++;
        hasContent = false;
      }
    } else {
      hasContent = true;
    }
  }
  if (hasContent) count++;
  return count;
}

/** Find the top-level statement verb after any leading `WITH [RECURSIVE] cte AS (...)` list using real paren depth. */
function findMainVerb(tokens: readonly SqlToken[]): { mainVerb: string; mainIndex: number; cteNames: Set<string> } {
  const cteNames = new RtSet<string>();
  if (tokens.length === 0) return { mainVerb: "", mainIndex: -1, cteNames };
  if (tokens[0].kind !== "word" || tokens[0].value !== "with") {
    return { mainVerb: tokens[0].kind === "word" ? tokens[0].value : "", mainIndex: 0, cteNames };
  }
  let i = 1;
  if (tokAt(tokens, i)?.kind === "word" && tokAt(tokens, i)!.value === "recursive") i++;

  while (i < tokens.length) {
    // Expect CTE name
    const nameTok = tokAt(tokens, i);
    if (!nameTok || (nameTok.kind !== "word" && nameTok.kind !== "ident")) {
      throw codedRepoError("PREMIER_E506", "Malformed WITH CTE syntax");
    }
    rtSetAdd(cteNames, nameTok.value);
    i++;
    // Optional column list `(c1, c2)`
    if (tokAt(tokens, i)?.kind === "punct" && tokAt(tokens, i)!.value === "(") {
      let d = 1;
      i++;
      while (i < tokens.length && d > 0) {
        if (tokens[i].kind === "punct" && tokens[i].value === "(") d++;
        else if (tokens[i].kind === "punct" && tokens[i].value === ")") d--;
        i++;
      }
      if (d !== 0) throw codedRepoError("PREMIER_E506", "Unbalanced parentheses in CTE column list");
    }
    // Expect `AS`
    if (tokAt(tokens, i)?.kind !== "word" || tokAt(tokens, i)!.value !== "as") {
      throw codedRepoError("PREMIER_E506", "Expected AS in WITH CTE definition");
    }
    i++;
    // Optional `[NOT] MATERIALIZED`
    if (tokAt(tokens, i)?.kind === "word" && tokAt(tokens, i)!.value === "not") i++;
    if (tokAt(tokens, i)?.kind === "word" && tokAt(tokens, i)!.value === "materialized") i++;
    // Expect CTE body `(...)`
    if (tokAt(tokens, i)?.kind !== "punct" || tokAt(tokens, i)!.value !== "(") {
      throw codedRepoError("PREMIER_E506", "Expected parenthesized CTE query body");
    }
    let depth = 1;
    i++;
    while (i < tokens.length && depth > 0) {
      if (tokens[i].kind === "punct" && tokens[i].value === "(") depth++;
      else if (tokens[i].kind === "punct" && tokens[i].value === ")") depth--;
      i++;
    }
    if (depth !== 0) throw codedRepoError("PREMIER_E506", "Unbalanced parentheses in CTE body");
    // Comma -> another CTE; otherwise next token is the main verb!
    if (tokAt(tokens, i)?.kind === "punct" && tokAt(tokens, i)!.value === ",") {
      i++;
      continue;
    }
    break;
  }
  const verbTok = tokAt(tokens, i);
  return {
    mainVerb: verbTok?.kind === "word" ? verbTok.value : "",
    mainIndex: i,
    cteNames,
  };
}

function isTableIdentToken(t: SqlToken | undefined): t is SqlToken {
  return Boolean(t && (t.kind === "word" || t.kind === "ident" || t.kind === "string"));
}

/** Read an optionally schema-qualified table name (`[schema .] table`), rejecting non-main schemas & reserved tables! */
function readTableName(tokens: readonly SqlToken[], idx: number): { table: string; qualified: boolean; nextIdx: number } | null {
  const first = tokAt(tokens, idx);
  if (!isTableIdentToken(first)) return null;
  if (first.kind === "word" && first.value === "select") return null;
  if (tokAt(tokens, idx + 1)?.kind === "punct" && tokAt(tokens, idx + 1)!.value === ".") {
    const schema = first.value;
    if (schema === "temp" || isReservedInternalName(schema)) {
      throw codedRepoError(
        schema === "temp" ? "PREMIER_E506" : "PREMIER_E303",
        `Forbidden schema qualifier "${schema}" in SQL query`,
      );
    }
    if (schema !== "main") {
      throw codedRepoError("PREMIER_E506", `Attached/foreign schema "${schema}" is forbidden in DO SQLite`);
    }
    const tbl = tokAt(tokens, idx + 2);
    if (!isTableIdentToken(tbl)) return null;
    if (isReservedInternalName(tbl.value)) {
      throw codedRepoError("PREMIER_E303", `Access to reserved internal table "${tbl.value}" is forbidden`);
    }
    return { table: tbl.value, qualified: true, nextIdx: idx + 3 };
  }
  if (isReservedInternalName(first.value)) {
    throw codedRepoError("PREMIER_E303", `Access to reserved internal table "${first.value}" is forbidden`);
  }
  return { table: first.value, qualified: false, nextIdx: idx + 1 };
}

/** Skip an optional table alias (`[AS] ident`) and optional `INDEXED BY idx` / `NOT INDEXED` after a FROM table. */
function skipTableSuffix(tokens: readonly SqlToken[], idx: number): number {
  let j = idx;
  const t0 = tokAt(tokens, j);
  if (t0?.kind === "word" && t0.value === "as") {
    j += 2;
  } else if (
    t0 &&
    (t0.kind === "ident" || (t0.kind === "word" && !rtSetHas(SQL_CLAUSE_STARTERS, t0.value)))
  ) {
    j++;
  }
  const t1 = tokAt(tokens, j);
  const t2 = tokAt(tokens, j + 1);
  if (t1?.kind === "word" && t1.value === "not" && t2?.kind === "word" && t2.value === "indexed") {
    j += 2;
  } else if (t1?.kind === "word" && t1.value === "indexed" && t2?.kind === "word" && t2.value === "by") {
    j += 3;
  }
  return j;
}

const SQL_CLAUSE_STARTERS = /* @__PURE__ */ wordSet(
  "where join inner left right full cross natural on using group having order limit offset union intersect except set returning values window",
);

/** Scan column identifiers inside an expression slice (WHERE, ORDER BY, RETURNING, SET RHS) for a single-table query. */
function scanExprSliceReadColumns(
  slice: readonly SqlToken[],
  singleTbl: string,
  readColumns: Set<string>,
  skipExcluded = false,
): void {
  let skipNextAlias = false;
  for (let p = 0; p < slice.length; p++) {
    const pt = slice[p];
    if (skipNextAlias) {
      skipNextAlias = false;
      continue;
    }
    if (pt.kind === "word" && pt.value === "as") {
      skipNextAlias = true;
      continue;
    }
    if (pt.kind === "punct" && pt.value === "*") {
      // `*` inside `count(*)` is not a wildcard column read; check prev token `(`
      const prev = tokAt(slice, p - 1);
      const next = tokAt(slice, p + 1);
      if (!(prev?.kind === "punct" && prev.value === "(" && next?.kind === "punct" && next.value === ")")) {
        rtSetAdd(readColumns, `${singleTbl}.*`);
      }
      continue;
    }
    // Function call `fn(...)` -> skip function name; its argument tokens are scanned!
    const nextTok = tokAt(slice, p + 1);
    if ((pt.kind === "word" || pt.kind === "ident") && nextTok?.kind === "punct" && nextTok.value === "(") {
      continue;
    }
    // Qualified `alias.col`
    if ((pt.kind === "word" || pt.kind === "ident") && nextTok?.kind === "punct" && nextTok.value === ".") {
      const qual = pt.value;
      const colTok = tokAt(slice, p + 2);
      if (skipExcluded && qual === "excluded") {
        p += 2;
        continue;
      }
      if (colTok && (colTok.kind === "word" || colTok.kind === "ident")) {
        rtSetAdd(readColumns, `${singleTbl}.${colTok.value}`);
        p += 2;
        continue;
      }
      if (colTok && colTok.kind === "punct" && colTok.value === "*") {
        rtSetAdd(readColumns, `${singleTbl}.*`);
        p += 2;
        continue;
      }
    }
    if (pt.kind === "ident" || (pt.kind === "word" && !rtSetHas(SQL_KEYWORDS_NON_COL, pt.value))) {
      const prev = tokAt(slice, p - 1);
      const isBareAlias =
        prev &&
        ((prev.kind === "punct" && prev.value === ")") ||
          prev.kind === "string" ||
          prev.kind === "number" ||
          prev.kind === "param" ||
          prev.kind === "ident" ||
          (prev.kind === "word" && !rtSetHas(SQL_KEYWORDS_NON_COL, prev.value)));
      if (!isBareAlias) {
        rtSetAdd(readColumns, `${singleTbl}.${pt.value}`);
      }
    }
  }
}

/**
 * Token-stream table & column extractor for runtime dynamic-contract auditing (`PREMIER_E511`).
 * Fail-closed against single-quoted tables, comma-joins, schema-qualified CTE shadows (`main.tbl`),
 * subqueries, row-value `SET (a, b) = (...)`, `ON CONFLICT DO UPDATE`, and column laundering via
 * SET RHS / RETURNING / WHERE / ORDER BY / expression projections!
 */
function extractAccessedFromTokens(
  tokens: readonly SqlToken[],
  cteNames: ReadonlySet<string>,
  isWrite: boolean,
): {
  readTables: Set<string>;
  writeTables: Set<string>;
  readColumns: Set<string>;
  writeColumns: Set<string>;
  hasComplexReadProjection: boolean;
} {
  const readTables = new RtSet<string>();
  const writeTables = new RtSet<string>();
  const readColumns = new RtSet<string>();
  const writeColumns = new RtSet<string>();
  let hasComplexReadProjection = false;
  let lastInsertTable: string | null = null;
  const tvfArgSlices: SqlToken[][] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "word") continue;

    // `FROM tbl1 [a1], tbl2 [a2]` / `JOIN tbl` (including subqueries, parenthesized TVF args, comma-joins & DELETE FROM!)
    if (t.value === "from" || t.value === "join") {
      const isDeleteFrom = t.value === "from" && i > 0 && tokens[i - 1].kind === "word" && tokens[i - 1].value === "delete";
      // Universal TVF argument capture (P1): scan the entire FROM/JOIN table-expression region at ANY paren nesting depth
      // for ANY `<fn>(...)` table-valued function call (json_each, json_tree, jsonb_each, jsonb_tree, generate_series, etc.)
      // so NO TVF name or parenthesization (`JOIN (jsonb_each(...))`, `, (jsonb_tree(...))`) can ever hide column reads!
      if (!isDeleteFrom) {
        let scan = i + 1;
        let pDepth = 0;
        while (scan < tokens.length) {
          const st = tokens[scan];
          if (st.kind === "punct" && st.value === "(") {
            pDepth++;
            // Skip derived `(SELECT ...)` subquery bodies (their SELECT/WHERE/etc. clauses are audited directly)
            if (tokAt(tokens, scan + 1)?.kind === "word" && (tokAt(tokens, scan + 1)!.value === "select" || tokAt(tokens, scan + 1)!.value === "with")) {
              let sd = 1;
              scan += 2;
              while (scan < tokens.length && sd > 0) {
                if (tokens[scan].kind === "punct" && tokens[scan].value === "(") sd++;
                else if (tokens[scan].kind === "punct" && tokens[scan].value === ")") sd--;
                scan++;
              }
              pDepth--;
              continue;
            }
            scan++;
            continue;
          }
          if (st.kind === "punct" && st.value === ")") {
            if (pDepth === 0) break;
            pDepth--;
            scan++;
            continue;
          }
          if (
            pDepth === 0 &&
            ((st.kind === "punct" && st.value === ";") ||
              (st.kind === "word" &&
                (st.value === "where" ||
                  st.value === "on" ||
                  st.value === "using" ||
                  st.value === "group" ||
                  st.value === "having" ||
                  st.value === "order" ||
                  st.value === "limit" ||
                  st.value === "offset" ||
                  st.value === "window" ||
                  st.value === "returning" ||
                  st.value === "union" ||
                  st.value === "intersect" ||
                  st.value === "except" ||
                  st.value === "set" ||
                  st.value === "values")))
          ) {
            break;
          }
          if (
            (st.kind === "word" || st.kind === "ident") &&
            !rtSetHas(SQL_CLAUSE_STARTERS, st.value) &&
            tokAt(tokens, scan + 1)?.kind === "punct" &&
            tokAt(tokens, scan + 1)!.value === "("
          ) {
            let ad = 1;
            let ak = scan + 2;
            const argSlice: SqlToken[] = [];
            while (ak < tokens.length && ad > 0) {
              if (tokens[ak].kind === "punct" && tokens[ak].value === "(") ad++;
              else if (tokens[ak].kind === "punct" && tokens[ak].value === ")") {
                ad--;
                if (ad === 0) {
                  ak++;
                  break;
                }
              }
              rtArrPush(argSlice, tokens[ak]);
              ak++;
            }
            if (argSlice.length > 0) rtArrPush(tvfArgSlices, argSlice);
            scan = ak;
            continue;
          }
          scan++;
        }
      }
      let j = i + 1;
      for (;;) {
        if (tokAt(tokens, j)?.kind === "punct" && tokAt(tokens, j)!.value === "(") {
          // Derived table / parenthesized join: inner tokens are visited as the outer loop advances.
          // Skip past balanced parens ONLY to see if a comma-join follows at this FROM level.
          let d = 1;
          let k = j + 1;
          while (k < tokens.length && d > 0) {
            if (tokens[k].kind === "punct" && tokens[k].value === "(") d++;
            else if (tokens[k].kind === "punct" && tokens[k].value === ")") d--;
            k++;
          }
          j = skipTableSuffix(tokens, k);
        } else {
          const res = readTableName(tokens, j);
          if (!res) break;
          let afterTableIdx = res.nextIdx;
          if (tokAt(tokens, afterTableIdx)?.kind === "punct" && tokAt(tokens, afterTableIdx)!.value === "(") {
            let d = 1;
            let k = afterTableIdx + 1;
            while (k < tokens.length && d > 0) {
              if (tokens[k].kind === "punct" && tokens[k].value === "(") d++;
              else if (tokens[k].kind === "punct" && tokens[k].value === ")") {
                d--;
                if (d === 0) {
                  k++;
                  break;
                }
              }
              k++;
            }
            afterTableIdx = k;
          }
          if (isDeleteFrom) {
            rtSetAdd(writeTables, res.table);
          } else if (
            (res.qualified || !rtSetHas(cteNames, res.table)) &&
            res.table !== "json_each" &&
            res.table !== "json_tree" &&
            res.table !== "jsonb_each" &&
            res.table !== "jsonb_tree" &&
            res.table !== "generate_series"
          ) {
            rtSetAdd(readTables, res.table);
          }
          j = skipTableSuffix(tokens, afterTableIdx);
        }
        // Handle comma-joins in FROM (`FROM orders o, '_premier_steps' s` or `FROM a, b`)
        if (t.value === "from" && !isDeleteFrom && tokAt(tokens, j)?.kind === "punct" && tokAt(tokens, j)!.value === ",") {
          j++;
          continue;
        }
        break;
      }
      continue;
    }

    if (!isWrite) continue;

    // `INSERT [OR ...] INTO tbl [(col1, col2)]` / `REPLACE INTO tbl [(col1, col2)]`
    if (t.value === "into") {
      const res = readTableName(tokens, i + 1);
      if (res) {
        rtSetAdd(writeTables, res.table);
        lastInsertTable = res.table;
        let j = res.nextIdx;
        if (tokAt(tokens, j)?.kind === "punct" && tokAt(tokens, j)!.value === "(") {
          j++;
          while (j < tokens.length && !(tokens[j].kind === "punct" && tokens[j].value === ")")) {
            const colTok = tokens[j];
            if (colTok.kind === "word" || colTok.kind === "ident") {
              rtSetAdd(writeColumns, `${res.table}.${colTok.value}`);
            }
            j++;
          }
        } else {
          rtSetAdd(writeColumns, `${res.table}.*`);
        }
      }
      continue;
    }

    // `UPDATE [OR ...] tbl SET ...` OR `ON CONFLICT (...) DO UPDATE SET ...`
    if (t.value === "update") {
      const isOnConflictDoUpdate = i > 0 && tokens[i - 1].kind === "word" && tokens[i - 1].value === "do";
      if (isOnConflictDoUpdate) {
        if (lastInsertTable && tokAt(tokens, i + 1)?.kind === "word" && tokAt(tokens, i + 1)!.value === "set") {
          parseUpdateSetColumns(tokens, i + 2, lastInsertTable, writeColumns, readColumns, true);
        }
        continue;
      }
      let j = i + 1;
      if (tokAt(tokens, j)?.kind === "word" && tokAt(tokens, j)!.value === "or") j += 2;
      const res = readTableName(tokens, j);
      if (res) {
        rtSetAdd(writeTables, res.table);
        let k = res.nextIdx;
        while (k < tokens.length && !(tokens[k].kind === "word" && tokens[k].value === "set")) {
          k++;
        }
        if (tokAt(tokens, k)?.kind === "word" && tokAt(tokens, k)!.value === "set") {
          parseUpdateSetColumns(tokens, k + 1, res.table, writeColumns, readColumns, false);
        }
      }
      continue;
    }
  }

  // Audit column reads across SELECT projection, WHERE, ORDER BY, GROUP BY, HAVING, and RETURNING!
  const allTouched = new RtSet<string>();
  let singleTbl = "";
  rtSetForEach(readTables, (tb) => {
    rtSetAdd(allTouched, tb);
    singleTbl = tb;
  });
  rtSetForEach(writeTables, (tb) => {
    rtSetAdd(allTouched, tb);
    singleTbl = tb;
  });
  if (rtSetSize(allTouched) === 1) {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.kind !== "word") continue;
      if (tok.value === "select") {
        let j = i + 1;
        if (tokAt(tokens, j)?.kind === "word" && (tokAt(tokens, j)!.value === "distinct" || tokAt(tokens, j)!.value === "all")) j++;
        let depth = 0;
        const proj: SqlToken[] = [];
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.kind === "punct" && cur.value === "(") depth++;
          else if (cur.kind === "punct" && cur.value === ")") depth--;
          if (depth === 0 && ((cur.kind === "word" && cur.value === "from") || (cur.kind === "punct" && cur.value === ";"))) break;
          rtArrPush(proj, cur);
          j++;
        }
        scanExprSliceReadColumns(proj, singleTbl, readColumns);
      } else if (tok.value === "on" && !(tokAt(tokens, i + 1)?.kind === "word" && tokAt(tokens, i + 1)!.value === "conflict")) {
        // Audit JOIN ON predicates against declared read columns (P1-8)!
        let j = i + 1;
        let depth = 0;
        const slice: SqlToken[] = [];
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.kind === "punct" && cur.value === "(") depth++;
          else if (cur.kind === "punct" && cur.value === ")") {
            if (depth === 0) break;
            depth--;
          }
          if (
            depth === 0 &&
            ((cur.kind === "punct" && cur.value === ";") ||
              (cur.kind === "word" &&
                (cur.value === "join" ||
                  cur.value === "inner" ||
                  cur.value === "left" ||
                  cur.value === "right" ||
                  cur.value === "full" ||
                  cur.value === "cross" ||
                  cur.value === "natural" ||
                  cur.value === "where" ||
                  cur.value === "group" ||
                  cur.value === "having" ||
                  cur.value === "order" ||
                  cur.value === "limit" ||
                  cur.value === "offset" ||
                  cur.value === "window" ||
                  cur.value === "returning" ||
                  cur.value === "union" ||
                  cur.value === "intersect" ||
                  cur.value === "except")))
          ) {
            break;
          }
          rtArrPush(slice, cur);
          j++;
        }
        scanExprSliceReadColumns(slice, singleTbl, readColumns);
      } else if (tok.value === "using" && tokAt(tokens, i + 1)?.kind === "punct" && tokAt(tokens, i + 1)!.value === "(") {
        // Audit JOIN USING (col1, col2, ...) columns against declared read columns!
        let j = i + 2;
        while (j < tokens.length && !(tokens[j].kind === "punct" && tokens[j].value === ")")) {
          const cur = tokens[j];
          if (cur.kind === "word" || cur.kind === "ident") {
            rtSetAdd(readColumns, `${singleTbl}.${cur.value}`);
          }
          j++;
        }
      } else if (tok.value === "natural") {
        // NATURAL JOIN implicitly compares all shared columns (equivalent to wildcard read).
        rtSetAdd(readColumns, `${singleTbl}.*`);
      } else if (tok.value === "returning" || tok.value === "where" || tok.value === "having" || tok.value === "limit" || tok.value === "offset") {
        let j = i + 1;
        let depth = 0;
        const slice: SqlToken[] = [];
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.kind === "punct" && cur.value === "(") depth++;
          else if (cur.kind === "punct" && cur.value === ")") {
            if (depth === 0) break;
            depth--;
          }
          if (
            depth === 0 &&
            ((cur.kind === "punct" && cur.value === ";") ||
              (cur.kind === "word" &&
                (cur.value === "group" ||
                  cur.value === "having" ||
                  cur.value === "order" ||
                  cur.value === "limit" ||
                  cur.value === "returning" ||
                  cur.value === "union" ||
                  cur.value === "intersect" ||
                  cur.value === "except")))
          ) {
            break;
          }
          rtArrPush(slice, cur);
          j++;
        }
        scanExprSliceReadColumns(slice, singleTbl, readColumns);
      } else if ((tok.value === "order" || tok.value === "group") && tokAt(tokens, i + 1)?.kind === "word" && tokAt(tokens, i + 1)!.value === "by") {
        let j = i + 2;
        let depth = 0;
        const slice: SqlToken[] = [];
        while (j < tokens.length) {
          const cur = tokens[j];
          if (cur.kind === "punct" && cur.value === "(") depth++;
          else if (cur.kind === "punct" && cur.value === ")") {
            if (depth === 0) break;
            depth--;
          }
          if (
            depth === 0 &&
            ((cur.kind === "punct" && cur.value === ";") ||
              (cur.kind === "word" &&
                (cur.value === "having" ||
                  cur.value === "order" ||
                  cur.value === "limit" ||
                  cur.value === "returning" ||
                  cur.value === "union" ||
                  cur.value === "intersect" ||
                  cur.value === "except")))
          ) {
            break;
          }
          rtArrPush(slice, cur);
          j++;
        }
        scanExprSliceReadColumns(slice, singleTbl, readColumns);
      }
    }
    for (let ti = 0; ti < tvfArgSlices.length; ti++) {
      scanExprSliceReadColumns(tvfArgSlices[ti], singleTbl, readColumns);
    }
  } else if (rtSetSize(allTouched) > 1 && rtSetSize(readTables) >= 1) {
    // Multi-table query OR write statement touching another read table (`INSERT INTO orders SELECT ... FROM customers`,
    // `UPDATE orders ... FROM customers`, `DELETE FROM orders WHERE id IN (SELECT ... FROM customers)`) requires `t.*` on read tables!
    hasComplexReadProjection = true;
  }

  return { readTables, writeTables, readColumns, writeColumns, hasComplexReadProjection };
}

/** Parse `SET col = expr, (c1, c2) = (e1, e2)` from tokens; audits both LHS writes AND RHS column reads (`PREMIER_E511`)! */
function parseUpdateSetColumns(
  tokens: readonly SqlToken[],
  startIdx: number,
  table: string,
  writeColumns: Set<string>,
  readColumns: Set<string>,
  skipExcluded: boolean,
): void {
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t) break;
    if (t.kind === "punct" && t.value === ";") break;
    if (t.kind === "word" && (t.value === "where" || t.value === "from" || t.value === "returning" || t.value === "order" || t.value === "limit")) {
      break;
    }
    if (t.kind === "punct" && t.value === "(") {
      i++;
      let foundCol = false;
      while (i < tokens.length && !(tokens[i].kind === "punct" && tokens[i].value === ")")) {
        const ct = tokens[i];
        if (ct.kind === "word" || ct.kind === "ident") {
          rtSetAdd(writeColumns, `${table}.${ct.value}`);
          foundCol = true;
        } else if (!(ct.kind === "punct" && ct.value === ",")) {
          throw codedRepoError("PREMIER_E511", `Unparseable row-value SET target in UPDATE "${table}"`);
        }
        i++;
      }
      if (!foundCol || tokAt(tokens, i)?.kind !== "punct" || tokAt(tokens, i)!.value !== ")") {
        throw codedRepoError("PREMIER_E511", `Malformed row-value SET target in UPDATE "${table}"`);
      }
      i++;
    } else if (t.kind === "word" || t.kind === "ident") {
      rtSetAdd(writeColumns, `${table}.${t.value}`);
      i++;
    } else {
      throw codedRepoError("PREMIER_E511", `Unparseable SET target token "${t.value}" in UPDATE "${table}"`);
    }
    if (tokAt(tokens, i)?.kind !== "punct" || tokAt(tokens, i)!.value !== "=") {
      throw codedRepoError("PREMIER_E511", `Expected '=' after SET target in UPDATE "${table}"`);
    }
    i++;
    let depth = 0;
    const rhsSlice: SqlToken[] = [];
    while (i < tokens.length) {
      const cur = tokens[i];
      if (cur.kind === "punct" && cur.value === "(") depth++;
      else if (cur.kind === "punct" && cur.value === ")") depth--;
      else if (depth === 0) {
        if (cur.kind === "punct" && cur.value === ",") {
          i++;
          break;
        }
        if (cur.kind === "punct" && cur.value === ";") break;
        if (cur.kind === "word" && (cur.value === "where" || cur.value === "from" || cur.value === "returning" || cur.value === "order" || cur.value === "limit")) {
          break;
        }
      }
      rtArrPush(rhsSlice, cur);
      i++;
    }
    // Audit RHS column reads so `UPDATE orders SET status = secret_col` cannot launder an undeclared column!
    scanExprSliceReadColumns(rhsSlice, table, readColumns, skipExcluded);
  }
}

function normalizeContract(entries: readonly string[] | undefined): { tables: Set<string>; wildcardTables: Set<string>; columns: Set<string> } {
  const tables = new RtSet<string>();
  const wildcardTables = new RtSet<string>();
  const columns = new RtSet<string>();
  const list = entries ?? [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const lower = rtStrToLower(e);
    const dot = rtStrIndexOf(lower, ".");
    if (dot === -1) {
      rtSetAdd(tables, lower);
      rtSetAdd(wildcardTables, lower);
    } else {
      const tbl = rtStrSlice(lower, 0, dot);
      const col = rtStrSlice(lower, dot + 1);
      rtSetAdd(tables, tbl);
      if (col === "*") rtSetAdd(wildcardTables, tbl);
      else rtSetAdd(columns, `${tbl}.${col}`);
    }
  }
  return { tables, wildcardTables, columns };
}

/** Validate any repository SQL statement via token-stream analysis (`E303`/`E505`/`E506`/`E511`/`E515`). */
export function assertRepoSqlAllowed(
  rawSql: string,
  params: readonly unknown[],
  mode: "read" | "write",
  contract?: RepoColumnContract,
): void {
  if (params.length > REPO_LIMITS.maxBoundParams) {
    throw codedRepoError("PREMIER_E515", `Query binds ${params.length} parameters (limit ${REPO_LIMITS.maxBoundParams})`);
  }
  if (rtUtf8ByteLength(rawSql) > REPO_LIMITS.maxSqlBytes) {
    throw codedRepoError("PREMIER_E515", `SQL statement exceeds ${REPO_LIMITS.maxSqlBytes} byte limit`);
  }
  const tokens = tokenizeSqlite(rawSql);
  const statementCount = countStatements(tokens);
  if (statementCount !== 1) {
    throw codedRepoError("PREMIER_E506", `Exactly one SQL statement is allowed per query call (got ${statementCount})`);
  }

  // Global token scan: forbid internal tables/identifiers, load_extension, and pragma_* table-valued functions
  for (let ti = 0; ti < tokens.length; ti++) {
    const t = tokens[ti];
    if (t.kind === "word" || t.kind === "ident") {
      if (isReservedInternalName(t.value)) {
        throw codedRepoError("PREMIER_E303", `Access to Premier/Cloudflare/SQLite internal identifier "${t.value}" is forbidden`);
      }
      if (t.value === "load_extension" || isPragmaFunctionName(t.value)) {
        throw codedRepoError("PREMIER_E506", `SQLite function/TVF "${t.value}" is forbidden inside Premier repositories`);
      }
    }
  }

  const { mainVerb, cteNames } = findMainVerb(tokens);
  if (!mainVerb || rtSetHas(FORBIDDEN_SQL_VERBS, mainVerb)) {
    throw codedRepoError("PREMIER_E506", `SQL statement "${(mainVerb || tokens[0]?.value || "").toUpperCase()}" is forbidden inside Premier repositories`);
  }
  const effectiveWrite = rtSetHas(WRITE_SQL_VERBS, mainVerb);
  if (mainVerb !== "select" && mainVerb !== "values" && !effectiveWrite) {
    throw codedRepoError("PREMIER_E506", `Unsupported SQL verb "${mainVerb.toUpperCase()}" inside Premier repositories`);
  }
  if (mode === "read" && effectiveWrite) {
    throw codedRepoError("PREMIER_E505", `Write statement "${mainVerb.toUpperCase()}" is forbidden inside repo queries`);
  }

  // Always extract accessed tables so single-quoted internal tables (`FROM '_premier_steps'`, `INSERT INTO '_premier_steps'`)
  // are caught even without a dynamic `columns` contract!
  const { readTables, writeTables, readColumns, writeColumns, hasComplexReadProjection } = extractAccessedFromTokens(
    tokens,
    cteNames,
    effectiveWrite,
  );

  if (contract) {
    const rawReads = rtHasOwn(contract, "reads") && rtIsArray(contract.reads) ? contract.reads : undefined;
    const rawWrites = rtHasOwn(contract, "writes") && rtIsArray(contract.writes) ? contract.writes : undefined;
    const allowedReads = normalizeContract(rawReads);
    const allowedWrites = normalizeContract(rawWrites);
    rtSetForEach(readTables, (t) => {
      if (!rtSetHas(allowedReads.tables, t) && !rtSetHas(allowedWrites.tables, t)) {
        throw codedRepoError("PREMIER_E511", `Dynamic SQL contract violation: undeclared read of table "${t}"`);
      }
    });
    if (hasComplexReadProjection) {
      rtSetForEach(readTables, (t) => {
        if (!rtSetHas(allowedReads.wildcardTables, t) && !rtSetHas(allowedWrites.wildcardTables, t)) {
          throw codedRepoError(
            "PREMIER_E511",
            `Dynamic SQL contract violation: multi-table dynamic query on "${t}" requires "${t}.*" read contract`,
          );
        }
      });
    }
    rtSetForEach(readColumns, (tc) => {
      const dot = rtStrIndexOf(tc, ".");
      const t = dot === -1 ? tc : rtStrSlice(tc, 0, dot);
      const c = dot === -1 ? "" : rtStrSlice(tc, dot + 1);
      if (rtSetHas(allowedReads.wildcardTables, t) || rtSetHas(allowedWrites.wildcardTables, t)) return;
      if (c === "*" || (!rtSetHas(allowedReads.columns, tc) && !rtSetHas(allowedWrites.columns, tc))) {
        throw codedRepoError("PREMIER_E511", `Dynamic SQL contract violation: undeclared read of column "${tc}"`);
      }
    });
    rtSetForEach(writeTables, (t) => {
      if (!rtSetHas(allowedWrites.tables, t)) {
        throw codedRepoError("PREMIER_E511", `Dynamic SQL contract violation: undeclared write to table "${t}"`);
      }
    });
    rtSetForEach(writeColumns, (tc) => {
      const dot = rtStrIndexOf(tc, ".");
      const t = dot === -1 ? tc : rtStrSlice(tc, 0, dot);
      const c = dot === -1 ? "" : rtStrSlice(tc, dot + 1);
      if (rtSetHas(allowedWrites.wildcardTables, t)) return;
      if (c === "*" || !rtSetHas(allowedWrites.columns, tc)) {
        throw codedRepoError("PREMIER_E511", `Dynamic SQL contract violation: undeclared write to column "${tc}"`);
      }
    });
  }
}

/**
 * Wrap a `DoStorageAdapter` so every SQL execution passes through `assertRepoSqlAllowed` (defense-in-depth
 * for Drizzle instances — even if Drizzle's internal `.session.client` is somehow reached, it cannot bypass the SQL sandbox).
 */
export function createGuardedDrizzleStorage(storage: DoStorageAdapter, mode: "read" | "write"): DoStorageAdapter {
  const forbidTx = () => {
    throw codedRepoError("PREMIER_E510", "Nested transactionSync() is forbidden inside Drizzle repository handlers");
  };
  return {
    exec(sql: string) {
      assertRepoSqlAllowed(sql, [], mode);
      return storage.exec(sql);
    },
    all(sql: string, params: unknown[] = []) {
      assertRepoSqlAllowed(sql, params, mode);
      return storage.all(sql, params);
    },
    get(sql: string, params: unknown[] = []) {
      assertRepoSqlAllowed(sql, params, mode);
      return storage.get(sql, params);
    },
    run(sql: string, params: unknown[] = []) {
      assertRepoSqlAllowed(sql, params, mode);
      return storage.run(sql, params);
    },
    transactionSync: forbidTx as DoStorageAdapter["transactionSync"],
    kv: {
      get: () => {
        throw codedRepoError("PREMIER_E303", "Direct storage.kv access is forbidden inside Drizzle repository handlers");
      },
      put: () => {
        throw codedRepoError("PREMIER_E303", "Direct storage.kv access is forbidden inside Drizzle repository handlers");
      },
      delete: () => {
        throw codedRepoError("PREMIER_E303", "Direct storage.kv access is forbidden inside Drizzle repository handlers");
      },
    },
    setAlarm: () => {
      throw codedRepoError("PREMIER_E303", "Alarm access is forbidden inside Drizzle repository handlers");
    },
    deleteAlarm: () => {
      throw codedRepoError("PREMIER_E303", "Alarm access is forbidden inside Drizzle repository handlers");
    },
  };
}

function unwrapQuery(query: SqlFragment | string, extraParams?: readonly unknown[]): { text: string; params: unknown[] } {
  if (typeof query === "string") {
    if (rtStrIncludes(query, "\0")) {
      throw codedRepoError("PREMIER_E507", "NUL byte is forbidden inside SQL query text");
    }
    return { text: query, params: extraParams ? rtCopyArray(extraParams) : [] };
  }
  const genuine = readGenuineSqlFragment(query);
  if (genuine) {
    if (extraParams && extraParams.length > 0) {
      throw codedRepoError(
        "PREMIER_E507",
        "Cannot pass a separate parameter array alongside a sql`...` SqlFragment",
      );
    }
    return { text: genuine.text, params: rtCopyArray(genuine.params) };
  }
  throw codedRepoError(
    "PREMIER_E507",
    "SQL query must be a string or a genuine SqlFragment created by sql`...` (forged objects are rejected)",
  );
}

/** Build a split read-only or read-write `SqlClient` backed by `DoStorageAdapter` with full ADR-0017 guards. */
export function createRepoSqlClient(
  storage: DoStorageAdapter,
  mode: "read",
  contract?: RepoColumnContract,
  isActive?: () => boolean,
): ReadOnlySqlClient;
export function createRepoSqlClient(
  storage: DoStorageAdapter,
  mode: "write",
  contract?: RepoColumnContract,
  isActive?: () => boolean,
): SqlClient;
export function createRepoSqlClient(
  storage: DoStorageAdapter,
  mode: "read" | "write",
  contract?: RepoColumnContract,
  isActive?: () => boolean,
): ReadOnlySqlClient | SqlClient {
  const ensureActive = (): void => {
    if (isActive && !isActive()) {
      throw codedRepoError("PREMIER_E303", "Repository SQL handle cannot be used after the repository handler has returned");
    }
  };
  const all = <T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T[] => {
    ensureActive();
    const u = unwrapQuery(query, params);
    assertRepoSqlAllowed(u.text, u.params, mode, contract);
    return storage.all(u.text, u.params) as T[];
  };
  const maybeOne = <T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T | null => {
    ensureActive();
    const u = unwrapQuery(query, params);
    assertRepoSqlAllowed(u.text, u.params, mode, contract);
    const row = storage.get(u.text, u.params);
    return row === undefined ? null : (row as T);
  };
  const one = <T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T => {
    const row = maybeOne<T>(query, params);
    if (row === null) throw new RepoNotFoundError();
    return row;
  };
  if (mode === "read") {
    return rtFreeze({ all, one, maybeOne });
  }
  const run = (query: SqlFragment | string, params?: readonly unknown[]): SqlRunResult => {
    ensureActive();
    const u = unwrapQuery(query, params);
    assertRepoSqlAllowed(u.text, u.params, "write", contract);
    const res = storage.run(u.text, u.params) as { changes?: number; lastInsertRowid?: number | bigint } | undefined;
    return {
      changes: Number(res?.changes ?? 0),
      ...(res?.lastInsertRowid !== undefined ? { lastInsertRowid: res.lastInsertRowid } : {}),
    };
  };
  const returningAll = <T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T[] => {
    ensureActive();
    const u = unwrapQuery(query, params);
    assertRepoSqlAllowed(u.text, u.params, "write", contract);
    return storage.all(u.text, u.params) as T[];
  };
  const returningOne = <T = Record<string, unknown>>(query: SqlFragment | string, params?: readonly unknown[]): T => {
    const rows = returningAll<T>(query, params);
    if (rows.length === 0) throw new RepoNotFoundError();
    return rows[0];
  };
  return rtFreeze({ all, one, maybeOne, run, returningAll, returningOne });
}

/** True iff `fn` is a bound `premier.repo` query or mutation method; snapshots metadata once into a frozen plain object (prevents getter TOCTOU). */
export function getRepoMethodMeta(fn: unknown): RepoMethodMeta | undefined {
  if (typeof fn !== "function") return undefined;
  if (!rtHasOwn(fn, "$premierRepoMethod")) return undefined;
  const raw = (fn as { $premierRepoMethod?: RepoMethodMeta }).$premierRepoMethod;
  if (!raw || typeof raw !== "object") return undefined;
  const repo = rtHasOwn(raw, "repo") ? raw.repo : undefined;
  const method = rtHasOwn(raw, "method") ? raw.method : undefined;
  const kind = rtHasOwn(raw, "kind") ? raw.kind : undefined;
  const signatureHash = rtHasOwn(raw, "signatureHash") ? raw.signatureHash : undefined;
  if (typeof repo !== "string" || typeof method !== "string" || (kind !== "query" && kind !== "mutation") || typeof signatureHash !== "string") {
    return undefined;
  }
  const cols = rtHasOwn(raw, "columns") ? raw.columns : undefined;
  const rawGlobals = rtHasOwn(raw, "cellGlobalTables") && rtIsArray(raw.cellGlobalTables) ? raw.cellGlobalTables : [];
  const rawInputSchema = rtHasOwn(raw, "inputSchema") ? raw.inputSchema : undefined;
  const tenantBound = rtHasOwn(raw, "tenantBound") ? raw.tenantBound !== false : true;
  return rtFreeze(
    rtAssign(rtCreate(null), {
      repo,
      method,
      kind,
      signatureHash,
      tenantBound,
      cellGlobalTables: rtFreeze(rtCopyArray(rawGlobals)),
      ...(rawInputSchema ? { inputSchema: rawInputSchema } : {}),
      ...(cols && typeof cols === "object"
        ? {
            columns: rtFreeze(
              rtAssign(rtCreate(null), {
                ...(rtHasOwn(cols, "reads") && rtIsArray(cols.reads) ? { reads: rtFreeze(rtCopyArray(cols.reads)) } : {}),
                ...(rtHasOwn(cols, "writes") && rtIsArray(cols.writes) ? { writes: rtFreeze(rtCopyArray(cols.writes)) } : {}),
              }),
            ),
          }
        : {}),
    }),
  );
}

/**
 * Registry of host-attached repositories used for pre-transaction signature verification (`PREMIER_E517`, ADR-0017 §2.4).
 * When repositories are registered on the host cell, execution dispatches the host-registered function directly
 * (never trusting a caller-supplied closure that merely copied `$premierRepoMethod`).
 */
export class RepositoryRegistry {
  readonly #repos = new RtMap<string, PremierRepository<any, any>>();
  #strict = false;

  register(repo: PremierRepository<any, any>): void {
    rtMapSet(this.#repos, repo.name, repo);
    this.#strict = true;
  }

  setStrict(strict: boolean): void {
    this.#strict = strict;
  }

  isStrict(): boolean {
    return this.#strict || rtMapSize(this.#repos) > 0;
  }

  hasAny(): boolean {
    return rtMapSize(this.#repos) > 0;
  }

  /**
   * Verify `(repo, method, signatureHash)` against the registered host repository and return the
   * authoritative host-registered method (if any repositories are registered or strict mode is enabled).
   * Throws `PREMIER_E517` on unregistered repo or signature mismatch!
   */
  resolveVerified(meta: RepoMethodMeta): ((ctx: any, ...args: any[]) => unknown) | undefined {
    const hostRepo = rtMapGet(this.#repos, meta.repo);
    if (!hostRepo) {
      if (this.isStrict()) {
        throw codedRepoError("PREMIER_E517", `Repository "${meta.repo}" is not registered on this cell`);
      }
      return undefined;
    }
    const bag = meta.kind === "query" ? hostRepo.queries : hostRepo.mutations;
    const hostFn = rtHasOwn(bag, meta.method) ? bag[meta.method] : undefined;
    const hostMeta = getRepoMethodMeta(hostFn);
    if (!hostMeta || typeof hostFn !== "function") {
      throw codedRepoError("PREMIER_E517", `Repository method "${meta.repo}.${meta.method}" (${meta.kind}) is not registered on this cell`);
    }
    if (hostMeta.signatureHash !== meta.signatureHash) {
      throw codedRepoError(
        "PREMIER_E517",
        `Repository signature mismatch for "${meta.repo}.${meta.method}": expected ${hostMeta.signatureHash}, got ${meta.signatureHash}`,
      );
    }
    return hostFn as (ctx: any, ...args: any[]) => unknown;
  }

  verifySignature(meta: RepoMethodMeta): void {
    this.resolveVerified(meta);
  }
}

/** Measure exact UTF-8 byte footprint of arguments (handles BigInt, Uint8Array, Date, cycles without swallowing errors). */
function estimateUtf8PayloadBytes(value: unknown, seen = new RtSet<object>(), depth = 0): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "string") return rtUtf8ByteLength(value) + 2;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (typeof value === "bigint") return rtBigIntToString(value).length + 2;
  if (rtIsView(value)) return rtViewByteLength(value) + 8;
  const abLen = rtArrayBufferByteLength(value);
  if (abLen !== null) return abLen + 8;
  if (rtIsDate(value)) return 26;
  if (typeof value === "object") {
    if (depth > 64) return REPO_LIMITS.maxPayloadBytes + 1;
    if (rtSetHas(seen, value)) return 8;
    rtSetAdd(seen, value);
    let total = 2;
    if (rtIsArray(value)) {
      for (let i = 0; i < value.length; i++) {
        total += estimateUtf8PayloadBytes(value[i], seen, depth + 1) + 1;
        if (total > REPO_LIMITS.maxPayloadBytes) return total;
      }
      return total;
    }
    let isMap = false;
    try {
      rtMapSize(value as ReadonlyMap<unknown, unknown>);
      isMap = true;
    } catch {}
    if (isMap) {
      rtMapForEach(value as ReadonlyMap<unknown, unknown>, (mv, mk) => {
        if (total <= REPO_LIMITS.maxPayloadBytes) {
          total += estimateUtf8PayloadBytes(mk, seen, depth + 1) + estimateUtf8PayloadBytes(mv, seen, depth + 1) + 2;
        }
      });
      if (total > REPO_LIMITS.maxPayloadBytes) return total;
    } else {
      let isSet = false;
      try {
        rtSetSize(value as ReadonlySet<unknown>);
        isSet = true;
      } catch {}
      if (isSet) {
        rtSetForEach(value as ReadonlySet<unknown>, (sv) => {
          if (total <= REPO_LIMITS.maxPayloadBytes) {
            total += estimateUtf8PayloadBytes(sv, seen, depth + 1) + 1;
          }
        });
        if (total > REPO_LIMITS.maxPayloadBytes) return total;
      }
    }
    const entries = rtEntries(value);
    for (let i = 0; i < entries.length; i++) {
      const pair = entries[i];
      total += rtUtf8ByteLength(pair[0]) + 3 + estimateUtf8PayloadBytes(pair[1], seen, depth + 1);
      if (total > REPO_LIMITS.maxPayloadBytes) return total;
    }
    return total;
  }
  return 8;
}

export interface ResolvedRepoCall {
  readonly hostFn: Function;
  readonly effectiveMeta: RepoMethodMeta;
  readonly validatedArgs: readonly unknown[];
}

function validateRepoCallCore(
  meta: RepoMethodMeta,
  args: readonly unknown[],
  registry: RepositoryRegistry,
  expectedKind: "query" | "mutation",
): { resolved: ((ctx: any, ...args: any[]) => unknown) | undefined; effectiveMeta: RepoMethodMeta; outArgs: unknown[] } {
  if (meta.kind !== expectedKind) {
    throw codedRepoError(
      expectedKind === "query" ? "PREMIER_E505" : "PREMIER_E517",
      `Cannot invoke repo ${meta.kind} "${meta.repo}.${meta.method}" via ctx.${expectedKind === "query" ? "query" : "mutate"}`,
    );
  }
  const resolved = registry.resolveVerified(meta);
  const effectiveMeta = resolved ? (getRepoMethodMeta(resolved) ?? meta) : meta;
  const outArgs = rtCopyArray(args);
  if (rtHasOwn(effectiveMeta, "inputSchema") && effectiveMeta.inputSchema) {
    const target = outArgs.length === 0 ? undefined : outArgs.length === 1 ? outArgs[0] : outArgs;
    const res = effectiveMeta.inputSchema["~standard"].validate(target);
    if (res && typeof (res as PromiseLike<unknown>).then === "function") {
      throw codedRepoError("PREMIER_E504", `Repository inputSchema for "${effectiveMeta.repo}.${effectiveMeta.method}" must validate synchronously`);
    }
    const syncRes = res as { value?: unknown; issues?: readonly { message: string }[] };
    if (syncRes.issues && syncRes.issues.length > 0) {
      let msg = "";
      for (let i = 0; i < syncRes.issues.length; i++) msg += (i > 0 ? "; " : "") + syncRes.issues[i].message;
      throw rtAssign(new Error(`PREMIER_E_VALIDATION: ${msg}`), { code: "PREMIER_E_VALIDATION", issues: syncRes.issues });
    }
    if (outArgs.length <= 1) rtDefineProp(outArgs, 0, { value: syncRes.value, writable: true, enumerable: true, configurable: true });
  }
  if (estimateUtf8PayloadBytes(outArgs) > REPO_LIMITS.maxPayloadBytes) {
    throw codedRepoError("PREMIER_E515", `Repository arguments for "${effectiveMeta.repo}.${effectiveMeta.method}" exceed 8 MiB DO SQLite row limit`);
  }
  return { resolved, effectiveMeta, outArgs };
}

/**
 * Single-shot resolution + pre-transaction validation (0 SQL writes):
 * snapshots `$premierRepoMethod` once, calls `registry.resolveVerified` once, validates `inputSchema`
 * and 8 MiB UTF-8 byte cap against the authoritative resolved `hostFn` (zero TOCTOU).
 */
export function resolveAndValidateRepoCall(
  fn: unknown,
  args: readonly unknown[],
  registry: RepositoryRegistry,
  expectedKind: "query" | "mutation",
): ResolvedRepoCall {
  const meta = getRepoMethodMeta(fn);
  if (!meta) {
    throw codedRepoError(
      "PREMIER_E517",
      expectedKind === "query"
        ? "ctx.query / ctx.queryLive requires a premier.repo query method"
        : "Expected a premier.repo mutation method",
    );
  }
  const { resolved, effectiveMeta, outArgs } = validateRepoCallCore(meta, args, registry, expectedKind);
  return rtFreeze({ hostFn: (resolved ?? fn) as Function, effectiveMeta, validatedArgs: rtFreeze(outArgs) });
}

/** Pre-transaction validation (0 SQL writes): signature check, Standard Schema input validation, and 8 MiB UTF-8 byte cap. */
export function preValidateRepoCall(
  meta: RepoMethodMeta,
  args: readonly unknown[],
  registry: RepositoryRegistry,
  expectedKind: "query" | "mutation",
): unknown[] {
  return validateRepoCallCore(meta, args, registry, expectedKind).outArgs;
}

/** Execute a bound repo query synchronously inside a read-only SQL/Drizzle sandbox (single-shot resolveVerified). */
export function executeRepoQuery(
  fn: BoundRepoQuery<any[], any>,
  args: readonly unknown[],
  env: {
    storage: DoStorageAdapter;
    registry: RepositoryRegistry;
    tenantId: string;
    cellId: string;
    nowMs: number;
    drizzleRead?: PremierDrizzleReadDb;
  },
): unknown {
  const { hostFn, effectiveMeta, validatedArgs } = resolveAndValidateRepoCall(fn, args, env.registry, "query");
  let active = true;
  const isActive = () => active;
  const ctx: ReadRepoContext = rtFreeze({
    tenantId: env.tenantId,
    cellId: env.cellId,
    nowMs: env.nowMs,
    sql: createRepoSqlClient(env.storage, "read", effectiveMeta.columns, isActive),
    ...(env.drizzleRead ? { db: wrapRevocableDrizzle(env.drizzleRead as unknown as object, "read", isActive) as unknown as PremierDrizzleReadDb } : {}),
  });
  try {
    return invokeRepoHandler(hostFn, ctx, validatedArgs);
  } finally {
    active = false;
  }
}

/** Execute a pre-resolved, pre-validated repo mutation synchronously inside an active `transactionSync` (zero TOCTOU). */
export function executeResolvedRepoMutation(
  resolved: ResolvedRepoCall,
  env: {
    storage: DoStorageAdapter;
    tenantId: string;
    cellId: string;
    nowMs: number;
    drizzleWrite?: PremierDrizzleWriteDb;
    enqueueOutbox?: WriteRepoContext["enqueueOutbox"];
  },
): unknown {
  let active = true;
  const isActive = () => active;
  const ctx: WriteRepoContext = rtFreeze({
    tenantId: env.tenantId,
    cellId: env.cellId,
    nowMs: env.nowMs,
    sql: createRepoSqlClient(env.storage, "write", resolved.effectiveMeta.columns, isActive),
    ...(env.drizzleWrite ? { db: wrapRevocableDrizzle(env.drizzleWrite as unknown as object, "write", isActive) as unknown as PremierDrizzleWriteDb } : {}),
    ...(env.enqueueOutbox ? { enqueueOutbox: env.enqueueOutbox } : {}),
  });
  try {
    return invokeRepoHandler(resolved.hostFn, ctx, resolved.validatedArgs);
  } finally {
    active = false;
  }
}

/** Execute a bound repo mutation synchronously inside an active `transactionSync` (single-shot resolveVerified). */
export function executeRepoMutation(
  fn: BoundRepoMutation<any[], any>,
  args: readonly unknown[],
  env: {
    storage: DoStorageAdapter;
    registry: RepositoryRegistry;
    tenantId: string;
    cellId: string;
    nowMs: number;
    drizzleWrite?: PremierDrizzleWriteDb;
    enqueueOutbox?: WriteRepoContext["enqueueOutbox"];
  },
): unknown {
  const resolved = resolveAndValidateRepoCall(fn, args, env.registry, "mutation");
  return executeResolvedRepoMutation(resolved, env);
}

/**
 * Two-Tier Rollback classifier (ADR-0017 §2.4):
 * - Intentional `DomainRollbackError` / `RepoNotFoundError` / `SQLITE_CONSTRAINT_*` -> rolls back `transactionSync`
 *   AND is journaled as a deterministic FAILED step so `try/catch` replays without re-running the failed mutation.
 * - Transient storage errors (`SQLITE_BUSY`, `SQLITE_LOCKED`, `SQLITE_IOERR`) -> rolls back and is NOT journaled so retry/backoff retries.
 */
export function isIntentionalDomainRollback(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (rtIsProtoOf(DOMAIN_ROLLBACK_PROTO, err)) return true;
  if (rtHasOwn(err, "$premierDomainRollback") && (err as { $premierDomainRollback?: unknown }).$premierDomainRollback === true) {
    return true;
  }
  const code = rtHasOwn(err, "code") && typeof (err as { code?: unknown }).code === "string" ? rtStrToLower((err as { code: string }).code) : "";
  const errstr = rtHasOwn(err, "errstr") && typeof (err as { errstr?: unknown }).errstr === "string" ? rtStrToLower((err as { errstr: string }).errstr) : "";
  const msg = rtHasOwn(err, "message") && typeof (err as { message?: unknown }).message === "string" ? rtStrToLower((err as { message: string }).message) : "";
  return rtStrStartsWith(code, "sqlite_constraint") || rtStrIncludes(errstr, "constraint failed") || rtStrIncludes(msg, "constraint failed");
}

export function isTransientStorageError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = rtHasOwn(err, "code") && typeof (err as { code?: unknown }).code === "string" ? rtStrToLower((err as { code: string }).code) : "";
  const msg = rtHasOwn(err, "message") && typeof (err as { message?: unknown }).message === "string" ? rtStrToLower((err as { message: string }).message) : "";
  return (
    rtStrStartsWith(code, "sqlite_busy") ||
    rtStrStartsWith(code, "sqlite_locked") ||
    rtStrStartsWith(code, "sqlite_ioerr") ||
    rtStrStartsWith(code, "transient_storage") ||
    rtStrIncludes(msg, "database is locked") ||
    rtStrIncludes(msg, "sqlite_busy")
  );
}

export { DomainRollbackError, RepoNotFoundError };
