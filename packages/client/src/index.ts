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

/**
 * Validate `value` against a Standard Schema. A failure is PREMIER_E_VALIDATION (400) for what the caller sends, and
 * PREMIER_E_SCHEMA_OUTPUT (502) for what the server answered (`output`): the server, not the caller, is at fault.
 */
export async function validateStandardSchema<T = unknown>(schema: StandardSchemaV1<T> | null | undefined, value: unknown, output?: boolean): Promise<T> {
  if (!schema || !schema["~standard"] || typeof schema["~standard"].validate !== "function") {
    return value as T;
  }
  const res = (await schema["~standard"].validate(value)) as { value: T; issues?: readonly unknown[] } | null;
  // A validator that returns no result object has not said the value is valid.
  if (!res || typeof res !== "object" || res.issues) {
    throw new PremierRpcError(output ? "PREMIER_E_SCHEMA_OUTPUT" : "PREMIER_E_VALIDATION", "Standard Schema v1.1 validation failed", output ? 502 : 400, res?.issues ?? null);
  }
  return res.value;
}

interface BatchItem {
  method: string;
  arg: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** The call as it goes on the wire, and its id there. Set when it is packed into a request. */
  part?: string;
  id?: number;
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

/** The HTTP status a per-call error code stands for, keyed by the code without its "PREMIER_E_" prefix. */
const STATUS: Record<string, number> = { FORBIDDEN: 403, RPC_AUTH_REQUIRED: 401, RPC_ARGS: 400, NOT_FOUND: 404, EXECUTION_NOT_FOUND: 404 };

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
  timeoutMs,
  retry,
}: {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string> | ((request: PremierRpcRequestInfo) => Record<string, string> | Promise<Record<string, string>>);
  batching?: boolean;
  /** Largest JSON batch body the client will pack into one request (UTF-8 bytes, default 1 MiB). */
  maxBodyBytes?: number;
  /** Give up on one attempt after this long (PREMIER_E_TIMEOUT). No limit by default. */
  timeoutMs?: number;
  /**
   * Send again after a network error, a timeout or HTTP 429/502/503/504, with exponential backoff and jitter. Off unless
   * set. Only calls with an `idempotencyKey` are sent again, unless `retryNonIdempotent`. `headers` is called for each
   * attempt, so a signing function gives each its own nonce.
   */
  retry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; retryNonIdempotent?: boolean };
} = {}) {
  // A query string on baseUrl stays at the end, after the RPC path.
  const [, base, query] = /^([^?#]*)(.*)$/s.exec(String(baseUrl))!;
  const url = `${base.replace(/\/+$/, "")}/_premier/rpc${query}`;
  const encoder = new TextEncoder();
  let queue: BatchItem[] = [];
  let scheduled = false;

  async function sendBatch(sent: BatchItem[]): Promise<void> {
    // The request itself is aborted only when every call in it gave up; each caller is rejected by its own listener.
    const request = new AbortController();
    const done = new AbortController();
    let pending = sent;
    const giveUp = (): void => {
      if (pending.every((item) => item.signal?.aborted)) request.abort();
    };
    for (const item of sent) item.signal?.addEventListener("abort", giveUp, { signal: done.signal });

    const { maxAttempts = 3, baseDelayMs = 100, maxDelayMs = 2000, retryNonIdempotent } = retry ?? { maxAttempts: 1 };
    for (let attempt = 1; pending.length > 0; attempt++) {
      let signal = request.signal;
      let transient = false;
      let waitMs = 0;
      // Listeners of this attempt only: they go when it ends, not when the whole batch does.
      const step = new AbortController();
      try {
        if (timeoutMs) {
          const timeout = AbortSignal.timeout(timeoutMs);
          if (typeof AbortSignal.any === "function") signal = AbortSignal.any([request.signal, timeout]);
          else {
            const either = new AbortController();
            for (const source of [request.signal, timeout]) {
              if (source.aborted) either.abort(source.reason);
              else source.addEventListener("abort", () => either.abort(source.reason), { signal: step.signal });
            }
            signal = either.signal;
          }
        }
        const body = `[${pending.map((item) => item.part)}]`;
        const resolvedHeaders =
          typeof headers === "function" ? await headers({ method: "POST", pathname: new URL(url, "http://localhost").pathname, body }) : headers;
        transient = true; // from here a throw is the network's
        const res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json", ...resolvedHeaders }, body, signal });
        transient = [429, 502, 503, 504].includes(res.status);
        // shortcut: Retry-After in seconds only; an HTTP-date falls back to the backoff.
        if (res.status === 429) waitMs = Number(res.headers.get("retry-after")) * 1000 || 0;
        type Failure = { code?: string; message?: string };
        // A 200 whose body broke off on the way is a network failure: the batch may be sent again.
        const payload = (await res.json().catch(() => ((transient ||= res.ok), null))) as
          | Array<{ id?: unknown; ok?: boolean; result?: unknown; error?: Failure } | null>
          | { error?: Failure }
          | null;
        if (!res.ok || !Array.isArray(payload)) {
          const e = Array.isArray(payload) ? undefined : payload?.error;
          throw new PremierRpcError(e?.code ?? "PREMIER_E_HTTP", e?.message ?? `RPC batch failed with HTTP ${res.status}`, res.status);
        }
        const byId = new Map(payload.map((r) => [r?.id, r]));
        for (const item of pending) {
          const r = byId.get(item.id);
          if (r?.ok) item.resolve(r.result);
          else {
            const code = r?.error?.code ?? "PREMIER_E_RPC";
            item.reject(new PremierRpcError(code, r?.error?.message ?? "The server sent no result for this call", STATUS[code.slice(10)] ?? 500));
          }
        }
        break;
      } catch (err) {
        const timedOut = signal.aborted && !request.signal.aborted;
        // A server that asks for a longer pause than maxDelayMs is not hurried: its 429 is the answer.
        const again =
          attempt < maxAttempts && (transient || timedOut) && waitMs <= maxDelayMs
            ? pending.filter((item) => (retryNonIdempotent || item.idempotencyKey) && !item.signal?.aborted)
            : [];
        const error = timedOut ? new PremierRpcError("PREMIER_E_TIMEOUT", `No answer in ${timeoutMs} ms`, 408) : err;
        for (const item of pending) if (!again.includes(item)) item.reject(error);
        pending = again;
        if (again.length === 0) break;
        // The pause ends early when every caller still waiting gives up (request is then aborted).
        await new Promise<void>((r) => {
          const timer = setTimeout(r, Math.max(waitMs, Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2)));
          request.signal.addEventListener("abort", () => (clearTimeout(timer), r()), { signal: step.signal });
        });
        pending = pending.filter((item) => !item.signal?.aborted);
      } finally {
        step.abort();
      }
    }
    done.abort();
  }

  async function flushBatch(): Promise<void> {
    // Take what is queued now: calls made while this is in flight go out in a request of their own, without waiting.
    const mine = queue;
    queue = [];
    scheduled = false;
    while (mine.length > 0) {
      // A cell refuses more than 100 calls or a body larger than maxBodyBytes, so longer queues go out sequentially in chunks.
      const sent: BatchItem[] = [];
      let bytes = 1; // the brackets, less the comma the first call does not have
      while (mine.length > 0 && sent.length < (batching ? 100 : 1)) {
        const item = mine.shift()!;
        if (item.signal?.aborted) continue;
        // Each call is serialised on its own, so one that cannot be sent fails alone.
        try {
          item.part = JSON.stringify({ id: (item.id = sent.length), method: item.method, args: item.arg, idempotencyKey: item.idempotencyKey });
        } catch (err) {
          item.reject(new PremierRpcError("PREMIER_E_RPC_ARGS", `The argument of "${item.method}" cannot be sent as JSON: ${(err as Error).message}`, 400));
          continue;
        }
        const size = encoder.encode(item.part).byteLength + 1;
        if (size + 1 > maxBodyBytes) {
          item.reject(new PremierRpcError("PREMIER_E_RPC_BODY_TOO_LARGE", `"${item.method}" exceeds maxBodyBytes`, 413));
          continue;
        }
        if ((bytes += size) > maxBodyBytes) {
          mine.unshift(item);
          break;
        }
        sent.push(item);
      }
      if (sent.length > 0) await sendBatch(sent);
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
      const { signal, outputSchema } = opts;
      let item: BatchItem;
      const settle =
        <V>(done: (value: V) => void) =>
        (value: V): void => {
          signal?.removeEventListener("abort", onAbort);
          done(value);
        };
      const fail = settle(reject);
      // Listening from the start: a call that is still queued, or still being validated, is rejected at once.
      const onAbort = (): void => {
        queue = queue.filter((queued) => queued !== item);
        fail(aborted());
      };
      signal?.addEventListener("abort", onAbort);
      Promise.resolve()
        .then(async () => {
          const arg = opts.inputSchema ? await validateStandardSchema(opts.inputSchema, args[0]) : args[0];
          if (signal?.aborted) return;
          item = {
            method,
            arg,
            idempotencyKey: opts.idempotencyKey,
            signal,
            resolve: (val) => {
              if (!signal?.aborted) Promise.resolve(outputSchema ? validateStandardSchema(outputSchema, val, true) : (val as T)).then(settle(resolve), fail);
            },
            reject: fail,
          };
          queue.push(item);
          if (!batching) {
            void flushBatch();
          } else if (!scheduled) {
            scheduled = true;
            queueMicrotask(() => void flushBatch());
          }
        })
        .catch(fail);
    });
  }

  return Object.freeze({ call });
}
