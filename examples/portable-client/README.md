# One application across HTTP providers

## Call a cell over signed HTTP

One Fetch handler authorizes each operation and uses the same signed client to submit and read quotes. The durable host owns workflow state and alarms. The stateless handlers need no database or compiler.

From the checkout root with the native compiler built and dependencies available, run the contract test.

```sh
node --test examples/portable-client/contract.test.ts
```

The test compiles [the quote workflow](./quote.cell.ts), starts a signed Node host on loopback and bundles the Fetch endpoint for local workerd without Node compatibility flags. A workerd isolate submits a quote. After the Node host reopens its SQLite file, a fresh isolate reads the result. Next.js, Lambda, Azure and Google request fixtures also submit and read all four quotes, including denied requests, invalid parameters, retries, conflicting inputs and account isolation. This test does not provision cloud resources or measure hosted latency.

## Connect to a durable host

Compile and register `Quote` with a persistent Premier host. Keep the same cell ID, active signing key and workflow version on each restart. A Node host needs a single owner for its durable volume. Route requests to that owner behind TLS. The same client can also call an existing signed Worker.

[The shared client](./routes.ts) uses relative imports so the test runs in this checkout. In a separate application, use the corresponding package entrypoints.

The HTTP subpath requires a package built from this checkout. It is absent from npm 0.1.8.

| Checkout file | Package import |
| --- | --- |
| `packages/client/src/index.ts` | `@premierdev/client` |
| `packages/client/src/adapters.ts` | `@premierdev/client/adapters` |
| `packages/client/src/http.ts` | `@premierdev/client/http` |
| `packages/runtime/src/crypto.ts` | `@premierdev/runtime/crypto` |
| `packages/core/src/index.ts` | `@premierdev/core` |

Configure the client in a server-only module. Supply your application's authorization function. It must authenticate the caller, check permission for `submit` or `read`, and return a stable server-assigned account slug or `null`. The test uses synthetic identities only. Keep the Premier signing key private to the service.

```ts
import { createQuoteRoutes } from "./routes.ts";
import { authorizeQuote } from "./application-auth.ts";

export const quotes = createQuoteRoutes({
  baseUrl: process.env.PREMIER_URL!,
  cellId: "pricing",
  kid: "k1",
  secret: process.env.PREMIER_RPC_KEY!,
  authorize: authorizeQuote,
});
```

## Fetch-compatible servers

Use the same `quotes.fetch` handler wherever the host supplies Web Request and Response objects, Web Crypto (HMAC, SHA-256 and randomUUID), and standard Fetch and AbortSignal support. Create the routes from server-side bindings inside the request handler where the platform requires it. The optional `fetch` setting on `createQuoteRoutes` lets you supply a service binding or outbound backend. These are integration recipes. The local workerd run exercises the Web handler, and each production platform needs its own deployment check.

| Environment | Registration |
| --- | --- |
| [Netlify Functions](https://docs.netlify.com/build/functions/api/) | `export default quotes.fetch` |
| [Deno](https://docs.deno.com/api/deno/http-server/) | `Deno.serve(quotes.fetch)` |
| [Bun](https://bun.com/reference/bun/serve) | `Bun.serve({ fetch: quotes.fetch })` |
| [Cloudflare Workers](https://developers.cloudflare.com/workers/runtime-apis/handlers/fetch/) | `export default { fetch: quotes.fetch }` when configuration is available at module load, or create the routes from the handler's environment. |
| [Fly.io](https://fly.io/docs/getting-started/troubleshooting/) and [Render](https://render.com/docs/web-services) | Run the Bun or Deno server on `0.0.0.0` at the configured internal port or Render's `PORT`. |
| [Fastly Compute](https://www.fastly.com/documentation/guides/compute/developer-guides/javascript/) | The Fetch event form is `addEventListener("fetch", event => event.respondWith(quotes.fetch(event.request)))`. Configure the outbound backend and verify the SDK's Web Crypto and AbortSignal APIs before using the signer. |

## Function endpoints

The same route also exposes buffered UTF-8 bridges for function platforms. The adapters import no provider SDKs. Keep the raw request body available for Express actions. Use the native Fetch handler for streams, binary responses or cookies.

| Environment | Registration |
| --- | --- |
| [Vercel with Next.js App Router](https://nextjs.org/docs/app/getting-started/route-handlers) | In `app/api/quote/route.ts`, export `const GET = quotes.vercel.GET` and `const POST = quotes.vercel.POST`. Use the Node runtime. |
| [AWS Lambda Function URL](https://docs.aws.amazon.com/lambda/latest/dg/urls-invocation.html) | Export `const handler = quotes.lambda` for the version 2 HTTP event. Ensure your gateway delivers the application authorization header. |
| [Azure Functions Node v4](https://learn.microsoft.com/en-us/azure/azure-functions/functions-reference-node) | Register with `app.http("quote", { methods: ["GET", "POST"], authLevel: "function", handler: quotes.azure })`. |
| [Google Cloud Run functions](https://docs.cloud.google.com/run/docs/write-functions) | Register with `functions.http("quote", quotes.google)` in your Functions Framework entrypoint. |

Use `POST ?slot=1&units=3` to create a quote for 375 cents and `GET ?slot=1` to read it. Each account has four slots, each accepting 1–100 units. Repeating a submission returns its original receipt. Changing the quantity for a used slot returns HTTP 409 while the receipt is retained. Read current status with GET. Apply request quotas at the gateway before exposing the example to traffic.
