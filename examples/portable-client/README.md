# One application across HTTP providers

## Run a workflow directly on a shared store

[The approval service](./approval.ts) registers [one compiled workflow](./approval.cell.ts) with a transition worker. Hand it a SQLite, PostgreSQL or DynamoDB store, the compiled `Approval` export and an authorization function. Each host receives only the bindings it uses. A remote store lets independent functions process transitions without a separate Premier server.

```ts
import { createPostgresTransitionStore } from "@premierdev/runtime/transitions";
import { Approval } from "./approval.compiled.js";
import { createApprovalService } from "./approval.ts";
import { pool, authorize } from "./application.ts";

const store = await createPostgresTransitionStore(pool);
const app = createApprovalService({ store, workflow: Approval, authorize });
export const handler = app.lambda;
export const scheduled = app.poll;
```

Replace the relative package imports in the example with package entrypoints when copying it. Use `@premierdev/runtime/transitions` for the worker and store and `@premierdev/runtime` for the workflow type. Initialize tables before accepting concurrent traffic. Use a dedicated namespace, give the scheduler its own internal entrypoint, run it regularly and on restart, and alert on rejected poll outcomes. On AWS, `new DynamoTransitionStore({ client, tableName })` uses the same worker. See [store setup](../../apps/docs/src/content/docs/docs/where-it-runs.mdx#choose-the-store) for its required index.

The service restricts each authenticated account to four slots. Use `POST /approval/1` to start, `PUT /approval/1?units=4` to approve and `GET /approval/1` to read the status. One minute later, the scheduler can finish the quote for 500 cents. Map the endpoint to `app.lambda`, `app.azure`, `app.express` or `app.fetch`. Map the timer to `app.poll`. No timer runs automatically.

A worker reused across invocations keeps a cursor inside `app.poll()`. If every invocation starts cold, use `app.pollPage()` with a continuation held by the scheduler. Otherwise unavailable workflow builds at the front of a full page can keep later alarms waiting indefinitely. Keep this continuation private to one store and routing namespace. A scheduler that can invoke overlapping consumers needs to serialize updates to its cursor.

```ts
// Run from a trusted scheduler. These functions belong to the application.
const cursor = await loadSweep();
const { outcomes, next } = await app.pollPage(16, cursor);
for (const { wake, outcome } of outcomes) {
  if (outcome.status === "rejected") reportFailedWake(wake.id, outcome.reason);
}
if (next) await saveSweep(next);
else await clearSweep();
```

Persist `next` even when some deliveries fail. The original deadline stays armed until an eligible worker commits it. If page selection itself throws, retain the previous cursor. Start a new sweep when the continuation ends, and keep the old workflow version available during upgrades.

The [shared contract](./conformance.ts) creates a fresh service for each call. It starts an approval through the Lambda binding, approves through the Azure binding, advances a JSON-serialized cursor beyond an incompatible build and reads the completed quote through Express and Fetch. The replacement service passes `retainedWorkflows: [previousApproval]` alongside its current `workflow` to finish the old alarm and read the original quote. Keep each previous build and its imported providers together. The [SQLite test](./contract.test.ts) closes and reopens a file, the [PostgreSQL test](../../packages/runtime/test/transition.test.ts) alternates ordinary and grouped stores on one schema, and the [DynamoDB Local check](../../packages/runtime/test/transition-ddb-check.ts) creates a disposable table. These are local storage tests with request fixtures. A fleet of serverless instances needs a shared durable store. The compact worker has a smaller feature set than a cell.

## Call a full cell over signed HTTP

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
