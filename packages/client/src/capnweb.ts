// SPDX-License-Identifier: MIT OR Apache-2.0
// Opt-in HTTP batch gateway. The app owns the Cap'n Web dependency and its session policy.
import type { StandardSchemaV1 } from "./index.ts";

type Transport = Pick<typeof import("capnweb"), "RpcTarget" | "newHttpBatchRpcResponse">;
const invoke = Symbol("validated HTTP method");

export interface CapnWebMethod {
  readonly [invoke]: (input: unknown) => Promise<unknown>;
}

async function parse<T>(schema: StandardSchemaV1<T>, arg: unknown): Promise<T> {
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
    async [invoke](arg) {
      const result = await handler(await parse(input, arg));
      return structuredClone(await parse(output, result));
    },
  };
}

export interface CapnWebOptions {
  /** Check app credentials, tenant and origin. Return only this caller's methods, or null to refuse. */
  open(request: Request): Readonly<Record<string, CapnWebMethod>> | null | Promise<Readonly<Record<string, CapnWebMethod>> | null>;
  maxBodyBytes?: number;
  maxCalls?: number;
}

/** Mount on a dedicated Worker POST route. Each request gets a new target with no public fields. */
export function createCapnWebHandler(transport: Transport, options: CapnWebOptions) {
  const { maxBodyBytes = 1024 * 1024, maxCalls = 100 } = options;
  if (![maxBodyBytes, maxCalls].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError("Invalid batch limits");
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST" || request.headers.has("upgrade")) {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const opened = await options.open(request);
    if (!opened) return new Response(null, { status: 401 });
    const methods = opened;
    if (Number(request.headers.get("content-length")) > maxBodyBytes) return new Response(null, { status: 413 });
    if (!request.body) return new Response(null, { status: 400 });
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBodyBytes) {
          void reader.cancel().catch(() => {});
          return new Response(null, { status: 413 });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
    const batch = new Request(request.url, { method: "POST", headers: request.headers, body });
    let calls = 0;
    class Gateway extends transport.RpcTarget {
      async call(name: string, arg: unknown) {
        if (++calls > maxCalls || typeof name !== "string" || !Object.hasOwn(methods, name)) {
          throw new Error("Request refused");
        }
        return methods[name][invoke](arg);
      }
    }
    return transport.newHttpBatchRpcResponse(batch, new Gateway(), {
      onSendError() {
        const error = new Error("Request refused");
        delete error.stack;
        return error;
      },
      limits: { maxMessageSize: maxBodyBytes },
    });
  };
}
