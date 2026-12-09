// SPDX-License-Identifier: MIT OR Apache-2.0
export declare const PREMIER_WIRE: unique symbol;
export declare const PREMIER_DURABLE_OP: unique symbol;
declare const __durable: unique symbol;
declare const __durableOnly: unique symbol;

/**
 * Unwraps cleanly under TypeScript `Awaited<T>` (checks arg 0 only),
 * yet is NOT assignable to `PromiseLike<T>` (arg 1 is required & unforgeable).
 */
export interface DurablePromise<T> {
  readonly [__durable]: T;
  then(onfulfilled: (value: T) => unknown, __guard: typeof __durableOnly): never;
}

export declare class PremierUncompiledFrameError extends Error {
  readonly code: "PREMIER_E_UNCOMPILED_FRAME";
  constructor(message?: string);
}

export declare class Secret<T extends string | Uint8Array = string> {
  readonly [PREMIER_WIRE]: true;
  constructor(rawValue: T);
  expose(reason?: string): T;
  toJSON(): "[REDACTED:Secret]";
  toString(): "[REDACTED:Secret]";
  valueOf(): "[REDACTED:Secret]";
  [Symbol.toPrimitive](): "[REDACTED:Secret]";
}

export declare class SecretRef {
  readonly keyName: string;
  constructor(keyName: string);
}

export interface SealedRef<T = unknown> {
  readonly $tag: 40964;
  readonly token: string;
  readonly __phantom?: T;
}

export declare class DurableOp<T = unknown> implements DurablePromise<T> {
  readonly [PREMIER_DURABLE_OP]: true;
  readonly [__durable]: T;
  readonly kind: string;
  readonly payload: unknown;
  constructor(kind: string, payload: unknown);
  then(onfulfilled: (value: T) => unknown, __guard: typeof __durableOnly): never;
}

export interface DurableStepContext {
  readonly idempotencyKey: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export interface DurableContext {
  step<T>(label: string, fn: (stepCtx: DurableStepContext) => Promise<T> | T): DurablePromise<T>;
  step<T>(
    label: string,
    opts: {
      run: (stepCtx: DurableStepContext) => Promise<T> | T;
      compensate?: (result: T) => Promise<void> | void;
      retry?: { maxAttempts?: number; backoffMs?: number };
      timeoutMs?: number;
      idempotencyKey?: string;
    },
  ): DurablePromise<T>;
  onRollback(fn: () => Promise<void> | void): void;
  sleep(label: string, duration: string | number): DurablePromise<void>;
  waitEvent<T = unknown>(label: string, eventName: string, opts?: { timeout?: string | number }): DurablePromise<T>;
  now(): DurablePromise<number>;
  random(): number;
  uuid(): string;
  secret(keyName: string): SecretRef;
  continueAsNew(nextInput: unknown): DurablePromise<never>;
}

export interface RegisteredErrorConstructor {
  readonly premierErrorCode: string;
  new (message: string, options?: ErrorOptions): Error & { readonly code: string };
}

export declare function createRegisteredError(name: string, code: string): RegisteredErrorConstructor;
export declare function getRegisteredError(code: string): RegisteredErrorConstructor | undefined;

export declare const premier: {
  readonly durable: {
    <I, O>(
      config: { name: string; jurisdiction?: "global" | "eu" | "fedramp" },
      handler: (ctx: DurableContext, input: I) => Promise<O>,
    ): { readonly $kind: "premier.durable"; readonly config: unknown; readonly handler: unknown };
    readonly fn: <A extends unknown[], O>(
      name: string,
      handler: (ctx: DurableContext, ...args: A) => Promise<O>,
    ) => { readonly $kind: "premier.durable.fn"; readonly name: string; readonly handler: unknown };
  };
  cell<T>(config: { name: string; jurisdiction?: "global" | "eu" | "fedramp" }, definition: T): { readonly $kind: "premier.cell"; readonly config: unknown; readonly definition: T };
  worker<T>(config: { name: string }, handler: T): { readonly $kind: "premier.worker"; readonly config: unknown; readonly handler: T };
  upgrade<O, N>(config: { from: string; to: string }, lens: (oldState: O) => N): { readonly $kind: "premier.upgrade"; readonly config: unknown; readonly lens: (oldState: O) => N };
  error: typeof createRegisteredError;
};
