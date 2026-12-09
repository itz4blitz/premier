// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/client — Thin (<= 15 kB gzip) native JSON HTTP Batch RPC + Standard Schema v1.1 + Hibernatable Channel client.
// Strictly browser-safe: zero binary codecs, zero compression libraries, zero server polyfills (ADR-0006, ADR-0016, ADR-0019).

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
  args: unknown[];
  idempotencyKey?: string;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export function createPremierClient({
  baseUrl = "",
  fetch: fetchFn = globalThis.fetch,
  headers = {},
  batching = true,
}: {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  batching?: boolean;
} = {}) {
  const root = String(baseUrl).replace(/\/+$/, "");
  let queue: BatchItem[] = [];
  let scheduled = false;

  async function flushBatch(): Promise<void> {
    const batch = queue;
    queue = [];
    scheduled = false;
    if (batch.length === 0) return;

    try {
      const resolvedHeaders = typeof headers === "function" ? await headers() : headers;
      const body = JSON.stringify({
        protocol: "premier-capnweb-json-v1",
        calls: batch.map((b, id) => ({
          id,
          method: b.method,
          args: b.args,
          ...(b.idempotencyKey ? { idempotencyKey: b.idempotencyKey } : {}),
        })),
      });
      const res = await fetchFn(`${root}/_premier/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", ...resolvedHeaders },
        body,
      });
      if (!res.ok) {
        const err = new PremierRpcError("PREMIER_E_HTTP", `RPC batch failed with HTTP ${res.status}`, res.status);
        for (const item of batch) item.reject(err);
        return;
      }
      const payload = (await res.json()) as { results?: Array<{ value?: unknown; error?: { code?: string; message?: string; status?: number } }> };
      const results = Array.isArray(payload?.results) ? payload.results : [];
      for (let i = 0; i < batch.length; i++) {
        const r = results[i];
        if (!r || r.error) {
          batch[i].reject(new PremierRpcError(r?.error?.code ?? "PREMIER_E_RPC", r?.error?.message ?? "RPC error", r?.error?.status ?? 500));
        } else {
          batch[i].resolve(r.value);
        }
      }
    } catch (err) {
      for (const item of batch) item.reject(err);
    }
  }

  function call<T = unknown>(
    method: string,
    args: unknown[] = [],
    opts: {
      inputSchema?: StandardSchemaV1;
      outputSchema?: StandardSchemaV1<T>;
      idempotencyKey?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new PremierRpcError("PREMIER_E_ABORTED", "RPC call aborted before dispatch", 499));
        return;
      }
      Promise.resolve()
        .then(async () => {
          const validatedArgs = opts.inputSchema ? [await validateStandardSchema(opts.inputSchema, args[0]), ...args.slice(1)] : args;
          queue.push({
            method,
            args: validatedArgs,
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

  function channel(
    channelName: string,
    {
      token = "",
      afterSeq,
      WebSocketImpl = globalThis.WebSocket,
      onMessage,
      onClose,
    }: {
      token?: string;
      afterSeq?: number;
      WebSocketImpl?: typeof globalThis.WebSocket;
      onMessage?: (msg: unknown) => void;
      onClose?: (ev: unknown) => void;
    } = {},
  ) {
    const wsBase = root.replace(/^http/, "ws");
    let lastSeq = typeof afterSeq === "number" ? afterSeq : 0;
    const qs = new URLSearchParams();
    if (token) qs.set("token", token);
    if (lastSeq > 0) qs.set("afterSeq", String(lastSeq));
    const url = `${wsBase}/_premier/channel/${encodeURIComponent(channelName)}${qs.toString() ? `?${qs.toString()}` : ""}`;
    const ws = new WebSocketImpl(url);
    ws.addEventListener?.("message", (ev: MessageEvent) => {
      if (ev.data === "pong") return;
      try {
        const parsed = JSON.parse(String(ev.data)) as { seq?: number };
        if (typeof parsed?.seq === "number") {
          if (parsed.seq <= lastSeq) return; // deduplicate replayed frames!
          lastSeq = parsed.seq;
        }
        onMessage?.(parsed);
      } catch {
        onMessage?.(ev.data);
      }
    });
    ws.addEventListener?.("close", (ev: CloseEvent) => onClose?.(ev));
    return {
      get lastSeq() {
        return lastSeq;
      },
      send(msg: unknown) {
        ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
      },
      ping() {
        ws.send("ping");
      },
      close(code = 1000, reason = "normal") {
        ws.close(code, reason);
      },
    };
  }

  return Object.freeze({ call, channel });
}
