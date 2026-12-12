// SPDX-License-Identifier: MIT OR Apache-2.0
import type { StandardSchemaV1 } from "./index.ts";

export const invoke = Symbol("validated method");

export function redact() {
  const error = new Error("Request refused");
  delete error.stack;
  return error;
}

export interface CapnWebMethod {
  readonly [invoke]: (input: unknown, beforeInvoke?: () => Promise<void>) => Promise<unknown>;
}

export async function parse<T>(schema: StandardSchemaV1<T>, arg: unknown): Promise<T> {
  // Keep live RPC capabilities out of the durable application and its replies.
  if (schema?.["~standard"]?.version !== 1) throw new Error("Invalid schema");
  const result = await schema["~standard"].validate(structuredClone(arg));
  if (!result || typeof result !== "object" || ("issues" in result && result.issues) || !("value" in result)) {
    throw new Error("Invalid message");
  }
  return result.value;
}

/** Declare one application operation. Pass only the data the caller can read to the output validator. */
export function capnWebMethod<I, O>(
  input: StandardSchemaV1<I>,
  output: StandardSchemaV1<O>,
  handler: (input: I) => O | Promise<O>,
): CapnWebMethod {
  return {
    async [invoke](arg, beforeInvoke) {
      const value = await parse(input, arg);
      if (beforeInvoke) await beforeInvoke();
      const result = await handler(value);
      return structuredClone(await parse(output, result));
    },
  };
}
