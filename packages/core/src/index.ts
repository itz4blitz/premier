// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/core - Zero-dependency decorator-free TypeScript API & Secret<T> / DurableOp guards (ADR-0004, ADR-0013, ADR-0016)

export const PREMIER_WIRE: unique symbol = Symbol.for("premier.wire") as never;
export const PREMIER_DURABLE_OP: unique symbol = Symbol.for("premier.durable.op") as never;
/** Same symbol as `CDE_TAG` in @premierdev/cde: the codec writes a CBOR tag only for objects with a method under it, which data cannot carry. */
export const PREMIER_CDE_TAG: unique symbol = Symbol.for("premier.cde.tag") as never;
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
}

/** The cell's SQLite database as a `ctx.mutate` callback gets it. */
export interface MutateDb {
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): unknown;
  get(sql: string, params?: unknown[]): Record<string, unknown> | undefined;
  all(sql: string, params?: unknown[]): Record<string, unknown>[];
}

export interface DurableContext {
  step<T>(label: string, fn: (stepCtx: DurableStepContext) => Promise<T> | T): DurablePromise<T>;
  step<T>(
    label: string,
    opts: {
      run: (stepCtx: DurableStepContext) => Promise<T> | T;
      // Runs at least once: after a crash it runs again, with the same idempotencyKey. What it returns is ignored.
      // `resultUnavailable` is true when `run` finished but its result could not be stored: `result` is then undefined.
      compensate?: (result: T, ctx: { secret: (ref: SecretRef) => Secret<string>; idempotencyKey: string; resultUnavailable?: true }) => unknown;
      /** A failed attempt is retried up to `maxAttempts` in total, each after a durable wait of `backoffMs` (default: at once). */
      retry?: { maxAttempts?: number; backoffMs?: number };
      /** Handed to `run` as `idempotencyKey` in place of the key derived from the step's position. */
      idempotencyKey?: string;
    },
  ): DurablePromise<T>;
  mutate<T, A = undefined>(label: string, fn: (db: MutateDb, args: A) => T, args?: A): DurablePromise<T>;
  onRollback(label: string, fn?: (...args: unknown[]) => unknown, args?: unknown): void;
  sleep(label: string, duration: string | number): DurablePromise<void>;
  waitEvent<T = unknown>(label: string, eventName: string, opts?: { timeout?: string | number }): DurablePromise<T>;
  now(): DurablePromise<number>;
  random(): number;
  uuid(): string;
  secret(keyName: string): SecretRef;
  all<T>(ops: readonly DurablePromise<T>[]): DurablePromise<T[]>;
  race<T>(ops: readonly DurablePromise<T>[]): DurablePromise<T>;
  map<T, R>(items: readonly T[], fn: (item: T, index: number) => DurablePromise<R>, opts?: { concurrency?: number }): DurablePromise<R[]>;
  continueAsNew(nextInput: unknown): DurablePromise<never>;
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
  if (existing) return existing;
  class PremierRegisteredError extends Error {
    static readonly premierErrorCode = code;
    readonly code = code;
    constructor(message: string, options?: ErrorOptions) {
      super(message, options);
      this.name = name;
    }
  }
  REGISTERED_ERRORS.set(code, PremierRegisteredError);
  return PremierRegisteredError;
}

export function getRegisteredError(code: string): RegisteredErrorConstructor | undefined {
  return REGISTERED_ERRORS.get(code);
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

function durable<I, O>(
  config: { name: string; jurisdiction?: "global" | "eu" | "fedramp" },
  handler: (ctx: DurableContext, input: I) => Promise<O>,
) {
  return Object.freeze({ $kind: "premier.durable" as const, config, handler });
}

durable.fn = function durableFn<A extends unknown[], O>(
  name: string,
  handler: (ctx: DurableContext, ...args: A) => Promise<O>,
) {
  return Object.freeze({ $kind: "premier.durable.fn" as const, name, handler });
};

export const premier = Object.freeze({
  durable,
  cell<T>(config: { name: string; jurisdiction?: "global" | "eu" | "fedramp" }, definition: T) {
    return Object.freeze({ $kind: "premier.cell" as const, config, definition });
  },
  worker<T>(config: { name: string }, handler: T) {
    return Object.freeze({ $kind: "premier.worker" as const, config, handler });
  },
  upgrade<O, N>(config: { from: string; to: string }, lens: (oldState: O) => N) {
    return Object.freeze({ $kind: "premier.upgrade" as const, config, lens });
  },
  error: createRegisteredError,
});
