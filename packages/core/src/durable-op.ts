// SPDX-License-Identifier: MIT OR Apache-2.0
// Shared with the compact worker without loading the authoring and repository APIs.
export const PREMIER_DURABLE_OP: unique symbol = Symbol.for("premier.durable.op") as never;
declare const __durable: unique symbol;
declare const __durableOnly: unique symbol;

export interface DurablePromise<T> {
  readonly [__durable]: T;
  then(onfulfilled: (value: T) => unknown, __guard: typeof __durableOnly): never;
}

export class PremierUncompiledFrameError extends Error {
  readonly code = "PREMIER_E_UNCOMPILED_FRAME" as const;
  constructor(message = "DurableOp awaited outside a compiled Premier durable frame") {
    super(message);
    this.name = "PremierUncompiledFrameError";
  }
}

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
