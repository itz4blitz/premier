// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/core - Zero-dependency decorator-free TypeScript API & Secret<T> / DurableOp guards (ADR-0004, ADR-0013, ADR-0016)

export {
  createPremierSchema,
  UnsupportedJsonSchemaTypeError,
  type JsonSchemaTarget,
  type PremierSchema,
  type SchemaNode,
  type SchemaPropNode,
  type StandardJSONSchemaOptions,
  type StandardJSONSchemaV1,
  type StandardSchemaIssue,
  type StandardSchemaResult,
  type StandardSchemaV1,
} from "./schema.ts";
import { createPremierSchema, type PremierSchema, type SchemaNode, type StandardSchemaV1 } from "./schema.ts";
export {
  computeMigrationChainChecksum,
  defineAppMigrations,
  defineRepository,
  DomainRollbackError,
  fromDrizzleMigrations,
  isSqlFragment,
  readGenuineSqlFragment,
  REPO_LIMITS,
  RepoNotFoundError,
  sha256HexSync,
  sql,
  type AppMigrationInput,
  type BoundRepoMutation,
  type BoundRepoQuery,
  type CompiledAppMigration,
  type DrizzleLikeDb,
  type DrizzleMigrationBundle,
  type PremierDrizzleReadDb,
  type PremierDrizzleWriteDb,
  type PremierRepository,
  type ReadOnlySqlClient,
  type ReadRepoContext,
  type RepoColumnContract,
  type RepoDefinitionInput,
  type RepoMethodDescriptor,
  type RepoMethodMeta,
  type RepoMutationHandler,
  type RepoMutationSpec,
  type RepoQueryHandler,
  type RepoQuerySpec,
  type SqlClient,
  type SqlFragment,
  type SqlRunResult,
  type SyncValue,
  type WriteRepoContext,
} from "./repo.ts";
import {
  defineAppMigrations,
  defineRepository,
  fromDrizzleMigrations,
  type BoundRepoMutation,
  type BoundRepoQuery,
} from "./repo.ts";

export const PREMIER_WIRE: unique symbol = Symbol.for("premier.wire") as never;
export const PREMIER_DURABLE_OP: unique symbol = Symbol.for("premier.durable.op") as never;
/** Same symbol as `CDE_TAG` in @premierdev/cde: the codec writes a CBOR tag only for objects with a method under it, which data cannot carry. */
export const PREMIER_CDE_TAG: unique symbol = Symbol.for("premier.cde.tag") as never;
/**
 * A method the runtime puts on the durable `ctx` under this symbol. A helper outside `ctx` that builds a DurableOp
 * (`durableGenerate`) hands it over, so an operation created but never awaited is reported like a `ctx.*` one.
 */
export const PREMIER_TRACK_OP: unique symbol = Symbol.for("premier.track.op") as never;
declare const __durable: unique symbol;
declare const __durableOnly: unique symbol;
const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

export interface DurablePromise<T> {
  readonly [__durable]: T;
  then(onfulfilled: (value: T) => unknown, __guard: typeof __durableOnly): never;
}

export interface DurableStepContext {
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  readonly secret: (ref: SecretRef) => Secret<string>;
  readonly traceparent?: string;
}

export interface OutboxEnqueueInput {
  idempotencyKey: string;
  targetKind: "cell_rpc" | "child_start" | "child_cancel" | "registry_sync" | "webhook" | "container" | "event";
  targetRef: string;
  payload: unknown;
  maxAttempts?: number;
  availableAtMs?: number;
}

/** The cell's SQLite database as a `ctx.mutate` callback gets it. */
export interface MutateDb {
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): unknown;
  get(sql: string, params?: unknown[]): Record<string, unknown> | undefined;
  all(sql: string, params?: unknown[]): Record<string, unknown>[];
  /** Co-transactional ADR-0010 outbox insert committed in the same SQLite transaction as the domain write. */
  enqueueOutbox?(item: OutboxEnqueueInput): void;
}

/** What a compensation (a step's `compensate`, or an `onRollback` handler) gets as its last argument. */
export interface CompensationContext {
  secret: (ref: SecretRef) => Secret<string>;
  /** Stable across re-runs of the same compensation: it runs at least once, and again after a crash. */
  idempotencyKey: string;
  /** The cell's own tables; Premier's internal `_premier_*` tables are refused. */
  storage: MutateDb;
  /** True when there is no stored step result, including an opted-in ambiguous timeout. */
  resultUnavailable?: true;
}

/**
 * Inside `ctx.all`, `ctx.allSettled`, `ctx.race`, `ctx.any` and `ctx.map`, durable waits (`sleep`, `waitEvent`, and
 * `step` retry backoffs) park on durable child fibers and survive evictions; only `continueAsNew` is refused inside a
 * branch (`PREMIER_E_CONTINUE_AS_NEW_IN_BRANCH`).
 */
export interface DurableContext {
  /** Checkpoint a bounded read against a named, host-registered tenant index. */
  search(label: string, request: WorkflowSearchRequest): DurablePromise<WorkflowSearchHit[]>;
  step<T>(label: string, fn: (stepCtx: DurableStepContext) => Promise<T> | T): DurablePromise<T>;
  step<T>(
    label: string,
    opts: {
      run: (stepCtx: DurableStepContext) => Promise<T> | T;
      /**
       * Runs at least once on rollback. Retries receive the same compensation idempotency key.
       * If the result could not be stored or a timeout was ambiguous, `result` is undefined and
       * `ctx.resultUnavailable` is true. Capture a stable provider lookup key before starting the step.
       */
      compensate?: (result: T | undefined, ctx: CompensationContext) => unknown;
      /** A failed attempt is retried up to `maxAttempts` in total, each after a durable wait of `backoffMs` (default: at once). */
      retry?: { maxAttempts?: number; backoffMs?: number };
      /** Handed to `run` as `idempotencyKey` in place of the key derived from the step's position. */
      idempotencyKey?: string;
      /** 1-phase fast path for retry-safe/idempotent read steps: skips pre-IO PENDING commit (ADR-0015 §2.1). */
      idempotent?: boolean;
      /**
       * Record a provisional undo before dispatch. After a crash, cancellation, timeout or lost
       * connection the undo may receive no receipt. Mark other unknown outcomes with
       * `ambiguous: true` on the thrown error and look up the original request before reversing it.
       */
      compensateOnAmbiguousTimeout?: boolean;
    },
  ): DurablePromise<T>;
  /** Journaled deterministic repository read cached in `_premier_steps` (ADR-0017 §2.1). */
  query<A extends unknown[], T>(label: string, fn: BoundRepoQuery<A, T>, ...args: A): DurablePromise<T>;
  /** Opt-in live uncached read-only repository query for polling loops (ADR-0017 §2.1). */
  queryLive<A extends unknown[], T>(fn: BoundRepoQuery<A, T>, ...args: A): DurablePromise<T>;
  /** `db` reaches the cell's own tables only: SQL naming a `_premier_*` table throws PREMIER_E_INTERNAL_TABLE_ACCESS. */
  mutate<T, A = undefined>(label: string, fn: (db: MutateDb, args: A) => T, args?: A): DurablePromise<T>;
  mutate<A extends unknown[], T>(label: string, fn: BoundRepoMutation<A, T>, ...args: A): DurablePromise<T>;
  /** Execute multiple repository mutations atomically inside ONE Phase 3 `transactionSync()` (ADR-0017 §2.1). */
  mutateBatch<T extends readonly unknown[] = unknown[]>(
    label: string,
    ops: readonly { readonly fn: BoundRepoMutation<any[], any> | ((db: MutateDb, args?: any) => any); readonly args?: readonly unknown[] | unknown }[],
  ): DurablePromise<T>;
  /**
   * Registers an undo that runs if the execution rolls back (it fails or is cancelled), newest first. `fn` gets `args`
   * and a CompensationContext; without `fn`, the runtime handler named `onRollback:<label>` runs.
   */
  onRollback<A = unknown>(label: string, fn?: (args: A, ctx: CompensationContext) => unknown, args?: A): void;
  /** A durable timer: `duration` is milliseconds or `"<n>ms|s|m|h|d"`, finite and not negative. `jitterPct` (0..1) adds deterministic jitter. */
  sleep(label: string, duration: string | number, opts?: { jitterPct?: number }): DurablePromise<void>;
  /** Park until a UTC instant, given as a Date or epoch milliseconds. Past deadlines are already due. */
  sleepUntil(label: string, deadline: number | Date): DurablePromise<void>;
  /**
   * Parks until `eventName` is delivered (an event that came earlier is taken at once). With `timeout` (0 included)
   * it throws PREMIER_E_WAIT_TIMEOUT once that much time has passed. Allowed at root and inside structured combinators.
   */
  waitEvent<T = unknown>(label: string, eventName: string, opts?: { timeout?: string | number }): DurablePromise<T>;
  /** Use the same name for the checkpoint and event. */
  waitEvent<T = unknown>(name: string, opts?: { timeout?: string | number }): DurablePromise<T>;
  now(): DurablePromise<number>;
  random(): number;
  uuid(): string;
  secret(keyName: string): SecretRef;
  all<const T extends readonly unknown[]>(ops: { readonly [K in keyof T]: DurablePromise<T[K]> }): DurablePromise<{ -readonly [K in keyof T]: T[K] }>;
  all<T>(ops: readonly DurablePromise<T>[]): DurablePromise<T[]>;
  allSettled<const T extends readonly unknown[]>(ops: { readonly [K in keyof T]: DurablePromise<T[K]> }): DurablePromise<{ -readonly [K in keyof T]: PromiseSettledResult<T[K]> }>;
  allSettled<T>(ops: readonly DurablePromise<T>[]): DurablePromise<PromiseSettledResult<T>[]>;
  race<T>(ops: readonly DurablePromise<T>[]): DurablePromise<T>;
  any<T>(ops: readonly DurablePromise<T>[]): DurablePromise<T>;
  /** `items` must be an array and `concurrency` (default 4) a finite number of at least 1. */
  map<T, R>(items: readonly T[], fn: (item: T, index: number) => DurablePromise<R>, opts?: { concurrency?: number; onError?: "fail-fast" }): DurablePromise<R[]>;
  map<T, R>(items: readonly T[], fn: (item: T, index: number) => DurablePromise<R>, opts: { concurrency?: number; onError: "collect" }): DurablePromise<PromiseSettledResult<R>[]>;
  /** Durable retry supervisor: runs `fn(attempt)` under a fresh child fiber namespace per attempt with deterministic backoff. */
  retry<T>(
    policy: {
      maxAttempts: number;
      backoffMs?: number;
      maxBackoffMs?: number;
      backoffMultiplier?: number;
      jitterPct?: number;
      retryIf?: (error: unknown) => boolean;
    },
    fn: (attempt: number) => DurablePromise<T>,
  ): DurablePromise<T>;
  continueAsNew(nextInput: unknown, opts?: ContinueAsNewOptions): DurablePromise<never>;
}

export type WorkflowSearchRequest = {
  index: string;
  limit: number;
  mode?: "any" | "all";
  modelId?: string;
} & ({ query: string; embedding?: readonly number[] } | { query?: string; embedding: readonly number[] });

export interface WorkflowSearchHit {
  docId: number;
  score: number;
  document: Record<string, string | null>;
}

export interface ContinueAsNewOptions {
  /** Commit Gen `g` compensations (transitioning them to REAPING) instead of failing with PendingCompensationsError. */
  commitCompensations?: boolean;
  /** Optional agent transcript / summary to scrub, compress, encrypt, and archive to R2 before Phase-2 CAS swap. */
  archiveTranscript?: unknown;
  /** Optional Standard Schema (`~standard.validate`) validating `nextInput` before rollover. */
  inputSchema?: StandardSchemaV1<unknown, unknown>;
}

export class PendingCompensationsError extends Error {
  readonly code = "PREMIER_E_PENDING_COMPENSATIONS" as const;
  constructor(message = "PendingCompensationsError: cannot continueAsNew with active compensations") {
    super(message);
    this.name = "PendingCompensationsError";
  }
}

export class ContinuationLoopError extends Error {
  readonly code = "PREMIER_E_CONTINUATION_LOOP" as const;
  constructor(message = "ContinuationLoopError: continuation loop circuit breaker tripped") {
    super(message);
    this.name = "ContinuationLoopError";
  }
}

export class IllegalStateError extends Error {
  readonly code = "PREMIER_E_ILLEGAL_STATE" as const;
  constructor(message = "IllegalStateError: illegal operation during continueAsNew unwind") {
    super(message);
    this.name = "IllegalStateError";
  }
}

export class PremierUncompiledFrameError extends Error {
  readonly code = "PREMIER_E_UNCOMPILED_FRAME" as const;
  constructor(message = "DurableOp awaited outside a compiled Premier durable frame") {
    super(message);
    this.name = "PremierUncompiledFrameError";
  }
}

export class Secret<T extends string | Uint8Array = string> {
  declare readonly [PREMIER_WIRE]: true;
  #value: T;
  constructor(rawValue: T) {
    if (rawValue === undefined || rawValue === null) {
      throw new TypeError("Secret value must be defined");
    }
    this.#value = rawValue;
    Object.freeze(this);
  }
  expose(_reason?: string): T {
    return this.#value;
  }
  toJSON(): "[REDACTED:Secret]" {
    return "[REDACTED:Secret]";
  }
  toString(): "[REDACTED:Secret]" {
    return "[REDACTED:Secret]";
  }
  valueOf(): "[REDACTED:Secret]" {
    return "[REDACTED:Secret]";
  }
  [Symbol.toPrimitive](): "[REDACTED:Secret]" {
    return "[REDACTED:Secret]";
  }
  [INSPECT_CUSTOM](): "[REDACTED:Secret]" {
    return "[REDACTED:Secret]";
  }
}

Object.defineProperty(Secret.prototype, PREMIER_WIRE, {
  value: true,
  writable: false,
  configurable: false,
  enumerable: false,
});
Object.freeze(Secret.prototype);
Object.freeze(Secret);

export class SecretRef {
  readonly keyName: string;
  constructor(keyName: string) {
    if (typeof keyName !== "string" || keyName.length === 0) {
      throw new TypeError("SecretRef requires a non-empty keyName");
    }
    this.keyName = keyName;
    Object.freeze(this);
  }
  [PREMIER_CDE_TAG](): [number, unknown] {
    return [40965, { keyName: this.keyName }];
  }
}
Object.freeze(SecretRef.prototype);

export class SealedRef<T = unknown> {
  declare readonly __phantom?: T;
  readonly token: string;
  constructor(token: string) {
    if (typeof token !== "string" || token.length === 0) {
      throw new TypeError("SealedRef requires a non-empty token");
    }
    this.token = token;
    Object.freeze(this);
  }
  [PREMIER_CDE_TAG](): [number, unknown] {
    return [40964, { token: this.token }];
  }
}
Object.freeze(SealedRef.prototype);

export class DurableOp<T = unknown> implements DurablePromise<T> {
  readonly [PREMIER_DURABLE_OP] = true as const;
  declare readonly [__durable]: T;
  readonly kind: string;
  readonly payload: unknown;
  constructor(kind: string, payload: unknown) {
    this.kind = kind;
    this.payload = payload;
    Object.freeze(this);
  }
  then(_onfulfilled: (value: T) => unknown, _guard: typeof __durableOnly): never {
    throw new PremierUncompiledFrameError(
      `DurableOp(${this.kind}) was passed to native Promise/await outside a compiled Premier state machine`,
    );
  }
}
Object.freeze(DurableOp.prototype);

export interface RegisteredErrorConstructor {
  readonly premierErrorCode: string;
  new (message: string, options?: ErrorOptions): Error & { readonly code: string };
}

const REGISTERED_ERRORS = new Map<string, RegisteredErrorConstructor>();

export function createRegisteredError(name: string, code: string = name): RegisteredErrorConstructor {
  const existing = REGISTERED_ERRORS.get(code);
  if (existing) {
    if (existing.name !== name) {
      console.warn(`Premier: error code "${code}" is already registered as "${existing.name}"; keeping existing registration`);
    }
    return existing;
  }
  class PremierRegisteredError extends Error {
    static readonly premierErrorCode = code;
    readonly code = code;
    constructor(message: string, options?: ErrorOptions) {
      super(message, options);
      this.name = name;
    }
  }
  Object.defineProperty(PremierRegisteredError, "name", { value: name });
  REGISTERED_ERRORS.set(code, PremierRegisteredError);
  return PremierRegisteredError;
}

export function getRegisteredError(code: string): RegisteredErrorConstructor | undefined {
  return REGISTERED_ERRORS.get(code);
}

/** True iff `err` is an instance of a public error registered via `premier.error(...)`. */
export function isRegisteredError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== "string") return false;
  const ctor = REGISTERED_ERRORS.get(code);
  return ctor !== undefined && err instanceof ctor;
}

export interface CoercedCause {
  name: string;
  message: string;
  code?: string;
  status?: number;
  cause?: CoercedCause;
  errors?: CoercedCause[];
}

export function coerceErrorCause(
  err: unknown,
  depth = 0,
  opts: { seen?: WeakSet<object>; scrub?: (s: string) => string } = {},
): CoercedCause | undefined {
  const seen = opts.seen ?? new WeakSet<object>();
  const scrub = opts.scrub ?? ((s: string) => s);
  const go = (x: unknown, d: number): CoercedCause | undefined => {
    if (x == null || d >= 5) return undefined;
    if (typeof x === "object") {
      if (seen.has(x)) return { name: "CircularError", message: "[Circular]" };
      seen.add(x);
    }
    // A thrown value can be anything: a getter or toString that throws must not take the recording down with it.
    try {
      const e = x as Record<string, unknown>;
      const out: CoercedCause = {
        name: typeof e.name === "string" ? scrub(e.name) : "Error",
        message: scrub(typeof e.message === "string" ? e.message : String(x)),
      };
      if (typeof e.code === "string") out.code = scrub(e.code);
      if (typeof e.status === "number") out.status = e.status;
      if (d + 1 < 5 && e.cause !== undefined) {
        const c = go(e.cause, d + 1);
        if (c) out.cause = c;
      }
      if (d + 1 < 5 && Array.isArray(e.errors)) {
        out.errors = e.errors
          .slice(0, 8)
          .map((sub) => go(sub, d + 1))
          .filter((v): v is CoercedCause => v !== undefined);
      }
      return out;
    } catch {
      return { name: "Error", message: "[unprintable]" };
    }
  };
  return go(err, depth);
}

function workflow<I, O>(
  config: { name: string; jurisdiction?: "global" | "eu" | "fedramp" },
  handler: (ctx: DurableContext, input: I) => Promise<O>,
) {
  return Object.freeze({ $kind: "premier.durable" as const, config, handler });
}

function durableFn<A extends unknown[], O>(
  name: string,
  handler: (ctx: DurableContext, ...args: A) => Promise<O>,
) {
  const call = (_ctx: DurableContext, ..._args: A): DurablePromise<O> => {
    throw new PremierUncompiledFrameError(`Compile durable function "${name}" before calling it`);
  };
  Object.defineProperty(call, "name", { value: name });
  return Object.freeze(Object.assign(call, { $kind: "premier.durable.fn" as const, handler }));
}

const durable = /* @__PURE__ */ Object.assign(workflow, { fn: durableFn });

export type ScheduleOverlapPolicy = "skip" | "bufferOne" | "cancelOther" | "allowAll";
export type ScheduleDstGapPolicy = "shiftForward" | "skip";

export interface ScheduleConfig {
  name: string;
  target: string;
  cron?: string;
  every?: string | number;
  tz?: string;
  defaults?: {
    overlapPolicy?: ScheduleOverlapPolicy;
    catchupWindow?: string | number;
    jitterPct?: number;
    dstGapPolicy?: ScheduleDstGapPolicy;
  };
  placement?: "tenant-cell" | { poolShards: number };
}

export interface ScheduleDefinition {
  readonly $kind: "premier.schedule";
  readonly config: ScheduleConfig;
}

export interface LimiterConfig {
  name: string;
  strategy: "concurrency" | "rateLimit" | "fairQueue";
  scope?: "entity" | "sharded";
  shards?: number;
  maxConcurrent?: number;
  leaseTtl?: string | number;
  heartbeatEvery?: string | number;
  limit?: number;
  window?: string | number;
  burst?: number;
  durability?: "exact" | "soft";
}

export interface LimiterDefinition {
  readonly $kind: "premier.limiter";
  readonly config: LimiterConfig;
}

export interface UpgradeLensConfig {
  /** Durable workflow name this lens applies to (optional when supplied to `registerUpgradeLens(lens, workflowName)`). */
  readonly workflow?: string;
  /** Previous build `replayPlanHash` (or `frameHash` for lockfile matching). */
  readonly from: string;
  /** Target build `replayPlanHash` (or `frameHash` for lockfile matching). */
  readonly to: string;
  /** Optional 1:1 injective checkpoint label remap (`oldLabel -> newLabel`) for Class B relabeling. */
  readonly labelMap?: Readonly<Record<string, string>>;
  /** Optional explicit PC remap (`oldPc -> newPc`) for READY frames without an active `wait_label`. */
  readonly pcMap?: Readonly<Record<number, number>>;
  /** Expand-and-Contract lifecycle phase recorded in `types.lock`. */
  readonly phase?: "expand" | "dual" | "contract";
}

export interface UpgradeLensMeta {
  readonly label: string | null;
  readonly pc: number;
  readonly from: string;
  readonly to: string;
}

export interface UpgradeLensDefinition<O = Record<string, unknown>, N = Record<string, unknown>> {
  readonly $kind: "premier.upgrade";
  readonly config: UpgradeLensConfig;
  readonly lens: (oldState: O, meta: UpgradeLensMeta) => N;
}

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly longRunningHint?: boolean;
}

export interface McpToolDefinition<I = any, O = any> {
  readonly description?: string;
  readonly inputSchema?: StandardSchemaV1<I, I> & {
    readonly "~standard": StandardSchemaV1<I, I>["~standard"] & {
      readonly jsonSchema?: {
        readonly input?: (opts: { readonly target: "draft-2020-12" | "draft-07" | "openapi-3.0" }) => Record<string, unknown>;
      };
    };
  };
  /** Explicit TypeScript parameter signature override for Code Mode `premier.d.ts`. */
  readonly tsSignature?: string;
  readonly requiredScopes?: readonly string[];
  readonly tags?: readonly string[];
  readonly annotations?: McpToolAnnotations;
  readonly handler: (args: I, ctx: { tenantId: string; principalId: string; scopes: readonly string[]; sealedRef?: SealedRef<unknown> }) => O | Promise<O>;
}

export interface McpAuthConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly scopesSupported?: readonly string[];
}

export interface McpServerConfig {
  readonly name: string;
  readonly version?: string;
  readonly mountPath?: string;
  readonly auth?: McpAuthConfig;
  readonly tools: Readonly<Record<string, McpToolDefinition>>;
  /** `"direct"` | `"codemode"` | `"auto"` (default `"auto"`: switches to Code Mode when tools >= 16). */
  readonly mode?: "direct" | "codemode" | "auto";
}

export interface McpServerDefinition {
  readonly $kind: "premier.mcp";
  readonly config: McpServerConfig;
}

export interface UploadPolicy {
  readonly name: string;
  readonly maxBytes: number;
  readonly allowedMime: readonly string[];
  readonly visibility?: "private" | "public";
  readonly quarantine?: boolean;
}

export function defineUploadPolicy<const T extends UploadPolicy>(config: T): Readonly<T> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(config.name) || !Number.isSafeInteger(config.maxBytes) ||
      config.maxBytes < 1 || config.maxBytes > 5 * 1024 ** 3 || !Array.isArray(config.allowedMime) ||
      !config.allowedMime.length || config.allowedMime.some(m => !["image/png","image/jpeg","image/webp","image/gif","application/pdf","video/mp4"].includes(m))) {
    throw new TypeError("PREMIER_E315: invalid upload limit, name or unsupported MIME type");
  }
  return Object.freeze({ ...config, allowedMime: Object.freeze([...config.allowedMime]) });
}

export const premier = /* @__PURE__ */ Object.freeze({
  upload: /* @__PURE__ */ Object.freeze({ policy: defineUploadPolicy }),
  durable,
  cell<T>(config: { name: string; jurisdiction?: "global" | "eu" | "fedramp" }, definition: T) {
    return Object.freeze({ $kind: "premier.cell" as const, config, definition });
  },
  worker<T>(config: { name: string }, handler: T) {
    return Object.freeze({ $kind: "premier.worker" as const, config, handler });
  },
  schedule(config: ScheduleConfig): ScheduleDefinition {
    return Object.freeze({ $kind: "premier.schedule" as const, config });
  },
  limiter(config: LimiterConfig): LimiterDefinition {
    return Object.freeze({ $kind: "premier.limiter" as const, config });
  },
  mcp(config: McpServerConfig): McpServerDefinition {
    return Object.freeze({ $kind: "premier.mcp" as const, config });
  },
  upgrade<O = Record<string, unknown>, N = Record<string, unknown>>(
    config: UpgradeLensConfig,
    lens: (oldState: O, meta: UpgradeLensMeta) => N,
  ): UpgradeLensDefinition<O, N> {
    return Object.freeze({ $kind: "premier.upgrade" as const, config, lens });
  },
  /**
   * Dual `StandardSchemaV1` & `StandardJSONSchemaV1` factory (ADR-0006 §2.3).
   * `premier-compile` lowers `premier.schema<MyType>()` by injecting its static `SchemaNode` descriptor;
   * callers may also pass an explicit `SchemaNode` at runtime.
   */
  schema<T = unknown>(descriptor?: SchemaNode): PremierSchema<T, T> {
    if (!descriptor) {
      throw Object.assign(
        new Error("premier.schema<T>() requires compilation by premier-compile or an explicit SchemaNode descriptor"),
        { code: "PREMIER_E_SCHEMA_UNCOMPILED" },
      );
    }
    return createPremierSchema<T>(descriptor);
  },
  repo: defineRepository,
  migrations: /* @__PURE__ */ Object.freeze({
    define: defineAppMigrations,
    fromDrizzle: fromDrizzleMigrations,
  }),
  error: createRegisteredError,
});
