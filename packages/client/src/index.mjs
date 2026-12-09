// SPDX-License-Identifier: MIT OR Apache-2.0
// @premier/client — Thin (<= 15 kB gzip) native JSON HTTP Batch RPC + Standard Schema v1.1 + Hibernatable Channel client.
// Strictly browser-safe: zero binary codecs, zero compression libraries, zero server polyfills (ADR-0006, ADR-0016, ADR-0019).

export class PremierRpcError extends Error {
  constructor(code, message, status = 500, issues = null) {
    super(message);
    this.name = "PremierRpcError";
    this.code = code;
    this.status = status;
    this.issues = issues;
  }
}

/** Validate any Standard Schema v1.1 schema (`schema["~standard"].validate(value)`). */
export async function validateStandardSchema(schema, value) {
  if (!schema || !schema["~standard"] || typeof schema["~standard"].validate !== "function") {
    return value;
  }
  const res = await schema["~standard"].validate(value);
  if (res && "issues" in res && res.issues) {
    throw new PremierRpcError("PREMIER_E_VALIDATION", "Standard Schema v1.1 validation failed", 400, res.issues);
  }
  return res.value;
}

/**
 * Create a lightweight browser/edge Cap'n Web native JSON HTTP Batch RPC client.
 * Batches concurrent calls within the same microtask into a single POST `/_premier/rpc` round-trip.
 */
export function createPremierClient({ baseUrl, fetch: fetchFn = globalThis.fetch, headers = {}, batching = true } = {}) {
  const root = String(baseUrl ?? "").replace(/\/+$/, "");
  let queue = [];
  let scheduled = false;

  async function flushBatch() {
    const batch = queue;
    queue = [];
    scheduled = false;
    if (batch.length === 0) return;

    try {
      const resolvedHeaders = typeof headers === "function" ? await headers() : headers;
      const body = JSON.stringify({
        protocol: "premier-capnweb-json-v1",
        calls: batch.map((b, id) => ({ id, method: b.method, args: b.args })),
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
      const payload = await res.json();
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

  function call(method, args = [], opts = {}) {
    return new Promise(async (resolve, reject) => {
      try {
        const validatedArgs = opts.inputSchema ? [await validateStandardSchema(opts.inputSchema, args[0]), ...args.slice(1)] : args;
        const entry = {
          method,
          args: validatedArgs,
          resolve: async (val) => {
            try {
              resolve(opts.outputSchema ? await validateStandardSchema(opts.outputSchema, val) : val);
            } catch (e) {
              reject(e);
            }
          },
          reject,
        };
        queue.push(entry);
        if (!batching) {
          flushBatch();
        } else if (!scheduled) {
          scheduled = true;
          queueMicrotask(flushBatch);
        }
      } catch (e) {
        reject(e);
      }
    });
  }

  function channel(channelName, { token, WebSocketImpl = globalThis.WebSocket, onMessage, onClose } = {}) {
    const wsBase = root.replace(/^http/, "ws");
    const url = `${wsBase}/_premier/channel/${encodeURIComponent(channelName)}?token=${encodeURIComponent(token ?? "")}`;
    const ws = new WebSocketImpl(url);
    ws.addEventListener?.("message", (ev) => {
      if (ev.data === "pong") return; // zero-wake auto-response keepalive
      try {
        onMessage?.(JSON.parse(ev.data));
      } catch {
        onMessage?.(ev.data);
      }
    });
    ws.addEventListener?.("close", (ev) => onClose?.(ev));
    return {
      send(msg) {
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
