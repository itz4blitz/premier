// SPDX-License-Identifier: MIT OR Apache-2.0
// @premierdev/client: JSON batch RPC to a cell's `/_premier/rpc`, with Standard Schema validation of input and output.
// Browser-safe: no binary codec, no compression library, no server polyfill (ADR-0006, ADR-0016, ADR-0019).

export interface StandardSchemaV1<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => { value: Output } | { issues: readonly unknown[] } | Promise<{ value: Output } | { issues: readonly unknown[] }>;
  };
}

export class PremierRpcError extends Error {
  readonly code: string;
  readonly status: number;
  readonly issues: readonly unknown[] | null;
  constructor(code: string, message: string, status = 500, issues: readonly unknown[] | null = null) {
    super(message);
    this.name = "PremierRpcError";
    this.code = code;
    this.status = status;
    this.issues = issues;
  }
}

export async function validateStandardSchema<T = unknown>(schema: StandardSchemaV1<T> | null | undefined, value: unknown): Promise<T> {
  if (!schema || !schema["~standard"] || typeof schema["~standard"].validate !== "function") {
    return value as T;
  }
  const res = await schema["~standard"].validate(value);
  if (res && "issues" in res && res.issues) {
    throw new PremierRpcError("PREMIER_E_VALIDATION", "Standard Schema v1.1 validation failed", 400, res.issues);
  }
  return (res as { value: T }).value;
}

interface BatchItem {
  method: string;
  arg: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

/** What the request about to be sent looks like, for a `headers` function that signs it (`signRpcRequest`). */
export interface PremierRpcRequestInfo {
  method: "POST";
  pathname: string;
  body: string;
}

const aborted = (): PremierRpcError => new PremierRpcError("PREMIER_E_ABORTED", "RPC call aborted", 499);

/**
 * Client for a cell's `POST /_premier/rpc`. Calls made in the same tick go out as one request: a JSON array of
 * `{ id, method, args, idempotencyKey? }`, answered by an array of `{ id, ok, result }` or `{ id, ok: false, error }`.
 */
export function createPremierClient({
  baseUrl = "",
  fetch: fetchFn = globalThis.fetch,
  headers = {},
  batching = true,
  maxBodyBytes = 1024 * 1024,
}: {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string> | ((request: PremierRpcRequestInfo) => Record<string, string> | Promise<Record<string, string>>);
  batching?: boolean;
  /** Largest JSON batch body the client will pack into one request (UTF-8 bytes, default 1 MiB). */
  maxBodyBytes?: number;
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/_premier/rpc`;
  const encoder = new TextEncoder();
  let queue: BatchItem[] = [];
  let scheduled = false;

  async function sendBatch(sent: BatchItem[], parts: string[]): Promise<void> {
    // A caller that gives up gets its rejection at once; the request itself is aborted only when every call in it gave up.
    const request = new AbortController();
    const done = new AbortController();
    let live = sent.length;
    for (const item of sent) {
      item.signal?.addEventListener(
        "abort",
        () => {
          item.reject(aborted());
          if (--live === 0) request.abort();
        },
        { once: true, signal: done.signal },
      );
    }

    try {
      const body = `[${parts.join(",")}]`;
      const resolvedHeaders =
        typeof headers === "function" ? await headers({ method: "POST", pathname: new URL(url, "http://localhost").pathname, body }) : headers;
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...resolvedHeaders },
        body,
        signal: request.signal,
      });
      type Failure = { code?: string; message?: string };
      const payload = (await res.json().catch(() => null)) as
        | Array<{ id?: unknown; ok?: boolean; result?: unknown; error?: Failure } | null>
        | { error?: Failure }
        | null;
      if (!res.ok || !Array.isArray(payload)) {
        const e = Array.isArray(payload) ? undefined : payload?.error;
        throw new PremierRpcError(e?.code ?? "PREMIER_E_HTTP", e?.message ?? `RPC batch failed with HTTP ${res.status}`, res.status);
      }
      const byId = new Map(payload.map((r) => [r?.id, r]));
      sent.forEach((item, id) => {
        const r = byId.get(id);
        if (r?.ok) item.resolve(r.result);
        else item.reject(new PremierRpcError(r?.error?.code ?? "PREMIER_E_RPC", r?.error?.message ?? "The server sent no result for this call"));
      });
    } catch (err) {
      for (const item of sent) item.reject(err);
    } finally {
      done.abort();
    }
  }

  async function flushBatch(): Promise<void> {
    try {
      while (queue.length > 0) {
        // A cell refuses more than 100 calls or a body larger than maxBodyBytes, so longer queues go out sequentially in chunks.
        const batch = queue.splice(0, batching ? 100 : 1);
        // Each call is serialised on its own, so one that cannot be sent fails alone.
        const sent: BatchItem[] = [];
        const parts: string[] = [];
        let bytes = 2; // "[]"
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          if (item.signal?.aborted) {
            item.reject(aborted());
            continue;
          }
          let part: string;
          try {
            part = JSON.stringify({ id: sent.length, method: item.method, args: item.arg, idempotencyKey: item.idempotencyKey });
          } catch (err) {
            item.reject(new PremierRpcError("PREMIER_E_RPC_ARGS", `The argument of "${item.method}" cannot be sent as JSON: ${(err as Error).message}`, 400));
            continue;
          }
          const nextBytes = bytes + encoder.encode(part).byteLength + (sent.length > 0 ? 1 : 0);
          if (sent.length > 0 && nextBytes > maxBodyBytes) {
            queue.unshift(...batch.slice(i));
            break;
          }
          bytes = nextBytes;
          parts.push(part);
          sent.push(item);
        }
        if (sent.length > 0) await sendBatch(sent, parts);
        if (!batching) break;
      }
    } finally {
      if (batching) scheduled = false;
    }
  }

  /** Call one RPC method with its one argument (`args[0]`). Rejects with a `PremierRpcError` carrying the server's code and message. */
  function call<T = unknown>(
    method: string,
    args: [input?: unknown] = [],
    opts: {
      inputSchema?: StandardSchemaV1;
      outputSchema?: StandardSchemaV1<T>;
      idempotencyKey?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(aborted());
        return;
      }
      if (args.length > 1) {
        reject(new PremierRpcError("PREMIER_E_RPC_ARGS", `"${method}" was given ${args.length} arguments: an RPC method takes one`, 400));
        return;
      }
      Promise.resolve()
        .then(async () => {
          queue.push({
            method,
            arg: opts.inputSchema ? await validateStandardSchema(opts.inputSchema, args[0]) : args[0],
            idempotencyKey: opts.idempotencyKey,
            signal: opts.signal,
            resolve: (val) => {
              Promise.resolve(opts.outputSchema ? validateStandardSchema(opts.outputSchema, val) : (val as T)).then(resolve, reject);
            },
            reject,
          });
          if (!batching) {
            void flushBatch();
          } else if (!scheduled) {
            scheduled = true;
            queueMicrotask(() => void flushBatch());
          }
        })
        .catch(reject);
    });
  }

  return Object.freeze({ call });
}
