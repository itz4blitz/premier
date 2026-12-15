# One quote workflow, four HTTP entrypoints

The same typed client submits and reads quotes from any of four Node function environments. The durable host owns workflow state and alarms. The functions keep no state between requests and do not need a database or a compiler.

From the checkout root with the native compiler built and dependencies available, run the contract test.

```sh
node --test examples/portable-client/contract.test.ts
```

The test compiles [the quote workflow](./quote.cell.ts), starts a real signed Node host on loopback, submits one quote through each entrypoint, restarts the host and reads all four quotes through every entrypoint. It also checks denied requests, invalid parameters, idempotent retries, conflicting inputs and account isolation. The provider request and response objects are local fixtures. This test does not provision cloud resources or measure network performance.

## Connect to a durable host

Compile and register `Quote` with a persistent Premier host. Keep the same cell ID, active signing key and workflow version on each restart. A Node host needs a single owner for its durable volume. Route requests to that owner behind TLS. The same client can also call an existing signed Worker.

[The shared client](./routes.ts) uses relative imports so the test runs in this checkout. In a separate application, use the corresponding package entrypoints.

| Checkout file | Published import |
| --- | --- |
| `packages/client/src/index.ts` | `@premierdev/client` |
| `packages/client/src/adapters.ts` | `@premierdev/client/adapters` |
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

Bind one endpoint using the platform's normal registration code. The adapters import no provider SDKs.

| Environment | Registration |
| --- | --- |
| [Vercel with Next.js App Router](https://nextjs.org/docs/app/getting-started/route-handlers) | In `app/api/quote/route.ts`, export `const GET = quotes.vercel.GET` and `const POST = quotes.vercel.POST`. Use the Node runtime. |
| [AWS Lambda Function URL](https://docs.aws.amazon.com/lambda/latest/dg/urls-invocation.html) | Export `const handler = quotes.lambda` for the version 2 HTTP event. Ensure your gateway delivers the application authorization header. |
| [Azure Functions Node v4](https://learn.microsoft.com/en-us/azure/azure-functions/functions-reference-node) | Register with `app.http("quote", { methods: ["GET", "POST"], authLevel: "function", handler: quotes.azure })`. |
| [Google Cloud Run functions](https://docs.cloud.google.com/run/docs/write-functions) | Register with `functions.http("quote", quotes.google)` in your Functions Framework entrypoint. |

Use `POST ?slot=1&units=3` to create a quote for 375 cents and `GET ?slot=1` to read it. Each account has four slots, each accepting 1–100 units. Repeating a submission returns its original receipt. Changing the quantity for a used slot returns HTTP 409 while the receipt is retained. Read current status with GET. Apply request quotas at the gateway before exposing the example to traffic.
