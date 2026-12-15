// SPDX-License-Identifier: MIT OR Apache-2.0
import { createPremierClient, PremierRpcError } from "../../packages/client/src/index.ts";
import { createWorkflowClient } from "../../packages/client/src/adapters.ts";
import { signRpcRequest } from "../../packages/runtime/src/crypto.ts";

export interface QuoteOptions {
  baseUrl: string;
  cellId: string;
  kid: string;
  secret: string | Uint8Array;
  /** Authenticate the caller and check the requested operation. Return a stable,
   * server-assigned account slug for an allowed request, otherwise null. */
  authorize: (authorization: string | null, operation: "submit" | "read") => Promise<string | null>;
}

type HttpRequest = { method: string; url: string; headers: { get(name: string): string | null } };
type LambdaEvent = {
  requestContext: { http: { method: string } };
  rawQueryString: string;
  headers: Record<string, string | undefined>;
};
type ExpressRequest = { method: string; originalUrl: string; get(name: string): string | undefined };
type ExpressResponse = {
  status(code: number): unknown;
  set(name: string, value: string): unknown;
  send(body: string): unknown;
};

function reply(status: number, data: unknown) {
  return {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(data),
  };
}

export function createQuoteRoutes(options: QuoteOptions) {
  const { baseUrl, cellId, kid, secret, authorize } = options;
  if (!cellId || !kid || !secret?.length || typeof authorize !== "function") throw new Error("Missing quote service configuration");
  const rpc = createPremierClient({
    baseUrl, timeoutMs: 5000, batching: false,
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

  async function dispatch(method: string, query: string, authorization: string | null) {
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
  }

  function web(req: HttpRequest) {
    return dispatch(req.method, new URL(req.url).search.slice(1), req.headers.get("authorization"));
  }
  async function route(req: Request) {
    const response = await web(req);
    return new Response(response.body, response);
  }
  return {
    vercel: { GET: route, POST: route },
    async lambda(event: LambdaEvent) {
      const { status, headers, body } = await dispatch(event.requestContext.http.method, event.rawQueryString,
        event.headers.authorization ?? event.headers.Authorization ?? null);
      return { statusCode: status, headers, body };
    },
    azure: web,
    async google(req: ExpressRequest, res: ExpressResponse) {
      const query = new URL(req.originalUrl, "https://localhost").search.slice(1);
      const response = await dispatch(req.method, query, req.get("authorization") ?? null);
      res.status(response.status);
      for (const [name, value] of Object.entries(response.headers)) res.set(name, value);
      res.send(response.body);
    },
  };
}
