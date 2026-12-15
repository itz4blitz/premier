// SPDX-License-Identifier: MIT OR Apache-2.0

/** A server-side application endpoint. Keep authorization and the choice of
 * Premier methods in this handler, independent of the HTTP server. */
export type HttpHandler = (request: Request) => Response | Promise<Response>;

type LambdaV2 = {
  requestContext: { http: { method: string } };
  rawPath: string;
  rawQueryString: string;
  headers: Record<string, string | undefined>;
  cookies?: string[];
  body?: string | null;
  isBase64Encoded?: boolean;
};
type AzureRequest = {
  method: string;
  url: string;
  headers: Iterable<[string, string]>;
  arrayBuffer(): Promise<ArrayBuffer>;
};
type ExpressRequest = {
  method: string;
  originalUrl: string;
  headers: Record<string, string | string[] | undefined>;
  /** Cloud Run functions supply this. For Express, retain the original bytes. */
  rawBody?: Uint8Array;
};
type ExpressResponse = {
  status(code: number): unknown;
  set(name: string, value: string): unknown;
  send(body: string): unknown;
};

function requestHeaders(input: ExpressRequest["headers"]) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(input)) {
    if (Array.isArray(value)) for (const part of value) headers.append(name, part);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

/** Bind a Fetch endpoint to multiple servers. The fetch export preserves the
 * original request and response, including streams. Lambda, Azure and Express
 * are buffered bridges for UTF-8 application endpoints such as JSON actions. */
export function createHttpAdapter(handler: HttpHandler, options: { origin?: string } = {}) {
  const base = new URL(options.origin ?? "https://localhost");
  if (base.href !== base.origin + "/" || !/^https?:$/.test(base.protocol)) {
    throw new TypeError("Expected an HTTP(S) origin without a path");
  }
  const fetch = async (request: Request) => handler(request);

  async function buffered(input: () => Request | Promise<Request>) {
    let request: Request;
    try {
      request = await input();
    } catch {
      return { status: 400, headers: { "content-type": "application/json" }, body: '{"error":"Invalid request"}' };
    }
    const response = await fetch(request);
    if (response.headers.has("set-cookie") || response.headers.has("content-encoding")) {
      throw new TypeError("Use the native fetch handler for cookies or encoded responses");
    }
    const headers = Object.fromEntries(response.headers);
    delete headers["content-length"];
    const body = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
    return { status: response.status, headers, body };
  }

  return Object.freeze({
    fetch,
    async lambda(event: LambdaV2) {
      const { status, headers, body } = await buffered(() => {
        const headers = requestHeaders(event.headers);
        if (event.cookies?.length) headers.set("cookie", event.cookies.join("; "));
        const url = new URL(base);
        url.pathname = event.rawPath;
        url.search = event.rawQueryString;
        const body = event.isBase64Encoded && event.body
          ? Uint8Array.from(atob(event.body), c => c.charCodeAt(0))
          : event.body || undefined;
        return new Request(url, { method: event.requestContext.http.method, headers, body });
      });
      return { statusCode: status, headers, body };
    },
    azure(input: AzureRequest) {
      return buffered(async () => new Request(input.url, {
        method: input.method, headers: Array.from(input.headers),
        body: /^(GET|HEAD)$/i.test(input.method) ? undefined : await input.arrayBuffer(),
      }));
    },
    async express(req: ExpressRequest, res: ExpressResponse) {
      const response = await buffered(() => {
        if (!req.originalUrl.startsWith("/")) throw new TypeError("Expected a path");
        const headers = requestHeaders(req.headers);
        const url = new URL(base.origin + req.originalUrl);
        if (url.origin !== base.origin) throw new TypeError("Unexpected request origin");
        const body = req.rawBody?.length ? new Uint8Array(req.rawBody) : undefined;
        if (!body && (headers.has("transfer-encoding") || Number(headers.get("content-length")) > 0)) {
          throw new TypeError("Expected raw request bytes");
        }
        return new Request(url, { method: req.method, headers, body });
      });
      res.status(response.status);
      for (const [name, value] of Object.entries(response.headers)) res.set(name, value);
      res.send(response.body);
    },
  });
}
