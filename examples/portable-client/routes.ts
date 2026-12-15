// SPDX-License-Identifier: MIT OR Apache-2.0
import { createPremierClient, PremierRpcError } from "../../packages/client/src/index.ts";
import { createHttpAdapter } from "../../packages/client/src/http.ts";
import { createWorkflowClient } from "../../packages/client/src/adapters.ts";
import { signRpcRequest } from "../../packages/runtime/src/crypto.ts";

export interface QuoteOptions {
  baseUrl: string;
  cellId: string;
  kid: string;
  secret: string | Uint8Array;
  /** Optional host transport, e.g. a service binding or a configured backend. */
  fetch?: typeof globalThis.fetch;
  /** Authenticate the caller and check the requested operation. Return a stable,
   * server-assigned account slug for an allowed request, otherwise null. */
  authorize: (authorization: string | null, operation: "submit" | "read") => Promise<string | null>;
}

function reply(status: number, data: unknown) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

export function createQuoteRoutes(options: QuoteOptions) {
  const { baseUrl, cellId, kid, secret, authorize } = options;
  if (!cellId || !kid || !secret?.length || typeof authorize !== "function") throw new Error("Missing quote service configuration");
  const rpc = createPremierClient({
    baseUrl, fetch: options.fetch, timeoutMs: 5000, batching: false,
    headers: req => signRpcRequest({ ...req, kid, secret, cellId, tsMs: Date.now(), nonce: crypto.randomUUID() }),
  });
  const quotes = createWorkflowClient<{ units: number }, { cents: number }>(rpc, {
    name: "quote",
    result: {
      "~standard": { version: 1, vendor: "quote", validate(value) {
        const cents = (value as { cents?: unknown } | null)?.cents;
        return typeof cents === "number" && Number.isSafeInteger(cents) && cents > 0 && cents <= 12500
          ? { value: { cents } } : { issues: [{ message: "Expected a quote in cents" }] };
      } },
    },
  });

  const http = createHttpAdapter(async request => {
    const { method } = request;
    const query = new URL(request.url).search.slice(1);
    const authorization = request.headers.get("authorization");
    if (method !== "GET" && method !== "POST") return reply(405, { error: "method" });
    const submit = method === "POST";
    let principal: string | null;
    try { principal = await authorize(authorization, submit ? "submit" : "read"); }
    catch { return reply(403, { error: "forbidden" }); }
    if (!principal || !/^[a-z0-9_-]{1,32}$/.test(principal)) return reply(403, { error: "forbidden" });
    if (query.length > 128) return reply(400, { error: "query" });
    const params = new URLSearchParams(query);
    const slot = params.get("slot") ?? "";
    const units = params.get("units") ?? "";
    // Four durable slots per authorized account. Scope derives only from authorize().
    if (!/^[1-4]$/.test(slot) || params.size !== (submit ? 2 : 1) || (submit && !/^(?:[1-9][0-9]?|100)$/.test(units))) {
      return reply(400, { error: "expected slot 1–4 and, for POST, units 1–100" });
    }
    const handle = quotes.get("quote:" + principal + ":" + slot);
    try {
      const snapshot = submit ? await handle.start({ units: Number(units) }) : await handle.status();
      if (!snapshot) return reply(404, { error: "not found" });
      return reply(200, { slot, status: snapshot.status, cents: snapshot.result?.cents });
    } catch (error) {
      if (error instanceof PremierRpcError && error.code === "PREMIER_E_RPC_IDEMPOTENCY_KEY_REUSED") {
        return reply(409, { error: "slot already used" });
      }
      return reply(502, { error: "quote service unavailable" });
    }
  });
  return {
    fetch: http.fetch,
    vercel: { GET: http.fetch, POST: http.fetch },
    lambda: http.lambda,
    azure: http.azure,
    google: http.express,
  };
}
