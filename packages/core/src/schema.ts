// SPDX-License-Identifier: MIT OR Apache-2.0
// Dual Standard Schema v1.1 (`StandardSchemaV1` + `StandardJSONSchemaV1`) zero-eval runtime engine (ADR-0006 §2.3).

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output };
  };
}

export type JsonSchemaTarget = "draft-2020-12" | "draft-07" | "openapi-3.0" | (string & {});

export interface StandardJSONSchemaOptions {
  readonly target: JsonSchemaTarget;
  readonly libraryOptions?: Record<string, unknown>;
}

export interface StandardJSONSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema: {
      readonly input: (options: StandardJSONSchemaOptions) => Record<string, unknown>;
      readonly output: (options: StandardJSONSchemaOptions) => Record<string, unknown>;
    };
    readonly types?: { readonly input: Input; readonly output: Output };
  };
}

export interface PremierSchema<Input = unknown, Output = Input>
  extends StandardSchemaV1<Input, Output>,
    StandardJSONSchemaV1<Input, Output> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "premier";
    readonly validate: (value: unknown) => StandardSchemaResult<Output>;
    readonly jsonSchema: {
      readonly input: (options: StandardJSONSchemaOptions) => Record<string, unknown>;
      readonly output: (options: StandardJSONSchemaOptions) => Record<string, unknown>;
    };
    readonly types?: { readonly input: Input; readonly output: Output };
  };
}

export class UnsupportedJsonSchemaTypeError extends Error {
  readonly code = "PREMIER_E_UNSUPPORTED_JSON_SCHEMA_TYPE";
  readonly typeKind: string;
  constructor(typeKind: string) {
    super(`Type "${typeKind}" cannot be represented in JSON Schema (Standard JSON Schema v1.1)`);
    this.name = "UnsupportedJsonSchemaTypeError";
    this.typeKind = typeKind;
  }
}

export interface SchemaPropNode {
  readonly n: string;
  readonly o?: boolean;
  readonly s: SchemaNode;
  readonly d?: string;
}

export interface SchemaDefs {
  readonly [id: string]: SchemaNode;
}

interface SchemaNodeBase {
  readonly d?: string;
  readonly defs?: SchemaDefs;
}

export type SchemaNode =
  | (SchemaNodeBase & { readonly k: "null" | "undefined" | "boolean" | "bigint" | "date" | "url" | "bytes" | "regexp" | "rpcStub" | "function" | "unknown" })
  | (SchemaNodeBase & { readonly k: "string"; readonly minLength?: number; readonly maxLength?: number; readonly pattern?: string; readonly email?: boolean })
  | (SchemaNodeBase & { readonly k: "number"; readonly int?: boolean; readonly min?: number; readonly max?: number })
  | (SchemaNodeBase & { readonly k: "literal"; readonly v: string | number | boolean })
  | (SchemaNodeBase & { readonly k: "bigintLiteral"; readonly v: string })
  | (SchemaNodeBase & { readonly k: "ref"; readonly id: string })
  | (SchemaNodeBase & { readonly k: "array"; readonly e: SchemaNode })
  | (SchemaNodeBase & { readonly k: "tuple"; readonly e: readonly SchemaNode[] })
  | (SchemaNodeBase & { readonly k: "object"; readonly p: readonly SchemaPropNode[]; readonly a?: SchemaNode; readonly exact?: boolean })
  | (SchemaNodeBase & { readonly k: "union"; readonly m: readonly SchemaNode[] })
  | (SchemaNodeBase & { readonly k: "intersection"; readonly m: readonly SchemaNode[] })
  | (SchemaNodeBase & { readonly k: "map"; readonly key: SchemaNode; readonly val: SchemaNode })
  | (SchemaNodeBase & { readonly k: "set"; readonly e: SchemaNode });

const SUPPORTED_TARGETS = new Set(["draft-2020-12", "draft-07", "openapi-3.0"]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UNSAFE_URL_SCHEMES = new Set(["javascript:", "vbscript:"]);
const MAX_VALIDATION_DEPTH = 128;

function parseStrictIsoDate(raw: string): Date | null {
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Reject impossible calendar dates like 2026-02-30 or 2026-04-31.
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() + 1 !== month ||
    calCheck.getUTCDate() !== day
  ) {
    return null;
  }
  if (m[4] !== undefined) {
    const h = Number(m[4]);
    const min = Number(m[5]);
    const sec = Number(m[6]);
    if (h > 23 || min > 59 || sec > 59) return null;
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  return new Date(ms);
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const bin = atob(raw);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function resolveRef(node: SchemaNode, defs: SchemaDefs | undefined): SchemaNode | undefined {
  let cur: SchemaNode | undefined = node;
  let hops = 0;
  while (cur && cur.k === "ref") {
    if (!defs || !Object.prototype.hasOwnProperty.call(defs, cur.id) || ++hops > 32) return undefined;
    cur = defs[cur.id];
  }
  return cur;
}

function acceptsUndefined(node: SchemaNode, defs: SchemaDefs | undefined): boolean {
  const resolved = resolveRef(node, defs);
  if (!resolved) return false;
  if (resolved.k === "undefined" || resolved.k === "unknown") return true;
  if (resolved.k === "union") return resolved.m.some((m) => acceptsUndefined(m, defs));
  return false;
}

function assertAcyclic(value: unknown, seen: Set<object>, path: PropertyKey[], issues: StandardSchemaIssue[]): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) {
    issues.push({ message: "PREMIER_E_CYCLIC_WIRE: cyclic object graphs are forbidden on wire boundaries", path: [...path] });
    return false;
  }
  return true;
}

function checkUnknownAcyclic(value: unknown, seen: Set<object>, path: PropertyKey[], issues: StandardSchemaIssue[], depth: number): boolean {
  if (value === null || typeof value !== "object") return true;
  if (depth > MAX_VALIDATION_DEPTH) {
    issues.push({ message: `Maximum validation depth (${MAX_VALIDATION_DEPTH}) exceeded`, path: [...path] });
    return false;
  }
  if (!assertAcyclic(value, seen, path, issues)) return false;
  seen.add(value);
  let ok = true;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      path.push(i);
      if (!checkUnknownAcyclic(value[i], seen, path, issues, depth + 1)) {
        ok = false;
        path.pop();
        break;
      }
      path.pop();
    }
  } else if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      if (!checkUnknownAcyclic(k, seen, path, issues, depth + 1) || !checkUnknownAcyclic(v, seen, path, issues, depth + 1)) {
        ok = false;
        break;
      }
    }
  } else if (value instanceof Set) {
    for (const v of value.values()) {
      if (!checkUnknownAcyclic(v, seen, path, issues, depth + 1)) {
        ok = false;
        break;
      }
    }
  } else {
    for (const k of Object.keys(value)) {
      path.push(k);
      if (!checkUnknownAcyclic((value as Record<string, unknown>)[k], seen, path, issues, depth + 1)) {
        ok = false;
        path.pop();
        break;
      }
      path.pop();
    }
  }
  seen.delete(value);
  return ok;
}

interface ValidationOutcome {
  ok: boolean;
  value: unknown;
}

const SCALAR_KINDS = new Set([
  "literal",
  "bigintLiteral",
  "null",
  "undefined",
  "boolean",
  "string",
  "number",
  "bigint",
  "date",
  "url",
  "bytes",
  "regexp",
  "function",
]);

type ValidationMemo = WeakMap<object, Map<SchemaNode, ValidationOutcome>>;

function validateNode(
  node: SchemaNode,
  value: unknown,
  path: PropertyKey[],
  issues: StandardSchemaIssue[],
  seen: Set<object>,
  defs: SchemaDefs | undefined,
  depth: number,
  extraAllowedKeys?: Set<string>,
  memo?: ValidationMemo,
  failFast = false,
): ValidationOutcome {
  if (depth > MAX_VALIDATION_DEPTH) {
    issues.push({ message: `Maximum validation depth (${MAX_VALIDATION_DEPTH}) exceeded`, path: [...path] });
    return { ok: false, value };
  }
  const canMemo = memo !== undefined && value !== null && typeof value === "object" && !extraAllowedKeys && !seen.has(value);
  if (canMemo) {
    const cached = memo.get(value)?.get(node);
    if (cached && (cached.ok || failFast)) return cached;
  }
  const activeDefs = node.defs ?? defs;
  const issueStart = issues.length;
  const finish = (res: ValidationOutcome): ValidationOutcome => {
    if (canMemo) {
      // Only memoize results that did not fail due to depth cap or cycle detection.
      const depthOrCycle =
        !res.ok &&
        issues.slice(issueStart).some((iss) => iss.message.includes("Maximum validation depth") || iss.message.includes("PREMIER_E_CYCLIC_WIRE"));
      if (!depthOrCycle) {
        let byNode = memo.get(value);
        if (!byNode) {
          byNode = new Map();
          memo.set(value, byNode);
        }
        byNode.set(node, res);
      }
    }
    return res;
  };
  switch (node.k) {
    case "ref": {
      if (!activeDefs || !Object.prototype.hasOwnProperty.call(activeDefs, node.id)) {
        issues.push({ message: `Unresolved schema reference "${node.id}"`, path: [...path] });
        return { ok: false, value };
      }
      return finish(validateNode(activeDefs[node.id], value, path, issues, seen, activeDefs, depth + 1, extraAllowedKeys, memo, failFast));
    }
    case "unknown": {
      const ok = checkUnknownAcyclic(value, seen, path, issues, depth);
      return { ok, value };
    }
    case "null":
      if (value !== null) {
        issues.push({ message: "Expected null", path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "undefined":
      if (value !== undefined) {
        issues.push({ message: "Expected undefined", path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "boolean":
      if (typeof value !== "boolean") {
        issues.push({ message: `Expected boolean, got ${typeof value}`, path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "string":
      if (typeof value !== "string") {
        issues.push({ message: `Expected string, got ${typeof value}`, path: [...path] });
        return { ok: false, value };
      }
      if (node.minLength !== undefined && value.length < node.minLength) {
        issues.push({ message: `String length must be >= ${node.minLength}`, path: [...path] });
        return { ok: false, value };
      }
      if (node.maxLength !== undefined && value.length > node.maxLength) {
        issues.push({ message: `String length must be <= ${node.maxLength}`, path: [...path] });
        return { ok: false, value };
      }
      if (node.email && !EMAIL_RE.test(value)) {
        issues.push({ message: "Expected a valid email address", path: [...path] });
        return { ok: false, value };
      }
      if (node.pattern !== undefined && !new RegExp(node.pattern).test(value)) {
        issues.push({ message: `String does not match pattern ${node.pattern}`, path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push({ message: `Expected finite number, got ${typeof value === "number" ? String(value) : typeof value}`, path: [...path] });
        return { ok: false, value };
      }
      if (node.int && !Number.isInteger(value)) {
        issues.push({ message: "Expected integer", path: [...path] });
        return { ok: false, value };
      }
      if (node.min !== undefined && value < node.min) {
        issues.push({ message: `Number must be >= ${node.min}`, path: [...path] });
        return { ok: false, value };
      }
      if (node.max !== undefined && value > node.max) {
        issues.push({ message: `Number must be <= ${node.max}`, path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "bigint":
      if (typeof value !== "bigint") {
        issues.push({ message: `Expected bigint, got ${typeof value}`, path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "bigintLiteral":
      if (typeof value !== "bigint" || value !== BigInt(node.v)) {
        issues.push({ message: `Expected bigint literal ${node.v}n`, path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "literal":
      if (value !== node.v) {
        issues.push({ message: `Expected literal ${JSON.stringify(node.v)}`, path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "date":
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
          issues.push({ message: "Expected valid Date", path: [...path] });
          return { ok: false, value };
        }
        return { ok: true, value };
      }
      if (typeof value === "string") {
        const parsed = parseStrictIsoDate(value);
        if (parsed) return { ok: true, value: parsed };
      }
      issues.push({ message: "Expected Date or valid ISO-8601 date-time string", path: [...path] });
      return { ok: false, value };
    case "url":
      if (value instanceof URL) {
        if (UNSAFE_URL_SCHEMES.has(value.protocol.toLowerCase())) {
          issues.push({ message: `Disallowed URL protocol "${value.protocol}"`, path: [...path] });
          return { ok: false, value };
        }
        return { ok: true, value };
      }
      if (typeof value === "string") {
        try {
          const parsed = new URL(value);
          if (UNSAFE_URL_SCHEMES.has(parsed.protocol.toLowerCase())) {
            issues.push({ message: `Disallowed URL protocol "${parsed.protocol}"`, path: [...path] });
            return { ok: false, value };
          }
          return { ok: true, value: parsed };
        } catch {
          // fall through
        }
      }
      issues.push({ message: "Expected URL or valid URI string", path: [...path] });
      return { ok: false, value };
    case "bytes":
      if (value instanceof Uint8Array) return { ok: true, value };
      if (value instanceof ArrayBuffer) return { ok: true, value: new Uint8Array(value) };
      if (typeof value === "string" && BASE64_RE.test(value)) {
        return { ok: true, value: decodeBase64ToBytes(value) };
      }
      issues.push({ message: "Expected Uint8Array, ArrayBuffer, or base64 string", path: [...path] });
      return { ok: false, value };
    case "regexp":
      if (!(value instanceof RegExp)) {
        issues.push({ message: "Expected RegExp", path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "rpcStub":
      if (value === null || (typeof value !== "object" && typeof value !== "function")) {
        issues.push({ message: "Expected RpcStub/RpcTarget object", path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "function":
      if (typeof value !== "function") {
        issues.push({ message: "Expected function", path: [...path] });
        return { ok: false, value };
      }
      return { ok: true, value };
    case "array": {
      if (!Array.isArray(value)) {
        issues.push({ message: "Expected array", path: [...path] });
        return { ok: false, value };
      }
      if (!assertAcyclic(value, seen, path, issues)) return { ok: false, value };
      seen.add(value);
      let ok = true;
      let changed = false;
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        path.push(i);
        const r = validateNode(node.e, value[i], path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast);
        if (!r.ok) {
          ok = false;
          if (failFast) {
            path.pop();
            seen.delete(value);
            return finish({ ok: false, value });
          }
        }
        if (r.value !== value[i]) changed = true;
        out[i] = r.value;
        path.pop();
      }
      seen.delete(value);
      return finish({ ok, value: changed ? out : value });
    }
    case "tuple": {
      if (!Array.isArray(value)) {
        issues.push({ message: `Expected tuple of length ${node.e.length}`, path: [...path] });
        return { ok: false, value };
      }
      // Compute min required length: trailing elements that accept `undefined` (from TS `[A, B?]`) are optional.
      let minLen = node.e.length;
      while (minLen > 0 && acceptsUndefined(node.e[minLen - 1], activeDefs)) minLen--;
      if (value.length < minLen || value.length > node.e.length) {
        const expected = minLen === node.e.length ? `${node.e.length}` : `${minLen}..${node.e.length}`;
        issues.push({ message: `Expected tuple of length ${expected}`, path: [...path] });
        return { ok: false, value };
      }
      if (!assertAcyclic(value, seen, path, issues)) return { ok: false, value };
      seen.add(value);
      let ok = true;
      let changed = false;
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        path.push(i);
        const r = validateNode(node.e[i], value[i], path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast);
        if (!r.ok) {
          ok = false;
          if (failFast) {
            path.pop();
            seen.delete(value);
            return finish({ ok: false, value });
          }
        }
        if (r.value !== value[i]) changed = true;
        out[i] = r.value;
        path.pop();
      }
      seen.delete(value);
      return finish({ ok, value: changed ? out : value });
    }
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        issues.push({ message: "Expected object", path: [...path] });
        return { ok: false, value };
      }
      if (!assertAcyclic(value, seen, path, issues)) return { ok: false, value };
      seen.add(value);
      const rec = value as Record<string, unknown>;
      const known = new Set<string>();
      let ok = true;
      let changed = false;
      const updates: Array<[string, unknown]> = [];
      // Pass 1: check required presence + scalar/literal properties FIRST so discriminated unions
      // fail in O(1) before ever recursing into nested `kids: N[]` subtrees (eliminates exponential union blowup)!
      const deferredProps: SchemaPropNode[] = [];
      for (const prop of node.p) {
        known.add(prop.n);
        const hasOwn = Object.prototype.hasOwnProperty.call(rec, prop.n);
        if (!hasOwn) {
          if (!prop.o) {
            issues.push({ message: `Missing required property "${prop.n}"`, path: [...path, prop.n] });
            ok = false;
            if (failFast) {
              seen.delete(value);
              return finish({ ok: false, value });
            }
          }
          continue;
        }
        const propVal = rec[prop.n];
        if (propVal === undefined && prop.o) continue;
        if (SCALAR_KINDS.has(prop.s.k)) {
          path.push(prop.n);
          const r = validateNode(prop.s, propVal, path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast);
          path.pop();
          if (!r.ok) {
            ok = false;
            if (failFast) {
              seen.delete(value);
              return finish({ ok: false, value });
            }
          }
          if (r.value !== propVal) {
            changed = true;
            updates.push([prop.n, r.value]);
          }
        } else {
          deferredProps.push(prop);
        }
      }
      // Pass 2: validate composite / recursive properties only after all scalar discriminators pass.
      for (const prop of deferredProps) {
        const propVal = rec[prop.n];
        path.push(prop.n);
        const r = validateNode(prop.s, propVal, path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast);
        path.pop();
        if (!r.ok) {
          ok = false;
          if (failFast) {
            seen.delete(value);
            return finish({ ok: false, value });
          }
        }
        if (r.value !== propVal) {
          changed = true;
          updates.push([prop.n, r.value]);
        }
      }
      if (node.a) {
        for (const k of Object.keys(rec)) {
          if (known.has(k)) continue;
          path.push(k);
          const r = validateNode(node.a, rec[k], path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast);
          path.pop();
          if (!r.ok) {
            ok = false;
            if (failFast) {
              seen.delete(value);
              return finish({ ok: false, value });
            }
          }
          if (r.value !== rec[k]) {
            changed = true;
            updates.push([k, r.value]);
          }
        }
      } else if (node.exact) {
        for (const k of Object.keys(rec)) {
          if (!known.has(k) && !extraAllowedKeys?.has(k)) {
            issues.push({ message: `Unexpected property "${k}"`, path: [...path, k] });
            ok = false;
            if (failFast) {
              seen.delete(value);
              return finish({ ok: false, value });
            }
          }
        }
      }
      seen.delete(value);
      if (!changed) return finish({ ok, value });
      const cloned: Record<string, unknown> = { ...rec };
      for (const [k, v] of updates) {
        Object.defineProperty(cloned, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
      return finish({ ok, value: cloned });
    }
    case "map": {
      if (!(value instanceof Map)) {
        issues.push({ message: "Expected Map", path: [...path] });
        return { ok: false, value };
      }
      if (!assertAcyclic(value, seen, path, issues)) return { ok: false, value };
      seen.add(value);
      let ok = true;
      let idx = 0;
      for (const [k, v] of value.entries()) {
        path.push(idx);
        if (!validateNode(node.key, k, path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast).ok) ok = false;
        if (!validateNode(node.val, v, path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast).ok) ok = false;
        path.pop();
        idx++;
      }
      seen.delete(value);
      return finish({ ok, value });
    }
    case "set": {
      if (!(value instanceof Set)) {
        issues.push({ message: "Expected Set", path: [...path] });
        return { ok: false, value };
      }
      if (!assertAcyclic(value, seen, path, issues)) return { ok: false, value };
      seen.add(value);
      let ok = true;
      let idx = 0;
      for (const v of value.values()) {
        path.push(idx);
        if (!validateNode(node.e, v, path, issues, seen, activeDefs, depth + 1, undefined, memo, failFast).ok) ok = false;
        path.pop();
        idx++;
      }
      seen.delete(value);
      return finish({ ok, value });
    }
    case "union": {
      for (const member of node.m) {
        const trialIssues: StandardSchemaIssue[] = [];
        const r = validateNode(member, value, path, trialIssues, new Set(seen), activeDefs, depth + 1, extraAllowedKeys, memo, true);
        if (r.ok && trialIssues.length === 0) return finish(r);
      }
      issues.push({ message: "Value does not match any union variant", path: [...path] });
      return finish({ ok: false, value });
    }
    case "intersection": {
      // Collect union of all known keys across `object` members so intersecting two `exact` objects works cleanly!
      const mergedKeys = new Set<string>(extraAllowedKeys);
      for (const member of node.m) {
        const resolved = resolveRef(member, activeDefs);
        if (resolved && resolved.k === "object") {
          for (const prop of resolved.p) mergedKeys.add(prop.n);
        }
      }
      let ok = true;
      let curVal = value;
      for (const member of node.m) {
        const r = validateNode(member, curVal, path, issues, seen, activeDefs, depth + 1, mergedKeys, memo, failFast);
        if (!r.ok) ok = false;
        curVal = r.value;
      }
      return finish({ ok, value: curVal });
    }
  }
}

function refPointer(id: string, target: "draft-2020-12" | "draft-07" | "openapi-3.0"): string {
  if (target === "draft-2020-12") return `#/$defs/${id}`;
  if (target === "draft-07") return `#/definitions/${id}`;
  return `#/components/schemas/${id}`;
}

function nodeToJsonSchema(
  node: SchemaNode,
  target: "draft-2020-12" | "draft-07" | "openapi-3.0",
  defs: SchemaDefs | undefined,
  usedDefs: Set<string>,
): Record<string, unknown> {
  const desc = node.d ? { description: node.d } : {};
  const activeDefs = node.defs ?? defs;
  switch (node.k) {
    case "ref":
      usedDefs.add(node.id);
      return { $ref: refPointer(node.id, target), ...desc };
    case "unknown":
      return { ...desc };
    case "null":
      return target === "openapi-3.0" ? { nullable: true, ...desc } : { type: "null", ...desc };
    case "undefined":
      return target === "openapi-3.0" ? { nullable: true, ...desc } : { type: "null", ...desc };
    case "boolean":
      return { type: "boolean", ...desc };
    case "string": {
      const s: Record<string, unknown> = { type: "string", ...desc };
      if (node.minLength !== undefined) s.minLength = node.minLength;
      if (node.maxLength !== undefined) s.maxLength = node.maxLength;
      if (node.pattern !== undefined) s.pattern = node.pattern;
      if (node.email) s.format = "email";
      return s;
    }
    case "number": {
      const s: Record<string, unknown> = { type: node.int ? "integer" : "number", ...desc };
      if (node.min !== undefined) s.minimum = node.min;
      if (node.max !== undefined) s.maximum = node.max;
      return s;
    }
    case "literal":
      if (target === "openapi-3.0") {
        return { type: typeof node.v, enum: [node.v], ...desc };
      }
      return { const: node.v, ...desc };
    case "date":
      return { type: "string", format: "date-time", ...desc };
    case "url":
      return { type: "string", format: "uri", ...desc };
    case "bytes":
      return target === "openapi-3.0"
        ? { type: "string", format: "byte", ...desc }
        : { type: "string", contentEncoding: "base64", ...desc };
    case "bigint":
    case "bigintLiteral":
    case "regexp":
    case "map":
    case "set":
    case "rpcStub":
    case "function":
      throw new UnsupportedJsonSchemaTypeError(node.k === "bigintLiteral" ? "bigint" : node.k);
    case "array":
      return { type: "array", items: nodeToJsonSchema(node.e, target, activeDefs, usedDefs), ...desc };
    case "tuple": {
      let minLen = node.e.length;
      while (minLen > 0 && acceptsUndefined(node.e[minLen - 1], activeDefs)) minLen--;
      const items = node.e.map((e) => nodeToJsonSchema(e, target, activeDefs, usedDefs));
      if (target === "draft-2020-12") {
        return { type: "array", prefixItems: items, minItems: minLen, maxItems: items.length, items: false, ...desc };
      }
      if (target === "draft-07") {
        return { type: "array", items, minItems: minLen, maxItems: items.length, additionalItems: false, ...desc };
      }
      return { type: "array", minItems: minLen, maxItems: items.length, items: items.length === 1 ? items[0] : { anyOf: items }, ...desc };
    }
    case "object": {
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const prop of node.p) {
        const sub = nodeToJsonSchema(prop.s, target, activeDefs, usedDefs);
        if (prop.d) sub.description = prop.d;
        properties[prop.n] = sub;
        if (!prop.o) required.push(prop.n);
      }
      const obj: Record<string, unknown> = { type: "object", properties, ...desc };
      if (required.length > 0) obj.required = required;
      if (node.a) obj.additionalProperties = nodeToJsonSchema(node.a, target, activeDefs, usedDefs);
      else if (node.exact) obj.additionalProperties = false;
      return obj;
    }
    case "union": {
      const nonNull = node.m.filter((m) => m.k !== "null" && m.k !== "undefined");
      const hasNull = nonNull.length < node.m.length;
      if (target === "openapi-3.0" && hasNull) {
        if (nonNull.length === 1) {
          const single = nodeToJsonSchema(nonNull[0], target, activeDefs, usedDefs);
          // OpenAPI 3.0 forbids sibling keywords next to `$ref`; wrap `$ref` in `allOf`.
          if ("$ref" in single) return { allOf: [single], nullable: true, ...desc };
          return { ...single, nullable: true, ...desc };
        }
        if (nonNull.length > 1) {
          return { anyOf: nonNull.map((m) => nodeToJsonSchema(m, target, activeDefs, usedDefs)), nullable: true, ...desc };
        }
      }
      if (node.m.every((m) => m.k === "literal")) {
        const vals = node.m.map((m) => (m as { v: string | number | boolean }).v);
        const firstType = typeof vals[0];
        const sameType = vals.every((v) => typeof v === firstType);
        return sameType ? { type: firstType, enum: vals, ...desc } : { enum: vals, ...desc };
      }
      return { anyOf: node.m.map((m) => nodeToJsonSchema(m, target, activeDefs, usedDefs)), ...desc };
    }
    case "intersection":
      return { allOf: node.m.map((m) => nodeToJsonSchema(m, target, activeDefs, usedDefs)), ...desc };
  }
}

function buildJsonSchema(node: SchemaNode, options: StandardJSONSchemaOptions): Record<string, unknown> {
  if (!options || !SUPPORTED_TARGETS.has(options.target)) {
    throw new Error(`Unsupported JSON Schema target "${String(options?.target)}". Expected "draft-2020-12", "draft-07", or "openapi-3.0".`);
  }
  const target = options.target as "draft-2020-12" | "draft-07" | "openapi-3.0";
  const defs = node.defs;
  const usedDefs = new Set<string>();
  const body = nodeToJsonSchema(node, target, defs, usedDefs);
  const emittedDefs: Record<string, unknown> = {};
  if (defs) {
    const processed = new Set<string>();
    while (usedDefs.size > processed.size) {
      for (const id of [...usedDefs]) {
        if (processed.has(id)) continue;
        processed.add(id);
        if (Object.prototype.hasOwnProperty.call(defs, id)) {
          emittedDefs[id] = nodeToJsonSchema(defs[id], target, defs, usedDefs);
        }
      }
    }
  }
  const hasDefs = Object.keys(emittedDefs).length > 0;
  if (target === "draft-2020-12") {
    return { $schema: "https://json-schema.org/draft/2020-12/schema", ...body, ...(hasDefs ? { $defs: emittedDefs } : {}) };
  }
  if (target === "draft-07") {
    return { $schema: "http://json-schema.org/draft-07/schema#", ...body, ...(hasDefs ? { definitions: emittedDefs } : {}) };
  }
  return { ...body, ...(hasDefs ? { components: { schemas: emittedDefs } } : {}) };
}

/**
 * Construct a zero-`eval`, zero-dependency dual `StandardSchemaV1` & `StandardJSONSchemaV1` validator
 * from a static `SchemaNode` descriptor (either authored directly or emitted by `premier-compile`
 * for `premier.schema<T>()`).
 */
export function createPremierSchema<T = unknown>(node: SchemaNode): PremierSchema<T, T> {
  const jsonSchema = {
    input: (options: StandardJSONSchemaOptions) => buildJsonSchema(node, options),
    output: (options: StandardJSONSchemaOptions) => buildJsonSchema(node, options),
  };
  return {
    "~standard": {
      version: 1,
      vendor: "premier",
      validate(value: unknown): StandardSchemaResult<T> {
        const issues: StandardSchemaIssue[] = [];
        const res = validateNode(node, value, [], issues, new Set(), node.defs, 0, undefined, new WeakMap(), false);
        if (!res.ok || issues.length > 0) return { issues };
        return { value: res.value as T };
      },
      jsonSchema,
    },
  };
}
